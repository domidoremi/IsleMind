import { describe, expect, it } from '@jest/globals'
import { createHash } from 'node:crypto'
import { asAssistantRunId, asContextSnapshotId, CHAT_REQUEST_SCHEMA, type ChatRequest } from '@/core'
import { createSqliteConversationRepository } from '@/modules/conversations'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import type { ProviderGateway } from '@/modules/providers'
import {
  createChatWorkspaceWritebackRuntime, createEmptyTavernSnapshot,
  createSqliteTavernChatWorkspaceWritebackReceiptLookup, createSqliteTavernChatWorkspaceWritebackStore,
  createSqliteTavernWorkspaceRepository, createTavernChatWorkspaceWritebackAdapter,
  createTavernChatWorkspaceWritebackChangeSetResolver, tavernSnapshotCodec,
} from '@/modules/workspaces'
import { createAssistantRuntime } from '../runtime'
import { createAgentDefinition } from '../agentDefinition'
import { resolveAgentTaskScope } from '../application/agentTaskScope'
import { createHarnessCheckpoint, projectRunSnapshot } from '../harnessCheckpoint'
import { createAssistantConversationWorkspaceWritebackRecoveryRuntime } from '../application/assistantConversationWorkspaceWritebackRecoveryRuntime'
import type { AssistantConversationWorkspaceWritebackOutcomeProjection } from '../application/assistantConversationFinalizationRuntime'
import type { AssistantConversationWorkspaceWritebackHandoff } from '../workspaceWritebackContracts'
import { isModelOperationConfirmationExpired, MODEL_OPERATION_CONFIRMATION_TTL_MS, type AssistantModelOperationSession, type AssistantModelOperationTurnOutcome, type AssistantRun, type AssistantRunGovernance, type PendingModelOperation } from '../contracts'
import { createInMemoryRunStore } from '../testing/inMemoryRunStore'
import { createSqliteAssistantRunPersistence } from './sqliteAssistantRunStore'
import { createSqliteRunBudgetStore } from './sqliteRunBudgetStore'
import { RunBudgetAdmissionError, runBudgetTotals } from '../application/runBudget'
import { DELEGATE_OPERATION } from '../agentCollaboration'
import { createModelOperationBatch, advanceModelOperationBatch } from '../application/modelOperationBatch'
import { buildAssistantRequestHash } from '../application/requestIdentity'
import { checkProviderContextCapacity, ProviderContextCapacityError, ProviderHttpError } from '@/modules/providers'
import { buildAssistantContextPlanReceipt } from '../application/contextPlanReceipt'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}

function fixture(observeQuery?: (sql: string, parameters: readonly SqliteValue[]) => void, databaseImage?: Uint8Array) {
  const { Database } = require('bun:sqlite')
  const native = databaseImage ? Database.deserialize(databaseImage) : new Database(':memory:')
  native.exec('PRAGMA foreign_keys=ON')
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, values = []) { const result = native.query(sql).run(...values); return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) } },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) { return native.query(sql).get(...values) as Row | null },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      observeQuery?.(sql, values)
      return native.query(sql).all(...values) as Row[]
    },
  }
  let tail = Promise.resolve()
  const database: SqliteDatabase = { ...executor, transaction(work) {
    const result = tail.then(async () => {
      native.exec('BEGIN IMMEDIATE')
      try { const value = await work(executor); native.exec('COMMIT'); return value }
      catch (error) { native.exec('ROLLBACK'); throw error }
    })
    tail = result.then(() => undefined, () => undefined)
    return result
  } }
  const provider = { get: async () => database }
  const persistence = createSqliteAssistantRunPersistence(provider)
  let now = 10
  const runtime = (gateway: ProviderGateway) => createAssistantRuntime({ persistence,
    providerGateway: gateway, clock: { now: () => now++ }, ids: { next: () => `run-${now++}` } })
  return { native, persistence, provider, runtime, advance(ms: number) { now += ms } }
}

const request: ChatRequest = { schema: CHAT_REQUEST_SCHEMA, conversationId: 'conversation', providerId: 'provider', model: 'model',
  messages: [{ id: 'user', role: 'user', text: 'work' }], generationParameterSources: {} }
const context = { schema: 'islemind.context-snapshot.v1' as const, id: asContextSnapshotId('context'), createdAt: 1,
  conversationMessageIds: [], memoryIds: [], knowledgeSourceIds: [], attachmentIds: [], approvedToolContextIds: [] }
const deferredActivity = {
  kind: 'chat' as const, conversationId: request.conversationId, providerId: request.providerId, model: request.model,
  context, deferFirstRequestCapture: true,
}
const firstDispatch = {
  request: { ...request, messages: [{ id: 'summary', role: 'system' as const, text: 'Final compacted context' }, ...request.messages] },
  contextReceipt: buildAssistantContextPlanReceipt({ providerId: request.providerId, model: request.model,
    conversationId: request.conversationId, compressionEpoch: 1, activePrompt: { compressionTriggered: true,
      compressionMetadata: { strategy: 'application-model-summary', summaryTokens: 14, sourceTokens: 120, compressedTokens: 30 } } }),
}
const definition = () => createAgentDefinition({ id: 'agent', name: 'Agent', providerId: 'provider', modelId: 'model' })
const finalGateway = (capture?: (request: ChatRequest) => void): ProviderGateway => ({ describe: () => undefined,
  async *stream(value) { capture?.(value); yield { type: 'text-delta', text: 'done' } } })
const session = (evaluateTurn: AssistantModelOperationSession['evaluateTurn']): AssistantModelOperationSession => ({
  prepareRequest: (value) => value, evaluateTurn, validatePending: () => true,
  async resume() { throw new Error('unexpected resume') },
})
const continuationRequest = (): ChatRequest => ({ ...request, messages: [...request.messages,
  { id: 'tool-call', role: 'assistant', text: '', toolCalls: [{ callId: 'call', name: 'write', arguments: {} }] },
  { id: 'receipt', role: 'tool', toolCallId: 'call', name: 'write', text: 'already completed' }] })

describe('Harness lifecycle (real SQLite)', () => {
  it('pages summaries with the captured assistant name without loading prompts or results', async () => {
    const fx = fixture()
    const definition = createAgentDefinition({ id: 'writer', name: 'Name when executed', providerId: 'provider', modelId: 'model' })
    try {
      for (let i = 0; i < 53; i++) {
        await fx.persistence.save({ id: asAssistantRunId(`summary-${String(i).padStart(2, '0')}`),
          engineVersion: 'islemind.harness.v1', kind: 'chat', conversationId: request.conversationId,
          providerId: request.providerId, model: request.model, contextSnapshotId: context.id,
          status: 'succeeded', createdAt: 100, completedAt: 101, journalSequence: 1,
          result: { outputText: 'Private full output', streamEventCount: 1 },
          ...(i === 0 ? {} : { agentDefinition: definition }),
        })
      }
      definition.name = 'Changed after execution'
      const first = await fx.persistence.listRuns!({ limit: 51 })
      expect(first).toHaveLength(51)
      expect(first[0]).toMatchObject({ id: 'summary-52', agentName: 'Name when executed' })
      expect(first[0]).not.toHaveProperty('result')
      expect(first[0]).not.toHaveProperty('agentDefinition')
      expect(JSON.stringify(first)).not.toContain('Private full output')
      const last = first[49]
      expect(last.id).toBe('summary-03')
      expect(first[50].id).toBe('summary-02')
      const older = await fx.persistence.listRuns!({ limit: 51, before: { createdAt: last.createdAt, id: last.id } })
      expect(older.map(row => row.id)).toEqual(['summary-02', 'summary-01', 'summary-00'])
      expect(older[2]).not.toHaveProperty('agentName')
      expect(await fx.persistence.listRuns!({ conversationId: 'another-conversation', limit: 51 })).toEqual([])
      await expect(fx.persistence.listRuns!({ limit: 52 })).rejects.toThrow('Invalid run history query')
      for (const id of ['earlier', 'later']) {
        await fx.persistence.save({ id: asAssistantRunId(id), engineVersion: 'islemind.harness.v1', kind: 'chat',
          conversationId: request.conversationId, providerId: request.providerId, model: request.model, contextSnapshotId: context.id,
          status: 'paused', createdAt: 10, journalSequence: 1, ...(id === 'earlier' ? { agentDefinition: definition } : {}),
          lifecycleCheckpoint: createHarnessCheckpoint({ request, stepIndex: 0, outputText: '', streamEventCount: 0,
            phase: 'provider', effectCertainty: 'none', recovery: 'resumable', requiresOperationSession: false, steering: [] }),
        })
      }
      const scoped = { conversationId: request.conversationId, statuses: ['paused', 'awaiting-confirmation'] as const, limit: 1 }
      const [paused] = await fx.persistence.listRuns!(scoped)
      expect(paused).toMatchObject({ id: 'later', progress: 'chatPaused' })
      expect(paused).not.toHaveProperty('lifecycleCheckpoint')
      expect(await fx.persistence.listRuns!({ ...scoped, before: paused })).toMatchObject([{ id: 'earlier', progress: 'paused' }])
      expect(await fx.persistence.listRuns!({ ...scoped, conversationId: 'elsewhere' })).toEqual([])
      await expect(fx.persistence.listRuns!({ statuses: [] })).rejects.toThrow('Invalid run history query')
      await expect(fx.persistence.listRuns!({ statuses: ['invalid' as never] })).rejects.toThrow('Invalid run history query')
    } finally { fx.native.close() }
  })

  it('keeps the cancellation request timestamp in global and conversation run summaries', async () => {
    const fx = fixture()
    const id = asAssistantRunId('stopping-run')
    const run: AssistantRun = { id, kind: 'chat', engineVersion: 'islemind.harness.v1',
      conversationId: request.conversationId, providerId: request.providerId, model: request.model,
      contextSnapshotId: context.id, status: 'running', createdAt: 0, journalSequence: 1 }
    const scope = { conversationId: run.conversationId }
    try {
      await fx.persistence.save(run)
      expect((await fx.persistence.listRuns!())[0]).not.toHaveProperty('cancellationRequestedAt')

      const stopping = { ...run, cancellationRequestedAt: 0, journalSequence: 2 }
      await fx.persistence.save(stopping)
      for (const query of [{}, scope]) {
        expect(await fx.persistence.listRuns!(query)).toMatchObject([{ id, status: 'running', cancellationRequestedAt: 0 }])
      }

      await fx.persistence.save({ ...stopping, status: 'cancelled', completedAt: 1, journalSequence: 3 })
      for (const query of [{}, scope]) {
        expect(await fx.persistence.listRuns!(query)).toMatchObject([{ id, status: 'cancelled', cancellationRequestedAt: 0 }])
      }

      fx.native.query('UPDATE assistant_runs SET cancellationRequestedAt = -1 WHERE id = ?').run(id)
      await expect(fx.persistence.listRuns!(scope)).rejects.toThrow('An assistant run timestamp is invalid.')
    } finally { fx.native.close() }
  })

  it('reads only the requested run control states in one indexed query, including stop timestamp zero', async () => {
    const plans: string[] = []
    const fx = fixture((sql, values) => {
      if (!sql.includes('FROM assistant_runs')) return
      const rows = fx.native.query(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[]
      plans.push(rows.map(row => row.detail).join('\n'))
    })
    const pending = asAssistantRunId("run-'stopping")
    const running = asAssistantRunId('run-active'), settled = asAssistantRunId('run-settled')
    const run: AssistantRun = { id: pending, kind: 'chat', engineVersion: 'islemind.harness.v1',
      conversationId: request.conversationId, providerId: request.providerId, model: request.model,
      contextSnapshotId: context.id, status: 'running', createdAt: 0, journalSequence: 1, cancellationRequestedAt: 0 }
    try {
      await fx.persistence.save(run)
      await fx.persistence.save({ ...run, id: asAssistantRunId('outside-page') })
      await fx.persistence.save({ ...run, id: running, cancellationRequestedAt: undefined })
      await fx.persistence.save({ ...run, id: settled, status: 'cancelled', completedAt: 1 })
      plans.length = 0
      const states = await fx.persistence.listRunControlStates([running, pending, asAssistantRunId('missing'), settled])
      expect(states).toHaveLength(3)
      expect(states).toEqual(expect.arrayContaining([
        { id: pending, status: 'running', cancellationRequestedAt: 0 },
        { id: running, status: 'running' },
        { id: settled, status: 'cancelled', cancellationRequestedAt: 0 },
      ]))
      expect(plans).toHaveLength(1)
      expect(plans[0]).toMatch(/SEARCH assistant_runs .*id=/)
      expect(plans[0]).not.toContain('SCAN assistant_runs')
      fx.native.query('UPDATE assistant_runs SET cancellationRequestedAt = -1 WHERE id = ?').run(pending)
      await expect(fx.persistence.listRunControlStates([pending])).rejects.toThrow('An assistant run timestamp is invalid.')
      fx.native.query("UPDATE assistant_runs SET status = 'unexpected' WHERE id = ?").run(running)
      await expect(fx.persistence.listRunControlStates([running])).rejects.toThrow('Invalid run history record')
    } finally { fx.native.close() }
  })

  it('never opens the run store for an empty, invalid or cancelled control state lookup', async () => {
    const sqlite = createSqliteAssistantRunPersistence({ get() { throw new Error('Unexpected database open') } })
    const id = asAssistantRunId('pending-stop'), controller = new AbortController()
    const reason = new Error('Page closed')
    controller.abort(reason)
    expect(await sqlite.listRunControlStates([])).toEqual([])
    await expect(sqlite.listRunControlStates([asAssistantRunId('')])).rejects.toThrow('Invalid run control state query')
    await expect(sqlite.listRunControlStates(Array(101).fill(id))).rejects.toThrow('Invalid run control state query')
    await expect(sqlite.listRunControlStates([id], controller.signal)).rejects.toBe(reason)
  })

  it('seeks global and scoped run pages across equal and older timestamps without sorting the table', async () => {
    const plans: string[][] = []
    const fx = fixture((sql, values) => {
      if (!sql.includes('AS ownershipJson FROM assistant_runs')) return
      const rows = fx.native.query(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[]
      plans.push(rows.map(row => row.detail))
    })
    const scope = "conversation-quoted'"
    try {
      for (const [id, createdAt, conversationId] of [
        ['run-z', 9, scope], ['run-y', 9, 'other'], ['run-x', 9, scope],
        ['run-a', 9, scope], ['run:m', 8, scope], ['run-k', 8, 'other'], ['run-h', 7, scope],
      ] as const) {
        await fx.persistence.save({ id: asAssistantRunId(id), kind: 'chat', conversationId, providerId: 'provider', model: 'model',
          contextSnapshotId: context.id, status: 'succeeded', createdAt, completedAt: 10, journalSequence: 1,
          result: { outputText: 'Private full output', streamEventCount: 1 } })
      }
      const ids = async (input: Parameters<NonNullable<typeof fx.persistence.listRuns>>[0]) =>
        (await fx.persistence.listRuns!(input)).map(row => row.id)

      expect(await ids({ limit: 2 })).toEqual(['run-z', 'run-y'])
      expect(await ids({ limit: 4, before: { createdAt: 9, id: 'run-y' } })).toEqual(['run-x', 'run-a', 'run:m', 'run-k'])
      expect(await ids({ conversationId: scope, limit: 2 })).toEqual(['run-z', 'run-x'])
      expect(await ids({ conversationId: scope, limit: 3, before: { createdAt: 9, id: 'run-x' } })).toEqual(['run-a', 'run:m', 'run-h'])
      expect(await ids({ conversationId: scope, limit: 2, before: { createdAt: 8, id: 'run:m' } })).toEqual(['run-h'])
      expect(await ids({ conversationId: 'missing', before: { createdAt: 9, id: 'run-x' } })).toEqual([])

      expect(plans).toHaveLength(6)
      expect(plans.flat().join('\n')).not.toMatch(/TEMP B-TREE|SCAN assistant_runs(?:$|\n)/i)
      expect(plans[0].join('\n')).toMatch(/SCAN assistant_runs USING INDEX assistant_runs_history_idx/)
      expect(plans[1].join('\n')).toMatch(/SEARCH assistant_runs USING INDEX assistant_runs_history_idx \(\(createdAt,id\)<\(\?,\?\)\)/)
      expect(plans[2].join('\n')).toMatch(/SEARCH assistant_runs USING INDEX assistant_runs_conversation_history_idx \(conversationId=\?\)/)
      for (const plan of plans.slice(3)) {
        expect(plan.join('\n')).toMatch(/SEARCH assistant_runs USING INDEX assistant_runs_conversation_history_idx \(conversationId=\? AND \(createdAt,id\)<\(\?,\?\)\)/)
      }
    } finally { fx.native.close() }
  })

  it('upgrades a v12 run store without changing existing run data', async () => {
    const fx = fixture()
    const id = asAssistantRunId('pre-index-run')
    try {
      await fx.persistence.save({ id, kind: 'chat', conversationId: 'older-chat', providerId: 'provider', model: 'model',
        contextSnapshotId: context.id, status: 'succeeded', createdAt: 7, completedAt: 8, journalSequence: 1,
        result: { outputText: 'Retained output', streamEventCount: 1 } })
      // Reproduce the deployed v12 layout on this synthetic database.
      fx.native.exec(`DROP INDEX IF EXISTS assistant_runs_history_idx;
        DROP INDEX IF EXISTS assistant_runs_conversation_history_idx;
        DROP INDEX IF EXISTS assistant_runs_pending_workspace_receipt_idx;
        ALTER TABLE assistant_runs DROP COLUMN workspaceWritebackReceiptSupersededBy;
        ALTER TABLE assistant_runs DROP COLUMN workspaceWritebackReceiptReconciled;
        DELETE FROM platform_schema_migrations WHERE scope = 'assistant-runtime' AND version IN (13, 14, 15);`)
      const indexes = () => fx.native.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'assistant_runs' ORDER BY name")
        .all().map((row: { name: string }) => row.name)
      const previousIndexes = indexes()
      const stored = fx.native.query('SELECT * FROM assistant_runs WHERE id = ?').get(id)
      const reopened = createSqliteAssistantRunPersistence(fx.provider)

      expect(await reopened.listRuns!({ conversationId: 'older-chat' })).toEqual([
        { id, conversationId: 'older-chat', providerId: 'provider', model: 'model', status: 'succeeded', createdAt: 7 },
      ])
      expect(indexes()).toEqual([...previousIndexes, 'assistant_runs_history_idx', 'assistant_runs_conversation_history_idx',
        'assistant_runs_pending_workspace_receipt_idx'].sort())
      expect(fx.native.query('SELECT * FROM assistant_runs WHERE id = ?').get(id)).toEqual({
        ...stored as object, workspaceWritebackReceiptReconciled: 0, workspaceWritebackReceiptSupersededBy: null,
      })
      expect(fx.native.query("SELECT version FROM platform_schema_migrations WHERE scope = 'assistant-runtime' ORDER BY version DESC LIMIT 1").get())
        .toEqual({ version: 15 })
    } finally { fx.native.close() }
  })

  it('rejects an already cancelled receipt read before opening the run store', async () => {
    const sqlite = createSqliteAssistantRunPersistence({ get() { throw new Error('Unexpected database open') } })
    const controller = new AbortController()
    const reason = new Error('Conversation closed')
    controller.abort(reason)
    for (const store of [sqlite, createInMemoryRunStore()]) {
      await expect(store.getLatestContextReceipt('conversation', controller.signal)).rejects.toBe(reason)
    }
  })

  it.each(['queued', 'dispatched'] as const)('keeps the cancellation reason for a %s context receipt read', async stage => {
    const fx = fixture()
    const controller = new AbortController()
    const reason = new Error('Conversation changed')
    try {
      const runId = asAssistantRunId('receipt-read')
      const contextReceipt = buildAssistantContextPlanReceipt({ providerId: request.providerId, model: request.model })
      expect((await fx.runtime(finalGateway()).execute({ runId, request, context, contextReceipt })).ok).toBe(true)
      await expect(fx.persistence.getLatestContextReceipt('absent', controller.signal)).resolves.toBeUndefined()
      fx.native.query('UPDATE assistant_run_request_snapshots SET contextReceiptJson = ? WHERE runId = ?').run('{', runId)
      const db = await fx.provider.get()
      const read = db.getFirst
      db.getFirst = async <Row extends object>(sql: string, values?: readonly SqliteValue[], signal?: AbortSignal) => {
        expect(signal).toBe(controller.signal)
        const row = stage === 'dispatched' ? await read<Row>(sql, values) : null
        controller.abort(reason)
        if (stage === 'queued') throw Object.assign(new Error('SQLite read was aborted.'), { name: 'AbortError' })
        return row
      }
      await expect(fx.persistence.getLatestContextReceipt('conversation', controller.signal)).rejects.toBe(reason)
    } finally { fx.native.close() }
  })

  it.each(['full', 'discovery'] as const)('round-trips %s declaration diagnostics, accepts old receipts, and refuses malformed stored counts', async mode => {
    const fx = fixture()
    const runId = asAssistantRunId(`tool-declarations-${mode}`)
    const toolDeclarations = { schema: 'islemind.tool-declaration-receipt.v1' as const, mode,
      catalogRevision: 'islemind.model.operation.catalog.v1:abc123', totalCount: 12,
      declaredCount: mode === 'full' ? 12 : 1, deferredCount: mode === 'full' ? 0 : 11,
      declarationChars: mode === 'full' ? 20_000 : 3_000, fullDeclarationChars: 20_000,
      summaryChars: mode === 'full' ? 0 : 1_500, budgetChars: 12_000 }
    const contextReceipt = { ...buildAssistantContextPlanReceipt({ providerId: 'provider', model: 'model' }), toolDeclarations }
    try {
      expect((await fx.runtime(finalGateway()).execute({ runId, request, context, contextReceipt })).ok).toBe(true)
      const reopened = createSqliteAssistantRunPersistence(fx.provider)
      const captured = await reopened.getRequestSnapshot(runId)
      expect(captured?.schema === 'islemind.assistant-run-request-snapshot.v1' && captured.contextReceipt?.toolDeclarations).toEqual(toolDeclarations)
      expect((await reopened.getLatestContextReceipt('conversation'))?.receipt.toolDeclarations).toEqual(toolDeclarations)
      fx.native.query('UPDATE assistant_run_request_snapshots SET contextReceiptJson = ? WHERE runId = ?')
        .run(JSON.stringify({ ...contextReceipt, toolDeclarations: { ...toolDeclarations, totalCount: 65 } }), runId)
      await expect(reopened.getRequestSnapshot(runId)).rejects.toThrow('receipt')
      await expect(reopened.getLatestContextReceipt('conversation')).rejects.toThrow('receipt')
      const { toolDeclarations: _tools, ...old } = contextReceipt
      fx.native.query('UPDATE assistant_run_request_snapshots SET contextReceiptJson = ? WHERE runId = ?').run(JSON.stringify(old), runId)
      expect((await reopened.getLatestContextReceipt('conversation'))?.receipt).toEqual(old)
      expect((await reopened.getLatestContextReceipt('conversation'))?.receipt).not.toHaveProperty('toolDeclarations')
    } finally { fx.native.close() }
  })

  it('reopens safe HTTP failure evidence and partial text without retaining the provider response body', async () => {
    const fx = fixture()
    const runId = asAssistantRunId('http-failure')
    try {
      const runtime = fx.runtime({ describe: () => undefined, async *stream() {
        yield { type: 'text-delta', text: 'Retain this partial response' }
        throw new ProviderHttpError(401, 'Synthetic private response body')
      } })
      await runtime.execute({ runId, request, context })
      const reopened = createSqliteAssistantRunPersistence(fx.provider)
      const saved = await reopened.get(runId)
      const journal = await reopened.list(runId)
      expect(saved).toMatchObject({ status: 'failed', failure: { code: 'provider_failed', httpStatus: 401 },
        checkpoint: { outputText: 'Retain this partial response' } })
      expect(journal.at(-1)).toMatchObject({ type: 'run.failed', data: { httpStatus: 401 } })
      expect(JSON.stringify({ saved, journal })).not.toContain('Synthetic private response body')
      const raw = fx.native.query('SELECT failureJson FROM assistant_runs WHERE id = ?').get(runId) as { failureJson: string }
      const legacy = JSON.parse(raw.failureJson)
      delete legacy.httpStatus
      fx.native.query('UPDATE assistant_runs SET failureJson = ? WHERE id = ?').run(JSON.stringify(legacy), runId)
      expect((await reopened.get(runId))?.failure).toEqual(legacy)
      for (const httpStatus of [null, '401', 200, 600, 401.5]) {
        fx.native.query('UPDATE assistant_runs SET failureJson = ? WHERE id = ?').run(JSON.stringify({ ...legacy, httpStatus }), runId)
        await expect(reopened.get(runId)).rejects.toThrow('failure is invalid')
      }
      fx.native.query('UPDATE assistant_runs SET failureJson = ? WHERE id = ?').run(JSON.stringify({ ...legacy, providerErrorCode: 'bad_auth' }), runId)
      expect((await reopened.get(runId))?.failure?.providerErrorCode).toBe('bad_auth')
      for (const providerErrorCode of [null, 401, 'upstream-secret', 'models_endpoint_unavailable']) {
        fx.native.query('UPDATE assistant_runs SET failureJson = ? WHERE id = ?').run(JSON.stringify({ ...legacy, providerErrorCode }), runId)
        await expect(reopened.get(runId)).rejects.toThrow('failure is invalid')
      }
    } finally { fx.native.close() }
  })

  it.each([false, true])('a late operation receipt survives cancellation without changing the terminal fence (commit failure: %s)', async failCommit => {
    const fx = fixture()
    const runId = asAssistantRunId('cancelled-receipt')
    const entered = deferred(); const release = deferred()
    const persistence = { ...fx.persistence, async appendAndSave(...args: Parameters<typeof fx.persistence.appendAndSave>) {
      if (failCommit && args[0].data?.afterStop) throw new Error('receipt commit unavailable')
      return fx.persistence.appendAndSave(...args)
    } }
    const runtime = createAssistantRuntime({ persistence, providerGateway: finalGateway(),
      clock: { now: Date.now }, ids: { next: () => runId } })
    const operations = session(async input => {
      await input.onOperationStarted?.({ callId: 'copy', operationId: 'files.copy', inputSummary: 'source → destination' })
      entered.resolve(); await release.promise
      return { kind: 'cancelled', receipt: { schema: 'islemind.model-operation-receipt.v1', turnId: runId,
        stepIndex: 0, catalogRevision: 'catalog', callId: 'copy', operationId: 'files.copy', terminal: true,
        status: 'cancelled', code: 'cancelled', output: 'Partial copy: 4096 bytes retained at target URI' } }
    })
    try {
      const execution = runtime.execute({ runId, request, context, modelOperationSession: operations })
      await entered.promise; await runtime.cancel(runId)
      const stopped = (await fx.persistence.get(runId))!
      release.resolve(); await execution
      const reopened = createSqliteAssistantRunPersistence(fx.provider)
      const saved = (await reopened.get(runId))!
      expect(saved.status).toBe('cancelled')
      expect(saved.completedAt).toBe(stopped.completedAt)
      expect(saved.checkpoint).toEqual(stopped.checkpoint)
      expect(saved.lifecycleCheckpoint).toEqual(stopped.lifecycleCheckpoint)
      expect(saved.lifecycleCheckpoint?.effectCertainty).toBe('uncertain')
      const activities = await reopened.listOperationActivities!(runId)
      expect(activities.entries).toHaveLength(1)
      expect(activities.entries[0].trace.status).toBe(failCommit ? 'running' : 'cancelled')
      if (!failCommit) expect(activities.entries[0].trace.content).toContain('4096 bytes')
      expect((await fx.runtime(finalGateway()).resume({ runId, modelOperationSession: operations })).ok).toBe(false)
    } finally { fx.native.close() }
  })

  it.each(['running', 'paused', 'cancelled'] as const)(
    'does not recreate a cleared %s run from an already-dispatched synthetic operation receipt', async status => {
      const fx = fixture()
      const runId = asAssistantRunId('cleared-operation')
      const entered = deferred(); const release = deferred()
      let providerCalls = 0
      const runtime = fx.runtime({ describe: () => undefined, async *stream() {
        providerCalls++
        yield { type: 'text-delta', text: 'Synthetic output before the operation' }
      } })
      const operations = session(async input => {
        await input.onOperationStarted?.({ callId: 'synthetic', operationId: 'qa.synthetic', inputSummary: 'No external effects' })
        entered.resolve(); await release.promise
        const receipt = { schema: 'islemind.model-operation-receipt.v1' as const, turnId: runId,
          stepIndex: input.stepIndex, catalogRevision: 'synthetic-catalog', callId: 'synthetic',
          operationId: 'qa.synthetic', terminal: true,
          status: status === 'cancelled' ? 'cancelled' as const : 'succeeded' as const,
          code: status === 'cancelled' ? 'cancelled' as const : 'ok' as const,
          output: 'Synthetic late receipt, not a user file operation' }
        return status === 'cancelled' ? { kind: 'cancelled', receipt }
          : { kind: 'continue', receipt, request: continuationRequest() }
      })
      const execution = runtime.execute({ runId, request, context, modelOperationSession: operations })
      try {
        expect(await Promise.race([entered.promise.then(() => 'entered'), execution])).toBe('entered')
        if (status === 'paused') expect((await runtime.pause(runId)).ok).toBe(true)
        if (status === 'cancelled') expect((await runtime.cancel(runId)).ok).toBe(true)
        expect((await fx.persistence.get(runId))?.status).toBe(status)

        await fx.persistence.clear!()
        const reopened = createSqliteAssistantRunPersistence(fx.provider)
        expect(await reopened.get(runId)).toBeUndefined()
        expect(await reopened.list(runId)).toEqual([])
        expect((await reopened.listOperationActivities!(runId)).entries).toEqual([])

        release.resolve()
        expect((await execution).ok).toBe(false)
        expect(providerCalls).toBe(1)
        expect(await reopened.get(runId)).toBeUndefined()
        expect(await reopened.list(runId)).toEqual([])
        expect((await reopened.listOperationActivities!(runId)).entries).toEqual([])
        expect(await reopened.listRecoverable()).toEqual([])
        expect(await reopened.listRuns!({ limit: 20 })).toEqual([])

        // Clearing persisted data is not a global admission disable. Once the
        // old physical worker has settled, a fresh owner can use the same ID.
        const fresh = fx.runtime(finalGateway())
        expect(await fresh.recoverInterruptedRuns()).toEqual({ ok: true, value: [] })
        expect((await fresh.execute({ runId, request, context })).ok).toBe(true)
        const journal = await reopened.list(runId)
        expect(journal.filter(entry => entry.type === 'run.created')).toHaveLength(1)
        expect(journal.some(entry => entry.type === 'model-operation.selected')).toBe(false)
      } finally {
        release.resolve()
        await execution
        fx.native.close()
      }
    },
  )

  it('recreates a paused batch from SQLite and dispatches only its unexecuted tail before the next model turn', async () => {
    const fx = fixture()
    const runId = asAssistantRunId('paused-batch')
    const effects: string[] = []
    const calls = ['first', 'second'].map(id => ({ callId: id, operationId: id, declaredName: id,
      catalogRevision: 'catalog', schemaRevision: 'schema', arguments: {} }))
    const operations: AssistantModelOperationSession = {
      ...session(async input => {
        if (!input.operationBatch && !input.calls.length) return { kind: 'no-operation' }
        const batch = input.operationBatch ?? createModelOperationBatch({ turnId: runId, startStepIndex: 0,
          catalogRevision: 'catalog', requestHash: buildAssistantRequestHash(input.request), calls, receipts: [], reasoningReplay: [] })
        const call = batch.calls[batch.receipts.length]
        effects.push(call.callId)
        const receipt = { schema: 'islemind.model-operation-receipt.v1' as const, turnId: runId, stepIndex: input.stepIndex,
          catalogRevision: 'catalog', callId: call.callId, operationId: call.operationId,
          status: 'succeeded' as const, code: 'ok' as const, terminal: true, output: `${call.callId} finished` }
        const next = advanceModelOperationBatch(batch, receipt)
        return { kind: 'continue', receipt,
          request: next.receipts.length === 2 ? continuationRequest() : input.request,
          ...(next.receipts.length === 2 ? {} : { operationBatch: next }) }
      }), supportsOperationBatches: true,
    }
    const runtime = fx.runtime({ describe: () => undefined, async *stream() {
      yield { type: 'tool-call', toolCallId: 'first', toolName: 'first', arguments: {} }
      yield { type: 'tool-call', toolCallId: 'second', toolName: 'second', arguments: {} }
    } })
    let pause: Promise<unknown> | undefined
    const unsubscribe = runtime.subscribe(({ journalEntry }) => {
      if (journalEntry.type === 'model-operation.selected' && !pause) pause = runtime.pause(runId)
    })
    try {
      await runtime.execute({ runId, request, context, modelOperationSession: operations })
      await pause
      unsubscribe()
      expect(effects).toEqual(['first'])
      const saved = await fx.persistence.get(runId)
      expect(saved?.status).toBe('paused')
      expect(saved?.lifecycleCheckpoint?.operationBatch?.receipts).toHaveLength(1)
      expect(saved?.lifecycleCheckpoint?.recovery).toBe('resumable')
      let modelTurns = 0
      const recreated = fx.runtime(finalGateway(() => { modelTurns++; expect(effects).toEqual(['first', 'second']) }))
      expect((await recreated.resume({ runId, modelOperationSession: { ...operations, supportsOperationBatches: false } })).ok).toBe(false)
      expect(effects).toEqual(['first'])
      const completed = deferred()
      recreated.subscribe(({ run }) => { if (run.status === 'succeeded' || run.status === 'failed') completed.resolve() })
      expect((await recreated.resume({ runId, modelOperationSession: operations })).ok).toBe(true)
      await completed.promise
      expect((await fx.persistence.get(runId))?.status).toBe('succeeded')
      expect(effects).toEqual(['first', 'second'])
      expect(modelTurns).toBe(1)
      const receipts = (await fx.persistence.list(runId)).filter(entry => entry.type === 'model-operation.selected')
      expect(receipts.map(entry => (entry.data?.receipt as { callId: string }).callId)).toEqual(['first', 'second'])
    } finally { unsubscribe(); fx.native.close() }
  })

  it.each(['running', 'paused', 'succeeded'] as const)('restart closes stale %s budget time at durable activity, excluding offline time', async (status) => {
    const fx = fixture()
    const runId = asAssistantRunId('crashed-budget')
    const restartedAt = 24 * 60 * 60 * 1000
    const budgets = createSqliteRunBudgetStore(fx.provider)
    try {
      const run: AssistantRun = { id: runId, engineVersion: 'islemind.harness.v1', kind: 'chat',
        conversationId: request.conversationId, providerId: request.providerId, model: request.model,
        contextSnapshotId: context.id, status, createdAt: 100, startedAt: 100, journalSequence: 1,
        lifecycleCheckpoint: createHarnessCheckpoint({ request, stepIndex: 0, outputText: '', streamEventCount: 0,
          phase: status === 'succeeded' ? 'complete' : 'provider', effectCertainty: 'none', recovery: 'resumable',
          requiresOperationSession: false, steering: [] }) }
      await fx.persistence.appendAndSave({ schema: 'islemind.assistant-run-journal-entry.v1', runId,
        sequence: 1, type: status === 'running' ? 'run.started' : status === 'paused' ? 'run.paused' : 'run.succeeded', occurredAt: 200 }, run)
      await budgets.create(runId)
      await budgets.setActive(runId, true, 100)
      await budgets.reserve(runId, { attemptId: 'crashed-attempt', runId, inputEstimate: 100, outputReservation: 200 }, 100)
      if (status === 'running') {
        const childId = asAssistantRunId('finished-child')
        await fx.persistence.appendAndSave({ schema: 'islemind.assistant-run-journal-entry.v1', runId: childId,
          sequence: 1, type: 'run.succeeded', occurredAt: 250 },
        { ...run, id: childId, rootRunId: runId, parentRunId: runId, status: 'succeeded' })
        await budgets.attach(runId, childId)
        await budgets.setActive(runId, true, 150, childId)
      }
      const expectedActiveMs = status === 'running' ? 150 : 100
      const governance: AssistantRunGovernance = {
        async created() {}, async beforeAttempt() {},
        async recoverInterrupted(isActiveRoot) { await budgets.recoverActiveTime(isActiveRoot) },
        async lifecycle(value) { await budgets.setActive(value.rootRunId ?? value.id, value.status === 'running', restartedAt, value.id) },
      }
      const runtime = createAssistantRuntime({ persistence: fx.persistence, governance,
        providerGateway: finalGateway(() => { throw new Error('Recovery must not dispatch') }),
        clock: { now: () => restartedAt }, ids: { next: () => 'unused' } })
      if (status === 'running') {
        const original = fx.native.query('SELECT snapshotJson FROM harness_run_budgets WHERE rootRunId = ?').get(runId).snapshotJson
        fx.native.query('UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?').run('{corrupt', runId)
        expect((await runtime.recoverInterruptedRuns()).ok).toBe(false)
        expect((await runtime.getRun(runId))?.status).toBe('running')
        expect(fx.native.query('SELECT snapshotJson FROM harness_run_budgets WHERE rootRunId = ?').get(runId).snapshotJson).toBe('{corrupt')
        fx.native.query('UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?').run(original, runId)
      }
      expect((await runtime.recoverInterruptedRuns()).ok).toBe(true)
      const recovered = (await budgets.get(runId))!
      expect(runBudgetTotals(recovered, restartedAt)).toMatchObject({ activeMs: expectedActiveMs, modelRequests: 1, reservedTokens: 300 })
      expect(recovered.activeSince).toBeUndefined()
      expect(recovered.activeRunIds).toEqual([])
      expect((await runtime.recoverInterruptedRuns()).ok).toBe(true)
      expect(await budgets.get(runId)).toEqual(recovered)
      await budgets.setActive(runId, true, restartedAt)
      expect(runBudgetTotals((await budgets.get(runId))!, restartedAt + 50).activeMs).toBe(expectedActiveMs + 50)
    } finally { fx.native.close() }
  })

  it('recovery preserves an executing root and its active-time ledger', async () => {
    const fx = fixture(); const entered = deferred(); const release = deferred()
    const budgets = createSqliteRunBudgetStore(fx.provider)
    const runId = asAssistantRunId('live-budget')
    let now = 100
    const runtime = createAssistantRuntime({ persistence: fx.persistence,
      providerGateway: { describe: () => undefined, async *stream() { entered.resolve(); await release.promise } },
      clock: { now: () => now }, ids: { next: () => 'unused' }, governance: {
        async created(run) { await budgets.create(run.id) }, async beforeAttempt() {},
        async lifecycle(run) { await budgets.setActive(run.id, run.status === 'running', now) },
        async recoverInterrupted(isActiveRoot) { await budgets.recoverActiveTime(isActiveRoot) },
      } })
    const execution = runtime.execute({ runId, request, context })
    try {
      await entered.promise
      const before = await budgets.get(runId)
      now = 500
      expect((await runtime.recoverInterruptedRuns()).ok).toBe(true)
      expect((await runtime.getRun(runId))?.status).toBe('running')
      expect(await budgets.get(runId)).toEqual(before)
      release.resolve(); await execution
      expect(runBudgetTotals((await budgets.get(runId))!, 10_000).activeMs).toBe(400)
    } finally { release.resolve(); await execution; fx.native.close() }
  })

  it.each([true, false])('resumes the same root after a budget write fault only with complete provider usage (%s)', async complete => {
    const fx = fixture()
    const runId = asAssistantRunId('receipt-write-failed')
    const entered = deferred()
    const release = deferred()
    const terminalWrite = deferred<unknown>()
    const limits = { tokens: 350, modelRequests: 2, tools: 1, activeMs: 60_000 }
    const governance = (budgets: ReturnType<typeof createSqliteRunBudgetStore>, now: number): AssistantRunGovernance => ({
      async created(run) { await budgets.create(run.id, run.agentDefinition?.budget) },
      async lifecycle(run) { await budgets.setActive(run.id, run.status === 'running', now) },
      async beforeAttempt(run, target) {
        await budgets.reserve(run.id, { runId: run.id, attemptId: target.attemptId, inputEstimate: 100, outputReservation: 200 }, now)
      },
      admissionPauseReason(error) { return error instanceof RunBudgetAdmissionError ? 'budget_exhausted' : undefined },
    })
    const target = (attemptId: string) => ({ attemptId, providerId: request.providerId, model: request.model,
      credentialSource: { kind: 'primary' as const }, protocolAdapterId: 'openai-chat' as const, endpointVariant: 'custom' })
    const budgets = createSqliteRunBudgetStore(fx.provider)
    const first = createAssistantRuntime({ persistence: fx.persistence, governance: governance(budgets, 10),
      providerGateway: { describe: () => undefined, async *stream(_, options) {
        await options.onExecutionTarget?.(target('first'))
        entered.resolve()
        await release.promise
        try {
          await budgets.settle({ attemptId: 'first', sequence: 0, settled: true, complete,
            usage: { source: 'provider', inputTokens: 13, ...(complete ? { outputTokens: 5 } : {}) } })
          terminalWrite.resolve(undefined)
        } catch (error) { terminalWrite.resolve(error) }
      } }, clock: { now: () => 10 }, ids: { next: () => 'unused' } })
    const execution = first.execute({ runId, request, context, agentDefinition: { ...definition(), budget: limits } })
    try {
      await Promise.race([entered.promise, execution.then(result => {
        throw new Error(`The first provider attempt was not admitted: ${JSON.stringify(result)}`)
      })])
      fx.native.exec(`CREATE TRIGGER fail_terminal_budget BEFORE UPDATE OF snapshotJson ON harness_run_budgets
        WHEN json_extract(NEW.snapshotJson, '$.attempts[0].settled') = 1
        BEGIN SELECT RAISE(ABORT, 'terminal budget unavailable'); END;`)
      expect((await first.pause(runId)).ok).toBe(true)
      release.resolve()
      expect(await terminalWrite.promise).toEqual(expect.objectContaining({ message: 'terminal budget unavailable' }))
      expect((await execution).ok).toBe(true)
      fx.native.exec('DROP TRIGGER fail_terminal_budget')
      // New store and runtime over the same SQLite data; do not replay the old attempt.
      const reopened = createSqliteRunBudgetStore(fx.provider)
      let dispatched = 0
      const resumed = createAssistantRuntime({ persistence: createSqliteAssistantRunPersistence(fx.provider), governance: governance(reopened, 20),
        providerGateway: { describe: () => undefined, async *stream(_, options) {
          await options.onExecutionTarget?.(target('second'))
          dispatched++
          yield { type: 'text-delta', text: 'new attempt' }
        } }, clock: { now: () => 20 }, ids: { next: () => 'unused' } })
      const stopped = deferred<AssistantRun | undefined>()
      expect((await resumed.resume({ runId, onSettled: result => stopped.resolve(result.ok ? result.value : undefined) })).ok).toBe(true)
      const run = await stopped.promise
      expect({ id: run?.id, status: run?.status, reason: run?.lifecycleCheckpoint?.waitingReason }).toEqual(complete
        ? { id: runId, status: 'succeeded', reason: undefined }
        : { id: runId, status: 'paused', reason: 'budget_exhausted' })
      expect(dispatched).toBe(complete ? 1 : 0)
      expect(runBudgetTotals((await reopened.get(runId))!, 20)).toMatchObject({
        actualTokens: complete ? 18 : 0, chargedTokens: complete ? 318 : 300, modelRequests: complete ? 2 : 1,
      })
    } finally { release.resolve(); await execution; fx.native.close() }
  })

  it('keeps a document task text-only through SQLite restart, steering and an explicit resume', async () => {
    const fx = fixture(), entered = deferred(), release = deferred()
    const runId = asAssistantRunId('document-task')
    const agent = definition()
    agent.modelBinding.actionCapability = 'native_tool_calling'
    agent.allowedToolIds = ['write']; agent.delegateAgentIds = ['child']
    const scope = resolveAgentTaskScope(agent, { document: { documentId: 'note', revision: 'first', title: 'Notes' } })
    if (scope.blocked) throw new Error(scope.blocked)
    const initial = fx.runtime({ describe: () => undefined, async *stream() {
      entered.resolve(); await release.promise; yield { type: 'text-delta', text: 'discarded' }
    } })
    try {
      const completion = initial.execute({ runId, request, context, agentDefinition: scope.definition })
      await entered.promise
      expect((await initial.pause(runId)).ok).toBe(true)
      await completion
      const reopened = fixture(undefined, fx.native.serialize())
      try {
        const requests: ChatRequest[] = []
        const runtime = reopened.runtime(finalGateway(value => requests.push(value)))
        const paused = await reopened.persistence.get(runId)
        expect(paused?.agentDefinition).toMatchObject({ modelBinding: { actionCapability: 'text_only' },
          allowedToolIds: [], delegateAgentIds: [], children: { maxDepth: 0 } })
        const steered = await runtime.steer(runId, 'Only list deadlines')
        if (!steered.ok) throw new Error(steered.error.message)
        expect((await runtime.resume({ runId, expectedJournalSequence: paused!.journalSequence })).ok).toBe(false)
        let sessionBindings = 0
        const operations = { ...session(async () => ({ kind: 'no-operation' })), async forAgent() { sessionBindings++; return this } }
        const done = deferred<AssistantRun | undefined>()
        const resumed = await runtime.resume({ runId, expectedJournalSequence: steered.value.journalSequence,
          modelOperationSession: operations, onSettled: result => done.resolve(result.ok ? result.value : undefined) })
        expect(resumed.ok).toBe(true)
        expect((await done.promise)?.status).toBe('succeeded')
        expect(sessionBindings).toBe(0)
        expect(requests).toHaveLength(1)
        expect(requests[0].toolDefinitions ?? []).toEqual([])
        expect(requests[0].messages.at(-1)?.text).toBe('Only list deadlines')
      } finally { reopened.native.close() }
    } finally { release.resolve(); fx.native.close() }
  })

  it('dynamically delegates two independent children through the same kernel and persists scope and links', async () => {
    const fx = fixture(); const entered = deferred(); const release = deferred(); let childCount = 0; let rootCalls = 0
    const root = definition(); root.modelBinding.actionCapability = 'native_tool_calling'; root.delegateAgentIds = ['child']
    root.allowedToolIds = ['read']; root.knowledgeIds = ['shared']
    const child = { ...definition(), id: 'child', modelBinding: root.modelBinding, allowedToolIds: ['read', 'write'], knowledgeIds: ['shared', 'secret'], delegateAgentIds: ['third'] }
    const seen: unknown[] = []
    const readSession: AssistantModelOperationSession = { ...session(async () => ({ kind: 'no-operation' })), async forAgent(agent: unknown, options: unknown) { seen.push({ agent, options }); return this },
      async forIndependentChild(agent, candidate) { return candidate?.forAgent?.(agent, { independentReadOnly: true }) } }
    const runtime = fx.runtime({ describe: () => undefined, async *stream(value) {
      rootCalls++
      if (rootCalls === 1) {
        expect(value.toolDefinitions?.some((tool) => tool.name === DELEGATE_OPERATION)).toBe(true)
        yield { type: 'tool-call', toolCallId: 'delegation', toolName: DELEGATE_OPERATION, arguments: { tasks: [{ agentId: 'child', task: 'fact one' }, { agentId: 'child', task: 'fact two' }] } }
      } else { expect(value.messages.at(-1)?.text).toContain('child evidence'); yield { type: 'text-delta', text: 'root synthesis' } }
    } })
    const execution = runtime.execute({ runId: asAssistantRunId('root-delegation'), request, context, agentDefinition: root, modelOperationSession: readSession,
      agentResolver: { resolve: async () => child, bind: async (agent, task) => {
        expect(agent.allowedToolIds).toEqual(['read']); expect(agent.knowledgeIds).toEqual(['shared']); expect(agent.delegateAgentIds).toEqual([])
        return { request: { ...request, messages: [{ id: 'task', role: 'user', text: task }] }, context, modelOperationSession: readSession,
          providerGateway: { describe: () => undefined, async *stream(value) {
            expect(value.toolDefinitions?.some((tool) => tool.name === DELEGATE_OPERATION)).not.toBe(true)
            if (++childCount === 2) entered.resolve(); await release.promise; yield { type: 'text-delta', text: 'child evidence' }
          } } }
      } } })
    try {
      await entered.promise
      const pending = await fx.persistence.get(asAssistantRunId('root-delegation'))
      expect(pending?.delegation?.children).toHaveLength(2)
      release.resolve(); const result = await execution
      expect(result.ok && result.value.result?.outputText).toBe('root synthesis')
      const fresh = createSqliteAssistantRunPersistence(fx.provider)
      const saved = await fresh.get(asAssistantRunId('root-delegation'))
      const childRun = await fresh.get(saved!.delegation!.children[0].runId)
      expect(childRun).toMatchObject({ rootRunId: 'root-delegation', parentRunId: 'root-delegation', status: 'succeeded' })
      expect(projectRunSnapshot(childRun!)).toMatchObject({ rootRunId: 'root-delegation', parentRunId: 'root-delegation' })
      expect((await fresh.listRuns!()).filter((run) => run.parentRunId === 'root-delegation')).toHaveLength(2)
      expect((await runtime.resume({ runId: childRun!.id })).ok).toBe(false)
      expect(seen).toContainEqual(expect.objectContaining({ options: { independentReadOnly: true } }))
    } finally { release.resolve(); await execution; fx.native.close() }
  })

  it('persists a six-child cap and never replays an unknown delegation after restart', async () => {
    const fx = fixture(); let children = 0
    const root = definition(); root.modelBinding.actionCapability = 'validated_structured_actions'; root.delegateAgentIds = ['child']
    const runtime = fx.runtime({ describe: () => undefined, async *stream() {
      yield { type: 'text-delta', text: '<islemind_delegate>{"tasks":[{"agentId":"child","task":"independent"},{"agentId":"child","task":"independent"}]}</islemind_delegate>' }
    } })
    try {
      await runtime.execute({ runId: asAssistantRunId('bounded'), request, context, agentDefinition: root,
        agentResolver: { resolve: async () => ({ ...definition(), id: 'child' }), bind: async () => {
          children++; return { request, context, providerGateway: finalGateway() }
        } } })
      expect(children).toBe(6)
      const saved = await fx.persistence.get(asAssistantRunId('bounded'))
      expect(saved?.delegation?.children).toHaveLength(6)
      const restarted = fx.runtime(finalGateway(() => { throw new Error('must not dispatch') }))
      await restarted.recoverInterruptedRuns()
      expect((await restarted.resume({ runId: asAssistantRunId('bounded') })).ok).toBe(false)
      expect((await fx.persistence.get(asAssistantRunId('bounded')))?.delegation?.children).toHaveLength(6)
    } finally { fx.native.close() }
  })

  it('root cancellation prevents late child output and cancels both child runs', async () => {
    const fx = fixture(); const entered = deferred(); const release = deferred(); let count = 0
    const root = definition(); root.modelBinding.actionCapability = 'native_tool_calling'; root.delegateAgentIds = ['child']
    const runtime = fx.runtime({ describe: () => undefined, async *stream() {
      yield { type: 'tool-call', toolCallId: 'delegate', toolName: DELEGATE_OPERATION, arguments: { tasks: [{ agentId: 'child', task: 'one' }, { agentId: 'child', task: 'two' }] } }
    } })
    const execution = runtime.execute({ runId: asAssistantRunId('cancel-parent'), request, context, agentDefinition: root,
      agentResolver: { resolve: async () => ({ ...definition(), id: 'child' }), bind: async () => ({ request, context,
        providerGateway: { describe: () => undefined, async *stream() { if (++count === 2) entered.resolve(); await release.promise; yield { type: 'text-delta', text: 'late' } } },
      }) } })
    try {
      await entered.promise; await runtime.cancel(asAssistantRunId('cancel-parent')); await execution
      const runs = await fx.persistence.listRuns!()
      expect(runs).toHaveLength(3); expect(runs.every((run) => run.status === 'cancelled')).toBe(true)
    } finally { release.resolve(); await execution; fx.native.close() }
  })

  it('independent review is opt-in for research/artifact only and bounded to two reworks', async () => {
    const fx = fixture(); let rootCalls = 0; let reviews = 0
    const root = definition(); root.reviewerPolicy = { mode: 'read_only', agentId: 'reviewer', maxReviews: 2 }
    const runtime = fx.runtime({ describe: () => undefined, async *stream() { rootCalls++; yield { type: 'text-delta', text: 'draft' } } })
    const resolver = { resolve: async () => ({ ...definition(), id: 'reviewer' }), bind: async (_agent: unknown, task: string) => {
      expect(task).toContain('Independently review'); expect(task).toContain('Draft:\ndraft')
      return { request: { ...request, messages: [{ id: 'review', role: 'user' as const, text: task }] }, context,
        providerGateway: { describe: () => undefined, async *stream() { reviews++; yield { type: 'text-delta' as const, text: '{"verdict":"rework","feedback":"cite the source"}' } } } }
    } }
    try {
      const chat = await runtime.execute({ request, context, agentDefinition: root, agentResolver: resolver })
      expect(chat.ok).toBe(true); expect(rootCalls).toBe(1); expect(reviews).toBe(0)
      const research = await runtime.execute({ request, context, agentDefinition: root, agentResolver: resolver, taskKind: 'research' })
      expect(research.ok && research.value.status).toBe('succeeded')
      expect(research.ok && research.value.delegation).toMatchObject({ reviewCount: 2, reworkCount: 2 })
      expect(rootCalls).toBe(4); expect(reviews).toBe(2)
      const fresh = createSqliteAssistantRunPersistence(fx.provider)
      expect(research.ok && (await fresh.get(research.value.id))?.delegation).toMatchObject({ reviewCount: 2, reworkCount: 2 })
    } finally { fx.native.close() }
  })

  it.each([
    { verdict: ['rework'], feedback: 'array must not pass' },
    { verdict: ['pass'], feedback: 'array must not pass' },
    { verdict: 'pass', feedback: 'extra fields must not pass', approved: true },
  ])('rejects a malformed independent review envelope: %j', async (verdict) => {
    const fx = fixture(); const root = definition(); root.reviewerPolicy = { mode: 'read_only', agentId: 'reviewer', maxReviews: 2 }
    try {
      const runtime = fx.runtime(finalGateway())
      const result = await runtime.execute({ runId: asAssistantRunId('invalid-review'), request, context, agentDefinition: root, taskKind: 'research',
        agentResolver: { resolve: async () => ({ ...definition(), id: 'reviewer' }), bind: async () => ({ request, context,
          providerGateway: { describe: () => undefined, async *stream() { yield { type: 'text-delta', text: JSON.stringify(verdict) } } },
        }) } })
      expect(result.ok).toBe(false)
      const saved = await fx.persistence.get(asAssistantRunId('invalid-review'))
      expect(saved?.status).toBe('failed'); expect(saved?.delegation).toMatchObject({ reviewCount: 1, reworkCount: 0 })
    } finally { fx.native.close() }
  })

  it('resumes a delegation-only root from its settled child receipt without a Tasks session or child replay', async () => {
    const fx = fixture(); let rootCalls = 0; let children = 0
    const root = definition(); root.modelBinding.actionCapability = 'validated_structured_actions'; root.delegateAgentIds = ['child']
    const runId = asAssistantRunId('receipt-pause')
    const runtime = fx.runtime({ describe: () => undefined, async *stream() {
      rootCalls++
      if (rootCalls === 1) yield { type: 'text-delta', text: '<islemind_delegate>{"tasks":[{"agentId":"child","task":"fact"}]}</islemind_delegate>' }
      else yield { type: 'text-delta', text: 'final synthesis' }
    } })
    const resolver = { resolve: async () => ({ ...definition(), id: 'child' }), bind: async () => {
      children++; return { request, context, providerGateway: finalGateway() }
    } }
    let pause: Promise<unknown> | undefined
    const unsubscribe = runtime.subscribe(({ run, journalEntry }) => {
      if (run.id === runId && journalEntry.type === 'model-operation.selected') pause = runtime.pause(runId)
    })
    try {
      const paused = await runtime.execute({ runId, request, context, agentDefinition: root, agentResolver: resolver })
      await pause; unsubscribe()
      expect(paused.ok && paused.value.status).toBe('paused')
      expect((await fx.persistence.get(runId))?.lifecycleCheckpoint).toMatchObject({ phase: 'ready', effectCertainty: 'settled', requiresOperationSession: false })
      const resumed = await runtime.resume({ runId, agentResolver: resolver })
      expect(resumed.ok).toBe(true)
      // Public resume returns after admission; await its terminal projection.
      for (let index = 0; index < 20 && (await fx.persistence.get(runId))?.status === 'running'; index++) await new Promise((resolve) => setTimeout(resolve, 0))
      expect((await fx.persistence.get(runId))?.status).toBe('succeeded')
      expect(children).toBe(1); expect(rootCalls).toBe(2)
    } finally { unsubscribe(); fx.native.close() }
  })
  it('admission refusal becomes a durable resumable pause rather than a provider failure', async () => {
    const fx = fixture(); const runId = asAssistantRunId('budget-pause')
    const runtime = createAssistantRuntime({ persistence: fx.persistence, clock: { now: () => 10 }, ids: { next: () => 'unused' },
      providerGateway: { describe: () => undefined, async *stream() { throw new Error('denied') } },
      governance: { created: async () => {}, lifecycle: async () => {}, beforeAttempt: async () => {},
        admissionPauseReason: (error) => error instanceof Error && error.message === 'denied' ? 'budget_exhausted' : undefined } })
    try {
      const result = await runtime.execute({ runId, request, context })
      expect(result.ok && result.value.status).toBe('paused')
      const saved = await fx.persistence.get(runId)
      expect(saved?.failure).toBeUndefined()
      expect(saved?.lifecycleCheckpoint?.waitingReason).toBe('budget_exhausted')
      expect(saved?.lifecycleCheckpoint?.recovery).toBe('resumable')
    } finally { fx.native.close() }
  })
  it('queued steering survives pause and external cancellation waits for an offline control', async () => {
    const fx = fixture(); const entered = deferred(); const release = deferred(); const parent = new AbortController()
    const runId = asAssistantRunId('control-queue'); const runtime = fx.runtime({ describe: () => undefined, async *stream() { entered.resolve(); await release.promise } })
    const append = fx.persistence.appendAndSave.bind(fx.persistence)
    let blocked = deferred(); let unblock = deferred()
    fx.persistence.appendAndSave = async (...args) => {
      if (args[0].type === 'run.steered') { blocked.resolve(); await unblock.promise }
      return append(...args)
    }
    try {
      const completion = runtime.execute({ runId, request, context, cancellationSignal: parent.signal }); await entered.promise
      const steering = runtime.steer(runId, 'keep this instruction'); await blocked.promise
      const pausing = runtime.pause(runId); unblock.resolve()
      await steering; await pausing; await completion
      expect((await runtime.getRun(runId))?.lifecycleCheckpoint?.steering[0].text).toBe('keep this instruction')
      blocked = deferred(); unblock = deferred()
      const moreSteering = runtime.steer(runId, 'another instruction'); await blocked.promise
      const cancelled = deferred(); runtime.subscribe(({ run }) => { if (run.status === 'cancelled') cancelled.resolve() })
      parent.abort(); unblock.resolve(); await moreSteering; await cancelled.promise
      expect((await runtime.getRun(runId))?.status).toBe('cancelled')
    } finally { unblock.resolve(); release.resolve(); fx.native.close() }
  })
  it('returns the durable pause and retains parent cancellation while waiting', async () => {
    const fx = fixture(); const entered = deferred(); const release = deferred()
    const parent = new AbortController(); const runId = asAssistantRunId('pause-parent')
    const runtime = fx.runtime({ describe: () => undefined, async *stream() { entered.resolve(); await release.promise } })
    try {
      const stopped = deferred()
      runtime.subscribe(({ run }) => { if (run.status === 'cancelled') stopped.resolve() })
      const completion = runtime.execute({ runId, request, context, cancellationSignal: parent.signal })
      await entered.promise
      expect((await runtime.pause(runId)).ok).toBe(true)
      const result = await completion
      expect(result.ok && result.value.status).toBe('paused')
      parent.abort(); await stopped.promise
      expect((await runtime.getRun(runId))?.status).toBe('cancelled')
    } finally { release.resolve(); fx.native.close() }
  })

  it('a normally settling Rich executor preserves pause and its initial safe request', async () => {
    const fx = fixture(); const entered = deferred(); const release = deferred()
    const runId = asAssistantRunId('rich-pause-settle'); const runtime = fx.runtime(finalGateway())
    try {
      const completion = runtime.executeActivity({ runId, request, context, kind: 'chat', conversationId: request.conversationId,
        providerId: request.providerId, model: request.model, executor: { async execute() { entered.resolve(); await release.promise; return { outputText: 'late' } } } })
      await entered.promise; await runtime.pause(runId); release.resolve()
      const result = await completion
      expect(result.ok && result.value.status).toBe('paused')
      expect((await runtime.getRun(runId))?.lifecycleCheckpoint?.request).toEqual(request)
      const finished = deferred(); runtime.subscribe(({ run }) => { if (run.status === 'succeeded') finished.resolve() })
      expect((await runtime.resume({ runId })).ok).toBe(true); await finished.promise
    } finally { release.resolve(); fx.native.close() }
  })

  it('commits the finalized Rich snapshot, receipt, and checkpoint together before first dispatch', async () => {
    const fx = fixture(); const runId = asAssistantRunId('rich-first-dispatch'); const runtime = fx.runtime(finalGateway())
    const dispatched: ChatRequest[] = []
    try {
      const outcome = await runtime.executeActivity({ ...deferredActivity, runId, executor: {
        async execute({ checkpointFirstProviderDispatch, checkpointTextDelta }) {
          expect((await fx.persistence.list(runId)).map(entry => entry.type)).toEqual(['run.created', 'run.started'])
          expect(await fx.persistence.getRequestSnapshot(runId)).toBeUndefined()
          expect((await fx.persistence.get(runId))?.lifecycleCheckpoint).toBeUndefined()
          await expect(checkpointTextDelta!('premature stream')).rejects.toThrow('not been checkpointed')
          const commit = checkpointFirstProviderDispatch!(firstDispatch)
          await expect(checkpointFirstProviderDispatch!({ ...firstDispatch, request })).rejects.toThrow('already been submitted')
          await commit
          const reopened = createSqliteAssistantRunPersistence(fx.provider)
          const snapshot = await reopened.getRequestSnapshot(runId)
          const journal = await reopened.list(runId)
          expect(journal[2]).toMatchObject({ type: 'run.checkpointed', data: { firstProviderDispatch: true } })
          expect(snapshot).toMatchObject({ request: firstDispatch.request, contextReceipt: firstDispatch.contextReceipt,
            capturedAt: journal[2].occurredAt })
          expect((await reopened.get(runId))?.lifecycleCheckpoint).toMatchObject({ phase: 'provider', stepIndex: 0,
            request: firstDispatch.request, requestHash: snapshot?.requestHash, capabilityRevision: snapshot?.capabilityRevision })
          dispatched.push(firstDispatch.request)
          await checkpointTextDelta!('from the main provider')
          return {}
        },
      } })
      expect(outcome).toMatchObject({ ok: true, value: { result: { outputText: 'from the main provider' } } })
      expect(dispatched).toEqual([firstDispatch.request])
    } finally { fx.native.close() }
  })

  it('rolls back a failed first Rich checkpoint without dispatching or leaving a resumable request', async () => {
    const fx = fixture(); const runId = asAssistantRunId('rich-first-dispatch-rollback'); let dispatches = 0
    try {
      await fx.persistence.listRecoverable()
      fx.native.exec(`CREATE TRIGGER fail_first_dispatch BEFORE INSERT ON assistant_run_journal
        WHEN NEW.type = 'run.checkpointed' AND json_extract(NEW.dataJson, '$.firstProviderDispatch') = 1
        BEGIN SELECT RAISE(ABORT, 'Interrupted before first dispatch commit'); END;`)
      const result = await fx.runtime(finalGateway()).executeActivity({ ...deferredActivity, runId, executor: {
        async execute({ checkpointFirstProviderDispatch }) {
          await checkpointFirstProviderDispatch!(firstDispatch)
          dispatches++
          return {}
        },
      } })
      expect(result).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
      expect(dispatches).toBe(0)
      expect(await fx.persistence.getRequestSnapshot(runId)).toBeUndefined()
      expect((await fx.persistence.get(runId))?.lifecycleCheckpoint).toBeUndefined()
      expect((await fx.persistence.list(runId)).map(entry => entry.type)).toEqual(['run.created', 'run.started'])
      const recovery = fx.runtime(finalGateway(() => { dispatches++ }))
      expect(await recovery.recoverInterruptedRuns()).toMatchObject({ ok: true,
        value: [{ id: runId, status: 'failed', failure: { code: 'interrupted' } }] })
      expect((await recovery.resume({ runId })).ok).toBe(false)
      expect(dispatches).toBe(0)
    } finally { fx.native.close() }
  })

  it.each(['local-structured-v2', 'application-model-summary'] as const)(
    'recovers a deferred Rich request after restart without repeating the summary (%s)', async strategy => {
    const fx = fixture(); const runId = asAssistantRunId('rich-first-dispatch-restart')
    let summaries = 0; const requests: ChatRequest[] = []
    const final = { ...firstDispatch, contextReceipt: { ...firstDispatch.contextReceipt,
      compression: { ...firstDispatch.contextReceipt.compression, strategy } } }
    try {
      await fx.persistence.listRecoverable()
      fx.native.exec(`CREATE TRIGGER fail_terminal_result BEFORE INSERT ON assistant_run_journal
        WHEN NEW.type = 'run.failed' BEGIN SELECT RAISE(ABORT, 'Process lost after first dispatch commit'); END;`)
      const gateway = finalGateway(value => requests.push(value))
      const result = await fx.runtime(gateway).executeActivity({ ...deferredActivity, runId, executor: {
        async execute({ checkpointFirstProviderDispatch }) {
          summaries++
          await checkpointFirstProviderDispatch!(final)
          throw new Error('Interrupted before entering the main provider')
        },
      } })
      expect(result).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
      expect(requests).toEqual([])
      const reopened = fx.runtime(gateway); const finished = deferred()
      reopened.subscribe(({ run }) => { if (run.status === 'succeeded') finished.resolve() })
      const expectsResume = strategy === 'local-structured-v2'
      expect(await reopened.recoverInterruptedRuns()).toMatchObject({ ok: true, value: [{ id: runId, status: 'paused',
        lifecycleCheckpoint: { recovery: expectsResume ? 'resumable' : 'reconciliation-required' } }] })
      expect(await fx.persistence.getRequestSnapshot(runId)).toMatchObject(final)
      const resumed = await reopened.resume({ runId })
      if (expectsResume) {
        expect(resumed.ok).toBe(true)
        await finished.promise
        expect(requests).toEqual([final.request])
      } else {
        expect(resumed).toMatchObject({ ok: false, error: { code: 'run_not_active' } })
        expect((await fx.persistence.list(runId)).map(entry => entry.type))
          .toEqual(['run.created', 'run.started', 'run.checkpointed', 'run.paused'])
        expect(requests).toEqual([])
        expect(await reopened.cancel(runId)).toMatchObject({ ok: true, value: { status: 'cancelled' } })
      }
      expect(summaries).toBe(1)
    } finally { fx.native.close() }
  })

  it.each(['authorized', 'binding-rejected', 'scope-mismatch', 'route-already-recorded', 'route-write-failed',
    'second-target', 'trace-only', 'early-text'] as const)(
    'requires fresh authority to dispatch the exact saved summary after restart (%s)', async variant => {
      let fx = fixture()
      const runId = asAssistantRunId('summary-bound-first-dispatch')
      const identity = { providerId: request.providerId, model: request.model, credentialSource: { kind: 'group' as const, groupId: 'original' },
        endpointVariant: 'compatible', protocolAdapterId: 'openai-compatible-chat' as const }
      const scope = { scopeId: 'original-slot', epoch: 'first-epoch' }
      const summaryRecovery = { schema: 'islemind.application-summary-recovery.v1' as const, identity, scope,
        bodyDigest: createHash('sha256').update(JSON.stringify(firstDispatch.request)).digest('hex') }
      const final = { ...firstDispatch, summaryRecovery, contextReceipt: { ...firstDispatch.contextReceipt,
        contextPolicy: { schema: 'islemind.context-policy-receipt.v1' as const, mode: 'auto' as const,
          threshold: 0.75, source: 'global' as const, requestBudgetTokens: 100,
          enabled: true, strategy: 'application-model-summary', modelSummaryEnabled: true } } }
      const transfers: ChatRequest[] = []
      const readReopened = () => fx.persistence
      let bindingReads = 0
      let genericCalls = 0
      let summaryCalls = 0
      try {
        await fx.persistence.listRecoverable()
        fx.native.exec(`CREATE TRIGGER fail_terminal_summary BEFORE INSERT ON assistant_run_journal
          WHEN NEW.type = 'run.failed' BEGIN SELECT RAISE(ABORT, 'Process lost after first dispatch commit'); END;`)
        const generic = finalGateway(() => { genericCalls++ })
        const initial = await fx.runtime(generic).executeActivity({ ...deferredActivity, runId, executor: {
          async execute({ checkpointFirstProviderDispatch, recordProviderExecutionTarget }) {
            summaryCalls++
            await checkpointFirstProviderDispatch!(final)
            if (variant === 'route-already-recorded') {
              await recordProviderExecutionTarget!({ ...identity, providerId: 'live-fallback', scope, attemptId: 'original-attempt' })
            }
            throw new Error('Process stopped without a reply')
          },
        } })
        expect(initial).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
        fx.native.exec('DROP TRIGGER fail_terminal_summary')
        const reopenedDb = fixture(undefined, fx.native.serialize())
        fx.native.close()
        fx = reopenedDb
        const reopened = fx.runtime(generic)
        expect(await reopened.recoverInterruptedRuns()).toMatchObject({ ok: true, value: [{ id: runId, status: 'paused' }] })
        const paused = (await readReopened().get(runId))!
        expect(paused.lifecycleCheckpoint?.summaryRecovery).toEqual(variant === 'route-already-recorded' ? undefined : summaryRecovery)
        expect(await reopened.resume({ runId, expectedJournalSequence: paused.journalSequence })).toMatchObject({ ok: false })
        const rejectStale = async () => { bindingReads++; return undefined }
        expect(await reopened.resume({ runId, bindSummaryRecovery: rejectStale })).toMatchObject({ ok: false })
        expect(await reopened.resume({ runId, expectedJournalSequence: paused.journalSequence - 1,
          bindSummaryRecovery: rejectStale })).toMatchObject({ ok: false })
        if (paused.lifecycleCheckpoint?.summaryRecovery) expect(await reopened.steer(runId, 'change the saved body')).toMatchObject({ ok: false })
        if (variant === 'route-write-failed') fx.native.exec(`CREATE TRIGGER fail_summary_route BEFORE INSERT ON assistant_run_journal
          WHEN NEW.type = 'provider.route-selected' BEGIN SELECT RAISE(ABORT, 'Route storage failed'); END;`)
        const settled = deferred<Parameters<NonNullable<import('../contracts').ResumeAssistantRunInput['onSettled']>>[0]>()
        const resumed = await reopened.resume({ runId, expectedJournalSequence: paused.journalSequence,
          onSettled: settled.resolve,
          async bindSummaryRecovery(authority) {
            bindingReads++
            expect(authority.run.id).toBe(runId)
            expect(authority.checkpoint.summaryRecovery).toEqual(summaryRecovery)
            expect(authority.contextReceipt).toEqual(final.contextReceipt)
            expect(authority.checkpoint.request).toEqual(final.request)
            if (variant === 'binding-rejected') return undefined
            const providerGateway: ProviderGateway = { describe: () => undefined, async *stream(value, options) {
              expect(value).toEqual(final.request)
              expect(options.fallbackRoutes ?? []).toEqual([])
              expect(options.fallbackProviderIds ?? []).toEqual([])
              yield { type: 'trace', traceId: 'prepare', traceType: 'request', traceStatus: 'done' }
              if (variant === 'trace-only') return
              if (variant === 'early-text') yield { type: 'text-delta', text: 'Unbound output' }
              await options.onExecutionTarget!({ ...identity, scope: variant === 'scope-mismatch' ? { ...scope, epoch: 'replacement' } : scope,
                attemptId: 'resumed-attempt' })
              expect((await readReopened().get(runId))?.lifecycleCheckpoint?.summaryRecovery).toBeUndefined()
              transfers.push(value)
              if (variant === 'second-target') {
                await options.onExecutionTarget!({ ...identity, scope, attemptId: 'duplicate-attempt' })
                transfers.push(value)
              }
              yield { type: 'text-delta', text: 'Recovered exact request' }
            } }
            return providerGateway
          },
        })
        const outcome = await settled.promise
        expect(bindingReads).toBe(variant === 'route-already-recorded' ? 0 : 1)
        expect(summaryCalls).toBe(1)
        expect(genericCalls).toBe(0)
        const last = await readReopened().get(runId)
        const journal = await readReopened().list(runId)
        expect(journal.some(entry => entry.type === 'stream.event' && entry.data?.traceId === 'prepare')).toBe(false)
        if (variant === 'authorized') {
          expect(resumed.ok).toBe(true)
          expect(transfers).toEqual([final.request])
          expect(last).toMatchObject({ status: 'succeeded', result: { outputText: 'Recovered exact request' } })
        } else {
          expect(transfers).toEqual(variant === 'second-target' ? [final.request] : [])
          if (variant === 'route-write-failed') {
            expect(outcome).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
            expect(last?.lifecycleCheckpoint?.summaryRecovery).toEqual(summaryRecovery)
            expect(journal.some(entry => entry.type === 'provider.route-selected')).toBe(false)
          } else if (variant === 'trace-only' || variant === 'early-text') {
            expect(outcome).toMatchObject({ ok: false, error: { code: 'provider_failed' } })
            expect(last?.status).toBe('failed')
            expect(journal.some(entry => entry.type === 'provider.route-selected' || entry.type === 'stream.event')).toBe(false)
          } else {
            expect(last?.status).toBe(variant === 'scope-mismatch' || variant === 'second-target' ? 'failed' : 'paused')
          }
        }
      } finally { fx.native.close() }
    },
  )

  it('rejects first Rich request capture after an explicit pause during the summary', async () => {
    const fx = fixture(); const runId = asAssistantRunId('rich-first-dispatch-paused'); const runtime = fx.runtime(finalGateway())
    const entered = deferred(); const release = deferred(); let dispatches = 0
    try {
      const completion = runtime.executeActivity({ ...deferredActivity, runId, executor: {
        async execute({ checkpointFirstProviderDispatch }) {
          entered.resolve(); await release.promise
          await checkpointFirstProviderDispatch!(firstDispatch)
          dispatches++
          return {}
        },
      } })
      await entered.promise
      expect((await runtime.pause(runId)).ok).toBe(true)
      release.resolve()
      expect(await completion).toMatchObject({ ok: true, value: { status: 'paused' } })
      expect(dispatches).toBe(0)
      expect(await fx.persistence.getRequestSnapshot(runId)).toBeUndefined()
      expect((await runtime.resume({ runId })).ok).toBe(false)
    } finally { release.resolve(); fx.native.close() }
  })

  it('blocks first Rich dispatch when the external signal aborts during checkpoint commit', async () => {
    const fx = fixture(); const runId = asAssistantRunId('rich-first-dispatch-cancelled'); const runtime = fx.runtime(finalGateway())
    const controller = new AbortController(); let dispatches = 0
    try {
      const result = await runtime.executeActivity({ ...deferredActivity, runId, cancellationSignal: controller.signal,
        onPersisted({ journalEntry }) {
          if (journalEntry.data?.firstProviderDispatch === true) controller.abort()
        },
        executor: { async execute({ checkpointFirstProviderDispatch }) {
          await checkpointFirstProviderDispatch!(firstDispatch)
          dispatches++
          return {}
        } },
      })
      expect(result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
      expect((await fx.persistence.get(runId))?.status).toBe('cancelled')
      expect(await fx.persistence.getRequestSnapshot(runId)).toMatchObject({ request: firstDispatch.request })
      expect(dispatches).toBe(0)
    } finally { fx.native.close() }
  })

  it('accepted steering produces a bounded next turn even without tools', async () => {
    const fx = fixture(); const entered = deferred(); const release = deferred(); const requests: ChatRequest[] = []
    const runtime = fx.runtime({ describe: () => undefined, async *stream(value) {
      requests.push(value); if (requests.length === 1) { entered.resolve(); await release.promise }
      yield { type: 'text-delta', text: requests.length === 1 ? 'first answer' : 'revised answer' }
    } })
    const runId = asAssistantRunId('steer-text')
    try {
      const completion = runtime.execute({ runId, request, context, responseMessageId: 'reply' }); await entered.promise
      expect(runtime.getSteerableResponse?.(request.conversationId, 'reply')).toBe(runId)
      expect(runtime.getSteerableResponse?.('other', 'reply')).toBeUndefined()
      expect(runtime.getSteerableResponse?.(request.conversationId, 'old')).toBeUndefined()
      const accepted = await Promise.all([runtime.steer(runId, 'shorter please'), runtime.steer(runId, 'in French')])
      expect(accepted.map(value => value.ok)).toEqual([true, true]); release.resolve()
      const result = await completion
      expect(requests).toHaveLength(2)
      expect(requests[1].messages.slice(-2).map(message => message.text)).toEqual(['shorter please', 'in French'])
      expect(requests[1].messages.at(-1)?.id).not.toBe(requests[1].messages.at(-2)?.id)
      expect(runtime.getSteerableResponse?.(request.conversationId, 'reply')).toBeUndefined()
      expect(result.ok && result.value.result?.outputText).toBe('revised answer')
      expect(result.ok && result.value.lifecycleCheckpoint?.steering).toHaveLength(0)
    } finally { release.resolve(); fx.native.close() }
  })

  it('a live pre-dispatch pause restores safety without clearing a crashed effect fence', async () => {
    const fx = fixture(); const runId = asAssistantRunId('before-operation'); const runtime = fx.runtime(finalGateway())
    let effects = 0
    const detach = runtime.subscribe(({ run, journalEntry }) => {
      if (journalEntry.type === 'run.checkpointed' && run.lifecycleCheckpoint?.phase === 'operation') void runtime.pause(runId)
    })
    try {
      const result = await runtime.execute({ runId, request, context, modelOperationSession: session(async () => { effects++; return { kind: 'no-operation' } }) })
      expect(effects).toBe(0)
      expect(result.ok && result.value.status).toBe('paused')
      expect(result.ok && result.value.lifecycleCheckpoint?.recovery).toBe('resumable')
    } finally { detach(); fx.native.close() }
  })
  it('public start freezes the Agent and returns before model completion; cancellation fences late output', async () => {
    const fx = fixture()
    const entered = deferred()
    const release = deferred()
    let signal: AbortSignal | undefined
    const agent = definition()
    agent.instructions = 'frozen instructions'
    let wire: ChatRequest | undefined
    const runtime = fx.runtime({ describe: () => undefined, async *stream(value, options) {
      wire = value; signal = options.signal; entered.resolve(); await release.promise
      yield { type: 'text-delta', text: 'too late' }
    } })
    try {
      const started = await runtime.start({ request, context, agentDefinition: agent })
      expect(started.ok).toBe(true)
      if (!started.ok) return
      agent.instructions = 'mutated settings'
      await entered.promise
      expect(wire?.systemPrompt).toBe('frozen instructions')
      expect((await runtime.getRun(started.value.id))?.agentDefinition?.instructions).toBe('frozen instructions')
      expect((await runtime.cancel(started.value.id)).ok).toBe(true)
      expect(signal?.aborted).toBe(true)
      release.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
      const saved = (await runtime.getRun(started.value.id))!
      expect(saved.status).toBe('cancelled')
      expect(saved.checkpoint?.outputText).not.toContain('too late')
      expect((await fx.persistence.list(saved.id)).at(-1)?.type).toBe('run.cancelled')
      expect(JSON.stringify(projectRunSnapshot(saved))).not.toContain('frozen instructions')
    } finally { release.resolve(); fx.native.close() }
  })

  it('pauses an uncooperative model; persists steering and explicitly resumes from the safe request', async () => {
    const fx = fixture()
    const entered = deferred()
    const release = deferred()
    const runId = asAssistantRunId('pause-model')
    let originalSignal: AbortSignal | undefined
    const runtime = fx.runtime({ describe: () => undefined, async *stream(_request, options) {
      originalSignal = options.signal; entered.resolve(); await release.promise
      yield { type: 'text-delta', text: 'stale' }
    } })
    try {
      const completion = runtime.execute({ runId, request, context })
      await entered.promise
      expect((await runtime.pause(runId)).ok).toBe(true)
      expect(originalSignal?.aborted).toBe(true)
      expect((await completion).ok).toBe(true)
      expect((await runtime.steer(runId, 'use a shorter answer')).ok).toBe(true)
      const reopened = createSqliteAssistantRunPersistence(fx.provider)
      expect((await reopened.get(runId))?.lifecycleCheckpoint?.steering[0].text).toBe('use a shorter answer')
      let resumedRequest: ChatRequest | undefined
      const resumedRuntime = fx.runtime(finalGateway((value) => { resumedRequest = value }))
      const finished = deferred()
      resumedRuntime.subscribe(({ run }) => { if (run.status === 'succeeded') finished.resolve() })
      expect((await resumedRuntime.resume({ runId })).ok).toBe(true)
      await finished.promise
      expect(resumedRequest?.messages.at(-1)?.text).toBe('use a shorter answer')
      expect((await reopened.get(runId))?.result?.outputText).toBe('done')
      expect((await reopened.get(runId))?.lifecycleCheckpoint?.steering).toHaveLength(0)
    } finally { release.resolve(); fx.native.close() }
  })

  it('does not resume a paused run after its cancelled terminal write fails', async () => {
    const fx = fixture()
    const entered = deferred()
    const release = deferred()
    const settled = deferred()
    const runId = asAssistantRunId('cancelled-pause-write-fault')
    let dispatched = 0
    const gateway = finalGateway(() => { dispatched++ })
    const runtime = fx.runtime(gateway)
    const append = fx.persistence.appendAndSave.bind(fx.persistence)
    let completion: ReturnType<typeof runtime.executeActivity> | undefined
    try {
      completion = runtime.executeActivity({ runId, request, context, kind: 'chat', conversationId: request.conversationId,
        providerId: request.providerId, model: request.model, executor: { async execute() {
          entered.resolve(); await release.promise; return { outputText: 'discarded' }
        } } })
      await entered.promise
      expect((await runtime.pause(runId)).ok).toBe(true)
      release.resolve()
      expect(await completion).toMatchObject({ ok: true, value: { status: 'paused' } })
      let failCancellation = true
      fx.persistence.appendAndSave = async (...args) => {
        if (failCancellation && args[0].type === 'run.cancelled') {
          failCancellation = false
          throw new Error('Cancellation persistence failed')
        }
        return append(...args)
      }
      expect(await runtime.cancel(runId)).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
      const stopping = await fx.persistence.get(runId)
      expect(stopping?.status).toBe('paused')
      expect(typeof stopping?.cancellationRequestedAt).toBe('number')
      const before = await fx.persistence.list(runId)
      expect(before.filter(entry => entry.type === 'run.cancellation-requested')).toHaveLength(1)
      expect(before.some(entry => entry.type === 'run.cancelled')).toBe(false)
      fx.persistence.appendAndSave = append

      const restarted = fx.runtime(gateway)
      const result = await restarted.resume({ runId, onSettled: () => settled.resolve() })
      await settled.promise
      expect(result).toMatchObject({ ok: false, error: { code: 'run_not_active' } })
      expect(dispatched).toBe(0)
      const after = await fx.persistence.list(runId)
      expect(after.some(entry => entry.type === 'run.resumed' || entry.type === 'run.confirmation-resolved')).toBe(false)
      fx.advance(1_000)
      expect(await restarted.cancel(runId)).toMatchObject({ ok: true, value: { status: 'cancelled' } })
      expect((await fx.persistence.list(runId)).slice(before.length).map(entry => entry.type)).toEqual(['run.cancelled'])
      expect((await fx.persistence.get(runId))?.cancellationRequestedAt).toBe(stopping?.cancellationRequestedAt)
      expect(dispatched).toBe(0)
    } finally {
      entered.resolve(); release.resolve(); settled.resolve()
      fx.persistence.appendAndSave = append
      await completion
      fx.native.close()
    }
  })

  it('recovers a paused cancellation after its terminal write fails without recovering an ordinary pause', async () => {
    const fx = fixture()
    const cancelledId = asAssistantRunId('recover-paused-cancellation')
    const pausedId = asAssistantRunId('keep-ordinary-pause')
    let dispatched = 0; let effects = 0
    const runtime = fx.runtime(finalGateway(() => { dispatched++ }))
    const operations = session(async () => { effects++; return { kind: 'no-operation' } })
    const append = fx.persistence.appendAndSave.bind(fx.persistence)
    async function pauseRun(runId: typeof pausedId) {
      const entered = deferred()
      const release = deferred()
      const completion = runtime.execute({ runId, request, context, modelOperationSession: operations,
        providerGateway: { describe: () => undefined, async *stream() {
          entered.resolve(); await release.promise; yield { type: 'text-delta', text: 'late output' }
        } } })
      try {
        await entered.promise
        expect((await runtime.pause(runId)).ok).toBe(true)
        expect(await completion).toMatchObject({ ok: true, value: { status: 'paused' } })
      } finally { entered.resolve(); release.resolve(); await completion }
    }
    try {
      await pauseRun(cancelledId)
      await pauseRun(pausedId)
      const ordinaryPause = await fx.persistence.get(pausedId)
      const ordinaryJournal = await fx.persistence.list(pausedId)
      let cancellationFailures = 2
      fx.persistence.appendAndSave = async (...args) => {
        if (cancellationFailures > 0 && args[0].type === 'run.cancelled') {
          cancellationFailures--
          throw new Error('Cancellation persistence failed')
        }
        return append(...args)
      }
      expect(await runtime.cancel(cancelledId)).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
      const cancellationRequested = await fx.persistence.get(cancelledId)
      expect(cancellationRequested).toMatchObject({ status: 'paused', cancellationRequestedAt: expect.any(Number) })
      const before = await fx.persistence.list(cancelledId)
      expect(before.filter(entry => entry.type === 'run.cancellation-requested')).toHaveLength(1)
      expect(before.some(entry => entry.type === 'run.cancelled')).toBe(false)

      const restarted = fx.runtime(finalGateway(() => { dispatched++ }))
      const failedRecovery = await restarted.recoverInterruptedRuns()
      expect(cancellationFailures).toBe(0)
      expect(await fx.persistence.get(cancelledId)).toEqual(cancellationRequested)
      expect(await fx.persistence.list(cancelledId)).toEqual(before)
      expect(await fx.persistence.get(pausedId)).toEqual(ordinaryPause)
      expect(await fx.persistence.list(pausedId)).toEqual(ordinaryJournal)
      expect(dispatched).toBe(0)
      expect(effects).toBe(0)
      expect(failedRecovery).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
      fx.persistence.appendAndSave = append
      const recovered = await restarted.recoverInterruptedRuns()
      expect(dispatched).toBe(0)
      expect(effects).toBe(0)
      expect(await fx.persistence.get(pausedId)).toEqual(ordinaryPause)
      expect(await fx.persistence.list(pausedId)).toEqual(ordinaryJournal)
      expect(recovered).toMatchObject({ ok: true, value: [{ id: cancelledId, status: 'cancelled' }] })
      expect(await fx.persistence.get(cancelledId)).toMatchObject({ status: 'cancelled', cancellationRequestedAt: expect.any(Number) })
      expect((await fx.persistence.list(cancelledId)).at(-1)?.type).toBe('run.cancelled')
      expect(await restarted.recoverInterruptedRuns()).toEqual({ ok: true, value: [] })
    } finally { fx.persistence.appendAndSave = append; fx.native.close() }
  })

  it('requires a Tasks-scoped session for an action Agent instead of treating its definition as permission', async () => {
    const fx = fixture()
    let dispatched = 0
    try {
      const agent = definition()
      agent.modelBinding.actionCapability = 'native_tool_calling'
      agent.allowedToolIds = ['write']
      const runtime = fx.runtime(finalGateway(() => { dispatched++ }))
      const result = await runtime.start({ request, context, agentDefinition: agent, modelOperationSession: session(async () => ({ kind: 'no-operation' })) })
      expect(result.ok).toBe(false)
      expect(dispatched).toBe(0)
      expect(await fx.persistence.listRecoverable()).toHaveLength(0)
    } finally { fx.native.close() }
  })

  it('pause during a tool is uncertain; only a definitive receipt permits continuation without replay', async () => {
    const fx = fixture()
    const entered = deferred()
    const release = deferred<AssistantModelOperationTurnOutcome>()
    const runId = asAssistantRunId('pause-effect')
    let effects = 0
    const operations = session(async () => { effects++; entered.resolve(); return release.promise })
    const runtime = fx.runtime(finalGateway())
    try {
      const completion = runtime.execute({ runId, request, context, modelOperationSession: operations })
      await entered.promise
      await runtime.pause(runId)
      expect((await runtime.getRun(runId))?.lifecycleCheckpoint?.recovery).toBe('reconciliation-required')
      expect((await runtime.resume({ runId, modelOperationSession: operations })).ok).toBe(false)
      release.resolve({ kind: 'continue', request: continuationRequest(), receipt: { status: 'succeeded' } })
      await completion
      expect((await runtime.getRun(runId))?.lifecycleCheckpoint?.effectCertainty).toBe('settled')
      let seen: ChatRequest | undefined
      const completed = deferred()
      runtime.subscribe(({ run }) => { if (run.status === 'succeeded') completed.resolve() })
      await runtime.resume({ runId, modelOperationSession: session(async () => ({ kind: 'no-operation' })), providerGateway: finalGateway((value) => { seen = value }) })
      await completed.promise
      expect(effects).toBe(1)
      expect(seen?.messages.some((message) => message.role === 'tool' && message.text === 'already completed')).toBe(true)
    } finally { fx.native.close() }
  })

  it('restart never dispatches an uncertain effect or replays a legacy run', async () => {
    const fx = fixture()
    let dispatched = 0
    try {
      for (const [id, phase] of [['uncertain', 'operation'], ['safe', 'provider']] as const) {
        await fx.persistence.save({ id: asAssistantRunId(id), engineVersion: 'islemind.harness.v1', kind: 'chat',
          conversationId: request.conversationId, providerId: request.providerId, model: request.model, contextSnapshotId: context.id,
          status: 'running', createdAt: 1, startedAt: 1, journalSequence: 0,
          lifecycleCheckpoint: createHarnessCheckpoint({ request: phase === 'provider' ? continuationRequest() : request,
            stepIndex: 1, outputText: '', streamEventCount: 0, phase,
            effectCertainty: phase === 'operation' ? 'uncertain' : 'settled',
            recovery: phase === 'operation' ? 'reconciliation-required' : 'resumable', requiresOperationSession: false, steering: [] }),
        })
      }
      const legacy: AssistantRun = { id: asAssistantRunId('legacy'), kind: 'chat', conversationId: 'conversation', providerId: 'provider', model: 'model',
        contextSnapshotId: context.id, status: 'running', createdAt: 1, journalSequence: 0 }
      await fx.persistence.save(legacy)
      const runtime = fx.runtime(finalGateway(() => { dispatched++ }))
      expect((await runtime.recoverInterruptedRuns()).ok).toBe(true)
      expect(dispatched).toBe(0)
      expect((await runtime.getRun(asAssistantRunId('uncertain')))?.status).toBe('paused')
      expect((await runtime.resume({ runId: asAssistantRunId('uncertain') })).ok).toBe(false)
      expect((await runtime.pause(legacy.id)).ok).toBe(false)
      expect(await runtime.getRun(legacy.id)).toEqual(legacy)
      const finished = deferred()
      runtime.subscribe(({ run }) => { if (run.status === 'succeeded') finished.resolve() })
      expect((await runtime.resume({ runId: asAssistantRunId('safe') })).ok).toBe(true)
      await finished.promise
      expect(dispatched).toBe(1)
    } finally { fx.native.close() }
  })

  it('recovers a committed Rich Chat workspace receipt on a second startup after a receipt read fault', async () => {
    let failReceiptRead = true
    let receiptLookups = 0
    const targetPlans: string[] = []
    const fx = fixture((sql, values) => {
      if (sql.includes('workspaceWritebackReceiptReconciled = 0')) {
        const plan = fx.native.query(`EXPLAIN QUERY PLAN ${sql}`).all(...values) as { detail: string }[]
        targetPlans.push(plan.map(({ detail }) => detail).join('\n'))
      }
      if (!sql.includes('FROM workspace_tavern_chat_writeback_receipts')) return
      receiptLookups++
      if (failReceiptRead) {
        failReceiptRead = false
        throw new Error('Transient workspace receipt read fault')
      }
    })
    const runId = asAssistantRunId('writeback-interrupted')
    const messageId = 'writeback-response'
    const workspaceId = 'writeback-scope'
    const finalOutput = 'The lantern promise remains intact.'
    const options = () => ({ signal: new AbortController().signal })
    const digestProvider = {
      async digestCanonicalPayload(value: string) {
        return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`
      },
    }
    const repository = createSqliteTavernWorkspaceRepository({
      databaseProvider: fx.provider, codec: tavernSnapshotCodec, now: () => 100,
    })
    const handoff: AssistantConversationWorkspaceWritebackHandoff = {
      schema: 'islemind.assistant-conversation-workspace-writeback-handoff.v1',
      assistantRunId: runId, conversationId: request.conversationId, assistantMessageId: messageId,
      workspaceId, repositoryAuthorityRevision: 1, latestUserInput: 'Remember the lantern promise.',
      orderedCharacterIds: [], occurredAt: 200,
      idempotencyKey: `islemind.chat-workspace-writeback.v1:sha256:${'a'.repeat(64)}`,
      policy: { schema: 'islemind.assistant-conversation-workspace-writeback-policy.v1',
        summary: 'commit', characterUpdates: 'review', lorebookUpdates: 'review',
        relationshipMemoryUpdates: 'review', sceneUpdates: 'review' },
    }
    const writeback = createChatWorkspaceWritebackRuntime({ port: createTavernChatWorkspaceWritebackAdapter({
      resolver: createTavernChatWorkspaceWritebackChangeSetResolver({ handoff, digestProvider }),
      store: createSqliteTavernChatWorkspaceWritebackStore({
        runtime: 'native', databaseProvider: fx.provider, codec: tavernSnapshotCodec, digestProvider,
      }),
      digestProvider,
    }) })
    const projections: AssistantConversationWorkspaceWritebackOutcomeProjection[] = []
    let gatewayCalls = 0
    const gateway = finalGateway(() => { gatewayCalls++ })
    let writebackCalls = 0
    async function startup() {
      const persistence = createSqliteAssistantRunPersistence(fx.provider)
      const runtime = createAssistantRuntime({ persistence, providerGateway: gateway,
        clock: { now: () => 300 }, ids: { next: () => 'unused' } })
      const recovered = await runtime.recoverInterruptedRuns()
      if (!recovered.ok) throw new Error(recovered.error.message)
      const lookup = createSqliteTavernChatWorkspaceWritebackReceiptLookup({
        runtime: 'native', databaseProvider: fx.provider,
      })
      const messages = createSqliteConversationRepository(fx.provider)
      const receipts = createAssistantConversationWorkspaceWritebackRecoveryRuntime({
        listTargets: () => persistence.listWorkspaceWritebackRecoveryTargets(),
        lookupReceipt: (identity, options) => lookup.lookup(identity, options),
        async projectWorkspaceWritebackOutcome(projection, { signal }) {
          const result = await messages.persistRecoveredWorkspaceWritebackTrace(projection.conversationId,
            projection.assistantMessageId, {
              id: `workspace-writeback:${projection.assistantRunId}`, title: 'Workspace writeback', type: 'system',
              status: projection.status === 'no_changes' ? 'skipped' : 'done',
              startedAt: projection.occurredAt ?? 0, completedAt: projection.occurredAt ?? 0, durationMs: 0,
              metadata: { assistantRunId: projection.assistantRunId, status: projection.status, origin: projection.origin,
                workspaceId: projection.workspaceId, repositoryAuthorityRevision: projection.repositoryAuthorityRevision,
                authorityRevision: projection.authorityRevision },
            }, signal)
          if (result.outcome === 'projected') projections.push(projection)
          return result.outcome
        },
        markReconciled: (target) => persistence.markWorkspaceWritebackReceiptReconciled(target.assistantRunId),
      })
      return { runs: recovered.value, receipts: await receipts.reconcile(options()) }
    }
    try {
      await createSqliteConversationRepository(fx.provider).save({
        id: request.conversationId, title: 'Unopened workspace conversation', providerId: request.providerId,
        model: request.model, systemPrompt: '', temperature: 0, maxTokens: 100, createdAt: 1, updatedAt: 2,
        messages: [{ id: messageId, role: 'assistant', content: finalOutput, status: 'done', timestamp: 2 }],
      })
      const created = await repository.createScope({
        scopeId: workspaceId, snapshot: createEmptyTavernSnapshot(100), updatedAt: 100,
      }, options())
      expect(created.ok).toBe(true)
      // Leave the receipt committed and the AssistantRun still running at the cold-start boundary.
      await fx.persistence.listRecoverable()
      fx.native.exec(`CREATE TRIGGER fail_writeback_run_success BEFORE INSERT ON assistant_run_journal
        WHEN NEW.type = 'run.succeeded' BEGIN SELECT RAISE(ABORT, 'Interrupted before terminal commit'); END;`)
      const interrupted = await fx.runtime(gateway).executeActivity({
        runId, kind: 'chat', conversationId: request.conversationId, responseMessageId: messageId,
        providerId: request.providerId, model: request.model, request, context, workspaceWritebackHandoff: handoff,
        executor: { async execute({ signal }) {
          writebackCalls++
          const result = await writeback.writeback({ assistantRunId: runId, conversationId: request.conversationId,
            assistantMessageId: messageId, workspaceId, idempotencyKey: handoff.idempotencyKey,
            expectedAuthorityRevision: handoff.repositoryAuthorityRevision, finalOutput }, { signal })
          expect(result).toMatchObject({ status: 'applied', receipt: { authorityRevision: 2 } })
          return { outcome: 'succeeded', outputText: finalOutput }
        } },
      })
      expect(interrupted).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
      expect(await fx.persistence.get(runId)).toMatchObject({ status: 'running', lifecycleCheckpoint: { phase: 'provider' } })
      const committed = await repository.load(options())
      expect(committed).toMatchObject({ ok: true, value: { revision: 2, scopes: [{
        scopeId: workspaceId, snapshot: { narrativeSummaries: [{ id: messageId, summary: expect.stringContaining(finalOutput) }] },
      }] } })
      fx.native.exec('DROP TRIGGER fail_writeback_run_success')

      const first = await startup()
      expect(first.runs).toMatchObject([{ id: runId, status: 'paused' }])
      expect(first.receipts).toMatchObject({ checkedRunCount: 1, failedReceiptCount: 1, projectedReceiptCount: 0 })
      expect(projections).toEqual([])

      const second = await startup()
      expect(second.runs).toEqual([])
      expect(second.receipts).toMatchObject({ checkedRunCount: 1, failedReceiptCount: 0, projectedReceiptCount: 1 })
      expect(projections).toMatchObject([{ assistantRunId: runId, conversationId: request.conversationId,
        assistantMessageId: messageId, workspaceId, idempotencyKey: handoff.idempotencyKey,
        authorityRevision: 2, repositoryAuthorityRevision: 1, status: 'applied', origin: 'recovered' }])
      const third = await startup()
      expect(third.receipts).toMatchObject({ checkedRunCount: 0, projectedReceiptCount: 0 })
      expect(receiptLookups).toBe(2)
      expect(projections).toHaveLength(1)
      const reopened = await createSqliteConversationRepository(fx.provider).loadRecord(request.conversationId)
      expect(reopened?.messages[0].retrievalTrace).toMatchObject([{
        id: `workspace-writeback:${runId}`, status: 'done', metadata: { origin: 'recovered', authorityRevision: 2 },
      }])
      expect(targetPlans).toHaveLength(3)
      for (const plan of targetPlans) expect(plan).toContain('USING INDEX assistant_runs_pending_workspace_receipt_idx')
      expect(await fx.persistence.get(runId)).toMatchObject({ status: 'paused' })
      expect(await repository.load(options())).toEqual(committed)
      expect(writebackCalls).toBe(1)
      expect(gatewayCalls).toBe(0)
    } finally { fx.native.close() }
  })

  it('Rich confirmation persists, survives restart, rejects stale approval and executes once', async () => {
    const fx = fixture()
    const runId = asAssistantRunId('rich-hitl')
    let effects = 0
    const pending: PendingModelOperation = { schema: 'islemind.pending-model-operation.v1', runId, callId: 'call', operationId: 'write', catalogRevision: 'catalog',
      argumentDigest: 'arguments', idempotencyKey: 'key', continuationToken: 'token', continuationDigest: 'digest', stepIndex: 0, maxSteps: 5,
      requestedAt: 1, continuationRequest: request, continuationMode: 'native', continuationOutputText: '', continuationState: {} }
    const operations: AssistantModelOperationSession = { ...session(async () => ({ kind: 'awaiting-confirmation', pending, receipt: { status: 'pending_confirmation' } })),
      async resume({ signal }) { expect(signal.aborted).toBe(false); effects++; return { kind: 'continue', request: continuationRequest(), receipt: { status: 'succeeded' } } } }
    try {
      const runtime = fx.runtime(finalGateway())
      const result = await runtime.executeActivity({ runId, request, context, kind: 'chat', conversationId: request.conversationId,
        providerId: request.providerId, model: request.model, executor: { async execute(input) {
          return input.continueProviderTurns!({ request, session: operations, calls: [{ callId: 'call', name: 'write', arguments: {} }], reasoningReplay: [],
            outputText: 'narration', stream: finalGateway().stream })
        } } })
      expect(result.ok && result.value.status).toBe('awaiting-confirmation')
      const restarted = fx.runtime(finalGateway())
      await restarted.recoverInterruptedRuns()
      expect((await restarted.getRun(runId))?.status).toBe('awaiting-confirmation')
      expect((await restarted.approve({ runId, approved: true, session: operations, continuationToken: 'stale', continuationDigest: 'digest' })).ok).toBe(false)
      expect(effects).toBe(0)
      const finished = deferred()
      restarted.subscribe(({ run }) => { if (run.status === 'succeeded') finished.resolve() })
      const resumed = { ...operations, evaluateTurn: async () => ({ kind: 'no-operation' as const }) }
      expect((await restarted.approve({ runId, approved: true, session: resumed, continuationToken: 'token', continuationDigest: 'digest' })).ok).toBe(true)
      await finished.promise
      expect(effects).toBe(1)
      expect((await restarted.approve({ runId, approved: true, session: resumed, continuationToken: 'token', continuationDigest: 'digest' })).ok).toBe(false)
    } finally { fx.native.close() }
  })

  it.each(['cancel', 'recover'] as const)('does not approve a waiting run after its cancelled terminal write fails (%s)', async retry => {
    const fx = fixture()
    const finished = deferred()
    const runId = asAssistantRunId('cancelled-confirmation-write-fault')
    let effects = 0; let dispatched = 0
    const gateway = finalGateway(() => { dispatched++ })
    const pending: PendingModelOperation = { schema: 'islemind.pending-model-operation.v1', runId, callId: 'call', operationId: 'write', catalogRevision: 'catalog',
      argumentDigest: 'arguments', idempotencyKey: 'key', continuationToken: 'token', continuationDigest: 'digest', stepIndex: 0, maxSteps: 5,
      requestedAt: 10, continuationRequest: request, continuationMode: 'native', continuationOutputText: '', continuationState: {} }
    const operations: AssistantModelOperationSession = { ...session(async () => ({ kind: 'awaiting-confirmation', pending, receipt: { status: 'pending_confirmation' } })),
      async resume() { effects++; return { kind: 'continue', request: continuationRequest(), receipt: { status: 'succeeded' } } } }
    const append = fx.persistence.appendAndSave.bind(fx.persistence)
    let unsubscribe: (() => void) | undefined
    try {
      const runtime = fx.runtime(gateway)
      const waiting = await runtime.executeActivity({ runId, request, context, kind: 'chat', conversationId: request.conversationId,
        providerId: request.providerId, model: request.model, executor: { async execute(input) {
          return input.continueProviderTurns!({ request, session: operations, calls: [{ callId: 'call', name: 'write', arguments: {} }], reasoningReplay: [],
            outputText: '', stream: gateway.stream })
        } } })
      expect(waiting).toMatchObject({ ok: true, value: { status: 'awaiting-confirmation' } })
      let failCancellation = true
      fx.persistence.appendAndSave = async (...args) => {
        if (failCancellation && args[0].type === 'run.cancelled') {
          failCancellation = false
          throw new Error('Cancellation persistence failed')
        }
        return append(...args)
      }
      expect(await runtime.cancel(runId)).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
      const stopping = await fx.persistence.get(runId)
      expect(stopping?.status).toBe('awaiting-confirmation')
      expect(typeof stopping?.cancellationRequestedAt).toBe('number')
      const before = await fx.persistence.list(runId)
      expect(before.filter(entry => entry.type === 'run.cancellation-requested')).toHaveLength(1)
      expect(before.some(entry => entry.type === 'run.cancelled')).toBe(false)
      fx.persistence.appendAndSave = append

      const restarted = fx.runtime(gateway)
      unsubscribe = restarted.subscribe(({ run }) => {
        if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled') finished.resolve()
      })
      const resumed = { ...operations, evaluateTurn: async () => ({ kind: 'no-operation' as const }) }
      const result = await restarted.approve({ runId, approved: true, session: resumed, continuationToken: pending.continuationToken, continuationDigest: pending.continuationDigest })
      if (result.ok) await finished.promise
      expect(result).toMatchObject({ ok: false, error: { code: 'run_not_active' } })
      expect(effects).toBe(0)
      expect(dispatched).toBe(0)
      const after = await fx.persistence.list(runId)
      expect(after.some(entry => entry.type === 'run.resumed' || entry.type === 'run.confirmation-resolved')).toBe(false)
      fx.advance(1_000)
      if (retry === 'cancel') {
        expect(await restarted.cancel(runId)).toMatchObject({ ok: true, value: { status: 'cancelled' } })
      } else {
        expect(await restarted.recoverInterruptedRuns()).toMatchObject({ ok: true, value: [{ id: runId, status: 'cancelled' }] })
      }
      expect((await fx.persistence.list(runId)).slice(before.length).map(entry => entry.type)).toEqual(['run.cancelled'])
      const cancelled = await fx.persistence.get(runId)
      expect(cancelled?.cancellationRequestedAt).toBe(stopping?.cancellationRequestedAt)
      expect(cancelled?.pendingModelOperation).toBeUndefined()
      expect(effects).toBe(0)
      expect(dispatched).toBe(0)
    } finally {
      finished.resolve(); unsubscribe?.()
      fx.persistence.appendAndSave = append
      fx.native.close()
    }
  })

  it('an approval after the confirmation lifetime never dispatches, including across restart', async () => {
    const fx = fixture()
    const runId = asAssistantRunId('expired-hitl')
    const resumes: { approved: boolean; authorizationExpired?: boolean }[] = []
    const pending: PendingModelOperation = { schema: 'islemind.pending-model-operation.v1', runId, callId: 'call', operationId: 'write', catalogRevision: 'catalog',
      argumentDigest: 'arguments', idempotencyKey: 'key', continuationToken: 'token', continuationDigest: 'digest', stepIndex: 0, maxSteps: 5,
      requestedAt: 10, continuationRequest: request, continuationMode: 'native', continuationOutputText: '', continuationState: {} }
    const operations: AssistantModelOperationSession = { ...session(async () => ({ kind: 'awaiting-confirmation', pending, receipt: { status: 'pending_confirmation' } })),
      async resume({ approved, authorizationExpired }) {
        resumes.push({ approved, ...(authorizationExpired ? { authorizationExpired } : {}) })
        // A compliant session returns a not-executed receipt instead of dispatching.
        return { kind: 'continue', request: continuationRequest(), receipt: { status: 'rejected', code: authorizationExpired ? 'confirmation_expired' : 'ok' } }
      } }
    try {
      const runtime = fx.runtime(finalGateway())
      const result = await runtime.executeActivity({ runId, request, context, kind: 'chat', conversationId: request.conversationId,
        providerId: request.providerId, model: request.model, executor: { async execute(input) {
          return input.continueProviderTurns!({ request, session: operations, calls: [{ callId: 'call', name: 'write', arguments: {} }], reasoningReplay: [],
            outputText: '', stream: finalGateway().stream })
        } } })
      expect(result.ok && result.value.status).toBe('awaiting-confirmation')
      fx.advance(MODEL_OPERATION_CONFIRMATION_TTL_MS + 1)
      const restarted = fx.runtime(finalGateway())
      await restarted.recoverInterruptedRuns()
      expect((await restarted.getRun(runId))?.status).toBe('awaiting-confirmation')
      const finished = deferred()
      restarted.subscribe(({ run }) => { if (run.status === 'succeeded') finished.resolve() })
      const resumed = { ...operations, evaluateTurn: async () => ({ kind: 'no-operation' as const }) }
      expect((await restarted.approve({ runId, approved: true, session: resumed, continuationToken: 'token', continuationDigest: 'digest' })).ok).toBe(true)
      await finished.promise
      expect(resumes).toEqual([{ approved: true, authorizationExpired: true }])
      const journal = await fx.persistence.list(runId)
      expect(journal.find(entry => entry.type === 'run.confirmation-resolved')?.data).toMatchObject({ approved: false, expired: true, callId: 'call' })
      expect((await restarted.getRun(runId))?.pendingModelOperation).toBeUndefined()
      // The consumed confirmation cannot be approved again.
      expect((await restarted.approve({ runId, approved: true, session: resumed, continuationToken: 'token', continuationDigest: 'digest' })).ok).toBe(false)
      expect(resumes).toHaveLength(1)
    } finally { fx.native.close() }
  })

  it('confirmation lifetime fails closed for clocks moved backwards', () => {
    expect(isModelOperationConfirmationExpired(1_000, 1_000 + MODEL_OPERATION_CONFIRMATION_TTL_MS)).toBe(false)
    expect(isModelOperationConfirmationExpired(1_000, 1_001 + MODEL_OPERATION_CONFIRMATION_TTL_MS)).toBe(true)
    expect(isModelOperationConfirmationExpired(200_000, 100_000)).toBe(true)
    expect(isModelOperationConfirmationExpired(Number.NaN, 1)).toBe(true)
  })

  it('cancelling an active effect persists without its aborted signal and ignores its late receipt', async () => {
    const fx = fixture()
    const entered = deferred()
    const release = deferred<AssistantModelOperationTurnOutcome>()
    const runId = asAssistantRunId('cancel-effect')
    let operationSignal: AbortSignal | undefined
    const runtime = fx.runtime(finalGateway())
    try {
      const completion = runtime.execute({ runId, request, context, modelOperationSession: session(async ({ signal }) => {
        operationSignal = signal; entered.resolve(); return release.promise
      }) })
      await entered.promise
      expect((await runtime.cancel(runId)).ok).toBe(true)
      expect(operationSignal?.aborted).toBe(true)
      const before = await runtime.getRun(runId)
      release.resolve({ kind: 'continue', request: continuationRequest(), receipt: { status: 'succeeded' } })
      await completion
      expect(await runtime.getRun(runId)).toEqual(before)
      expect(before?.lifecycleCheckpoint?.effectCertainty).toBe('uncertain')
    } finally { fx.native.close() }
  })

  it('capacity admission persists the settled-tool continuation and resumes without executing the tool again', async () => {
    const fx = fixture()
    const runId = asAssistantRunId('capacity-after-tool')
    let effects = 0; let turns = 0
    const operations = session(async () => {
      effects++
      return { kind: 'continue', request: continuationRequest(), receipt: { status: 'succeeded' } }
    })
    const runtime = createAssistantRuntime({ persistence: fx.persistence, clock: { now: () => 100 }, ids: { next: () => 'capacity' },
      governance: { created: async () => undefined, lifecycle: async () => undefined, beforeAttempt: async () => undefined,
        admissionPauseReason: (error) => error instanceof ProviderContextCapacityError ? 'context_capacity' : undefined },
      providerGateway: { describe: () => undefined, async *stream(value) {
        if (++turns === 1) { yield { type: 'tool-call', toolCallId: 'call', toolName: 'write', arguments: {} }; return }
        checkProviderContextCapacity({ body: { messages: value.messages, tools: [{ description: 'oversized schema '.repeat(500) }] },
          contextWindow: 1000, modelMaxOutputTokens: 100 })
        throw new Error('Capacity should have blocked the wire dispatch')
      } },
    })
    try {
      const result = await runtime.execute({ runId, request, context, modelOperationSession: operations })
      expect(result.ok && result.value.status).toBe('paused')
      const checkpoint = (await fx.persistence.get(runId))!.lifecycleCheckpoint!
      expect(checkpoint.waitingReason).toBe('context_capacity')
      expect(checkpoint.effectCertainty).toBe('settled')
      expect(checkpoint.request.messages).toEqual(continuationRequest().messages)
      expect(effects).toBe(1)
      const restarted = fx.runtime(finalGateway((value) => { expect(value.messages).toEqual(continuationRequest().messages) }))
      await restarted.recoverInterruptedRuns()
      expect((await restarted.getRun(runId))!.lifecycleCheckpoint!.waitingReason).toBe('context_capacity')
      const finished = deferred()
      restarted.subscribe(({ run }) => { if (run.status === 'succeeded') finished.resolve() })
      const resume = await restarted.resume({ runId, modelOperationSession: session(async () => ({ kind: 'no-operation' })) })
      expect(resume.ok).toBe(true)
      await finished.promise
      expect(effects).toBe(1)
    } finally { fx.native.close() }
  })
})
