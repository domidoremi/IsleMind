import { create } from 'zustand'
import { normalizeModelRoutingPlans, type ModelRoutingPlan } from '@/core/modelRoutingPlan'
import type { ScenePlan } from '@/core/scenePlan'
import { createScenePlanManagement } from '@/modules/settings'
import { PortableImportRecoveryPendingError } from '@/modules/data-management'
import { AppState } from 'react-native'
import { getModelConfig } from '@/types/modelCatalog'
import { getProviderConfigIssue, XIAOMI_MIMO_PAYG_BASE_URL, getXiaomiMimoOfficialBaseUrl, sanitizeProviderBaseUrl } from '@/types/providerBaseUrls'
import type { AIProvider, ProviderCredentialGroup, ProviderCredentialSource } from '@/types/providerContracts'
import type { Settings, Language, ThemeId, ThemeMode } from '@/types/settingsContracts'
import {
  SETTINGS_SAVE_SUPERSEDED_BY_CLEAR_ERROR,
  clearPersistedSettings,
  getSettingsResetRevision,
  isSettingsStorePersistenceBound,
  loadPersistedProviderMetadata,
  loadPersistedSettings,
  rejectSettingsSave,
  savePersistedProviderMetadata,
  savePersistedSettings,
  settleSettingsWrites,
} from '@/presentation/features/settings/settingsStorePersistenceCommand'
import {
  OBSERVABILITY_SINK_API_KEY,
  providerCredentialStorage,
  secureKeyValueStorage,
} from '@/bootstrap/secureCredentialStorage'
import { applyProviderPreset, detectProviderPreset, getProviderPreset, normalizeProviderSyncPolicy } from '@/bootstrap/providerRegistry'
import { withoutProviderCredentialHealth, preserveProviderCredentialHealth, assertProviderSelectionConfiguration, assertProviderConfiguration, ProviderConfigurationConflictError, snapshotProviderConfiguration, normalizeProviderClientCompatibilityMode, normalizeProviderCredentialGroups, normalizeProviderPresetId, normalizeProviderPresetSelection, providerDeploymentEndpointKey, sanitizeProviderUsageQueryConfiguration, type ProviderConfigurationMutationOptions, type ProviderCredentialMutation, type ProviderCredentialMutationOptions } from '@/modules/providers'
import { legacySearchModeForProvider, resolveSearchProvider } from '@/modules/integrations'
import { clearHistoricalInjectedProviderModels, getProviderManualModels, getProviderPreferredModel, hasRemoteProviderModelEvidence, isProviderConversationReady, normalizeProviderModelAliases } from '@/utils/providerModels'
import { buildProviderModelConfigsForStorage, hasRedundantProviderModelStorage, normalizeCredentialGroupModelsForStorage, normalizeProviderModelsForStorage } from '@/utils/providerModelStorage'
import { filterModelDeploymentObservations, parseProviderModelDeploymentConfiguration, parseProviderModelDeploymentObservations } from '@/types/modelDeployment'
import { getPolicyPreferredProviderModel, providerHasPolicyAllowedModel } from '@/bootstrap/providerModelAccess'
import { st } from '@/i18n/service'
import { getSystemLanguage, setServiceLanguage } from '@/i18n/service'
import { clearLanguagePreferenceSource, loadLanguagePreferenceSource, resolveEffectiveLanguage, saveLanguagePreferenceSource } from '@/i18n/languagePreference'
import { normalizeThemeId } from '@/theme/colors'
import { getSettingsModelDisplayAlias, normalizeSettingsBackgroundIntensity, normalizeSettingsBackgroundMotion, normalizeSettingsBackgroundVariation, normalizeSettingsIdentityPreferences, normalizeSettingsLastPreferredModel, normalizeSettingsThemeAccent, normalizeSettingsThemeFamily, normalizeSettingsThemeMode, normalizeSettingsUpdateReminders, removeSettingsModelFavoritesForProviders, sanitizeSettingsUrlFields, setSettingsModelFavorite, SettingsModelDisplayAliasConflictError, upsertSettingsModelDisplayAlias } from '@/modules/settings'
import { removeProviderHealthRecordsByProviderId, clearProviderHealthSnapshot } from '@/bootstrap/providerHealthRepository'
import { invalidateAllCompactStates, invalidateCompactStatesByProvider } from '@/bootstrap/providerCompactStateRepository'
import { hasCredentialModelCatalog, newProviderImports, providerModelScopeConfigurationChanged, retireProviderEndpointRetryState, withReportedModelDeploymentLimits } from '@/modules/providers'
import { providerModelAvailabilityRuntime, withProviderModelAvailabilityChanges } from '@/bootstrap/providerModelAvailabilityRuntime'
import { ProviderCredentialStorageError } from '@/modules/providers'

interface SettingsState {
  settings: Settings
  providers: AIProvider[]

  load: (replacement?: typeof LOAD_RESTORED_SETTINGS) => Promise<void>
  updateSettings: (updates: Partial<Settings>) => Promise<void>
  rememberPreferredModel: (providerId: string, model: string) => Promise<void>
  setModelFavorite: (providerId: string, modelId: string, favorite: boolean) => Promise<void>
  setModelDisplayAlias: (providerId: string, modelId: string, displayName: string, expectedAlias: string | undefined) => Promise<void>
  saveRoutingPlan: (plan: ModelRoutingPlan, expectedPlan?: ModelRoutingPlan | null) => Promise<void>
  removeRoutingPlan: (id: string, expectedPlan?: ModelRoutingPlan) => Promise<void>
  saveScenePlan: (plan: ScenePlan, expectedPlan: ScenePlan | null) => Promise<ScenePlan>
  removeScenePlan: (id: string, expectedPlan: ScenePlan) => Promise<void>
  setTheme: (theme: ThemeMode) => Promise<void>
  setThemeId: (themeId: ThemeId) => Promise<void>
  setThemeAccent: (themeAccent: string | undefined) => Promise<void>
  setLanguage: (language: Language) => Promise<void>
  addProvider: (provider: AIProvider) => Promise<void>
  addProviders: (providers: AIProvider[], options?: AddProvidersOptions) => Promise<AIProvider[]>
  updateProvider: (id: string, updates: Partial<AIProvider>, options?: ProviderEditOptions) => Promise<void>
  updateProviderPatches: (patches: ProviderPatch[], options?: ProviderUpdateOptions) => Promise<void>
  recordProviderModelDeploymentFeedback: (input: ProviderModelDeploymentFeedback) => Promise<void>
  updateProviders: (ids: string[], updates: Partial<AIProvider>, options?: ProviderUpdateOptions) => Promise<void>
  flushProviderPersistence: () => Promise<void>
  compactProviderStorage: () => boolean
  reorderProviders: (providerIds: string[]) => void
  removeProvider: (id: string, options?: ProviderConfigurationMutationOptions) => Promise<void>
  clearAllProviders: (options?: ProviderConfigurationMutationOptions) => Promise<void>
  listInvalidProviders: () => Promise<AIProvider[]>
  clearInvalidProviders: (ids?: string[], options?: ProviderConfigurationMutationOptions) => Promise<number>
  setProviderApiKey: (id: string, apiKey: string) => Promise<void>
  getSecureApiKey: (id: string) => Promise<string | null>
  setProviderCredentialGroupKey: (providerId: string, groupId: string, apiKey: string) => Promise<void>
  getProviderCredentialGroupKey: (providerId: string, groupId: string) => Promise<string | null>
  updateProviderCredentialGroupHealth: (providerId: string, groupId: string | undefined, ok: boolean, options?: ProviderCredentialHealthOptions) => Promise<void>
  setTavilyApiKey: (apiKey: string) => Promise<void>
  getTavilyApiKey: () => Promise<string | null>
  setGoogleSearchApiKey: (apiKey: string) => Promise<void>
  getGoogleSearchApiKey: () => Promise<string | null>
  setBingSearchApiKey: (apiKey: string) => Promise<void>
  getBingSearchApiKey: () => Promise<string | null>
  setCustomSearchApiKey: (apiKey: string) => Promise<void>
  getCustomSearchApiKey: () => Promise<string | null>
  setObservabilitySinkApiKey: (apiKey: string) => Promise<void>
  getObservabilitySinkApiKey: () => Promise<string | null>
  hydrateProviderKey: (id: string, options?: ProviderSelectionOptions) => Promise<AIProvider | null>
  getConfiguredProviders: (options?: ProviderSelectionOptions) => Promise<AIProvider[]>
  getPrimaryConfiguredProvider: (options?: ProviderSelectionOptions) => Promise<AIProvider | null>
  clearSettingsRecord: (removeRecord: () => Promise<void>) => Promise<void>
  clearProviderRecords: (removeRecords: (providers: readonly AIProvider[]) => Promise<void>) => Promise<void>
  clearAll: (signal?: AbortSignal) => Promise<void>
}

export interface ProviderSelectionOptions {
  signal?: AbortSignal
  settings?: Settings
  providers?: readonly AIProvider[]
}

function captureProviderSelectionOptions(
  state: Pick<SettingsState, 'settings' | 'providers'>,
  options?: ProviderSelectionOptions,
) {
  return {
    signal: options?.signal,
    settings: snapshotProviderConfiguration(options?.settings ?? state.settings),
    providers: snapshotProviderConfiguration(options?.providers ?? state.providers),
  }
}

interface AddProvidersProgress {
  completed: number
  total: number
  currentProviderName?: string
}

interface AddProvidersOptions {
  skipExistingConnections?: boolean
  signal?: AbortSignal
  selectDefaultIfEmpty?: boolean
  onProgress?: (progress: AddProvidersProgress) => void
  yieldEvery?: number
  persist?: 'immediate' | 'deferred'
}

interface ProviderEditOptions extends ProviderUpdateOptions {
  /** Rebase execution health and observations; user configuration remains guarded. */
  preserveCredentialHealth?: boolean
  clearDeploymentFeedbackModels?: readonly string[]
  onAvailabilityScopeChanged?: () => void
}

interface ProviderUpdateOptions extends ProviderConfigurationMutationOptions {
  persist?: 'immediate' | 'deferred'
  /** Recheck volatile request scope, including secure-credential changes, at metadata commit. */
  checkCurrent?: () => void
}

interface ProviderCredentialHealthOptions extends ProviderUpdateOptions {
  expectedCredential?: { apiKey: string; endpointKey: string; isEndpointCurrent?: () => boolean }
}

interface ProviderPatch {
  id: string
  updates: Partial<AIProvider>
}

interface ProviderModelDeploymentFeedback {
  expectedProvider: Readonly<AIProvider>
  credentialSource?: ProviderCredentialSource
  model: string
  limits: Parameters<typeof withReportedModelDeploymentLimits>[2]
  checkCurrent: () => void
}

const defaultSettings: Settings = {
  theme: 'light',
  themeId: 'minimal',
  themeAccent: undefined,
  backgroundVariation: undefined,
  backgroundMotion: undefined,
  backgroundIntensity: undefined,
  backgroundPreset: undefined,
  assistantDisplayName: undefined,
  modelDisplayAliases: undefined,
  modelFavorites: [],
  modelRoutingPlans: [],
  scenePlans: [],
  language: 'zh-CN',
  defaultProvider: null,
  fontSize: 16,
  hapticsEnabled: true,
  systemStatusNotificationsEnabled: false,
  defaultTemperature: undefined,
  defaultMaxTokens: undefined,
  // Local document retrieval is ready by default; automatic memory extraction
  // remains opt-in because it creates additional model requests.
  memoryEnabled: false,
  knowledgeEnabled: true,
  // Search may disclose conversation-derived queries to another service.
  // Local capabilities are ready; network search needs an explicit choice.
  webSearchEnabled: false,
  webSearchMode: 'off',
  knowledgeTopK: 4,
  memoryTopK: 4,
  // FTS5 is the offline, deterministic baseline. Hybrid/vector retrieval is
  // admitted only by an explicit advanced retrieval plan or user setting.
  ragMode: 'fts',
  embeddingMode: 'hybrid',
  localEmbeddingModelId: undefined,
  localEmbeddingModelSource: 'none',
  localModelDownloadMirrorBaseUrl: '',
  ragProfile: 'balanced',
  ragQueryRewriteEnabled: true,
  ragHydeEnabled: true,
  ragFlareEnabled: true,
  ragGraphEnabled: true,
  ragRaptorEnabled: true,
  ragCrossEncoderEnabled: true,
  ragColbertEnabled: true,
  ragLlmlinguaEnabled: true,
  searchProvider: 'off',
  autoUpdateCheckEnabled: true,
  apkUpdateCheckIntervalMinutes: 1440,
  apkUpdateChannel: 'stable',
  autoApkDownloadEnabled: false,
  apkUpdateBannerEnabled: true,
  neverRemindUpdates: false,
  providerCatalogVersion: 1,
  skillsEnabled: true,
  mcpEnabled: true,
  commandPaletteEnabled: true,
  agentWorkflowMaxSteps: 3,
  agentWorkflowMaxToolCallsPerStep: 1,
  agentWorkflowAllowReadOnlyTools: true,
  agentWorkflowAllowReadWriteTools: 'visible',
  agentWorkflowAllowDestructiveTools: 'confirm',
  agentWorkflowOutputCharLimit: 4800,
  toolDeclarationMode: 'full',
  transportMode: 'auto',
  remoteCompactMode: 'auto',
  remoteCompactThreshold: 0.8,
  // Undefined lets fresh installs use provider defaults (Anthropic 150k,
  // OpenAI Responses 200k). Persisted legacy values remain explicit
  // compatibility overrides for both providers.
  remoteCompactThresholdTokens: undefined,
  anthropicRemoteCompactThresholdTokens: undefined,
  openAIRemoteCompactThresholdTokens: undefined,
  modelContextCompressionEnabled: false,
  payloadPolicyMode: 'warn',
  proxyMode: 'off',
  proxyBaseUrl: '',
  observabilitySinkMode: 'off',
  observabilitySinkTarget: 'opentelemetry',
  observabilitySinkEndpointUrl: '',
  observabilitySinkApiKeyConfigured: false,
  observabilitySinkUserOptIn: false,
  observabilitySinkWorkspaceConsent: false,
  observabilitySinkDevelopmentOnly: false,
  observabilitySinkAllowRawPayloads: false,
  observabilitySinkAttributeLimit: 48,
  observabilitySinkAttributeStringLimit: 160,
  observabilitySinkHighFrequencyExportMode: 'coalesced',
  providerAllowlist: [],
  providerBlocklist: [],
  modelAllowlist: [],
  modelBlocklist: [],
  runtimeLogEnabled: false,
  runtimeLogMaxBytes: 1048576,
  sessionConcurrencyLimit: 1,
  sessionQueueTimeoutMs: 1500,
  sessionAffinityEnabled: false,
  sessionAffinityTtlMs: 30 * 60 * 1000,
  upstreamRequestTimeoutMs: 60000,
  upstreamMaxRetries: 1,
  upstreamCircuitBreakerEnabled: true,
  upstreamCircuitBreakerFailureThreshold: 3,
  upstreamCircuitBreakerCooldownMs: 60000,
  requestRectificationEnabled: false,
  anthropicThinkingSignatureRectificationEnabled: false,
  anthropicThinkingBudgetRectificationEnabled: false,
  bedrockRequestOptimizerEnabled: false,
  thinkingOptimizerEnabled: false,
  cacheInjectionEnabled: false,
  cacheTtl: 'default',
  modelTestModel: '',
  modelTestCheckParameters: false,
}

const PROVIDER_CATALOG_VERSION = 1
const OPTIONAL_SETTINGS_KEYS_WITHOUT_DEFAULT = [
  'lastPreferredModel',
  'googleSearchCx',
  'customSearchEndpoint',
  'lastApkUpdateCheckAt',
  'lastApkUpdateCheckChannel',
  'ignoredApkUpdate',
] as const satisfies readonly (keyof Settings)[]
const LEGACY_DEFAULT_PROVIDER_IDS = [
  'openai',
  'anthropic',
  'google',
  'xiaomi-mimo',
  'deepseek',
  'dashscope',
  'moonshot',
  'bigmodel',
  'minimax',
  'xai',
  'openrouter',
  'newapi',
  'sub2api',
  'custom-openai',
  'custom-anthropic',
]

const PROVIDER_PERSISTENCE_DEBOUNCE_MS = 900
let pendingProviderPersistenceSnapshot: AIProvider[] | null = null
let providerPersistenceTimer: ReturnType<typeof setTimeout> | null = null
let providerPersistenceQueue = Promise.resolve()
let latestProviderPersistence = Promise.resolve()
let latestProviderPersistenceFailed = false
let providerMutationTail: Promise<unknown> = Promise.resolve()
let providerCatalogCommitPending = false
let providerCatalogCommitRevision = 0
let providerCatalogRecovery: { guarded: AIProvider[]; original: AIProvider[] } | undefined
let providerCatalogGuardNeedsRepair = false
let providerResetInFlight: Promise<void> | undefined
let providerResetRevision = 0
let settingsLoadEpoch = { resetting: false }
const LOAD_RESTORED_SETTINGS = Symbol('load restored settings')
const activeSettingsEdits = new Set<Promise<unknown>>()
let settingsRestoreInProgress = false
let settingsRecoveryPending = false

function settingsEditConflict(): Error | undefined {
  if (settingsRecoveryPending) return new PortableImportRecoveryPendingError()
  if (settingsRestoreInProgress) return new Error('A backup is being restored. Try saving again when it finishes.')
}

function runSettingsEdit<T>(edit: () => Promise<T>, replacement?: typeof LOAD_RESTORED_SETTINGS): Promise<T> {
  if (replacement === LOAD_RESTORED_SETTINGS) return edit()
  const conflict = settingsEditConflict()
  if (conflict) return Promise.reject(conflict)
  const operation = edit()
  activeSettingsEdits.add(operation)
  const settle = () => { activeSettingsEdits.delete(operation) }
  void operation.then(settle, settle)
  return operation
}

/** Called inside the portable recovery lock. Already admitted writes never take that lock. */
export async function withSettingsRestore<T>(work: (controls: {
  pending: boolean
  refresh: () => Promise<void>
  setPending: (pending: boolean) => void
}) => Promise<T>): Promise<T> {
  settingsRestoreInProgress = true
  try {
    await Promise.all([providerMutationTail, Promise.allSettled(activeSettingsEdits)])
    await settleSettingsWrites()
    // Legacy hydration may still be migrating connections after load() rejects.
    await providerPersistenceQueue
    providerCatalogRecovery = undefined
    await flushPendingProviderPersistence()
    return await work({
      pending: settingsRecoveryPending,
      async refresh() {
        if (isSettingsStorePersistenceBound()) await useSettingsStore.getState().load(LOAD_RESTORED_SETTINGS)
      },
      setPending(pending) { settingsRecoveryPending = pending },
    })
  } finally {
    settingsRestoreInProgress = false
  }
}

function enqueueProviderMutation<T>(mutate: () => Promise<T>, retryCatalogRecovery = false): Promise<T> {
  if (providerResetInFlight || settingsEditConflict()) return Promise.reject(new ProviderConfigurationConflictError())
  const operation = providerMutationTail.then(() => {
    // Even a key-only mutation can supersede permission to restore an old catalog.
    if (!retryCatalogRecovery) providerCatalogRecovery = undefined
    return mutate()
  })
  providerMutationTail = operation.catch(() => undefined)
  return operation
}

function captureProviderMutationOptions(options?: ProviderConfigurationMutationOptions): ProviderConfigurationMutationOptions {
  return {
    signal: options?.signal,
    expectedProvider: options?.expectedProvider == null ? options?.expectedProvider : snapshotProviderConfiguration(options.expectedProvider),
    expectedProviders: options?.expectedProviders?.map(snapshotProviderConfiguration),
  }
}

function checkProviderMutation(providers: readonly AIProvider[], id: string, options: ProviderConfigurationMutationOptions): void {
  throwIfProviderOperationAborted(options.signal)
  assertProviderConfiguration(providers.find(provider => provider.id === id), options.expectedProvider)
  for (const expected of options.expectedProviders ?? []) {
    assertProviderConfiguration(providers.find(provider => provider.id === expected.id), expected)
  }
}

const TAVILY_KEY = 'islemind.key.tavily'
const GOOGLE_SEARCH_KEY = 'islemind.key.google-search'
const BING_SEARCH_KEY = 'islemind.key.bing-search'
const CUSTOM_SEARCH_KEY = 'islemind.key.custom-search'

async function setSecureKey(key: string, value: string): Promise<void> {
  if (value) {
    await secureKeyValueStorage.setItem(key, value)
  } else {
    await secureKeyValueStorage.removeItem(key)
  }
}

function createResetSettings(): Settings {
  const language = resolveEffectiveLanguage(undefined, 'system', getSystemLanguage())
  return sanitizeSettingsUrlFields({ ...defaultSettings, language, defaultProvider: null, providerCatalogVersion: PROVIDER_CATALOG_VERSION })
}

function persistProvidersSnapshot(providers: AIProvider[], mode: ProviderUpdateOptions['persist'] = 'immediate'): void {
  if (mode === 'deferred' && !providerCatalogCommitPending) {
    pendingProviderPersistenceSnapshot = providers
    if (providerPersistenceTimer) clearTimeout(providerPersistenceTimer)
    providerPersistenceTimer = setTimeout(() => {
      void flushPendingProviderPersistence().catch(() => undefined)
    }, PROVIDER_PERSISTENCE_DEBOUNCE_MS)
    return
  }
  if (providerPersistenceTimer) {
    clearTimeout(providerPersistenceTimer)
    providerPersistenceTimer = null
  }
  pendingProviderPersistenceSnapshot = null
  enqueueProviderPersistence(providers)
}

async function flushPendingProviderPersistence(snapshot?: AIProvider[]): Promise<void> {
  if (providerPersistenceTimer) {
    clearTimeout(providerPersistenceTimer)
    providerPersistenceTimer = null
  }
  const nextSnapshot = snapshot ?? pendingProviderPersistenceSnapshot ??
    (latestProviderPersistenceFailed ? useSettingsStore.getState().providers : null)
  pendingProviderPersistenceSnapshot = null
  if (nextSnapshot) {
    await enqueueProviderPersistence(nextSnapshot)
    return
  }
  await latestProviderPersistence
}

function enqueueProviderStorageOperation<T>(operation: () => Promise<T>): Promise<T> {
  const result = providerPersistenceQueue.then(operation)
  providerPersistenceQueue = result.then(() => undefined, () => undefined)
  return result
}

function enqueueProviderPersistence(providers: AIProvider[]): Promise<void> {
  const rebase = providerCatalogCommitPending
  const write = enqueueProviderStorageOperation(async () => {
    await savePersistedProviderMetadata(rebase ? useSettingsStore.getState().providers : providers)
    providerCatalogGuardNeedsRepair = false
  })
  latestProviderPersistence = write
  latestProviderPersistenceFailed = false
  void write.catch(() => {
    // An explicit retry must write again, not just await the rejected promise.
    // Retry current state; never retain an old snapshot across reloads/edits.
    if (latestProviderPersistence === write) latestProviderPersistenceFailed = true
  })
  return write
}

function retryProviderCatalogRecovery(): Promise<void> {
  return enqueueProviderMutation(async () => {
    providerCatalogCommitPending = true
    try {
      await enqueueProviderStorageOperation(async () => {
        const recovery = providerCatalogRecovery
        const read = () => useSettingsStore.getState().providers
        if (!recovery || read() !== recovery.guarded) {
          providerCatalogRecovery = undefined
          return
        }
        const precedingWrite = latestProviderPersistence
        providerCatalogCommitRevision++
        try {
          await savePersistedProviderMetadata(recovery.original)
          // A synchronous provider edit may have queued a newer write while this one was pending.
          if (read() === recovery.guarded) useSettingsStore.setState({ providers: recovery.original })
          providerCatalogRecovery = undefined
          if (latestProviderPersistence === precedingWrite) {
            latestProviderPersistence = Promise.resolve()
            latestProviderPersistenceFailed = false
          }
        } finally {
          providerCatalogCommitRevision++
        }
      })
    } finally {
      providerCatalogCommitPending = false
    }
  }, true)
}

/** An interrupted cross-store write must not leave the old directory attached to a new key. */
async function commitProviderCatalogMutation(
  stagedGroups: ReadonlyMap<string, ReadonlySet<string | undefined>>,
  mutations: readonly ProviderCredentialMutation[],
  project: (providers: AIProvider[]) => AIProvider[],
  options: ProviderCredentialMutationOptions,
): Promise<void> {
  if (pendingProviderPersistenceSnapshot) void flushPendingProviderPersistence().catch(() => undefined)
  providerCatalogCommitPending = true
  const precedingWrite = latestProviderPersistence
  try {
    await enqueueProviderStorageOperation(async () => {
      providerCatalogCommitRevision++
      const stage = (providers: AIProvider[]) => providers.map(provider => {
        const groups = stagedGroups.get(provider.id)
        if (!groups) return provider
        const staged = withoutChangedGroupCatalogs(provider, provider, new Set([...groups].filter(id => id !== undefined)))
        return normalizeProvider({ ...staged,
          modelDeploymentObservations: filterModelDeploymentObservations(staged.modelDeploymentObservations, (_, item) => !groups.has(item.credentialGroupId)),
          credentialGroups: staged.credentialGroups?.map(group =>
          groups.has(group.id) ? { ...group, enabled: false } : group) }, provider)
      })
      const read = () => useSettingsStore.getState().providers
      const publish = (providers: AIProvider[]) => useSettingsStore.setState({ providers })
      const settled = () => {
        providerCatalogGuardNeedsRepair = false
        if (latestProviderPersistence !== precedingWrite) return
        latestProviderPersistence = Promise.resolve()
        latestProviderPersistenceFailed = false
      }
      let stageAttempted = false
      try {
        options.beforeMutation?.()
        stageAttempted = true
        await savePersistedProviderMetadata(stage(read()))
        await providerCredentialStorage.applyMutations(mutations, {
          ...options,
          commitMetadata: async () => {
            const current = read()
            const next = project(current)
            await savePersistedProviderMetadata(next)
            await retireChangedProviderEndpoints(current, next)
            // Rebase an unrelated reorder or health update that arrived while writing.
            publish(read() === current ? next : project(read()))
            settled()
          },
        })
      } catch (error) {
        if (stageAttempted) {
          if (error instanceof ProviderCredentialStorageError && error.code === 'rollback_failed') {
            try {
              await savePersistedProviderMetadata(stage(read()))
              settled()
            } catch {
              providerCatalogGuardNeedsRepair = true
              if (latestProviderPersistence === precedingWrite) latestProviderPersistenceFailed = true
            }
            publish(stage(read()))
          } else {
            // A failed write may have stored either snapshot. Restore the old
            // catalog only after credential storage confirms its rollback.
            try { await savePersistedProviderMetadata(read()); settled() }
            catch {
              const original = read()
              const guarded = stage(original)
              if (latestProviderPersistence === precedingWrite) latestProviderPersistenceFailed = true
              providerCatalogRecovery = { original, guarded }
              publish(guarded)
            }
          }
        }
        throw error
      } finally {
        providerCatalogCommitRevision++
      }
    })
  } finally {
    providerCatalogCommitPending = false
  }
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  settings: defaultSettings,
  providers: [],

  load: (replacement) => runSettingsEdit(async () => {
    const loadEpoch = settingsLoadEpoch
    if (loadEpoch.resetting) return
    const resetRevision = getSettingsResetRevision()
    const providerRevision = providerResetRevision
    const catalogCommitRevision = providerCatalogCommitRevision
    const persistMigration = replacement !== LOAD_RESTORED_SETTINGS
    const requiredHydration = Promise.all([
      loadPersistedSettings(),
      // Loading legacy metadata can itself write a migration.
      providerResetInFlight ? undefined : enqueueProviderStorageOperation(async () => {
        providerCatalogRecovery = undefined
        // An uncertain key must not be re-enabled by reloading a partially persisted commit.
        if (providerCatalogGuardNeedsRepair) {
          await savePersistedProviderMetadata(get().providers)
          providerCatalogGuardNeedsRepair = false
        }
        return loadPersistedProviderMetadata({ persistMigration })
      }),
    ])
    const preferenceHydration = Promise.all([
      loadLanguagePreferenceSource({ strict: true }),
      secureKeyValueStorage.getItem(OBSERVABILITY_SINK_API_KEY).then(
        (key) => ({ configured: Boolean(key?.trim()) }),
        (error: unknown) => ({ error }),
      ),
    ])
    // Observe rejection now, but report core record failures first.
    void preferenceHydration.catch(() => undefined)
    const [settings, providers] = await requiredHydration
    const [languageSource, observability] = await preferenceHydration
    if (loadEpoch !== settingsLoadEpoch || resetRevision !== getSettingsResetRevision()) return
    const hydrateProviders = providers !== undefined && providerRevision === providerResetRevision && !providerResetInFlight
      && catalogCommitRevision === providerCatalogCommitRevision
    const storedSettings = stripLegacySettingsFields(settings ? { ...defaultSettings, ...settings } : defaultSettings)
    const urlSettings = sanitizeSettingsUrlFields(storedSettings)
    const identitySettings = normalizeSettingsIdentityPreferences(urlSettings)
    const rawSettings = normalizeSettingsUpdateReminders(identitySettings)
    const effectiveLanguage = resolveEffectiveLanguage(rawSettings.language, languageSource, getSystemLanguage())
    // Read consent from saved values, not merged defaults. Legacy mode-only
    // selections must not be replaced by a new installation's provider.
    const resolvedSearchProvider = resolveSearchProvider({
      ...settings,
      webSearchEnabled: settings?.webSearchEnabled ?? Boolean(
        (settings?.searchProvider && settings.searchProvider !== 'off')
        || (settings?.webSearchMode && settings.webSearchMode !== 'off')
      ),
      searchProvider: settings?.searchProvider ?? (settings?.webSearchMode ? undefined : 'islemind'),
    })
    const providerCatalogMigrated = (rawSettings.providerCatalogVersion ?? PROVIDER_CATALOG_VERSION) < PROVIDER_CATALOG_VERSION
    const savedProviders = hydrateProviders && providers ? [...providers] : []
    const normalizedThemeId = normalizeThemeId(rawSettings.themeId)
    const normalizedThemeMode = normalizeSettingsThemeMode(rawSettings.theme) ?? defaultSettings.theme
    const normalizedThemeAccent = normalizeSettingsThemeAccent(rawSettings.themeAccent)
    const normalizedBackgroundVariation = normalizeSettingsBackgroundVariation(rawSettings.backgroundVariation)
    const normalizedBackgroundMotion = normalizeSettingsBackgroundMotion(rawSettings.backgroundMotion)
    const normalizedBackgroundIntensity = normalizeSettingsBackgroundIntensity(rawSettings.backgroundIntensity)
    const normalizedBackgroundPreset = typeof rawSettings.backgroundPreset === 'number' && Number.isFinite(rawSettings.backgroundPreset)
      ? Math.max(0, Math.min(3, Math.round(rawSettings.backgroundPreset)))
      : undefined
    const observabilitySinkApiKeyConfigured = 'configured' in observability
      ? observability.configured : rawSettings.observabilitySinkApiKeyConfigured
    const mergedSettings = sanitizeSettingsUrlFields({
      ...rawSettings,
      theme: normalizedThemeMode,
      language: effectiveLanguage,
      themeId: normalizedThemeId,
      themeAccent: normalizedThemeAccent,
      backgroundVariation: normalizedBackgroundVariation,
      backgroundMotion: normalizedBackgroundMotion,
      backgroundIntensity: normalizedBackgroundIntensity,
      backgroundPreset: normalizedBackgroundPreset,
      providerCatalogVersion: PROVIDER_CATALOG_VERSION,
      defaultProvider: rawSettings.defaultProvider,
      observabilitySinkApiKeyConfigured,
      searchProvider: resolvedSearchProvider,
      webSearchMode: legacySearchModeForProvider(resolvedSearchProvider),
      webSearchEnabled: resolvedSearchProvider !== 'off',
    })
    // Catalog changes normalize saved metadata; they cannot revoke credentials,
    // erase user configurations or replace an explicit model/provider selection.
    const mergedProviders = hydrateProviders ? mergeProviders(savedProviders) : get().providers
    const providerIdentityMetadataMigrated = savedProviders.some((provider, index) => {
      const normalized = mergedProviders[index]
      return provider.presetId !== normalized?.presetId
        || provider.detectedPresetId !== normalized?.detectedPresetId
        || provider.wireProtocol !== normalized?.wireProtocol
    })
    const defaultProvider = mergedProviders.some((provider) => provider.id === mergedSettings.defaultProvider)
      ? mergedSettings.defaultProvider
      : null
    set({
      settings: { ...mergedSettings, defaultProvider },
      providers: mergedProviders,
    })
    setServiceLanguage(effectiveLanguage)
    // Startup tolerates an optional read failure; its next edit still needs the saved settings and providers.
    if ('error' in observability) throw observability.error
    // Recovery owns the exact durable snapshots. Only normal loads migrate them.
    if (!persistMigration) return
    const themeIdMigrated = rawSettings.themeId !== normalizedThemeId
    const themeModeMigrated = rawSettings.theme !== normalizedThemeMode
    const themeAccentMigrated = rawSettings.themeAccent !== normalizedThemeAccent
    const backgroundEnvironmentMigrated = rawSettings.backgroundVariation !== normalizedBackgroundVariation
      || rawSettings.backgroundMotion !== normalizedBackgroundMotion
      || rawSettings.backgroundIntensity !== normalizedBackgroundIntensity
      || rawSettings.backgroundPreset !== normalizedBackgroundPreset
    const settingsUrlMigrated = urlSettings !== storedSettings
    const settingsIdentityMigrated = identitySettings !== urlSettings
    const settingsUpdateRemindersMigrated = rawSettings !== identitySettings
    const observabilitySecretStateMigrated = rawSettings.observabilitySinkApiKeyConfigured !== observabilitySinkApiKeyConfigured
    if (providerCatalogMigrated || themeModeMigrated || themeIdMigrated || themeAccentMigrated || backgroundEnvironmentMigrated || settingsUrlMigrated || settingsIdentityMigrated || settingsUpdateRemindersMigrated || observabilitySecretStateMigrated) {
      void savePersistedSettings({ ...mergedSettings, defaultProvider })
    }
    if (providerIdentityMetadataMigrated || savedProviders.some(hasRedundantProviderModelStorage)) {
      persistProvidersSnapshot(mergedProviders, 'deferred')
    }
  }, replacement),

  rememberPreferredModel: async (providerId: string, model: string) => {
    const conflict = settingsEditConflict()
    if (conflict) throw conflict
    const lastPreferredModel = normalizeSettingsLastPreferredModel({ schema: 'islemind.global-model-preference.v1', providerId, model })
    if (!lastPreferredModel) throw new TypeError('A complete model preference is required.')
    const settings = { ...get().settings, lastPreferredModel }
    set({ settings })
    await savePersistedSettings(settings)
  },

  setModelFavorite: async (providerId: string, modelId: string, favorite: boolean) => {
    const conflict = settingsEditConflict()
    if (conflict) throw conflict
    const modelFavorites = setSettingsModelFavorite(get().settings.modelFavorites, { providerId, modelId, favorite })
    // A delayed UI retry cannot recreate a favorite for a deleted connection.
    // Portable restore can still retain references to temporarily absent IDs.
    if (favorite && !get().providers.some((provider) => provider.id === providerId.trim())) throw new ProviderConfigurationConflictError()
    const settings = {
      ...get().settings,
      modelFavorites,
    }
    set({ settings })
    // A retry writes the latest settings snapshot even when the optimistic
    // favorite already has the requested value.
    await savePersistedSettings(settings)
  },

  setModelDisplayAlias: async (providerId, modelId, displayName, expectedAlias) => {
    const conflict = settingsEditConflict()
    if (conflict) throw conflict
    const resetRevision = getSettingsResetRevision()
    const assertCurrent = (expected: string | undefined) => {
      // A saved name can outlive its connection. Only a reset may target it then.
      if (displayName !== '' && !get().providers.some(provider => provider.id === providerId)) {
        throw new SettingsModelDisplayAliasConflictError('connection')
      }
      if (resetRevision !== getSettingsResetRevision()
        || getSettingsModelDisplayAlias(get().settings.modelDisplayAliases, providerId, modelId) !== expected) {
        throw new SettingsModelDisplayAliasConflictError('changed')
      }
    }
    assertCurrent(expectedAlias)
    const modelDisplayAliases = upsertSettingsModelDisplayAlias(get().settings.modelDisplayAliases, { providerId, modelId, displayName })
    const committedAlias = getSettingsModelDisplayAlias(modelDisplayAliases, providerId, modelId)
    const settings = { ...get().settings, modelDisplayAliases }
    const saved = savePersistedSettings(settings)
    set({ settings })
    try { await saved }
    catch (error) { assertCurrent(committedAlias); throw error }
    assertCurrent(committedAlias)
  },

  saveRoutingPlan: async (plan, expectedPlan) => {
    const captured = normalizeModelRoutingPlans([plan])![0]
    await mutateRoutingPlans(captured.id, expectedPlan, state => {
      const plans = state.settings.modelRoutingPlans ?? []
      const modelRoutingPlans = normalizeModelRoutingPlans([...plans.filter(item => item.id !== captured.id), captured])!
      const selected = modelRoutingPlans.find(item => item.id === captured.id)!
      if ([selected.primary, selected.backup].some(target => target && !state.providers.some(provider => provider.id === target.providerId))) throw new ProviderConfigurationConflictError()
      return modelRoutingPlans
    })
  },

  removeRoutingPlan: async (id, expectedPlan) => {
    await mutateRoutingPlans(id, expectedPlan, state => (state.settings.modelRoutingPlans ?? []).filter(plan => plan.id !== id))
  },

  saveScenePlan: (plan, expectedPlan) => runSettingsEdit(() => scenePlanManagement.save(plan, expectedPlan)),
  removeScenePlan: (id, expectedPlan) => runSettingsEdit(() => scenePlanManagement.remove(id, expectedPlan)),

  updateSettings: (updates: Partial<Settings>) => {
    const conflict = settingsEditConflict()
    if (conflict) return rejectSettingsSave(conflict)
    const state = get()
      const hasThemeAccentUpdate = Object.prototype.hasOwnProperty.call(updates, 'themeAccent')
      const hasThemeModeUpdate = Object.prototype.hasOwnProperty.call(updates, 'theme')
      const hasThemeFamilyUpdate = Object.prototype.hasOwnProperty.call(updates, 'themeId')
      const hasBackgroundVariationUpdate = Object.prototype.hasOwnProperty.call(updates, 'backgroundVariation')
      const hasBackgroundMotionUpdate = Object.prototype.hasOwnProperty.call(updates, 'backgroundMotion')
      const hasBackgroundIntensityUpdate = Object.prototype.hasOwnProperty.call(updates, 'backgroundIntensity')
      const hasBackgroundPresetUpdate = Object.prototype.hasOwnProperty.call(updates, 'backgroundPreset')
      const draft = normalizeSettingsUpdateReminders(normalizeSettingsIdentityPreferences({
        ...state.settings,
        ...updates,
        ...(hasThemeModeUpdate ? { theme: normalizeSettingsThemeMode(updates.theme) ?? normalizeSettingsThemeMode(state.settings.theme) ?? defaultSettings.theme } : {}),
        ...(hasThemeFamilyUpdate ? { themeId: normalizeSettingsThemeFamily(updates.themeId) ?? normalizeThemeId(state.settings.themeId) } : {}),
        ...(hasThemeAccentUpdate ? { themeAccent: normalizeSettingsThemeAccent(updates.themeAccent) } : {}),
        ...(hasBackgroundVariationUpdate ? { backgroundVariation: normalizeSettingsBackgroundVariation(updates.backgroundVariation) ?? state.settings.backgroundVariation } : {}),
        ...(hasBackgroundMotionUpdate ? { backgroundMotion: normalizeSettingsBackgroundMotion(updates.backgroundMotion) ?? state.settings.backgroundMotion } : {}),
        ...(hasBackgroundIntensityUpdate ? { backgroundIntensity: normalizeSettingsBackgroundIntensity(updates.backgroundIntensity) ?? state.settings.backgroundIntensity } : {}),
        ...(hasBackgroundPresetUpdate ? { backgroundPreset: typeof updates.backgroundPreset === 'number' && Number.isFinite(updates.backgroundPreset) ? Math.max(0, Math.min(3, Math.round(updates.backgroundPreset))) : state.settings.backgroundPreset } : {}),
      }))
      const resolved = updates.searchProvider ?? (
        updates.webSearchMode || updates.webSearchEnabled !== undefined
          ? resolveSearchProvider(draft)
          : draft.searchProvider
      )
      const nextSearchProvider = updates.webSearchEnabled === true && resolved === 'off' ? 'islemind' : resolved
      const updated = sanitizeSettingsUrlFields(nextSearchProvider
        ? {
            ...draft,
            searchProvider: nextSearchProvider,
            webSearchMode: legacySearchModeForProvider(nextSearchProvider),
            webSearchEnabled: nextSearchProvider !== 'off',
          }
        : draft)
      // Close admission synchronously, before publishing a new proxy setting.
      // Reapplying these fields also retries a failed invalidation. The existing
      // settings save queue cannot persist this or later snapshots first.
      const routeSettingsChanged = Object.prototype.hasOwnProperty.call(updates, 'proxyMode')
        || Object.prototype.hasOwnProperty.call(updates, 'proxyBaseUrl')
      const beforeSave = routeSettingsChanged ? providerModelAvailabilityRuntime.invalidateAll() : undefined
      const saved = savePersistedSettings(updated, beforeSave)
      set({ settings: updated })
      return saved
  },

  setTheme: (theme: ThemeMode) => {
    return get().updateSettings({ theme })
  },

  setThemeId: (themeId: ThemeId) => {
    return get().updateSettings({ themeId })
  },

  setThemeAccent: (themeAccent: string | undefined) => {
    return get().updateSettings({ themeAccent: normalizeSettingsThemeAccent(themeAccent) })
  },

  setLanguage: (language: Language) => runSettingsEdit(async () => {
    const saved = get().updateSettings({ language })
    const source = saveLanguagePreferenceSource('user')
    await settleSettingsResetWrites([source, saved])
    setServiceLanguage(language)
  }),

  addProvider: async (provider: AIProvider) => {
    provider = snapshotProviderConfiguration(provider)
    return enqueueProviderMutation(async () => {
    await withProviderModelAvailabilityChanges([provider.id], async () => {
    await providerCredentialStorage.applyMutations(providerCredentialMutationsForAdd(provider))
    set((state) => {
      const updated = [normalizeProvider({ ...provider, apiKey: '' } as AIProvider), ...state.providers]
      persistProvidersSnapshot(updated)
      if (state.settings.defaultProvider) return { providers: updated }
      const settings = { ...state.settings, defaultProvider: provider.id }
      void savePersistedSettings(settings)
      return { providers: updated, settings }
    })
    })
    })
  },

  updateProvider: async (id: string, updates: Partial<AIProvider>, options?: ProviderEditOptions) => {
    updates = snapshotProviderConfiguration(updates)
    const captured = captureProviderMutationOptions(options)
    const preserveHealth = options?.preserveCredentialHealth === true
    const clearModels = new Set(options?.clearDeploymentFeedbackModels)
    if (preserveHealth) delete updates.modelDeploymentObservations
    const withoutRuntimeEvidence = (provider: Readonly<AIProvider>) => ({ ...withoutProviderCredentialHealth(provider), modelDeploymentObservations: undefined })
    const expected = preserveHealth ? { ...captured,
      expectedProvider: captured.expectedProvider ? withoutRuntimeEvidence(captured.expectedProvider) : captured.expectedProvider,
      expectedProviders: captured.expectedProviders?.map(withoutRuntimeEvidence),
    } : captured
    const beforeMutation = () => checkProviderMutation(
      preserveHealth ? get().providers.map(withoutRuntimeEvidence) : get().providers, id, expected,
    )
    const persist = options?.persist
    const checkCurrent = options?.checkCurrent
    const onAvailabilityScopeChanged = options?.onAvailabilityScopeChanged
    return enqueueProviderMutation(async () => {
    beforeMutation()
    // Check the captured scope before this write can invalidate its own scope.
    checkCurrent?.()
    const previous = get().providers.find((provider) => provider.id === id)
    const scopeChanged = clearModels.size > 0 || providerSettingsScopeChanged(previous, updates)
    await withProviderModelAvailabilityChanges(scopeChanged ? [id] : [], async () => {
    beforeMutation()
    const { replacedGroupIds, changedFeedbackScopes } = await compareProviderCredentialEdits(
      id, updates, previous, captured.signal, beforeMutation,
    )
    const mutations = providerCredentialMutationsForUpdate(id, updates, previous)
    const staged = providerCatalogMutationGroups(mutations, replacedGroupIds, changedFeedbackScopes)
    const project = (providers: AIProvider[]) => providers.map((p) => {
        if (p.id !== id) return p
        const next: AIProvider = { ...p, ...updates,
          ...(preserveHealth && updates.credentialGroups ? {
            credentialGroups: preserveProviderCredentialHealth(updates.credentialGroups, p.credentialGroups, replacedGroupIds),
          } : {}), apiKey: '' }
        next.modelDeploymentObservations = filterModelDeploymentObservations(next.modelDeploymentObservations,
          (model, item) => !clearModels.has(model) && !staged.has(item.credentialGroupId))
        return normalizeProvider(updates.credentialGroups ? withoutChangedGroupCatalogs(next, p, replacedGroupIds) : next, p)
    })
    if (staged.size) {
      await withProviderModelAvailabilityChanges(scopeChanged ? [] : [id], () =>
        commitProviderCatalogMutation(new Map([[id, staged]]), mutations, project, { signal: captured.signal, beforeMutation }))
      return
    }
    const commitMetadata = () => commitProviderMetadataEdit(project, persist)
    await providerCredentialStorage.applyMutations(mutations, { signal: captured.signal, beforeMutation, commitMetadata })
    })
    if (scopeChanged) onAvailabilityScopeChanged?.()
    })
  },

  updateProviderPatches: async (patches: ProviderPatch[], options?: ProviderUpdateOptions) => {
    patches = snapshotProviderConfiguration(patches)
    const captured = captureProviderMutationOptions(options)
    const signal = captured.signal
    const persist = options?.persist
    const checkCurrent = options?.checkCurrent
    return enqueueProviderMutation(async () => {
    throwIfProviderOperationAborted(signal)
    const mergedPatches = new Map<string, Partial<AIProvider>>()
    for (const patch of patches) {
      if (!patch.id) continue
      mergedPatches.set(patch.id, { ...(mergedPatches.get(patch.id) ?? {}), ...patch.updates })
    }
    if (!mergedPatches.size) return

    const beforeMutation = () => {
      checkCurrent?.()
      for (const id of mergedPatches.keys()) checkProviderMutation(get().providers, id, captured)
    }
    beforeMutation()
    const currentProviders = get().providers
    const credentialMutations: ProviderCredentialMutation[] = []
    const credentialEdits = new Map<string, Awaited<ReturnType<typeof compareProviderCredentialEdits>>>()
    const stagedGroups = new Map<string, ReadonlySet<string | undefined>>()
    for (const [id, updates] of mergedPatches) {
      const previous = currentProviders.find((provider) => provider.id === id)
      const edits = await compareProviderCredentialEdits(id, updates, previous, signal, beforeMutation)
      credentialEdits.set(id, edits)
      const mutations = providerCredentialMutationsForUpdate(id, updates, previous)
      credentialMutations.push(...mutations)
      const staged = providerCatalogMutationGroups(mutations, edits.replacedGroupIds, edits.changedFeedbackScopes)
      if (staged.size) stagedGroups.set(id, staged)
    }
    const changedScopes = [...mergedPatches].filter(([id, updates]) => stagedGroups.has(id) ||
      providerSettingsScopeChanged(currentProviders.find((provider) => provider.id === id), updates)).map(([id]) => id)
    await withProviderModelAvailabilityChanges(changedScopes, async () => {
    const project = (providers: AIProvider[]) => providers.map((provider) => {
        const updates = mergedPatches.get(provider.id)
        if (!updates) return provider
        // Learned limits cannot rewrite the catalog captured for the current request.
        if (Object.keys(updates).length === 1 && Object.hasOwn(updates, 'modelDeploymentObservations')) {
          return { ...provider, modelDeploymentObservations: parseProviderModelDeploymentObservations(updates.modelDeploymentObservations) }
        }
        const edits = credentialEdits.get(provider.id)!
        const next: AIProvider = { ...provider, ...updates, apiKey: '' }
        const changed = stagedGroups.get(provider.id)
        if (changed) next.modelDeploymentObservations = filterModelDeploymentObservations(next.modelDeploymentObservations,
          (_, item) => !changed.has(item.credentialGroupId))
        return normalizeProvider(updates.credentialGroups ? withoutChangedGroupCatalogs(next, provider, edits.replacedGroupIds) : next, provider)
    })
    if (stagedGroups.size) {
      await commitProviderCatalogMutation(stagedGroups, credentialMutations, project, { signal, beforeMutation })
      return
    }
    const commitMetadata = () => commitProviderMetadataEdit(project, persist)
    await providerCredentialStorage.applyMutations(credentialMutations, { signal, beforeMutation, commitMetadata })
    })
    })
  },

  recordProviderModelDeploymentFeedback: async ({ expectedProvider, credentialSource, model, limits, checkCurrent }) => {
    const expected = snapshotProviderConfiguration(expectedProvider)
    credentialSource = snapshotProviderConfiguration(credentialSource)
    limits = { ...limits }
    return enqueueProviderMutation(() => providerCredentialStorage.applyMutations([], {
      beforeMutation() {
        checkCurrent()
        assertProviderSelectionConfiguration(get().providers.find(provider => provider.id === expected.id), expected)
      },
      commitMetadata() {
        set((state) => {
          // Only evidence is rebased. The connection and selected credential still belong to the captured scope.
          const updated = state.providers.map(provider => {
            if (provider.id !== expected.id) return provider
            const observed = withReportedModelDeploymentLimits({ ...provider, apiKeySource: credentialSource }, model, limits)
            return { ...provider, modelDeploymentObservations: parseProviderModelDeploymentObservations(observed.modelDeploymentObservations) }
          })
          persistProvidersSnapshot(updated)
          return { providers: updated }
        })
      },
    }))
  },

  addProviders: async (providers: AIProvider[], options?: AddProvidersOptions) => {
    providers = snapshotProviderConfiguration(providers)
    options = { ...options }
    const signal = options?.signal
    throwIfProviderOperationAborted(signal)
    if (!providers.length) return []
    return enqueueProviderMutation(async () => {
    throwIfProviderOperationAborted(signal)
    if (options?.skipExistingConnections) providers = newProviderImports(providers, get().providers)
    if (!providers.length) return []
    await withProviderModelAvailabilityChanges(providers.map((provider) => provider.id), async () => {
    throwIfProviderOperationAborted(signal)
    const total = providers.length
    const yieldEvery = normalizeYieldEvery(options?.yieldEvery)
    options?.onProgress?.({ completed: 0, total })
    await yieldToUi()
    throwIfProviderOperationAborted(signal)
    const normalized = providers.map((provider) => normalizeProvider({ ...provider, apiKey: '' } as AIProvider))
    const existingIds = new Set(normalized.map((provider) => provider.id))
    await providerCredentialStorage.applyMutations(providers.flatMap(providerCredentialMutationsForAdd), {
      signal,
      async commitMetadata() {
        const retirement = retireChangedProviderEndpoints(get().providers, normalized)
        if (retirement) await retirement
        set((state) => {
          const updated = [...normalized, ...state.providers.filter((provider) => !existingIds.has(provider.id))]
          const defaultProvider = state.settings.defaultProvider ?? (options?.selectDefaultIfEmpty === false ? null : normalized[0]?.id ?? null)
          const settings = sanitizeSettingsUrlFields({ ...state.settings, defaultProvider })
          persistProvidersSnapshot(updated, options?.persist)
          void savePersistedSettings(settings)
          return { providers: updated, settings }
        })
      },
    })
    for (let index = 0; index < providers.length; index += 1) {
      const provider = providers[index]
      const completed = index + 1
      if (completed === 1 || completed === total || completed % yieldEvery === 0) {
        options?.onProgress?.({ completed, total, currentProviderName: provider.name })
      }
      if (completed === total || completed % yieldEvery === 0) {
        await yieldToUi()
      }
    }
    })
    return providers
    })
  },

  updateProviders: async (ids: string[], updates: Partial<AIProvider>, options?: ProviderUpdateOptions) => {
    updates = snapshotProviderConfiguration(updates)
    const captured = captureProviderMutationOptions(options)
    const signal = captured.signal
    const persist = options?.persist
    const uniqueIds = Array.from(new Set(ids))
    if (!uniqueIds.length) return
    if (updates.apiKey || updates.credentialGroups) {
      await get().updateProviderPatches(
        uniqueIds.map((id) => ({ id, updates })),
        { ...captured, persist },
      )
      return
    }
    return enqueueProviderMutation(async () => {
    const beforeMutation = () => {
      for (const id of uniqueIds) checkProviderMutation(get().providers, id, captured)
    }
    beforeMutation()
    const targetIds = new Set(uniqueIds)
    const changedScopes = get().providers.filter((provider) => targetIds.has(provider.id) && providerSettingsScopeChanged(provider, updates)).map((provider) => provider.id)
    await withProviderModelAvailabilityChanges(changedScopes, async () => {
    const project = (providers: AIProvider[]) => providers.map(provider => targetIds.has(provider.id)
      ? normalizeProvider({ ...provider, ...updates, apiKey: '' }, provider) : provider)
    await providerCredentialStorage.applyMutations([], { signal, beforeMutation,
      commitMetadata: () => commitProviderMetadataEdit(project, persist) })
    })
    })
  },

  flushProviderPersistence: async () => {
    if (providerResetInFlight || settingsEditConflict()) throw new ProviderConfigurationConflictError()
    if (providerCatalogCommitPending) await providerPersistenceQueue
    if (providerCatalogRecovery) await retryProviderCatalogRecovery()
    await flushPendingProviderPersistence()
  },

  compactProviderStorage: () => {
    if (providerResetInFlight || settingsEditConflict()) return false
    const current = get().providers
    if (!current.some(hasRedundantProviderModelStorage)) return false
    const updated = current.map((provider) => normalizeProvider(provider))
    set({ providers: updated })
    persistProvidersSnapshot(updated, 'deferred')
    return true
  },

  reorderProviders: (providerIds: string[]) => {
    if (providerResetInFlight || settingsEditConflict()) return
    set((state) => {
      const byId = new Map(state.providers.map((provider) => [provider.id, provider]))
      const ordered = providerIds
        .map((id) => byId.get(id))
        .filter((provider): provider is AIProvider => !!provider)
      const seen = new Set(ordered.map((provider) => provider.id))
      const rest = state.providers.filter((provider) => !seen.has(provider.id))
      const updated = [...ordered, ...rest]
      persistProvidersSnapshot(updated)
      return { providers: updated }
    })
  },

  removeProvider: async (id: string, options?: ProviderConfigurationMutationOptions) => {
    const captured = captureProviderMutationOptions(options)
    return enqueueProviderMutation(async () => {
    checkProviderMutation(get().providers, id, captured)
    await withProviderModelAvailabilityChanges([id], async () => {
    const provider = get().providers.find((item) => item.id === id)
    const beforeMutation = () => checkProviderMutation(get().providers, id, captured)
    beforeMutation()
    await providerCredentialStorage.applyMutations(provider ? providerCredentialDeletionMutations(provider) : [], {
      signal: captured.signal,
      beforeMutation,
      commitMetadata: async () => {
        if (provider) await clearProviderRuntimeArtifacts(id, 'provider_removed')
        else await providerModelAvailabilityRuntime.withProviderMutation(id, async () => undefined, true)
        set((state) => {
          const updated = state.providers.filter((p) => p.id !== id)
          const defaultProvider = state.settings.defaultProvider === id
            ? updated[0]?.id ?? null : state.settings.defaultProvider
          const settings = sanitizeSettingsUrlFields({
            ...state.settings,
            defaultProvider,
            modelFavorites: removeSettingsModelFavoritesForProviders(state.settings.modelFavorites, [id]),
          })
          persistProvidersSnapshot(updated)
          void savePersistedSettings(settings)
          return {
            providers: updated,
            settings,
          }
        })
      },
    })
    })
    })
  },

  clearAllProviders: async (options?: ProviderConfigurationMutationOptions) => {
    const captured = captureProviderMutationOptions(options)
    return enqueueProviderMutation(async () => {
    const beforeMutation = () => {
      throwIfProviderOperationAborted(captured.signal)
      if (captured.expectedProviders) {
        if (get().providers.length !== captured.expectedProviders.length) throw new ProviderConfigurationConflictError()
        checkProviderMutation(get().providers, '', captured)
      }
    }
    beforeMutation()
    const allProviders = get().providers
    await withProviderModelAvailabilityChanges(allProviders.map((provider) => provider.id), async () => {
    await providerCredentialStorage.applyMutations(
      allProviders.flatMap(providerCredentialDeletionMutations),
      {
        signal: captured.signal,
        beforeMutation,
        commitMetadata: async () => {
          await clearProviderRuntimeState(allProviders)
          set((state) => {
            const ids = new Set(allProviders.map(provider => provider.id))
            const providers = state.providers.filter(provider => !ids.has(provider.id))
            const settings = sanitizeSettingsUrlFields({
              ...state.settings,
              defaultProvider: state.settings.defaultProvider && ids.has(state.settings.defaultProvider) ? null : state.settings.defaultProvider,
              modelFavorites: removeSettingsModelFavoritesForProviders(state.settings.modelFavorites, [...ids]),
            })
            persistProvidersSnapshot(providers)
            void savePersistedSettings(settings)
            return {
              providers,
              settings,
            }
          })
        },
      },
    )
    })
    })
  },

  listInvalidProviders: async () => {
    return collectInvalidProviders(get().providers, (provider) => get().hydrateProviderKey(provider.id))
  },

  clearInvalidProviders: async (ids?: string[], options?: ProviderConfigurationMutationOptions) => {
    ids = ids ? [...ids] : undefined
    const captured = captureProviderMutationOptions(options)
    return enqueueProviderMutation(async () => {
    checkProviderMutation(get().providers, '', captured)
    if (ids && !ids.length) return 0
    const targetIds = ids ? new Set(ids) : null
    const candidates = targetIds
      ? get().providers.filter((provider) => targetIds.has(provider.id))
      : get().providers
    const invalidProviders = await collectInvalidProviders(candidates, (provider) => get().hydrateProviderKey(provider.id))
    checkProviderMutation(get().providers, '', captured)
    if (!invalidProviders.length) return 0

    const invalidIds = new Set(invalidProviders.map((provider) => provider.id))
    const beforeMutation = () => {
      checkProviderMutation(get().providers, '', captured)
      for (const provider of invalidProviders) {
        assertProviderConfiguration(get().providers.find(item => item.id === provider.id), provider)
      }
    }
    await providerCredentialStorage.applyMutations(invalidProviders.flatMap(providerCredentialDeletionMutations), {
      signal: captured.signal,
      beforeMutation,
      commitMetadata: async () => {
        // Keep failed cleanup inside credential rollback; once cleanup starts, finish the batch despite cancellation.
        for (const provider of invalidProviders) await clearProviderRuntimeArtifacts(provider.id, 'invalid_provider_cleared')
        set((state) => {
          const updated = state.providers.filter((provider) => !invalidIds.has(provider.id))
          const defaultProvider = state.settings.defaultProvider && invalidIds.has(state.settings.defaultProvider)
            ? updated[0]?.id ?? null : state.settings.defaultProvider
          const settings = sanitizeSettingsUrlFields({
            ...state.settings,
            defaultProvider,
            modelFavorites: removeSettingsModelFavoritesForProviders(state.settings.modelFavorites, [...invalidIds]),
          })
          persistProvidersSnapshot(updated)
          void savePersistedSettings(settings)
          return { providers: updated, settings }
        })
      },
    })
    return invalidProviders.length
    })
  },

  setProviderApiKey: async (id: string, apiKey: string) => {
    return enqueueProviderMutation(() => setProviderCredentialWithFeedback(id, undefined, apiKey))
  },

  getSecureApiKey: async (id: string) => {
    return providerCredentialStorage.getProviderCredential(id)
  },

  setProviderCredentialGroupKey: async (providerId: string, groupId: string, apiKey: string) => {
    return enqueueProviderMutation(() => setProviderCredentialWithFeedback(providerId, groupId, apiKey))
  },

  getProviderCredentialGroupKey: async (providerId: string, groupId: string) => {
    return providerCredentialStorage.getCredentialGroupCredential(providerId, groupId)
  },

  updateProviderCredentialGroupHealth: async (providerId: string, groupId: string | undefined, ok: boolean, options?: ProviderCredentialHealthOptions) => {
    if (!groupId || providerResetInFlight || settingsEditConflict()) return
    const expected = options?.expectedCredential && { ...options.expectedCredential }
    const checkCurrent = options?.checkCurrent
    const { expectedProvider, signal } = captureProviderMutationOptions(options)
    const update = () => set((state) => {
      const now = Date.now()
      const updated = state.providers.map((provider) => {
        if (provider.id !== providerId || !provider.credentialGroups?.length) return provider
        return {
          ...provider,
          credentialGroups: provider.credentialGroups.map((group) => {
            if (group.id !== groupId) return group
            return {
              ...group,
              lastUsedAt: now,
              lastFailureAt: ok ? group.lastFailureAt : now,
              failureCount: ok ? 0 : (group.failureCount ?? 0) + 1,
            }
          }),
        }
      })
      persistProvidersSnapshot(updated, options?.persist)
      return { providers: updated }
    })
    if (!expected && !checkCurrent && expectedProvider === undefined) { update(); return }
    // Serialize with credential and endpoint edits before applying a late result.
    return enqueueProviderMutation(async () => {
      throwIfProviderOperationAborted(signal)
      checkCurrent?.()
      const provider = get().providers.find(item => item.id === providerId)
      assertProviderSelectionConfiguration(provider, expectedProvider)
      if (!expected) { update(); return }
      const group = provider?.credentialGroups?.find(item => item.id === groupId)
      if (!provider || !group || providerDeploymentEndpointKey(provider) !== expected.endpointKey) return
      const key = await providerCredentialStorage.getCredentialGroupCredential(providerId, groupId)
      if (expected.isEndpointCurrent?.() === false) return
      if (!(key ?? group.apiKey ?? '').trim() || (key ?? group.apiKey ?? '').trim() !== expected.apiKey.trim()) return
      update()
    })
  },

  setTavilyApiKey: (apiKey: string) => runSettingsEdit(() => setSecureKey(TAVILY_KEY, apiKey)),

  getTavilyApiKey: async () => {
    return secureKeyValueStorage.getItem(TAVILY_KEY)
  },

  setGoogleSearchApiKey: (apiKey: string) => runSettingsEdit(() => setSecureKey(GOOGLE_SEARCH_KEY, apiKey)),
  getGoogleSearchApiKey: async () => secureKeyValueStorage.getItem(GOOGLE_SEARCH_KEY),
  setBingSearchApiKey: (apiKey: string) => runSettingsEdit(() => setSecureKey(BING_SEARCH_KEY, apiKey)),
  getBingSearchApiKey: async () => secureKeyValueStorage.getItem(BING_SEARCH_KEY),
  setCustomSearchApiKey: (apiKey: string) => runSettingsEdit(() => setSecureKey(CUSTOM_SEARCH_KEY, apiKey)),
  getCustomSearchApiKey: async () => secureKeyValueStorage.getItem(CUSTOM_SEARCH_KEY),
  setObservabilitySinkApiKey: (apiKey: string) => runSettingsEdit(async () => {
    const trimmed = apiKey.trim()
    await setSecureKey(OBSERVABILITY_SINK_API_KEY, trimmed)
    const stored = await secureKeyValueStorage.getItem(OBSERVABILITY_SINK_API_KEY)
    const settings = { ...get().settings, observabilitySinkApiKeyConfigured: !!stored?.trim() }
    const saved = savePersistedSettings(settings)
    set({ settings })
    await saved
  }),
  getObservabilitySinkApiKey: async () => secureKeyValueStorage.getItem(OBSERVABILITY_SINK_API_KEY),

  hydrateProviderKey: async (id: string, options?: ProviderSelectionOptions) => {
    const signal = options?.signal
    const provider = snapshotProviderConfiguration((options?.providers ?? get().providers).find((item) => item.id === id))
    throwIfProviderOperationAborted(signal)
    if (!provider) return null
    const beforeRead = () => {
      throwIfProviderOperationAborted(signal)
      if (settingsRecoveryPending) throw new PortableImportRecoveryPendingError()
      assertProviderSelectionConfiguration(get().providers.find(item => item.id === id), provider)
    }
    beforeRead()
    const { credential: apiKey, credentialGroups: secureGroups } = await providerCredentialStorage.getProviderCredentials(
      id, (provider.credentialGroups ?? []).map(group => group.id), { signal, beforeRead },
    )
    beforeRead()
    const credentialGroups = preserveProviderCredentialHealth((provider.credentialGroups ?? []).map((group, index) => ({
      ...group, apiKey: secureGroups[index].credential ?? group.apiKey ?? '',
    })), get().providers.find(item => item.id === id)?.credentialGroups)
    const primaryGroup = credentialGroups.find((group) => group.enabled && group.apiKey?.trim())
    return normalizeProviderCredentialGroups({
      ...provider, modelDeploymentObservations: snapshotProviderConfiguration(get().providers.find(item => item.id === id)?.modelDeploymentObservations),
      apiKey: apiKey?.trim() ? apiKey : primaryGroup?.apiKey ?? '', credentialGroups,
      apiKeySource: apiKey?.trim() ? { kind: 'primary' }
        : primaryGroup ? primaryGroup.source ?? { kind: 'group', groupId: primaryGroup.id } : { kind: 'none' },
    })
  },

  getConfiguredProviders: async (options?: ProviderSelectionOptions) => {
    const captured = captureProviderSelectionOptions(get(), options)
    throwIfProviderOperationAborted(captured.signal)
    // Wait for every admitted secure read before releasing this selection.
    const settlements = await Promise.allSettled(captured.providers.map((provider) => get().hydrateProviderKey(provider.id, {
      signal: captured.signal, providers: [provider],
    })))
    throwIfProviderOperationAborted(captured.signal)
    const currentProviders = new Map(get().providers.map(provider => [provider.id, provider]))
    const hydrated = settlements.map((result, index) => {
      if (result.status === 'rejected') throw result.reason
      const expected = captured.providers[index]
      assertProviderSelectionConfiguration(currentProviders.get(expected.id), expected)
      return result.value
    })
    return hydrated.filter((provider): provider is AIProvider => {
      if (!provider || !isProviderConversationReady(provider)) return false
      const hasCredential = provider.apiKey.trim() || provider.credentialGroups?.some((group) => group.enabled && group.apiKey?.trim())
      if (!hasCredential) return false
      if (!providerHasPolicyAllowedModel(provider, captured.settings)) return false
      if (!getPolicyPreferredProviderModel(provider, captured.settings)) return false
      return !getProviderConfigIssue(provider, provider.apiKey)
    })
  },

  getPrimaryConfiguredProvider: async (options?: ProviderSelectionOptions) => {
    const captured = captureProviderSelectionOptions(get(), options)
    throwIfProviderOperationAborted(captured.signal)
    const configured = await get().getConfiguredProviders(captured)
    throwIfProviderOperationAborted(captured.signal)
    const defaultProvider = captured.settings.defaultProvider
    const selected = configured.find((provider) => provider.id === defaultProvider) ?? configured[0] ?? null
    if (selected) assertProviderSelectionConfiguration(
      get().providers.find(provider => provider.id === selected.id),
      captured.providers.find(provider => provider.id === selected.id),
    )
    return selected
  },

  // Earlier connection edits may also write settings such as the default connection.
  clearSettingsRecord: (removeRecord) => providerMutationTail.then(() => clearPersistedSettings(removeRecord, () => {
    const settings = createResetSettings()
    set({ settings })
    setServiceLanguage(settings.language)
  })),

  clearProviderRecords: (removeRecords) => {
    if (providerResetInFlight) return providerResetInFlight
    const removal = providerMutationTail.then(async () => {
      providerCatalogRecovery = undefined
      // Settle even failed writes: current memory still identifies newly stored credentials.
      await flushPendingProviderPersistence().catch(() => undefined)
      await providerPersistenceQueue
      const providers = get().providers
      await removeRecords(providers)
      retireProviderRetryState(providers.map(provider => provider.id))
      providerCatalogGuardNeedsRepair = false
      latestProviderPersistence = Promise.resolve()
      latestProviderPersistenceFailed = false
      providerResetRevision++
      set({ providers: [] })
    })
    return providerResetInFlight = removal.finally(() => { providerResetInFlight = undefined })
  },

  clearAll: (signal) => enqueueProviderMutation(async () => {
    if (signal?.aborted) return
    // A portable restore can finish writing before the settings projection reloads.
    const savedProviders = await enqueueProviderStorageOperation(() => loadPersistedProviderMetadata())
    if (signal?.aborted) return
    // An overlapping load could republish old records or write a deferred migration.
    settingsLoadEpoch = { resetting: true }
    try {
      const resetSettings = createResetSettings()
      const providers = [...(savedProviders ?? []), ...get().providers]
      await settleSettingsResetWrites([
        providerCredentialStorage.applyMutations([
          ...LEGACY_DEFAULT_PROVIDER_IDS.map(providerId => ({ providerId, credential: null })),
          ...providers.flatMap(providerCredentialDeletionMutations),
        ]),
        secureKeyValueStorage.removeItem(TAVILY_KEY),
        secureKeyValueStorage.removeItem(GOOGLE_SEARCH_KEY),
        secureKeyValueStorage.removeItem(BING_SEARCH_KEY),
        secureKeyValueStorage.removeItem(CUSTOM_SEARCH_KEY),
        secureKeyValueStorage.removeItem(OBSERVABILITY_SINK_API_KEY),
        clearProviderRuntimeState(providers),
        clearLanguagePreferenceSource(),
      ])
      setServiceLanguage(resetSettings.language)
      const resetProviders: AIProvider[] = []
      set({ settings: resetSettings, providers: resetProviders })
      await settleSettingsResetWrites([
        savePersistedSettings(resetSettings),
        flushPendingProviderPersistence(resetProviders),
      ])
    } finally {
      settingsLoadEpoch = { resetting: false }
    }
  }),
}))

let routingPlanMutationTail: Promise<void> = Promise.resolve()

function routingPlanVersion(plan: ModelRoutingPlan | null | undefined): string {
  return JSON.stringify(plan ? normalizeModelRoutingPlans([plan])![0] : null)
}

function mutateRoutingPlans(id: string, expectedPlan: ModelRoutingPlan | null | undefined, change: (state: SettingsState) => ModelRoutingPlan[]): Promise<void> {
  const expectedVersion = expectedPlan === undefined ? undefined : routingPlanVersion(expectedPlan)
  return runSettingsEdit(() => enqueueRoutingPlanMutation(id, state => {
    if (expectedVersion !== undefined && routingPlanVersion(state.settings.modelRoutingPlans?.find(plan => plan.id === id)) !== expectedVersion) {
      throw new ProviderConfigurationConflictError()
    }
    return change(state)
  }))
}

function enqueueRoutingPlanMutation(id: string, change: (state: SettingsState) => ModelRoutingPlan[]): Promise<void> {
  const resetRevision = getSettingsResetRevision()
  const operation = routingPlanMutationTail.then(async () => {
    if (resetRevision !== getSettingsResetRevision()) throw new Error(SETTINGS_SAVE_SUPERSEDED_BY_CLEAR_ERROR)
    const state = useSettingsStore.getState()
    const previous = state.settings.modelRoutingPlans
    const next = change(state)
    const committedVersion = routingPlanVersion(next.find(plan => plan.id === id))
    useSettingsStore.setState({ settings: { ...state.settings, modelRoutingPlans: next } })
    try { await savePersistedSettings(useSettingsStore.getState().settings) }
    catch (error) {
      // Restore only this collection; a later explicit replacement owns its value.
      if (resetRevision === getSettingsResetRevision()
        && JSON.stringify(useSettingsStore.getState().settings.modelRoutingPlans) === JSON.stringify(next)) {
        useSettingsStore.setState(current => ({ settings: { ...current.settings, modelRoutingPlans: previous } }))
        // Later queued snapshots may contain the failed optimistic route. Repair
        // them after preserving unrelated settings, retaining the original error.
        await savePersistedSettings(useSettingsStore.getState().settings).catch(() => undefined)
      }
      throw error
    }
    if (routingPlanVersion(useSettingsStore.getState().settings.modelRoutingPlans?.find(plan => plan.id === id)) !== committedVersion) {
      throw new ProviderConfigurationConflictError()
    }
  })
  routingPlanMutationTail = operation.catch(() => undefined)
  return operation
}

const scenePlanManagement = createScenePlanManagement({
  read: () => useSettingsStore.getState().settings.scenePlans ?? [],
  publish: scenePlans => useSettingsStore.setState(state => ({ settings: { ...state.settings, scenePlans } })),
  persist: () => savePersistedSettings(useSettingsStore.getState().settings),
  getResetRevision: getSettingsResetRevision,
})

function mergeProviders(saved: readonly AIProvider[]): AIProvider[] {
  return saved.map((provider) => normalizeProvider({ ...provider, apiKey: '' } as AIProvider))
}

function stripLegacySettingsFields(settings: Settings): Settings {
  const currentSettings: Settings & Partial<Record<string, unknown>> = { ...settings }
  const currentKeys = new Set<string>([
    ...Object.keys(defaultSettings),
    ...OPTIONAL_SETTINGS_KEYS_WITHOUT_DEFAULT,
  ])
  for (const key of Object.keys(currentSettings)) {
    if (!currentKeys.has(key)) delete currentSettings[key]
  }
  return currentSettings
}

function normalizeProvider(provider: AIProvider, previous?: AIProvider): AIProvider {
  const models = normalizeProviderModels(provider)
  const manualModels = normalizeProviderManualModels(provider, models)
  const modelAliases = normalizeProviderModelAliases(provider)
  const baseUrl = normalizeProviderBaseUrl(provider)
  const detected = provider.detectedPresetId
    ? { presetId: provider.detectedPresetId, wireProtocol: provider.wireProtocol }
    : detectProviderPreset({ baseUrl, apiKey: provider.apiKey, name: provider.name })
  const selection = normalizeProviderPresetSelection({
    presetId: provider.presetId ?? (provider.id === 'custom-openai' ? 'custom-endpoint' : detected.presetId),
    detectedPresetId: provider.detectedPresetId,
    baseUrl,
    wireProtocol: provider.wireProtocol ?? detected.wireProtocol,
  })
  const presetId = selection.presetId
  const detectedPresetId = provider.detectedPresetId ? normalizeProviderPresetId(provider.detectedPresetId) : detected.presetId
  const preset = getProviderPreset(presetId)
  const credentialGroups = sanitizeCredentialGroups(provider.credentialGroups, { ...provider, models, manualModels, modelAliases } as AIProvider)
  const groupIds = new Set(credentialGroups?.map(group => group.id))
  const upstreams = new Map(provider.modelConfigs?.map(config => [config.id, config.upstreamProvider?.id]))
  const normalized = applyProviderPreset({
    ...provider,
    apiKey: '',
    apiKeySource: undefined,
    baseUrl,
    presetId,
    detectedPresetId,
    detectionStatus: provider.detectionStatus ?? (provider.presetId ? 'manual' : 'detected'),
    capabilities: { ...preset.capabilities, ...provider.capabilities },
    syncPolicy: normalizeProviderSyncPolicy(provider.syncPolicy),
    enabled: provider.enabled ?? false,
    models,
    manualModels,
    modelAliases,
    credentialMode: provider.type === 'xiaomi-mimo' ? provider.credentialMode ?? 'token-plan' : provider.credentialMode,
    tokenPlanRegion: provider.type === 'xiaomi-mimo' ? provider.tokenPlanRegion ?? 'cn' : provider.tokenPlanRegion,
    wireProtocol: presetId === 'custom-endpoint'
      ? selection.wireProtocol
      : provider.type === 'xiaomi-mimo'
        ? provider.wireProtocol ?? 'openai-compatible'
        : undefined,
    clientCompatibilityProfile: normalizeProviderClientCompatibilityMode(provider.clientCompatibilityProfile),
    usageQueryConfiguration: sanitizeProviderUsageQueryConfiguration(provider.usageQueryConfiguration),
    credentialGroups,
    modelConfigs: buildProviderModelConfigsForStorage({ ...provider, credentialGroups }, models, manualModels, modelAliases),
    modelDeploymentOverrides: parseProviderModelDeploymentConfiguration(provider.modelDeploymentOverrides),
    modelDeploymentObservations: providerDeploymentEndpointChanged(previous, provider) ? undefined : filterModelDeploymentObservations(
      parseProviderModelDeploymentObservations(provider.modelDeploymentObservations), (model, item) =>
        (item.credentialGroupId === undefined || groupIds.has(item.credentialGroupId)) && item.upstreamProviderId === upstreams.get(model)),
    lastTestStatus: provider.lastTestStatus ?? 'idle',
    lastModelSyncStatus: provider.lastModelSyncStatus ?? 'idle',
  } as AIProvider, presetId)
  return normalizeProviderCredentialGroups({
    ...normalized,
    apiKey: '',
    credentialGroups,
    modelAvailability: normalized.modelAvailability,
  })
}

function providerDeploymentEndpointChanged(previous: AIProvider | undefined, updates: Partial<AIProvider>): boolean {
  return !!previous && providerDeploymentEndpointKey(previous) !== providerDeploymentEndpointKey({ ...previous, ...updates })
}

async function commitProviderMetadataEdit(project: (providers: AIProvider[]) => AIProvider[], persist: ProviderUpdateOptions['persist']) {
  const read = () => useSettingsStore.getState().providers
  const current = read()
  const next = project(current)
  const retirement = retireChangedProviderEndpoints(current, next)
  if (retirement) await retirement
  const updated = read() === current ? next : project(read())
  persistProvidersSnapshot(updated, persist)
  useSettingsStore.setState({ providers: updated })
}

/** Run inside the credential write queue so old route health cannot race endpoint replacement. */
function retireChangedProviderEndpoints(previous: AIProvider[], next: AIProvider[]): Promise<void> | undefined {
  const oldEndpoints = new Map(previous.map(provider => [provider.id, providerDeploymentEndpointKey(provider)]))
  const changed = next.filter(provider => oldEndpoints.get(provider.id) !== undefined
    && oldEndpoints.get(provider.id) !== providerDeploymentEndpointKey(provider))
  if (!changed.length) return
  return clearProviderEndpointHealth(changed.map(provider => provider.id))
}

function retireProviderRetryState(providerIds: readonly string[]): void {
  for (const providerId of new Set(providerIds)) retireProviderEndpointRetryState(providerId)
}

async function clearProviderEndpointHealth(providerIds: readonly string[]): Promise<void> {
  await settleSettingsResetWrites(providerIds.map(providerId => removeProviderHealthRecordsByProviderId(providerId)))
  retireProviderRetryState(providerIds)
}

function providerSettingsScopeChanged(previous: AIProvider | undefined, updates: Partial<AIProvider>): boolean {
  if (!previous || providerModelScopeConfigurationChanged(previous, updates) || providerDeploymentEndpointChanged(previous, updates)) return true
  if (!Object.hasOwn(updates, 'modelConfigs')) return false
  const upstreams = (provider: Pick<AIProvider, 'modelConfigs'>) => provider.modelConfigs?.flatMap(model =>
    model.upstreamProvider ? [JSON.stringify([model.id, model.upstreamProvider.id])] : []).sort() ?? []
  return JSON.stringify(upstreams(previous)) !== JSON.stringify(upstreams(updates))
}

async function setProviderCredentialWithFeedback(providerId: string, groupId: string | undefined, apiKey: string): Promise<void> {
  const credential = apiKey || null
  const mutations = [{ providerId, groupId, credential }]
  const provider = useSettingsStore.getState().providers.find(item => item.id === providerId)
  if (!provider?.modelDeploymentObservations) {
    await providerCredentialStorage.applyMutations(mutations)
    return
  }
  const before = groupId === undefined ? await providerCredentialStorage.getProviderCredential(providerId)
    : await providerCredentialStorage.getCredentialGroupCredential(providerId, groupId)
  if (before === credential) return
  const groups = new Set(groupId === undefined ? [] : [groupId])
  const scopes = new Set([groupId])
  await withProviderModelAvailabilityChanges([providerId], () => commitProviderCatalogMutation(new Map([[providerId, scopes]]), mutations,
    providers => providers.map(item => item.id === providerId ? normalizeProvider(withoutChangedGroupCatalogs({ ...item,
      modelDeploymentObservations: filterModelDeploymentObservations(item.modelDeploymentObservations, (_, entry) => entry.credentialGroupId !== groupId),
    }, item, groups), item) : item), {}))
}

function normalizeProviderBaseUrl(provider: AIProvider): string | undefined {
  const baseUrl = sanitizeProviderBaseUrl(provider.baseUrl)
  if (provider.type !== 'xiaomi-mimo') return baseUrl || undefined

  const credentialMode = provider.credentialMode ?? 'token-plan'
  const tokenPlanRegion = provider.tokenPlanRegion ?? 'cn'
  const wireProtocol = provider.wireProtocol ?? 'openai-compatible'
  const officialBaseUrl = getXiaomiMimoOfficialBaseUrl(credentialMode, tokenPlanRegion, wireProtocol)
  const baseUrlLower = baseUrl?.toLowerCase()
  const knownOfficialUrls = new Set([
    XIAOMI_MIMO_PAYG_BASE_URL.toLowerCase(),
    getXiaomiMimoOfficialBaseUrl('token-plan', tokenPlanRegion, 'openai-compatible').toLowerCase(),
    getXiaomiMimoOfficialBaseUrl('token-plan', tokenPlanRegion, 'anthropic-compatible').toLowerCase(),
    getXiaomiMimoOfficialBaseUrl('payg', tokenPlanRegion, 'anthropic-compatible').toLowerCase(),
  ])

  if (!baseUrl) return officialBaseUrl
  if (baseUrlLower && knownOfficialUrls.has(baseUrlLower)) {
    return officialBaseUrl
  }
  return baseUrl
}

function providerCredentialMutationsForAdd(provider: AIProvider): ProviderCredentialMutation[] {
  return [
    ...(provider.apiKey ? [{ providerId: provider.id, credential: provider.apiKey }] : []),
    ...(provider.credentialGroups ?? [])
      .filter((group) => Boolean(group.apiKey))
      .map((group) => ({
        providerId: provider.id,
        groupId: group.id,
        credential: group.apiKey as string,
      })),
  ]
}

async function compareProviderCredentialEdits(
  id: string, updates: Partial<AIProvider>, previous: AIProvider | undefined,
  signal: AbortSignal | undefined, beforeMutation: () => void,
): Promise<{ replacedGroupIds: ReadonlySet<string>; changedFeedbackScopes: ReadonlySet<string | undefined> }> {
  const previousIds = new Set(previous?.credentialGroups?.map(group => group.id))
  const hasDeploymentEvidence = !!(previous?.modelDeploymentObservations || updates.modelDeploymentObservations)
  const editedGroups = updates.credentialGroups?.filter(group => group.apiKey && (previousIds.has(group.id) || hasDeploymentEvidence)) ?? []
  const comparePrimary = !!updates.apiKey && hasDeploymentEvidence
  const replacedGroupIds = new Set<string>()
  const changedFeedbackScopes = new Set<string | undefined>()
  if (!editedGroups.length && !comparePrimary) return { replacedGroupIds, changedFeedbackScopes }

  const stored = await providerCredentialStorage.getProviderCredentials(id, editedGroups.map(group => group.id), { signal, beforeRead: beforeMutation })
  beforeMutation()
  const storedGroups = new Map(stored.credentialGroups.map(group => [group.groupId, group.credential]))
  const changedGroups = editedGroups.filter(group => group.apiKey !== storedGroups.get(group.id))
  for (const group of changedGroups) {
    if (previousIds.has(group.id)) replacedGroupIds.add(group.id)
    if (hasDeploymentEvidence) changedFeedbackScopes.add(group.id)
  }
  if (comparePrimary && updates.apiKey !== stored.credential) changedFeedbackScopes.add(undefined)
  return { replacedGroupIds, changedFeedbackScopes }
}

function providerCredentialMutationsForUpdate(
  providerId: string,
  updates: Partial<AIProvider>,
  previous: AIProvider | undefined,
): ProviderCredentialMutation[] {
  const mutations: ProviderCredentialMutation[] = []
  if (updates.apiKey) {
    mutations.push({ providerId, credential: updates.apiKey })
  }
  if (!updates.credentialGroups) return mutations

  const nextIds = new Set(updates.credentialGroups.map((group) => group.id))
  for (const group of previous?.credentialGroups ?? []) {
    if (!nextIds.has(group.id)) {
      mutations.push({ providerId, groupId: group.id, credential: null })
    }
  }
  for (const group of updates.credentialGroups) {
    if (group.apiKey) {
      mutations.push({ providerId, groupId: group.id, credential: group.apiKey })
    }
  }
  return mutations
}

function providerCatalogMutationGroups(mutations: readonly ProviderCredentialMutation[], replaced: ReadonlySet<string>,
  changedFeedbackScopes: ReadonlySet<string | undefined>): Set<string | undefined> {
  return new Set([...replaced, ...changedFeedbackScopes, ...mutations.flatMap(mutation => mutation.groupId && mutation.credential === null ? [mutation.groupId] : [])])
}

function providerCredentialDeletionMutations(provider: AIProvider): ProviderCredentialMutation[] {
  return [
    { providerId: provider.id, credential: null },
    ...(provider.credentialGroups ?? []).map((group) => ({
      providerId: provider.id,
      groupId: group.id,
      credential: null,
    })),
  ]
}

function normalizeYieldEvery(value: number | undefined): number {
  return Math.max(1, Math.floor(value ?? 8))
}

async function yieldToUi(): Promise<void> {
  if (AppState.currentState !== 'active') return
  await new Promise<void>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let appStateSubscription: { remove: () => void } | null = null
    const settle = () => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      appStateSubscription?.remove()
      resolve()
    }
    appStateSubscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') settle()
    })
    timer = setTimeout(settle, 0)
  })
}

function throwIfProviderOperationAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  if (signal.reason !== undefined) throw signal.reason
  throw Object.assign(new Error('Provider operation cancelled'), { name: 'AbortError' })
}

async function collectInvalidProviders(
  providers: AIProvider[],
  hydrateProvider: (provider: AIProvider) => Promise<AIProvider | null>
): Promise<AIProvider[]> {
  const entries = await Promise.all(providers.map(async (provider) => ({
    stored: provider,
    hydrated: await hydrateProvider(provider) ?? provider,
  })))
  return entries
    .filter(({ hydrated }) => isInvalidProviderConfiguration(hydrated))
    .map(({ stored }) => stored)
}

async function clearProviderRuntimeArtifacts(providerId: string, reason: string): Promise<void> {
  await settleSettingsResetWrites([
    clearProviderEndpointHealth([providerId]),
    invalidateCompactStatesByProvider(providerId, reason),
  ])
  const { providerModelAvailabilityRuntime } = await import('@/bootstrap/providerModelAvailabilityRuntime')
  await providerModelAvailabilityRuntime.withProviderMutation(providerId, async () => undefined, true)
}

async function clearProviderRuntimeState(providers: readonly Pick<AIProvider, 'id'>[]): Promise<void> {
  await settleSettingsResetWrites([
    clearProviderHealthSnapshot(),
    invalidateAllCompactStates('providers_cleared'),
    import('@/bootstrap/providerModelAvailabilityRuntime').then(({ providerModelAvailabilityRuntime }) => providerModelAvailabilityRuntime.clear()),
  ])
  retireProviderRetryState(providers.map(provider => provider.id))
}

async function settleSettingsResetWrites(writes: readonly Promise<unknown>[]): Promise<void> {
  // A rejected write must not release the recovery lock while sibling writes are still running.
  const results = await Promise.allSettled(writes)
  const failure = results.find(result => result.status === 'rejected')
  if (failure) throw failure.reason
}

function isInvalidProviderConfiguration(provider: AIProvider): boolean {
  const credential = providerPrimaryCredential(provider)
  if (!credential) return true
  return !!getProviderConfigIssue(provider, credential)
}

function providerPrimaryCredential(provider: AIProvider): string {
  return provider.apiKey.trim() || provider.credentialGroups?.find((group) => group.apiKey?.trim())?.apiKey?.trim() || ''
}

function sanitizeCredentialGroups(groups: ProviderCredentialGroup[] | undefined, provider: AIProvider): ProviderCredentialGroup[] {
  return (groups ?? []).map((group, index) => ({
    ...group,
    id: group.id || `group-${index + 1}`,
    label: group.label || st('apiKeyPanel.groupName', { index: index + 1 }),
    apiKey: '',
    enabled: group.enabled ?? true,
    availableModels: group.availableModels?.length ? normalizeCredentialGroupModelsForStorage(group, provider) : [],
    failureCount: group.failureCount ?? 0,
  }))
}

function withoutChangedGroupCatalogs(next: AIProvider, previous: AIProvider, replacedGroupIds: ReadonlySet<string> = new Set()): AIProvider {
  const previousGroups = new Map(previous.credentialGroups?.map(group => [group.id, group]))
  const nextIds = new Set(next.credentialGroups?.map(group => group.id))
  const deletedGroups = [...previousGroups.values()].filter(group => !nextIds.has(group.id))
  if (!replacedGroupIds.size && !deletedGroups.some(group => hasCredentialModelCatalog(group) || group.invalidatedCatalogModels?.length)) return next

  const removedModels = new Set<string>()
  const deletedCatalogModels = deletedGroups.flatMap(group => [...(group.availableModels ?? []), ...catalogHistory(group.invalidatedCatalogModels)])
  // Removed groups cannot carry their history, including across a save with no keys.
  const invalidatedCatalogModels = uniqueStrings([...catalogHistory(previous.invalidatedCatalogModels),
    ...catalogHistory(next.invalidatedCatalogModels), ...deletedCatalogModels])
  for (const model of deletedCatalogModels) removedModels.add(model.trim())
  const credentialGroups = (next.credentialGroups ?? []).map(group => {
    if (!replacedGroupIds.has(group.id)) return group
    const replaced = previousGroups.get(group.id)
    for (const model of replaced?.availableModels ?? []) removedModels.add(model.trim())
    // Keep the affected IDs separate from availability so an unknown key cannot revive them.
    const earlier = catalogHistory(replaced?.invalidatedCatalogModels)
    const invalidated = uniqueStrings([...earlier, ...(replaced?.availableModels ?? [])])
    return { ...group, availableModels: [], modelCatalogKnown: false, invalidatedCatalogModels: invalidated.length ? invalidated : undefined,
      lastUsedAt: undefined, lastFailureAt: undefined, failureCount: 0,
      lastModelSyncAt: undefined, lastModelSyncStatus: undefined, lastModelSyncMessage: undefined, lastModelSyncCode: undefined }
  })
  for (const group of credentialGroups) {
    for (const model of group.availableModels ?? []) removedModels.delete(model.trim())
  }
  const keepConfig = new Set([...getProviderManualModels(next), ...(next.modelAliases ?? []).map(alias => alias.model.trim())])
  const enabledGroups = credentialGroups.filter(group => group.enabled)
  return {
    ...next, credentialGroups, invalidatedCatalogModels: invalidatedCatalogModels.length ? invalidatedCatalogModels : undefined,
    models: next.models.filter(model => !removedModels.has(model.trim())),
    modelConfigs: next.modelConfigs?.filter(config => !removedModels.has(config.id.trim()) || keepConfig.has(config.id.trim())),
    modelCatalogKnown: credentialGroups.some(hasCredentialModelCatalog),
    lastModelSyncStatus: enabledGroups.some(group => group.lastModelSyncStatus === 'ok') ? 'ok'
      : enabledGroups.some(group => group.lastModelSyncStatus === 'bad') ? 'bad' : 'idle',
    lastModelSyncAt: undefined, lastModelSyncMessage: undefined, lastModelSyncCode: undefined,
  }
}

function catalogHistory(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
}

function normalizeProviderModels(provider: AIProvider): string[] {
  const models = normalizeProviderModelsForStorage(provider)
  const existing = models.filter((model) => {
    const config = getModelConfig(model, provider.type, provider)
    return !config.deprecated
  })
  const seen = new Set<string>()
  return existing.filter((model) => {
    if (seen.has(model)) return false
    seen.add(model)
    return true
  })
}

function normalizeProviderManualModels(provider: AIProvider, normalizedModels: string[]): string[] {
  let source = Array.isArray(provider.manualModels) ? provider.manualModels : []
  if (!Array.isArray(provider.manualModels) && !hasRemoteProviderModelEvidence(provider)) {
    // A key still owns its catalog when disabled. Only infer unowned models as manual entries.
    const ownedModels = new Set(provider.credentialGroups?.flatMap(group => group.availableModels?.map(model => model.trim()) ?? []))
    source = normalizedModels.filter(model => !ownedModels.has(model))
  }
  const cleaned = clearHistoricalInjectedProviderModels({ ...provider, models: source })
  return uniqueStrings(cleaned.filter((model) => !getModelConfig(model, provider.type, provider).deprecated))
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>()
  return values
    .map((value) => value.trim())
    .filter((value) => {
      if (!value || seen.has(value)) return false
      seen.add(value)
      return true
    })
}
