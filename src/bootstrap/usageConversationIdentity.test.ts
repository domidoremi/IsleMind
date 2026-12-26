import { buildUsageRecordFilter, parseUsageRoute } from '@/presentation/features/settings/usageNavigation'
import { LEGACY_USAGE_PORTABLE_SNAPSHOT_SCHEMA, USAGE_PORTABLE_SNAPSHOT_SCHEMA, UsageSnapshotConflictError, type UsagePortableSnapshot } from '@/modules/diagnostics'
import type { Conversation } from '@/types/chatContracts'
import { deferred, loadProviderAdmissionStoreFixture, prepareStoreExecution } from './testing/providerAdmissionStoreFixture'
import type * as UsageRuntime from './usageStatisticsRuntime'

const sharedPrefix = 'a'.repeat(160)
const longestID = `${sharedPrefix}b${'\u754c'.repeat(90)}%2F\u{1f680}`

function recordUsage(runtime: typeof UsageRuntime, conversationId: string, requestId: string, inputTokens: number, now: number) {
  return runtime.recordProviderUsageAttempt({
    provider: { id: 'usage-test-provider', name: 'Usage test provider', type: 'openai', baseUrl: 'https://example.invalid/v1' },
    upstreamModel: 'test-model', operationSource: 'chat', status: 'success', attempt: 0, attemptReason: 'initial',
    startedAt: now - 2, completedAt: now - 1, conversationId, usage: { source: 'provider', inputTokens },
    execution: { schema: 'islemind.request-execution.v1', logicalRequestId: requestId, requestStartedAt: now - 2 },
  })
}

function conversationFilter(conversationId: string, now: number) {
  const { filters } = parseUsageRoute({ range: 'all', conversationId })
  return buildUsageRecordFilter(filters, now)
}

it('keeps exact 160, 161 and 256 character conversation identities separate in SQLite and request details', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    const now = Date.now()
    const calls = [
      [sharedPrefix, 'short-request', 1],
      [`${sharedPrefix}b`, 'long-request', 99],
      [longestID, 'boundary-request', 257],
    ] as const
    expect(calls.map(([id]) => id.length)).toEqual([160, 161, 256])
    for (const [id, requestId, tokens] of calls) {
      expect(await recordUsage(runtime, id, requestId, tokens, now)).toBe(true)
    }
    for (const [id, requestId, tokens] of calls) {
      const reference = { kind: 'request', id: requestId } as const
      const filtered = await runtime.loadUsageStatistics({ filter: conversationFilter(id, now) })
      expect(filtered.summary.inputTokens).toBe(tokens)
      expect(filtered.records.records.map(record => record.conversationId)).toEqual([id])
      expect(filtered.requests.requests.map(request => request.reference)).toEqual([reference])
      expect(await runtime.loadUsageExecutionDetail(reference)).toMatchObject({
        requests: [{ conversationId: id }], attempts: [{ conversationId: id }], summary: { inputTokens: tokens },
      })
    }
  } finally {
    await fixture.close()
  }
})

it('keeps measured usage for IDs that cannot make an exact route without linking a different conversation', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    const now = Date.now()
    expect(await recordUsage(runtime, sharedPrefix, 'valid-conversation', 1, now)).toBe(true)
    const invalidIds = [`${longestID}c`, ` ${sharedPrefix} `, `${sharedPrefix}\u0000`, `${sharedPrefix}\ud800`, ' ']
    const invalidWrites: boolean[] = []
    for (const [index, id] of invalidIds.entries()) {
      invalidWrites.push(await recordUsage(runtime, id, `unlinked-request-${index}`, 5, now))
    }
    expect(invalidWrites).toEqual(invalidIds.map(() => true))
    const all = await runtime.loadUsageStatistics({ filter: { endAt: now } })
    expect(all.summary.inputTokens).toBe(1 + 5 * invalidIds.length)
    expect(all.conversations.map(row => row.conversationId)).toEqual([sharedPrefix])
    const detail = await runtime.loadUsageExecutionDetail({ kind: 'request', id: 'unlinked-request-0' })
    expect(detail?.summary.inputTokens).toBe(5)
    expect(detail?.requests[0]).not.toHaveProperty('conversationId')
    expect(detail?.attempts[0]).not.toHaveProperty('conversationId')
    expect((await runtime.loadUsageStatistics({ filter: conversationFilter(sharedPrefix, now) })).summary.inputTokens).toBe(1)
  } finally {
    await fixture.close()
  }
})

it.each([
  ['short', 'ordinary-reply', 'ordinary-reply'],
  ['256-unit', longestID, longestID],
  ['oversize', `${longestID}c`, undefined],
  ['padded', ` ${sharedPrefix} `, undefined],
] as const)('records measured usage for a persisted reply with a %s message ID', async (_case, messageId, linkedMessageId) => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const persistence = require('@/presentation/features/conversations/conversationStorePersistenceCommand') as
    typeof import('@/presentation/features/conversations/conversationStorePersistenceCommand')
  const { conversationStorePersistence } = require('./conversationStorePersistence') as typeof import('./conversationStorePersistence')
  persistence.bindConversationStorePersistence(conversationStorePersistence)
  try {
    const { useChatStore } = require('@/store/chatStore') as typeof import('@/store/chatStore')
    const { attributeConversationUsageRequest } = require('./conversationUsageRuntime') as typeof import('./conversationUsageRuntime')
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    const execution = await prepareStoreExecution(fixture)
    const now = Date.now()
    const conversationId = 'persisted-reply-conversation'
    await conversationStorePersistence.saveRecord({ id: conversationId, title: 'Saved conversation', providerId: execution.req.provider.id,
      model: execution.req.model, systemPrompt: '', temperature: 0.7, maxTokens: 100, createdAt: now, updatedAt: now,
      messages: [{ id: sharedPrefix, role: 'assistant', content: 'Unrelated reply', status: 'done', timestamp: now },
        { id: messageId, role: 'assistant', content: '', status: 'sending', timestamp: now, usageAccounting: 'provider-attempts' }],
    })
    const conversation = await persistence.loadConversationRecord(conversationId)
    expect(conversation?.messages.map(message => message.id)).toEqual([sharedPrefix, messageId])
    useChatStore.setState({ conversations: [conversation!] })
    const request = attributeConversationUsageRequest({ ...execution.req, conversationId }, conversationId, messageId)
    const receipt = request.usageContext!.execution!

    await fixture.executor.executeHttpSseChat({ ...execution.input, req: request })

    expect(execution.wire).toHaveBeenCalledTimes(1)
    expect(execution.input.onDone).toHaveBeenCalledTimes(1)
    const detail = await runtime.loadUsageExecutionDetail({ kind: 'response', id: receipt.responseExecutionId! })
    expect(detail?.requests).toMatchObject([{ conversationId, reference: { kind: 'request', id: receipt.logicalRequestId } }])
    expect(detail?.requests[0]?.messageId).toBe(linkedMessageId)
    expect(detail?.attempts.map(attempt => attempt.tokens)).toEqual([{ inputTokens: 2, outputTokens: 1, totalTokens: 3 }])
    const saved = await persistence.loadConversationRecord(conversationId)
    expect(saved?.messages[0]?.usageExecution).toBeUndefined()
    expect(saved?.messages[1]).toMatchObject({ id: messageId,
      usageExecution: { responseExecutionId: receipt.responseExecutionId, requestIds: [receipt.logicalRequestId] } })
  } finally {
    persistence.releaseConversationStorePersistence(conversationStorePersistence)
    await fixture.close()
  }
})

function legacyConversation(id: string, timestamp: number, inputTokens: number, messageId = 'answer'): Conversation {
  return { id, title: 'Saved conversation', providerId: 'legacy-provider', model: 'legacy-model',
    systemPrompt: '', temperature: 0.7, maxTokens: 100, createdAt: timestamp, updatedAt: timestamp,
    messages: [{ id: messageId, role: 'assistant', content: 'Saved reply', status: 'done', timestamp,
      providerId: 'legacy-provider', model: 'legacy-model', usage: { source: 'provider', inputTokens } }],
  }
}

it('preserves distinct first-import legacy records for exact conversation and message identities', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    const now = Date.now()
    const conversations = [
      legacyConversation(sharedPrefix, now - 1, 1),
      legacyConversation(`${sharedPrefix}b`, now - 1, 99),
      legacyConversation(longestID, now - 1, 13, longestID),
      legacyConversation('one:two', now - 1, 8, 'three'),
      legacyConversation('one', now - 1, 5, 'two:three'),
      legacyConversation(` ${sharedPrefix} `, now - 1, 17),
    ]
    await conversationPersistence.replaceAll(conversations)
    expect(await recordUsage(runtime, 'recent-chat', 'recent-request', 23, now)).toBe(true)
    const usage = await runtime.loadUsageStatistics({ filter: { endAt: now } })
    expect(usage.summary.inputTokens).toBe(166)
    expect(usage.records.total).toBe(7)
    for (const conversation of conversations.slice(0, -1)) {
      const expectedTokens = conversation.messages[0]!.usage!.inputTokens
      const result = await runtime.loadUsageStatistics({ filter: conversationFilter(conversation.id, now) })
      expect(result.records.records).toMatchObject([{ conversationId: conversation.id, tokens: { inputTokens: expectedTokens } }])
      const reference = result.requests.requests[0]!.reference
      expect(await runtime.loadUsageExecutionDetail(reference)).toMatchObject({ attempts: [{ conversationId: conversation.id }] })
    }
    expect(usage.records.records.find(record => record.tokens.inputTokens === 17)).not.toHaveProperty('conversationId')
  } finally {
    await fixture.close()
  }
})

it('keeps a partial legacy scan retryable and imports both conversations after repair', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    const now = Date.now()
    const damaged = legacyConversation('needs-repair', now - 1, 13)
    await conversationPersistence.replaceAll([legacyConversation('readable', now, 19), damaged])
    const database = await fixture.provider.get()
    await database.run('UPDATE conversation_message_records SET messageJson = ? WHERE conversationId = ?', ['{incomplete', damaged.id])

    await expect(runtime.loadUsagePortableSnapshotForExport()).rejects.toMatchObject({ name: 'ConversationRepositoryDataError' })
    expect(await runtime.usagePortableSnapshotRepository.load()).toMatchObject({ legacyConversationUsageImported: false, records: [] })

    await conversationPersistence.save(damaged)
    const snapshot = await runtime.loadUsagePortableSnapshotForExport()
    expect(snapshot).toMatchObject({ legacyConversationUsageImported: true, records: [
      { conversationId: 'readable', tokens: { inputTokens: 19 } },
      { conversationId: damaged.id, tokens: { inputTokens: 13 } },
    ] })
  } finally {
    await fixture.close()
  }
})

it.each(['archived', 'retained'] as const)('cold-restores %s legacy usage once without replaying the original conversation', async (state) => {
  const now = Date.now()
  const conversation = legacyConversation(`${sharedPrefix}b`, state === 'archived' ? 100 : now - 1, 19)
  let snapshot: UsagePortableSnapshot
  const source = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    // The old importer stored the truncated conversation ID in the row and its primary key.
    await conversationPersistence.save({ ...conversation, id: sharedPrefix })
    const usage = await runtime.loadUsageStatistics({ filter: { endAt: now } })
    expect(usage.summary).toMatchObject({ inputTokens: 19, requestCount: 1 })
    snapshot = JSON.parse(JSON.stringify(await runtime.usagePortableSnapshotRepository.load())) as UsagePortableSnapshot
    expect(snapshot.records).toHaveLength(state === 'archived' ? 0 : 1)
    expect(snapshot.dailyRollups).toHaveLength(state === 'archived' ? 1 : 0)
    if (state === 'retained') expect(snapshot.records[0]).toMatchObject({ id: `legacy-message:${sharedPrefix}:answer`, conversationId: sharedPrefix })
  } finally {
    await source.close()
  }
  const destination = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    await conversationPersistence.save(conversation)
    const { records, dailyRollups, pricingEntries } = snapshot
    await runtime.usagePortableSnapshotRepository.replace({ schema: LEGACY_USAGE_PORTABLE_SNAPSHOT_SCHEMA, records, dailyRollups, pricingEntries })
    expect(await runtime.usagePortableSnapshotRepository.load()).toEqual({ ...snapshot, legacyConversationUsageImported: false })

    const scan = jest.spyOn(conversationPersistence, 'loadReplacementSnapshot')
    const restored = await runtime.loadUsageStatistics({ filter: { endAt: now } })
    expect(restored.summary).toMatchObject({ inputTokens: 19, requestCount: 1 })
    expect(await runtime.usagePortableSnapshotRepository.load()).toEqual(snapshot)
    expect(scan).not.toHaveBeenCalled()
  } finally {
    await destination.close()
  }
})

it('invalidates readers once after a committed clear, never after a SQLite rollback', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    const history = require('./usageStatisticsInvalidation') as typeof import('./usageStatisticsInvalidation')
    const now = Date.now()
    expect(await recordUsage(runtime, 'chat', 'request', 7, now)).toBe(true)
    const revision = history.getUsageStatisticsInvalidationRevision()
    const changed = jest.fn(() => history.getUsageStatisticsInvalidationRevision())
    const unsubscribeBroken = history.subscribeUsageStatisticsInvalidation(() => { throw new Error('Disposed view') })
    const unsubscribe = history.subscribeUsageStatisticsInvalidation(changed)
    fixture.hooks.beforeSql = async sql => {
      if (sql === 'DELETE FROM usage_daily_rollups') throw new Error('Storage unavailable')
    }
    await expect(runtime.clearUsageStatistics()).rejects.toThrow('Storage unavailable')
    expect(changed).not.toHaveBeenCalled()
    expect(history.getUsageStatisticsInvalidationRevision()).toBe(revision)
    expect((await runtime.usagePortableSnapshotRepository.load()).records).toHaveLength(1)
    fixture.hooks.beforeSql = undefined
    await Promise.all([runtime.clearUsageStatistics(), runtime.clearUsageStatistics()])
    expect(changed).toHaveBeenCalledTimes(1)
    expect(changed).toHaveReturnedWith(revision + 1)
    expect((await runtime.usagePortableSnapshotRepository.load()).records).toEqual([])
    unsubscribeBroken()
    unsubscribe()
    expect(await recordUsage(runtime, 'chat', 'another-request', 8, now)).toBe(true)
    await runtime.clearUsageStatistics()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(history.getUsageStatisticsInvalidationRevision()).toBe(revision + 2)
    expect((await runtime.usagePortableSnapshotRepository.load()).records).toEqual([])
  } finally {
    await fixture.close()
  }
})

it('does not resurrect cleared legacy usage after restoring a portable snapshot to a cold database', async () => {
  const now = Date.now()
  const scope = { filter: { endAt: now } }
  const conversation = legacyConversation('cleared-before-export', now - 1, 19)
  let snapshot: UsagePortableSnapshot
  const source = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    await conversationPersistence.save(conversation)
    expect((await runtime.loadUsageStatistics(scope)).summary).toMatchObject({ inputTokens: 19, requestCount: 1 })
    await runtime.clearUsageStatistics()
    expect((await runtime.loadUsageStatistics(scope)).summary.requestCount).toBe(0)
    snapshot = JSON.parse(JSON.stringify(await runtime.usagePortableSnapshotRepository.load())) as UsagePortableSnapshot
    expect(snapshot).toMatchObject({ schema: USAGE_PORTABLE_SNAPSHOT_SCHEMA, legacyConversationUsageImported: true,
      records: [], dailyRollups: [] })
  } finally {
    await source.close()
  }
  const destination = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    await conversationPersistence.save(conversation)
    await runtime.usagePortableSnapshotRepository.replace(snapshot)
    const scan = jest.spyOn(conversationPersistence, 'loadReplacementSnapshot')
    expect(await runtime.loadUsagePortableSnapshotForExport()).toEqual(snapshot)
    expect((await runtime.loadUsageStatistics(scope)).summary.requestCount).toBe(0)
    expect(scan).not.toHaveBeenCalled()
    expect(await runtime.usagePortableSnapshotRepository.load()).toEqual(snapshot)
    expect(await conversationPersistence.loadAll()).toEqual([conversation])
  } finally {
    await destination.close()
  }
})

it('reads a restored unprocessed usage snapshot in a runtime that already imported legacy usage', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    const now = Date.now()
    const scope = { filter: { endAt: now } }
    const unprocessed = await runtime.usagePortableSnapshotRepository.load()
    expect(unprocessed).toMatchObject({ schema: USAGE_PORTABLE_SNAPSHOT_SCHEMA, legacyConversationUsageImported: false })
    await conversationPersistence.save(legacyConversation('pre-restore-conversation', now - 1, 19))
    expect((await runtime.loadUsageStatistics(scope)).summary).toMatchObject({ inputTokens: 19, requestCount: 1 })
    await conversationPersistence.remove('pre-restore-conversation')
    await conversationPersistence.save(legacyConversation('restored-conversation', now - 1, 23))
    await runtime.usagePortableSnapshotRepository.replace(unprocessed)
    expect((await runtime.loadUsageStatistics(scope)).summary).toMatchObject({ inputTokens: 23, requestCount: 1 })
    expect((await runtime.usagePortableSnapshotRepository.load()).records.map(record => record.conversationId))
      .toEqual(['restored-conversation'])
  } finally {
    await fixture.close()
  }
})

it('does not import a stale conversation scan across a clear and portable usage replacement', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const proceed = deferred<void>()
  let pendingRead: ReturnType<typeof UsageRuntime.loadUsageStatistics> | undefined
  let restoring: Promise<void> | undefined
  try {
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    const now = Date.now()
    const scope = { filter: { endAt: now } }
    const unprocessed = await runtime.usagePortableSnapshotRepository.load()
    await conversationPersistence.save(legacyConversation('stale-scan', now - 1, 19))
    const scanning = deferred<void>()
    const loadSnapshot = conversationPersistence.loadReplacementSnapshot.bind(conversationPersistence)
    jest.spyOn(conversationPersistence, 'loadReplacementSnapshot').mockImplementationOnce(async () => {
      const snapshot = await loadSnapshot()
      scanning.resolve()
      await proceed.promise
      return snapshot
    })
    pendingRead = runtime.loadUsageStatistics(scope)
    await scanning.promise
    await runtime.clearUsageStatistics()
    await conversationPersistence.remove('stale-scan')
    await conversationPersistence.save(legacyConversation('current-scan', now - 1, 23))
    restoring = runtime.usagePortableSnapshotRepository.replace(unprocessed)
    // The replacement can commit while the pre-clear scan is still parked.
    await restoring
    expect(await runtime.usagePortableSnapshotRepository.load()).toMatchObject({ legacyConversationUsageImported: false, records: [] })
    expect((await runtime.loadUsageStatistics(scope)).summary).toMatchObject({ inputTokens: 23, requestCount: 1 })
    proceed.resolve()
    await pendingRead
    expect((await runtime.loadUsageStatistics(scope)).summary).toMatchObject({ inputTokens: 23, requestCount: 1 })
    expect((await runtime.usagePortableSnapshotRepository.load()).records.map(record => record.conversationId)).toEqual(['current-scan'])
  } finally {
    proceed.resolve()
    await Promise.allSettled([pendingRead, restoring])
    await fixture.close()
  }
})

it('settles a cancelled usage replacement without waiting for a legacy scan to finish', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const proceed = deferred<void>()
  let pendingRead: ReturnType<typeof UsageRuntime.loadUsageStatistics> | undefined
  let restoring: Promise<unknown> | undefined
  try {
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    const now = Date.now()
    const scope = { filter: { endAt: now } }
    const incoming = await runtime.usagePortableSnapshotRepository.load()
    await conversationPersistence.save(legacyConversation('scan-until-cancel', now - 1, 19))
    expect(await recordUsage(runtime, 'recent-chat', 'recent-request', 7, now)).toBe(true)
    const scanning = deferred<void>()
    const loadSnapshot = conversationPersistence.loadReplacementSnapshot.bind(conversationPersistence)
    jest.spyOn(conversationPersistence, 'loadReplacementSnapshot').mockImplementationOnce(async () => {
      const snapshot = await loadSnapshot()
      scanning.resolve()
      await proceed.promise
      return snapshot
    })
    pendingRead = runtime.loadUsageStatistics(scope)
    await scanning.promise
    const controller = new AbortController()
    const reason = new Error('user cancelled the restore')
    restoring = runtime.usagePortableSnapshotRepository.replace(incoming, { signal: controller.signal })
      .then(() => 'replaced', error => error)
    controller.abort(reason)
    // A separate SQLite read must finish while the legacy scan is parked.
    const result = await Promise.race([restoring, runtime.usagePortableSnapshotRepository.load().then(() => 'still waiting')])
    expect(result).toBe(reason)
    expect((await runtime.usagePortableSnapshotRepository.load()).records.map(record => record.tokens.inputTokens)).toEqual([7])
    proceed.resolve()
    expect((await pendingRead).summary).toMatchObject({ inputTokens: 26, requestCount: 2 })
  } finally {
    proceed.resolve()
    await Promise.allSettled([pendingRead, restoring])
    await fixture.close()
  }
})

it('keeps legacy usage committed by an admitted write when it changes a restore baseline', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const commit = deferred<void>()
  let pendingRead: ReturnType<typeof UsageRuntime.loadUsageStatistics> | undefined
  let restoring: Promise<unknown> | undefined
  try {
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    const now = Date.now()
    const before = await runtime.usagePortableSnapshotRepository.load()
    await conversationPersistence.save(legacyConversation('write-in-progress', now - 1, 19))
    const writing = deferred<void>()
    fixture.hooks.beforeSql = async sql => {
      if (!sql.startsWith('INSERT INTO usage_import_markers')) return
      writing.resolve()
      await commit.promise
    }
    pendingRead = runtime.loadUsageStatistics({ filter: { endAt: now } })
    await writing.promise
    restoring = runtime.usagePortableSnapshotRepository.replace(before, { expectedSnapshots: [before] })
      .then(() => 'replaced', error => error)
    commit.resolve()
    expect(await restoring).toMatchObject({ name: UsageSnapshotConflictError.name })
    expect((await pendingRead).summary).toMatchObject({ inputTokens: 19, requestCount: 1 })
    expect(await runtime.usagePortableSnapshotRepository.load()).toMatchObject({
      legacyConversationUsageImported: true, records: [{ conversationId: 'write-in-progress', tokens: { inputTokens: 19 } }],
    })
  } finally {
    commit.resolve()
    await Promise.allSettled([pendingRead, restoring])
    await fixture.close()
  }
})

it('retries a rolled-back SQLite legacy import once when multiple readers return', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    const now = Date.now()
    await conversationPersistence.save(legacyConversation('retry-import', now - 1, 13))
    expect(await recordUsage(runtime, 'recent-chat', 'recent-request', 7, now)).toBe(true)
    const loadConversations = jest.spyOn(conversationPersistence, 'loadReplacementSnapshot')
    let markerWrites = 0
    fixture.hooks.beforeSql = async sql => {
      if (sql.includes('INSERT INTO usage_import_markers') && ++markerWrites === 1) {
        throw new Error('transient SQLite marker write failure')
      }
    }

    const first = await runtime.loadUsageStatistics({ filter: { endAt: now } })
    expect(first.summary).toMatchObject({ inputTokens: 7, requestCount: 1 })
    expect(loadConversations).toHaveBeenCalledTimes(1)
    expect(markerWrites).toBe(1)

    const reference = { kind: 'attempt', id: 'legacy-message:retry-import:answer' } as const
    const [recovered, detail] = await Promise.all([
      runtime.loadUsageStatistics({ filter: { endAt: now } }), runtime.loadUsageExecutionDetail(reference),
    ])
    expect(recovered.summary).toMatchObject({ inputTokens: 20, requestCount: 2 })
    expect(detail?.attempts).toMatchObject([{ conversationId: 'retry-import', dataSource: 'legacy-message', tokens: { inputTokens: 13 } }])
    expect(loadConversations).toHaveBeenCalledTimes(2)
    expect(markerWrites).toBe(2)

    expect(await runtime.loadUsageExecutionDetail(reference)).toEqual(detail)
    expect(loadConversations).toHaveBeenCalledTimes(2)
    expect(markerWrites).toBe(2)
  } finally {
    await fixture.close()
  }
})

it('does not retry a late legacy import failure after clearing and keeps the SQLite clear marker after reload', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  const releaseFailedRead = deferred<void>()
  let pendingRead: ReturnType<typeof UsageRuntime.loadUsageStatistics> | undefined
  try {
    const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
    const runtime = require('./usageStatisticsRuntime') as typeof UsageRuntime
    const now = Date.now()
    await conversationPersistence.save(legacyConversation('clear-import', now - 1, 11))
    expect(await recordUsage(runtime, 'recent-chat', 'recent-request', 7, now)).toBe(true)
    const readStarted = deferred<void>()
    const loadSnapshot = conversationPersistence.loadReplacementSnapshot.bind(conversationPersistence)
    const loadConversations = jest.spyOn(conversationPersistence, 'loadReplacementSnapshot').mockImplementationOnce(async () => {
      await loadSnapshot()
      readStarted.resolve()
      await releaseFailedRead.promise
      throw new Error('late legacy conversation read failure')
    })
    const scope = { filter: { endAt: now } }
    pendingRead = runtime.loadUsageStatistics(scope)
    await readStarted.promise
    await runtime.clearUsageStatistics()
    releaseFailedRead.resolve()
    expect((await pendingRead).summary.requestCount).toBe(0)
    expect((await runtime.loadUsageStatistics(scope)).summary.requestCount).toBe(0)
    expect(loadConversations).toHaveBeenCalledTimes(1)

    let freshRuntime!: typeof UsageRuntime
    jest.isolateModules(() => { freshRuntime = require('./usageStatisticsRuntime') as typeof UsageRuntime })
    expect((await freshRuntime.loadUsageStatistics(scope)).summary.requestCount).toBe(0)
    const database = await fixture.provider.get()
    expect(await database.getFirst(
      'SELECT id FROM usage_import_markers WHERE id = ?', ['legacy-conversation-messages:v1'],
    )).toEqual({ id: 'legacy-conversation-messages:v1' })
  } finally {
    releaseFailedRead.resolve()
    await pendingRead?.catch(() => undefined)
    await fixture.close()
  }
})
