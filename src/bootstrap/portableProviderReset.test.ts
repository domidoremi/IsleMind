import AsyncStorage from '@react-native-async-storage/async-storage'
import * as SecureStore from 'expo-secure-store'
import {
  beginPortableImportParticipant, completePortableImportParticipant, createPortableImportRecoveryEnvelope,
  markPortableImportParticipantPrepared, markPortableImportPrepared, requirePortableImportRollback,
} from '@/core'
import { providerCredentialStorageKey } from '@/modules/providers'
import type { ConversationComposerDraftEnvelope } from '@/modules/conversations'
import type { AIProvider } from '@/types/providerContracts'
import { bindConversationComposerDraftPersistence, notifyConversationComposerDraftReset, releaseConversationComposerDraftPersistence,
  saveDetachedConversationDraft } from '@/presentation/features/conversations/conversationComposerDraftCommand'
import { bindSettingsStorePersistence, flushPersistedSettings, releaseSettingsStorePersistence, resetPersistedSettings } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import { PortableImportRecoveryPendingError } from '@/modules/data-management'
import { PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY } from '@/platform/storage/portableImportRecoveryStore'
import { clearRuntimeLog } from '@/platform/native/runtimeLog'
import { useSettingsStore } from '@/store/settingsStore'
import { APPLICATION_DATA_STORAGE_KEYS, readApplicationDataRecord, ApplicationDataRecordPersistenceError } from './applicationDataRecords'
import { clearConversationComposerDraftPersistence } from './conversationComposerDrafts'
import { portableDataApplication } from './portableDataApplication'
import { importPortableApplicationDataWithRecovery, recoverInterruptedPortableImport, withSettledPortableImport } from './portableImportRecovery'
import { providerModelAvailabilityRuntime } from './providerModelAvailabilityRuntime'
import { providerCredentialStorage } from './secureCredentialStorage'
import { initializeSettingsStorePersistence, settingsStorePersistence } from './settingsStorePersistence'
import { agentTaskScheduling } from './agentTaskScheduling'
import { logStorageOperationFailure } from '@/services/runtimeHealthLog'
import { beginKnowledgeImport } from './knowledgeImportLifecycle'

// Keep the settings store, record ownership and secure storage real. The other
// reset participants do not need databases, filesystem access or a UI here.
jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => ({ clearAll: async () => undefined }) } }))
jest.mock('@/platform/native/expoPortableDataTransfer', () => ({ createExpoPortableDataTransferPort: () => ({}) }))
jest.mock('@/services/runtimeHealthLog', () => ({ logStorageOperationFailure: jest.fn() }))
jest.mock('./agentTaskScheduling', () => ({ agentTaskScheduling: {
  withSuspended: jest.fn(async (clear: () => Promise<void>) => clear()),
  clearData: jest.fn(async () => undefined),
} }))
jest.mock('@/platform/storage', () => ({ ...jest.requireActual('@/platform/storage'),
  createSqlitePortableImportRecoveryBlobStorage: () => undefined,
  createAsyncStoragePortableImportRecoveryStore: () =>
    jest.requireActual('@/platform/storage/portableImportRecoveryStore').createAsyncStoragePortableImportRecoveryStore({
      digest: async (text: string) => `sha256:${require('node:crypto').createHash('sha256').update(text).digest('hex')}`,
    }),
}))
jest.mock('@/modules/assistant-runtime', () => ({ ...jest.requireActual('@/modules/assistant-runtime'),
  createSqliteAssistantRunPersistence: () => ({ clear: jest.fn() }),
  createSqliteAgentDefinitionRepository: () => ({ clear: jest.fn() }),
}))
jest.mock('./portableDataPayload', () => ({ portableDataPayloadRuntime: {} }))
jest.mock('./usageStatisticsRuntime', () => ({
  ...jest.requireActual('./usageStatisticsRuntime'),
  ensureLegacyUsageImported: async () => undefined,
}))
jest.mock('./conversationPersistence', () => ({ conversationPersistence: {
  loadReplacementSnapshot: async () => [],
  readComposerDraftOwner: async () => ({ generation: '0', acceptsUnversionedPrimary: true }),
} }))
jest.mock('./knowledgeRepository', () => ({ knowledgeRepository: { loadSnapshot: async () => ({ memories: [], documents: [], chunks: [] }) } }))
jest.mock('./knowledgePortableSnapshot', () => ({ portableKnowledgeSnapshot: {
  importSnapshot: jest.fn(), prepareImportSnapshot: (snapshot: unknown) => snapshot,
} }))
jest.mock('./documentLibrary', () => ({ documentLibrary: { clear: jest.fn() } }))
jest.mock('./tavernWorkspace', () => ({
  clearTavernSnapshot: jest.fn(),
  resolvePortableTavernWorkspaceBackupId: jest.fn(async () => 'offline-workspace-backup'),
  importPortableTavernWorkspaceState: jest.fn(async () => ({ ok: true })),
  cleanupPortableTavernWorkspaceBackup: jest.fn(),
}))
jest.mock('./conversationComposerDrafts', () => ({ clearConversationComposerDraftPersistence: jest.fn() }))
jest.mock('./assistantRunGovernance', () => ({ assistantRunBudgetStore: { clear: jest.fn() } }))
jest.mock('./providerCompactStateRepository', () => ({ clearAllCompactStates: jest.fn(), invalidateAllCompactStates: jest.fn() }))
jest.mock('./localModelRuntime', () => ({ clearLocalEmbeddingModelData: jest.fn() }))
jest.mock('./toolchainControlPlane', () => ({ clearToolchainRegistrationRecords: jest.fn() }))
jest.mock('./conversationSkills', () => ({
  clearConversationSkillRecords: () => jest.requireActual('./applicationDataRecords').deleteApplicationDataRecord('SKILLS'),
}))
jest.mock('./mcpCatalog', () => ({
  clearMcpServerRecords: () => jest.requireActual('./applicationDataRecords').deleteApplicationDataRecord('MCP_SERVERS'),
}))
jest.mock('@/platform/native/runtimeLog', () => ({ clearRuntimeLog: jest.fn() }))
jest.mock('@/services/apkInstallCache', () => ({ clearStagedApkDownloads: jest.fn() }))
jest.mock('./providerModelAvailabilityRuntime', () => ({
  withProviderModelAvailabilityChanges: async (_ids: readonly string[], change: () => Promise<unknown>) => change(),
  providerModelAvailabilityRuntime: {
    clear: jest.fn(async (mutation?: () => Promise<void>) => mutation?.()),
    withAllMutation: async (change: () => Promise<unknown>) => change(),
  },
}))

function barrier() {
  let release!: () => void
  const reached = new Promise<void>(resolve => { release = resolve })
  return { reached, release }
}

const providerKey = APPLICATION_DATA_STORAGE_KEYS.PROVIDERS
const store = useSettingsStore.getState
const initialState = store()
const records = new Map<string, string>()

beforeAll(() => initializeSettingsStorePersistence())

beforeEach(() => {
  jest.mocked(agentTaskScheduling.withSuspended).mockReset().mockImplementation(clear => clear())
  jest.mocked(agentTaskScheduling.clearData).mockReset().mockResolvedValue(undefined)
  const secure = new Map<string, string>()
  records.clear()
  bindSettingsStorePersistence(settingsStorePersistence)
  jest.useFakeTimers()
  jest.mocked(AsyncStorage.getItem).mockImplementation(async key => records.get(key) ?? null)
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => { records.set(key, value) })
  jest.mocked(AsyncStorage.removeItem).mockImplementation(async key => { records.delete(key) })
  jest.mocked(AsyncStorage.multiRemove).mockImplementation(async keys => { for (const key of keys) records.delete(key) })
  jest.mocked(SecureStore.getItemAsync).mockImplementation(async key => secure.get(key) ?? null)
  jest.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => { secure.set(key, value) })
  jest.mocked(SecureStore.deleteItemAsync).mockImplementation(async key => { secure.delete(key) })
})

afterEach(() => {
  jest.useRealTimers()
  releaseSettingsStorePersistence(settingsStorePersistence)
  useSettingsStore.setState(initialState, true)
})

async function expectConnectionCleared(readCredential: () => Promise<string | null>) {
  expect({
    persisted: (await readApplicationDataRecord('PROVIDERS')) !== null,
    providers: store().providers.map(provider => provider.id),
    credentialRemains: (await readCredential()) !== null,
  }).toEqual({ persisted: false, providers: [], credentialRemains: false })
}

function restoreConnections(credentialProviders: AIProvider[] = []) {
  return importPortableApplicationDataWithRecovery(() => ({
    portableSource: 'offline-full-restore-test', selection: { mode: 'full', categories: ['providers'] }, preserveSecureState: false,
    conversations: [], settings: initialState.settings,
    providerMetadata: credentialProviders.map(provider => ({ ...provider, apiKey: '',
      credentialGroups: provider.credentialGroups?.map(group => ({ ...group, apiKey: '' })),
    })),
    credentialProviders, skills: [], mcpServers: [],
    knowledge: { memories: [], documents: [], chunks: [] }, tavernEntries: [], tavernActiveScopeLinks: {}, conversationIds: [],
  }))
}

function delimiterCollisionProviders(): AIProvider[] {
  return [['a:b', 'c'], ['a', 'b:c']].map(([id, groupId], index) => ({
    id, name: `Offline delimiter fixture ${index}`, type: 'openai-compatible', presetId: 'custom-endpoint',
    wireProtocol: 'openai-compatible', baseUrl: 'https://restore.invalid/v1', apiKey: '', enabled: false, models: [],
    credentialGroups: [{ id: groupId, label: 'Offline group', enabled: true, apiKey: `synthetic-group-${index}` }],
  }))
}

it('imports both group credentials when their identities share a delimiter encoding', async () => {
  const providers = delimiterCollisionProviders()

  await expect(restoreConnections(providers)).resolves.toMatchObject({ status: 'committed' })

  expect(store().providers.map(provider => ({ id: provider.id, groupId: provider.credentialGroups?.[0].id })))
    .toEqual([{ id: 'a:b', groupId: 'c' }, { id: 'a', groupId: 'b:c' }])
  expect(await Promise.all(providers.map(provider => providerCredentialStorage.getCredentialGroupCredential(
    provider.id, provider.credentialGroups![0].id,
  )))).toEqual(['synthetic-group-0', 'synthetic-group-1'])
  expect(records.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(false)
})

it('removes both source-only group credentials when their identities share a delimiter encoding', async () => {
  const providers = delimiterCollisionProviders()
  for (const provider of providers) {
    const group = provider.credentialGroups![0]
    await providerCredentialStorage.setCredentialGroupCredential(provider.id, group.id, group.apiKey!)
  }
  records.set(providerKey, JSON.stringify(providers.map(provider => ({ ...provider,
    credentialGroups: provider.credentialGroups?.map(group => ({ ...group, apiKey: '' })),
  }))))

  await expect(restoreConnections()).resolves.toMatchObject({ status: 'committed' })

  expect(records.get(providerKey)).toBe('[]')
  expect(store().providers).toEqual([])
  expect(await Promise.all(providers.map(provider => providerCredentialStorage.getCredentialGroupCredential(
    provider.id, provider.credentialGroups![0].id,
  )))).toEqual([null, null])
  expect(records.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(false)
})

it('rejects a new connection edit during full restore before it can leave an untracked group credential', async () => {
  const id = 'qa-connection-removed-by-restore'
  const groupId = 'qa-new-group-during-restore'
  await store().addProvider({ id, name: 'Offline restore fixture', type: 'openai-compatible',
    presetId: 'custom-endpoint', wireProtocol: 'openai-compatible', baseUrl: 'https://restore.invalid/v1',
    apiKey: 'synthetic-existing-key', enabled: false, models: [] })
  await store().flushProviderPersistence()
  await flushPersistedSettings()

  const providerReplacementStarted = barrier()
  const resumeReplacement = barrier()
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    if (key === providerKey && value === '[]') {
      providerReplacementStarted.release()
      await resumeReplacement.reached
    }
    records.set(key, value)
  })

  const importing = restoreConnections()
  let edit: Promise<void> | undefined
  let editOutcome: 'pending' | 'saved' | 'rejected' = 'pending'
  const readNewCredential = () => providerCredentialStorage.getCredentialGroupCredential(id, groupId)
  try {
    // At this point the restore has already computed its credential inventory
    // and compared the old provider metadata, but has not replaced it yet.
    await Promise.race([providerReplacementStarted.reached, importing.then(result => {
      throw new Error(`Full restore stopped before replacing providers: ${result.status}`)
    })])
    edit = store().updateProvider(id, { credentialGroups: [{
      id: groupId, label: 'Offline group', enabled: true, apiKey: 'synthetic-new-group-key',
    }] }).then(() => { editOutcome = 'saved' }, () => { editOutcome = 'rejected' })
    await jest.advanceTimersByTimeAsync(0)
    const outcomeWhileRestoring = editOutcome
    const newCredentialWhileRestoring = await readNewCredential()

    resumeReplacement.release()
    await expect(importing).resolves.toMatchObject({ status: 'committed' })
    await edit
    await store().flushProviderPersistence()
    const existingCredential = await providerCredentialStorage.getProviderCredential(id)
    expect({
      outcomeWhileRestoring, newCredentialWhileRestoring, existingCredential,
      newCredentialAfterRestore: await readNewCredential(), providerMetadata: records.get(providerKey),
    }).toEqual({
      outcomeWhileRestoring: 'rejected', newCredentialWhileRestoring: null, existingCredential: null,
      newCredentialAfterRestore: null, providerMetadata: '[]',
    })
  } finally {
    resumeReplacement.release()
    await importing.catch(() => undefined)
    await edit
  }
})

it('settles a previously accepted connection edit before taking the full restore credential inventory', async () => {
  const id = 'qa-connection-edited-before-restore'
  const groupId = 'qa-group-awaiting-metadata-persistence'
  const credential = 'synthetic-before-restore-key'
  await store().addProvider({ id, name: 'Offline pending edit fixture', type: 'openai-compatible',
    presetId: 'custom-endpoint', wireProtocol: 'openai-compatible', baseUrl: 'https://restore.invalid/v1',
    apiKey: '', enabled: false, models: [] })
  await store().flushProviderPersistence()
  await flushPersistedSettings()
  await store().updateProvider(id, { credentialGroups: [{ id: groupId, label: 'Offline group', enabled: true, apiKey: credential }] },
    { persist: 'deferred' })
  const readCredential = () => providerCredentialStorage.getCredentialGroupCredential(id, groupId)
  expect(await readCredential()).toBe(credential)

  await expect(restoreConnections()).resolves.toMatchObject({ status: 'committed' })
  await jest.runOnlyPendingTimersAsync()
  await store().flushProviderPersistence()
  expect({ credential: await readCredential(), providerMetadata: records.get(providerKey) })
    .toEqual({ credential: null, providerMetadata: '[]' })
})

it('drains a legacy connection migration even if settings hydration failed first', async () => {
  const id = 'qa-provider-migration-after-failed-load'
  const settingsKey = APPLICATION_DATA_STORAGE_KEYS.SETTINGS
  const migrationRead = barrier()
  const releaseMigration = barrier()
  records.set(providerKey, JSON.stringify([{ id, name: 'Legacy connection', type: 'openai-compatible',
    presetId: ['custom', 'openai', 'compatible'].join('-'), baseUrl: 'https://legacy.invalid/v1',
    apiKey: '', enabled: false, models: [] }]))
  await providerCredentialStorage.setProviderCredential(id, 'synthetic-failed-load-fixture')
  let failSettingsRead = true
  let pauseProviderRead = true
  jest.mocked(AsyncStorage.getItem).mockImplementation(async key => {
    if (key === settingsKey && failSettingsRead) {
      failSettingsRead = false
      throw new Error('Settings read failed during startup')
    }
    const value = records.get(key) ?? null
    if (key === providerKey && pauseProviderRead) {
      pauseProviderRead = false
      migrationRead.release()
      await releaseMigration.reached
    }
    return value
  })
  const writeEnvelope = jest.fn()
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    if (key === PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY) writeEnvelope()
    records.set(key, value)
  })

  let importing: ReturnType<typeof restoreConnections> | undefined
  try {
    await expect(store().load()).rejects.toBeInstanceOf(ApplicationDataRecordPersistenceError)
    await migrationRead.reached
    importing = restoreConnections()
    await jest.advanceTimersByTimeAsync(0)
    const startedWhileMigrationWasPending = writeEnvelope.mock.calls.length > 0

    releaseMigration.release()
    await expect(importing).resolves.toMatchObject({ status: 'committed' })
    expect({
      startedWhileMigrationWasPending,
      providerMetadata: records.get(providerKey),
      providers: store().providers.map(provider => provider.id),
      credential: await providerCredentialStorage.getProviderCredential(id),
    }).toEqual({ startedWhileMigrationWasPending: false, providerMetadata: '[]', providers: [], credential: null })
  } finally {
    releaseMigration.release()
    await importing?.catch(() => undefined)
  }
})

it('waits for an earlier language source save before starting durable restore work', async () => {
  const languageSourceKey = '@islemind/language-source'
  const sourceWriteStarted = barrier()
  const resumeSourceWrite = barrier()
  const writeEnvelope = jest.fn()
  const persistedSources: string[] = []
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    if (key === languageSourceKey && value === 'user') {
      sourceWriteStarted.release()
      await resumeSourceWrite.reached
    }
    if (key === PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY) writeEnvelope()
    if (key === languageSourceKey) persistedSources.push(value)
    records.set(key, value)
  })

  const saving = store().setLanguage('en')
  let importing: ReturnType<typeof importPortableApplicationDataWithRecovery> | undefined
  try {
    await Promise.race([sourceWriteStarted.reached, saving.then(() => {
      throw new Error('Language edit finished without saving its source')
    })])
    await flushPersistedSettings()
    expect(await readApplicationDataRecord('SETTINGS')).toMatchObject({ language: 'en' })

    importing = importPortableApplicationDataWithRecovery(() => ({
      portableSource: 'offline-language-restore-test', selection: { mode: 'selective', categories: ['settings'] }, preserveSecureState: true,
      conversations: [], settings: { ...initialState.settings, language: 'ja' }, languagePreferenceSource: 'system',
      providerMetadata: [], credentialProviders: [], skills: [], mcpServers: [], knowledge: {},
      tavernEntries: [], tavernActiveScopeLinks: {}, conversationIds: [],
    }))
    await jest.advanceTimersByTimeAsync(0)
    expect(writeEnvelope).not.toHaveBeenCalled()

    resumeSourceWrite.release()
    await saving
    await expect(importing).resolves.toMatchObject({ status: 'committed' })
    expect(persistedSources).toEqual(['user', 'system'])
    expect(records.get(languageSourceKey)).toBe('system')
    expect(await readApplicationDataRecord('SETTINGS')).toMatchObject({ language: 'ja' })
  } finally {
    resumeSourceWrite.release()
    await Promise.allSettled([saving, importing])
  }
})

it('does not restore a connection or its new group credential after a late metadata write', async () => {
  const writeStarted = barrier()
  const releaseWrite = barrier()
  let pauseProviderWrite = false
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    if (key === providerKey && pauseProviderWrite) {
      pauseProviderWrite = false
      writeStarted.release()
      await releaseWrite.reached
    }
    records.set(key, value)
  })

  const id = 'qa-provider-reset-race'
  const groupId = 'qa-new-credential-group'
  const credential = 'synthetic-provider-reset-fixture'
  try {
    await store().addProvider({ id, name: 'Offline reset fixture', type: 'openai-compatible',
      presetId: 'custom-endpoint', wireProtocol: 'openai-compatible', baseUrl: 'https://reset.invalid/v1',
      apiKey: '', enabled: false, models: [] })
    await store().flushProviderPersistence()
    pauseProviderWrite = true
    await store().updateProvider(id, { credentialGroups: [{ id: groupId, label: 'Offline group', enabled: true, apiKey: credential }] })
    await writeStarted.reached
    expect(await providerCredentialStorage.getCredentialGroupCredential(id, groupId)).toBe(credential)
    expect(records.get(providerKey)).not.toContain(groupId)

    const clearing = portableDataApplication.clearAllData()
    void clearing.catch(() => undefined)
    // Deliver all runnable reset work while the old write is blocked. A reset
    // that fences writes may still be waiting for the barrier below.
    await jest.advanceTimersByTimeAsync(0)
    releaseWrite.release()
    await clearing
    await store().flushProviderPersistence()
    await store().load()

    await expectConnectionCleared(() => providerCredentialStorage.getCredentialGroupCredential(id, groupId))
  } finally {
    releaseWrite.release()
  }
})

it('does not restore a legacy connection when a previously started load writes its migration', async () => {
  const readStarted = barrier()
  const releaseRead = barrier()
  const id = 'qa-provider-legacy-migration'
  const legacyPresetId = ['custom', 'openai', 'compatible'].join('-')
  records.set(providerKey, JSON.stringify([{ id, name: 'Legacy offline fixture', type: 'openai-compatible',
    presetId: legacyPresetId, baseUrl: 'https://legacy.invalid/v1', apiKey: '', enabled: false, models: [] }]))
  await providerCredentialStorage.setProviderCredential(id, 'synthetic-legacy-provider-fixture')
  let pauseProviderRead = true
  jest.mocked(AsyncStorage.getItem).mockImplementation(async key => {
    const value = records.get(key) ?? null
    if (key === providerKey && pauseProviderRead) {
      pauseProviderRead = false
      readStarted.release()
      await releaseRead.reached
    }
    return value
  })
  const loading = store().load()
  void loading.catch(() => undefined)
  try {
    await readStarted.reached
    const clearing = portableDataApplication.clearAllData()
    void clearing.catch(() => undefined)
    // The old load already owns the legacy bytes. Let reset advance before its
    // read completes so the migration must obey the same ordering as writes.
    await jest.advanceTimersByTimeAsync(0)
    releaseRead.release()
    await Promise.all([loading, clearing])

    await expectConnectionCleared(() => providerCredentialStorage.getProviderCredential(id))
  } finally {
    releaseRead.release()
  }
})

it('keeps the connection and credential available for retry if clearing model evidence fails', async () => {
  const id = 'qa-provider-evidence-reset-failure'
  const credential = 'synthetic-evidence-reset-fixture'
  const readCredential = () => providerCredentialStorage.getProviderCredential(id)
  await store().addProvider({ id, name: 'Offline evidence fixture', type: 'openai-compatible',
    presetId: 'custom-endpoint', wireProtocol: 'openai-compatible', baseUrl: 'https://reset.invalid/v1',
    apiKey: credential, enabled: false, models: [] })
  await store().flushProviderPersistence()
  jest.mocked(providerModelAvailabilityRuntime.clear).mockRejectedValueOnce(new Error('Model evidence storage unavailable'))

  await expect(portableDataApplication.clearAllData()).rejects.toThrow('Application data could not be cleared completely.')
  expect(await readCredential()).toBe(credential)
  expect(records.get(providerKey)).toContain(id)
  expect(store().providers.map(provider => provider.id)).toContain(id)

  await portableDataApplication.clearAllData()
  await expectConnectionCleared(readCredential)
})

it('releases knowledge and portable import guards while reset failure diagnostics remain pending', async () => {
  const id = 'qa-reset-diagnostics-pending'
  const credential = 'synthetic-reset-diagnostics-fixture'
  const readCredential = () => providerCredentialStorage.getProviderCredential(id)
  await store().addProvider({ id, name: 'Offline reset diagnostics fixture', type: 'openai-compatible',
    presetId: 'custom-endpoint', wireProtocol: 'openai-compatible', baseUrl: 'https://reset.invalid/v1',
    apiKey: credential, enabled: false, models: [] })
  await store().flushProviderPersistence()
  const reporting = barrier(), diagnostics = barrier()
  jest.mocked(providerModelAvailabilityRuntime.clear).mockRejectedValueOnce(new Error('Model evidence storage unavailable'))
  jest.mocked(logStorageOperationFailure).mockImplementationOnce(async () => {
    reporting.release()
    await diagnostics.reached
  })
  const outcomes: unknown[] = []
  const clearing = portableDataApplication.clearAllData().catch(error => { outcomes.push(error) })
  try {
    await reporting.reached
    await jest.advanceTimersByTimeAsync(0)
    expect(outcomes).toEqual([new Error('Application data could not be cleared completely.')])
    expect(await readCredential()).toBe(credential)
    expect(store().providers.map(provider => provider.id)).toContain(id)
    const importLifetime = beginKnowledgeImport(new AbortController().signal)
    try { expect(importLifetime.signal.aborted).toBe(false) } finally { importLifetime.close() }
    await expect(withSettledPortableImport(async () => 'available')).resolves.toBe('available')

    await portableDataApplication.clearAllData()
    await expectConnectionCleared(readCredential)
  } finally {
    diagnostics.release()
    await clearing
  }
})

it('waits for scheduling suspension before starting any destructive reset participant', async () => {
  const reached = barrier(), release = barrier()
  jest.mocked(agentTaskScheduling.withSuspended).mockImplementationOnce(async clear => {
    reached.release()
    await release.reached
    return clear()
  })
  jest.mocked(AsyncStorage.multiRemove).mockClear()
  jest.mocked(clearConversationComposerDraftPersistence).mockClear()
  const clearing = portableDataApplication.clearAllData()
  await reached.reached
  try {
    expect(agentTaskScheduling.clearData).not.toHaveBeenCalled()
    expect(AsyncStorage.multiRemove).not.toHaveBeenCalled()
    expect(clearConversationComposerDraftPersistence).not.toHaveBeenCalled()
  } finally { release.release() }
  await clearing
  expect(agentTaskScheduling.clearData).toHaveBeenCalledTimes(1)
})

it('a failed scheduling drain prevents all destructive participants and leaves reset retry available', async () => {
  const error = new Error('Synthetic scheduling worker has not settled')
  jest.mocked(agentTaskScheduling.withSuspended).mockRejectedValueOnce(error)
  jest.mocked(AsyncStorage.multiRemove).mockClear()
  jest.mocked(clearConversationComposerDraftPersistence).mockClear()
  await expect(portableDataApplication.clearAllData()).rejects.toBe(error)
  expect(agentTaskScheduling.clearData).not.toHaveBeenCalled()
  expect(AsyncStorage.multiRemove).not.toHaveBeenCalled()
  expect(clearConversationComposerDraftPersistence).not.toHaveBeenCalled()
  await expect(portableDataApplication.clearAllData()).resolves.toBeUndefined()
  expect(agentTaskScheduling.clearData).toHaveBeenCalledTimes(1)
})

it('reports a runtime log clear failure during data reset and allows retry', async () => {
  jest.mocked(clearRuntimeLog).mockRejectedValueOnce(new Error('Synthetic log deletion failure'))

  await expect(portableDataApplication.clearAllData()).rejects.toThrow('Application data could not be cleared completely.')
  await expect(portableDataApplication.clearAllData()).resolves.toBeUndefined()
})

it('retains a committed import until runtime log cleanup succeeds', async () => {
  const providers = delimiterCollisionProviders()
  const journalKey = PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY
  jest.mocked(clearRuntimeLog).mockRejectedValueOnce(new Error('Synthetic log deletion failure'))

  try {
    await expect(restoreConnections(providers)).resolves.toMatchObject({ status: 'recovery_required' })
    expect(JSON.parse(records.get(journalKey)!)).toMatchObject({ phase: 'committed' })
    expect(JSON.parse(records.get(providerKey)!)).toMatchObject(providers.map(provider => ({ id: provider.id })))
    const committedProviders = records.get(providerKey)
    const committedJournal = records.get(journalKey)

    jest.mocked(clearRuntimeLog).mockRejectedValueOnce(new Error('Synthetic repeated log deletion failure'))
    await expect(recoverInterruptedPortableImport()).resolves.toMatchObject({ status: 'recovery_required' })
    expect(records.get(journalKey)).toBe(committedJournal)
    expect(records.get(providerKey)).toBe(committedProviders)

    await expect(recoverInterruptedPortableImport()).resolves.toMatchObject({ status: 'committed' })
    expect(records.has(journalKey)).toBe(false)
    expect(records.get(providerKey)).toBe(committedProviders)
    expect(store().providers.map(provider => provider.id)).toEqual(providers.map(provider => provider.id))
  } finally {
    jest.mocked(clearRuntimeLog).mockReset().mockResolvedValue(undefined)
    if (records.has(journalKey)) await recoverInterruptedPortableImport()
  }
})

it('leaves settings, credentials, and the recovery record untouched until an interrupted restore is rolled back', async () => {
  const settingsKey = APPLICATION_DATA_STORAGE_KEYS.SETTINGS
  const envelopeKey = PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY
  const original = JSON.stringify({ language: 'ja', assistantDisplayName: 'Before import' })
  const incoming = { ...initialState.settings, language: 'en' as const, assistantDisplayName: 'Incoming backup' }
  const credential = () => providerCredentialStorage.getProviderCredential('qa-settings-reset')
  await store().addProvider({ id: 'qa-settings-reset', name: 'Offline connection', type: 'openai-compatible',
    presetId: 'custom-endpoint', wireProtocol: 'openai-compatible', baseUrl: 'https://reset.invalid/v1',
    apiKey: 'synthetic-settings-reset-fixture', enabled: false, models: [] })
  await store().flushProviderPersistence()
  records.set(settingsKey, original)

  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    if (key === settingsKey && value === original) throw new Error('Settings rollback interrupted')
    if (key === envelopeKey) {
      const envelope = JSON.parse(value)
      if (envelope.phase === 'applying' && envelope.appliedParticipantCount === 2) throw new Error('Import storage interrupted')
    }
    records.set(key, value)
  })
  expect(await importPortableApplicationDataWithRecovery(() => ({
    portableSource: 'offline-reset-test', selection: { mode: 'selective', categories: ['settings'] }, preserveSecureState: true,
    conversations: [], settings: incoming, providerMetadata: [], credentialProviders: [], skills: [], mcpServers: [], knowledge: {},
    tavernEntries: [], tavernActiveScopeLinks: {}, conversationIds: [],
  }))).toMatchObject({ status: 'recovery_required' })
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => { records.set(key, value) })

  const envelope = records.get(envelopeKey)
  expect(envelope).toBeDefined()
  expect(records.get(settingsKey)).toBe(JSON.stringify(incoming))
  await expect(resetPersistedSettings(new AbortController().signal)).rejects.toBeInstanceOf(PortableImportRecoveryPendingError)
  expect(records.get(envelopeKey)).toBe(envelope)
  expect(records.get(settingsKey)).toBe(JSON.stringify(incoming))
  expect(await credential()).toBe('synthetic-settings-reset-fixture')

  expect(await recoverInterruptedPortableImport()).toMatchObject({ status: 'restored' })
  expect(records.get(settingsKey)).toBe(original)
  await resetPersistedSettings(new AbortController().signal)
  expect(records.get(settingsKey)).not.toBe(original)
  expect(await credential()).toBeNull()
  expect(await recoverInterruptedPortableImport()).toEqual({ status: 'none' })
})

it('does not apply a settings reset abandoned while waiting for the recovery lock', async () => {
  const holderEntered = barrier()
  const releaseHolder = barrier()
  const holder = withSettledPortableImport(async () => {
    holderEntered.release()
    await releaseHolder.reached
  })
  const settingsKey = APPLICATION_DATA_STORAGE_KEYS.SETTINGS
  const saved = JSON.stringify({ language: 'ja', assistantDisplayName: 'Keep this setting' })
  records.set(settingsKey, saved)
  try {
    await holderEntered.reached
    const controller = new AbortController()
    const resetting = resetPersistedSettings(controller.signal)
    void resetting.catch(() => undefined)
    await jest.advanceTimersByTimeAsync(0)
    expect(records.get(settingsKey)).toBe(saved)
    controller.abort()
    releaseHolder.release()
    await resetting
    expect(records.get(settingsKey)).toBe(saved)
  } finally {
    releaseHolder.release()
    await holder
  }
})

it('deletes credentials for a durable connection that has not reached the settings projection', async () => {
  const id = 'qa-just-restored-connection'
  const groupId = 'qa-just-restored-group'
  records.set(providerKey, JSON.stringify([{ id, name: 'Restored connection', type: 'openai-compatible',
    presetId: 'custom-endpoint', wireProtocol: 'openai-compatible', baseUrl: 'https://reset.invalid/v1',
    apiKey: '', enabled: false, models: [], credentialGroups: [{ id: groupId, label: 'Restored group', enabled: true, apiKey: '' }],
  }]))
  await providerCredentialStorage.setProviderCredential(id, 'synthetic-restored-provider-fixture')
  await providerCredentialStorage.setCredentialGroupCredential(id, groupId, 'synthetic-restored-group-fixture')
  expect(store().providers).toEqual([])

  await resetPersistedSettings(new AbortController().signal)

  expect(records.get(providerKey)).toBe('[]')
  expect(await providerCredentialStorage.getProviderCredential(id)).toBeNull()
  expect(await providerCredentialStorage.getCredentialGroupCredential(id, groupId)).toBeNull()
})

it('discards settings and connections read before reset even when hydration finishes afterward', async () => {
  const languageSourceKey = '@islemind/language-source'
  const settingsKey = APPLICATION_DATA_STORAGE_KEYS.SETTINGS
  const id = 'qa-connection-before-settings-reset'
  records.set(settingsKey, JSON.stringify({ language: 'ja', assistantDisplayName: 'Old assistant' }))
  records.set(providerKey, JSON.stringify([{ id, name: 'Old connection', type: 'openai-compatible',
    presetId: 'custom-endpoint', wireProtocol: 'openai-compatible', baseUrl: 'https://reset.invalid/v1',
    apiKey: '', enabled: false, models: [],
  }]))
  records.set(languageSourceKey, 'user')
  const languageReadStarted = barrier()
  const resumeLanguageRead = barrier()
  jest.mocked(AsyncStorage.getItem).mockImplementation(async key => {
    const value = records.get(key) ?? null
    if (key === languageSourceKey && value === 'user') {
      languageReadStarted.release()
      await resumeLanguageRead.reached
    }
    return value
  })

  const loading = store().load()
  void loading.catch(() => undefined)
  try {
    await languageReadStarted.reached
    await jest.advanceTimersByTimeAsync(0)
    await resetPersistedSettings(new AbortController().signal)
    expect(store().settings.assistantDisplayName).not.toBe('Old assistant')
    expect(store().providers).toEqual([])

    resumeLanguageRead.release()
    await loading
    await store().flushProviderPersistence()
    await flushPersistedSettings()
    expect(store().settings.assistantDisplayName).not.toBe('Old assistant')
    expect(store().providers).toEqual([])
    expect(records.get(settingsKey)).not.toContain('Old assistant')
    expect(records.get(providerKey)).toBe('[]')

    const resetSettings = JSON.parse(records.get(settingsKey)!)
    records.set(settingsKey, JSON.stringify({ ...resetSettings, assistantDisplayName: 'Post-reset assistant' }))
    await store().load()
    expect(store().settings.assistantDisplayName).toBe('Post-reset assistant')
  } finally {
    resumeLanguageRead.release()
    await loading.catch(() => undefined)
  }
})

it('keeps the recovery lock through the remaining reset writes after one write fails', async () => {
  const providerWriteStarted = barrier()
  const releaseProviderWrite = barrier()
  const settingsKey = APPLICATION_DATA_STORAGE_KEYS.SETTINGS
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
    if (key === settingsKey) throw new Error('Settings write failed')
    if (key === providerKey) {
      providerWriteStarted.release()
      await releaseProviderWrite.reached
    }
    records.set(key, value)
  })
  const resetting = resetPersistedSettings(new AbortController().signal)
  void resetting.catch(() => undefined)
  try {
    await providerWriteStarted.reached
    const readAfterReset = jest.fn(async () => records.get(providerKey))
    const following = withSettledPortableImport(readAfterReset)
    void following.catch(() => undefined)
    await jest.advanceTimersByTimeAsync(0)
    expect(readAfterReset).not.toHaveBeenCalled()

    releaseProviderWrite.release()
    await expect(resetting).rejects.toBeInstanceOf(ApplicationDataRecordPersistenceError)
    await expect(following).resolves.toBe('[]')
  } finally {
    releaseProviderWrite.release()
    await resetting.catch(() => undefined)
  }
})

it('settles detached drafts after a failed clear before entering the next portable operation', async () => {
  const actual = jest.requireActual<typeof import('./conversationComposerDrafts')>('./conversationComposerDrafts')
  const owner = actual.conversationComposerDraftPersistence
  const draftKey = APPLICATION_DATA_STORAGE_KEYS.COMPOSER_DRAFTS
  const first = 'first-detached-draft', second = 'second-detached-draft'
  const removeStarted = barrier(), finishRemove = barrier(), writeStarted = barrier(), finishWrite = barrier()
  await owner.save(first, 'Old first text')
  await owner.save(second, 'Old second text')
  const bases = [await owner.load(first), await owner.load(second)]
  bindConversationComposerDraftPersistence(owner)
  jest.mocked(clearConversationComposerDraftPersistence).mockImplementationOnce(actual.clearConversationComposerDraftPersistence)
  jest.mocked(AsyncStorage.removeItem).mockImplementationOnce(async (key) => {
    expect(key).toBe(draftKey)
    removeStarted.release()
    await finishRemove.reached
    throw new Error('Could not remove the draft record')
  })
  jest.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
    expect(key).toBe(draftKey)
    writeStarted.release()
    await finishWrite.reached
    records.set(key, value)
  })
  const resetting = portableDataApplication.clearAllData()
  const observed = resetting.catch((error: unknown) => error)
  let following: Promise<ConversationComposerDraftEnvelope | null> | undefined
  try {
    await removeStarted.reached
    await saveDetachedConversationDraft(first, { content: 'New first text', attachments: [], base: bases[0]! })
    finishRemove.release()
    await writeStarted.reached
    await saveDetachedConversationDraft(second, { content: 'New second text', attachments: [], base: bases[1]! })

    const readAfterClear = jest.fn(() => readApplicationDataRecord<ConversationComposerDraftEnvelope>('COMPOSER_DRAFTS'))
    following = withSettledPortableImport(readAfterClear)
    await jest.advanceTimersByTimeAsync(0)
    expect(readAfterClear).not.toHaveBeenCalled()
    finishWrite.release()
    expect(await observed).toMatchObject({ message: 'Application data could not be cleared completely.' })
    const snapshot = await following
    expect(Object.fromEntries(snapshot!.drafts.map(({ key, content }) => [key, content]))).toEqual({
      [first]: 'New first text', [second]: 'New second text',
    })
  } finally {
    finishRemove.release()
    finishWrite.release()
    await observed
    await following?.catch(() => undefined)
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(owner)
  }
})

const settingsKey = APPLICATION_DATA_STORAGE_KEYS.SETTINGS
const languageSourceKey = '@islemind/language-source'
it.each([
  ['settings record', settingsKey],
  ['language source', languageSourceKey],
])('retries a failed settings refresh after a committed restore without replaying it: %s', async (_record, readFaultKey) => {
  const envelopeKey = PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY
  const providerId = 'qa-settings-refresh-connection'
  await store().addProvider({ id: providerId, name: 'Offline refresh fixture', type: 'openai-compatible',
    presetId: 'custom-endpoint', wireProtocol: 'openai-compatible', baseUrl: 'https://refresh.invalid/v1',
    apiKey: 'synthetic-refresh-key', enabled: false, models: [] })
  await store().flushProviderPersistence()
  await flushPersistedSettings()
  const before = { ...store().settings, language: 'en' as const, assistantDisplayName: 'Before restore' }
  const incoming = { ...before, language: 'ja' as const, assistantDisplayName: 'Imported assistant' }
  const incomingBytes = JSON.stringify(incoming)
  records.set(settingsKey, JSON.stringify(before))
  records.set(languageSourceKey, 'system')
  useSettingsStore.setState({ settings: before })

  let committedJournalRemoved = false
  let failRefresh = true
  const readAfterCommit = jest.fn()
  const writeRecord = jest.fn((key: string, value: string) => { records.set(key, value) })
  const removeRecord = jest.fn((key: string) => {
    if (key === envelopeKey && JSON.parse(records.get(key) ?? '{}').phase === 'committed') committedJournalRemoved = true
    records.delete(key)
  })
  jest.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => { writeRecord(key, value) })
  jest.mocked(AsyncStorage.removeItem).mockImplementation(async key => { removeRecord(key) })
  jest.mocked(AsyncStorage.getItem).mockImplementation(async key => {
    if (key === readFaultKey && committedJournalRemoved) {
      readAfterCommit()
      if (failRefresh) throw new Error('Offline settings read interrupted after commit')
    }
    return records.get(key) ?? null
  })

  try {
    await expect(importPortableApplicationDataWithRecovery(() => ({
      portableSource: 'offline-settings-refresh-test', selection: { mode: 'selective', categories: ['settings'] }, preserveSecureState: true,
      conversations: [], settings: incoming, languagePreferenceSource: 'user', providerMetadata: [], credentialProviders: [], skills: [], mcpServers: [], knowledge: {},
      tavernEntries: [], tavernActiveScopeLinks: {}, conversationIds: [],
    }))).resolves.toMatchObject({ status: 'committed', settingsRefreshPending: true })
    expect(readAfterCommit).toHaveBeenCalledTimes(1)
    expect(records.has(envelopeKey)).toBe(false)
    expect(records.get(settingsKey)).toBe(incomingBytes)
    expect(records.get(languageSourceKey)).toBe('user')
    expect(store().settings).toMatchObject({ assistantDisplayName: before.assistantDisplayName, language: 'en' })
    writeRecord.mockClear()
    removeRecord.mockClear()
    await expect(store().updateSettings({ assistantDisplayName: 'Blocked edit' })).rejects.toThrow()
    await expect(store().hydrateProviderKey(providerId)).rejects.toBeInstanceOf(PortableImportRecoveryPendingError)

    await expect(recoverInterruptedPortableImport()).resolves.toMatchObject({ status: 'none', settingsRefreshPending: true })
    expect(readAfterCommit).toHaveBeenCalledTimes(2)
    await expect(store().updateSettings({ assistantDisplayName: 'Still blocked' })).rejects.toThrow()
    expect(records.get(settingsKey)).toBe(incomingBytes)
    expect(records.get(languageSourceKey)).toBe('user')

    failRefresh = false
    const retry = await recoverInterruptedPortableImport()
    expect(retry.status).toBe('none')
    expect(retry).not.toMatchObject({ settingsRefreshPending: true })
    expect(readAfterCommit).toHaveBeenCalledTimes(3)
    expect(store().settings).toMatchObject({ assistantDisplayName: incoming.assistantDisplayName, language: 'ja' })
    expect(records.get(settingsKey)).toBe(incomingBytes)
    expect(records.has(envelopeKey)).toBe(false)
    expect(writeRecord).not.toHaveBeenCalled()
    expect(removeRecord).not.toHaveBeenCalled()

    await expect(store().hydrateProviderKey(providerId)).resolves.toMatchObject({ id: providerId })
    await store().updateSettings({ assistantDisplayName: 'Saved after refresh' })
    expect(await readApplicationDataRecord('SETTINGS')).toMatchObject({ assistantDisplayName: 'Saved after refresh', language: 'ja' })
    expect(records.get(languageSourceKey)).toBe('user')
  } finally {
    failRefresh = false
    await recoverInterruptedPortableImport()
  }
})

async function seedInterruptedLegacyCredentialImport(sourceId: string, secureProviderId = sourceId) {
  const { createAsyncStoragePortableImportRecoveryStore } = jest.requireActual<typeof import('@/platform/storage/portableImportRecoveryStore')>('@/platform/storage/portableImportRecoveryStore')
  const recovery = createAsyncStoragePortableImportRecoveryStore({
    storage: {
      getItem: async key => records.get(key) ?? null,
      setItem: async (key, value) => { records.set(key, value) },
      removeItem: async key => { records.delete(key) },
    },
    digest: async text => `sha256:${require('node:crypto').createHash('sha256').update(text).digest('hex')}`,
  })
  const sourceProvider: AIProvider = { id: sourceId, name: 'Synthetic legacy connection', type: 'openai-compatible',
    presetId: 'custom-endpoint', wireProtocol: 'openai-compatible', baseUrl: 'https://legacy.invalid/v1',
    apiKey: '', enabled: false, models: [] }
  const source = JSON.stringify([sourceProvider])
  // The live metadata may already be the imported target. It cannot supply
  // ownership evidence for a legacy credential migration.
  const targetProviders = [{ ...sourceProvider, id: 'tavily', baseUrl: 'https://imported.invalid/v1' }]
  const target = JSON.stringify(targetProviders)
  records.set(providerKey, target)
  useSettingsStore.setState({ providers: targetProviders })
  const operationId = 'synthetic-legacy-credential-recovery'
  const sourceRef = `islemind.recovery.portable-import.v1.${operationId}.0.source`
  const targetRef = `islemind.recovery.portable-import.v1.${operationId}.0.target`
  const sourceRaw = 'islemind.portable-import-secret.v1:value:synthetic-legacy-secret'
  const targetRaw = 'islemind.portable-import-secret.v1:null'
  await SecureStore.setItemAsync(sourceRef, sourceRaw)
  await SecureStore.setItemAsync(targetRef, targetRaw)
  await SecureStore.setItemAsync(`islemind.key.${sourceId.replace(/[^a-zA-Z0-9._-]/g, '_')}`, 'synthetic-legacy-secret')
  await SecureStore.setItemAsync('islemind.key.tavily', 'synthetic-search-secret')
  const backups: Array<readonly [string, unknown]> = [
    ['workspaces', { schema: 'islemind.portable-import-workspaces.v1', operationId, selected: false,
      backupId: '', entries: [], activeScopeLinks: {}, conversationIds: [] }],
    ['application_records', { schema: 'islemind.portable-import-application-records.v1', operationId,
      records: [settingsKey, providerKey, APPLICATION_DATA_STORAGE_KEYS.SKILLS, APPLICATION_DATA_STORAGE_KEYS.MCP_SERVERS,
        languageSourceKey].map(key => ({ key, source: key === providerKey ? source : records.get(key) ?? null,
        target: key === providerKey ? target : records.get(key) ?? null })) }],
    ['conversations', { schema: 'islemind.portable-import-conversations.v1', operationId, source: [], target: [] }],
    ['secure_state', { schema: 'islemind.portable-import-secure-manifest.v1', operationId, items: [{
      kind: 'provider', providerId: secureProviderId, sourceRef, targetRef,
      sourceDigest: await recovery.digest(sourceRaw), targetDigest: await recovery.digest(targetRaw),
    }] }],
    ['knowledge', { schema: 'islemind.portable-import-knowledge.v1', operationId,
      source: { memories: [], documents: [], chunks: [] }, target: { memories: [], documents: [], chunks: [] } }],
  ]
  let envelope = createPortableImportRecoveryEnvelope({ operationId, sourceDigest: await recovery.digest('synthetic-import'),
    participants: backups.map(([id]) => id), now: 1 })
  for (const [id, backup] of backups) {
    const raw = JSON.stringify(backup)
    await recovery.createBlob(operationId, id, raw)
    envelope = markPortableImportParticipantPrepared(envelope, id, await recovery.digest(raw), 1)
  }
  envelope = markPortableImportPrepared(envelope, 1)
  for (let index = 0; index <= 3; index++) {
    envelope = beginPortableImportParticipant(envelope, index, 1)
    if (index < 3) envelope = completePortableImportParticipant(envelope, index, 1)
  }
  envelope = requirePortableImportRollback(envelope, 3, 1)
  await recovery.writeEnvelope(envelope, null)
}

it('recovers a legacy journal using the verified source connection inventory before imported metadata', async () => {
  const sourceId = 'legacy-safe-provider'
  await seedInterruptedLegacyCredentialImport(sourceId)
  try {
    await expect(recoverInterruptedPortableImport()).resolves.toMatchObject({ status: 'restored' })
    expect(await providerCredentialStorage.getProviderCredential(sourceId)).toBe('synthetic-legacy-secret')
    expect(await providerCredentialStorage.getProviderCredential('tavily')).toBeNull()
    expect(await SecureStore.getItemAsync('islemind.key.tavily')).toBe('synthetic-search-secret')
    expect(store().providers.map(provider => provider.id)).toEqual([sourceId])
    expect(records.has(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(false)
  } finally {
    records.delete(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)
    await recoverInterruptedPortableImport()
  }
})

it.each([
  ['legacy-safe-provider', 'tavily'],
  ['legacy/provider', 'legacy/provider'],
])('preserves an ambiguous legacy journal without writing any v2 credential: %s / %s', async (sourceId, secureProviderId) => {
  await seedInterruptedLegacyCredentialImport(sourceId, secureProviderId)
  const journal = records.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)
  try {
    await expect(recoverInterruptedPortableImport()).rejects.toMatchObject({ code: 'legacy_recovery_required' })
    expect(records.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(journal)
    expect(await SecureStore.getItemAsync(providerCredentialStorageKey(sourceId))).toBeNull()
    expect(await SecureStore.getItemAsync(providerCredentialStorageKey(secureProviderId))).toBeNull()
    expect(await SecureStore.getItemAsync('islemind.credentials.v2.migration')).toBeNull()
    const readsBeforeHydration = jest.mocked(SecureStore.getItemAsync).mock.calls.length
    // Missing catalog identities return null without a credential read. The
    // imported identity present in the live projection must remain blocked.
    await expect(store().hydrateProviderKey(sourceId)).resolves.toBeNull()
    await expect(store().hydrateProviderKey('tavily')).rejects.toBeInstanceOf(PortableImportRecoveryPendingError)
    expect(SecureStore.getItemAsync).toHaveBeenCalledTimes(readsBeforeHydration)
    await expect(store().updateSettings({ assistantDisplayName: 'Blocked legacy edit' })).rejects.toBeInstanceOf(PortableImportRecoveryPendingError)
    expect(records.get(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)).toBe(journal)
  } finally {
    records.delete(PORTABLE_IMPORT_RECOVERY_ENVELOPE_STORAGE_KEY)
    await recoverInterruptedPortableImport()
  }
})
