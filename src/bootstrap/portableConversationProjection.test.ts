import AsyncStorage from '@react-native-async-storage/async-storage'
import { LanguagePreferenceReadError } from '@/i18n/languagePreference'
import { createPortableBackupEnvelope, type PortableDataExportPayload } from '@/modules/data-management'
import { releaseConversationStorePersistence, writeActiveConversationSelection } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { bindSettingsStorePersistence, flushPersistedSettings, releaseSettingsStorePersistence } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import { conversationStorePersistence, initializeConversationStorePersistence } from './conversationStorePersistence'
import { portableDataApplication } from './portableDataApplication'
import type { importPortableApplicationDataWithRecovery } from './portableImportRecovery'
import { clearAllData } from './portableDataReset'
import { settingsStorePersistence } from './settingsStorePersistence'

const mockLoadChat = jest.fn()
const mockClearChat = jest.fn()
const mockClearDrafts = jest.fn()
const mockLoadSettings = jest.fn()
const mockClearSettingsRecord = jest.fn()
const mockRecovery = jest.fn()
const mockSelectFile = jest.fn()
const mockExportFile = jest.fn()
const mockExportKnowledge = jest.fn()
const mockDeleteRecord = jest.fn()
const mockWriteRecord = jest.fn()
const mockReadRecord = jest.fn()
const mockRemoveRawRecords = jest.fn()
const mockClearDocuments = jest.fn()
const mockReplaceCredentials = jest.fn()
const mockClearLocalModelData = jest.fn()
const mockReport = jest.fn()
const activeSelectionKey = '@islemind/active-conversation'
const composerDraftsKey = '@islemind/composer-drafts'
const providersKey = '@islemind/providers'
const settingsKey = '@islemind/settings'
const languageSourceKey = '@islemind/language-source'
const localModelsKey = '@islemind/local-embedding-models'

jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => ({ load: mockLoadChat, clearAll: mockClearChat }) } }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: { getState: () => ({
  load: mockLoadSettings,
  clearSettingsRecord: mockClearSettingsRecord,
  clearProviderRecords: (removeRecords: (providers: readonly []) => Promise<void>) => removeRecords([]),
}) } }))
jest.mock('./portableImportRecovery', () => ({
  importPortableApplicationDataWithRecovery: async (...args: Parameters<typeof importPortableApplicationDataWithRecovery>) => {
    const [buildPlan] = args
    const result = await mockRecovery(...args)
    if (result.status === 'committed' && !await buildPlan()) throw new Error('Expected a restore plan before commit')
    return result
  },
  withSettledPortableImport: (work: () => Promise<unknown>) => work(),
}))
jest.mock('@/platform/native/expoPortableDataTransfer', () => ({ createExpoPortableDataTransferPort: () => ({
  selectJsonFile: (...args: unknown[]) => mockSelectFile(...args),
  exportJsonFile: (json: string) => mockExportFile(json),
}) }))
jest.mock('@/services/runtimeHealthLog', () => ({ logStorageOperationFailure: (...args: unknown[]) => mockReport(...args) }))
jest.mock('@/platform/storage', () => ({ createExpoSqliteDatabaseProvider: jest.fn() }))
jest.mock('@/modules/assistant-runtime', () => ({ ...jest.requireActual('@/modules/assistant-runtime'),
  createSqliteAssistantRunPersistence: () => ({ clear: jest.fn() }), createSqliteAgentDefinitionRepository: () => ({ clear: jest.fn() }),
}))
jest.mock('./applicationDataRecords', () => ({
  APPLICATION_DATA_STORAGE_KEYS: {
    ACTIVE_CONVERSATION: '@islemind/active-conversation',
    COMPOSER_DRAFTS: '@islemind/composer-drafts',
    PROVIDERS: '@islemind/providers',
    SETTINGS: settingsKey,
  },
  readApplicationDataRecord: (...args: unknown[]) => mockReadRecord(...args),
  deleteApplicationDataRecord: (...args: unknown[]) => mockDeleteRecord(...args),
  writeApplicationDataRecord: (...args: unknown[]) => mockWriteRecord(...args),
  removeRawApplicationDataRecords: (...args: unknown[]) => mockRemoveRawRecords(...args),
}))
jest.mock('./conversationPersistence', () => ({ conversationPersistence: {
  loadAll: async () => [], loadReplacementSnapshot: async () => [],
} }))
jest.mock('./knowledgePortableSnapshot', () => ({ portableKnowledgeSnapshot: {
  importSnapshot: jest.fn(),
  exportSnapshot: (...args: unknown[]) => mockExportKnowledge(...args),
} }))
jest.mock('./usageStatisticsRuntime', () => ({
  ensureLegacyUsageImported: async () => undefined,
  usagePortableSnapshotRepository: { load: async () => undefined },
  loadUsagePortableSnapshotForExport: async () => undefined,
}))
jest.mock('./documentLibrary', () => ({ documentLibrary: { clear: () => mockClearDocuments(), loadSnapshot: async () => [] } }))
jest.mock('./agentDefinitionRepository', () => ({ agentDefinitionRepository: { loadSnapshot: async () => [] } }))
jest.mock('./agentTaskScheduling', () => ({ agentTaskScheduling: {
  withSuspended: (work: () => Promise<unknown>) => work(),
  clearData: jest.fn(),
} }))
jest.mock('./tavernWorkspace', () => ({
  clearTavernSnapshot: jest.fn(),
  listTavernScopeIds: async () => [],
  exportTavernWorkspaceState: async () => ({ entries: [], activeScopeLinks: {} }),
  loadTavernRestoreSource: async () => { throw new Error('Unexpected workspace restore') },
}))
jest.mock('./conversationComposerDrafts', () => ({ clearConversationComposerDraftPersistence: () => mockClearDrafts() }))
jest.mock('./conversationSkills', () => ({ clearConversationSkillRecords: jest.fn() }))
jest.mock('./mcpCatalog', () => ({ clearMcpServerRecords: jest.fn() }))
jest.mock('./toolchainControlPlane', () => ({ clearToolchainRegistrationRecords: jest.fn() }))
jest.mock('./assistantRunGovernance', () => ({ assistantRunBudgetStore: { clear: jest.fn() } }))
jest.mock('./providerHealthRepository', () => ({ clearProviderHealthSnapshot: jest.fn() }))
jest.mock('./providerModelAvailabilityRuntime', () => ({ providerModelAvailabilityRuntime: {
  clear: async (mutation: () => Promise<void>) => mutation(),
} }))
jest.mock('./providerCompactStateRepository', () => ({ clearAllCompactStates: jest.fn() }))
jest.mock('./providerCompactUsage', () => ({ clearCompactUsageRecords: jest.fn() }))
jest.mock('./localModelRuntime', () => ({
  clearLocalEmbeddingModelData: () => mockClearLocalModelData(),
}))
jest.mock('./secureCredentialStorage', () => ({ secureKeyValueStorage: { getItem: async () => null },
  providerCredentialStorage: { replaceCredentials: (...args: unknown[]) => mockReplaceCredentials(...args) },
  clearKnownSearchSecureKeys: jest.fn(), clearKnownObservabilitySecureKeys: jest.fn(),
}))
jest.mock('@/platform/native/runtimeLog', () => ({ clearRuntimeLog: jest.fn() }))
jest.mock('@/services/apkInstallCache', () => ({ clearStagedApkDownloads: jest.fn() }))
jest.mock('@/i18n/languagePreference', () => ({
  ...jest.requireActual('@/i18n/languagePreference'),
  clearLanguagePreferenceSource: jest.fn(),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(finish => { resolve = finish })
  return { promise, resolve }
}

const emptyBackup: PortableDataExportPayload = { app: 'islemind', version: 1, exportedAt: 1, conversations: [], settings: null, providers: [] }

beforeEach(() => {
  jest.resetAllMocks()
  mockReadRecord.mockResolvedValue(null)
  mockClearDrafts.mockResolvedValue(undefined)
  mockClearSettingsRecord.mockImplementation((removeRecord: () => Promise<void>) => removeRecord())
  mockRecovery.mockResolvedValue({ status: 'committed', cancellationObserved: false })
  mockSelectFile.mockResolvedValue({ ok: true, json: JSON.stringify(emptyBackup) })
  mockExportFile.mockResolvedValue({ uri: 'file:///portable-backup.json' })
  mockExportKnowledge.mockResolvedValue({ memories: [], documents: [], chunks: [] })
  jest.mocked(AsyncStorage.getItem).mockResolvedValue(null)
})

it.each([
  { mode: 'full' },
  { mode: 'selective', categories: ['settings'] },
] as const)('does not write a $mode backup if the saved language source cannot be read', async selection => {
  jest.mocked(AsyncStorage.getItem).mockImplementation(async key => {
    if (key === languageSourceKey) throw new Error('Language preference storage unavailable')
    return null
  })

  await expect(portableDataApplication.exportToJsonFileDetailed({ selection })).rejects.toBeInstanceOf(LanguagePreferenceReadError)
  expect(AsyncStorage.getItem).toHaveBeenCalledWith(languageSourceKey)
  expect(mockExportFile).not.toHaveBeenCalled()
})

it('forwards the backup signal to knowledge and skips file transfer if the snapshot is cancelled', async () => {
  const controller = new AbortController()
  const reason = new Error('Cancelled during knowledge export')
  const snapshot = deferred<NonNullable<PortableDataExportPayload['context']>>()
  mockExportKnowledge.mockReturnValueOnce(snapshot.promise)
  const result = portableDataApplication.exportToJsonFileDetailed({
    selection: { mode: 'selective', categories: ['knowledge'] }, signal: controller.signal,
  })
  controller.abort(reason)
  snapshot.resolve({ memories: [], documents: [], chunks: [] })

  await expect(result).rejects.toBe(reason)
  expect(mockExportKnowledge).toHaveBeenCalledWith({ signal: controller.signal })
  expect(mockExportFile).not.toHaveBeenCalled()
})

it('returns both restore and delivery warnings for the same exported backup', async () => {
  const archive = { uri: 'file:///backup.json', publicUri: 'content://media/downloads/42', sharingFailed: true, importLimitExceeded: true }
  mockExportFile.mockResolvedValueOnce(archive)
  await expect(portableDataApplication.exportToJsonFileDetailed({
    selection: { mode: 'selective', categories: ['conversations'] },
  })).resolves.toMatchObject(archive)
  expect(mockExportFile).toHaveBeenCalledTimes(1)
})

it('exports selected data without reading the language source when settings were omitted', async () => {
  jest.mocked(AsyncStorage.getItem).mockRejectedValue(new Error('Language preference storage unavailable'))

  await portableDataApplication.exportToJsonFileDetailed({ selection: { mode: 'selective', categories: ['conversations'] } })

  expect(AsyncStorage.getItem).not.toHaveBeenCalledWith(languageSourceKey)
  expect(mockExportFile).toHaveBeenCalledTimes(1)
  expect(JSON.parse(mockExportFile.mock.calls[0][0]).payload).not.toHaveProperty('languagePreferenceSource')
})

it.each([
  ['user', 'user'],
  [null, 'system'],
])('exports settings with language source %s as %s', async (saved, expected) => {
  jest.mocked(AsyncStorage.getItem).mockImplementation(async key => key === languageSourceKey ? saved : null)

  await portableDataApplication.exportToJsonFileDetailed({ selection: { mode: 'selective', categories: ['settings'] } })

  expect(JSON.parse(mockExportFile.mock.calls[0][0]).payload.languagePreferenceSource).toBe(expected)
})

it('waits for the durable conversation restore without scheduling a second Chat refresh', async () => {
  const enteredRecovery = deferred<void>()
  const recovery = deferred<{ status: string; cancellationObserved: boolean }>()
  mockRecovery.mockImplementation(() => { enteredRecovery.resolve(); return recovery.promise })
  let settled = false
  const result = portableDataApplication.importFromJsonFileDetailed().finally(() => { settled = true })
  await enteredRecovery.promise
  expect(settled).toBe(false)
  recovery.resolve({ status: 'committed', cancellationObserved: false })
  expect(await result).toEqual({ ok: true, kind: 'islemind', conversations: 0 })
  expect(mockLoadChat).not.toHaveBeenCalled()
})

it('retains Chat state after a confirmed restore of settings only', async () => {
  mockSelectFile.mockResolvedValue({ ok: true, json: JSON.stringify(createPortableBackupEnvelope(emptyBackup, { mode: 'selective', categories: ['settings'] })) })
  expect(await portableDataApplication.importFromJsonFileDetailed()).toMatchObject({ ok: true })
  expect(mockLoadChat).not.toHaveBeenCalled()
})

it('reports a pending recovery as incomplete', async () => {
  mockRecovery.mockResolvedValue({ status: 'recovery_required', cancellationObserved: false })
  expect(await portableDataApplication.importFromJsonFileDetailed()).toEqual({ ok: false, kind: 'invalid', reason: 'recovery_required' })
})

it('reports a journal write interruption as a persistence failure', async () => {
  mockRecovery.mockRejectedValue(new Error('journal write interrupted'))
  expect(await portableDataApplication.importFromJsonFileDetailed()).toEqual({ ok: false, kind: 'invalid', reason: 'persistence_failed' })
})

it('preserves the existing chat projection after a completed rollback', async () => {
  mockRecovery.mockResolvedValue({ status: 'rolled_back', cancellationObserved: false })
  expect(await portableDataApplication.importFromJsonFileDetailed()).toEqual({ ok: false, kind: 'invalid', reason: 'persistence_failed' })
  expect(mockLoadChat).not.toHaveBeenCalled()
})

it('lets Chat, Composer, and Settings remove their own records without a broad reload', async () => {
  await portableDataApplication.clearAllData()
  expect(mockClearChat).toHaveBeenCalledTimes(1)
  expect(mockClearChat).toHaveBeenCalledWith('local-data-reset')
  expect(mockClearDrafts).toHaveBeenCalledTimes(1)
  expect(mockRemoveRawRecords.mock.calls[0][0]).not.toContain(activeSelectionKey)
  expect(mockRemoveRawRecords.mock.calls[0][0]).not.toContain(composerDraftsKey)
  expect(mockRemoveRawRecords.mock.calls[0][0]).not.toContain(settingsKey)
  expect(mockDeleteRecord).not.toHaveBeenCalledWith('ACTIVE_CONVERSATION')
  expect(mockDeleteRecord).not.toHaveBeenCalledWith('COMPOSER_DRAFTS')
  expect(mockDeleteRecord).toHaveBeenCalledWith('SETTINGS')
  expect(mockLoadChat).not.toHaveBeenCalled()
  expect(mockLoadSettings).not.toHaveBeenCalled()
})

it.each(['settings removed', 'settings removal rejected'] as const)('only discards old settings when their own removal succeeds: %s', async result => {
  const { useSettingsStore } = jest.requireActual<typeof import('@/store/settingsStore')>('@/store/settingsStore')
  const original = useSettingsStore.getState()
  const assistantDisplayName = 'Clearable local name'
  let storedSettings: Partial<typeof original.settings> | null = { ...original.settings, assistantDisplayName, hapticsEnabled: false }
  const removesSettings = result === 'settings removed'
  const removeSettings = () => {
    if (!removesSettings) throw new Error('settings deletion rejected')
    storedSettings = null
  }
  mockReadRecord.mockImplementation(async key => key === 'SETTINGS' ? storedSettings : null)
  mockWriteRecord.mockImplementation(async (key, value) => { if (key === 'SETTINGS') storedSettings = value })
  mockDeleteRecord.mockImplementation(async key => { if (key === 'SETTINGS') removeSettings() })
  mockClearDocuments.mockRejectedValueOnce(new Error('document storage unavailable'))
  mockClearSettingsRecord.mockImplementation(original.clearSettingsRecord)
  bindSettingsStorePersistence(settingsStorePersistence)
  try {
    await useSettingsStore.getState().load()
    await flushPersistedSettings()
    expect(useSettingsStore.getState().settings.assistantDisplayName).toBe(assistantDisplayName)

    await expect(portableDataApplication.clearAllData()).rejects.toThrow('Application data could not be cleared completely.')
    if (removesSettings) expect(storedSettings).toBeNull()

    useSettingsStore.getState().setTheme('dark')
    await flushPersistedSettings()
    expect(storedSettings).toMatchObject({ theme: 'dark', hapticsEnabled: removesSettings })
    expect(storedSettings?.assistantDisplayName).toBe(removesSettings ? undefined : assistantDisplayName)
  } finally {
    await flushPersistedSettings().catch(() => undefined)
    releaseSettingsStorePersistence(settingsStorePersistence)
    useSettingsStore.setState(original, true)
  }
})

it('drains earlier settings writes and fences stale saves and hydration across removal', async () => {
  const { useSettingsStore } = jest.requireActual<typeof import('@/store/settingsStore')>('@/store/settingsStore')
  const original = useSettingsStore.getState()
  const previousSettings = { ...original.settings, assistantDisplayName: 'Old snapshot' }
  let storedSettings: Partial<typeof original.settings> | null = previousSettings
  const firstWriteStarted = deferred<void>()
  const finishFirstWrite = deferred<void>()
  const resetScheduled = deferred<void>()
  const deletionStarted = deferred<void>()
  const finishDeletion = deferred<void>()
  const finishRead = deferred<typeof storedSettings>()

  mockReadRecord.mockImplementation(async key => key === 'SETTINGS' ? finishRead.promise : null)
  mockWriteRecord.mockImplementation(async (key, value) => {
    if (key !== 'SETTINGS') return
    firstWriteStarted.resolve()
    await finishFirstWrite.promise
    storedSettings = value
  })
  mockDeleteRecord.mockImplementation(async key => {
    if (key !== 'SETTINGS') return
    deletionStarted.resolve()
    await finishDeletion.promise
    storedSettings = null
  })
  mockClearSettingsRecord.mockImplementation((removeRecord: () => Promise<void>) => {
    resetScheduled.resolve()
    return original.clearSettingsRecord(removeRecord)
  })
  bindSettingsStorePersistence(settingsStorePersistence)
  useSettingsStore.setState({ settings: previousSettings })
  const staleLoad = original.load()
  original.setTheme('dark')
  const earlierWrite = flushPersistedSettings()
  const reset = portableDataApplication.clearAllData()
  let staleSave: Promise<unknown> | undefined
  try {
    await firstWriteStarted.promise
    await resetScheduled.promise
    expect(mockDeleteRecord).not.toHaveBeenCalledWith('SETTINGS')
    finishFirstWrite.resolve()
    await deletionStarted.promise
    staleSave = original.rememberPreferredModel('fixture', 'fixture-model').catch((error: unknown) => error)

    finishDeletion.resolve()
    await Promise.all([earlierWrite, reset])
    expect(await staleSave).toEqual(new Error('settings_save_superseded_by_clear'))
    finishRead.resolve(previousSettings)
    await staleLoad
    expect(storedSettings).toBeNull()
    expect(useSettingsStore.getState().settings.lastPreferredModel).toBeUndefined()
    expect(useSettingsStore.getState().settings.assistantDisplayName).toBeUndefined()

    original.setTheme('dark')
    await flushPersistedSettings()
    expect(storedSettings).toMatchObject({ theme: 'dark' })
    expect(storedSettings?.assistantDisplayName).toBeUndefined()
  } finally {
    finishFirstWrite.resolve()
    finishDeletion.resolve()
    finishRead.resolve(previousSettings)
    await Promise.allSettled([earlierWrite, reset, staleLoad, staleSave, flushPersistedSettings()])
    releaseSettingsStorePersistence(settingsStorePersistence)
    useSettingsStore.setState(original, true)
  }
})

it('does not start destructive participants until provider snapshot and draft deletion succeed', async () => {
  const snapshot = deferred<null>()
  const snapshotStarted = deferred<void>()
  const draftsStarted = deferred<void>()
  const finishDrafts = deferred<void>()
  const failure = new Error('draft storage unavailable')
  mockReadRecord.mockImplementationOnce(() => { snapshotStarted.resolve(); return snapshot.promise })
  mockClearDrafts.mockImplementationOnce(async () => {
    draftsStarted.resolve()
    await finishDrafts.promise
    throw failure
  })

  const result = portableDataApplication.clearAllData().catch((error: unknown) => error)
  let repeated: Promise<unknown> | undefined
  try {
    await snapshotStarted.promise
    expect(mockReadRecord).toHaveBeenCalledWith('PROVIDERS')
    expect(mockClearDrafts).not.toHaveBeenCalled()
    repeated = clearAllData().catch((error: unknown) => error)
    await Promise.resolve()
    expect(mockReadRecord).toHaveBeenCalledTimes(1)
    snapshot.resolve(null)
    await draftsStarted.promise
    expect(mockClearChat).not.toHaveBeenCalled()
    expect(mockClearDocuments).not.toHaveBeenCalled()
    expect(mockRemoveRawRecords).not.toHaveBeenCalled()
  } finally {
    snapshot.resolve(null)
    finishDrafts.resolve()
    await Promise.all([result, repeated])
  }
  expect(await result).toEqual(new Error('Application data could not be cleared completely.'))
  expect(await repeated).toBe(await result)
  expect(mockClearDrafts).toHaveBeenCalledTimes(1)
  expect(mockClearChat).not.toHaveBeenCalled()
  expect(mockClearDocuments).not.toHaveBeenCalled()
  expect(mockRemoveRawRecords).not.toHaveBeenCalled()
  expect(mockLoadSettings).not.toHaveBeenCalled()
  expect(mockReport).toHaveBeenCalledWith(expect.objectContaining({ error: failure }))
})

it('aborts without clearing drafts when the provider snapshot cannot be read', async () => {
  const failure = new Error('provider storage unavailable')
  mockReadRecord.mockRejectedValueOnce(failure)
  await expect(portableDataApplication.clearAllData()).rejects.toThrow('Application data could not be cleared completely.')
  expect(mockClearDrafts).not.toHaveBeenCalled()
  expect(mockClearChat).not.toHaveBeenCalled()
  expect(mockRemoveRawRecords).not.toHaveBeenCalled()
  expect(mockReport).toHaveBeenCalledWith(expect.objectContaining({ error: failure }))
})

it('keeps provider metadata available for retry until secure credential cleanup succeeds', async () => {
  const providers = [{ id: 'local-provider', credentialGroups: [{ id: 'work' }] }]
  let persisted: typeof providers | null = providers
  mockReadRecord.mockImplementation(async () => persisted)
  mockRemoveRawRecords.mockImplementation(async (keys: readonly string[]) => {
    if (keys.includes(providersKey)) persisted = null
  })
  mockDeleteRecord.mockImplementation(async (key: string) => {
    if (key === 'PROVIDERS') persisted = null
  })
  const cleanupStarted = deferred<void>()
  const finishCleanup = deferred<void>()
  mockReplaceCredentials.mockImplementationOnce(async () => {
    cleanupStarted.resolve()
    await finishCleanup.promise
    throw new Error('Secure storage unavailable')
  })

  const first = portableDataApplication.clearAllData().catch((error: unknown) => error)
  try {
    await cleanupStarted.promise
    expect(persisted).toEqual(providers)
    expect(mockDeleteRecord).not.toHaveBeenCalledWith('PROVIDERS')
  } finally {
    finishCleanup.resolve()
    await first
  }
  expect(await first).toEqual(new Error('Application data could not be cleared completely.'))
  expect(persisted).toEqual(providers)
  expect(mockLoadSettings).not.toHaveBeenCalled()

  await portableDataApplication.clearAllData()
  const inventory = { current: [{ providerId: 'local-provider', credentialGroupIds: ['work'] }], replacement: [] }
  expect(mockReplaceCredentials.mock.calls).toEqual([[inventory], [inventory]])
  expect(mockDeleteRecord.mock.calls.filter(([key]) => key === 'PROVIDERS')).toEqual([['PROVIDERS']])
  expect(persisted).toBeNull()
  expect(mockLoadSettings).not.toHaveBeenCalled()
})

it('delegates all local-model data to its owner and retries an unsuccessful cleanup', async () => {
  const cleanupStarted = deferred<void>()
  const finishCleanup = deferred<void>()
  const failure = new Error('Local model download directory is in use')
  mockClearLocalModelData.mockImplementationOnce(async () => {
    cleanupStarted.resolve()
    await finishCleanup.promise
    throw failure
  })

  const settled = jest.fn()
  const reset = portableDataApplication.clearAllData().then(settled, settled)
  try {
    await cleanupStarted.promise
    expect(settled).not.toHaveBeenCalled()
    expect(mockReport).not.toHaveBeenCalled()
  } finally {
    finishCleanup.resolve()
    await reset
  }
  expect(settled).toHaveBeenCalledWith(new Error('Application data could not be cleared completely.'))
  expect(mockReport).toHaveBeenCalledWith(expect.objectContaining({ error: failure }))
  expect(mockRemoveRawRecords.mock.calls[0][0]).not.toContain(localModelsKey)

  await expect(portableDataApplication.clearAllData()).resolves.toBeUndefined()
  expect(mockClearLocalModelData).toHaveBeenCalledTimes(2)
})

it.each(['sync', 'async'] as const)('reports a %s participant failure only after all cleanup settles, including on a reopened settings page', async (mode) => {
  const conversationsStarted = deferred<void>()
  const finishConversations = deferred<void>()
  const laterParticipantStarted = deferred<void>()
  const failure = new Error('saved documents could not be cleared')
  mockClearChat.mockImplementationOnce(() => { conversationsStarted.resolve(); return finishConversations.promise })
  if (mode === 'sync') mockClearDocuments.mockImplementationOnce(() => { throw failure })
  else mockClearDocuments.mockRejectedValueOnce(failure)
  const { clearTavernSnapshot } = jest.requireMock('./tavernWorkspace')
  clearTavernSnapshot.mockImplementationOnce(() => laterParticipantStarted.resolve())

  const settled = jest.fn()
  const clearing = clearAllData().then(settled, settled)
  const reopened = jest.fn()
  let repeated: Promise<unknown> | undefined
  try {
    await conversationsStarted.promise
    // A later participant must still start after a synchronous throw.
    await expect(Promise.race([laterParticipantStarted.promise.then(() => 'started'), clearing.then(() => 'finished')])).resolves.toBe('started')
    await Promise.resolve()
    expect(mockReport).not.toHaveBeenCalled()
    expect(settled).not.toHaveBeenCalled()
    repeated = portableDataApplication.clearAllData().then(reopened, reopened)
    await Promise.resolve()
    expect(mockReadRecord.mock.calls).toEqual([['PROVIDERS'], ['PROVIDERS']])
    expect(mockClearDrafts).toHaveBeenCalledTimes(1)
    expect(reopened).not.toHaveBeenCalled()
  } finally {
    finishConversations.resolve()
    await clearing
    await repeated
  }
  expect(settled).toHaveBeenCalledWith(new Error('Application data could not be cleared completely.'))
  expect(reopened).toHaveBeenCalledWith(new Error('Application data could not be cleared completely.'))
  expect(mockReport).toHaveBeenCalledTimes(1)
  expect(mockReport).toHaveBeenCalledWith(expect.objectContaining({ error: failure }))
  expect(mockLoadSettings).not.toHaveBeenCalled()
  await expect(clearAllData()).resolves.toBeUndefined()
  expect(mockClearChat).toHaveBeenCalledTimes(2)
})

it('queues physical selection removal ahead of a new choice so reset cannot erase that choice', async () => {
  initializeConversationStorePersistence()
  const clearStarted = deferred<void>()
  const finishClear = deferred<void>()
  let persisted: string | undefined = 'before-reset'
  mockDeleteRecord.mockImplementationOnce(async () => {
    clearStarted.resolve()
    await finishClear.promise
    persisted = undefined
  })
  mockWriteRecord.mockImplementationOnce(async (_key, id: string) => { persisted = id })
  try {
    const clearing = writeActiveConversationSelection(null)
    await clearStarted.promise
    const selecting = writeActiveConversationSelection('new-chat')
    const racedAhead = mockWriteRecord.mock.calls.length
    finishClear.resolve()
    await Promise.all([clearing, selecting])
    expect(racedAhead).toBe(0)
    expect(mockDeleteRecord).toHaveBeenCalledWith('ACTIVE_CONVERSATION')
    expect(mockWriteRecord.mock.calls).toEqual([['ACTIVE_CONVERSATION', 'new-chat']])
    expect(persisted).toBe('new-chat')
  } finally {
    releaseConversationStorePersistence(conversationStorePersistence)
  }
})
