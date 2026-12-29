import { createPortableDataResetRuntime, PortableUsagePreservationError } from '@/modules/data-management'
import { createSqliteAssistantRunPersistence, createSqliteAgentDefinitionRepository } from '@/modules/assistant-runtime'
import { createExpoSqliteDatabaseProvider } from '@/platform/storage'
import type { AIProvider } from '@/types/providerContracts'
import {
  APPLICATION_DATA_STORAGE_KEYS,
  deleteApplicationDataRecord,
  readApplicationDataRecord,
  removeRawApplicationDataRecords,
} from '@/bootstrap/applicationDataRecords'
import { logStorageOperationFailure } from '@/services/runtimeHealthLog'
import { clearRuntimeLog } from '@/platform/native/runtimeLog'
import { clearStagedApkDownloads } from '@/services/apkInstallCache'
import { clearLanguagePreferenceSource } from '@/i18n/languagePreference'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import { portableKnowledgeSnapshot } from './knowledgePortableSnapshot'
import { withKnowledgeImportsSuspended } from './knowledgeImportLifecycle'
import { withSettledPortableImport } from './portableImportRecovery'
import { ensureLegacyUsageImported } from './usageStatisticsRuntime'
import { clearProviderHealthSnapshot } from './providerHealthRepository'
import { providerModelAvailabilityRuntime } from './providerModelAvailabilityRuntime'
import { clearAllCompactStates } from './providerCompactStateRepository'
import { clearCompactUsageRecords } from './providerCompactUsage'
import { clearLocalEmbeddingModelData } from './localModelRuntime'
import {
  clearKnownObservabilitySecureKeys,
  clearKnownSearchSecureKeys,
  providerCredentialStorage,
} from './secureCredentialStorage'
import { clearTavernSnapshot } from './tavernWorkspace'
import { clearConversationComposerDraftPersistence } from './conversationComposerDrafts'
import { agentTaskPlans } from './agentTaskPlans'
import { documentLibrary } from './documentLibrary'
import { assistantRunBudgetStore } from './assistantRunGovernance'
import { clearToolchainRegistrationRecords } from './toolchainControlPlane'
import { clearConversationSkillRecords } from './conversationSkills'
import { clearMcpServerRecords } from './mcpCatalog'
import { agentTaskScheduling } from './agentTaskScheduling'

interface PortableDataResetSnapshot {
  providers: readonly AIProvider[]
}

const assistantRunPersistence = createSqliteAssistantRunPersistence(
  createExpoSqliteDatabaseProvider(),
)
const agentDefinitions = createSqliteAgentDefinitionRepository(createExpoSqliteDatabaseProvider())

const RESET_RAW_STORAGE_KEYS = Object.freeze([
  // Queued record owners clear their own persisted data after any pending writes.
  // Provider metadata supplies the secure key inventory until credential cleanup succeeds.
  // Local embedding model state is cleared by its own artifact cleanup.
  ...Object.values(APPLICATION_DATA_STORAGE_KEYS).filter(key => (
    key !== APPLICATION_DATA_STORAGE_KEYS.ACTIVE_CONVERSATION
    && key !== APPLICATION_DATA_STORAGE_KEYS.COMPOSER_DRAFTS
    && key !== APPLICATION_DATA_STORAGE_KEYS.AGENT_TASK_PLANS
    && key !== APPLICATION_DATA_STORAGE_KEYS.PROVIDERS
    && key !== APPLICATION_DATA_STORAGE_KEYS.SETTINGS
    && key !== APPLICATION_DATA_STORAGE_KEYS.TOOLCHAIN_REGISTERED_CATALOG
    && key !== APPLICATION_DATA_STORAGE_KEYS.SKILLS
    && key !== APPLICATION_DATA_STORAGE_KEYS.MCP_SERVERS
  )),
  '@islemind/provider-health',
])

export const portableDataResetRuntime = createPortableDataResetRuntime<PortableDataResetSnapshot>({
  runGuarded: (clear) => agentTaskScheduling.withSuspended(
    () => withSettledPortableImport(() => withKnowledgeImportsSuspended(clear)),
  ),
  async prepare() {
    const providers = await readApplicationDataRecord<AIProvider[]>('PROVIDERS') ?? []
    // Until the first import commits, old replies may be the only copy of retained usage.
    try {
      await ensureLegacyUsageImported()
    } catch {
      throw new PortableUsagePreservationError()
    }
    return { providers }
  },
  // A failed draft deletion must leave its chat and document owners intact.
  beforeClear: clearConversationComposerDraftPersistence,
  participants: [
    {
      id: 'language-preference',
      clear: async () => clearLanguagePreferenceSource(),
    },
    {
      id: 'raw-application-records',
      clear: async () => removeRawApplicationDataRecords(RESET_RAW_STORAGE_KEYS),
    },
    {
      id: 'toolchain-registrations',
      clear: clearToolchainRegistrationRecords,
    },
    {
      id: 'skills',
      clear: clearConversationSkillRecords,
    },
    {
      id: 'mcp-servers',
      clear: clearMcpServerRecords,
    },
    {
      id: 'settings',
      clear: () => useSettingsStore.getState().clearSettingsRecord(() => deleteApplicationDataRecord('SETTINGS')),
    },
    {
      id: 'conversations',
      clear: () => useChatStore.getState().clearAll('local-data-reset'),
    },
    {
      id: 'saved-documents',
      clear: () => documentLibrary.clear(),
    },
    {
      id: 'assistant-runs',
      clear: async () => assistantRunPersistence.clear(),
    },
    {
      id: 'agent-task-plans',
      clear: agentTaskPlans.clear,
    },
    {
      id: 'agent-definitions',
      clear: () => agentDefinitions.clear(),
    },
    {
      id: 'agent-task-schedules',
      clear: agentTaskScheduling.clearData,
    },
    {
      id: 'assistant-run-budgets',
      clear: () => assistantRunBudgetStore.clear(),
    },
    {
      id: 'provider-health',
      clear: async () => clearProviderHealthSnapshot(),
    },
    {
      id: 'knowledge',
      clear: async () => portableKnowledgeSnapshot.importSnapshot({
        memories: [],
        documents: [],
        chunks: [],
      }),
    },
    {
      id: 'workspaces',
      clear: async () => clearTavernSnapshot(),
    },
    {
      id: 'local-embedding-artifacts',
      clear: clearLocalEmbeddingModelData,
    },
    {
      id: 'provider-compact-state',
      clear: clearCompactStateArtifacts,
    },
    {
      id: 'staged-apk-downloads',
      clear: async () => { await clearStagedApkDownloads() },
    },
    {
      id: 'runtime-log',
      clear: async () => clearRuntimeLog(),
    },
    {
      id: 'provider-credentials',
      clear(snapshot) {
        return providerModelAvailabilityRuntime.clear(() => useSettingsStore.getState().clearProviderRecords(async (currentProviders) => {
          const savedProviders = await readApplicationDataRecord<AIProvider[]>('PROVIDERS') ?? []
          const groupsByProvider = new Map<string, Set<string>>()
          for (const provider of [...snapshot.providers, ...savedProviders, ...currentProviders]) {
            const groupIds = groupsByProvider.get(provider.id) ?? new Set<string>()
            for (const group of provider.credentialGroups ?? []) groupIds.add(group.id)
            groupsByProvider.set(provider.id, groupIds)
          }
          await providerCredentialStorage.replaceCredentials({
            current: Array.from(groupsByProvider, ([providerId, groupIds]) => ({ providerId, credentialGroupIds: [...groupIds] })),
            replacement: [],
          })
          await deleteApplicationDataRecord('PROVIDERS')
        }))
      },
    },
    {
      id: 'search-credentials',
      clear: async () => clearKnownSearchSecureKeys(),
    },
    {
      id: 'observability-credentials',
      clear: async () => clearKnownObservabilitySecureKeys(),
    },
  ],
  reportFailure: (error) => logStorageOperationFailure({
    operation: 'clear',
    detail: 'portableDataResetRuntime',
    error,
  }),
})

export async function clearAllData(): Promise<void> {
  return portableDataResetRuntime.clearAllData()
}

async function clearCompactStateArtifacts(): Promise<void> {
  clearCompactUsageRecords()
  await clearAllCompactStates()
}
