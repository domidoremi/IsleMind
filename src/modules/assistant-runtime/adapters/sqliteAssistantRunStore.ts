import {
  asAssistantRunId,
  asContextSnapshotId,
  freezeChatRequest,
  isChatRequest,
  throwIfAborted,
  sanitizeTraceDisplayText,
  type AssistantRunId,
  type ChatRequest,
  type JsonRecord,
} from '@/core'
import {
  applySqliteMigrations,
  type SqliteDatabaseProvider,
  type SqliteExecutor,
} from '@/platform/storage'
import {
  ASSISTANT_ACTIVITY_REQUEST_EVIDENCE_SCHEMA,
  ASSISTANT_ACTIVITY_CONTINUATION_IDENTITY_SCHEMA,
  ASSISTANT_RUN_ACTIVITY_REQUEST_SNAPSHOT_SCHEMA,
  ASSISTANT_RUN_REQUEST_SNAPSHOT_SCHEMA,
  PENDING_MODEL_OPERATION_SCHEMA,
  cloneAssistantContextPlanReceipt,
  isAssistantContextPlanReceipt,
  isAssistantRunFailureHttpStatus,
  isAssistantRunFailureProviderErrorCode,
  type AssistantActivityRequestEvidence,
  type AssistantActivityContinuationIdentity,
  type AssistantContextPlanReceipt,
  type AssistantRunCapturedRequestSnapshot,
  type AssistantRun,
  type AssistantRunFailure,
  type AssistantRunPersistence,
  type AssistantRunStatus,
  type AssistantRunSummary,
  type PendingModelOperation,
  type RunJournalEntry,
  type RunJournalEventType,
} from '../contracts'
import {
  buildAssistantCapabilityRevision,
  buildAssistantRequestHash,
  isAssistantCapabilityRevision,
  isAssistantRequestHash,
} from '../application/requestIdentity'
import {
  ASSISTANT_CONVERSATION_WORKSPACE_WRITEBACK_HANDOFF_SCHEMA,
  ASSISTANT_CONVERSATION_WORKSPACE_WRITEBACK_POLICY_SCHEMA,
  type AssistantConversationWorkspaceWritebackHandoff,
  type AssistantConversationWorkspaceWritebackPolicy,
} from '../workspaceWritebackContracts'
import { decodeAssistantRunRouteDetails } from '../application/actualExecutionAttribution'
import type { AssistantConversationWorkspaceWritebackRecoveryTargets } from '../application/assistantConversationWorkspaceWritebackRecoveryRuntime'
import { HARNESS_ENGINE_VERSION } from '../application/runBudget'
import { decodeHarnessState, isFirstProviderDispatchCheckpoint, matchesFirstProviderDispatchSnapshot, readSummaryRecoveryBinding } from '../harnessCheckpoint'
import { projectOperationActivity } from '../application/operationActivity'

const MIGRATION_SCOPE = 'assistant-runtime'
const RUN_SCHEMA = 'islemind.assistant-run.v1'
// Old readers reject this in-flight representation instead of recovering an
// incomplete prefix. Lifecycle barriers still materialize the v1 snapshot.
const STREAM_RUN_SCHEMA = 'islemind.assistant-run.v2'
// Old binaries reject these envelopes rather than executing a new-format run.
const HARNESS_RUN_SCHEMA = 'islemind.assistant-run.v3'
const HARNESS_STREAM_RUN_SCHEMA = 'islemind.assistant-run.v4'
const WORKSPACE_WRITEBACK_IDENTITY_MAX_CHARACTERS = 256
const WORKSPACE_WRITEBACK_INPUT_MAX_CHARACTERS = 262_144
const WORKSPACE_WRITEBACK_MAX_SELECTED_CHARACTERS = 64
const WORKSPACE_WRITEBACK_IDEMPOTENCY_KEY_PATTERN =
  /^islemind\.chat-workspace-writeback\.v1:sha256:[0-9a-f]{64}$/
const PENDING_WORKSPACE_WRITEBACK_RECEIPT = `kind = 'chat'
  AND responseMessageId IS NOT NULL AND workspaceWritebackHandoffJson IS NOT NULL
  AND workspaceWritebackReceiptReconciled = 0 AND status IN ('paused', 'failed')`
const OWNED_WORKSPACE_WRITEBACK_RECEIPT = `${PENDING_WORKSPACE_WRITEBACK_RECEIPT}
  AND workspaceWritebackReceiptSupersededBy IS NULL`

interface WorkspaceWritebackReceiptRecoveryStore {
  listWorkspaceWritebackRecoveryTargets(): Promise<AssistantConversationWorkspaceWritebackRecoveryTargets>
  markWorkspaceWritebackReceiptReconciled(runId: AssistantRun['id']): Promise<void>
  prepareWorkspaceWritebackReceiptOwnerUpdate(
    operationId: string, wasReplaced?: (conversationId: string, messageId: string) => boolean,
  ): Promise<(transaction: SqliteExecutor) => Promise<void>>
}

interface AssistantRunRow {
  harnessStateJson?: string | null
  routeDetailsJson?: string | null
  id: string
  kind: string
  conversationId: string
  responseMessageId: string | null
  workspaceWritebackHandoffJson: string | null
  providerId: string
  model: string
  contextSnapshotId: string
  status: string
  createdAt: number
  startedAt: number | null
  cancellationRequestedAt: number | null
  completedAt: number | null
  journalSequence: number
  checkpointJson: string | null
  resultJson: string | null
  failureJson: string | null
  pendingModelOperationJson: string | null
  schema: string
}

interface RunJournalRow {
  runId: string
  sequence: number
  type: string
  occurredAt: number
  dataJson: string | null
  schema: string
}

interface AssistantRunRequestSnapshotRow {
  routeDetailsJson?: string | null
  runId: string
  conversationId: string
  providerId: string
  model: string
  capturedAt: number
  requestJson: string
  contextReceiptJson: string | null
  capabilityRevision: string | null
  requestHash: string | null
  schema: string
}

interface AssistantConversationContextReceiptRow {
  runId: string
  capturedAt: number
  contextReceiptJson: string | null
}

interface JournalSequenceRow {
  sequence: number
}

interface CheckpointSegmentRow {
  sequence: number
  outputJson: string
}

export class AssistantRunPersistenceDataError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AssistantRunPersistenceDataError'
  }
}

interface RunControlStateReader {
  /** Bounded display projection; no prompts, checkpoints or execution authority. */
  listRunControlStates(runIds: readonly AssistantRunId[], signal?: AbortSignal): Promise<readonly Pick<AssistantRun, 'id' | 'status' | 'cancellationRequestedAt'>[]>
}

export function createSqliteAssistantRunPersistence(
  databaseProvider: SqliteDatabaseProvider,
): AssistantRunPersistence & WorkspaceWritebackReceiptRecoveryStore & RunControlStateReader {
  let initialized: Promise<void> | undefined

  async function database() {
    const value = await databaseProvider.get()
    initialized ??= applySqliteMigrations(value, [
      {
        scope: MIGRATION_SCOPE,
        version: 1,
        name: 'assistant-runs-and-journal',
        async up(transaction) {
          await transaction.exec(`
            CREATE TABLE IF NOT EXISTS assistant_runs (
              id TEXT PRIMARY KEY NOT NULL,
              conversationId TEXT NOT NULL,
              responseMessageId TEXT,
              providerId TEXT NOT NULL,
              model TEXT NOT NULL,
              contextSnapshotId TEXT NOT NULL,
              status TEXT NOT NULL,
              createdAt INTEGER NOT NULL,
              startedAt INTEGER,
              cancellationRequestedAt INTEGER,
              completedAt INTEGER,
              journalSequence INTEGER NOT NULL,
              checkpointJson TEXT,
              resultJson TEXT,
              failureJson TEXT,
              schema TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS assistant_run_journal (
              runId TEXT NOT NULL,
              sequence INTEGER NOT NULL,
              type TEXT NOT NULL,
              occurredAt INTEGER NOT NULL,
              dataJson TEXT,
              schema TEXT NOT NULL,
              PRIMARY KEY (runId, sequence),
              FOREIGN KEY (runId) REFERENCES assistant_runs(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS assistant_runs_recoverable_idx
              ON assistant_runs (status, createdAt);
          `)
        },
      },
      {
        scope: MIGRATION_SCOPE,
        version: 2,
        name: 'assistant-run-kind',
        async up(transaction) {
          await transaction.exec(`
            ALTER TABLE assistant_runs
            ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat';
          `)
        },
      },
      {
        scope: MIGRATION_SCOPE,
        version: 3,
        name: 'pending-model-operation',
        async up(transaction) {
          await transaction.exec(`
            ALTER TABLE assistant_runs
            ADD COLUMN pendingModelOperationJson TEXT;
          `)
        },
      },
      {
        scope: MIGRATION_SCOPE,
        version: 4,
        name: 'workspace-writeback-handoff',
        async up(transaction) {
          await transaction.exec(`
            ALTER TABLE assistant_runs
            ADD COLUMN workspaceWritebackHandoffJson TEXT;
          `)
        },
      },
      {
        scope: MIGRATION_SCOPE,
        version: 5,
        name: 'chat-owned-run-kind',
        async up() {
          // Preserve the deployed migration identity without rewriting unsupported run kinds.
        },
      },
      {
        scope: MIGRATION_SCOPE,
        version: 6,
        name: 'exact-provider-neutral-request',
        async up(transaction) {
          await transaction.exec(`
            CREATE TABLE IF NOT EXISTS assistant_run_request_snapshots (
              runId TEXT PRIMARY KEY NOT NULL,
              capturedAt INTEGER NOT NULL,
              requestJson TEXT NOT NULL,
              schema TEXT NOT NULL,
              FOREIGN KEY (runId) REFERENCES assistant_runs(id) ON DELETE CASCADE
            );
          `)
        },
      },
      {
        scope: MIGRATION_SCOPE,
        version: 7,
        name: 'context-plan-receipt',
        async up(transaction) {
          await transaction.exec(`
            ALTER TABLE assistant_run_request_snapshots
            ADD COLUMN contextReceiptJson TEXT;
          `)
        },
      },
      {
        scope: MIGRATION_SCOPE,
        version: 8,
        name: 'request-identity-evidence',
        async up(transaction) {
          await transaction.exec(`
            ALTER TABLE assistant_run_request_snapshots
            ADD COLUMN capabilityRevision TEXT;
            ALTER TABLE assistant_run_request_snapshots
            ADD COLUMN requestHash TEXT;
          `)
        },
      },
      {
        scope: MIGRATION_SCOPE,
        version: 9,
        name: 'incremental-stream-checkpoints',
        async up(transaction) {
          await transaction.exec(`
            CREATE TABLE assistant_run_checkpoint_segments (
              runId TEXT NOT NULL,
              sequence INTEGER NOT NULL,
              outputJson TEXT NOT NULL,
              PRIMARY KEY (runId, sequence),
              FOREIGN KEY (runId) REFERENCES assistant_runs(id) ON DELETE CASCADE
            );
          `)
        },
      },
      {
        scope: MIGRATION_SCOPE,
        version: 10,
        name: 'response-message-reconstruction',
        async up(transaction) {
          await transaction.exec(`
            CREATE INDEX assistant_runs_response_message_idx
              ON assistant_runs (conversationId, responseMessageId, createdAt DESC, id DESC);
          `)
        },
      },
      {
        scope: MIGRATION_SCOPE,
        version: 11,
        name: 'actual-provider-execution-details',
        async up(transaction) {
          await transaction.exec('ALTER TABLE assistant_runs ADD COLUMN routeDetailsJson TEXT;')
        },
      },
      {
        scope: MIGRATION_SCOPE,
        version: 12,
        name: 'harness-lifecycle-checkpoint',
        async up(transaction) {
          await transaction.exec('ALTER TABLE assistant_runs ADD COLUMN harnessStateJson TEXT;')
        },
      },
      {
        scope: MIGRATION_SCOPE,
        version: 13,
        name: 'run-history-pagination',
        async up(transaction) {
          await transaction.exec(`
            CREATE INDEX assistant_runs_history_idx ON assistant_runs (createdAt DESC, id DESC);
            CREATE INDEX assistant_runs_conversation_history_idx ON assistant_runs (conversationId, createdAt DESC, id DESC);
          `)
        },
      },
      {
        scope: MIGRATION_SCOPE,
        version: 14,
        name: 'workspace-writeback-receipt-reconciliation',
        async up(transaction) {
          await transaction.exec(`
            ALTER TABLE assistant_runs ADD COLUMN workspaceWritebackReceiptReconciled INTEGER NOT NULL DEFAULT 0;
            CREATE INDEX assistant_runs_pending_workspace_receipt_idx ON assistant_runs (createdAt, id)
              WHERE ${PENDING_WORKSPACE_WRITEBACK_RECEIPT};
          `)
        },
      },
      {
        scope: MIGRATION_SCOPE,
        version: 15,
        name: 'workspace-writeback-receipt-import-ownership',
        async up(transaction) {
          await transaction.exec(`
            ALTER TABLE assistant_runs ADD COLUMN workspaceWritebackReceiptSupersededBy TEXT;
            DROP INDEX assistant_runs_pending_workspace_receipt_idx;
            CREATE INDEX assistant_runs_pending_workspace_receipt_idx ON assistant_runs (createdAt, id)
              WHERE ${OWNED_WORKSPACE_WRITEBACK_RECEIPT};
          `)
        },
      },
    ]).catch((error) => {
      initialized = undefined
      throw error
    })
    await initialized
    return value
  }

  return {
    async get(runId) {
      return (await database()).transaction(async (transaction) => {
      const row = await transaction.getFirst<AssistantRunRow>(
        `SELECT id, kind, conversationId, responseMessageId, workspaceWritebackHandoffJson,
                providerId, model, contextSnapshotId, status, createdAt,
                startedAt, cancellationRequestedAt, completedAt, journalSequence,
                checkpointJson, resultJson, failureJson, pendingModelOperationJson, schema, routeDetailsJson, harnessStateJson
         FROM assistant_runs WHERE id = ?`,
        [runId],
      )
      return row ? readRun(transaction, row) : undefined
      })
    },

    async getLatestForResponseMessage(conversationId, responseMessageId) {
      return (await database()).transaction(async (transaction) => {
        const row = await transaction.getFirst<AssistantRunRow>(
          `SELECT id, kind, conversationId, responseMessageId, workspaceWritebackHandoffJson,
                  providerId, model, contextSnapshotId, status, createdAt,
                  startedAt, cancellationRequestedAt, completedAt, journalSequence,
                  checkpointJson, resultJson, failureJson, pendingModelOperationJson, schema, routeDetailsJson, harnessStateJson
           FROM assistant_runs
           WHERE conversationId = ? AND responseMessageId = ?
           ORDER BY createdAt DESC, id DESC LIMIT 1`,
          [conversationId, responseMessageId],
        )
        return row ? readRun(transaction, row) : undefined
      })
    },

    async listRecoverable() {
      return (await database()).transaction(async (transaction) => {
      const rows = await transaction.getAll<AssistantRunRow>(
        `SELECT id, kind, conversationId, responseMessageId, workspaceWritebackHandoffJson,
                providerId, model, contextSnapshotId, status, createdAt,
                startedAt, cancellationRequestedAt, completedAt, journalSequence,
                checkpointJson, resultJson, failureJson, pendingModelOperationJson, schema, routeDetailsJson, harnessStateJson
         FROM assistant_runs
         WHERE status IN ('queued', 'running', 'awaiting-confirmation')
           OR (status = 'paused' AND cancellationRequestedAt IS NOT NULL)
         ORDER BY createdAt ASC`,
      )
      const runs: AssistantRun[] = []
      for (const row of rows) runs.push(await readRun(transaction, row))
      return runs
      })
    },

    async listWorkspaceWritebackRecoveryTargets() {
      // Without statistics SQLite can prefer the general status index and sort
      // unrelated failures. The sparse index already yields candidates in order.
      const rows = await (await database()).getAll<Pick<AssistantRunRow,
        'id' | 'conversationId' | 'responseMessageId' | 'workspaceWritebackHandoffJson' | 'schema'>>(
        `SELECT id, conversationId, responseMessageId, workspaceWritebackHandoffJson, schema
         FROM assistant_runs INDEXED BY assistant_runs_pending_workspace_receipt_idx
         WHERE ${OWNED_WORKSPACE_WRITEBACK_RECEIPT}
           AND (status = 'paused' OR CASE WHEN json_valid(failureJson)
             THEN json_extract(failureJson, '$.code') = 'interrupted' ELSE 0 END)
         ORDER BY createdAt, id`,
      )
      const targets = []
      let invalidTargetCount = 0
      for (const row of rows) {
        try {
          if (![RUN_SCHEMA, STREAM_RUN_SCHEMA, HARNESS_RUN_SCHEMA, HARNESS_STREAM_RUN_SCHEMA].includes(row.schema)) {
            invalidTargetCount += 1
            continue
          }
          const handoff = parseWorkspaceWritebackHandoff(
            row.workspaceWritebackHandoffJson, row.id, row.conversationId, row.responseMessageId ?? undefined,
          )
          if (!handoff || !Number.isSafeInteger(handoff.repositoryAuthorityRevision)) {
            invalidTargetCount += 1
            continue
          }
          targets.push(Object.freeze({
            assistantRunId: handoff.assistantRunId,
            conversationId: handoff.conversationId,
            assistantMessageId: handoff.assistantMessageId,
            workspaceId: handoff.workspaceId,
            expectedAuthorityRevision: handoff.repositoryAuthorityRevision,
            idempotencyKey: handoff.idempotencyKey,
          }))
        } catch {
          invalidTargetCount += 1
        }
      }
      return { targets, invalidTargetCount }
    },

    async markWorkspaceWritebackReceiptReconciled(runId) {
      await (await database()).run(
        'UPDATE assistant_runs SET workspaceWritebackReceiptReconciled = 1 WHERE id = ?', [runId],
      )
    },

    async prepareWorkspaceWritebackReceiptOwnerUpdate(operationId, wasReplaced) {
      // Complete migrations before joining the conversation transaction on the same database.
      await database()
      return async transaction => {
        if (!wasReplaced) {
          await transaction.run(
            'UPDATE assistant_runs SET workspaceWritebackReceiptSupersededBy = NULL WHERE workspaceWritebackReceiptSupersededBy = ?',
            [operationId],
          )
          return
        }
        // Include runs that interrupted-run recovery could turn into candidates on the next startup.
        const owners = await transaction.getAll<{ id: string; conversationId: string; responseMessageId: string }>(
          `SELECT id, conversationId, responseMessageId FROM assistant_runs
           WHERE kind = 'chat' AND responseMessageId IS NOT NULL AND workspaceWritebackHandoffJson IS NOT NULL
             AND workspaceWritebackReceiptReconciled = 0 AND workspaceWritebackReceiptSupersededBy IS NULL
             AND status IN ('queued', 'running', 'awaiting-confirmation', 'paused', 'failed')`,
        )
        const ids = owners.filter(owner => wasReplaced(owner.conversationId, owner.responseMessageId)).map(owner => owner.id)
        if (ids.length) await transaction.run(
          `UPDATE assistant_runs SET workspaceWritebackReceiptSupersededBy = ? WHERE id IN (SELECT value FROM json_each(?))`,
          [operationId, JSON.stringify(ids)],
        )
      }
    },

    async listRunControlStates(runIds, signal) {
      throwIfAborted(signal)
      if (!runIds.length) return []
      if (runIds.length > 100 || !runIds.every(isNonEmptyString)) throw new Error('Invalid run control state query')
      const value = await database()
      throwIfAborted(signal)
      // Filtering status in SQL can make SQLite walk the recoverable index
      // across all conversations instead of seeking just these primary keys.
      const rows = await value.getAll<Pick<AssistantRunRow, 'id' | 'status' | 'cancellationRequestedAt'>>(
        `SELECT id, status, cancellationRequestedAt FROM assistant_runs
         WHERE id IN (SELECT value FROM json_each(?))`,
        [JSON.stringify(runIds)], signal,
      )
      throwIfAborted(signal)
      return rows.map(row => {
        if (!isRunStatus(row.status)) throw new AssistantRunPersistenceDataError('Invalid run history record')
        const cancellationRequestedAt = parseOptionalTimestamp(row.cancellationRequestedAt)
        return { id: asAssistantRunId(row.id), status: row.status,
          ...(cancellationRequestedAt === undefined ? {} : { cancellationRequestedAt }) }
      })
    },

    async listRuns({ conversationId, limit = 20, before, statuses } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 51 || conversationId !== undefined && !isNonEmptyString(conversationId)
        || statuses !== undefined && (!Array.isArray(statuses) || !statuses.length || statuses.length > 7 || !statuses.every(isRunStatus))
        || before && (!isNonNegativeInteger(before.createdAt) || !isNonEmptyString(before.id))) throw new Error('Invalid run history query')
      // Emit only the active predicates so SQLite can seek on the ordered index.
      const predicates: string[] = []
      const parameters: (string | number)[] = []
      if (conversationId !== undefined) {
        predicates.push('conversationId = ?')
        parameters.push(conversationId)
      }
      if (statuses) {
        predicates.push(`status IN (${statuses.map(() => '?').join(', ')})`)
        parameters.push(...statuses)
      }
      if (before) {
        predicates.push('(createdAt, id) < (?, ?)')
        parameters.push(before.createdAt, before.id)
      }
      const rows = await (await database()).getAll<Pick<AssistantRunRow, 'id' | 'conversationId' | 'status' | 'createdAt' | 'cancellationRequestedAt' | 'providerId' | 'model' | 'schema'> & { ownershipJson: string; agentName: string | null; phase: string | null; recovery: string | null }>(
        `SELECT id, conversationId, status, createdAt, cancellationRequestedAt, providerId, model, schema,
          json_extract(harnessStateJson, '$.agentDefinition.name') AS agentName,
          json_extract(harnessStateJson, '$.lifecycleCheckpoint.phase') AS phase,
          json_extract(harnessStateJson, '$.lifecycleCheckpoint.recovery') AS recovery,
          json_object('rootRunId', json_extract(harnessStateJson, '$.rootRunId'),
            'parentRunId', json_extract(harnessStateJson, '$.parentRunId'), 'taskKind', json_extract(harnessStateJson, '$.taskKind')) AS ownershipJson FROM assistant_runs
         ${predicates.length ? `WHERE ${predicates.join(' AND ')}` : ''}
         ORDER BY createdAt DESC, id DESC LIMIT ?`,
        [...parameters, limit])
      return rows.map((row) => {
        if (![RUN_SCHEMA, STREAM_RUN_SCHEMA, HARNESS_RUN_SCHEMA, HARNESS_STREAM_RUN_SCHEMA].includes(row.schema)
          || !isNonEmptyString(row.id) || !isNonEmptyString(row.conversationId) || !isNonEmptyString(row.providerId)
          || !isNonEmptyString(row.model) || !isRunStatus(row.status) || !isNonNegativeInteger(row.createdAt)) {
          throw new AssistantRunPersistenceDataError('Invalid run history record')
        }
        const cancellationRequestedAt = parseOptionalTimestamp(row.cancellationRequestedAt)
        const ownership = JSON.parse(row.ownershipJson) as Record<string, unknown>
        if (row.agentName !== null && (typeof row.agentName !== 'string' || !row.agentName.trim() || row.agentName.length > 120)) {
          throw new AssistantRunPersistenceDataError('Invalid recorded agent name')
        }
        for (const key of Object.keys(ownership)) if (ownership[key] === null) delete ownership[key]
        const harness = row.schema === HARNESS_RUN_SCHEMA || row.schema === HARNESS_STREAM_RUN_SCHEMA
        let progress: AssistantRunSummary['progress']
        if (harness && row.status === 'running') {
          if (cancellationRequestedAt === undefined && (row.phase === 'provider' || row.phase === 'operation')) progress = row.phase
        } else if (harness && row.recovery === 'reconciliation-required') {
          progress = 'review'
        } else if (harness && row.status === 'paused' && !ownership.parentRunId && cancellationRequestedAt === undefined
          && row.recovery === 'resumable' && (row.phase === 'ready' || row.phase === 'provider')) {
          progress = row.agentName ? 'paused' : 'chatPaused'
        }
        return { ...decodeHarnessState(JSON.stringify(ownership)), id: asAssistantRunId(row.id), conversationId: row.conversationId, status: row.status,
          ...(progress ? { progress } : {}),
          createdAt: row.createdAt, providerId: row.providerId, model: row.model,
          ...(cancellationRequestedAt === undefined ? {} : { cancellationRequestedAt }),
          ...(row.agentName === null ? {} : { agentName: row.agentName }),
          ...(harness ? { engineVersion: HARNESS_ENGINE_VERSION } : {}) }
      })
    },

    async save(run) {
      assertChatRunKind(run)
      const value = await database()
      await value.transaction(async (transaction) => {
        await saveRun(transaction, run)
        await clearCheckpointSegments(transaction, run.id)
      })
    },

    async append(entry) {
      const value = await database()
      await appendJournalEntry(value, entry)
    },

    async list(runId) {
      const rows = await (await database()).getAll<RunJournalRow>(
        `SELECT runId, sequence, type, occurredAt, dataJson, schema
         FROM assistant_run_journal WHERE runId = ? ORDER BY sequence ASC`,
        [runId],
      )
      return rows.map(parseJournalEntry)
    },

    async listOperationActivities(runId, before) {
      if (!isNonEmptyString(runId) || before !== undefined && (!Number.isSafeInteger(before) || before < 1)) {
        throw new Error('Invalid operation activity query')
      }
      // Group before paging: an old start must never hide a newer receipt on a
      // different page. SQL reads the journal; JS receives only 21 bounded rows,
      // never streamed text, prompts, signatures, or the full run checkpoint.
      const rows = await (await database()).getAll<RunJournalRow & { firstSequence: number; startedAt: number; inputSummary: string | null }>(
        `WITH events AS (
          SELECT *, CASE WHEN type = 'run.checkpointed'
            THEN json_array(json_extract(dataJson, '$.stepIndex'), json_extract(dataJson, '$.operation.callId'))
            ELSE json_array(json_extract(dataJson, '$.receipt.stepIndex'), json_extract(dataJson, '$.receipt.callId')) END AS activityKey
          FROM assistant_run_journal WHERE runId = ? AND (
            (type = 'run.checkpointed' AND json_extract(dataJson, '$.phase') = 'operation'
              AND json_type(dataJson, '$.operation') = 'object') OR
            (type IN ('model-operation.selected', 'run.awaiting-confirmation')
              AND json_extract(dataJson, '$.receipt.schema') = 'islemind.model-operation-receipt.v1'))
        ), grouped AS (
          SELECT activityKey, MIN(sequence) AS firstSequence, MAX(sequence) AS lastSequence,
            MIN(occurredAt) AS startedAt, MAX(json_extract(dataJson, '$.operation.inputSummary')) AS inputSummary
          FROM events GROUP BY activityKey
        ) SELECT events.runId, events.sequence, events.type, events.occurredAt, events.dataJson, events.schema,
            grouped.firstSequence, grouped.startedAt, grouped.inputSummary
          FROM grouped JOIN events ON events.sequence = grouped.lastSequence
          WHERE (? IS NULL OR grouped.firstSequence < ?)
          ORDER BY grouped.firstSequence DESC LIMIT 21`, [runId, before ?? null, before ?? null])
      const entries = rows.slice(0, 20).map((row) => {
        if ((row.dataJson?.length ?? 0) > 64 * 1024) throw new AssistantRunPersistenceDataError('Operation activity exceeds limit')
        const trace = projectOperationActivity(parseJournalEntry(row), 4800)
        if (!trace) throw new AssistantRunPersistenceDataError('Invalid operation activity')
        return { sequence: row.sequence, firstSequence: row.firstSequence,
          trace: { ...trace, startedAt: row.startedAt, metadata: { ...trace.metadata,
            inputSummary: sanitizeTraceDisplayText(row.inputSummary, 2400) } } }
      }).reverse()
      return { entries, ...(rows.length > 20 ? { before: rows[19].firstSequence } : {}) }
    },

    async listCitations(runId) {
      const rows = await (await database()).getAll<{ dataJson: string }>(
        `SELECT dataJson FROM assistant_run_journal WHERE runId = ? AND type = 'stream.event'
         AND json_extract(dataJson, '$.eventType') = 'citation' ORDER BY sequence DESC LIMIT 64`, [runId])
      const seen = new Set<string>()
      return [...rows].reverse().flatMap(({ dataJson }) => {
        if (dataJson.length > 8192) throw new AssistantRunPersistenceDataError('Citation exceeds limit')
        const item = JSON.parse(dataJson) as Record<string, unknown>
        if (typeof item.citationId !== 'string' || item.citationId.length > 512
          || item.title !== undefined && (typeof item.title !== 'string' || item.title.length > 512)
          || item.url !== undefined && (typeof item.url !== 'string' || item.url.length > 2048)) {
          throw new AssistantRunPersistenceDataError('Invalid citation')
        }
        if (seen.has(item.citationId)) return []
        seen.add(item.citationId)
        return [{ type: 'citation' as const, citationId: item.citationId,
          ...(typeof item.title === 'string' ? { title: item.title } : {}),
          ...(typeof item.url === 'string' ? { url: item.url } : {}) }]
      })
    },

    async getRequestSnapshot(runId) {
      const row = await (await database()).getFirst<AssistantRunRequestSnapshotRow>(
        `SELECT snapshot.runId, run.conversationId, run.providerId, run.model, run.routeDetailsJson,
                snapshot.capturedAt,
                snapshot.requestJson, snapshot.contextReceiptJson,
                snapshot.capabilityRevision, snapshot.requestHash, snapshot.schema
         FROM assistant_run_request_snapshots AS snapshot
         INNER JOIN assistant_runs AS run ON run.id = snapshot.runId
         WHERE snapshot.runId = ?`,
        [runId],
      )
      return row ? parseRequestSnapshotRow(row) : undefined
    },

    async getLatestContextReceipt(conversationId, signal) {
      throwIfAborted(signal)
      if (!isNonEmptyString(conversationId)) return undefined
      const db = await database()
      throwIfAborted(signal)
      const row = await db.getFirst<AssistantConversationContextReceiptRow>(
        `SELECT snapshot.runId, snapshot.capturedAt, snapshot.contextReceiptJson
         FROM assistant_run_request_snapshots AS snapshot
         INNER JOIN assistant_runs AS run ON run.id = snapshot.runId
         WHERE run.conversationId = ? AND snapshot.contextReceiptJson IS NOT NULL
         ORDER BY snapshot.capturedAt DESC, snapshot.runId DESC
         LIMIT 1`,
        [conversationId],
        signal,
      ).catch((error: unknown) => {
        // SQLite reports a generic AbortError when it skips a cancelled queued read.
        throwIfAborted(signal)
        throw error
      })
      throwIfAborted(signal)
      if (!row) return undefined
      if (!isNonEmptyString(row.runId) || !isNonNegativeInteger(row.capturedAt)) {
        throw new AssistantRunPersistenceDataError('An assistant context plan receipt is invalid.')
      }
      const receipt = parseContextReceipt(parseJson(row.contextReceiptJson ?? null))
      if (!receipt) return undefined
      return Object.freeze({
        runId: asAssistantRunId(row.runId),
        capturedAt: row.capturedAt,
        receipt: freezeJson(receipt),
      })
    },

    async clear() {
      const value = await database()
      await value.run('DELETE FROM assistant_runs')
    },

    async appendAndSave(entry, run, requestSnapshot, previousRun) {
      if (entry.runId !== run.id || entry.sequence !== run.journalSequence) {
        throw new AssistantRunPersistenceDataError('Assistant run journal state is not contiguous.')
      }
      assertChatRunKind(run)
      const firstDispatch = isFirstProviderDispatchCheckpoint(entry)
      const summaryRecovery = run.lifecycleCheckpoint?.summaryRecovery
      if (firstDispatch && !matchesFirstProviderDispatchSnapshot(entry, run, requestSnapshot)) {
        throw new AssistantRunPersistenceDataError('The first provider request checkpoint is invalid.')
      }
      const normalizedRequestSnapshot = requestSnapshot
        ? parseRequestSnapshotInput(requestSnapshot, entry, run)
        : undefined
      const value = await database()
      await value.transaction(async (transaction) => {
        const previous = await transaction.getFirst<JournalSequenceRow>(
          'SELECT sequence FROM assistant_run_journal WHERE runId = ? ORDER BY sequence DESC LIMIT 1',
          [entry.runId],
        )
        if (entry.sequence !== (previous?.sequence ?? 0) + 1) {
          throw new AssistantRunPersistenceDataError('Assistant run journal sequence is not contiguous.')
        }
        if (firstDispatch && !await transaction.getFirst(
          `SELECT 1 FROM assistant_runs AS run
             JOIN assistant_run_journal AS created ON created.runId = run.id AND created.sequence = 1
             JOIN assistant_run_journal AS started ON started.runId = run.id AND started.sequence = 2
           WHERE run.id = ? AND run.journalSequence = ? AND run.status = 'running'
             AND run.cancellationRequestedAt IS NULL AND run.checkpointJson IS NULL
             AND json_extract(run.harnessStateJson, '$.lifecycleCheckpoint') IS NULL
             AND created.type = 'run.created' AND json_extract(created.dataJson, '$.deferFirstRequestCapture') = 1
             AND started.type = 'run.started'`,
          [entry.runId, entry.sequence - 1],
        )) {
          throw new AssistantRunPersistenceDataError('The run is not waiting for its first provider request checkpoint.')
        }
        if (summaryRecovery && !firstDispatch) {
          if (!['run.paused', 'run.resumed', 'run.cancellation-requested'].includes(entry.type)) {
            throw new AssistantRunPersistenceDataError('The first summary attempt must consume its recovery binding.')
          }
          const saved = await transaction.getFirst<{ binding: string }>(
            `SELECT json_extract(run.harnessStateJson, '$.lifecycleCheckpoint.summaryRecovery') AS binding
             FROM assistant_runs AS run
             JOIN assistant_run_request_snapshots AS snapshot ON snapshot.runId = run.id
             JOIN assistant_run_journal AS saved ON saved.runId = run.id AND saved.occurredAt = snapshot.capturedAt
             WHERE run.id = ? AND run.journalSequence = ?
               AND json_extract(run.harnessStateJson, '$.lifecycleCheckpoint.summaryRecovery') IS NOT NULL
               AND saved.type = 'run.checkpointed' AND json_extract(saved.dataJson, '$.firstProviderDispatch') = 1
               AND NOT EXISTS (SELECT 1 FROM assistant_run_journal
                 WHERE runId = run.id AND type = 'provider.route-selected')`,
            [entry.runId, entry.sequence - 1],
          )
          if (!saved || JSON.stringify(readSummaryRecoveryBinding(parseJson(saved.binding))) !== JSON.stringify(readSummaryRecoveryBinding(summaryRecovery))) {
            throw new AssistantRunPersistenceDataError('The first summary recovery binding is missing or has changed.')
          }
        }
        if (!await saveStreamCheckpoint(transaction, entry, run, previousRun)) {
          await saveRun(transaction, run)
          await clearCheckpointSegments(transaction, run.id)
        }
        if (normalizedRequestSnapshot) {
          await insertRequestSnapshot(transaction, normalizedRequestSnapshot)
        }
        await appendJournalEntry(transaction, entry)
      })
    },
  }
}

async function insertRequestSnapshot(
  database: SqliteExecutor,
  snapshot: AssistantRunCapturedRequestSnapshot,
): Promise<void> {
  const contextReceipt = snapshot.schema === ASSISTANT_RUN_REQUEST_SNAPSHOT_SCHEMA
    ? snapshot.contextReceipt
    : undefined
  await database.run(
    `INSERT INTO assistant_run_request_snapshots (
       runId, capturedAt, requestJson, contextReceiptJson,
       capabilityRevision, requestHash, schema
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      snapshot.runId,
      snapshot.capturedAt,
      JSON.stringify(snapshot.request),
      contextReceipt ? JSON.stringify(contextReceipt) : null,
      snapshot.capabilityRevision ?? null,
      snapshot.requestHash ?? null,
      snapshot.schema,
    ],
  )
}

async function clearCheckpointSegments(database: SqliteExecutor, runId: string): Promise<void> {
  await database.run('DELETE FROM assistant_run_checkpoint_segments WHERE runId = ?', [runId])
}

async function saveStreamCheckpoint(
  database: SqliteExecutor,
  entry: RunJournalEntry,
  run: AssistantRun,
  previousRun: AssistantRun | undefined,
): Promise<boolean> {
  const checkpoint = run.checkpoint
  if (entry.type !== 'stream.event' || run.status !== 'running' || !checkpoint
    || !previousRun || previousRun.id !== run.id
    || previousRun.journalSequence !== entry.sequence - 1
    || Object.keys(run).some((key) => key !== 'checkpoint' && key !== 'journalSequence'
      && run[key as keyof AssistantRun] !== previousRun[key as keyof AssistantRun])) return false

  const previous = previousRun.checkpoint ?? { outputText: '', streamEventCount: 0 }
  if (checkpoint.streamEventCount <= previous.streamEventCount
    || !checkpoint.outputText.startsWith(previous.outputText)) return false

  const row = await database.getFirst<Pick<AssistantRunRow, 'journalSequence' | 'checkpointJson' | 'schema'>>(
    'SELECT journalSequence, checkpointJson, schema FROM assistant_runs WHERE id = ?', [run.id],
  )
  if (!row || row.journalSequence !== previousRun.journalSequence) {
    throw new AssistantRunPersistenceDataError('An assistant checkpoint predecessor is stale.')
  }
  if (row.schema === STREAM_RUN_SCHEMA || row.schema === HARNESS_STREAM_RUN_SCHEMA) {
    const header = parseStreamCheckpointHeader(row.checkpointJson)
    if (header.outputLength !== previous.outputText.length
      || header.streamEventCount !== previous.streamEventCount) {
      throw new AssistantRunPersistenceDataError('An assistant checkpoint predecessor is invalid.')
    }
  } else if (row.schema === RUN_SCHEMA || row.schema === HARNESS_RUN_SCHEMA) {
    const saved = parseCheckpoint(row.checkpointJson) ?? { outputText: '', streamEventCount: 0 }
    // Standalone save() deliberately resets the incremental representation.
    // An independently replaced predecessor must not be used as a delta base.
    if (saved.outputText !== previous.outputText || saved.streamEventCount !== previous.streamEventCount) return false
    await clearCheckpointSegments(database, run.id)
    if (previous.outputText) {
      await insertCheckpointSegment(database, run.id, previousRun.journalSequence, previous.outputText)
    }
  } else {
    throw new AssistantRunPersistenceDataError('An assistant run schema is unsupported.')
  }

  const delta = checkpoint.outputText.slice(previous.outputText.length)
  if (delta) await insertCheckpointSegment(database, run.id, entry.sequence, delta)
  const updated = await database.run(
    `UPDATE assistant_runs SET journalSequence = ?, checkpointJson = ?, schema = ?
     WHERE id = ? AND journalSequence = ?`,
    [entry.sequence, JSON.stringify({
      outputText: '',
      streamEventCount: checkpoint.streamEventCount,
      outputLength: checkpoint.outputText.length,
    }), run.engineVersion === HARNESS_ENGINE_VERSION ? HARNESS_STREAM_RUN_SCHEMA : STREAM_RUN_SCHEMA, run.id, previousRun.journalSequence],
  )
  if (updated.changes !== 1) throw new AssistantRunPersistenceDataError('An assistant checkpoint predecessor is stale.')
  return true
}

async function insertCheckpointSegment(
  database: SqliteExecutor, runId: string, sequence: number, text: string,
): Promise<void> {
  // JSON preserves UTF-16 fragments, including a surrogate pair split between
  // provider events. Binding the raw half-surrogate as SQLite TEXT would not.
  await database.run(
    'INSERT INTO assistant_run_checkpoint_segments (runId, sequence, outputJson) VALUES (?, ?, ?)',
    [runId, sequence, JSON.stringify(text)],
  )
}

function parseStreamCheckpointHeader(value: string | null): { outputLength: number; streamEventCount: number } {
  const parsed = parseJson(value)
  if (!isRecord(parsed) || parsed.outputText !== ''
    || !isNonNegativeInteger(parsed.outputLength) || !isNonNegativeInteger(parsed.streamEventCount)) {
    throw new AssistantRunPersistenceDataError('An incremental assistant checkpoint is invalid.')
  }
  return { outputLength: parsed.outputLength, streamEventCount: parsed.streamEventCount }
}

async function readRun(database: SqliteExecutor, row: AssistantRunRow): Promise<AssistantRun> {
  if (row.schema !== STREAM_RUN_SCHEMA && row.schema !== HARNESS_STREAM_RUN_SCHEMA) return parseRun(row)
  const header = parseStreamCheckpointHeader(row.checkpointJson)
  // Validate the envelope before reading segments; keep all reads on the same
  // transaction snapshot so a concurrent terminal/materialization cannot tear it.
  const run = parseRun({ ...row, schema: row.schema === HARNESS_STREAM_RUN_SCHEMA ? HARNESS_RUN_SCHEMA : RUN_SCHEMA })
  if (run.status !== 'running') throw new AssistantRunPersistenceDataError('An incremental assistant run is not running.')
  let outputText = ''
  let after = -1
  while (true) {
    const segments = await database.getAll<CheckpointSegmentRow>(
      `SELECT sequence, outputJson FROM assistant_run_checkpoint_segments
       WHERE runId = ? AND sequence > ? ORDER BY sequence LIMIT 128`,
      [run.id, after],
    )
    for (const segment of segments) {
      const text = parseJson(segment.outputJson)
      if (!isNonNegativeInteger(segment.sequence) || segment.sequence <= after
        || segment.sequence > run.journalSequence || typeof text !== 'string' || !text
        || text.length > header.outputLength - outputText.length) {
        throw new AssistantRunPersistenceDataError('An assistant checkpoint segment is invalid.')
      }
      outputText += text
      after = segment.sequence
    }
    if (segments.length < 128) break
  }
  if (outputText.length !== header.outputLength) {
    throw new AssistantRunPersistenceDataError('An assistant checkpoint is incomplete.')
  }
  return { ...run, checkpoint: { outputText, streamEventCount: header.streamEventCount } }
}

async function saveRun(database: SqliteExecutor, run: AssistantRun): Promise<void> {
  await database.run(
    `INSERT INTO assistant_runs (
       id, kind, conversationId, responseMessageId, workspaceWritebackHandoffJson,
       providerId, model, contextSnapshotId, status, createdAt,
       startedAt, cancellationRequestedAt, completedAt, journalSequence,
       checkpointJson, resultJson, failureJson, pendingModelOperationJson, schema, routeDetailsJson, harnessStateJson
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       kind = excluded.kind,
       conversationId = excluded.conversationId,
       responseMessageId = excluded.responseMessageId,
       workspaceWritebackHandoffJson = excluded.workspaceWritebackHandoffJson,
       providerId = excluded.providerId,
       model = excluded.model,
       contextSnapshotId = excluded.contextSnapshotId,
       status = excluded.status,
       createdAt = excluded.createdAt,
       startedAt = excluded.startedAt,
       cancellationRequestedAt = excluded.cancellationRequestedAt,
       completedAt = excluded.completedAt,
       journalSequence = excluded.journalSequence,
       checkpointJson = excluded.checkpointJson,
       resultJson = excluded.resultJson,
       failureJson = excluded.failureJson,
       pendingModelOperationJson = excluded.pendingModelOperationJson,
       schema = excluded.schema,
       routeDetailsJson = excluded.routeDetailsJson,
       harnessStateJson = excluded.harnessStateJson`,
    [
      run.id,
      run.kind,
      run.conversationId,
      run.responseMessageId ?? null,
      run.workspaceWritebackHandoff
        ? JSON.stringify(run.workspaceWritebackHandoff)
        : null,
      run.providerId,
      run.model,
      run.contextSnapshotId,
      run.status,
      run.createdAt,
      run.startedAt ?? null,
      run.cancellationRequestedAt ?? null,
      run.completedAt ?? null,
      run.journalSequence,
      run.checkpoint ? JSON.stringify(run.checkpoint) : null,
      run.result ? JSON.stringify(run.result) : null,
      run.failure ? JSON.stringify(run.failure) : null,
      run.pendingModelOperation ? JSON.stringify(run.pendingModelOperation) : null,
      run.engineVersion === HARNESS_ENGINE_VERSION ? HARNESS_RUN_SCHEMA : RUN_SCHEMA,
      run.routeDetails ? JSON.stringify(decodeAssistantRunRouteDetails(run.routeDetails)) : null,
      run.agentDefinition || run.lifecycleCheckpoint ? JSON.stringify(decodeHarnessState(JSON.stringify({ agentDefinition: run.agentDefinition, lifecycleCheckpoint: run.lifecycleCheckpoint,
        rootRunId: run.rootRunId, parentRunId: run.parentRunId, taskKind: run.taskKind, delegation: run.delegation }))) : null,
    ],
  )
}

function assertChatRunKind(run: AssistantRun): void {
  if (run.kind !== 'chat') {
    throw new AssistantRunPersistenceDataError('An assistant run kind is invalid.')
  }
}

async function appendJournalEntry(database: SqliteExecutor, entry: RunJournalEntry): Promise<void> {
  await database.run(
    `INSERT INTO assistant_run_journal (runId, sequence, type, occurredAt, dataJson, schema)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      entry.runId,
      entry.sequence,
      entry.type,
      entry.occurredAt,
      entry.data ? JSON.stringify(entry.data) : null,
      entry.schema,
    ],
  )
}

function parseRun(row: AssistantRunRow): AssistantRun {
  const kind = parseRunKind(row.kind)
  if ((row.schema !== RUN_SCHEMA && row.schema !== HARNESS_RUN_SCHEMA) || !isNonEmptyString(row.id) || !isNonEmptyString(row.conversationId) ||
    !isNonEmptyString(row.providerId) || !isNonEmptyString(row.model) || !isNonEmptyString(row.contextSnapshotId) ||
    !isRunStatus(row.status) || !isNonNegativeInteger(row.createdAt) || !isNonNegativeInteger(row.journalSequence)) {
    throw new AssistantRunPersistenceDataError('An assistant run record is invalid.')
  }

  const checkpoint = parseCheckpoint(row.checkpointJson)
  let routeDetails: AssistantRun['routeDetails']
  try { routeDetails = decodeAssistantRunRouteDetails(row.routeDetailsJson ? JSON.parse(row.routeDetailsJson) : undefined) }
  catch { throw new AssistantRunPersistenceDataError('An assistant run route-details version is unsupported or invalid.') }
  const result = parseResult(row.resultJson)
  const failure = parseFailure(row.failureJson)
  const pendingModelOperation = parsePendingModelOperation(row.pendingModelOperationJson, row.id)
  const startedAt = parseOptionalTimestamp(row.startedAt)
  const cancellationRequestedAt = parseOptionalTimestamp(row.cancellationRequestedAt)
  const completedAt = parseOptionalTimestamp(row.completedAt)
  const responseMessageId = parseOptionalId(row.responseMessageId)
  const workspaceWritebackHandoff = parseWorkspaceWritebackHandoff(
    row.workspaceWritebackHandoffJson,
    row.id,
    row.conversationId,
    responseMessageId,
  )

  if (row.status === 'succeeded' && (!result || completedAt === undefined)) {
    throw new AssistantRunPersistenceDataError('A completed assistant run is missing its result.')
  }
  if (row.status === 'failed' && (!failure || completedAt === undefined)) {
    throw new AssistantRunPersistenceDataError('A failed assistant run is missing its failure record.')
  }
  if (row.status === 'cancelled' && completedAt === undefined) {
    throw new AssistantRunPersistenceDataError('A cancelled assistant run is missing its completion time.')
  }
  if ((row.status === 'awaiting-confirmation') !== Boolean(pendingModelOperation)) {
    throw new AssistantRunPersistenceDataError('An assistant run has inconsistent pending model-operation state.')
  }

  return {
    ...decodeHarnessState(row.harnessStateJson),
    id: asAssistantRunId(row.id),
    ...(row.schema === HARNESS_RUN_SCHEMA ? { engineVersion: HARNESS_ENGINE_VERSION } : {}),
    kind,
    conversationId: row.conversationId,
    ...(responseMessageId ? { responseMessageId } : {}),
    ...(workspaceWritebackHandoff ? { workspaceWritebackHandoff } : {}),
    providerId: row.providerId,
    model: row.model,
    ...(routeDetails ? { routeDetails } : {}),
    contextSnapshotId: asContextSnapshotId(row.contextSnapshotId),
    status: row.status,
    createdAt: row.createdAt,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(cancellationRequestedAt === undefined ? {} : { cancellationRequestedAt }),
    ...(completedAt === undefined ? {} : { completedAt }),
    journalSequence: row.journalSequence,
    ...(checkpoint ? { checkpoint } : {}),
    ...(pendingModelOperation ? { pendingModelOperation } : {}),
    ...(result ? { result } : {}),
    ...(failure ? { failure } : {}),
  }
}

function parseJournalEntry(row: RunJournalRow): RunJournalEntry {
  if (row.schema !== 'islemind.assistant-run-journal-entry.v1' || !isNonEmptyString(row.runId) ||
    !isNonNegativeInteger(row.sequence) || row.sequence < 1 || !isRunJournalEventType(row.type) ||
    !isNonNegativeInteger(row.occurredAt)) {
    throw new AssistantRunPersistenceDataError('An assistant run journal record is invalid.')
  }

  const data = parseJsonRecord(row.dataJson)
  return {
    schema: row.schema,
    runId: asAssistantRunId(row.runId),
    sequence: row.sequence,
    type: row.type,
    occurredAt: row.occurredAt,
    ...(data ? { data } : {}),
  }
}

function parseRequestSnapshotInput(
  value: AssistantRunCapturedRequestSnapshot,
  entry: RunJournalEntry,
  run: AssistantRun,
): AssistantRunCapturedRequestSnapshot {
  if ((!(entry.type === 'run.created' && entry.sequence === 1) && !isFirstProviderDispatchCheckpoint(entry)) || value.runId !== entry.runId ||
    value.capturedAt !== entry.occurredAt || value.request.conversationId !== run.conversationId ||
    value.request.providerId !== run.providerId || value.request.model !== run.model) {
    throw new AssistantRunPersistenceDataError('An assistant run request snapshot is invalid.')
  }
  if (value.schema === ASSISTANT_RUN_REQUEST_SNAPSHOT_SCHEMA && isChatRequest(value.request)) {
    const contextReceipt = parseContextReceipt(value.contextReceipt)
    assertRequestIdentity(value.capabilityRevision, value.requestHash, value.request)
    return {
      schema: ASSISTANT_RUN_REQUEST_SNAPSHOT_SCHEMA,
      runId: value.runId,
      capturedAt: value.capturedAt,
      request: cloneRequest(value.request),
      ...(value.capabilityRevision ? { capabilityRevision: value.capabilityRevision } : {}),
      ...(value.requestHash ? { requestHash: value.requestHash } : {}),
      ...(contextReceipt ? { contextReceipt } : {}),
    }
  }
  if (value.schema === ASSISTANT_RUN_ACTIVITY_REQUEST_SNAPSHOT_SCHEMA &&
    isAssistantActivityRequestEvidence(value.request)) {
    assertRequestIdentity(
      value.capabilityRevision,
      value.requestHash,
      value.request,
      value.request.payload,
    )
    return {
      schema: ASSISTANT_RUN_ACTIVITY_REQUEST_SNAPSHOT_SCHEMA,
      runId: value.runId,
      capturedAt: value.capturedAt,
      request: cloneActivityRequestEvidence(value.request),
      ...(value.capabilityRevision ? { capabilityRevision: value.capabilityRevision } : {}),
      ...(value.requestHash ? { requestHash: value.requestHash } : {}),
    }
  }
  throw new AssistantRunPersistenceDataError('An assistant run request snapshot is invalid.')
}

function parseRequestSnapshotRow(
  row: AssistantRunRequestSnapshotRow,
): AssistantRunCapturedRequestSnapshot {
  if (!isNonEmptyString(row.runId) || !isNonEmptyString(row.conversationId) ||
    !isNonEmptyString(row.providerId) || !isNonEmptyString(row.model) ||
    !isNonNegativeInteger(row.capturedAt)) {
    throw new AssistantRunPersistenceDataError('An assistant run request snapshot is invalid.')
  }
  const request = parseJson(row.requestJson)
  const contextReceipt = parseContextReceipt(parseJson(row.contextReceiptJson ?? null))
  // The snapshot is the immutable original request, while run provider/model
  // now identify actual output. Its captured hash, not the latest route, binds it.
  let hasActualRoute = false
  if (row.routeDetailsJson != null) {
    try { hasActualRoute = !!decodeAssistantRunRouteDetails(JSON.parse(row.routeDetailsJson)) }
    catch { throw new AssistantRunPersistenceDataError('An assistant run route-details version is unsupported or invalid.') }
  }
  if (row.schema === ASSISTANT_RUN_REQUEST_SNAPSHOT_SCHEMA && isChatRequest(request) &&
    request.conversationId === row.conversationId &&
    (hasActualRoute || (request.providerId === row.providerId && request.model === row.model))) {
    assertRequestIdentity(row.capabilityRevision ?? undefined, row.requestHash ?? undefined, request)
    return Object.freeze({
      schema: ASSISTANT_RUN_REQUEST_SNAPSHOT_SCHEMA,
      runId: asAssistantRunId(row.runId),
      capturedAt: row.capturedAt,
      request: cloneRequest(request),
      ...(row.capabilityRevision ? { capabilityRevision: row.capabilityRevision } : {}),
      ...(row.requestHash ? { requestHash: row.requestHash } : {}),
      ...(contextReceipt ? { contextReceipt: freezeJson(contextReceipt) } : {}),
    })
  }
  if (row.schema === ASSISTANT_RUN_ACTIVITY_REQUEST_SNAPSHOT_SCHEMA &&
    isAssistantActivityRequestEvidence(request) && request.conversationId === row.conversationId &&
    request.providerId === row.providerId && request.model === row.model) {
    if (contextReceipt !== undefined) {
      throw new AssistantRunPersistenceDataError('An assistant run request snapshot is invalid.')
    }
    assertRequestIdentity(
      row.capabilityRevision ?? undefined,
      row.requestHash ?? undefined,
      request,
      request.payload,
    )
    return Object.freeze({
      schema: ASSISTANT_RUN_ACTIVITY_REQUEST_SNAPSHOT_SCHEMA,
      runId: asAssistantRunId(row.runId),
      capturedAt: row.capturedAt,
      request: freezeJson(request),
      ...(row.capabilityRevision ? { capabilityRevision: row.capabilityRevision } : {}),
      ...(row.requestHash ? { requestHash: row.requestHash } : {}),
    })
  }
  throw new AssistantRunPersistenceDataError('An assistant run request snapshot is invalid.')
}

function isAssistantActivityRequestEvidence(
  value: unknown,
): value is AssistantActivityRequestEvidence {
  if (!isRecord(value) || !hasExactKeys(value, [
    'schema',
    'conversationId',
    'providerId',
    'model',
    'payload',
    'redactedFields',
  ], ['contextReceipt'])) return false
  if (value.schema !== ASSISTANT_ACTIVITY_REQUEST_EVIDENCE_SCHEMA ||
    !isBoundedString(value.conversationId, 320) || !isBoundedString(value.providerId, 320) ||
    !isBoundedString(value.model, 320) || !isJsonRecord(value.payload) ||
    !Array.isArray(value.redactedFields) || value.redactedFields.length > 512 ||
    !value.redactedFields.every((field) => isBoundedString(field, 512)) ||
    (value.contextReceipt !== undefined && !isAssistantContextPlanReceipt(value.contextReceipt))) {
    return false
  }
  try {
    return JSON.stringify(value).length <= 4 * 1024 * 1024
  } catch {
    return false
  }
}

function assertRequestIdentity(
  capabilityRevision: unknown,
  requestHash: unknown,
  request: unknown,
  capabilityInput = request,
): void {
  if (capabilityRevision !== undefined && !isAssistantCapabilityRevision(capabilityRevision)) {
    throw new AssistantRunPersistenceDataError('An assistant capability revision is invalid.')
  }
  if (requestHash !== undefined && !isAssistantRequestHash(requestHash)) {
    throw new AssistantRunPersistenceDataError('An assistant request hash is invalid.')
  }
  if ((capabilityRevision === undefined) !== (requestHash === undefined)) {
    throw new AssistantRunPersistenceDataError('Assistant request identity evidence is incomplete.')
  }
  if (capabilityRevision === undefined || requestHash === undefined) return
  if (requestHash !== buildAssistantRequestHash(request)) {
    throw new AssistantRunPersistenceDataError('An assistant request hash does not match its request evidence.')
  }
  if (capabilityRevision !== buildAssistantCapabilityRevision(capabilityInput)) {
    throw new AssistantRunPersistenceDataError('An assistant capability revision does not match its request evidence.')
  }
}

function cloneActivityRequestEvidence(
  value: AssistantActivityRequestEvidence,
): AssistantActivityRequestEvidence {
  try {
    const cloned = JSON.parse(JSON.stringify(value))
    if (!isAssistantActivityRequestEvidence(cloned)) throw new Error('invalid')
    return freezeJson(cloned)
  } catch {
    throw new AssistantRunPersistenceDataError('An assistant run request snapshot is invalid.')
  }
}

function parseContextReceipt(value: unknown): AssistantContextPlanReceipt | undefined {
  if (value === undefined || value === null) return undefined
  if (!isAssistantContextPlanReceipt(value)) {
    throw new AssistantRunPersistenceDataError('An assistant context plan receipt is invalid.')
  }
  try {
    return cloneAssistantContextPlanReceipt(value)
  } catch {
    throw new AssistantRunPersistenceDataError('An assistant context plan receipt is invalid.')
  }
}

function parseCheckpoint(value: string | null) {
  const parsed = parseJson(value)
  if (parsed === undefined) return undefined
  if (!isRecord(parsed) || !isNonNegativeInteger(parsed.streamEventCount) || typeof parsed.outputText !== 'string') {
    throw new AssistantRunPersistenceDataError('An assistant run checkpoint is invalid.')
  }
  return { outputText: parsed.outputText, streamEventCount: parsed.streamEventCount }
}

function parseResult(value: string | null) {
  const parsed = parseJson(value)
  if (parsed === undefined) return undefined
  if (!isRecord(parsed) || !isNonNegativeInteger(parsed.streamEventCount) || typeof parsed.outputText !== 'string') {
    throw new AssistantRunPersistenceDataError('An assistant run result is invalid.')
  }
  return { outputText: parsed.outputText, streamEventCount: parsed.streamEventCount }
}

function parseFailure(value: string | null): AssistantRunFailure | undefined {
  const parsed = parseJson(value)
  if (parsed === undefined) return undefined
  if (!isRecord(parsed) || typeof parsed.code !== 'string' || typeof parsed.message !== 'string' ||
    !isFailureCode(parsed.code) ||
    (parsed.httpStatus !== undefined && !isAssistantRunFailureHttpStatus(parsed.httpStatus)) ||
    (parsed.providerErrorCode !== undefined && !isAssistantRunFailureProviderErrorCode(parsed.providerErrorCode))) {
    throw new AssistantRunPersistenceDataError('An assistant run failure is invalid.')
  }
  const continuation = parsed.continuation === undefined
    ? undefined
    : parseContinuationIdentity(parsed.continuation)
  return {
    code: parsed.code,
    message: parsed.message,
    ...(parsed.httpStatus !== undefined ? { httpStatus: parsed.httpStatus } : {}),
    ...(parsed.providerErrorCode !== undefined ? { providerErrorCode: parsed.providerErrorCode } : {}),
    ...(continuation ? { continuation } : {}),
  }
}

function parseContinuationIdentity(value: unknown): AssistantActivityContinuationIdentity {
  if (!isRecord(value) || !hasExactKeys(value, [
    'schema',
    'id',
    'phase',
    'providerId',
    'model',
    'requestHash',
    'stepIndex',
    'mode',
    'resume',
  ]) || value.schema !== ASSISTANT_ACTIVITY_CONTINUATION_IDENTITY_SCHEMA ||
    value.phase !== 'provider-turn' || value.resume !== 'new-turn-only' ||
    (value.mode !== 'native' && value.mode !== 'structured') ||
    !isBoundedString(value.id, 512) || !isBoundedString(value.providerId, 512) ||
    !isBoundedString(value.model, 512) || !isAssistantRequestHash(value.requestHash) ||
    !isNonNegativeInteger(value.stepIndex) || value.stepIndex > 1_000_000) {
    throw new AssistantRunPersistenceDataError('An assistant run continuation identity is invalid.')
  }
  return Object.freeze({
    schema: ASSISTANT_ACTIVITY_CONTINUATION_IDENTITY_SCHEMA,
    id: value.id,
    phase: 'provider-turn',
    providerId: value.providerId,
    model: value.model,
    requestHash: value.requestHash,
    stepIndex: value.stepIndex,
    mode: value.mode,
    resume: 'new-turn-only',
  })
}

function parsePendingModelOperation(
  value: string | null,
  expectedRunId: string,
): PendingModelOperation | undefined {
  const parsed = parseJson(value)
  if (parsed === undefined) return undefined
  if (!isRecord(parsed) || parsed.schema !== 'islemind.pending-model-operation.v1' ||
    parsed.runId !== expectedRunId || !isBoundedString(parsed.callId, 320) ||
    !isBoundedString(parsed.operationId, 160) || !isBoundedString(parsed.catalogRevision, 320) ||
    !isBoundedString(parsed.argumentDigest, 256) || !isBoundedString(parsed.idempotencyKey, 512) ||
    !isBoundedString(parsed.continuationToken, 512) || !isNonNegativeInteger(parsed.stepIndex) ||
    !isNonNegativeInteger(parsed.maxSteps) || parsed.maxSteps < 1 ||
    !isNonNegativeInteger(parsed.requestedAt) || !isChatRequest(parsed.continuationRequest) ||
    (parsed.continuationMode !== 'native' && parsed.continuationMode !== 'structured') ||
    typeof parsed.continuationOutputText !== 'string' || parsed.continuationOutputText.length > 131_072 ||
    !isJsonRecord(parsed.continuationState) || !isBoundedString(parsed.continuationDigest, 256)) {
    throw new AssistantRunPersistenceDataError('A pending model-operation record is invalid.')
  }
  return {
    schema: PENDING_MODEL_OPERATION_SCHEMA,
    runId: asAssistantRunId(parsed.runId),
    callId: parsed.callId,
    operationId: parsed.operationId,
    catalogRevision: parsed.catalogRevision,
    argumentDigest: parsed.argumentDigest,
    idempotencyKey: parsed.idempotencyKey,
    continuationToken: parsed.continuationToken,
    stepIndex: parsed.stepIndex,
    maxSteps: parsed.maxSteps,
    requestedAt: parsed.requestedAt,
    continuationRequest: cloneRequest(parsed.continuationRequest),
    continuationMode: parsed.continuationMode,
    continuationOutputText: parsed.continuationOutputText,
    continuationState: freezeJson(parsed.continuationState),
    continuationDigest: parsed.continuationDigest,
  }
}

function parseWorkspaceWritebackHandoff(
  value: string | null,
  expectedRunId: string,
  expectedConversationId: string,
  expectedAssistantMessageId: string | undefined,
): AssistantConversationWorkspaceWritebackHandoff | undefined {
  const parsed = parseJson(value)
  if (parsed === undefined) return undefined
  if (
    !isRecord(parsed)
    || !hasExactKeys(parsed, [
      'schema',
      'assistantRunId',
      'conversationId',
      'assistantMessageId',
      'workspaceId',
      'repositoryAuthorityRevision',
      'latestUserInput',
      'orderedCharacterIds',
      'policy',
      'occurredAt',
      'idempotencyKey',
    ], ['selectedSceneId'])
    || parsed.schema !== ASSISTANT_CONVERSATION_WORKSPACE_WRITEBACK_HANDOFF_SCHEMA
    || !isBoundedWorkspaceWritebackIdentity(parsed.assistantRunId)
    || !isBoundedWorkspaceWritebackIdentity(parsed.conversationId)
    || !isBoundedWorkspaceWritebackIdentity(parsed.assistantMessageId)
    || !isBoundedWorkspaceWritebackIdentity(parsed.workspaceId)
    || !isNonNegativeInteger(parsed.repositoryAuthorityRevision)
    || typeof parsed.latestUserInput !== 'string'
    || parsed.latestUserInput.length > WORKSPACE_WRITEBACK_INPUT_MAX_CHARACTERS
    || !isNonNegativeInteger(parsed.occurredAt)
    || typeof parsed.idempotencyKey !== 'string'
    || !WORKSPACE_WRITEBACK_IDEMPOTENCY_KEY_PATTERN.test(parsed.idempotencyKey)
  ) {
    throw new AssistantRunPersistenceDataError('An assistant run workspace writeback handoff is invalid.')
  }

  const selectedSceneId = parsed.selectedSceneId === undefined
    ? undefined
    : parseWorkspaceWritebackIdentity(parsed.selectedSceneId)
  const orderedCharacterIds = parseWorkspaceWritebackCharacterIds(parsed.orderedCharacterIds)
  const policy = parseWorkspaceWritebackPolicy(parsed.policy)
  if (
    (parsed.selectedSceneId !== undefined && selectedSceneId === undefined)
    || orderedCharacterIds === undefined
    || policy === undefined
    || parsed.assistantRunId !== expectedRunId
    || parsed.conversationId !== expectedConversationId
    || parsed.assistantMessageId !== expectedAssistantMessageId
  ) {
    throw new AssistantRunPersistenceDataError('An assistant run workspace writeback handoff is invalid.')
  }

  return Object.freeze({
    schema: ASSISTANT_CONVERSATION_WORKSPACE_WRITEBACK_HANDOFF_SCHEMA,
    assistantRunId: asAssistantRunId(parsed.assistantRunId),
    conversationId: parsed.conversationId,
    assistantMessageId: parsed.assistantMessageId,
    workspaceId: parsed.workspaceId,
    repositoryAuthorityRevision: parsed.repositoryAuthorityRevision,
    latestUserInput: parsed.latestUserInput,
    ...(selectedSceneId ? { selectedSceneId } : {}),
    orderedCharacterIds,
    policy,
    occurredAt: parsed.occurredAt,
    idempotencyKey: parsed.idempotencyKey,
  })
}

function parseWorkspaceWritebackPolicy(
  value: unknown,
): AssistantConversationWorkspaceWritebackPolicy | undefined {
  if (
    !isRecord(value)
    || !hasExactKeys(value, [
      'schema',
      'summary',
      'characterUpdates',
      'lorebookUpdates',
      'relationshipMemoryUpdates',
      'sceneUpdates',
    ])
    || value.schema !== ASSISTANT_CONVERSATION_WORKSPACE_WRITEBACK_POLICY_SCHEMA
    || value.summary !== 'commit'
    || value.characterUpdates !== 'review'
    || value.lorebookUpdates !== 'review'
    || value.relationshipMemoryUpdates !== 'review'
    || value.sceneUpdates !== 'review'
  ) {
    return undefined
  }
  return Object.freeze({
    schema: ASSISTANT_CONVERSATION_WORKSPACE_WRITEBACK_POLICY_SCHEMA,
    summary: 'commit',
    characterUpdates: 'review',
    lorebookUpdates: 'review',
    relationshipMemoryUpdates: 'review',
    sceneUpdates: 'review',
  })
}

function parseWorkspaceWritebackCharacterIds(
  value: unknown,
): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > WORKSPACE_WRITEBACK_MAX_SELECTED_CHARACTERS) {
    return undefined
  }
  const result: string[] = []
  const seen = new Set<string>()
  for (const candidate of value) {
    const characterId = parseWorkspaceWritebackIdentity(candidate)
    if (!characterId || seen.has(characterId)) return undefined
    seen.add(characterId)
    result.push(characterId)
  }
  return Object.freeze(result)
}

function parseWorkspaceWritebackIdentity(value: unknown): string | undefined {
  return isBoundedWorkspaceWritebackIdentity(value) ? value : undefined
}

function isBoundedWorkspaceWritebackIdentity(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= WORKSPACE_WRITEBACK_IDENTITY_MAX_CHARACTERS
    && value.trim().length > 0
}

function hasExactKeys(
  value: Readonly<Record<string, unknown>>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value)
  if (keys.length < required.length || keys.length > required.length + optional.length) return false
  const allowed = new Set([...required, ...optional])
  return required.every((key) => Object.prototype.hasOwnProperty.call(value, key))
    && keys.every((key) => allowed.has(key))
}

function parseJsonRecord(value: string | null): JsonRecord | undefined {
  const parsed = parseJson(value)
  if (parsed === undefined) return undefined
  if (!isJsonRecord(parsed)) throw new AssistantRunPersistenceDataError('Assistant run journal data is invalid.')
  return parsed
}

function parseJson(value: string | null): unknown {
  if (value === null) return undefined
  try {
    return JSON.parse(value)
  } catch {
    throw new AssistantRunPersistenceDataError('An assistant run JSON envelope is invalid.')
  }
}

function isRunStatus(value: string): value is AssistantRunStatus {
  return value === 'paused' || value === 'queued' || value === 'running' || value === 'awaiting-confirmation' ||
    value === 'succeeded' || value === 'failed' || value === 'cancelled'
}

function parseRunKind(value: string): AssistantRun['kind'] {
  if (value === 'chat') return 'chat'
  throw new AssistantRunPersistenceDataError('An assistant run kind is invalid.')
}

function isRunJournalEventType(value: string): value is RunJournalEventType {
  return value === 'run.paused' || value === 'run.resumed' || value === 'run.steered' || value === 'run.checkpointed' ||
    value === 'run.created' || value === 'run.started' || value === 'stream.event' ||
    value === 'provider.route-selected' || value === 'provider-continuation.started' ||
    value === 'provider-continuation.completed' || value === 'model-operation.selected' ||
    value === 'run.awaiting-confirmation' || value === 'run.confirmation-resolved' ||
    value === 'run.cancellation-requested' || value === 'run.succeeded' || value === 'run.failed' ||
    value === 'run.cancelled'
}

function isFailureCode(value: string): value is AssistantRunFailure['code'] {
  return value === 'cancelled' || value === 'interrupted' || value === 'output_limit_exceeded' || value === 'provider_failed' ||
    value === 'activity_failed'
}

function parseOptionalTimestamp(value: number | null): number | undefined {
  if (value === null) return undefined
  if (!isNonNegativeInteger(value)) throw new AssistantRunPersistenceDataError('An assistant run timestamp is invalid.')
  return value
}

function parseOptionalId(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined
  if (!isNonEmptyString(value)) throw new AssistantRunPersistenceDataError('An assistant run message identifier is invalid.')
  return value
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isBoundedString(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isJsonRecord(value: unknown): value is JsonRecord {
  if (!isRecord(value)) return false
  return Object.values(value).every(isJsonValue)
}

function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  return isJsonRecord(value)
}

function freezeJson<Value>(value: Value): Value {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const child of Object.values(value as Record<string, unknown>)) freezeJson(child)
  return Object.freeze(value)
}

function cloneRequest(value: ChatRequest): ChatRequest {
  try {
    return freezeChatRequest(value)
  } catch {
    throw new AssistantRunPersistenceDataError('An assistant run request snapshot is invalid.')
  }
}
