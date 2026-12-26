import type { Conversation } from '@/types/chatContracts'
import { loadProviderAdmissionStoreFixture } from './testing/providerAdmissionStoreFixture'

// Use the actual reset guard, chat store and both SQLite repositories. Only
// unrelated artifacts and the host fixture's missing cleanup ports are stubbed.
jest.mock('./localModelRuntime', () => ({ clearLocalEmbeddingModelData: jest.fn() }))
jest.mock('./agentTaskRuntime', () => ({ agentTaskRuntime: {} }))
jest.mock('./documentLibrary', () => ({ documentLibrary: { clear: jest.fn() } }))
jest.mock('@/services/runtimeHealthLog', () => ({ logStorageOperationFailure: jest.fn() }))
jest.mock('@/services/apkInstallCache', () => ({ clearStagedApkDownloads: jest.fn() }))
jest.mock('./tavernWorkspace', () => ({ clearTavernSnapshot: jest.fn() }))
jest.mock('./knowledgePortableSnapshot', () => ({ portableKnowledgeSnapshot: { importSnapshot: jest.fn() } }))

async function loadResetFixture() {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  Object.assign(jest.requireMock('./providerCompactStateRepository'), { clearAllCompactStates: jest.fn() })
  Object.assign(jest.requireMock('@/platform/native/runtimeLog'), { clearRuntimeLog: jest.fn() })
  const storage = jest.requireMock<typeof import('@react-native-async-storage/async-storage').default>('@react-native-async-storage/async-storage')
  jest.mocked(storage.getItem).mockResolvedValue(null)
  const { initializeConversationStorePersistence } = require('./conversationStorePersistence') as typeof import('./conversationStorePersistence')
  initializeConversationStorePersistence()
  const { conversationPersistence } = require('./conversationPersistence') as typeof import('./conversationPersistence')
  const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
  const { clearAllData } = require('./portableDataReset') as typeof import('./portableDataReset')
  const { PortableUsagePreservationError } = require('@/modules/data-management') as typeof import('@/modules/data-management')
  const timestamp = Date.now() - 1
  const conversation: Conversation = {
    id: 'before-reset', title: 'Saved conversation', providerId: 'legacy-provider', model: 'legacy-model',
    systemPrompt: '', temperature: 0.7, maxTokens: 100, createdAt: timestamp, updatedAt: timestamp,
    messages: [{ id: 'answer', role: 'assistant', content: 'Saved reply', status: 'done', timestamp,
      providerId: 'legacy-provider', model: 'legacy-model', usage: { source: 'provider', inputTokens: 13 } }],
  }
  await conversationPersistence.save(conversation)
  expect(await usage.usagePortableSnapshotRepository.load()).toMatchObject({ legacyConversationUsageImported: false, records: [] })
  return { ...fixture, usage, conversationPersistence, storage, clearAllData, PortableUsagePreservationError }
}

it('retains usage from old replies when local data is cleared before the first statistics read', async () => {
  const fixture = await loadResetFixture()
  try {
    await fixture.clearAllData()
    expect(await fixture.conversationPersistence.loadAll()).toEqual([])
    expect(fixture.storage.removeItem).toHaveBeenCalledWith('@islemind/composer-drafts')
    let reopened!: typeof import('./usageStatisticsRuntime')
    jest.isolateModules(() => { reopened = require('./usageStatisticsRuntime') })
    const statistics = await reopened.loadUsageStatistics()
    expect(statistics.summary).toMatchObject({ inputTokens: 13, requestCount: 1 })
    expect(statistics.records.records).toMatchObject([{ dataSource: 'legacy-message', conversationId: 'before-reset' }])
  } finally {
    await fixture.close()
  }
})

it.each(['scan', 'marker'] as const)('leaves local records intact after a failed usage %s and retries once', async failure => {
  const fixture = await loadResetFixture()
  try {
    const scan = jest.spyOn(fixture.conversationPersistence, 'loadReplacementSnapshot')
    if (failure === 'scan') scan.mockRejectedValueOnce(new Error('Unreadable chat'))
    else fixture.hooks.beforeSql = async sql => {
      if (sql.includes('INSERT INTO usage_import_markers')) throw new Error('Marker write failed')
    }
    const failed = await Promise.allSettled([fixture.clearAllData(), fixture.clearAllData()])
    expect(scan).toHaveBeenCalledTimes(1)
    for (const result of failed) expect(result).toMatchObject({ status: 'rejected', reason: expect.any(fixture.PortableUsagePreservationError) })
    expect(fixture.storage.removeItem).not.toHaveBeenCalled()
    expect(fixture.storage.multiRemove).not.toHaveBeenCalled()
    expect(fixture.events).not.toContain('secure-delete')
    expect(await fixture.conversationPersistence.loadAll()).toMatchObject([{ id: 'before-reset', messages: [{ id: 'answer' }] }])
    expect(await fixture.usage.usagePortableSnapshotRepository.load()).toMatchObject({ legacyConversationUsageImported: false, records: [] })

    fixture.hooks.beforeSql = undefined
    await fixture.clearAllData()
    expect(scan).toHaveBeenCalledTimes(2)
    expect(await fixture.conversationPersistence.loadAll()).toEqual([])
    expect(await fixture.usage.usagePortableSnapshotRepository.load()).toMatchObject({
      legacyConversationUsageImported: true, records: [{ dataSource: 'legacy-message', tokens: { inputTokens: 13 } }],
    })
  } finally {
    await fixture.close()
  }
})

it('respects a previously cleared usage history without reading or reimporting old replies', async () => {
  const fixture = await loadResetFixture()
  try {
    await fixture.usage.clearUsageStatistics()
    const snapshot = await fixture.usage.usagePortableSnapshotRepository.load()
    expect(snapshot).toMatchObject({ legacyConversationUsageImported: true, records: [] })
    // Replace the snapshot to discard the in-process import promise and rely on the stored marker.
    await fixture.usage.usagePortableSnapshotRepository.replace(snapshot)
    const scan = jest.spyOn(fixture.conversationPersistence, 'loadReplacementSnapshot').mockRejectedValue(new Error('Unreadable chat'))
    await fixture.clearAllData()
    expect(scan).not.toHaveBeenCalled()
    expect(await fixture.conversationPersistence.loadAll()).toEqual([])
    expect(await fixture.usage.usagePortableSnapshotRepository.load()).toEqual(snapshot)
  } finally {
    await fixture.close()
  }
})
