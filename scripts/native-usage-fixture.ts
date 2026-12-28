import type { UsagePortableSnapshot, UsagePortableSnapshotRepository, UsageRecord } from '../src/modules/diagnostics/contracts'

type UsageFixtureInput = { fixtureId: string; expectedRecords: number }

function fixturePrefix({ fixtureId, expectedRecords }: UsageFixtureInput, seededAt: number, priorMarker: boolean) {
  return `stage9-usage-v1-${fixtureId}-${expectedRecords}-${seededAt}-${Number(priorMarker)}-`
}

/** The snapshot reader orders newest first. Each synthetic request is one minute apart. */
export function inspectUsageFixture(current: UsagePortableSnapshot, identity: UsageFixtureInput) {
  const newest = current.records[0]
  if (!newest || current.records.length !== identity.expectedRecords || current.schema !== 'islemind.usage-portable-snapshot.v2'
    || !current.legacyConversationUsageImported || current.pricingEntries.length || current.dailyRollups.length) {
    throw new Error('Usage fixture size or contents changed')
  }
  const seededAt = newest.completedAt
  const priorMarker = newest.id === fixturePrefix(identity, seededAt, true) + '0'
  const prefix = fixturePrefix(identity, seededAt, priorMarker)
  // The Usage page orders requests and buckets statistics by request start,
  // not by the portable snapshot's occurrence order.
  if (!current.records.every((row, index) => row.id === prefix + index && row.execution?.logicalRequestId === row.id
    && row.completedAt === seededAt - index * 60_000 && row.occurredAt === row.completedAt - 10
    && row.execution.requestStartedAt === row.occurredAt)) {
    throw new Error('Usage fixture identity changed')
  }
  return { seededAt, priorMarker }
}

function fixtureSnapshot(identity: UsageFixtureInput, seededAt: number, priorMarker: boolean): UsagePortableSnapshot {
  // Bind the original import marker and workload to every row. Cleanup can
  // reconstruct the exact expected snapshot after a restart or a lost reply.
  const prefix = fixturePrefix(identity, seededAt, priorMarker)
  const records = Array.from({ length: identity.expectedRecords }, (_, index): UsageRecord => {
    const id = prefix + index, occurredAt = seededAt - index * 60_000 - 10
    return {
      schema: 'islemind.usage-record.v1', id, occurredAt, completedAt: occurredAt + 10,
      execution: { schema: 'islemind.request-execution.v1', logicalRequestId: id, requestStartedAt: occurredAt },
      providerId: `synthetic-provider-${index % 4}`, providerName: `Synthetic ${index % 4}`, providerType: 'openai',
      requestedModel: 'synthetic-model', upstreamModel: `synthetic-model-${index % 8}`,
      operationSource: 'chat', dataSource: 'live-provider', measurementSource: 'provider',
      status: index % 5 === 0 ? 'failed' : 'success', durationMs: 10, firstTokenMs: 1,
      attempt: 0, attemptReason: 'initial', tokens: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
      costProvenance: 'unavailable',
    }
  })
  return { schema: 'islemind.usage-portable-snapshot.v2', legacyConversationUsageImported: true,
    records, dailyRollups: [], pricingEntries: [] }
}

/** Offline qualification only. No command accepts rows, storage paths or a replacement marker. */
export async function changeUsageFixture(repository: UsagePortableSnapshotRepository, action: 'seed' | 'inspect' | 'remove',
  input: Record<string, unknown>, signal: AbortSignal) {
  const { fixtureId, expectedRecords } = input
  if (typeof fixtureId !== 'string' || !/^[a-f0-9]{32}$/.test(fixtureId)
    || typeof expectedRecords !== 'number' || !Number.isSafeInteger(expectedRecords) || expectedRecords < 1 || expectedRecords > 10_000
    || Object.keys(input).some(key => key !== 'fixtureId' && key !== 'expectedRecords')) {
    throw new Error('Usage fixture needs a fresh 32-hex ID and 1-10000 records')
  }
  const current = await repository.load({ signal })
  const identity = { fixtureId, expectedRecords }
  const receipt = { schema: 'islemind.native-usage-fixture.v1', nativeQualified: false, ...identity }
  let seededAt: number
  if (action === 'seed') {
    if (current.schema !== 'islemind.usage-portable-snapshot.v2' || current.records.length
      || current.dailyRollups.length || current.pricingEntries.length) {
      throw new Error('Usage fixture requires an empty v2 snapshot without rollups or prices')
    }
    seededAt = Date.now()
    await repository.replace(fixtureSnapshot(identity, seededAt, current.legacyConversationUsageImported),
      { expectedSnapshots: [current], signal })
  } else {
    const observed = inspectUsageFixture(current, identity)
    seededAt = observed.seededAt
    if (action === 'inspect') return { ...receipt, seededAt, state: 'verified', usageRecords: current.records.length }
    // Never clear by prefix. SQLite checks every normalized row and the marker
    // again within the same transaction that restores the original empty state.
    const original: UsagePortableSnapshot = { schema: 'islemind.usage-portable-snapshot.v2', records: [],
      dailyRollups: [], pricingEntries: [], legacyConversationUsageImported: observed.priorMarker }
    await repository.replace(original, { expectedSnapshots: [fixtureSnapshot(identity, seededAt, observed.priorMarker)], signal })
  }
  return { ...receipt, seededAt, state: action === 'seed' ? 'seeded' : 'removed' }
}
