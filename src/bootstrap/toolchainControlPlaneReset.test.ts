import { logStorageOperationFailure } from '@/services/runtimeHealthLog'
import { APPLICATION_DATA_STORAGE_KEYS, removeRawApplicationDataRecords } from './applicationDataRecords'
import { clearAllData } from './portableDataReset'
import { clearToolchainRegistrationRecords } from './toolchainControlPlane'
import { clearConversationSkillRecords } from './conversationSkills'
import { clearMcpServerRecords } from './mcpCatalog'
import { agentTaskPlans } from './agentTaskPlans'

// Keep the reset composition and participant runtime real. Unrelated reset ports
// do not need provider runtimes, stores, native files, or databases in this suite.
jest.mock('@/modules/data-management', () =>
  jest.requireActual('@/modules/data-management/application/portableDataReset'))
jest.mock('@/modules/assistant-runtime', () => ({
  createSqliteAssistantRunPersistence: () => ({ clear: async () => undefined }),
  createSqliteAgentDefinitionRepository: () => ({ clear: async () => undefined }),
}))
jest.mock('@/platform/storage', () => ({ createExpoSqliteDatabaseProvider: () => ({}) }))
jest.mock('./agentTaskScheduling', () => ({ agentTaskScheduling: {
  withSuspended: (work: () => Promise<void>) => work(),
  clearData: async () => undefined,
} }))
jest.mock('./usageStatisticsRuntime', () => ({ ensureLegacyUsageImported: async () => undefined }))
jest.mock('./applicationDataRecords', () => ({
  APPLICATION_DATA_STORAGE_KEYS: jest.requireActual('./applicationDataRecordRuntime').APPLICATION_DATA_STORAGE_KEYS,
  deleteApplicationDataRecord: jest.fn(async () => undefined),
  readApplicationDataRecord: jest.fn(async () => []),
  removeRawApplicationDataRecords: jest.fn(),
}))
jest.mock('@/services/runtimeHealthLog', () => ({ logStorageOperationFailure: jest.fn() }))
jest.mock('@/platform/native/runtimeLog', () => ({ clearRuntimeLog: async () => undefined }))
jest.mock('@/services/apkInstallCache', () => ({ clearStagedApkDownloads: async () => undefined }))
jest.mock('@/i18n/languagePreference', () => ({ clearLanguagePreferenceSource: async () => undefined }))
jest.mock('@/store/chatStore', () => ({ useChatStore: {
  getState: () => ({ clearAll: async () => undefined }),
} }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: { getState: () => ({
  clearSettingsRecord: (clear: () => Promise<void>) => clear(),
  clearProviderRecords: (clear: (providers: []) => Promise<void>) => clear([]),
}) } }))
jest.mock('./knowledgePortableSnapshot', () => ({ portableKnowledgeSnapshot: { importSnapshot: async () => undefined } }))
jest.mock('./knowledgeImportLifecycle', () => ({ withKnowledgeImportsSuspended: (clear: () => Promise<void>) => clear() }))
jest.mock('./portableImportRecovery', () => ({ withSettledPortableImport: (clear: () => Promise<void>) => clear() }))
jest.mock('./providerHealthRepository', () => ({ clearProviderHealthSnapshot: async () => undefined }))
jest.mock('./providerModelAvailabilityRuntime', () => ({ providerModelAvailabilityRuntime: {
  clear: (clear: () => Promise<void>) => clear(),
} }))
jest.mock('./providerCompactStateRepository', () => ({ clearAllCompactStates: async () => undefined }))
jest.mock('./providerCompactUsage', () => ({ clearCompactUsageRecords: () => undefined }))
jest.mock('./localModelRuntime', () => ({ clearLocalEmbeddingModelData: async () => undefined }))
jest.mock('./secureCredentialStorage', () => ({
  clearKnownObservabilitySecureKeys: async () => undefined,
  clearKnownSearchSecureKeys: async () => undefined,
  providerCredentialStorage: { replaceCredentials: async () => undefined },
}))
jest.mock('./tavernWorkspace', () => ({ clearTavernSnapshot: async () => undefined }))
jest.mock('./conversationComposerDrafts', () => ({ clearConversationComposerDraftPersistence: async () => undefined }))
jest.mock('./documentLibrary', () => ({ documentLibrary: { clear: async () => undefined } }))
jest.mock('./assistantRunGovernance', () => ({ assistantRunBudgetStore: { clear: async () => undefined } }))
jest.mock('./toolchainControlPlane', () => ({ clearToolchainRegistrationRecords: jest.fn() }))
jest.mock('./conversationSkills', () => ({ clearConversationSkillRecords: jest.fn() }))
jest.mock('./mcpCatalog', () => ({ clearMcpServerRecords: jest.fn() }))
jest.mock('./agentTaskPlans', () => ({ agentTaskPlans: { clear: jest.fn() } }))

function barrier() {
  let release!: () => void
  const reached = new Promise<void>(resolve => { release = resolve })
  return { reached, release }
}

const catalogResets = [
  { name: 'toolchain registrations', key: APPLICATION_DATA_STORAGE_KEYS.TOOLCHAIN_REGISTERED_CATALOG, clear: clearToolchainRegistrationRecords },
  { name: 'skills', key: APPLICATION_DATA_STORAGE_KEYS.SKILLS, clear: clearConversationSkillRecords },
  { name: 'MCP servers', key: APPLICATION_DATA_STORAGE_KEYS.MCP_SERVERS, clear: clearMcpServerRecords },
  { name: 'task reminders', key: APPLICATION_DATA_STORAGE_KEYS.AGENT_TASK_PLANS, clear: agentTaskPlans.clear },
]
const records = new Map<string, string>()

beforeEach(() => {
  jest.useFakeTimers()
  records.clear()
  jest.mocked(removeRawApplicationDataRecords).mockReset().mockImplementation(async keys => {
    for (const key of keys) records.delete(key)
  })
  for (const catalog of catalogResets) {
    jest.mocked(catalog.clear).mockReset().mockImplementation(async () => { records.delete(catalog.key) })
  }
  jest.mocked(logStorageOperationFailure).mockClear()
})

afterEach(() => { jest.useRealTimers() })

it.each(catalogResets)('excludes $name from raw reset and waits for their owner to delete them', async catalog => {
  const savedCatalog = JSON.stringify({ records: [{ toolId: 'synthetic-reset-tool' }] })
  records.set(catalog.key, savedCatalog)
  records.set(APPLICATION_DATA_STORAGE_KEYS.SETTINGS_SEARCH, 'synthetic-raw-record')
  const clearStarted = barrier()
  const finishClear = barrier()
  jest.mocked(catalog.clear).mockImplementationOnce(async () => {
    clearStarted.release()
    await finishClear.reached
    records.delete(catalog.key)
  })
  const clearing = clearAllData()
  let settled = false
  void clearing.then(() => { settled = true }, () => { settled = true })
  try {
    await Promise.race([clearStarted.reached, clearing.then(() => {
      throw new Error(`Data reset completed without clearing ${catalog.name}`)
    })])
    await jest.advanceTimersByTimeAsync(0)
    expect(removeRawApplicationDataRecords).toHaveBeenCalledTimes(1)
    expect(jest.mocked(removeRawApplicationDataRecords).mock.calls.flatMap(([keys]) => keys)).not.toContain(catalog.key)
    expect(records.has(APPLICATION_DATA_STORAGE_KEYS.SETTINGS_SEARCH)).toBe(false)
    expect(catalog.clear).toHaveBeenCalledTimes(1)
    expect(records.get(catalog.key)).toBe(savedCatalog)
    expect(settled).toBe(false)

    finishClear.release()
    await expect(clearing).resolves.toBeUndefined()
    expect(records.has(catalog.key)).toBe(false)
  } finally {
    finishClear.release()
    await clearing.catch(() => undefined)
  }
})

it.each(catalogResets)('rejects reset when the $name owner fails and retries its deletion on the next reset', async catalog => {
  const savedCatalog = JSON.stringify({ records: [{ toolId: 'synthetic-reset-retry-tool' }] })
  records.set(catalog.key, savedCatalog)
  const failure = new Error('Synthetic toolchain catalog deletion failure')
  jest.mocked(catalog.clear).mockRejectedValueOnce(failure)

  await expect(clearAllData()).rejects.toThrow('Application data could not be cleared completely.')
  expect(catalog.clear).toHaveBeenCalledTimes(1)
  expect(records.get(catalog.key)).toBe(savedCatalog)
  expect(logStorageOperationFailure).toHaveBeenCalledWith(expect.objectContaining({
    operation: 'clear', detail: 'portableDataResetRuntime', error: failure,
  }))

  await expect(clearAllData()).resolves.toBeUndefined()
  expect(catalog.clear).toHaveBeenCalledTimes(2)
  expect(records.has(catalog.key)).toBe(false)
})
