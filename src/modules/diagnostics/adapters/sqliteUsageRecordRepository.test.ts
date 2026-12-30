import { describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { changeUsageFixture, inspectUsageFixture } from '../../../../scripts/native-usage-fixture'
import type {
  SqliteDatabase,
  SqliteDatabaseProvider,
  SqliteExecutor,
  SqliteValue,
} from '@/platform/storage'
import { LEGACY_CONVERSATION_USAGE_IMPORT, USAGE_PORTABLE_SNAPSHOT_SCHEMA, type UsagePortableSnapshot, type UsageRecord } from '../contracts'
import { createUsageStatisticsService, DEFAULT_USAGE_RETENTION_MS } from '../application/usageStatistics'
import { createSqliteUsagePortableSnapshotRepository, createSqliteUsageRecordRepository, UsageRecordRepositoryDataError } from './sqliteUsageRecordRepository'

interface BunQuery {
  run(...parameters: unknown[]): { changes: number; lastInsertRowid: number | bigint }
  get(...parameters: unknown[]): Record<string, unknown> | null
  all(...parameters: unknown[]): Record<string, unknown>[]
}

interface BunDatabase {
  exec(source: string): void
  query(source: string): BunQuery
  close(): void
}

function createBunSqliteFixture(filename = ':memory:'): {
  provider: SqliteDatabaseProvider
  database: SqliteDatabase
  close(): void
} {
  const { Database } = require('bun:sqlite') as {
    Database: new (filename: string) => BunDatabase
  }
  const native = new Database(filename)
  const executor: SqliteExecutor = {
    async exec(source) {
      native.exec(source)
    },
    async run(source, parameters = []) {
      const result = native.query(source).run(...parameters as readonly SqliteValue[])
      return {
        changes: result.changes,
        lastInsertRowId: Number(result.lastInsertRowid),
      }
    },
    async getFirst<Row extends object>(source: string, parameters = []) {
      return native.query(source).get(...parameters as readonly SqliteValue[]) as Row | null
    },
    async getAll<Row extends object>(source: string, parameters = []) {
      return native.query(source).all(...parameters as readonly SqliteValue[]) as Row[]
    },
  }
  const database: SqliteDatabase = {
    ...executor,
    async transaction<Value>(work: (transaction: SqliteExecutor) => Promise<Value>) {
      native.exec('BEGIN IMMEDIATE')
      try {
        const value = await work(executor)
        native.exec('COMMIT')
        return value
      } catch (error) {
        native.exec('ROLLBACK')
        throw error
      }
    },
  }
  return {
    provider: { get: async () => database },
    database,
    close: () => native.close(),
  }
}

const snapshot: UsagePortableSnapshot = {
  schema: 'islemind.usage-portable-snapshot.v1',
  records: [{
    schema: 'islemind.usage-record.v1',
    id: 'estimated-record',
    occurredAt: 100,
    completedAt: 110,
    providerId: 'provider-1',
    providerName: 'Provider 1',
    requestedModel: 'model-1',
    upstreamModel: 'model-1',
    operationSource: 'chat',
    dataSource: 'estimated',
    measurementSource: 'estimated',
    status: 'success',
    durationMs: 10,
    attempt: 0,
    attemptReason: 'initial',
    tokens: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
    costProvenance: 'unavailable',
  }],
  dailyRollups: [{
    dayStart: 0,
    providerId: 'provider-1',
    providerName: 'Provider 1',
    upstreamModel: 'model-1',
    operationSource: 'chat',
    dataSource: 'live-provider',
    measurementSource: 'provider',
    status: 'success',
    requestCount: 2,
    retryCount: 1,
    failoverCount: 1,
    successCount: 2,
    failedCount: 0,
    cancelledCount: 0,
    limitedCount: 0,
    partialCount: 0,
    inputTokens: 10,
    outputTokens: 4,
    totalTokens: 14,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 3,
    cachedInputTokens: 3,
    reasoningTokens: 1,
    totalCostNanodollars: 20,
    costSampleCount: 2,
    durationMsTotal: 30,
    durationSampleCount: 2,
    firstTokenMsTotal: 8,
    firstTokenSampleCount: 2,
  }],
  pricingEntries: [{
    id: 'manual-price-1',
    providerId: 'provider-1',
    modelPattern: 'model-1',
    displayName: 'Manual price',
    version: '2026-08-30',
    effectiveFrom: 1,
    source: 'manual',
    sourceUrl: 'https://example.invalid/pricing',
    verifiedAt: '2026-10-31',
    billingConditions: 'Synthetic provider-specific test price.',
    rates: {
      inputNanodollarsPerMillionTokens: 1,
      outputNanodollarsPerMillionTokens: 2,
      reasoningBilling: 'included-in-output',
    },
  }],
}

const describeWithBunSqlite = process.versions.bun ? describe : describe.skip

function callAttempt(id: string, overrides: Partial<UsageRecord> = {}): UsageRecord {
  return { ...snapshot.records[0], id, dataSource: 'live-provider', measurementSource: 'unavailable',
    tokens: {}, status: 'failed', conversationId: 'conversation',
    attemptIdentity: `wire-${id}`,
    execution: { schema: 'islemind.request-execution.v1', logicalRequestId: 'call-a', responseExecutionId: 'reply-a', requestStartedAt: 50 },
    ...overrides,
  }
}

describeWithBunSqlite('SQLite execution identities and filtering', () => {
  it.each([false, true])('retains the selected routing plan and group allocation (%s) after repository restart', async (group) => {
    const fixture = createBunSqliteFixture()
    try {
      const routingPlan = { id: 'stable', name: 'Stable research', primaryProviderId: 'provider-1', primaryModel: 'model-1',
        ...(group ? { mode: 'group' as const, selectedProviderId: 'provider-2', selectedModel: 'model-1' } : {}) }
      const record = callAttempt('planned', { execution: { schema: 'islemind.request-execution.v1', logicalRequestId: 'planned-request',
        responseExecutionId: 'planned-answer', requestStartedAt: 50, routingPlan } })
      await createSqliteUsageRecordRepository(fixture.provider).append(record)
      const restored = createSqliteUsageRecordRepository(fixture.provider)
      expect((await restored.findExecution({ kind: 'response', id: 'planned-answer' })).records[0].execution?.routingPlan).toEqual(routingPlan)
      const portable = createSqliteUsagePortableSnapshotRepository(fixture.provider)
      expect((await portable.load()).records[0].execution?.routingPlan).toEqual(routingPlan)
    } finally { fixture.close() }
  })
  it('counts a same-connection credential switch after reopening and after retention', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const writer = createSqliteUsageRecordRepository(fixture.provider)
      await writer.append(callAttempt('preferred', { credentialGroupId: 'group-a', status: 'limited', statusCode: 429 }))
      await writer.append(callAttempt('fallback', {
        credentialGroupId: 'group-b', occurredAt: 120, completedAt: 140, attempt: 1, attemptReason: 'fallback',
        status: 'success', reportedExecution: { model: 'actual-b', source: 'response.model' },
        measurementSource: 'provider', tokens: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
      }))
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const reader = createUsageStatisticsService(repository)
      const detail = await reader.detail({ kind: 'request', id: 'call-a' })
      expect(detail?.attempts.map(({ providerId, upstreamModel, credentialGroupId, status }) =>
        [providerId, upstreamModel, credentialGroupId, status])).toEqual([
        ['provider-1', 'model-1', 'group-a', 'limited'], ['provider-1', 'model-1', 'group-b', 'success'],
      ])
      expect(detail?.requests[0]).toMatchObject({ status: 'success', attemptCount: 2, failoverCount: 1,
        reportedExecution: { model: 'actual-b', source: 'response.model' }, summary: { totalTokens: 10 } })
      const expected = { requestCount: 2, successCount: 1, failoverCount: 1, totalTokens: 10 }
      expect(detail?.summary).toMatchObject(expected)
      const filter = { providerIds: ['provider-1'], models: ['model-1'] }
      expect((await reader.snapshot({ filter })).summary).toMatchObject(expected)

      await repository.compactBefore(200)
      await expect(repository.listAll()).resolves.toEqual([])
      expect((await reader.snapshot({ filter })).summary).toMatchObject({ ...expected, archivedAttemptCount: 2 })
    } finally { fixture.close() }
  })
  it('reads filtered attempts once for both the record page and the usage summary', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const statistics = createUsageStatisticsService(repository)
      const execution = { schema: 'islemind.request-execution.v1' as const, logicalRequestId: 'cross-boundary' }
      await repository.append(callAttempt('outside', { occurredAt: 95, completedAt: 105, credentialGroupId: 'key-a',
        execution: { ...execution, requestStartedAt: 95 }, tokens: { totalTokens: 50 } }))
      await repository.append(callAttempt('inside', { occurredAt: 120, completedAt: 130, credentialGroupId: 'key-b',
        execution: { ...execution, requestStartedAt: 120 }, tokens: { totalTokens: 7 } }))
      await repository.append(callAttempt('other', { occurredAt: 140, completedAt: 150, execution: undefined,
        tokens: { totalTokens: 3 } }))
      const request = { filter: { startAt: 100, endAt: 200, includeEstimated: true }, limit: 1.5, offset: 1 }
      const expected = await repository.list(request)
      const getAll = fixture.database.getAll.bind(fixture.database)
      const filteredReads: string[] = []
      fixture.database.getAll = (sql, parameters) => {
        if (/FROM usage_records WHERE .*COALESCE\(requestStartedAt, occurredAt\).*ORDER BY occurredAt DESC/u.test(sql)) {
          filteredReads.push(sql)
        }
        return getAll(sql, parameters)
      }

      const page = await statistics.snapshot(request)
      expect(page.records).toEqual(expected)
      expect(page.records.records.map(record => record.id)).toEqual(['inside'])
      expect(page.summary).toMatchObject({ requestCount: 2, failoverCount: 1, totalTokens: 10 })
      expect(filteredReads).toHaveLength(1)
      await expect(statistics.snapshot({ offset: 0.5 })).rejects.toThrow('Usage page offset is invalid.')
    } finally { fixture.close() }
  })

  it('reads only the visible routes when paging a large unchanged ledger', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const cache = createUsageStatisticsService(repository)
      const control = createUsageStatisticsService({ ...repository, readSnapshotRevision: undefined })
      const records: UsageRecord[] = [callAttempt('archived', { execution: undefined })]
      for (let index = 0; index < 5_000; index += 1) {
        const occurredAt = 172_800_000 + index * 1000
        const execution = { schema: 'islemind.request-execution.v1' as const,
          logicalRequestId: `request-${index}`, requestStartedAt: occurredAt }
        const estimated = index % 7 === 0
        records.push(callAttempt(`start-${index}`, { occurredAt, completedAt: occurredAt + 1, execution,
          credentialGroupId: 'key-a', status: 'limited', tokens: { totalTokens: 13 },
          ...(estimated ? { dataSource: 'estimated', measurementSource: 'estimated' } : {}) }))
        if (index % 5 === 0) records.push(callAttempt(`retry-${index}`, { occurredAt: occurredAt + 10,
          completedAt: occurredAt + 11, execution, credentialGroupId: 'key-a', attempt: 1, attemptReason: 'retry' }))
        records.push(callAttempt(`end-${index}`, { occurredAt: occurredAt + 20, completedAt: occurredAt + 21, execution,
          credentialGroupId: 'key-b', attempt: 2, attemptReason: 'fallback', status: 'success',
          ...(index % 2 ? { providerId: 'provider-2', providerName: 'Provider 2' } : {}),
          tokens: { totalTokens: 17 }, measurementSource: 'provider' }))
      }
      await repository.importOnce('large-test-fixture', records)
      await repository.compactBefore(1_000)
      const request = { filter: { startAt: 0, endAt: 604_800_000 }, limit: 25 }
      const first = await cache.snapshot(request)
      expect(first.summary).toMatchObject({ logicalRequestCount: 5_000, failoverCount: 5_000, archivedAttemptCount: 1 })
      expect(first.requests).toMatchObject({ total: 5_000, hasMore: true })
      const readCounts = { calls: 0, rows: 0 }
      const getAll = fixture.database.getAll.bind(fixture.database)
      fixture.database.getAll = async (sql, parameters) => {
        const rows = await getAll(sql, parameters)
        readCounts.calls += 1
        readCounts.rows += rows.length
        return rows as never
      }

      const nextRequest = { ...request, offset: 25 }
      const next = await cache.snapshot(nextRequest)
      expect(readCounts.calls).toBe(1)
      expect(readCounts.rows).toBeGreaterThanOrEqual(50)
      expect(readCounts.rows).toBeLessThanOrEqual(75)
      readCounts.calls = 0
      readCounts.rows = 0
      expect(await cache.snapshot(request)).toEqual(first)
      expect(readCounts.calls).toBe(1)
      expect(readCounts.rows).toBeLessThanOrEqual(75)
      readCounts.calls = 0
      readCounts.rows = 0
      expect(await control.snapshot(nextRequest)).toEqual(next)
      expect(readCounts.calls).toBe(102)
      expect(readCounts.rows).toBeGreaterThan(25_000)
      expect(await control.snapshot(request)).toEqual(first)
    } finally { fixture.close() }
  }, 20_000)

  it('does not reuse a page after appends, another connection restores, or the ledger is cleared', async () => {
    const filename = join(tmpdir(), `islemind-usage-test-${randomUUID()}.db`)
    const reader = createBunSqliteFixture(filename)
    const writer = createBunSqliteFixture(filename)
    try {
      const repository = createSqliteUsageRecordRepository(reader.provider)
      const portable = createSqliteUsagePortableSnapshotRepository(writer.provider)
      const statistics = createUsageStatisticsService(repository)
      const original = callAttempt('before', { status: 'success', tokens: { totalTokens: 5 } })
      await repository.append(original)
      const request = { filter: { startAt: 0, endAt: 1_000 }, limit: 1 }
      expect((await statistics.snapshot(request)).requestOutcomes?.successCount).toBe(1)
      await repository.append(callAttempt('after', { occurredAt: 200, completedAt: 210,
        dataSource: 'estimated', measurementSource: 'estimated', status: 'limited' }))
      const appended = await statistics.snapshot(request)
      expect(appended.requestOutcomes).toMatchObject({ successCount: 0, limitedCount: 1 })
      expect(appended.requests.requests[0]).toMatchObject({ status: 'limited', attemptCount: 2 })
      expect(appended.summary.totalTokens).toBe(5)

      await portable.replace({ ...snapshot, records: [{ ...original, tokens: { totalTokens: 42 } }], dailyRollups: [] })
      const replaced = await statistics.snapshot(request)
      expect(replaced.summary.totalTokens).toBe(42)
      expect(replaced.requestOutcomes?.successCount).toBe(1)
      await repository.clear()
      expect((await statistics.snapshot(request)).requests.total).toBe(0)
    } finally {
      writer.close()
      reader.close()
      rmSync(filename, { force: true })
    }
  })

  it('uses hidden route predecessors for filtered switch counts without including their usage', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const statistics = createUsageStatisticsService(repository)
      for (const switched of [true, false]) {
        const logicalRequestId = switched ? 'switched' : 'same-key'
        const execution = { schema: 'islemind.request-execution.v1' as const, logicalRequestId, requestStartedAt: 50 }
        await repository.append(callAttempt(`${logicalRequestId}-start`, { execution, credentialGroupId: 'key-a',
          measurementSource: 'provider', tokens: { totalTokens: 100 }, costProvenance: 'supplier-known', totalCostNanodollars: 1000 }))
        await repository.append(callAttempt(`${logicalRequestId}-fallback`, { execution,
          credentialGroupId: switched ? 'key-b' : 'key-a', occurredAt: 120, completedAt: 140,
          status: 'success', attemptReason: 'fallback', failoverCount: 1, measurementSource: 'provider', tokens: { totalTokens: 9 },
          costProvenance: 'supplier-known', totalCostNanodollars: 90 }))
      }
      const filter = { search: 'success', providerIds: ['provider-1'] }
      const filtered = await statistics.snapshot({ filter, limit: 1 })
      expect(filtered.records).toMatchObject({ total: 2, hasMore: true })
      const expected = { requestCount: 2, failoverCount: 1, totalTokens: 18, totalCostNanodollars: 180 }
      expect(filtered.summary).toMatchObject(expected)
      expect(filtered.providers).toMatchObject([expected])
      expect(filtered.models).toMatchObject([expected])
      expect(filtered.trends).toMatchObject([expected])
      expect(filtered.conversations).toMatchObject([expected])
      expect(filtered.requests.requests).toMatchObject([{ reference: { id: 'same-key' }, attemptCount: 2, failoverCount: 0,
        summary: { requestCount: 1, failoverCount: 0, totalTokens: 9, totalCostNanodollars: 90 } }])
      const next = await statistics.snapshot({ filter, limit: 1, offset: 1 })
      expect(next.requests.requests).toMatchObject([{ reference: { id: 'switched' }, attemptCount: 2, failoverCount: 1,
        summary: { requestCount: 1, failoverCount: 1, totalTokens: 9, totalCostNanodollars: 90 } }])
    } finally { fixture.close() }
  })

  it('keeps complete-route deduplication scoped to visible requests in each original batch', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const portable = createSqliteUsagePortableSnapshotRepository(fixture.provider)
      const records: UsageRecord[] = []
      for (let index = 0; index < 102; index += 1) {
        const occurredAt = 2_000 + (102 - index) * 10
        const execution = { schema: 'islemind.request-execution.v1' as const,
          logicalRequestId: `request-${index}`, requestStartedAt: occurredAt }
        records.push(callAttempt(`matching-${index}`, { occurredAt, completedAt: occurredAt + 1, execution, status: 'success' }))
        if (index >= 98) records.push(callAttempt(`hidden-${index}`, { execution, occurredAt: occurredAt + 2,
          completedAt: occurredAt + 3, attempt: 1, attemptReason: 'retry', attemptIdentity: 'reused-identity',
          dataSource: 'estimated', measurementSource: 'estimated' }))
      }
      await portable.replace({ ...snapshot, records, dailyRollups: [] })
      const completeReads: number[] = []
      const statistics = createUsageStatisticsService({ ...repository, listAll(filter) {
        if (filter?.logicalRequestIds) completeReads.push(filter.logicalRequestIds.length)
        return repository.listAll(filter)
      } })
      const request = { filter: { startAt: 2_000, endAt: 4_000 }, offset: 98, limit: 4 }
      const cold = await statistics.snapshot(request)
      expect(cold.requestOutcomes).toMatchObject({ requestCount: 102, failedCount: 4 })
      expect(cold.requests.requests).toMatchObject([
        { reference: { id: 'request-98' }, status: 'failed', attemptCount: 2 },
        { reference: { id: 'request-99' }, status: 'success', attemptCount: 1 },
        { reference: { id: 'request-100' }, status: 'failed', attemptCount: 2 },
        { reference: { id: 'request-101' }, status: 'success', attemptCount: 1 },
      ])
      expect(await statistics.snapshot(request)).toEqual(cold)
      const subset = await statistics.snapshot({ ...request, offset: 99, limit: 3 })
      expect(subset.requests.requests).toMatchObject([
        { reference: { id: 'request-99' }, status: 'failed', attemptCount: 2 },
        { reference: { id: 'request-100' }, status: 'failed', attemptCount: 2 },
        { reference: { id: 'request-101' }, status: 'success', attemptCount: 1 },
      ])
      expect(completeReads).toEqual([100, 2, 4, 3])
    } finally { fixture.close() }
  })

  it('reuses complete route rows but rereads hidden attempts when estimates are excluded', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const routeReads: (readonly string[])[] = []
      const statistics = createUsageStatisticsService({ ...repository, listAll(filter) {
        if (filter?.logicalRequestIds) routeReads.push(filter.logicalRequestIds)
        return repository.listAll(filter)
      } })
      for (let index = 0; index < 101; index += 1) {
        const execution = { schema: 'islemind.request-execution.v1' as const,
          logicalRequestId: `request-${index}`, requestStartedAt: index + 50 }
        await repository.append(callAttempt(`start-${index}`, { execution, credentialGroupId: 'key-a',
          occurredAt: 200, completedAt: 210,
          dataSource: 'estimated', measurementSource: 'estimated', tokens: { totalTokens: 100 } }))
        await repository.append(callAttempt(`end-${index}`, { execution, credentialGroupId: 'key-b',
          occurredAt: 220, completedAt: 240, status: 'success', attemptReason: 'fallback', tokens: { totalTokens: 9 } }))
      }
      const fullFilter = { includeEstimated: true }
      const all = await statistics.snapshot({ filter: fullFilter, limit: 1 })
      expect(all.summary).toMatchObject({ requestCount: 202, failoverCount: 101, totalTokens: 11009 })
      expect(all.requestOutcomes).toMatchObject({ requestCount: 101, successCount: 101, failedCount: 0 })
      expect(all.requests.requests[0]).toMatchObject({ attemptCount: 2, failoverCount: 1, status: 'success' })
      expect(JSON.parse(await statistics.export(fullFilter, 'json')).confirmedRouteSwitchRecordIds).toHaveLength(101)
      expect(routeReads).toHaveLength(0)

      const scoped = await statistics.snapshot({ limit: 1 })
      expect(routeReads.map(ids => ids.length)).toEqual([100, 1])
      expect(scoped.summary).toMatchObject({ requestCount: 101, failoverCount: 101, totalTokens: 909 })
      expect(scoped.requestOutcomes).toEqual(all.requestOutcomes)
      expect(scoped.requests.requests[0]).toMatchObject({ attemptCount: 2, failoverCount: 1,
        summary: { requestCount: 1, failoverCount: 1, totalTokens: 9 } })

      routeReads.length = 0
      const filtered = await statistics.snapshot({ filter: { includeEstimated: true, search: 'success', startAt: 149 } })
      expect(routeReads.map(ids => ids.length)).toEqual([2])
      expect(filtered.summary).toMatchObject({ requestCount: 2, failoverCount: 2, totalTokens: 18 })
    } finally { fixture.close() }
  })

  it('exports confirmed route switches without exporting hidden attempts or rewriting historical counters', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const statistics = createUsageStatisticsService(repository)
      for (const switched of [true, false]) {
        const logicalRequestId = switched ? 'switched' : 'same-key'
        const execution = { schema: 'islemind.request-execution.v1' as const, logicalRequestId, requestStartedAt: 50 }
        await repository.append(callAttempt(`${logicalRequestId}-start`, { execution, credentialGroupId: 'key-a' }))
        await repository.append(callAttempt(`${logicalRequestId}-end`, {
          execution, credentialGroupId: switched ? 'key-b' : 'key-a', occurredAt: 120, completedAt: 140,
          status: 'success', attemptReason: switched ? 'retry' : 'fallback', ...(switched ? {} : { failoverCount: 1 }),
        }))
      }
      const filter = { search: 'success' }
      const [header, ...rows] = (await statistics.export(filter, 'csv')).split('\n')
      const columns = header!.split(',')
      expect(rows.map(row => row.split(',')).map(cells => [
        cells[columns.indexOf('attempt_identity')], cells[columns.indexOf('attempt_reason')], cells[columns.indexOf('failover_count')],
      ])).toEqual([['wire-switched-end', 'retry', '1'], ['wire-same-key-end', 'fallback', '0']])

      const json = JSON.parse(await statistics.export(filter, 'json'))
      expect(json.records).toHaveLength(2)
      expect(json.records.map((record: UsageRecord) => [record.id, record.failoverCount]))
        .toEqual([['switched-end', undefined], ['same-key-end', 1]])
      expect(json.confirmedRouteSwitchRecordIds).toEqual(['switched-end'])
    } finally { fixture.close() }
  })

  it('keeps a historical attempt independent of an imported request with a colliding name', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const legacy = callAttempt('legacy', { execution: undefined, credentialGroupId: 'group-a' })
      const request = callAttempt('current', {
        occurredAt: 120, completedAt: 140, credentialGroupId: 'group-b', status: 'success',
        execution: { schema: 'islemind.request-execution.v1', logicalRequestId: 'historical:legacy', requestStartedAt: 120 },
      })
      await createSqliteUsagePortableSnapshotRepository(fixture.provider).replace({
        ...snapshot, records: [legacy, request], dailyRollups: [],
      })
      const statistics = await createUsageStatisticsService(createSqliteUsageRecordRepository(fixture.provider)).snapshot()
      expect(statistics.requests.total).toBe(2)
      expect(statistics.summary).toMatchObject({ requestCount: 2, legacyAttemptCount: 1, logicalRequestCount: 1, failoverCount: 0 })
    } finally { fixture.close() }
  })
  it('upgrades old columns, backfills valid identities and keeps unlinked history unlinked', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const old = createSqliteUsageRecordRepository(fixture.provider)
      const linked = callAttempt('linked', { reportedExecution: { model: 'reported', source: 'response.model' } })
      await old.append(linked)
      await old.append(callAttempt('legacy', { execution: undefined }))
      await fixture.database.exec(`
        DROP INDEX usage_records_request_idx; DROP INDEX usage_records_response_idx; DROP INDEX usage_records_conversation_idx;
        DROP INDEX usage_records_request_time_idx; DROP INDEX usage_records_request_result_idx;
        ALTER TABLE usage_records DROP COLUMN logicalRequestId; ALTER TABLE usage_records DROP COLUMN responseExecutionId;
        ALTER TABLE usage_records DROP COLUMN conversationId; ALTER TABLE usage_records DROP COLUMN requestStartedAt;
        DELETE FROM platform_schema_migrations WHERE scope = 'diagnostics' AND version >= 4;
      `)
      const upgraded = createSqliteUsageRecordRepository(fixture.provider)
      await expect(upgraded.findExecution({ kind: 'request', id: 'call-a' })).resolves.toMatchObject({ records: [linked], truncated: false })
      const columns = await fixture.database.getAll<{ id: string; logicalRequestId: string | null; requestStartedAt: number | null }>(
        'SELECT id, logicalRequestId, requestStartedAt FROM usage_records ORDER BY id',
      )
      expect(columns).toEqual([
        { id: 'legacy', logicalRequestId: null, requestStartedAt: null },
        { id: 'linked', logicalRequestId: 'call-a', requestStartedAt: 50 },
      ])
      const plan = await fixture.database.getAll<{ detail: string }>(
        'EXPLAIN QUERY PLAN SELECT id FROM usage_records WHERE COALESCE(requestStartedAt, occurredAt) >= ? AND COALESCE(requestStartedAt, occurredAt) < ?', [0, 100],
      )
      expect(plan.some(value => value.detail.includes('usage_records_request_time_idx'))).toBe(true)
    } finally { fixture.close() }
  })

  it('filters by the complete call outcome and initiation time while connection totals include only matching attempts', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const first = callAttempt('first', { status: 'limited' })
      const last = callAttempt('last', { providerId: 'provider-2', providerName: 'Provider 2', occurredAt: 150, completedAt: 160,
        status: 'success', attemptReason: 'fallback', originalProviderId: first.providerId, originalModel: first.requestedModel,
        totalCostNanodollars: 25, costProvenance: 'supplier-known' })
      await repository.append(first)
      await repository.append(last)
      await repository.append(callAttempt('legacy', { execution: undefined, occurredAt: 100, completedAt: 110 }))
      await expect(repository.listAll({ startAt: 0, endAt: 100, statuses: ['success'] })).resolves.toEqual([last, first])
      await expect(repository.listAll({ startAt: 100, endAt: 200, statuses: ['success'] })).resolves.toEqual([])
      await expect(repository.listAll({ providerIds: [first.providerId], statuses: ['limited'] })).resolves.toEqual([])
      const service = createUsageStatisticsService(repository)
      const filtered = await service.snapshot({ filter: { providerIds: [first.providerId], statuses: ['success'] }, limit: 1 })
      expect(filtered.summary).toMatchObject({ logicalRequestCount: 1, requestCount: 1, unknownCostCount: 1, failoverCount: 0 })
      expect(filtered.summary.totalCostNanodollars).toBeUndefined()
      expect(filtered.requests.requests[0]).toMatchObject({ status: 'success', providerId: 'provider-2', attemptCount: 2,
        failoverCount: 1, summary: { failoverCount: 0 } })
      expect(filtered.requestOutcomes).toMatchObject({ requestCount: 1, successCount: 1, failedCount: 0 })
      expect((await service.detail({ kind: 'response', id: 'reply-a' }))?.summary).toMatchObject({ requestCount: 2, totalCostNanodollars: 25, unknownCostCount: 1 })
      await expect(repository.latestByProvider(['provider-1', 'provider-2'])).resolves.toEqual(expect.arrayContaining([last]))
    } finally { fixture.close() }
  })

  it.each([false, true])('uses the final same-millisecond fallback (v2 record IDs: %s) across detail, summaries and filters', async (current) => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const occurredAt = 1_800_000_000_000
      const recordId = (providerId: string, sequence: number) => current
        ? `provider-call-v2:${occurredAt}:${String(sequence).padStart(16, '0')}:one-process:${providerId}`
        : `provider-call:${providerId}:${occurredAt}:${sequence}`
      const firstProvider = `provider:z:${occurredAt}`
      const lastProvider = 'provider:a:10'
      const first = callAttempt(recordId(firstProvider, 9), { providerId: firstProvider, occurredAt, completedAt: occurredAt,
        status: 'limited', statusCode: 429, durationMs: 0 })
      const last = callAttempt(recordId(lastProvider, 10), { providerId: lastProvider, occurredAt, completedAt: occurredAt,
        status: 'failed', statusCode: 503, durationMs: 0, attemptReason: 'fallback',
        originalProviderId: first.providerId, originalModel: first.requestedModel })
      // Insert out of order so the result must come from the persisted IDs.
      await repository.append(last)
      await repository.append(first)
      const service = createUsageStatisticsService(repository)
      const detail = await service.detail({ kind: 'request', id: 'call-a' })
      expect(detail?.attempts.map(record => record.id)).toEqual([first.id, last.id])
      expect(detail?.requests[0]).toMatchObject({ status: 'failed', originalProviderId: firstProvider, providerId: lastProvider, failoverCount: 1 })
      const usage = await service.snapshot()
      expect(usage.requests.requests[0]).toMatchObject({ status: 'failed', originalProviderId: firstProvider, providerId: lastProvider })
      expect(usage.requestOutcomes).toMatchObject({ requestCount: 1, failedCount: 1, limitedCount: 0 })
      await expect(repository.latestByRequest(['call-a'])).resolves.toEqual([last])
      expect((await repository.listAll({ statuses: ['failed'] })).map(record => record.id).sort()).toEqual([first.id, last.id].sort())
      await expect(repository.listAll({ statuses: ['limited'] })).resolves.toEqual([])
    } finally { fixture.close() }
  })

  it('keeps stable run ordering across legacy, current and unrecognized IDs', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const run = { runId: 'shared-run' }
      const legacyFirst = callAttempt('provider-call:provider-1:100:9', run)
      const legacyLast = callAttempt('provider-call:provider-1:100:10', run)
      await repository.append(legacyLast)
      await repository.append(legacyFirst)
      await expect(repository.findRunAttempts('shared-run', 'provider-1')).resolves.toMatchObject({ records: [legacyFirst, legacyLast] })

      const current = callAttempt('provider-call-v2:100:0000000000000001:restored:provider-1', run)
      // A timestamp mismatch leaves this ID opaque; the numeric suffix is not evidence.
      const opaque = callAttempt('provider-call:provider-1:999:2', { ...run, status: 'success' })
      await repository.append(opaque)
      await repository.append(current)
      const service = createUsageStatisticsService(repository)
      await expect(service.runAttempts('shared-run', 'provider-1')).resolves.toMatchObject({ records: [legacyFirst, legacyLast, current, opaque] })
      await expect(repository.latestByRequest(['call-a'])).resolves.toEqual([opaque])
      expect((await service.detail({ kind: 'request', id: 'call-a' }))?.requests[0].status).toBe('success')
    } finally { fixture.close() }
  })

  it('reads every retained attempt of an exact run and connection despite newer unrelated requests', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const first = callAttempt('run-first', { runId: 'run-a', conversationId: 'chat-a', execution: undefined })
      const second = callAttempt('run-second', { ...first, id: 'run-second', occurredAt: 120, completedAt: 130 })
      await repository.append(first)
      await repository.append(second)
      await repository.append(callAttempt('unrelated', { runId: 'run-b', occurredAt: 200, completedAt: 210 }))
      await repository.append(callAttempt('another-connection', { runId: 'run-a', providerId: 'provider-2' }))
      await repository.append(callAttempt('unlinked', { runId: undefined }))
      const reopened = createUsageStatisticsService(createSqliteUsageRecordRepository(fixture.provider))
      await expect(reopened.runAttempts('run-a', first.providerId)).resolves.toEqual({ records: [first, second], truncated: false })
      await expect(reopened.runAttempts('missing-run', first.providerId)).resolves.toEqual({ records: [], truncated: false })
    } finally { fixture.close() }
  })

  it.each<['run' | 'detail', 'before' | 'during']>([
    ['run', 'before'], ['run', 'during'], ['detail', 'before'], ['detail', 'during'],
  ])('skips %s reads cancelled %s database acquisition', async (kind, stage) => {
    const fixture = createBunSqliteFixture()
    const controller = new AbortController()
    const reason = new Error('Panel closed')
    try {
      fixture.database.exec = async () => { throw new Error('Unexpected database initialization') }
      const repository = createSqliteUsageRecordRepository({
        async get() {
          if (stage === 'before') throw new Error('Unexpected database open')
          controller.abort(reason)
          return fixture.database
        },
      })
      if (stage === 'before') controller.abort(reason)
      const read = kind === 'run'
        ? repository.findRunAttempts('run-a', 'provider-1', controller.signal)
        : repository.findExecution({ kind: 'request', id: 'call-a' }, controller.signal)
      await expect(read).rejects.toBe(reason)
    } finally { fixture.close() }
  })

  it.each<['run' | 'request' | 'response' | 'attempt', 'queued' | 'dispatched']>([
    ['run', 'queued'], ['run', 'dispatched'], ['request', 'queued'], ['response', 'dispatched'], ['attempt', 'dispatched'],
  ])('preserves the cancellation reason for %s usage reads (%s)', async (kind, stage) => {
    const fixture = createBunSqliteFixture()
    const controller = new AbortController()
    const reason = new Error('Selection changed')
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const service = createUsageStatisticsService(repository)
      const record = callAttempt('run-attempt', { runId: 'run-a' })
      await repository.append(record)
      const ids = { request: 'call-a', response: 'reply-a', attempt: record.id }
      const load = () => kind === 'run'
        ? service.runAttempts('run-a', record.providerId, controller.signal)
        : service.detail({ kind, id: ids[kind] }, controller.signal)
      if (kind === 'run') await expect(load()).resolves.toEqual({ records: [record], truncated: false })
      else await expect(load()).resolves.toMatchObject({ attempts: [record], truncated: false })
      const read = fixture.database.getAll
      let decoded = false
      fixture.database.getAll = async <Row extends object>(sql: string, values?: readonly SqliteValue[], signal?: AbortSignal) => {
        expect(signal).toBe(controller.signal)
        const rows = stage === 'dispatched' ? await read<Row>(sql, values) : []
        if (stage === 'dispatched') {
          expect(rows).toHaveLength(1)
          Object.defineProperty(rows[0], 'recordJson', { get() { decoded = true; return '{}' } })
        }
        controller.abort(reason)
        if (stage === 'queued') throw Object.assign(new Error('SQLite read was aborted.'), { name: 'AbortError' })
        return rows
      }
      await expect(load()).rejects.toBe(reason)
      expect(decoded).toBe(false)
    } finally { fixture.close() }
  })

  it('reports incomplete run ledgers and rejects an undecodable matching attempt', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      for (let index = 0; index < 501; index += 1) {
        await repository.append(callAttempt(`run-attempt-${index}`, { runId: 'large-run', occurredAt: 200 + index, completedAt: 201 + index }))
      }
      const result = await repository.findRunAttempts('large-run', 'provider-1')
      expect(result.records).toHaveLength(500)
      expect(result.truncated).toBe(true)
      await fixture.database.run('UPDATE usage_records SET recordJson = ? WHERE id = ?', [
        JSON.stringify({ runId: 'large-run', schema: 'invalid-fixture' }), 'run-attempt-0',
      ])
      await expect(repository.findRunAttempts('large-run', 'provider-1')).rejects.toThrow('cannot be decoded')
      await expect(repository.findExecution({ kind: 'attempt', id: 'run-attempt-0' })).resolves.toEqual({ records: [], truncated: false })
    } finally { fixture.close() }
  })

  it('queries details independently, bounds large responses and clears their references without restoring history', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      for (let index = 0; index < 501; index += 1) await repository.append(callAttempt(`attempt-${index}`, { occurredAt: 200 + index, completedAt: 201 + index, attempt: index }))
      const detail = await repository.findExecution({ kind: 'response', id: 'reply-a' })
      expect(detail.records).toHaveLength(500)
      expect(detail.truncated).toBe(true)
      expect((await repository.list({ limit: 1, offset: 500 })).records).toHaveLength(1)
      await repository.clear()
      await expect(repository.findExecution({ kind: 'request', id: 'call-a' })).resolves.toEqual({ records: [], truncated: false })
      await expect(repository.listRollups()).resolves.toEqual([])
      await expect(repository.latestByProvider(['provider-1'])).resolves.toEqual([])
    } finally { fixture.close() }
  })

  it('does not recreate cleared usage from conversations when the first legacy import arrives later', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const service = createUsageStatisticsService(repository)
      const marker = 'legacy-conversation-messages:v1'
      await repository.append(callAttempt('before-clear'))
      await service.clear(marker)

      // A pending first load, or one after app restart, can still read the original message.
      const reopened = createSqliteUsageRecordRepository(fixture.provider)
      const legacy = callAttempt('legacy-message:conversation:message', { dataSource: 'legacy-message', execution: undefined })
      await expect(reopened.importOnce(marker, [legacy])).resolves.toBe(false)
      await expect(reopened.listAll()).resolves.toEqual([])

      const newAttempt = callAttempt('after-clear')
      await reopened.append(newAttempt)
      await expect(reopened.listAll()).resolves.toEqual([newAttempt])
    } finally { fixture.close() }
  })

  it('round-trips response evidence and bounded message/call identities and rejects unsafe extensions', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const record = callAttempt('roundtrip', { reportedExecution: { model: 'actual-version', source: 'response.modelVersion' } })
      const portable = createSqliteUsagePortableSnapshotRepository(fixture.provider)
      await portable.replace({ ...snapshot, records: [record] })
      expect((await portable.load()).records).toEqual([record])
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      await expect(repository.append({ ...record, id: 'unsafe', execution: { ...record.execution!, logicalRequestId: 'bad\n' } })).rejects.toThrow()
      await expect(repository.append({ ...record, id: 'overflow', tokens: { totalTokens: Number.MAX_SAFE_INTEGER + 1 } })).rejects.toThrow()
      await expect(repository.append({ ...record, id: 'future', execution: { ...record.execution!, requestStartedAt: record.occurredAt + 1 } })).rejects.toThrow()
    } finally { fixture.close() }
  })

  it('does not expand empty or reversed windows into an archived UTC day', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const service = createUsageStatisticsService(repository)
      const noon = Date.UTC(2028, 1, 29, 12)
      await repository.append(callAttempt('archived', { execution: undefined, occurredAt: noon - 1, completedAt: noon,
        totalCostNanodollars: 42, costProvenance: 'supplier-known' }))
      await repository.compactBefore(Date.UTC(2028, 2, 1))

      for (const endAt of [noon, noon - 1]) {
        const filter = { startAt: noon, endAt }
        expect(await service.snapshot({ filter })).toMatchObject({ summary: { requestCount: 0 }, trends: [] })
        expect(JSON.parse(await service.export(filter, 'json'))).toMatchObject({ records: [], dailyRollups: [] })
        expect((await service.export(filter, 'csv')).split('\n')).toHaveLength(1)
      }
      // A non-empty partial-day window still includes the whole overlapping rollup.
      expect(await repository.listRollups({ startAt: noon, endAt: noon + 1 })).toMatchObject([
        { dayStart: Date.UTC(2028, 1, 29), requestCount: 1, totalCostNanodollars: 42 },
      ])
      for (const filter of [{ startAt: noon }, { endAt: noon }, { startAt: noon, endAt: noon + 1 }]) {
        expect(await service.snapshot({ filter })).toMatchObject({
          partialArchiveDay: true, summary: { requestCount: 1, totalCostNanodollars: 42 },
        })
      }
      expect((await service.snapshot({ filter: { startAt: Date.UTC(2028, 1, 29), endAt: Date.UTC(2028, 2, 1) } })).partialArchiveDay).toBeFalsy()
      await expect(repository.listRollups({ startAt: noon, endAt: -1 })).rejects.toThrow(UsageRecordRepositoryDataError)
    } finally { fixture.close() }
  })

  it('attributes costs to adjacent UTC months by request start before and after retention, including exports', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const service = createUsageStatisticsService(repository)
      const march = Date.UTC(2028, 2, 1)
      const april = Date.UTC(2028, 3, 1)
      const execution = { schema: 'islemind.request-execution.v1' as const, logicalRequestId: 'leap-day', requestStartedAt: march - 1 }
      for (const [id, occurredAt, dollars] of [['initial', march - 1, 1], ['retry', march + 1, 2], ['midnight', march, 4]] as const) {
        await repository.append(callAttempt(id, {
          occurredAt, completedAt: occurredAt + 1, execution: id === 'midnight' ? undefined : execution,
          attempt: id === 'retry' ? 1 : 0, attemptReason: id === 'retry' ? 'retry' : 'initial',
          totalCostNanodollars: dollars * 1_000_000_000, costProvenance: 'supplier-known',
        }))
      }

      for (const archived of [false, true]) {
        if (archived) await service.runRetention(april + DEFAULT_USAGE_RETENTION_MS)
        for (const { filter, dayStart, ids, dollars } of [
          { filter: { startAt: Date.UTC(2028, 1, 1), endAt: march }, dayStart: Date.UTC(2028, 1, 29), ids: ['retry', 'initial'], dollars: 3 },
          { filter: { startAt: march, endAt: april }, dayStart: march, ids: ['midnight'], dollars: 4 },
        ]) {
          const totals = { requestCount: ids.length, costSampleCount: ids.length, totalCostNanodollars: dollars * 1_000_000_000 }
          expect(await service.snapshot({ filter })).toMatchObject({
            summary: { ...totals, archivedAttemptCount: archived ? ids.length : 0 },
            trends: [{ ...totals, bucketStart: dayStart }],
          })
          const json = JSON.parse(await service.export(filter, 'json'))
          expect(json.records.map((record: UsageRecord) => record.id)).toEqual(archived ? [] : ids)
          expect(json.dailyRollups).toMatchObject(archived ? [{ ...totals, dayStart }] : [])
          const [header, ...rows] = (await service.export(filter, 'csv')).split('\n')
          const costColumn = header!.split(',').indexOf('cost_usd')
          expect(rows.reduce((sum, row) => sum + Number(row.split(',')[costColumn]), 0)).toBe(dollars)
        }
      }
    } finally { fixture.close() }
  })

  it('keeps the same 90-day snapshot after retaining the partially elapsed cutoff day', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const service = createUsageStatisticsService(repository)
      const now = Date.UTC(2026, 11, 11, 12)
      const cutoff = now - DEFAULT_USAGE_RETENTION_MS
      const cutoffDay = Date.UTC(2026, 8, 12)
      for (const [id, occurredAt, totalTokens] of [
        ['complete-day', cutoffDay - 1, 50],
        ['before-window', cutoff - 60 * 60 * 1000, 100],
        ['inside-window', cutoff + 60 * 60 * 1000, 200],
      ] as const) {
        await repository.append(callAttempt(id, {
          occurredAt, completedAt: occurredAt + 1, status: 'success', measurementSource: 'provider',
          execution: { schema: 'islemind.request-execution.v1', logicalRequestId: `request-${id}`,
            responseExecutionId: `response-${id}`, requestStartedAt: occurredAt },
          tokens: { totalTokens }, totalCostNanodollars: totalTokens, costProvenance: 'supplier-known',
        }))
      }
      const request = { filter: { startAt: cutoff, endAt: now } }
      const before = await service.snapshot(request)
      expect(before.summary).toMatchObject({ requestCount: 1, logicalRequestCount: 1, totalTokens: 200, totalCostNanodollars: 200 })

      await service.runRetention(now)

      expect(await service.snapshot(request)).toEqual(before)
      expect((await repository.listAll()).map(record => record.id)).toEqual(['inside-window', 'before-window'])
      expect(await repository.listRollups()).toEqual([
        expect.objectContaining({ dayStart: cutoffDay - 24 * 60 * 60 * 1000, requestCount: 1, totalTokens: 50 }),
      ])
    } finally { fixture.close() }
  })

  it('archives a complete UTC day at midnight while retaining attempts at the cutoff until the following day', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const service = createUsageStatisticsService(repository)
      const now = Date.UTC(2026, 11, 11)
      const cutoff = now - DEFAULT_USAGE_RETENTION_MS
      await repository.append(callAttempt('last-old-day', { execution: undefined, occurredAt: cutoff - 1,
        completedAt: cutoff, tokens: { totalTokens: 100 } }))
      await repository.append(callAttempt('first-retained-day', { execution: undefined, occurredAt: cutoff,
        completedAt: cutoff + 1, tokens: { totalTokens: 200 } }))

      await service.runRetention(now)

      expect((await repository.listAll()).map(record => record.id)).toEqual(['first-retained-day'])
      expect(await repository.listRollups()).toEqual([
        expect.objectContaining({ dayStart: cutoff - 24 * 60 * 60 * 1000, requestCount: 1, totalTokens: 100 }),
      ])

      await service.runRetention(now + 24 * 60 * 60 * 1000)

      expect(await repository.listAll()).toEqual([])
      expect(await repository.listRollups()).toEqual([
        expect.objectContaining({ dayStart: cutoff, requestCount: 1, totalTokens: 200 }),
        expect.objectContaining({ dayStart: cutoff - 24 * 60 * 60 * 1000, requestCount: 1, totalTokens: 100 }),
      ])
    } finally { fixture.close() }
  })

  it('preserves missing token fields, real zeroes and cost provenance during retention', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      await repository.append(callAttempt('missing', { execution: undefined, measurementSource: 'provider', tokens: { inputTokens: 5 } }))
      await repository.append(callAttempt('zero', { execution: undefined, occurredAt: 120, completedAt: 130, measurementSource: 'provider',
        tokens: { inputTokens: 0, outputTokens: 0 }, totalCostNanodollars: 0, costProvenance: 'supplier-known' }))
      await repository.append(callAttempt('priced', { execution: undefined, occurredAt: 140, completedAt: 150, measurementSource: 'provider',
        tokens: { inputTokens: 2, outputTokens: 1 }, totalCostNanodollars: 10, costProvenance: 'price-table-estimate' }))
      const service = createUsageStatisticsService(repository)
      const before = (await service.snapshot()).summary
      await repository.compactBefore(200)
      const after = (await service.snapshot()).summary
      for (const key of ['requestCount', 'inputTokens', 'outputTokens', 'totalTokens', 'costSampleCount', 'unknownCostCount',
        'tokenSampleCount', 'totalCostNanodollars', 'supplierCostNanodollars', 'estimatedCostNanodollars'] as const) expect(after[key]).toBe(before[key])
      expect(after).toMatchObject({ totalTokens: 3, tokenSampleCount: 2, unknownCostCount: 1, supplierCostNanodollars: 0, estimatedCostNanodollars: 10 })
      expect((await repository.listRollups())[0].measurements).toMatchObject({
        tokens: { inputTokens: 7, outputTokens: 1, totalTokens: 3 }, tokenSampleCounts: { totalTokens: 2 },
      })
      expect((await repository.listRollups())[0].measurements?.tokens.reasoningTokens).toBeUndefined()
    } finally { fixture.close() }
  })

  it.each([false, true].flatMap(complete => [false, true].map(compacted => ({ complete, compacted }))))(
    'retains honest cache hit coverage after reopening (complete: $complete, compacted: $compacted)', async ({ complete, compacted }) => {
      const fixture = createBunSqliteFixture()
      try {
        const writer = createSqliteUsageRecordRepository(fixture.provider)
        await writer.append(callAttempt('cache-a', { execution: undefined, measurementSource: 'provider',
          tokens: complete ? { inputTokens: 100, cacheReadInputTokens: 20 } : { inputTokens: 100 } }))
        await writer.append(callAttempt('cache-b', { execution: undefined, occurredAt: 120, completedAt: 130, measurementSource: 'provider',
          tokens: complete ? { inputTokens: 300, cacheReadInputTokens: 0 } : { cacheReadInputTokens: 50 } }))
        if (compacted) await writer.compactBefore(200)

        const reader = createSqliteUsageRecordRepository(fixture.provider)
        const { summary } = await createUsageStatisticsService(reader).snapshot()

        expect(summary).toMatchObject({ requestCount: 2, inputTokens: complete ? 400 : 100, cacheReadInputTokens: complete ? 20 : 50 })
        if (complete) expect(summary.cacheHitRate).toBeCloseTo(20 / 400)
        else expect(summary.cacheHitRate).toBeUndefined()
        if (compacted) {
          expect(await reader.listAll()).toEqual([])
          const [rollup] = await reader.listRollups()
          expect(rollup).toMatchObject({ requestCount: 2, measurements: {
            tokenSampleCounts: { inputTokens: complete ? 2 : 1, cacheReadInputTokens: complete ? 2 : 1 },
          } })
        }
      } finally { fixture.close() }
    },
  )

  it('merges new measurements into a legacy day without inventing old token coverage or price sources', async () => {
    const fixture = createBunSqliteFixture()
    try {
      await createSqliteUsagePortableSnapshotRepository(fixture.provider).replace({ ...snapshot, records: [] })
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      await repository.append(callAttempt('fresh', { execution: undefined, status: 'success', measurementSource: 'provider',
        tokens: { inputTokens: 5, outputTokens: 1, cacheReadInputTokens: 1 }, totalCostNanodollars: 5, costProvenance: 'supplier-known' }))
      await repository.compactBefore(200)
      const summary = (await createUsageStatisticsService(repository).snapshot()).summary
      expect(summary).toMatchObject({ requestCount: 3, totalTokens: 6, tokenSampleCount: 1, totalCostNanodollars: 25,
        supplierCostNanodollars: 5, unclassifiedCostNanodollars: 20 })
      expect(summary.estimatedCostNanodollars).toBeUndefined()
      expect(summary.cacheHitRate).toBeUndefined()
      const csv = await createUsageStatisticsService(repository).export(undefined, 'csv')
      const headers = csv.split('\n')[0].split(',')
      const cells = csv.split('\n')[1].split(',')
      expect(cells).toHaveLength(headers.length)
      expect(cells[headers.indexOf('total_tokens')]).toBe('6')
      expect(cells[headers.indexOf('token_samples')]).toBe('1')
    } finally { fixture.close() }
  })

  it('keeps every attempt of a call until the newest attempt crosses the retention cutoff', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      await repository.append(callAttempt('first'))
      await repository.append(callAttempt('last', { occurredAt: 150, completedAt: 160, status: 'success', attempt: 1, attemptReason: 'retry' }))
      await repository.compactBefore(125)
      expect((await repository.findExecution({ kind: 'request', id: 'call-a' })).records).toHaveLength(2)
      await repository.compactBefore(200)
      expect((await repository.findExecution({ kind: 'request', id: 'call-a' })).records).toHaveLength(0)
      expect((await repository.listRollups()).reduce((count, row) => count + row.requestCount, 0)).toBe(2)
    } finally { fixture.close() }
  })

  it('rolls back retention on cumulative cost overflow and retains the original attempts', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const archived = { ...snapshot.dailyRollups[0], totalCostNanodollars: Number.MAX_SAFE_INTEGER }
      await createSqliteUsagePortableSnapshotRepository(fixture.provider).replace({ ...snapshot, records: [], dailyRollups: [archived] })
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const record = callAttempt('new', { execution: undefined, status: 'success', measurementSource: 'provider',
        totalCostNanodollars: 1, costProvenance: 'supplier-known' })
      await repository.append(record)
      await expect(repository.compactBefore(200)).rejects.toThrow('supported integer range')
      expect((await repository.listAll()).map(value => value.id)).toEqual(['new'])
      expect((await repository.listRollups())[0].totalCostNanodollars).toBe(Number.MAX_SAFE_INTEGER)
    } finally { fixture.close() }
  })
})

describeWithBunSqlite('offline native Usage fixture', () => {
  const input = { fixtureId: 'a'.repeat(32), expectedRecords: 101 }
  it('keeps the full 10000-request workload visible after retention and removes it exactly', async () => {
    const fixture = createBunSqliteFixture(), { signal } = new AbortController()
    try {
      const portable = createSqliteUsagePortableSnapshotRepository(fixture.provider)
      const stats = createUsageStatisticsService(createSqliteUsageRecordRepository(fixture.provider))
      const workload = { ...input, expectedRecords: 10_000 }
      const seeded = await changeUsageFixture(portable, 'seed', workload, signal)
      await stats.runRetention()
      expect(inspectUsageFixture(await portable.load(), workload)).toMatchObject({ seededAt: seeded.seededAt })
      const first = await stats.snapshot({ limit: 100 })
      expect(first.summary).toMatchObject({ requestCount: 10_000, logicalRequestCount: 10_000, archivedAttemptCount: 0 })
      expect(first.requests.requests).toHaveLength(100)
      await changeUsageFixture(portable, 'remove', workload, signal)
      expect((await portable.load()).records).toHaveLength(0)
    } finally { fixture.close() }
  }, 30_000)

  it.each([false, true])('feeds actual retention, request statistics and paging, then restores marker=%s', async priorMarker => {
    const fixture = createBunSqliteFixture(), { signal } = new AbortController()
    try {
      const portable = createSqliteUsagePortableSnapshotRepository(fixture.provider)
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const stats = createUsageStatisticsService(repository)
      if (priorMarker) await repository.importOnce(LEGACY_CONVERSATION_USAGE_IMPORT, [])
      const before = await portable.load()
      const seeded = await changeUsageFixture(portable, 'seed', input, signal)
      expect(await repository.reconcileLegacyImport()).toBe(true)
      await stats.runRetention()
      const first = await stats.snapshot({ limit: 100 })
      expect(first.summary).toMatchObject({ requestCount: 101, logicalRequestCount: 101, archivedAttemptCount: 0 })
      expect(first.requestOutcomes).toMatchObject({ requestCount: 101, successCount: 80, failedCount: 21 })
      expect(first.requests.requests).toHaveLength(100)
      expect(first.requests.hasMore).toBe(true)
      const last = await stats.snapshot({ limit: 100, offset: 100 })
      expect(last.requests.requests).toHaveLength(1)
      expect(last.requests.hasMore).toBe(false)
      const reopened = createSqliteUsagePortableSnapshotRepository(fixture.provider)
      expect(await changeUsageFixture(reopened, 'inspect', input, signal)).toEqual({
        ...seeded, state: 'verified', usageRecords: 101,
      })
      expect(await changeUsageFixture(reopened, 'remove', input, signal)).toMatchObject({ seededAt: seeded.seededAt, state: 'removed' })
      expect(await portable.load()).toEqual(before)
      expect((await stats.snapshot({ limit: 100 })).summary.requestCount).toBe(0)
    } finally { fixture.close() }
  })

  it.each(['records', 'dailyRollups', 'pricingEntries'] as const)('preserves existing %s even without visible attempts', async field => {
    const fixture = createBunSqliteFixture()
    try {
      const portable = createSqliteUsagePortableSnapshotRepository(fixture.provider)
      await portable.replace({ ...snapshot, records: [], dailyRollups: [], pricingEntries: [], [field]: snapshot[field] })
      const before = await portable.load()
      await expect(changeUsageFixture(portable, 'seed', input, new AbortController().signal)).rejects.toThrow('Usage fixture requires')
      expect(await portable.load()).toEqual(before)
    } finally { fixture.close() }
  })

  it.each(['seed', 'remove'] as const)('keeps a competing write during %s', async action => {
    const fixture = createBunSqliteFixture(), { signal } = new AbortController()
    try {
      const portable = createSqliteUsagePortableSnapshotRepository(fixture.provider)
      if (action === 'remove') await changeUsageFixture(portable, 'seed', input, signal)
      const before = await portable.load()
      const concurrent = { ...before, pricingEntries: snapshot.pricingEntries }
      const racing: typeof portable = { load: portable.load, async replace(next, options) {
        await portable.replace(concurrent)
        await portable.replace(next, options)
      } }
      await expect(changeUsageFixture(racing, action, input, signal)).rejects.toThrow('Usage changed')
      expect(await portable.load()).toEqual(concurrent)
    } finally { fixture.close() }
  })

  it('refuses a different fixture identity or changed content with the same count and synthetic IDs', async () => {
    const fixture = createBunSqliteFixture(), { signal } = new AbortController()
    try {
      const portable = createSqliteUsagePortableSnapshotRepository(fixture.provider)
      await changeUsageFixture(portable, 'seed', input, signal)
      await expect(changeUsageFixture(portable, 'remove', { ...input, fixtureId: 'b'.repeat(32) }, signal)).rejects.toThrow('identity changed')
      const seeded = await portable.load()
      const changed = { ...seeded, records: seeded.records.map((row, index) => index === 90 ? { ...row, durationMs: 20 } : row) }
      await portable.replace(changed)
      await expect(changeUsageFixture(portable, 'remove', input, signal)).rejects.toThrow('Usage changed')
      expect(await portable.load()).toEqual(changed)
    } finally { fixture.close() }
  })
})

describeWithBunSqlite('SQLite usage portable snapshots', () => {
  it.each([
    ['record', 'UPDATE usage_records SET recordJson = ?'],
    ['daily rollup', 'UPDATE usage_daily_rollups SET measurementsJson = ?'],
    ['manual price', 'UPDATE usage_pricing_entries SET entryJson = ?'],
  ])('rejects an incomplete backup with an unreadable %s while preserving usable statistics', async (kind, sql) => {
    const fixture = createBunSqliteFixture()
    try {
      const portable = createSqliteUsagePortableSnapshotRepository(fixture.provider)
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      await portable.replace(snapshot)
      await fixture.database.run(sql, ['{incomplete'])
      await expect(portable.load()).rejects.toThrow(UsageRecordRepositoryDataError)
      expect(await repository.listAll({ includeEstimated: true })).toEqual(kind === 'record' ? [] : snapshot.records)
      expect(await repository.listRollups()).toEqual(kind === 'daily rollup' ? [] : snapshot.dailyRollups)
      expect(await repository.listPricingEntries()).toEqual(kind === 'manual price' ? [] : snapshot.pricingEntries)
    } finally { fixture.close() }
  })

  it('rolls back an unreadable write instead of treating it as a pre-write conflict', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const portable = createSqliteUsagePortableSnapshotRepository(fixture.provider)
      await portable.replace(snapshot)
      const original = await portable.load()
      await fixture.database.exec(`CREATE TRIGGER mismatch_usage_record AFTER INSERT ON usage_records
        BEGIN UPDATE usage_records SET providerName = 'mismatch' WHERE id = NEW.id; END`)
      const incoming = { ...original, records: [{ ...original.records[0], id: 'replacement' }] }
      await expect(portable.replace(incoming, { expectedSnapshots: [original] })).rejects.toThrow(UsageRecordRepositoryDataError)
      expect(await portable.load()).toEqual(original)
    } finally { fixture.close() }
  })

  it.each(['record', 'rollup'] as const)('preserves restored %s timestamp metadata through CSV and JSON export', async field => {
    const fixture = createBunSqliteFixture()
    try {
      const portable = createSqliteUsagePortableSnapshotRepository(fixture.provider)
      const service = createUsageStatisticsService(createSqliteUsageRecordRepository(fixture.provider))
      for (const [time, csvTime] of [
        [0, '1970-01-01T00:00:00.000Z'],
        [8_640_000_000_000_000, "'+275760-09-13T00:00:00.000Z"],
        [8_640_000_000_000_001, '8640000000000001'],
        [Number.MAX_SAFE_INTEGER, '9007199254740991'],
      ] as const) {
        const incoming: UsagePortableSnapshot = { ...snapshot,
          records: [{ ...snapshot.records[0], ...(field === 'record' ? { occurredAt: time, completedAt: time } : {}) }],
          dailyRollups: [{ ...snapshot.dailyRollups[0], ...(field === 'rollup' ? { dayStart: time } : {}) }] }
        const incomingBefore = JSON.stringify(incoming)
        await portable.replace(incoming)
        const restored = await portable.load()
        expect(restored.records).toEqual(incoming.records)
        expect(restored.dailyRollups).toEqual(incoming.dailyRollups)
        const exported = JSON.parse(await service.export({ includeEstimated: true }, 'json'))
        expect(exported.records).toEqual(incoming.records)
        expect(exported.dailyRollups).toEqual(incoming.dailyRollups)
        const rows = (await service.export({ includeEstimated: true }, 'csv')).split('\n').map(row => row.split(','))
        expect(rows).toHaveLength(3)
        expect(rows[0][2]).toBe('time')
        expect(rows.find(row => row[0] === (field === 'record' ? 'attempt' : 'daily_rollup'))?.[2]).toBe(csvTime)
        expect(rows.find(row => row[0] === (field === 'record' ? 'daily_rollup' : 'attempt'))?.[2])
          .toBe(field === 'record' ? '1970-01-01T00:00:00.000Z' : '1970-01-01T00:00:00.100Z')
        expect(rows.find(row => row[0] === 'attempt')?.slice(3, 7)).toEqual(['Provider 1', 'model-1', '5', '2'])
        expect(await portable.load()).toEqual(restored)
        expect(JSON.stringify(incoming)).toBe(incomingBefore)
      }
    } finally { fixture.close() }
  })

  it('preserves a restored price after a stale delete and removes only the displayed revision atomically', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const original = snapshot.pricingEntries[0]
      const other = { ...original, id: 'unrelated-price', modelPattern: 'other-model' }
      await repository.savePricingEntry(original)
      await repository.savePricingEntry(other)
      const baseline = JSON.stringify((await repository.listPricingEntries()).find(entry => entry.id === original.id))
      const imported = { ...original, rates: { ...original.rates, inputNanodollarsPerMillionTokens: 9 } }
      await createSqliteUsagePortableSnapshotRepository(fixture.provider).replace({ ...snapshot, pricingEntries: [imported, other] })
      const deleteDisplayed = createUsageStatisticsService(repository).deletePricingEntry
      await expect(deleteDisplayed(original.id, baseline)).rejects.toThrow('usage_pricing_conflict')
      expect(await repository.listPricingEntries()).toEqual(expect.arrayContaining([imported, other]))
      const latest = JSON.stringify((await repository.listPricingEntries()).find(entry => entry.id === original.id))
      await fixture.database.exec("CREATE TRIGGER fail_pricing_delete BEFORE DELETE ON usage_pricing_entries BEGIN SELECT RAISE(ABORT, 'disk failure'); END")
      await expect(deleteDisplayed(original.id, latest)).rejects.toThrow('disk failure')
      expect(await repository.listPricingEntries()).toEqual(expect.arrayContaining([imported, other]))
      await fixture.database.exec('DROP TRIGGER fail_pricing_delete')
      await deleteDisplayed(original.id, latest)
      expect(await repository.listPricingEntries()).toEqual([other])
      await deleteDisplayed(original.id, latest)
      expect(await repository.listPricingEntries()).toEqual([other])
    } finally { fixture.close() }
  })

  it('saves a matching pricing revision atomically and rejects stale, imported or deleted baselines', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsageRecordRepository(fixture.provider)
      const original = snapshot.pricingEntries[0]
      await repository.savePricingEntry(original)
      const baseline = JSON.stringify((await repository.listPricingEntries())[0])
      const edited = { ...original, rates: { ...original.rates, inputNanodollarsPerMillionTokens: 7 } }
      await repository.savePricingEntry(edited, baseline)
      await expect(repository.listPricingEntries()).resolves.toEqual([edited])
      await expect(repository.savePricingEntry(original, baseline)).rejects.toThrow('usage_pricing_conflict')
      // Restored data can keep the same version string with different prices.
      const imported = { ...original, rates: { ...original.rates, inputNanodollarsPerMillionTokens: 9 } }
      await createSqliteUsagePortableSnapshotRepository(fixture.provider).replace({ ...snapshot, pricingEntries: [imported] })
      await expect(repository.savePricingEntry(edited, baseline)).rejects.toThrow('usage_pricing_conflict')
      await expect(repository.listPricingEntries()).resolves.toEqual([imported])
      const latest = JSON.stringify((await repository.listPricingEntries())[0])
      await fixture.database.exec("CREATE TRIGGER fail_pricing_write BEFORE UPDATE ON usage_pricing_entries BEGIN SELECT RAISE(ABORT, 'disk failure'); END")
      await expect(repository.savePricingEntry(edited, latest)).rejects.toThrow('disk failure')
      await expect(repository.listPricingEntries()).resolves.toEqual([imported])
      await fixture.database.exec('DROP TRIGGER fail_pricing_write')
      await repository.deletePricingEntry(original.id)
      await expect(repository.savePricingEntry(edited, latest)).rejects.toThrow('usage_pricing_conflict')
      await expect(repository.listPricingEntries()).resolves.toEqual([])
    } finally { fixture.close() }
  })

  it('round-trips estimated records and only replaces the legacy import marker when it was recorded', async () => {
    const fixture = createBunSqliteFixture()
    try {
      const repository = createSqliteUsagePortableSnapshotRepository(fixture.provider)
      await repository.replace(snapshot)
      await expect(repository.load()).resolves.toEqual({
        ...snapshot, schema: USAGE_PORTABLE_SNAPSHOT_SCHEMA, legacyConversationUsageImported: false,
      })

      await fixture.database.run(
        'INSERT INTO usage_import_markers (id, completedAt) VALUES (?, ?)',
        [LEGACY_CONVERSATION_USAGE_IMPORT, 100],
      )
      const replacement: UsagePortableSnapshot = {
        schema: 'islemind.usage-portable-snapshot.v1',
        records: [],
        dailyRollups: [],
        pricingEntries: [{
          ...snapshot.pricingEntries[0],
          id: 'manual-price-2',
          modelPattern: 'model-2',
        }],
      }
      await repository.replace(replacement)

      const upgraded = { ...replacement, schema: USAGE_PORTABLE_SNAPSHOT_SCHEMA, legacyConversationUsageImported: true } as const
      await expect(repository.load()).resolves.toEqual(upgraded)
      await expect(fixture.database.getFirst<{ completedAt: number }>(
        'SELECT completedAt FROM usage_import_markers WHERE id = ?', [LEGACY_CONVERSATION_USAGE_IMPORT],
      )).resolves.toEqual({ completedAt: 100 })

      await repository.replace({ ...upgraded, legacyConversationUsageImported: false })
      await expect(repository.load()).resolves.toEqual({ ...upgraded, legacyConversationUsageImported: false })
      await expect(fixture.database.getFirst<{ count: number }>(
        'SELECT COUNT(*) AS count FROM usage_import_markers',
      )).resolves.toEqual({ count: 0 })
    } finally {
      fixture.close()
    }
  })
})
