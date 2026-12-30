import {
  beginPortableImportParticipant,
  completePortableImportParticipant,
  completePortableImportRestoreParticipant,
  createPortableImportRecoveryEnvelope,
  markPortableImportCommitted,
  markPortableImportParticipantPrepared,
  markPortableImportPrepared,
  markPortableImportRestoredWithoutEffects,
  requirePortableImportRollback,
  type PortableImportRecoveryEnvelopeV1,
} from '@/core'
import {
  createAsyncStoragePortableImportRecoveryStore,
  createExpoSqliteDatabaseProvider,
  createSqlitePortableImportRecoveryBlobStorage,
  type PortableImportRecoveryStore,
} from '@/platform/storage'
import { isMessageResponseActive, sameConversationReplacementSnapshot } from '@/modules/conversations'
import type { Conversation } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'
import type { SkillDefinition } from '@/types/skillContracts'
import type { McpServerConfig } from '@/types/mcpContracts'
import type { LanguagePreferenceSource } from '@/i18n/languagePreference'
import {
  KnowledgeImportOwnershipError,
  KnowledgeSnapshotConflictError,
  type KnowledgeRepositorySnapshot,
  type PortableKnowledgeSnapshot,
  type SelectiveKnowledgeRestoreTargets,
} from '@/modules/knowledge'
import { PortableImportRecoveryPendingError, type PortableBackupCategory, type PortableBackupSelection, type PortableDataImportOptions, type PortableDataRecoveryResult } from '@/modules/data-management'
import {
  LEGACY_USAGE_PORTABLE_SNAPSHOT_SCHEMA,
  parseUsagePortableSnapshot,
  sameUsagePortableSnapshot,
  USAGE_PORTABLE_SNAPSHOT_SCHEMA,
  UsageRecordRepositoryDataError,
  UsageSnapshotConflictError,
  type UsagePortableSnapshot,
} from '@/modules/diagnostics'
import { providerDeploymentEndpointKey, retireProviderEndpointRetryState, type ProviderCredentialMutation, type ProviderCredentialSlot } from '@/modules/providers'
import type { TavernSnapshot } from '@/modules/workspaces'
import { conversationPersistence } from './conversationPersistence'
import {
  knowledgeRepository,
  replaceKnowledgeContextSnapshot,
} from './knowledgeRepository'
import { portableKnowledgeSnapshot } from './knowledgePortableSnapshot'
import {
  KNOWN_SEARCH_SECURE_KEYS,
  OBSERVABILITY_SINK_API_KEY,
  providerCredentialStorage,
  secureKeyValueStorage,
} from './secureCredentialStorage'
import { removeProviderHealthRecordsByProviderId } from './providerHealthRepository'
import { clearAllCompactStates } from './providerCompactStateRepository'
import { clearCompactUsageRecords } from './providerCompactUsage'
import {
  cleanupPortableTavernWorkspaceBackup,
  importPortableTavernWorkspaceState,
  matchesTavernRestoreSourceRevision,
  resolvePortableTavernWorkspaceBackupId,
  restorePortableTavernWorkspaceBackup,
} from './tavernWorkspace'
import { clearRuntimeLog } from '@/platform/native/runtimeLog'
import { usagePortableSnapshotRepository } from './usageStatisticsRuntime'
import { DocumentConflictError, matchesSavedDocumentRevisions, parseSavedDocuments, type SavedDocument } from '@/modules/documents'
import { documentLibrary } from './documentLibrary'
import { createSqliteAssistantRunPersistence, parseAgentDefinitions, type AgentDefinition } from '@/modules/assistant-runtime'
import { agentDefinitionRepository } from './agentDefinitionRepository'
import { AgentDefinitionConflictError } from '@/modules/assistant-runtime'
import { readSqliteAgentTaskRevisionPins } from '@/modules/tasks'
import { logStorageOperationFailure } from '@/services/runtimeHealthLog'
import { listActiveStreamConversationIds } from '@/services/chatStreamLifecycle'
import {
  isConversationStorePersistenceBound,
  isConversationStoreRestoreBlocked,
  notifyConversationEditorInvalidation,
  withConversationStoreRestore,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'

const PARTICIPANT_IDS = Object.freeze([
  'workspaces',
  'application_records',
  'conversations',
  'secure_state',
  'knowledge',
  'usage',
  'documents',
  'agent_definitions',
] as const)
const LEGACY_PARTICIPANT_IDS = Object.freeze(PARTICIPANT_IDS.slice(0, 5))
const USAGE_PARTICIPANT_IDS = Object.freeze(PARTICIPANT_IDS.slice(0, 6))
const DOCUMENT_PARTICIPANT_IDS = Object.freeze(PARTICIPANT_IDS.slice(0, 7))

const APPLICATION_RECORD_KEYS = Object.freeze({
  settings: '@islemind/settings',
  providers: '@islemind/providers',
  skills: '@islemind/skills',
  mcpServers: '@islemind/mcp-servers',
  languageSource: '@islemind/language-source',
} as const)

const APPLICATION_RECORD_BACKUP_SCHEMA =
  'islemind.portable-import-application-records.v1'
const CONVERSATION_BACKUP_SCHEMA =
  'islemind.portable-import-conversations.v1'
const KNOWLEDGE_BACKUP_SCHEMA =
  'islemind.portable-import-knowledge.v1'
const USAGE_BACKUP_SCHEMA =
  'islemind.portable-import-usage.v1'
const DOCUMENT_BACKUP_SCHEMA = 'islemind.portable-import-documents.v1'
const AGENT_BACKUP_SCHEMA = 'islemind.portable-import-agent-definitions.v1'
const WORKSPACE_PLAN_SCHEMA =
  'islemind.portable-import-workspaces.v1'
const SECURE_MANIFEST_SCHEMA =
  'islemind.portable-import-secure-manifest.v1'
const SECURE_SIDECAR_NULL = 'islemind.portable-import-secret.v1:null'
const SECURE_SIDECAR_VALUE_PREFIX = 'islemind.portable-import-secret.v1:value:'
const SECURE_SIDECAR_KEY_PREFIX = 'islemind.recovery.portable-import.v1.'
const MAX_SECURE_ITEMS = 4_096
let portableImportOperationSequence = 0

export interface PortableApplicationImportPlan {
  readonly portableSource: string
  readonly selection: Required<PortableBackupSelection>
  readonly preserveSecureState: boolean
  readonly conversations: readonly Conversation[]
  readonly conversationMergeBase?: readonly Conversation[]
  readonly settings: Settings | null | undefined
  readonly languagePreferenceSource?: LanguagePreferenceSource
  readonly providerMetadata: readonly AIProvider[]
  readonly providerMergeBase?: readonly AIProvider[] | null
  readonly credentialProviders: readonly AIProvider[]
  readonly skills: readonly SkillDefinition[]
  readonly skillMergeBase?: readonly SkillDefinition[] | null
  readonly mcpServers: readonly McpServerConfig[]
  readonly mcpServerMergeBase?: readonly McpServerConfig[] | null
  readonly knowledge?: Partial<PortableKnowledgeSnapshot>
  readonly reviewedKnowledgeRevision?: string
  readonly reviewedKnowledgeTargets?: SelectiveKnowledgeRestoreTargets
  readonly usage?: UsagePortableSnapshot
  readonly reviewedUsage?: UsagePortableSnapshot
  readonly savedDocuments?: readonly SavedDocument[]
  readonly reviewedDocumentRevisions?: ReadonlyMap<string, string | null>
  readonly agentDefinitions?: readonly AgentDefinition[]
  readonly reviewedAgentDefinitions?: readonly AgentDefinition[]
  readonly tavernEntries: readonly {
    readonly scopeId?: string
    readonly snapshot: Partial<TavernSnapshot> | undefined
  }[]
  readonly tavernActiveScopeLinks: Readonly<Record<string, string>>
  readonly tavernMergeBaseRevision?: number
  readonly conversationIds: readonly string[]
}

export interface PortableImportRecoveryParticipant<Plan> {
  readonly id: string
  prepare(
    plan: Plan,
    envelope: PortableImportRecoveryEnvelopeV1,
    signal?: AbortSignal,
  ): Promise<string>
  apply(envelope: PortableImportRecoveryEnvelopeV1, signal?: AbortSignal): Promise<void>
  restore(envelope: PortableImportRecoveryEnvelopeV1): Promise<void>
  cleanup(envelope: PortableImportRecoveryEnvelopeV1): Promise<void>
}

export interface PortableImportRecoveryCoordinatorDependencies<Plan> {
  readonly store: PortableImportRecoveryStore
  readonly participants: readonly PortableImportRecoveryParticipant<Plan>[]
  readonly now: () => number
  readonly createOperationId: () => string
  readonly sourceText: (plan: Plan) => string
  readonly postCommit: (envelope: PortableImportRecoveryEnvelopeV1) => Promise<void>
}

export type PortableImportRecoveryExecutionResult = Readonly<PortableDataRecoveryResult>

export type InterruptedPortableImportRecoveryResult = Readonly<{
  status: 'none' | 'restored' | 'committed' | 'recovery_required'
  settingsRefreshPending?: true
}>

type PortableRecoveryResult = PortableImportRecoveryExecutionResult | InterruptedPortableImportRecoveryResult
type PortableImportRecoveryOptions = Pick<PortableDataImportOptions, 'signal' | 'onRestoreAdmitted'>
type PortableRecoveryGuard<Result extends PortableRecoveryResult> = (work: () => Promise<Result>) => Promise<Result>

class PortableImportParticipantApplyError extends Error {
  constructor(readonly effectPossible: boolean) {
    super('A portable import participant failed.')
    this.name = 'PortableImportParticipantApplyError'
  }
}

class PortableImportPreparationError extends Error {
  constructor(readonly reason: 'protected_storage_required' | 'usage_unreadable', message: string) {
    super(message)
    this.name = 'PortableImportPreparationError'
  }
}

class PortableImportPreviewChangedError extends Error {
  readonly name = 'PortableImportPreviewChangedError'
}

export function createPortableImportRecoveryCoordinator<Plan>(
  dependencies: PortableImportRecoveryCoordinatorDependencies<Plan>,
) {
  const participantIds = dependencies.participants.map((participant) => participant.id)
  if (
    participantIds.length === 0 ||
    new Set(participantIds).size !== participantIds.length
  ) {
    throw new TypeError('The portable import recovery participants are invalid.')
  }

  async function persistTransition(
    previous: PortableImportRecoveryEnvelopeV1,
    next: PortableImportRecoveryEnvelopeV1,
  ): Promise<PortableImportRecoveryEnvelopeV1> {
    await dependencies.store.writeEnvelope(next, previous.revision)
    return next
  }

  async function cleanupAndRemove(
    envelope: PortableImportRecoveryEnvelopeV1,
  ): Promise<boolean> {
    try {
      for (const participant of dependencies.participants) {
        await participant.cleanup(envelope)
      }
      await dependencies.store.removeEnvelope(envelope.revision)
      return true
    } catch {
      return false
    }
  }

  async function rollback(
    initial: PortableImportRecoveryEnvelopeV1,
  ): Promise<boolean> {
    let envelope = initial
    try {
      while (envelope.phase === 'rollback_required') {
        const index = envelope.restoreParticipantIndex
        if (index === undefined) return false
        await dependencies.participants[index].restore(envelope)
        envelope = await persistTransition(
          envelope,
          completePortableImportRestoreParticipant(
            envelope,
            index,
            dependencies.now(),
          ),
        )
      }
      return envelope.phase === 'restored' && await cleanupAndRemove(envelope)
    } catch {
      return false
    }
  }

  async function recoverLocked(): Promise<InterruptedPortableImportRecoveryResult> {
    let envelope = await dependencies.store.readEnvelope()
    if (!envelope) return { status: 'none' }
    if (!isSupportedPortableImportParticipantList(envelope.participants, participantIds)) {
      return { status: 'recovery_required' }
    }

    try {
      if (envelope.phase === 'preparing' || envelope.phase === 'prepared') {
        envelope = await persistTransition(
          envelope,
          markPortableImportRestoredWithoutEffects(envelope, dependencies.now()),
        )
      } else if (envelope.phase === 'applying') {
        const restoreIndex = envelope.activeParticipantIndex ??
          envelope.appliedParticipantCount - 1
        if (restoreIndex < 0) {
          envelope = await persistTransition(
            envelope,
            markPortableImportRestoredWithoutEffects(envelope, dependencies.now()),
          )
        } else {
          envelope = await persistTransition(
            envelope,
            requirePortableImportRollback(envelope, restoreIndex, dependencies.now()),
          )
        }
      }

      if (envelope.phase === 'rollback_required') {
        return await rollback(envelope)
          ? { status: 'restored' }
          : { status: 'recovery_required' }
      }
      if (envelope.phase === 'restored') {
        return await cleanupAndRemove(envelope)
          ? { status: 'restored' }
          : { status: 'recovery_required' }
      }
      if (envelope.phase === 'committed') {
        await dependencies.postCommit(envelope)
        return await cleanupAndRemove(envelope)
          ? { status: 'committed' }
          : { status: 'recovery_required' }
      }
      return { status: 'recovery_required' }
    } catch {
      return { status: 'recovery_required' }
    }
  }

  return Object.freeze({
    recover(guard?: PortableRecoveryGuard<InterruptedPortableImportRecoveryResult>): Promise<InterruptedPortableImportRecoveryResult> {
      return dependencies.store.runExclusive(() => guard ? guard(recoverLocked) : recoverLocked())
    },
    async importPlan(
      buildPlan: () => Plan | undefined | Promise<Plan | undefined>,
      options: PortableImportRecoveryOptions = {},
      guard?: PortableRecoveryGuard<PortableImportRecoveryExecutionResult>,
    ): Promise<PortableImportRecoveryExecutionResult> {
      const importLocked = async (): Promise<PortableImportRecoveryExecutionResult> => {
        const pending = await recoverLocked()
        if (pending.status === 'recovery_required') {
          return { status: 'recovery_required', cancellationObserved: false }
        }
        if (options.signal?.aborted) {
          return { status: 'rolled_back', cancellationObserved: true }
        }

        // Build from live data only after any preceding clear or restore has settled.
        let plan: Plan | undefined
        try {
          plan = await buildPlan()
        } catch (error) {
          return { status: 'rolled_back', cancellationObserved: isCancellation(error, options.signal) }
        }
        if (options.signal?.aborted) {
          return { status: 'rolled_back', cancellationObserved: true }
        }
        if (plan === undefined) {
          return { status: 'rolled_back', cancellationObserved: false, reason: 'preview_changed' }
        }
        const sourceDigest = await dependencies.store.digest(dependencies.sourceText(plan))
        if (options.signal?.aborted) {
          return { status: 'rolled_back', cancellationObserved: true }
        }
        let envelope = createPortableImportRecoveryEnvelope({
          operationId: dependencies.createOperationId(),
          sourceDigest,
          participants: participantIds,
          now: dependencies.now(),
        })
        await dependencies.store.writeEnvelope(envelope, null)

        try {
          for (const participant of dependencies.participants) {
            throwIfCancelled(options.signal)
            const backupDigest = await participant.prepare(plan, envelope, options.signal)
            envelope = await persistTransition(
              envelope,
              markPortableImportParticipantPrepared(
                envelope,
                participant.id,
                backupDigest,
                dependencies.now(),
              ),
            )
          }
          envelope = await persistTransition(
            envelope,
            markPortableImportPrepared(envelope, dependencies.now()),
          )
          throwIfCancelled(options.signal)
        } catch (error) {
          const cancellationObserved = isCancellation(error, options.signal)
          try {
            envelope = await persistTransition(
              envelope,
              markPortableImportRestoredWithoutEffects(envelope, dependencies.now()),
            )
          } catch {
            return { status: 'recovery_required', cancellationObserved }
          }
          return await cleanupAndRemove(envelope)
            ? {
                status: 'rolled_back',
                cancellationObserved,
                ...(error instanceof PortableImportPreparationError
                  ? { reason: error.reason }
                  : error instanceof PortableImportPreviewChangedError && !cancellationObserved
                    ? { reason: 'preview_changed' as const }
                  : {}),
              }
            : { status: 'recovery_required', cancellationObserved }
        }

        for (let index = 0; index < dependencies.participants.length; index += 1) {
          if (options.signal?.aborted) {
            if (index === 0) {
              envelope = await persistTransition(
                envelope,
                markPortableImportRestoredWithoutEffects(envelope, dependencies.now()),
              )
              return await cleanupAndRemove(envelope)
                ? { status: 'rolled_back', cancellationObserved: true }
                : { status: 'recovery_required', cancellationObserved: true }
            }
            envelope = await persistTransition(
              envelope,
              requirePortableImportRollback(envelope, index - 1, dependencies.now()),
            )
            return await rollback(envelope)
              ? { status: 'rolled_back', cancellationObserved: true }
              : { status: 'recovery_required', cancellationObserved: true }
          }

          envelope = await persistTransition(
            envelope,
            beginPortableImportParticipant(envelope, index, dependencies.now()),
          )
          try {
            await dependencies.participants[index].apply(envelope, options.signal)
            envelope = await persistTransition(
              envelope,
              completePortableImportParticipant(envelope, index, dependencies.now()),
            )
          } catch (error) {
            const cancellationObserved = isCancellation(error, options.signal)
            const previewChanged = error instanceof PortableImportPreviewChangedError
            const currentEffectPossible = !previewChanged && !(
              error instanceof PortableImportParticipantApplyError &&
              !error.effectPossible
            )
            const rolledBack = {
              status: 'rolled_back' as const,
              cancellationObserved,
              ...(previewChanged && !cancellationObserved ? { reason: 'preview_changed' as const } : {}),
            }
            const restoreIndex = currentEffectPossible ? index : index - 1
            if (restoreIndex < 0) {
              envelope = await persistTransition(
                envelope,
                markPortableImportRestoredWithoutEffects(envelope, dependencies.now()),
              )
              return await cleanupAndRemove(envelope)
                ? rolledBack
                : { status: 'recovery_required', cancellationObserved }
            }
            envelope = await persistTransition(
              envelope,
              requirePortableImportRollback(envelope, restoreIndex, dependencies.now()),
            )
            return await rollback(envelope)
              ? rolledBack
              : { status: 'recovery_required', cancellationObserved }
          }
        }

        envelope = await persistTransition(
          envelope,
          markPortableImportCommitted(envelope, dependencies.now()),
        )
        try {
          await dependencies.postCommit(envelope)
        } catch {
          return { status: 'recovery_required', cancellationObserved: Boolean(options.signal?.aborted) }
        }
        return await cleanupAndRemove(envelope)
          ? { status: 'committed', cancellationObserved: Boolean(options.signal?.aborted) }
          : { status: 'recovery_required', cancellationObserved: Boolean(options.signal?.aborted) }
      }
      let admitted = false
      try {
        return await dependencies.store.runExclusive(() => {
          admitted = true
          options.onRestoreAdmitted?.()
          return guard ? guard(importLocked) : importLocked()
        }, options.signal)
      } catch (error) {
        if (!admitted && options.signal?.aborted && (error === options.signal.reason || isCancellation(error))) {
          return { status: 'rolled_back', cancellationObserved: true, reason: 'cancelled_waiting_for_lock' }
        }
        throw error
      }
    },
  })
}

function isSupportedPortableImportParticipantList(
  persisted: readonly string[],
  current: readonly string[],
): boolean {
  return sameStrings(persisted, current) || (
    sameStrings(current, PARTICIPANT_IDS) &&
    (sameStrings(persisted, LEGACY_PARTICIPANT_IDS) || sameStrings(persisted, USAGE_PARTICIPANT_IDS) || sameStrings(persisted, DOCUMENT_PARTICIPANT_IDS))
  )
}

const recoveryDatabase = createExpoSqliteDatabaseProvider()
const assistantRuns = createSqliteAssistantRunPersistence(recoveryDatabase)
const recoveryStore = createAsyncStoragePortableImportRecoveryStore({
  blobStorage: createSqlitePortableImportRecoveryBlobStorage(recoveryDatabase),
})
function createProductionCoordinator(conversationChanges: Set<string>) {
  const productionParticipants = createProductionParticipants(recoveryStore, conversationChanges)
  const productionCoordinator = createPortableImportRecoveryCoordinator({
    store: recoveryStore,
    participants: productionParticipants,
    now: () => Date.now(),
    createOperationId: createPortableImportOperationId,
    sourceText: (plan: PortableApplicationImportPlan) => plan.portableSource,
    postCommit: async (envelope) => {
      // Do not wait for cleanup: the restored transcript is final once the journal commits.
      invalidateConversationEditors(conversationChanges)
      // Sidecar cleanup starts only after post-commit work succeeds.
      const raw = await readVerifiedBlobIfPresent(recoveryStore, envelope, PARTICIPANT_IDS[1])
      if (raw === undefined) return
      const backup = parseApplicationRecordBackup(raw)
      const record = backup.records.find(item => item.key === APPLICATION_RECORD_KEYS.providers)
      if (record && record.source !== record.target) {
        const before = readProviderEndpointKeys(record.source)
        const after = readProviderEndpointKeys(record.target)
        if (before && after) {
          for (const providerId of new Set([...before.keys(), ...after.keys()])) {
            if (before.get(providerId) === after.get(providerId)) continue
            retireProviderEndpointRetryState(providerId)
            await removeProviderHealthRecordsByProviderId(providerId)
          }
        }
      }
      if (!backup.preserveLocalRuntimeState) {
        await Promise.all([clearAllCompactStates(), clearRuntimeLog()])
        clearCompactUsageRecords()
      }
    },
  })
  return productionCoordinator
}

export function importPortableApplicationDataWithRecovery(
  buildPlan: () => PortableApplicationImportPlan | undefined | Promise<PortableApplicationImportPlan | undefined>,
  options: PortableImportRecoveryOptions = {},
): Promise<PortableImportRecoveryExecutionResult> {
  let restoresConversations = false
  const conversationChanges = new Set<string>()
  const productionCoordinator = createProductionCoordinator(conversationChanges)
  return productionCoordinator.importPlan(async () => {
    const plan = await buildPlan()
    restoresConversations = Boolean(plan && isPortableCategorySelected(plan, 'conversations'))
    return plan
  }, options, (work) => runProductionRecovery(work, conversationChanges, {
    restoresConversations: () => restoresConversations,
    onActiveReply: () => options.signal?.aborted
      ? { status: 'rolled_back', cancellationObserved: true }
      : { status: 'rolled_back', cancellationObserved: false, reason: 'chat_reply_active' },
  }))
}

export function recoverInterruptedPortableImport(): Promise<InterruptedPortableImportRecoveryResult> {
  const conversationChanges = new Set<string>()
  return createProductionCoordinator(conversationChanges).recover(work => runProductionRecovery(work, conversationChanges))
}

async function runProductionRecovery<Result extends PortableRecoveryResult>(
  work: () => Promise<Result>,
  conversationChanges: Set<string>,
  importing?: { restoresConversations: () => boolean; onActiveReply: () => Result },
): Promise<Result> {
  const { withSettingsRestore } = await import('@/store/settingsStore')
  return withSettingsRestore(async ({ pending, refresh, setPending }) => {
    try {
      const journal = await recoveryStore.readEnvelope()
      // Upgrade only identities that predate this import. An interrupted legacy
      // import may already have replaced metadata, so use its verified before-image.
      let legacyProviders = await recoveryStore.readRaw(APPLICATION_RECORD_KEYS.providers)
      if (journal?.preparedBackups.some(backup => backup.participantId === PARTICIPANT_IDS[1])) {
        const raw = await readVerifiedBlobIfPresent(recoveryStore, journal, PARTICIPANT_IDS[1])
        if (raw !== undefined) {
          legacyProviders = parseApplicationRecordBackup(raw).records.find(record => record.key === APPLICATION_RECORD_KEYS.providers)!.source
        } else if (journal.phase !== 'preparing' && journal.phase !== 'prepared') {
          // Cleanup may already have removed a committed backup. Do not claim
          // credentials using target identities without the original inventory.
          legacyProviders = null
        }
      }
      const legacyInventory = (() => {
        try {
          return parseProviderInventory(legacyProviders).map(({ providerId, groupIds }) => ({ providerId, credentialGroupIds: groupIds }))
        } catch {
          // Invalid old metadata proves no ownership. Leave its keys unclaimed
          // while allowing the existing selective restore to repair the records.
          return []
        }
      })()
      await providerCredentialStorage.migrateLegacyCredentials(
        legacyInventory,
        [...KNOWN_SEARCH_SECURE_KEYS, OBSERVABILITY_SINK_API_KEY],
        async () => {
          // Only these phases can replay the secure-state source sidecars.
          const restoringIndex = journal?.phase === 'applying'
            ? journal.activeParticipantIndex ?? journal.appliedParticipantCount - 1
            : journal?.phase === 'rollback_required' ? journal.restoreParticipantIndex : undefined
          if (restoringIndex === undefined || restoringIndex < 3 || !journal) return []
          const manifest = parseSecureManifest(await readVerifiedBlob(recoveryStore, journal, PARTICIPANT_IDS[3]))
          const sources: ProviderCredentialSlot[] = []
          for (const item of manifest.items) {
            if (item.kind === 'secure_key' || await readSecureSidecar(recoveryStore, item.sourceRef, item.sourceDigest) === null) continue
            sources.push({ providerId: item.providerId!, ...(item.kind === 'group' ? { groupId: item.groupId! } : {}) })
          }
          return sources
        },
      )
      const hadJournal = journal !== undefined
      const run = async () => {
        const result = await work()
        if (result.status === 'recovery_required') {
          setPending(true)
        } else if (pending || hadJournal || result.status === 'committed') {
          // Keep edits closed until they can calculate from the durable replacement.
          setPending(true)
          try {
            await refresh()
            setPending(false)
          } catch (error) {
            await Promise.resolve().then(() => logStorageOperationFailure({
              operation: 'import', detail: 'portableImportRecovery:settings-projection-refresh', error,
            })).catch(() => undefined)
            return { ...result, settingsRefreshPending: true as const }
          }
        }
        return result
      }
      if (!importing && !hadJournal && !isConversationStoreRestoreBlocked()) return await run()
      if (importing && !hadJournal && !isConversationStoreRestoreBlocked()) {
        const chat = isConversationStorePersistenceBound() ? (await import('@/store/chatStore')).useChatStore : undefined
        // Finalization can still be saving the reply after it retires the
        // transport. Check the projection and acquire the gate without yielding.
        if (listActiveStreamConversationIds().length || chat?.getState().conversations.some(
          conversation => conversation.messages.some(isMessageResponseActive),
        )) return importing.onActiveReply()
      }
      return await withConversationStoreRestore(async ({ pending: chatPending, setPending: setChatPending }) => {
        let refreshChats = journal ? await journalMayHaveReplacedConversations(journal) : chatPending
        try {
          // An ordinary startup must not invalidate trusted current summaries.
          const result = importing || hadJournal
            ? await (await import('./providerModelAvailabilityRuntime')).providerModelAvailabilityRuntime.withAllMutation(run)
            : await run()
          setChatPending(result.status === 'recovery_required')
          refreshChats ||= importing?.restoresConversations() === true && result.status !== 'rolled_back'
          return result
        } catch (error) {
          const interruptedJournal = await recoveryStore.readEnvelope().catch(() => null)
          setChatPending(interruptedJournal !== undefined)
          refreshChats ||= importing?.restoresConversations() === true && (interruptedJournal === null ||
            (interruptedJournal !== undefined && await journalMayHaveReplacedConversations(interruptedJournal)))
          throw error
        } finally {
          if (refreshChats) await refreshRestoredConversations(conversationChanges)
        }
      })
    } catch (error) {
      if (await recoveryStore.readEnvelope().then(Boolean, () => true)) setPending(true)
      throw error
    }
  })
}

async function journalMayHaveReplacedConversations(envelope: PortableImportRecoveryEnvelopeV1): Promise<boolean> {
  // Reloading also removes unsent in-memory conversations. Skip it only with proof of no change.
  if (envelope.phase === 'preparing' || envelope.phase === 'prepared') return false
  const reference = envelope.preparedBackups.find(backup => backup.participantId === PARTICIPANT_IDS[2])
  if (!reference) return true
  // The journal retains the digest after the sidecar has been cleaned up.
  const noChangeDigest = await recoveryStore.digest(serializeConversationBackup(envelope.operationId, [], [])).catch(() => undefined)
  return reference.digest !== noChangeDigest
}

function invalidateConversationEditors(conversationChanges: Set<string>): void {
  if (conversationChanges.size) {
    notifyConversationEditorInvalidation(conversationChanges)
    conversationChanges.clear()
  }
}

async function refreshRestoredConversations(conversationChanges: Set<string>): Promise<void> {
  // Startup recovery runs before Chat is bound. Initial hydration reads the
  // recovered database once bootstrap is ready.
  if (!isConversationStorePersistenceBound()) return
  // Recovery can leave a durable transcript change without reaching postCommit.
  invalidateConversationEditors(conversationChanges)
  try {
    const { useChatStore } = await import('@/store/chatStore')
    await useChatStore.getState().load({ afterReplacement: true })
  } catch (error) {
    // Chat invalidates its old cache before rehydration. A read failure must
    // not turn an already committed import into a storage rollback.
    await Promise.resolve().then(() => logStorageOperationFailure({
      operation: 'import', detail: 'portableImportRecovery:conversation-projection-refresh', error,
    })).catch(() => undefined)
  }
}

/** Run a storage mutation only after any portable replacement has settled. */
export function withSettledPortableImport<Value>(work: () => Promise<Value>): Promise<Value> {
  return recoveryStore.runExclusive(async () => {
    if (await recoveryStore.readEnvelope()) throw new PortableImportRecoveryPendingError()
    return work()
  })
}

function createProductionParticipants(
  store: PortableImportRecoveryStore,
  conversationChanges: Set<string>,
): readonly PortableImportRecoveryParticipant<PortableApplicationImportPlan>[] {
  return Object.freeze([
    createWorkspaceParticipant(store),
    createApplicationRecordParticipant(store),
    createConversationParticipant(store, conversationChanges),
    createSecureStateParticipant(store),
    createKnowledgeParticipant(store),
    createUsageParticipant(store),
    createDocumentParticipant(store),
    createAgentDefinitionParticipant(store),
  ])
}

function createWorkspaceParticipant(
  store: PortableImportRecoveryStore,
): PortableImportRecoveryParticipant<PortableApplicationImportPlan> {
  const id = PARTICIPANT_IDS[0]
  return {
    id,
    async prepare(plan, envelope, signal) {
      if (!isPortableCategorySelected(plan, 'workspaces')) {
        const raw = JSON.stringify({
          schema: WORKSPACE_PLAN_SCHEMA,
          operationId: envelope.operationId,
          selected: false,
          backupId: '',
          entries: [],
          activeScopeLinks: {},
          conversationIds: [],
        })
        await store.createBlob(envelope.operationId, id, raw)
        return store.digest(raw)
      }
      const backupId = await resolvePortableTavernWorkspaceBackupId({
        operationId: envelope.operationId,
        portableSource: plan.portableSource,
        signal,
      })
      const expectedSourceRevision = plan.tavernMergeBaseRevision
      if (expectedSourceRevision !== undefined && !await matchesTavernRestoreSourceRevision(expectedSourceRevision, { signal })) {
        throw new PortableImportPreviewChangedError()
      }
      const raw = JSON.stringify({
        schema: WORKSPACE_PLAN_SCHEMA,
        operationId: envelope.operationId,
        selected: true,
        backupId,
        entries: plan.tavernEntries,
        activeScopeLinks: plan.tavernActiveScopeLinks,
        conversationIds: plan.conversationIds,
        expectedSourceRevision,
      })
      await store.createBlob(envelope.operationId, id, raw)
      return store.digest(raw)
    },
    async apply(envelope, signal) {
      const plan = parseWorkspacePlan(await readVerifiedBlob(store, envelope, id))
      if (!plan.selected) return
      const result = await importPortableTavernWorkspaceState({
        backupId: plan.backupId,
        entries: plan.entries,
        activeScopeLinks: plan.activeScopeLinks,
        conversationIds: plan.conversationIds,
        expectedSourceRevision: plan.expectedSourceRevision,
        signal,
      })
      if (!result.ok) {
        const effect = result.error.details?.effect
        if (result.error.code === 'source_revision_changed' && effect === 'none') {
          throw new PortableImportPreviewChangedError()
        }
        throw new PortableImportParticipantApplyError(effect !== 'none')
      }
    },
    async restore(envelope) {
      const plan = parseWorkspacePlan(await readVerifiedBlob(store, envelope, id))
      if (!plan.selected) return
      const result = await restorePortableTavernWorkspaceBackup(plan.backupId)
      if (!result.ok) throw new PortableImportParticipantApplyError(true)
    },
    async cleanup(envelope) {
      const raw = await store.readBlob(envelope.operationId, id)
      if (raw !== undefined) {
        const plan = parseWorkspacePlan(raw)
        if (plan.selected) await cleanupPortableTavernWorkspaceBackup(plan.backupId)
      }
      await store.removeBlob(envelope.operationId, id)
    },
  }
}

function createApplicationRecordParticipant(
  store: PortableImportRecoveryStore,
): PortableImportRecoveryParticipant<PortableApplicationImportPlan> {
  const id = PARTICIPANT_IDS[1]
  return {
    id,
    async prepare(plan, envelope, signal) {
      throwIfCancelled(signal)
      // Agent definitions share this category, but can be restored without a preferences snapshot.
      const restorePreferences = isPortableCategorySelected(plan, 'settings') && plan.settings !== undefined
      const requestedTargets = new Map<string, { selected: boolean; value: string | null; mergeBase?: string }>([
        [APPLICATION_RECORD_KEYS.settings, {
          selected: restorePreferences,
          value: JSON.stringify(plan.settings ?? null),
        }],
        [APPLICATION_RECORD_KEYS.providers, {
          selected: isPortableCategorySelected(plan, 'providers') || isPortableCategorySelected(plan, 'models'),
          value: JSON.stringify(plan.providerMetadata),
          mergeBase: JSON.stringify(plan.providerMergeBase),
        }],
        [APPLICATION_RECORD_KEYS.skills, {
          selected: isPortableCategorySelected(plan, 'skills'),
          value: JSON.stringify(plan.skills),
          mergeBase: JSON.stringify(plan.skillMergeBase),
        }],
        [APPLICATION_RECORD_KEYS.mcpServers, {
          selected: isPortableCategorySelected(plan, 'mcp'),
          value: JSON.stringify(plan.mcpServers),
          mergeBase: JSON.stringify(plan.mcpServerMergeBase),
        }],
        [APPLICATION_RECORD_KEYS.languageSource, {
          selected: restorePreferences && (plan.selection.mode === 'full' || plan.languagePreferenceSource !== undefined),
          value: plan.languagePreferenceSource ?? null,
        }],
      ])
      const records: Array<ApplicationRecordBackup['records'][number]> = []
      for (const [key, requested] of requestedTargets) {
        const source = await store.readRaw(key)
        if (requested.selected && requested.mergeBase !== undefined && !matchesRawRecordMergeBase(source, requested.mergeBase)) {
          throw new PortableImportPreviewChangedError('Reviewed preferences changed while preparing the import.')
        }
        records.push({ key, source, target: requested.selected ? requested.value : source })
      }
      throwIfCancelled(signal)
      const documentsOnly = plan.selection.mode === 'selective' && plan.preserveSecureState &&
        plan.selection.categories.length === 1 && plan.selection.categories[0] === 'documents'
      const raw = JSON.stringify({
        schema: APPLICATION_RECORD_BACKUP_SCHEMA,
        operationId: envelope.operationId,
        records,
        ...(documentsOnly ? { preserveLocalRuntimeState: true } : {}),
      })
      await store.createBlob(envelope.operationId, id, raw)
      return store.digest(raw)
    },
    async apply(envelope) {
      const backup = parseApplicationRecordBackup(await readVerifiedBlob(store, envelope, id))
      await replaceRawRecords(store, backup.records, 'target')
    },
    async restore(envelope) {
      const backup = parseApplicationRecordBackup(await readVerifiedBlob(store, envelope, id))
      await replaceRawRecords(store, backup.records, 'source')
    },
    cleanup(envelope) {
      return store.removeBlob(envelope.operationId, id)
    },
  }
}

function createConversationParticipant(
  store: PortableImportRecoveryStore,
  conversationChanges: Set<string>,
): PortableImportRecoveryParticipant<PortableApplicationImportPlan> {
  const id = PARTICIPANT_IDS[2]
  return {
    id,
    async prepare(plan, envelope, signal) {
      throwIfCancelled(signal)
      const selected = isPortableCategorySelected(plan, 'conversations')
      const source = selected ? await conversationPersistence.loadReplacementSnapshot() : []
      if (selected && plan.conversationMergeBase && !sameConversationReplacementSnapshot(source, plan.conversationMergeBase)) {
        // Don't replace chats changed since the full preview or the selective merge.
        throw new PortableImportPreviewChangedError('Conversations changed while preparing the import.')
      }
      const target = selected ? plan.conversations : []
      throwIfCancelled(signal)
      const raw = serializeConversationBackup(envelope.operationId, source, target)
      await store.createBlob(envelope.operationId, id, raw)
      return store.digest(raw)
    },
    async apply(envelope, signal) {
      const backup = parseConversationBackup(await readVerifiedBlob(store, envelope, id))
      await replaceConversations(backup, envelope.operationId, 'target', conversationChanges, signal)
    },
    async restore(envelope) {
      const backup = parseConversationBackup(await readVerifiedBlob(store, envelope, id))
      await replaceConversations(backup, envelope.operationId, 'source', conversationChanges)
    },
    async cleanup(envelope) {
      // While a replacement can still roll back, the original local pins must remain recoverable.
      if (envelope.phase === 'committed' && await journalMayHaveReplacedConversations(envelope)) {
        await conversationPersistence.pruneHistoryPins()
      }
      return store.removeBlob(envelope.operationId, id)
    },
  }
}

function serializeConversationBackup(operationId: string, source: readonly Conversation[], target: readonly Conversation[]): string {
  const backup: ConversationBackup = { schema: CONVERSATION_BACKUP_SCHEMA, operationId, source, target }
  return JSON.stringify(backup)
}

function createKnowledgeParticipant(
  store: PortableImportRecoveryStore,
): PortableImportRecoveryParticipant<PortableApplicationImportPlan> {
  const id = PARTICIPANT_IDS[4]
  return {
    id,
    async prepare(plan, envelope, signal) {
      throwIfCancelled(signal)
      let source: KnowledgeRepositorySnapshot = { memories: [], documents: [], chunks: [] }
      let target = source
      // Older backups can omit knowledge. Only an explicit empty snapshot clears it.
      if (isPortableCategorySelected(plan, 'knowledge') && plan.knowledge !== undefined) {
        const current = await knowledgeRepository.loadSnapshot({ signal })
        const reviewed = plan.reviewedKnowledgeTargets
        // Check after the read: later edits are guarded by the replacement transaction.
        if (plan.reviewedKnowledgeRevision !== undefined) {
          const revision = await knowledgeRepository.loadRestoreRevision({ signal, selective: reviewed }).catch(error => {
            // An ID may now belong to a different memory scope or document.
            if (error instanceof KnowledgeImportOwnershipError) {
              throw new PortableImportPreviewChangedError('A knowledge record changed owner while preparing the import.')
            }
            throw error
          })
          if (revision !== plan.reviewedKnowledgeRevision) {
            throw new PortableImportPreviewChangedError('Knowledge changed while preparing the import.')
          }
        }
        source = canonicalKnowledgeSnapshot(current)
        // Merge against the exact snapshot the atomic replacement will check.
        target = canonicalKnowledgeSnapshot(
          reviewed
            ? portableKnowledgeSnapshot.prepareImportSnapshot(plan.knowledge, { ...current, reviewedAt: reviewed.reviewedAt })
            : portableKnowledgeSnapshot.prepareImportSnapshot(plan.knowledge, plan.selection.mode === 'selective' ? current : undefined),
        )
      }
      throwIfCancelled(signal)
      const backup: KnowledgeBackup = {
        schema: KNOWLEDGE_BACKUP_SCHEMA,
        operationId: envelope.operationId,
        source,
        target,
        ...(sameKnowledgeDocumentsAndChunks(source, target) ? { memoriesOnly: true } : {}),
      }
      const raw = JSON.stringify(backup)
      await store.createBlob(envelope.operationId, id, raw)
      return store.digest(raw)
    },
    async apply(envelope, signal) {
      const backup = parseKnowledgeBackup(await readVerifiedBlob(store, envelope, id))
      await replaceKnowledge(backup, 'target', signal)
    },
    async restore(envelope) {
      const backup = parseKnowledgeBackup(await readVerifiedBlob(store, envelope, id))
      await replaceKnowledge(backup, 'source')
    },
    cleanup(envelope) {
      return store.removeBlob(envelope.operationId, id)
    },
  }
}

function createUsageParticipant(
  store: PortableImportRecoveryStore,
): PortableImportRecoveryParticipant<PortableApplicationImportPlan> {
  const id = PARTICIPANT_IDS[5]
  return {
    id,
    async prepare(plan, envelope, signal) {
      throwIfCancelled(signal)
      if (!isPortableCategorySelected(plan, 'usage') || !plan.usage) {
        const raw = JSON.stringify({
          schema: USAGE_BACKUP_SCHEMA,
          operationId: envelope.operationId,
          selected: false,
        })
        await store.createBlob(envelope.operationId, id, raw)
        return store.digest(raw)
      }
      let source: UsagePortableSnapshot
      try {
        source = await usagePortableSnapshotRepository.load({ signal })
      } catch (error) {
        if (error instanceof UsageRecordRepositoryDataError && !signal?.aborted) {
          throw new PortableImportPreparationError('usage_unreadable', 'Local usage could not be read before the import.')
        }
        throw error
      }
      if (plan.reviewedUsage && !sameUsagePortableSnapshot(source, plan.reviewedUsage)) {
        throw new PortableImportPreviewChangedError('Usage changed while preparing the import.')
      }
      const requested = parseUsagePortableSnapshot(plan.usage)
      // New journals keep the exact marker precondition even for a V1 backup.
      const target = requested.schema === LEGACY_USAGE_PORTABLE_SNAPSHOT_SCHEMA && source.schema === USAGE_PORTABLE_SNAPSHOT_SCHEMA
        ? { ...requested, schema: source.schema, legacyConversationUsageImported: source.legacyConversationUsageImported }
        : requested
      throwIfCancelled(signal)
      const raw = JSON.stringify({
        schema: USAGE_BACKUP_SCHEMA,
        operationId: envelope.operationId,
        selected: true,
        source,
        target,
      })
      await store.createBlob(envelope.operationId, id, raw)
      return store.digest(raw)
    },
    async apply(envelope, signal) {
      const backup = parseUsageBackup(await readVerifiedBlob(store, envelope, id))
      if (!backup.selected) return
      await replaceUsage(backup, 'target', signal)
    },
    async restore(envelope) {
      const backup = parseUsageBackup(await readVerifiedBlob(store, envelope, id))
      if (!backup.selected) return
      await replaceUsage(backup, 'source')
    },
    cleanup(envelope) {
      return store.removeBlob(envelope.operationId, id)
    },
  }
}

function createDocumentParticipant(
  store: PortableImportRecoveryStore,
): PortableImportRecoveryParticipant<PortableApplicationImportPlan> {
  const id = PARTICIPANT_IDS[6]
  return {
    id,
    async prepare(plan, envelope, signal) {
      throwIfCancelled(signal)
      let backup: DocumentBackup = { schema: DOCUMENT_BACKUP_SCHEMA, operationId: envelope.operationId, selected: false }
      // Old backups have no document collection: absence is not permission to erase it.
      if (isPortableCategorySelected(plan, 'documents') && plan.savedDocuments !== undefined) {
        const source = await documentLibrary.loadSnapshot({ signal })
        const reviewed = plan.reviewedDocumentRevisions
        if (reviewed && ((plan.selection.mode === 'full' && source.length !== reviewed.size) ||
          !matchesSavedDocumentRevisions(source, reviewed))) {
          throw new PortableImportPreviewChangedError('Reviewed documents changed while preparing the import.')
        }
        const imported = parseSavedDocuments(plan.savedDocuments).map((document, index) => ({
          ...document, revision: `import:${envelope.operationId}:${index}`,
        }))
        const merged = new Map((plan.selection.mode === 'selective' ? source : []).map((document) => [document.id, document]))
        for (const document of imported) merged.set(document.id, document)
        backup = { ...backup, selected: true, source, target: parseSavedDocuments([...merged.values()]) }
      }
      throwIfCancelled(signal)
      const raw = JSON.stringify(backup)
      await store.createBlob(envelope.operationId, id, raw)
      return store.digest(raw)
    },
    async apply(envelope, signal) {
      const backup = parseDocumentBackup(await readVerifiedBlob(store, envelope, id))
      if (!backup.selected) return
      try {
        await documentLibrary.replaceSnapshot(backup.target, [backup.source, backup.target], { signal })
      } catch (error) {
        // The snapshot comparison fails before any document writes. Leave the
        // newer save intact and let recovery roll back earlier participants.
        if (error instanceof DocumentConflictError) throw new PortableImportParticipantApplyError(false)
        throw error
      }
    },
    async restore(envelope) {
      const backup = parseDocumentBackup(await readVerifiedBlob(store, envelope, id))
      if (backup.selected) await documentLibrary.replaceSnapshot(backup.source, [backup.source, backup.target])
    },
    cleanup(envelope) { return store.removeBlob(envelope.operationId, id) },
  }
}

function createAgentDefinitionParticipant(store: PortableImportRecoveryStore): PortableImportRecoveryParticipant<PortableApplicationImportPlan> {
  const id = PARTICIPANT_IDS[7]
  return {
    id,
    async prepare(plan, envelope, signal) {
      throwIfCancelled(signal)
      let backup: AgentBackup = { schema: AGENT_BACKUP_SCHEMA, operationId: envelope.operationId, selected: false }
      // Agent configuration belongs to settings; absent legacy snapshots never erase it.
      if (isPortableCategorySelected(plan, 'settings') && plan.agentDefinitions !== undefined) {
        const source = await agentDefinitionRepository.loadSnapshot()
        const incoming = parseAgentDefinitions(plan.agentDefinitions)
        if (plan.reviewedAgentDefinitions) {
          const incomingIds = new Set(incoming.map(({ id }) => id))
          const reviewedSource = plan.selection.mode === 'selective'
            ? source.filter(({ id }) => incomingIds.has(id)) : source
          if (JSON.stringify(reviewedSource) !== JSON.stringify(plan.reviewedAgentDefinitions)) {
            throw new PortableImportPreviewChangedError('Reviewed Agent configuration changed while preparing the import.')
          }
        }
        const sourceById = new Map(source.map((definition) => [definition.id, definition]))
        const pins = incoming.length ? await readSqliteAgentTaskRevisionPins(recoveryDatabase, signal) : undefined
        const imported = incoming.map((definition) => ({ ...definition,
          // Invalidate existing editors and avoid reusing a deleted Agent's scheduled revision.
          revision: Math.max(sourceById.get(definition.id)?.revision ?? 0, pins?.get(definition.id) ?? 0) + 1,
          modelBinding: { ...definition.modelBinding, capabilityRevision: 'unverified' },
        }))
        const merged = new Map((plan.selection.mode === 'selective' ? source : []).map((definition) => [definition.id, definition]))
        for (const definition of imported) merged.set(definition.id, definition)
        backup = { ...backup, selected: true, source, target: parseAgentDefinitions([...merged.values()]) }
      }
      throwIfCancelled(signal)
      const raw = JSON.stringify(backup)
      await store.createBlob(envelope.operationId, id, raw)
      return store.digest(raw)
    },
    async apply(envelope, signal) {
      const backup = parseAgentBackup(await readVerifiedBlob(store, envelope, id))
      if (backup.selected) {
        try { await agentDefinitionRepository.replaceSnapshot(backup.target, [backup.source, backup.target], signal) }
        catch (error) {
          // A compare failure happens before the first write. Do not attempt
          // restoring this participant over a concurrent editor, which would
          // also prevent rollback of earlier participants.
          if (error instanceof AgentDefinitionConflictError) throw new PortableImportParticipantApplyError(false)
          throw error
        }
      }
    },
    async restore(envelope) {
      const backup = parseAgentBackup(await readVerifiedBlob(store, envelope, id))
      if (backup.selected) await agentDefinitionRepository.replaceSnapshot(backup.source, [backup.source, backup.target])
    },
    cleanup(envelope) { return store.removeBlob(envelope.operationId, id) },
  }
}

type AgentBackup = { schema: typeof AGENT_BACKUP_SCHEMA; operationId: string } & (
  { selected: false } | { selected: true; source: AgentDefinition[]; target: AgentDefinition[] }
)

function parseAgentBackup(raw: string): AgentBackup {
  const value = parseJsonRecord(raw)
  if (value.schema !== AGENT_BACKUP_SCHEMA || typeof value.operationId !== 'string' || typeof value.selected !== 'boolean') throw new Error('Invalid Agent recovery backup')
  const identity = { schema: AGENT_BACKUP_SCHEMA, operationId: value.operationId } as const
  return value.selected ? { ...identity, selected: true, source: parseAgentDefinitions(value.source), target: parseAgentDefinitions(value.target) }
    : { ...identity, selected: false }
}

function createSecureStateParticipant(
  store: PortableImportRecoveryStore,
): PortableImportRecoveryParticipant<PortableApplicationImportPlan> {
  const id = PARTICIPANT_IDS[3]
  return {
    id,
    async prepare(plan, envelope, signal) {
      throwIfCancelled(signal)
      // Preserved credentials are not participants in a selective restore:
      // never copy them into recovery sidecars or rewrite them unchanged.
      const descriptors = plan.preserveSecureState ? [] : buildSecureDescriptors(
        parseProviderInventory(await store.readRaw(APPLICATION_RECORD_KEYS.providers)),
        plan.credentialProviders,
      )
      if (descriptors.length > MAX_SECURE_ITEMS) {
        throw new Error('The portable import secure-state inventory is oversized.')
      }
      const prepared: PreparedSecureItem[] = []
      for (let index = 0; index < descriptors.length; index += 1) {
        throwIfCancelled(signal)
        const descriptor = descriptors[index]
        const source = await readSecureDescriptor(descriptor)
        const target = descriptor.target
        const sourceRaw = encodeSecureSidecar(source)
        const targetRaw = encodeSecureSidecar(target)
        prepared.push({
          ...descriptor,
          sourceRef: secureSidecarKey(envelope.operationId, index, 'source'),
          targetRef: secureSidecarKey(envelope.operationId, index, 'target'),
          sourceDigest: await store.digest(sourceRaw),
          targetDigest: await store.digest(targetRaw),
          sourceRaw,
          targetRaw,
        })
      }
      if (
        isUnprotectedWebRuntime() &&
        prepared.some((item) => decodeSecureSidecar(item.sourceRaw) !== null || decodeSecureSidecar(item.targetRaw) !== null)
      ) {
        throw new PortableImportPreparationError('protected_storage_required', 'Credential-bearing portable imports require protected recovery storage.')
      }
      const manifest: SecureManifest = {
        schema: SECURE_MANIFEST_SCHEMA,
        operationId: envelope.operationId,
        items: prepared.map(({ sourceRaw: _sourceRaw, targetRaw: _targetRaw, target: _target, ...item }) => item),
      }
      const raw = JSON.stringify(manifest)
      await store.createBlob(envelope.operationId, id, raw)
      for (const item of prepared) {
        await createSecureSidecar(item.sourceRef, item.sourceRaw)
        await createSecureSidecar(item.targetRef, item.targetRaw)
      }
      return store.digest(raw)
    },
    async apply(envelope) {
      const manifest = parseSecureManifest(await readVerifiedBlob(store, envelope, id))
      await replaceSecureState(store, manifest, 'target')
    },
    async restore(envelope) {
      const manifest = parseSecureManifest(await readVerifiedBlob(store, envelope, id))
      await replaceSecureState(store, manifest, 'source')
    },
    async cleanup(envelope) {
      const raw = await store.readBlob(envelope.operationId, id)
      if (raw !== undefined) {
        const manifest = parseSecureManifest(raw)
        for (const item of manifest.items) {
          await removeSecureSidecar(item.sourceRef)
          await removeSecureSidecar(item.targetRef)
        }
      }
      await store.removeBlob(envelope.operationId, id)
    },
  }
}

interface ApplicationRecordBackup {
  readonly schema: typeof APPLICATION_RECORD_BACKUP_SCHEMA
  readonly operationId: string
  readonly preserveLocalRuntimeState?: true
  readonly records: readonly {
    readonly key: string
    readonly source: string | null
    readonly target: string | null
  }[]
}

interface ConversationBackup {
  readonly schema: typeof CONVERSATION_BACKUP_SCHEMA
  readonly operationId: string
  readonly source: readonly Conversation[]
  readonly target: readonly Conversation[]
}

interface KnowledgeBackup {
  readonly schema: typeof KNOWLEDGE_BACKUP_SCHEMA
  readonly operationId: string
  readonly source: KnowledgeRepositorySnapshot
  readonly target: KnowledgeRepositorySnapshot
  readonly memoriesOnly?: true
}

type DocumentBackup = {
  schema: typeof DOCUMENT_BACKUP_SCHEMA
  operationId: string
} & ({ selected: false } | { selected: true; source: SavedDocument[]; target: SavedDocument[] })

type UsageBackup =
  | Readonly<{
      schema: typeof USAGE_BACKUP_SCHEMA
      operationId: string
      selected: false
    }>
  | Readonly<{
      schema: typeof USAGE_BACKUP_SCHEMA
      operationId: string
      selected: true
      source: UsagePortableSnapshot
      target: UsagePortableSnapshot
    }>

interface WorkspacePlan {
  readonly schema: typeof WORKSPACE_PLAN_SCHEMA
  readonly operationId: string
  readonly selected: boolean
  readonly backupId: string
  readonly entries: readonly {
    readonly scopeId?: string
    readonly snapshot: Partial<TavernSnapshot> | undefined
  }[]
  readonly activeScopeLinks: Record<string, string>
  readonly conversationIds: readonly string[]
  readonly expectedSourceRevision?: number
}

type SecureDescriptor =
  | Readonly<{
      kind: 'provider'
      providerId: string
      target: string | null
    }>
  | Readonly<{
      kind: 'group'
      providerId: string
      groupId: string
      target: string | null
    }>
  | Readonly<{
      kind: 'secure_key'
      secureKey: string
      target: string | null
    }>

type SecureManifestItem = Omit<PreparedSecureItem, 'sourceRaw' | 'targetRaw' | 'target'>

interface PreparedSecureItem {
  readonly kind: SecureDescriptor['kind']
  readonly providerId?: string
  readonly groupId?: string
  readonly secureKey?: string
  readonly target: string | null
  readonly sourceRef: string
  readonly targetRef: string
  readonly sourceDigest: string
  readonly targetDigest: string
  readonly sourceRaw: string
  readonly targetRaw: string
}

interface SecureManifest {
  readonly schema: typeof SECURE_MANIFEST_SCHEMA
  readonly operationId: string
  readonly items: readonly SecureManifestItem[]
}

async function readVerifiedBlob(
  store: PortableImportRecoveryStore,
  envelope: PortableImportRecoveryEnvelopeV1,
  participantId: string,
): Promise<string> {
  const raw = await readVerifiedBlobIfPresent(store, envelope, participantId)
  if (raw === undefined) throw new Error('The portable import participant backup does not match its envelope.')
  return raw
}

async function readVerifiedBlobIfPresent(
  store: PortableImportRecoveryStore,
  envelope: PortableImportRecoveryEnvelopeV1,
  participantId: string,
): Promise<string | undefined> {
  const reference = envelope.preparedBackups.find(
    (backup) => backup.participantId === participantId,
  )
  if (!reference) throw new Error('The portable import participant backup is missing.')
  const raw = await store.readBlob(envelope.operationId, participantId)
  if (raw !== undefined && await store.digest(raw) !== reference.digest) {
    throw new Error('The portable import participant backup does not match its envelope.')
  }
  return raw
}

function matchesRawRecordMergeBase(source: string | null, mergeBase: string): boolean {
  try {
    return JSON.stringify(source === null ? null : JSON.parse(source)) === mergeBase
  } catch {
    return false
  }
}

async function replaceRawRecords(
  store: PortableImportRecoveryStore,
  records: ApplicationRecordBackup['records'],
  target: 'source' | 'target',
): Promise<void> {
  // Unselected categories use identical source/target snapshots. They must
  // remain outside both apply and rollback, including concurrent edits.
  const changed = records.filter(record => record.source !== record.target)
  for (const record of changed) {
    const current = await store.readRaw(record.key)
    if (current !== record.source && current !== record.target) {
      if (target === 'target') {
        throw new PortableImportPreviewChangedError('Settings or connections changed before applying the import.')
      }
      throw new Error('Portable import application record drift was detected.')
    }
  }
  for (const record of changed) await store.writeRaw(record.key, record[target])
  for (const record of changed) {
    if (await store.readRaw(record.key) !== record[target]) {
      throw new Error('Portable import application record verification failed.')
    }
  }
}

async function replaceConversations(
  backup: ConversationBackup,
  operationId: string,
  target: 'source' | 'target',
  conversationChanges: Set<string>,
  signal?: AbortSignal,
): Promise<void> {
  throwIfCancelled(signal)
  if (sameConversationReplacementSnapshot(backup.source, backup.target)) return
  let wasReplaced: ((conversationId: string, messageId: string) => boolean) | undefined
  if (target === 'target') {
    const sourceMessages = indexConversationMessages(backup.source)
    const targetMessages = indexConversationMessages(backup.target)
    wasReplaced = (conversationId, messageId) =>
      !sameJson(sourceMessages.get(conversationId)?.get(messageId), targetMessages.get(conversationId)?.get(messageId))
  }
  // Resuming an interrupted rollback may begin on the target or on the already-restored source.
  const before = target === 'target' ? backup.source
    : !conversationChanges.size && isConversationStorePersistenceBound()
      ? await conversationPersistence.loadReplacementSnapshot().catch(() => undefined) : undefined
  const updateReceiptOwners = await assistantRuns.prepareWorkspaceWritebackReceiptOwnerUpdate(operationId, wasReplaced)
  throwIfCancelled(signal)
  const replaced = await conversationPersistence.compareAndReplaceSnapshot(
    backup[target],
    target === 'target' ? [backup.source] : [backup.source, backup.target],
    updateReceiptOwners,
  )
  if (!replaced) {
    if (target === 'target') {
      throw new PortableImportPreviewChangedError('Conversations changed before applying the import.')
    }
    throw new Error('Portable import conversation drift was detected during rollback.')
  }
  // A successful rollback of this import cancels its earlier replacement. A later
  // journal or cleanup failure cannot undo this transaction's recorded outcome.
  conversationChanges.clear()
  if (before) {
    const restored = new Map(backup[target].map(conversation => [conversation.id, conversation]))
    for (const previous of before) {
      const next = restored.get(previous.id)
      if (!next || !sameConversationReplacementSnapshot([previous], [next])) conversationChanges.add(previous.id)
    }
  }
  throwIfCancelled(signal)
}

function indexConversationMessages(conversations: readonly Conversation[]) {
  return new Map(conversations.map(conversation => [conversation.id,
    new Map(conversation.messages.map(message => [message.id, message])),
  ]))
}

async function replaceKnowledge(
  backup: KnowledgeBackup,
  target: 'source' | 'target',
  signal?: AbortSignal,
): Promise<void> {
  throwIfCancelled(signal)
  // Rewriting an unchanged knowledge snapshot would rebuild its indexes and
  // embeddings even when the user only selected documents for restoration.
  if (sameJson(backup.source, backup.target)) return
  try {
    await replaceKnowledgeContextSnapshot(backup[target], {
      signal,
      expectedSnapshots: target === 'target' ? [backup.source] : [backup.source, backup.target],
      // Old journals may still need to repair indexes after a full replacement.
      ...(backup.memoriesOnly === true ? { memoriesOnly: true } : {}),
    })
  } catch (error) {
    if (target === 'target' && error instanceof KnowledgeSnapshotConflictError) {
      throw new PortableImportPreviewChangedError('Knowledge changed before applying the import.')
    }
    throw error
  }
  throwIfCancelled(signal)
}

async function replaceUsage(
  backup: Extract<UsageBackup, { selected: true }>,
  target: 'source' | 'target',
  signal?: AbortSignal,
): Promise<void> {
  throwIfCancelled(signal)
  try {
    await usagePortableSnapshotRepository.replace(backup[target], {
      signal,
      expectedSnapshots: target === 'target' ? [backup.source] : [backup.source, backup.target],
    })
  } catch (error) {
    if (target === 'target' && error instanceof UsageSnapshotConflictError) {
      throw new PortableImportPreviewChangedError('Usage changed before applying the import.')
    }
    throw error
  }
  throwIfCancelled(signal)
}

function buildSecureDescriptors(
  sourceProviders: readonly ProviderInventory[],
  targetProviders: readonly AIProvider[],
): SecureDescriptor[] {
  const descriptors = new Map<string, SecureDescriptor>()
  for (const provider of sourceProviders) {
    descriptors.set(`provider:${provider.providerId}`, {
      kind: 'provider', providerId: provider.providerId, target: null,
    })
    for (const groupId of provider.groupIds) {
      // Both identities may contain separators; encode the tuple without loss.
      descriptors.set(`group:${JSON.stringify([provider.providerId, groupId])}`, {
        kind: 'group', providerId: provider.providerId, groupId, target: null,
      })
    }
  }
  for (const provider of targetProviders) {
    descriptors.set(`provider:${provider.id}`, {
      kind: 'provider',
      providerId: provider.id,
      target: normalizeCredential(provider.apiKey),
    })
    for (let index = 0; index < (provider.credentialGroups ?? []).length; index += 1) {
      const group = provider.credentialGroups![index]
      const groupId = group.id || `group-${index + 1}`
      descriptors.set(`group:${JSON.stringify([provider.id, groupId])}`, {
        kind: 'group',
        providerId: provider.id,
        groupId,
        target: normalizeCredential(group.apiKey),
      })
    }
  }
  for (const secureKey of [...KNOWN_SEARCH_SECURE_KEYS, OBSERVABILITY_SINK_API_KEY]) {
    descriptors.set(`secure:${secureKey}`, { kind: 'secure_key', secureKey, target: null })
  }
  return [...descriptors.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, descriptor]) => descriptor)
}

async function replaceSecureState(
  store: PortableImportRecoveryStore,
  manifest: SecureManifest,
  target: 'source' | 'target',
): Promise<void> {
  const resolved: { item: SecureManifestItem; source: string | null; target: string | null }[] = []
  for (const item of manifest.items) {
    const source = await readSecureSidecar(store, item.sourceRef, item.sourceDigest)
    const targetValue = await readSecureSidecar(store, item.targetRef, item.targetDigest)
    const current = await readSecureManifestItem(item)
    if (current !== source && current !== targetValue) {
      throw new Error('Portable import secure-state drift was detected.')
    }
    resolved.push({ item, source, target: targetValue })
  }

  const providerMutations: ProviderCredentialMutation[] = []
  for (const entry of resolved) {
    const value = entry[target]
    if (entry.item.kind === 'provider' && entry.item.providerId) {
      providerMutations.push({ providerId: entry.item.providerId, credential: value })
    } else if (
      entry.item.kind === 'group' &&
      entry.item.providerId &&
      entry.item.groupId
    ) {
      providerMutations.push({
        providerId: entry.item.providerId,
        groupId: entry.item.groupId,
        credential: value,
      })
    }
  }
  await providerCredentialStorage.applyMutations(providerMutations)
  for (const entry of resolved) {
    if (entry.item.kind !== 'secure_key' || !entry.item.secureKey) continue
    const value = entry[target]
    if (value === null) await secureKeyValueStorage.removeItem(entry.item.secureKey)
    else await secureKeyValueStorage.setItem(entry.item.secureKey, value)
  }
  for (const entry of resolved) {
    if (await readSecureManifestItem(entry.item) !== entry[target]) {
      throw new Error('Portable import secure-state verification failed.')
    }
  }
}

async function readSecureDescriptor(descriptor: SecureDescriptor): Promise<string | null> {
  if (descriptor.kind === 'provider') {
    return providerCredentialStorage.getProviderCredential(descriptor.providerId)
  }
  if (descriptor.kind === 'group') {
    return providerCredentialStorage.getCredentialGroupCredential(
      descriptor.providerId,
      descriptor.groupId,
    )
  }
  return secureKeyValueStorage.getItem(descriptor.secureKey)
}

async function readSecureManifestItem(item: SecureManifestItem): Promise<string | null> {
  if (item.kind === 'provider' && item.providerId) {
    return providerCredentialStorage.getProviderCredential(item.providerId)
  }
  if (item.kind === 'group' && item.providerId && item.groupId) {
    return providerCredentialStorage.getCredentialGroupCredential(item.providerId, item.groupId)
  }
  if (item.kind === 'secure_key' && item.secureKey) {
    return secureKeyValueStorage.getItem(item.secureKey)
  }
  throw new Error('The portable import secure-state identity is invalid.')
}

async function createSecureSidecar(key: string, value: string): Promise<void> {
  const existing = await secureKeyValueStorage.getItem(key)
  if (existing === value) return
  if (existing !== null) throw new Error('A portable import secure sidecar already exists.')
  await secureKeyValueStorage.setItem(key, value)
}

async function removeSecureSidecar(key: string): Promise<void> {
  if (await secureKeyValueStorage.getItem(key) === null) return
  await secureKeyValueStorage.removeItem(key)
}

async function readSecureSidecar(
  store: PortableImportRecoveryStore,
  key: string,
  expectedDigest: string,
): Promise<string | null> {
  const raw = await secureKeyValueStorage.getItem(key)
  if (raw === null || await store.digest(raw) !== expectedDigest) {
    throw new Error('A portable import secure sidecar is missing or invalid.')
  }
  return decodeSecureSidecar(raw)
}

function encodeSecureSidecar(value: string | null): string {
  return value === null ? SECURE_SIDECAR_NULL : `${SECURE_SIDECAR_VALUE_PREFIX}${value}`
}

function decodeSecureSidecar(value: string): string | null {
  if (value === SECURE_SIDECAR_NULL) return null
  if (value.startsWith(SECURE_SIDECAR_VALUE_PREFIX)) {
    return value.slice(SECURE_SIDECAR_VALUE_PREFIX.length)
  }
  throw new Error('The portable import secure sidecar is invalid.')
}

function secureSidecarKey(
  operationId: string,
  index: number,
  side: 'source' | 'target',
): string {
  return `${SECURE_SIDECAR_KEY_PREFIX}${operationId}.${index}.${side}`
}

interface ProviderInventory {
  readonly providerId: string
  readonly groupIds: readonly string[]
}

function readProviderEndpointKeys(raw: string | null): Map<string, string> | undefined {
  const keys = new Map<string, string>()
  if (raw === null) return keys
  // Selective restore can repair old rows without identities. Post-commit maintenance only compares known endpoints.
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!Array.isArray(value)) return undefined
  for (const provider of value) {
    if (isRecord(provider) && typeof provider.id === 'string' && provider.id) {
      keys.set(provider.id, providerDeploymentEndpointKey(provider))
    }
  }
  return keys
}

function parseProviderRecords(raw: string | null): Array<Record<string, unknown> & { id: string }> {
  if (raw === null) return []
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('The current provider metadata is invalid.')
  }
  if (!Array.isArray(value)) throw new Error('The current provider metadata is invalid.')
  return value.map((provider) => {
    if (!isRecord(provider) || typeof provider.id !== 'string' || !provider.id) {
      throw new Error('The current provider metadata is invalid.')
    }
    return provider as Record<string, unknown> & { id: string }
  })
}

function parseProviderInventory(raw: string | null): ProviderInventory[] {
  return parseProviderRecords(raw).map(provider => {
    const groups = provider.credentialGroups
    if (groups !== undefined && !Array.isArray(groups)) {
      throw new Error('The current provider metadata is invalid.')
    }
    const groupIds = (groups ?? []).map((group) => {
      if (!isRecord(group) || typeof group.id !== 'string' || !group.id) {
        throw new Error('The current provider metadata is invalid.')
      }
      return group.id
    })
    return { providerId: provider.id, groupIds }
  })
}

function parseApplicationRecordBackup(raw: string): ApplicationRecordBackup {
  const value = parseJsonRecord(raw)
  if (
    value.schema !== APPLICATION_RECORD_BACKUP_SCHEMA ||
    typeof value.operationId !== 'string' ||
    (value.preserveLocalRuntimeState !== undefined && value.preserveLocalRuntimeState !== true) ||
    !Array.isArray(value.records) ||
    value.records.length !== Object.keys(APPLICATION_RECORD_KEYS).length
  ) {
    throw new Error('The portable import application-record backup is invalid.')
  }
  const records = value.records.map((record) => {
    if (
      !isRecord(record) ||
      typeof record.key !== 'string' ||
      !isNullableString(record.source) ||
      !isNullableString(record.target)
    ) {
      throw new Error('The portable import application-record backup is invalid.')
    }
    return { key: record.key, source: record.source, target: record.target }
  })
  const allowed = new Set(Object.values(APPLICATION_RECORD_KEYS))
  if (new Set(records.map((record) => record.key)).size !== records.length || records.some((record) => !allowed.has(record.key as never))) {
    throw new Error('The portable import application-record backup is invalid.')
  }
  return { schema: APPLICATION_RECORD_BACKUP_SCHEMA, operationId: value.operationId, records,
    ...(value.preserveLocalRuntimeState === true ? { preserveLocalRuntimeState: true } : {}) }
}

function parseConversationBackup(raw: string): ConversationBackup {
  const value = parseJsonRecord(raw)
  if (
    value.schema !== CONVERSATION_BACKUP_SCHEMA ||
    typeof value.operationId !== 'string' ||
    !Array.isArray(value.source) ||
    !Array.isArray(value.target)
  ) {
    throw new Error('The portable import conversation backup is invalid.')
  }
  return value as unknown as ConversationBackup
}

function parseKnowledgeBackup(raw: string): KnowledgeBackup {
  const value = parseJsonRecord(raw)
  if (
    value.schema !== KNOWLEDGE_BACKUP_SCHEMA ||
    typeof value.operationId !== 'string' ||
    !isKnowledgeSnapshot(value.source) ||
    !isKnowledgeSnapshot(value.target) ||
    (value.memoriesOnly !== undefined && (
      value.memoriesOnly !== true || !sameKnowledgeDocumentsAndChunks(value.source, value.target)
    ))
  ) {
    throw new Error('The portable import knowledge backup is invalid.')
  }
  return value as unknown as KnowledgeBackup
}

function parseUsageBackup(raw: string): UsageBackup {
  const value = parseJsonRecord(raw)
  if (
    value.schema !== USAGE_BACKUP_SCHEMA ||
    typeof value.operationId !== 'string' ||
    typeof value.selected !== 'boolean'
  ) {
    throw new Error('The portable import usage backup is invalid.')
  }
  if (!value.selected) {
    return {
      schema: USAGE_BACKUP_SCHEMA,
      operationId: value.operationId,
      selected: false,
    }
  }
  return {
    schema: USAGE_BACKUP_SCHEMA,
    operationId: value.operationId,
    selected: true,
    source: parseUsagePortableSnapshot(value.source),
    target: parseUsagePortableSnapshot(value.target),
  }
}

function parseDocumentBackup(raw: string): DocumentBackup {
  const value = parseJsonRecord(raw)
  if (value.schema !== DOCUMENT_BACKUP_SCHEMA || typeof value.operationId !== 'string' || typeof value.selected !== 'boolean') {
    throw new Error('The portable import document backup is invalid.')
  }
  const identity = { schema: DOCUMENT_BACKUP_SCHEMA, operationId: value.operationId } as const
  return value.selected
    ? { ...identity, selected: true, source: parseSavedDocuments(value.source), target: parseSavedDocuments(value.target) }
    : { ...identity, selected: false }
}

function parseWorkspacePlan(raw: string): WorkspacePlan {
  const value = parseJsonRecord(raw)
  if (
    value.schema !== WORKSPACE_PLAN_SCHEMA ||
    typeof value.operationId !== 'string' ||
    typeof value.selected !== 'boolean' ||
    typeof value.backupId !== 'string' ||
    !Array.isArray(value.entries) ||
    !isRecord(value.activeScopeLinks) ||
    !Array.isArray(value.conversationIds) ||
    !value.conversationIds.every((id) => typeof id === 'string') ||
    (value.expectedSourceRevision !== undefined && (
      typeof value.expectedSourceRevision !== 'number' ||
      !Number.isSafeInteger(value.expectedSourceRevision) || value.expectedSourceRevision < 0
    ))
  ) {
    throw new Error('The portable import workspace plan is invalid.')
  }
  return value as unknown as WorkspacePlan
}

function isPortableCategorySelected(
  plan: PortableApplicationImportPlan,
  category: PortableBackupCategory,
): boolean {
  return plan.selection.mode === 'full' || plan.selection.categories.includes(category)
}

function parseSecureManifest(raw: string): SecureManifest {
  const value = parseJsonRecord(raw)
  if (
    value.schema !== SECURE_MANIFEST_SCHEMA ||
    typeof value.operationId !== 'string' ||
    !Array.isArray(value.items) ||
    value.items.length > MAX_SECURE_ITEMS
  ) {
    throw new Error('The portable import secure-state manifest is invalid.')
  }
  for (const item of value.items) {
    if (
      !isRecord(item) ||
      (item.kind !== 'provider' && item.kind !== 'group' && item.kind !== 'secure_key') ||
      typeof item.sourceRef !== 'string' ||
      typeof item.targetRef !== 'string' ||
      typeof item.sourceDigest !== 'string' ||
      typeof item.targetDigest !== 'string' ||
      !/^sha256:[0-9a-f]{64}$/.test(item.sourceDigest) ||
      !/^sha256:[0-9a-f]{64}$/.test(item.targetDigest) ||
      (item.kind === 'provider' && typeof item.providerId !== 'string') ||
      (item.kind === 'group' && (typeof item.providerId !== 'string' || typeof item.groupId !== 'string')) ||
      (item.kind === 'secure_key' && typeof item.secureKey !== 'string')
    ) {
      throw new Error('The portable import secure-state manifest is invalid.')
    }
  }
  return value as unknown as SecureManifest
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('The portable import recovery backup is invalid.')
  }
  if (!isRecord(value)) throw new Error('The portable import recovery backup is invalid.')
  return value
}

function isKnowledgeSnapshot(value: unknown): value is KnowledgeRepositorySnapshot {
  return isRecord(value) &&
    Array.isArray(value.memories) &&
    Array.isArray(value.documents) &&
    Array.isArray(value.chunks)
}

function canonicalKnowledgeSnapshot(
  snapshot: KnowledgeRepositorySnapshot,
): KnowledgeRepositorySnapshot {
  return {
    memories: [...snapshot.memories].sort((left, right) =>
      (right.updatedAt ?? 0) - (left.updatedAt ?? 0) ||
      (left.id ?? '').localeCompare(right.id ?? '')),
    documents: [...snapshot.documents].sort((left, right) =>
      right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)),
    chunks: [...snapshot.chunks].sort((left, right) =>
      left.documentId.localeCompare(right.documentId) ||
      left.ordinal - right.ordinal ||
      left.id.localeCompare(right.id)),
  }
}

function sameKnowledgeDocumentsAndChunks(left: KnowledgeRepositorySnapshot, right: KnowledgeRepositorySnapshot): boolean {
  return sameJson(left.documents, right.documents) && sameJson(left.chunks, right.chunks)
}

function sameJson(left: unknown, right: unknown): boolean {
  return stableJson(left) === stableJson(right)
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value))
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, sortJson(value[key])]),
  )
}

function normalizeCredential(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  if (signal.reason instanceof Error) throw signal.reason
  const error = new Error('The portable import was cancelled.')
  error.name = 'AbortError'
  throw error
}

function isCancellation(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) ||
    (error instanceof Error && error.name === 'AbortError')
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isUnprotectedWebRuntime(): boolean {
  const environment = globalThis as {
    document?: unknown
    navigator?: { product?: string }
  }
  return environment.document !== undefined &&
    environment.navigator?.product !== 'ReactNative'
}

function createPortableImportOperationId(): string {
  const randomUuid = (globalThis as {
    crypto?: { randomUUID?: () => string }
  }).crypto?.randomUUID
  if (typeof randomUuid === 'function') return randomUuid.call(globalThis.crypto)
  portableImportOperationSequence += 1
  return `pi-${Date.now().toString(36)}-${portableImportOperationSequence.toString(36)}-${Math.random().toString(36).slice(2, 14)}`
}
