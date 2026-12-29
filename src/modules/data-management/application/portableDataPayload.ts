import { getProviderRemoteModelSources, parseProviderEnabledModels } from '@/modules/providers'
import { parseAgentDefinitions, type AgentDefinition } from '@/modules/assistant-runtime'
import { throwIfAborted } from '@/core/abortSignal'
import { normalizeModelRoutingPlan, isModelRoutingPlanTarget } from '@/core/modelRoutingPlan'
import {
  PROVIDER_PLATFORM_DEFAULT_TEMPERATURE,
  defaultProviderCredentialMode,
  defaultProviderTokenPlanRegion,
  defaultProviderWireProtocol,
  isProviderPresetId,
  isProviderWireProtocol,
  normalizeProviderPresetSelection,
  normalizeProviderPresetId,
  normalizeProviderClientCompatibilityMode,
  sanitizeProviderUsageQueryConfiguration,
  sanitizeProviderPortableExportUrl,
} from '@/modules/providers'
import {
  parseUsagePortableSnapshot,
  UsageRecordRepositoryDataError,
  type UsagePortableSnapshot,
  type UsagePortableSnapshotRepository,
} from '@/modules/diagnostics'
import { legacySearchModeForProvider, resolveSearchProvider } from '@/modules/integrations'
import {
  normalizeSettingsIdentityPreferences,
  sanitizeSettingsForPortableExport,
} from '@/modules/settings'
import {
  filterTavernActiveScopeLinks,
  MAX_TAVERN_WORKSPACE_LINKS,
  MAX_TAVERN_WORKSPACE_SCOPES,
  normalizeTavernWorkspaceScopeId,
  type TavernExportOptions,
  type TavernSnapshot,
  type TavernWorkspaceExportState,
  type TavernWorkspaceRestoreSource,
  type TavernWorkspaceRestoreSourceOptions,
} from '@/modules/workspaces'
import {
  assertPortableKnowledgeSnapshot, KnowledgeImportOwnershipError, KnowledgeRepositoryCancelledError,
  selectiveKnowledgeRestoreTargets,
  type KnowledgeRestoreRevisionOptions, type PortableKnowledgeSnapshot, type SelectiveKnowledgeRestoreTargets,
} from '@/modules/knowledge'
import { matchesSavedDocumentRevisions, parseSavedDocuments, type SavedDocument, type DocumentRepository } from '@/modules/documents'
import { assertCapturedTextAttachments, parseDocumentTextSnapshot, hasValidConversationAnswerVersions, normalizeConversationContextPolicy, normalizeConversationResourceScope, normalizeConversationScenePlanSource, normalizeMessageUsageExecution, normalizeResponseLifecycle } from '@/modules/conversations'
import { parseProviderCredentialSelection, parseProviderModelParameterConfiguration } from '@/modules/providers'
import { parseProviderModelDeploymentConfiguration } from '@/types/modelDeployment'
import {
  redactSensitiveText,
  sanitizeTraceMetadata,
  sanitizeTraceMetadataValue,
  type ProcessTrace,
} from '@/core'
import type { AIProvider } from '@/types/providerContracts'
import { PROVIDER_PROTOCOL_ADAPTER_IDS } from '@/types/providerContracts'
import type { Conversation, MessageStatus } from '@/types/chatContracts'
import type {
  McpPromptManifest,
  McpResourceManifest,
  McpServerConfig,
  McpToolManifest,
} from '@/types/mcpContracts'
import type { Settings } from '@/types/settingsContracts'
import type { SkillDefinition } from '@/types/skillContracts'
import { getModelConfig } from '@/types/modelCatalog'
import { sanitizeProviderBaseUrl } from '@/types/providerBaseUrls'
import {
  buildProviderModelConfigsForStorage,
  normalizeCredentialGroupModelsForStorage,
  normalizeProviderModelsForStorage,
} from '@/utils/providerModelStorage'
import {
  clearHistoricalInjectedProviderModels,
  hasRemoteProviderModelEvidence,
  resolveProviderModelAlias,
} from '@/utils/providerModels'
import {
  exportMemoriesAsMem0,
  importMem0Memories,
} from '@/utils/mem0Interop'
import { safeHttpUrl } from '@/utils/networkUrlSafety'
import { sanitizeSkillForBackup } from '@/utils/skillSafety'
import type {
  PortableBackupCategory,
  PortableBackupSelection,
  PortableDataExportOptions,
  PortableDataExportPayload,
  PortableDataImportOptions,
  PortableDataImportResult,
  PortableDataLanguagePreferenceSource,
  PortableDataSerializedExport,
} from '../contracts'
import {
  createPortableBackupEnvelope,
  migratePortableBackup,
  normalizePortableBackupSelection,
  planPortableBackupRestore,
  selectPortableDataPayload,
  type PortableBackupRestoreExistingIds,
} from './portableBackupPolicy'

const MCP_PORTABLE_TEXT_LIMIT = 240
const MAX_CONVERSATION_TIMESTAMP = 8_640_000_000_000_000
const IMPORTED_SETTINGS_URL_FIELDS = [
  'customSearchEndpoint',
  'localModelDownloadMirrorBaseUrl',
  'observabilitySinkEndpointUrl',
  'proxyBaseUrl',
] as const satisfies readonly (keyof Settings)[]

export interface PortableDataRecordSourcePort {
  loadSettings(): Promise<Settings | null>
  loadProviders(): Promise<AIProvider[] | null>
  loadSkills(): Promise<SkillDefinition[] | null>
  loadAgentDefinitions?(): Promise<AgentDefinition[]>
  loadMcpServers(): Promise<McpServerConfig[] | null>
  loadLanguagePreferenceSource(options?: { strict: true }): Promise<PortableDataLanguagePreferenceSource>
}

export interface PortableDataConversationSourcePort {
  loadAll(): Promise<Conversation[]>
  loadReplacementSnapshot(): Promise<readonly Conversation[]>
}

export interface PortableDataKnowledgePort {
  loadRestoreRevision(options?: KnowledgeRestoreRevisionOptions): Promise<string>
  exportSnapshot(options?: Pick<PortableDataExportOptions, 'signal'>): Promise<PortableKnowledgeSnapshot>
  importMemoriesForReview(
    memories: ReturnType<typeof importMem0Memories>,
    options?: PortableDataImportOptions,
  ): Promise<void>
}

export interface PortableDataWorkspacePort {
  listScopeIds(): Promise<readonly string[]>
  exportWorkspaceState(
    conversationIds: readonly string[],
    options?: TavernExportOptions,
  ): Promise<TavernWorkspaceExportState>
  loadRestoreSource(
    conversationIds: readonly string[] | undefined,
    options?: TavernWorkspaceRestoreSourceOptions,
  ): Promise<TavernWorkspaceRestoreSource>
}

export interface PortableDataApplicationImportPlan {
  readonly portableSource: string
  readonly selection: Required<PortableBackupSelection>
  readonly preserveSecureState: boolean
  readonly conversations: readonly Conversation[]
  /** Local snapshot used for a selective merge or reviewed for full replacement. */
  readonly conversationMergeBase?: readonly Conversation[]
  /** Undefined skips preferences (including language); null restores defaults. */
  readonly settings: Settings | null | undefined
  readonly languagePreferenceSource?: PortableDataLanguagePreferenceSource
  readonly providerMetadata: readonly AIProvider[]
  readonly providerMergeBase?: readonly AIProvider[] | null
  readonly credentialProviders: readonly AIProvider[]
  readonly skills: readonly SkillDefinition[]
  readonly skillMergeBase?: readonly SkillDefinition[] | null
  readonly mcpServers: readonly McpServerConfig[]
  readonly mcpServerMergeBase?: readonly McpServerConfig[] | null
  /** Incoming records. Selective restoration merges them when capturing the rollback snapshot. */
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

export type PortableDataRecoveryResult = {
  status: 'committed' | 'rolled_back' | 'recovery_required'
  cancellationObserved: boolean
  reason?: 'protected_storage_required' | 'usage_unreadable' | 'preview_changed' | 'chat_reply_active' | 'cancelled_waiting_for_lock'
  settingsRefreshPending?: true
}

export interface PortableDataRecoveryPort {
  importApplication(
    request: {
      selection: Required<PortableBackupSelection>
      /** Undefined rejects the plan before journaling, reported as preview_changed. */
      buildPlan(): Promise<PortableDataApplicationImportPlan | undefined>
    },
    options?: Pick<PortableDataImportOptions, 'signal' | 'onRestoreAdmitted'>,
  ): Promise<PortableDataRecoveryResult>
}

export interface PortableDataPayloadFailure {
  operation: 'import'
  detail: string
  error: unknown
}

export interface PortableDataPayloadRuntimeDependencies {
  records: PortableDataRecordSourcePort
  conversations: PortableDataConversationSourcePort
  knowledge: PortableDataKnowledgePort
  workspaces: PortableDataWorkspacePort
  usage: UsagePortableSnapshotRepository & {
    /** Export can migrate legacy data; reviewing a restore must only read the local ledger. */
    loadForExport?: UsagePortableSnapshotRepository['load']
  }
  documents: Pick<DocumentRepository, 'loadSnapshot'>
  recovery: PortableDataRecoveryPort
  now(): number
  reportFailure(failure: PortableDataPayloadFailure): void | Promise<void>
}

export interface PortableDataPayloadRuntime {
  exportPayload(options?: PortableDataExportOptions): Promise<PortableDataExportPayload>
  exportJson(options?: PortableDataExportOptions): Promise<PortableDataSerializedExport>
  importJson(
    json: string,
    options?: PortableDataImportOptions,
  ): Promise<PortableDataImportResult>
}

function snapshotExportOptions({ signal, selection, tavern }: PortableDataExportOptions) {
  throwIfAborted(signal)
  return {
    signal,
    selection: selection && normalizePortableBackupSelection(selection),
    tavern: tavern && { ...tavern },
  }
}

export function createPortableDataPayloadRuntime(
  dependencies: PortableDataPayloadRuntimeDependencies,
): PortableDataPayloadRuntime {
  async function exportPayload(
    options: PortableDataExportOptions = {},
  ): Promise<PortableDataExportPayload> {
    return readPayload(snapshotExportOptions(options))
  }

  async function readPayload(options: ReturnType<typeof snapshotExportOptions>): Promise<PortableDataExportPayload> {
    const { signal } = options
    const selection = options.selection ?? normalizePortableBackupSelection()
    const has = (category: PortableBackupCategory) => selection.categories.includes(category)
    const includeSettings = has('settings')
    const includeWorkspaces = has('workspaces')
    const [
      conversations,
      settings,
      providers,
      skills,
      mcpServers,
      languagePreferenceSource,
      context,
      usage,
      savedDocuments,
      agentDefinitions,
    ] = await Promise.all([
      // A partial read would also omit workspace links owned by unreadable chats.
      has('conversations') || includeWorkspaces ? dependencies.conversations.loadReplacementSnapshot() : [],
      includeSettings ? dependencies.records.loadSettings() : null,
      has('providers') || has('models') ? dependencies.records.loadProviders() : [],
      has('skills') ? dependencies.records.loadSkills() : [],
      has('mcp') ? dependencies.records.loadMcpServers() : [],
      includeSettings ? dependencies.records.loadLanguagePreferenceSource({ strict: true }) : undefined,
      has('knowledge') ? dependencies.knowledge.exportSnapshot({ signal }) : undefined,
      has('usage') ? dependencies.usage.loadForExport?.({ signal }) ?? dependencies.usage.load({ signal }) : undefined,
      has('documents') ? dependencies.documents.loadSnapshot({ signal }) : undefined,
      includeSettings ? dependencies.records.loadAgentDefinitions?.() : undefined,
    ])
    throwIfAborted(signal)
    const { entries: workspaceEntries, activeScopeLinks: activeScopes } = includeWorkspaces
      ? await dependencies.workspaces.exportWorkspaceState(conversations.map((conversation) => conversation.id), options.tavern)
      : { entries: [], activeScopeLinks: {} }
    throwIfAborted(signal)
    const exportedAt = dependencies.now()
    const normalizedConversations = has('conversations') ? conversations.map(normalizeConversation) : []
    const tavernSnapshots = workspaceEntries.length
      ? Object.fromEntries(workspaceEntries.map((entry) => [entry.scopeId, entry.snapshot]))
      : undefined
    const tavernSnapshotAudits = workspaceEntries.length
      ? Object.fromEntries(workspaceEntries.map((entry) => [entry.scopeId, entry.exportAudit]))
      : undefined

    const payload: PortableDataExportPayload = {
      app: 'islemind',
      version: 2,
      conversations: normalizedConversations,
      settings: settings ? sanitizeSettingsForPortableExport(settings) : null,
      languagePreferenceSource,
      providers: (providers ?? [])
        .filter(isProviderLike)
        .map(normalizeProvider)
        .map((provider) => ({
          ...provider,
          baseUrl: sanitizeProviderPortableExportUrl(provider.baseUrl),
        })),
      skills: (skills ?? [])
        .map(normalizeSkill)
        .filter((skill): skill is SkillDefinition => Boolean(skill)),
      mcpServers: (mcpServers ?? [])
        .map(sanitizeMcpServerForPortableExport)
        .filter((server): server is McpServerConfig => Boolean(server)),
      context,
      tavernSnapshots,
      tavernSnapshotAudits,
      tavernActiveScopes: Object.keys(activeScopes).length ? activeScopes : undefined,
      mem0: context ? exportMemoriesAsMem0(
        context.memories,
        { app_id: 'islemind' },
        new Date(exportedAt).toISOString(),
      ) : undefined,
      ...(usage ? { usage } : {}),
      ...(savedDocuments ? { savedDocuments } : {}),
      ...(agentDefinitions ? { agentDefinitions: parseAgentDefinitions(agentDefinitions) } : {}),
      exportedAt,
    }
    return selectPortableDataPayload(payload, selection)
  }

  async function exportJson(
    input: PortableDataExportOptions = {},
  ): Promise<PortableDataSerializedExport> {
    const options = snapshotExportOptions(input)
    const payload = await readPayload(options)
    throwIfAborted(options.signal)
    const serialized = options.selection
      ? createPortableBackupEnvelope(payload, options.selection, payload.exportedAt)
      : payload
    return {
      json: JSON.stringify(serialized, null, 2),
      tavernSnapshotAudits: payload.tavernSnapshotAudits,
    }
  }

  async function importJson(
    json: string,
    options: PortableDataImportOptions = {},
  ): Promise<PortableDataImportResult> {
    if (options.signal?.aborted) return cancelledImportResult()

    let data: unknown
    try {
      data = JSON.parse(json.startsWith('\uFEFF') ? json.slice(1) : json)
    } catch (error) {
      await dependencies.reportFailure({
        operation: 'import',
        detail: 'portableDataPayload:parse',
        error,
      })
      return { ok: false, kind: 'invalid', reason: 'invalid_json' }
    }

    const backup = migratePortableBackup(data)
    if (backup && isExportPayload(backup.payload)) {
      const payload = backup.payload
      const selection = normalizePortableBackupSelection(backup.selection)
      const has = (category: PortableBackupCategory) => selection.categories.includes(category)
      if (has('conversations') && !hasUniqueConversationAndMessageIds(payload.conversations)) {
        return { ok: false, kind: 'invalid', reason: 'invalid_structure' }
      }
      if ((has('providers') || has('models')) && !hasUniqueRecordIds(payload.providers)) {
        return { ok: false, kind: 'invalid', reason: 'invalid_structure' }
      }
      let importedUsage: UsagePortableSnapshot | undefined
      let importedDocuments: SavedDocument[] | undefined
      let importedAgents: AgentDefinition[] | undefined
      let importedTavernSnapshots: PortableDataExportPayload['tavernSnapshots']
      const knowledge = has('knowledge') ? payload.context : { memories: [], documents: [], chunks: [] }
      try {
        if (has('knowledge')) {
          if (knowledge !== undefined) assertPortableKnowledgeSnapshot(knowledge)
          else if (selection.mode === 'selective') throw new TypeError('The selected knowledge snapshot is missing.')
        }
        importedAgents = payload.agentDefinitions === undefined ? undefined : parseAgentDefinitions(payload.agentDefinitions)
        importedDocuments = payload.savedDocuments === undefined ? undefined : parseSavedDocuments(payload.savedDocuments)
        importedTavernSnapshots = has('workspaces') ? normalizeImportedTavernSnapshots(payload.tavernSnapshots) : undefined
        if (selection.mode === 'selective' && selection.categories.includes('documents') && importedDocuments === undefined) {
          throw new Error('The selected document snapshot is missing.')
        }
        importedUsage = payload.usage === undefined
          ? undefined
          : parseUsagePortableSnapshot(payload.usage)
        if (
          selection.mode === 'selective' &&
          selection.categories.includes('usage') &&
          importedUsage === undefined
        ) {
          throw new Error('The selected usage snapshot is missing.')
        }
      } catch (error) {
        await dependencies.reportFailure({
          operation: 'import',
          detail: 'portableDataPayload:snapshot-validation',
          error,
        })
        return { ok: false, kind: 'invalid', reason: 'invalid_structure' }
      }
      try {
        throwIfPortableImportCancelled(options.signal)
        const selective = selection.mode === 'selective'
        const importedProviders = payload.providers.map(normalizeProvider)
        const importedConversations = payload.conversations.map(normalizeConversation)
        const importedSettings = payload.settings
          ? normalizeSettingsIdentityPreferences(
              sanitizeImportedSettingsUrls({
                ...payload.settings,
                observabilitySinkApiKeyConfigured: false,
              }),
            )
          : selective ? undefined : null
        const importedSkills = Array.isArray(payload.skills)
          ? payload.skills
              .map(normalizeSkill)
              .filter((skill): skill is SkillDefinition => Boolean(skill))
          : []
        const importedMcpServers = Array.isArray(payload.mcpServers)
          ? payload.mcpServers
              .map(normalizeMcpServer)
              .filter((server): server is McpServerConfig => Boolean(server))
          : []
        if (has('skills') && !hasUniqueRecordIds(importedSkills)) {
          return { ok: false, kind: 'invalid', reason: 'invalid_structure' }
        }
        if (has('mcp') && !hasUniqueRecordIds(importedMcpServers)) {
          return { ok: false, kind: 'invalid', reason: 'invalid_structure' }
        }
        const importedTavernEntries = Object.entries(importedTavernSnapshots ?? {})
          .map(([scopeId, snapshot]) => ({ scopeId, snapshot }))
        if (importedTavernEntries.length > MAX_TAVERN_WORKSPACE_SCOPES) {
          return { ok: false, kind: 'invalid', reason: 'workspace_limit_exceeded' }
        }
        // Full replacement has no local link owners or targets. Reject oversized
        // backups before reading local chats, and reuse the admitted links below.
        const incomingLinks = has('workspaces') ? payload.tavernActiveScopes ?? {} : {}
        const importedActiveScopeLinks = selective || !payload.tavernActiveScopes ? incomingLinks
          : filterTavernActiveScopeLinks(incomingLinks, {
              conversationIds: importedConversations.map(chat => chat.id),
              scopeIds: importedTavernEntries.map(entry => entry.scopeId),
            })
        const importedLinkCount = Object.keys(importedActiveScopeLinks).length
        if (!selective && importedLinkCount > MAX_TAVERN_WORKSPACE_LINKS) {
          return { ok: false, kind: 'invalid', reason: 'workspace_link_limit_exceeded' }
        }
        const workspaceReviewScopeIds = selective && options.confirmRestore && importedTavernEntries.length > 0
          ? new Set(importedTavernEntries.map(({ scopeId }) => scopeId))
          : undefined

        const createPreview = (sources: PortableRestoreSources) => planPortableBackupRestore({
          backup: { ...backup, payload: { ...payload, context: knowledge, tavernSnapshots: importedTavernSnapshots } },
          existing: portableRestoreExistingIds(sources, !selective),
          conflictMode: selective ? 'merge' : 'replace',
        })
        let reviewedConflicts: Set<string> | undefined
        let reviewedConversations: Map<string, string> | undefined
        let reviewedFullConversations: readonly Conversation[] | undefined
        let reviewedKnowledgeRevision: string | undefined
        let reviewedKnowledgeTargets: SelectiveKnowledgeRestoreTargets | undefined
        let reviewedWorkspaceSnapshots: ReadonlyMap<string, string> | undefined
        let reviewedWorkspaceLinks: Readonly<Record<string, string>> | undefined
        let reviewedSkills: ReadonlyMap<string, string> | undefined
        let reviewedMcpServers: ReadonlyMap<string, string> | undefined
        let reviewedProviderModelConfigurations: ReadonlyMap<string, string> | undefined
        let reviewedUsage: UsagePortableSnapshot | undefined
        let reviewedDocumentRevisions: ReadonlyMap<string, string | null> | undefined
        let reviewedAgentDefinitions: readonly AgentDefinition[] | undefined
        if (options.confirmRestore) {
          const sources = await loadPortableRestoreSources(dependencies, selection, {
            includeDocuments: importedDocuments !== undefined,
            includeAgentDefinitions: importedAgents !== undefined,
            workspacePreview: {
              reviewLinks: selective && importedLinkCount > 0,
              options: { reviewScopeIds: workspaceReviewScopeIds, signal: options.signal },
            },
          })
          throwIfPortableImportCancelled(options.signal)
          const localScopeIds = selective ? sources.workspaceIds ?? [] : []
          if (workspaceReviewScopeIds && localScopeIds.length + workspaceReviewScopeIds.size > MAX_TAVERN_WORKSPACE_SCOPES &&
              new Set([...localScopeIds, ...workspaceReviewScopeIds]).size > MAX_TAVERN_WORKSPACE_SCOPES) {
            return { ok: false, kind: 'invalid', reason: 'workspace_limit_exceeded' }
          }
          const localLinks = sources.workspaceActiveScopeLinks ?? {}
          if (selective && importedLinkCount + Object.keys(localLinks).length > MAX_TAVERN_WORKSPACE_LINKS) {
            const scopeIds = [...localScopeIds, ...importedTavernEntries.map(entry => entry.scopeId)]
            const links = { ...localLinks, ...filterTavernActiveScopeLinks(importedActiveScopeLinks, { scopeIds }) }
            // Only read unselected chats if resolving their ownership could change the result.
            if (Object.keys(links).length > MAX_TAVERN_WORKSPACE_LINKS) {
              const local = sources.conversations ?? await dependencies.conversations.loadReplacementSnapshot()
              throwIfPortableImportCancelled(options.signal)
              const conversationIds = [...local, ...(has('conversations') ? importedConversations : [])].map(chat => chat.id)
              if (Object.keys(filterTavernActiveScopeLinks(links, { conversationIds })).length > MAX_TAVERN_WORKSPACE_LINKS) {
                return { ok: false, kind: 'invalid', reason: 'workspace_link_limit_exceeded' }
              }
            }
          }
          const preview = createPreview(sources)
          if (importedLinkCount > 0 && (!selective || Object.keys(filterTavernActiveScopeLinks(importedActiveScopeLinks, {})).length > 0)) {
            preview.hasWorkspaceLinkCandidates = true
          }
          if (selective) {
            reviewedConflicts = new Set(preview.conflicts.map(restoreConflictKey))
            reviewedWorkspaceSnapshots = sources.workspaceReviewSnapshots
            reviewedWorkspaceLinks = sources.workspaceActiveScopeLinks
            const collidingConversationIds = new Set(preview.conflicts
              .filter(conflict => conflict.category === 'conversations').map(conflict => conflict.id))
            reviewedConversations = new Map(sources.conversations
              ?.filter(conversation => collidingConversationIds.has(conversation.id))
              .map(conversation => [conversation.id, JSON.stringify(conversation)]))
            if (has('skills')) reviewedSkills = snapshotMatchingRecords(sources.skills, importedSkills)
            if (has('mcp')) reviewedMcpServers = snapshotMatchingRecords(sources.mcpServers, importedMcpServers)
            if (has('models')) reviewedProviderModelConfigurations = snapshotMatchingRecords(
              sources.providers, importedProviders, providerModelConfiguration,
            )
          } else {
            // A full restore can also erase records not present in the backup.
            reviewedFullConversations = sources.conversations
          }
          if (has('knowledge') && knowledge !== undefined) {
            if (selective) reviewedKnowledgeTargets = selectiveKnowledgeRestoreTargets(knowledge, dependencies.now())
            reviewedKnowledgeRevision = await dependencies.knowledge.loadRestoreRevision({
              signal: options.signal,
              selective: reviewedKnowledgeTargets,
            })
          }
          if (has('usage') && importedUsage) {
            try {
              reviewedUsage = await dependencies.usage.load({ signal: options.signal })
            } catch (error) {
              if (options.signal?.aborted) return cancelledImportResult()
              if (error instanceof UsageRecordRepositoryDataError) {
                return { ok: false, kind: 'invalid', reason: 'usage_unreadable' }
              }
              throw error
            }
          }
          if (sources.documents && importedDocuments) {
            const revisions = new Map(sources.documents.map(({ id, revision }) => [id, revision]))
            reviewedDocumentRevisions = selective
              ? new Map(importedDocuments.map(({ id }) => [id, revisions.get(id) ?? null]))
              : revisions
          }
          if (sources.agentDefinitions && importedAgents) {
            const incomingIds = new Set(importedAgents.map(({ id }) => id))
            // Clone the reviewed data: Agent revisions can be reused after deletion.
            reviewedAgentDefinitions = parseAgentDefinitions(selective
              ? sources.agentDefinitions.filter(({ id }) => incomingIds.has(id))
              : sources.agentDefinitions)
          }
          throwIfPortableImportCancelled(options.signal)
          const confirmed = await options.confirmRestore(preview)
          throwIfPortableImportCancelled(options.signal)
          if (!confirmed) return cancelledImportResult()
        }

        let conversationCount = importedConversations.length
        let rejectedPlanReason: 'preview_changed' | 'workspace_limit_exceeded' | 'workspace_link_limit_exceeded' = 'preview_changed'
        const recovery = await dependencies.recovery.importApplication({
          selection,
          // Review only describes the incoming changes. Merge against live data
          // under the recovery lock, after a preceding clear or import settles.
          async buildPlan() {
            const current = selective
              ? await loadPortableRestoreSources(dependencies, selection, {
                  includeDocuments: !!reviewedConflicts && importedDocuments !== undefined,
                })
              : undefined
            const conversations = current?.conversations
              ? mergeById(current.conversations, importedConversations)
              : importedConversations
            // The workspace replacement also replaces local links. A best-effort
            // read would silently drop links to chats it could not decode.
            const linkOwners = selective && has('workspaces') && !has('conversations')
              ? await dependencies.conversations.loadReplacementSnapshot()
              : conversations
            const conversationIds = linkOwners.map((conversation) => conversation.id)
            const workspaceSource = selective && has('workspaces')
              ? await dependencies.workspaces.loadRestoreSource(conversationIds, {
                  signal: options.signal, reviewScopeIds: workspaceReviewScopeIds,
                })
              : undefined
            const tavernEntries = workspaceSource
              ? mergeWorkspaceEntries(workspaceSource.entries, importedTavernEntries)
              : importedTavernEntries
            // Discard invalid incoming links before they can shadow valid local links in the merge.
            const admittedWorkspaceLinks = selective && importedLinkCount > 0
              ? filterTavernActiveScopeLinks(importedActiveScopeLinks, {
                  conversationIds, scopeIds: tavernEntries.map(({ scopeId }) => scopeId),
                })
              : importedActiveScopeLinks
            if (current && reviewedConflicts) {
              const conflicts = reviewedConflicts
              const chats = reviewedConversations
              const livePreview = createPreview({ ...current, workspaceIds: workspaceSource?.scopeIds })
              const liveConflicts = new Set(livePreview.conflicts.map(restoreConflictKey))
              // A removed conflict can turn a reviewed skip or replacement into a creation.
              if (liveConflicts.size !== conflicts.size || [...liveConflicts].some(key => !conflicts.has(key)) ||
                current.conversations?.some(conversation => chats?.has(conversation.id) &&
                  chats.get(conversation.id) !== JSON.stringify(conversation)) ||
                (reviewedWorkspaceSnapshots && workspaceSource &&
                  !matchesRecordSnapshot(reviewedWorkspaceSnapshots, workspaceSource.reviewSnapshots)) ||
                (reviewedWorkspaceLinks && workspaceSource &&
                  overwritesChangedWorkspaceLink(reviewedWorkspaceLinks, workspaceSource.activeScopeLinks, admittedWorkspaceLinks)) ||
                (reviewedSkills && !matchesRecordSnapshot(reviewedSkills, snapshotMatchingRecords(current.skills, importedSkills))) ||
                (reviewedMcpServers && !matchesRecordSnapshot(reviewedMcpServers, snapshotMatchingRecords(current.mcpServers, importedMcpServers))) ||
                (reviewedProviderModelConfigurations && !matchesRecordSnapshot(reviewedProviderModelConfigurations,
                  snapshotMatchingRecords(current.providers, importedProviders, providerModelConfiguration))) ||
                (reviewedDocumentRevisions && !matchesSavedDocumentRevisions(current.documents ?? [], reviewedDocumentRevisions))) return undefined
            }
            throwIfPortableImportCancelled(options.signal)
            const tavernActiveScopeLinks = { ...workspaceSource?.activeScopeLinks, ...admittedWorkspaceLinks }
            if (tavernEntries.length > MAX_TAVERN_WORKSPACE_SCOPES) {
              rejectedPlanReason = 'workspace_limit_exceeded'
              return undefined
            }
            if (Object.keys(tavernActiveScopeLinks).length > MAX_TAVERN_WORKSPACE_LINKS) {
              rejectedPlanReason = 'workspace_link_limit_exceeded'
              return undefined
            }
            const settings = selective && has('settings') && importedSettings
              ? mergeSelectiveSettings(await dependencies.records.loadSettings(), importedSettings)
              : importedSettings
            conversationCount = conversations.length

            return {
              portableSource: json,
              selection,
              preserveSecureState: selective,
              conversations,
              conversationMergeBase: current?.conversations ?? reviewedFullConversations,
              settings,
              languagePreferenceSource: settings !== undefined && isLanguagePreferenceSource(payload.languagePreferenceSource)
                ? payload.languagePreferenceSource
                : undefined,
              providerMetadata: selective
                ? mergeProvidersForSelectiveRestore(current?.providers ?? [], importedProviders, selection)
                : importedProviders,
              providerMergeBase: current?.providers,
              credentialProviders: payload.providers,
              skills: selective && has('skills') ? mergeById(current?.skills ?? [], importedSkills) : importedSkills,
              skillMergeBase: current?.skills,
              mcpServers: selective && has('mcp') ? mergeById(current?.mcpServers ?? [], importedMcpServers) : importedMcpServers,
              mcpServerMergeBase: current?.mcpServers,
              knowledge,
              reviewedKnowledgeRevision,
              reviewedKnowledgeTargets,
              usage: importedUsage,
              reviewedUsage,
              savedDocuments: importedDocuments,
              reviewedDocumentRevisions,
              agentDefinitions: importedAgents,
              reviewedAgentDefinitions,
              tavernEntries,
              tavernActiveScopeLinks,
              tavernMergeBaseRevision: workspaceSource?.repositoryRevision,
              conversationIds,
            }
          },
        }, options.signal || options.onRestoreAdmitted
          ? { signal: options.signal, onRestoreAdmitted: options.onRestoreAdmitted }
          : undefined)
        if (recovery.status !== 'committed') {
          if (recovery.status === 'rolled_back' && recovery.reason === 'cancelled_waiting_for_lock') {
            return cancelledImportResult()
          }
          if (recovery.reason === 'preview_changed' || recovery.reason === 'chat_reply_active') {
            return { ok: false, kind: 'invalid', reason: recovery.reason === 'preview_changed' ? rejectedPlanReason : recovery.reason }
          }
          try {
            await dependencies.reportFailure({
              operation: 'import',
              detail: `portableDataPayload:recovery:${recovery.status}`,
              error: new Error('The portable import recovery transaction did not commit.'),
            })
          } catch {
            // Diagnostics must not mask an already known durable outcome.
          }
          if (recovery.status === 'recovery_required') {
            return { ok: false, kind: 'invalid', reason: 'recovery_required' }
          }
          return {
            ok: false,
            kind: 'invalid',
            reason: recovery.cancellationObserved
              ? 'operation_cancelled'
              : recovery.reason === 'protected_storage_required' || recovery.reason === 'usage_unreadable'
                ? recovery.reason
                : 'persistence_failed',
          }
        }
        return {
          ok: true,
          kind: 'islemind',
          conversations: conversationCount,
          ...(recovery.settingsRefreshPending ? { settingsRefreshPending: true as const } : {}),
        }
      } catch (error) {
        if (error instanceof KnowledgeImportOwnershipError) {
          return { ok: false, kind: 'invalid', reason: 'invalid_structure' }
        }
        await dependencies.reportFailure({
          operation: 'import',
          detail: 'portableDataPayload:persistence',
          error,
        })
        return isPortableImportCancellation(error, options.signal)
          ? cancelledImportResult()
          : { ok: false, kind: 'invalid', reason: 'persistence_failed' }
      }
    }

    if (!isMem0ImportPayload(data)) {
      return { ok: false, kind: 'invalid', reason: 'invalid_structure' }
    }

    let memories: ReturnType<typeof importMem0Memories>
    try {
      memories = importMem0Memories(data, { defaultStatus: 'pending' })
    } catch (error) {
      await dependencies.reportFailure({
        operation: 'import',
        detail: 'portableDataPayload:mem0-validation',
        error,
      })
      return { ok: false, kind: 'invalid', reason: 'invalid_structure' }
    }
    if (!memories.length) {
      return { ok: false, kind: 'invalid', reason: 'invalid_structure' }
    }

    try {
      throwIfPortableImportCancelled(options.signal)
      await dependencies.knowledge.importMemoriesForReview(memories, options)
      return { ok: true, kind: 'mem0', memories: memories.length }
    } catch (error) {
      await dependencies.reportFailure({
        operation: 'import',
        detail: 'portableDataPayload:mem0-persistence',
        error,
      })
      return isPortableImportCancellation(error, options.signal)
        ? cancelledImportResult()
        : { ok: false, kind: 'invalid', reason: 'persistence_failed' }
    }
  }

  return Object.freeze({ exportPayload, exportJson, importJson })
}

async function loadPortableRestoreSources(
  dependencies: PortableDataPayloadRuntimeDependencies,
  selection: Required<PortableBackupSelection>,
  options: { includeDocuments: boolean; includeAgentDefinitions?: boolean; workspacePreview?: {
    reviewLinks: boolean; options: TavernWorkspaceRestoreSourceOptions
  } },
) {
  const has = (category: PortableBackupCategory) => selection.categories.includes(category)
  const workspacePreview = options.workspacePreview
  const [providers, conversations, workspaces, skills, mcpServers, documents, agentDefinitions] = await Promise.all([
    has('providers') || has('models') ? dependencies.records.loadProviders() : undefined,
    has('conversations') ? dependencies.conversations.loadReplacementSnapshot() : undefined,
    has('workspaces') && workspacePreview
      ? workspacePreview.options.reviewScopeIds || workspacePreview.reviewLinks
        ? dependencies.workspaces.loadRestoreSource(workspacePreview.reviewLinks ? undefined : [], workspacePreview.options)
        : dependencies.workspaces.listScopeIds().then(scopeIds => ({ scopeIds, reviewSnapshots: undefined, activeScopeLinks: undefined }))
      : undefined,
    has('skills') ? dependencies.records.loadSkills() : undefined,
    has('mcp') ? dependencies.records.loadMcpServers() : undefined,
    has('documents') && options.includeDocuments ? dependencies.documents.loadSnapshot() : undefined,
    has('settings') && options.includeAgentDefinitions ? dependencies.records.loadAgentDefinitions?.() : undefined,
  ])
  return {
    providers, conversations, workspaceIds: workspaces?.scopeIds, workspaceReviewSnapshots: workspaces?.reviewSnapshots,
    workspaceActiveScopeLinks: workspaces?.activeScopeLinks,
    skills, mcpServers, documents, agentDefinitions,
  }
}

type PortableRestoreSources = Awaited<ReturnType<typeof loadPortableRestoreSources>>

function portableRestoreExistingIds(
  { providers, conversations, workspaceIds, skills, mcpServers, documents }: PortableRestoreSources,
  includeCatalogModelIds: boolean,
): PortableBackupRestoreExistingIds {
  return {
    providerIds: providers?.map((provider) => provider.id),
    modelIds: includeCatalogModelIds ? providers?.flatMap(providerModelIds) : undefined,
    conversationIds: conversations?.map((conversation) => conversation.id),
    workspaceIds,
    skillIds: skills?.map((skill) => skill.id),
    mcpServerIds: mcpServers?.map((server) => server.id),
    documentIds: documents?.map((document) => document.id),
  }
}

function restoreConflictKey({ category, id }: { category: PortableBackupCategory; id: string }): string {
  return `${category}:${id}`
}

function snapshotMatchingRecords<T extends { id: string }>(
  current: readonly T[] | null | undefined,
  incoming: readonly T[],
  project: (record: T) => object = record => record,
): ReadonlyMap<string, string> {
  const incomingIds = new Set(incoming.map(record => record.id))
  return new Map(current?.filter(record => incomingIds.has(record.id)).map(record => [record.id, JSON.stringify(project(record))]))
}

function matchesRecordSnapshot(reviewed: ReadonlyMap<string, string>, current: ReadonlyMap<string, string>): boolean {
  return reviewed.size === current.size && [...reviewed].every(([id, record]) => current.get(id) === record)
}

function providerModelIds(provider: AIProvider): string[] {
  return Array.from(new Set([
    ...provider.models,
    ...(provider.manualModels ?? []),
    ...(provider.modelConfigs ?? []).map((model) => model.id),
  ]))
}

function mergeSelectiveSettings(current: Settings | null, imported: Settings): Settings {
  // These destinations can receive local credentials retained by selective restore.
  const merged = { ...current, ...imported,
    proxyMode: current?.proxyMode, proxyBaseUrl: current?.proxyBaseUrl,
    customSearchEndpoint: current?.customSearchEndpoint, observabilitySinkEndpointUrl: current?.observabilitySinkEndpointUrl }
  // Resolve older backups from their own values before local search settings can override them.
  if (imported.searchProvider === undefined && imported.webSearchMode !== undefined) {
    const provider = resolveSearchProvider({
      webSearchMode: imported.webSearchMode,
      webSearchEnabled: imported.webSearchEnabled ?? Boolean(imported.webSearchMode && imported.webSearchMode !== 'off'),
    })
    merged.searchProvider = provider
    merged.webSearchMode = legacySearchModeForProvider(provider)
    merged.webSearchEnabled = provider !== 'off'
  }
  return merged
}

function mergeProvidersForSelectiveRestore(
  currentProviders: readonly AIProvider[],
  importedProviders: readonly AIProvider[],
  selection: Required<PortableBackupSelection>,
): AIProvider[] {
  const restoreProviders = selection.categories.includes('providers')
  const restoreModels = selection.categories.includes('models')
  const current = currentProviders.filter(isProviderLike).map(normalizeProvider)
  if (!restoreProviders && !restoreModels) return current

  const byId = new Map(current.map((provider) => [provider.id, provider]))
  for (const imported of importedProviders) {
    const existing = byId.get(imported.id)
    if (!existing && !restoreProviders) continue
    // Secure storage is unchanged. Only the current connection can bind its
    // keys to an endpoint, group, and observed model catalog.
    const connection = existing ?? createDisconnectedProvider(imported)
    const restored = restoreModels ? restoreProviderModelConfiguration(connection, imported) : connection
    const history = uniqueStrings([
      ...(stringArray(existing?.invalidatedCatalogModels) ?? []),
      ...(stringArray(imported.invalidatedCatalogModels) ?? []),
      ...(restoreModels ? unboundCatalogModelIds(imported) : []),
    ])
    byId.set(imported.id, { ...restored, invalidatedCatalogModels: history.length ? history : undefined,
      modelDeploymentObservations: undefined })
  }
  return [...byId.values()]
}

function createDisconnectedProvider(imported: AIProvider): AIProvider {
  return {
    ...imported,
    enabled: false,
    models: [], manualModels: [], enabledModels: undefined, modelAliases: [], modelConfigs: [],
    modelAvailability: undefined, modelCatalogKnown: false,
    modelParameterOverrides: undefined, modelDeploymentOverrides: undefined,
    lastModelSyncAt: undefined, lastModelSyncStatus: 'idle', lastModelSyncMessage: undefined, lastModelSyncCode: undefined,
    lastTestedAt: undefined, lastTestStatus: 'idle', lastTestModel: undefined, lastTestMessage: undefined,
    lastTestCode: undefined, lastModelTestCapabilityChecks: undefined,
    credentialGroups: imported.credentialGroups?.map(({ id, label, enabled }) => ({ id, label, enabled, apiKey: '', availableModels: [] })),
  }
}

// Only these preferences are replaced; the local catalog and health can refresh during review.
function providerModelConfiguration(provider: AIProvider) {
  const { manualModels, enabledModels, modelAliases, modelParameterOverrides, modelDeploymentOverrides } = provider
  return { manualModels, enabledModels, modelAliases, modelParameterOverrides, modelDeploymentOverrides }
}

function restoreProviderModelConfiguration(existing: AIProvider, imported: AIProvider): AIProvider {
  const tested = existing.lastTestModel
  const testTargetChanged = tested && resolveProviderModelAlias(existing, tested) !== resolveProviderModelAlias(imported, tested)
  return {
    ...existing,
    ...providerModelConfiguration(imported),
    ...(testTargetChanged ? {
      lastTestedAt: undefined, lastTestStatus: 'idle' as const, lastTestModel: undefined, lastTestMessage: undefined,
      lastTestCode: undefined, lastModelTestCapabilityChecks: undefined,
    } : {}),
  }
}

function unboundCatalogModelIds(provider: AIProvider): string[] {
  const explicit = new Set(provider.manualModels)
  return [
    ...provider.models.filter(model => !explicit.has(model)),
    ...(provider.credentialGroups ?? []).flatMap(group => [
      ...(group.availableModels ?? []), ...(stringArray(group.invalidatedCatalogModels) ?? []),
    ]),
    ...(provider.lastTestStatus === 'ok' && typeof provider.lastTestModel === 'string' ? [provider.lastTestModel] : []),
  ]
}

function normalizeImportedTavernSnapshots(
  value: PortableDataExportPayload['tavernSnapshots'],
): PortableDataExportPayload['tavernSnapshots'] {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new TypeError('The workspace snapshot collection is invalid.')
  const snapshots = new Map<string, TavernSnapshot>()
  for (const [rawScopeId, snapshot] of Object.entries(value)) {
    const scopeId = normalizeTavernWorkspaceScopeId(rawScopeId)
    if (!scopeId || snapshots.has(scopeId)) throw new TypeError('A workspace snapshot ID is invalid or ambiguous.')
    if (!isRecord(snapshot)) throw new TypeError('A workspace snapshot is invalid.')
    // The workspace owner still normalizes the fields of older snapshots.
    snapshots.set(scopeId, snapshot)
  }
  return Object.fromEntries(snapshots)
}

function mergeWorkspaceEntries(
  current: TavernWorkspaceRestoreSource['entries'],
  imported: TavernWorkspaceRestoreSource['entries'],
): TavernWorkspaceRestoreSource['entries'] {
  const byId = new Map(current.map(entry => [entry.scopeId, entry]))
  for (const entry of imported) byId.set(entry.scopeId, entry)
  return [...byId.values()]
}

function overwritesChangedWorkspaceLink(
  reviewed: Readonly<Record<string, string>>,
  current: Readonly<Record<string, string>>,
  incoming: Readonly<Record<string, string>>,
): boolean {
  const targetOf = (links: Readonly<Record<string, string>>, owner: string) =>
    Object.hasOwn(links, owner) ? links[owner] : undefined
  return Object.entries(incoming).some(([owner, target]) => {
    const currentTarget = targetOf(current, owner)
    return currentTarget !== target && currentTarget !== targetOf(reviewed, owner)
  })
}

function mergeById<T extends { id: string }>(
  current: readonly T[],
  imported: readonly T[],
): T[] {
  const byId = new Map(current.map((item) => [item.id, item]))
  for (const item of imported) byId.set(item.id, item)
  return [...byId.values()]
}

function cancelledImportResult(): PortableDataImportResult {
  return { ok: false, kind: 'invalid', reason: 'operation_cancelled' }
}

function throwIfPortableImportCancelled(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  if (signal.reason instanceof Error) throw signal.reason
  const error = new Error('The portable data import was cancelled.')
  error.name = 'AbortError'
  throw error
}

function isPortableImportCancellation(error: unknown, signal?: AbortSignal): boolean {
  if (!signal?.aborted) return false
  return error === signal.reason || error instanceof KnowledgeRepositoryCancelledError ||
    (error instanceof Error && error.name === 'AbortError')
}

function isMem0ImportPayload(
  value: unknown,
): value is Parameters<typeof importMem0Memories>[0] {
  if (Array.isArray(value)) return true
  if (!isRecord(value)) return false
  if (value.schema === 'islemind.mem0.v1') return Array.isArray(value.memories)
  return Array.isArray(value.memories) || Array.isArray(value.results)
}

function isExportPayload(value: unknown): value is PortableDataExportPayload {
  if (!isRecord(value)) return false
  if (value.app !== 'islemind' || (value.version !== 1 && value.version !== 2)) return false
  if (!Array.isArray(value.conversations) || !value.conversations.every(isConversationLike)) return false
  if (!Array.isArray(value.providers) || !value.providers.every(isProviderLike)) return false
  if (value.skills !== undefined && !Array.isArray(value.skills)) return false
  if (value.mcpServers !== undefined && !Array.isArray(value.mcpServers)) return false
  if (value.tavernActiveScopes !== undefined && !isRecord(value.tavernActiveScopes)) return false
  if (value.settings !== null && value.settings !== undefined && !isRecord(value.settings)) return false
  return true
}

function hasUniqueConversationAndMessageIds(conversations: readonly Conversation[]): boolean {
  const conversationIds = new Set<string>()
  for (const { id, messages } of conversations) {
    if (conversationIds.has(id)) return false
    conversationIds.add(id)
    const messageIds = new Set<string>()
    for (const message of messages) {
      if (messageIds.has(message.id)) return false
      messageIds.add(message.id)
    }
  }
  return true
}

function hasUniqueRecordIds(records: readonly { readonly id: string }[]): boolean {
  const ids = new Set<string>()
  for (const { id } of records) {
    if (ids.has(id)) return false
    ids.add(id)
  }
  return true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isLanguagePreferenceSource(
  value: unknown,
): value is PortableDataLanguagePreferenceSource {
  return value === 'system' || value === 'user'
}

function isConversationLike(value: unknown): value is Conversation {
  if (!isRecord(value) || !hasValidConversationAnswerVersions(value)) return false
  if (value.routingPlan !== undefined && (!normalizeModelRoutingPlan(value.routingPlan)
    || !isModelRoutingPlanTarget(normalizeModelRoutingPlan(value.routingPlan)!, { providerId: String(value.providerId ?? ''), model: String(value.model ?? '') }))) return false
  if (value.contextPolicyOverride !== undefined && !normalizeConversationContextPolicy(value.contextPolicyOverride)) return false
  if (value.toolDeclarationModeOverride !== undefined && value.toolDeclarationModeOverride !== 'full' && value.toolDeclarationModeOverride !== 'auto') return false
  if (value.scenePlanSource !== undefined && !normalizeConversationScenePlanSource(value.scenePlanSource)) return false
  if (value.resourceScopeOverride !== undefined && !normalizeConversationResourceScope(value.resourceScopeOverride)) return false
  return typeof value.id === 'string' && value.id.trim().length > 0 &&
    typeof value.title === 'string' &&
    (value.createdAt == null || isConversationTimestamp(value.createdAt)) &&
    (value.updatedAt == null || isConversationTimestamp(value.updatedAt)) &&
    (value.providerId == null || typeof value.providerId === 'string') &&
    (value.model == null || typeof value.model === 'string') &&
    Array.isArray(value.messages) &&
    value.messages.every(isMessageLike)
}

function isMessageLike(value: unknown): value is Conversation['messages'][number] {
  if (!isRecord(value)) return false
  if (value.generationProtocol !== undefined && !isMessageProtocol(value.generationProtocol)) return false
  if (value.usageExecution !== undefined && !normalizeMessageUsageExecution(value.usageExecution)) return false
  return typeof value.id === 'string' &&
    (value.role === 'user' || value.role === 'assistant') &&
    typeof value.content === 'string' &&
    isConversationTimestamp(value.timestamp)
}

function isConversationTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_CONVERSATION_TIMESTAMP
}

function isMessageProtocol(value: unknown): value is NonNullable<Conversation['messages'][number]['generationProtocol']> {
  return isRecord(value) && value.schema === 'islemind.message-protocol.v1'
    && PROVIDER_PROTOCOL_ADAPTER_IDS.some((adapter) => adapter === value.adapterId)
}

function isProviderLike(value: unknown): value is AIProvider {
  if (!isRecord(value)) return false
  return typeof value.id === 'string' && value.id.trim().length > 0 &&
    typeof value.name === 'string' &&
    (value.presetId === undefined || isProviderPresetId(value.presetId)) &&
    (value.detectedPresetId === undefined || isProviderPresetId(value.detectedPresetId)) &&
    (value.wireProtocol === undefined || isProviderWireProtocol(value.wireProtocol)) &&
    (
      value.type === 'openai' ||
      value.type === 'anthropic' ||
      value.type === 'google' ||
      value.type === 'openai-compatible' ||
      value.type === 'xiaomi-mimo'
    ) &&
    Array.isArray(value.models)
}

function normalizeConversation(conversation: Conversation): Conversation {
  if (!hasValidConversationAnswerVersions(conversation)) throw new Error('Invalid answer version references.')
  const contextPolicyOverride = normalizeConversationContextPolicy(conversation.contextPolicyOverride)
  if (conversation.contextPolicyOverride !== undefined && !contextPolicyOverride) throw new Error('Invalid conversation context policy.')
  const scenePlanSource = normalizeConversationScenePlanSource(conversation.scenePlanSource)
  if (conversation.scenePlanSource !== undefined && !scenePlanSource) throw new Error('Invalid conversation scene plan source.')
  const resourceScopeOverride = normalizeConversationResourceScope(conversation.resourceScopeOverride)
  if (conversation.resourceScopeOverride !== undefined && !resourceScopeOverride) throw new Error('Invalid conversation resource scope.')
  if (conversation.toolDeclarationModeOverride !== undefined && conversation.toolDeclarationModeOverride !== 'full' && conversation.toolDeclarationModeOverride !== 'auto') throw new Error('Invalid conversation tool declaration mode.')
  const normalized: Conversation = {
    ...conversation,
    routingPlan: normalizeModelRoutingPlan(conversation.routingPlan),
    providerId: conversation.providerId ?? null,
    model: conversation.model ?? null,
    providerModelMode: conversation.providerModelMode ?? 'inherited',
    contextPolicyOverride,
    scenePlanSource,
    resourceScopeOverride,
    skillIds: stringArray(conversation.skillIds),
    skillSnapshot: isRecord(conversation.skillSnapshot)
      ? conversation.skillSnapshot
      : undefined,
    enabledTools: stringArray(conversation.enabledTools),
    knowledgeSources: stringArray(conversation.knowledgeSources),
    commandRefs: Array.isArray(conversation.commandRefs)
      ? conversation.commandRefs
      : undefined,
    systemPrompt: conversation.systemPrompt ?? '',
    temperature: Number.isFinite(conversation.temperature)
      ? conversation.temperature
      : PROVIDER_PLATFORM_DEFAULT_TEMPERATURE,
    topP: Number.isFinite(conversation.topP) ? conversation.topP : 1,
    reasoningEffort: conversation.reasoningEffort ?? 'medium',
    maxTokens: Number.isFinite(conversation.maxTokens) ? conversation.maxTokens : 4096,
    messages: conversation.messages.map((message) => {
      if (message.generationProtocol !== undefined && !isMessageProtocol(message.generationProtocol)) {
        throw new Error('Unsupported or invalid message protocol metadata.')
      }
      if (message.usageExecution !== undefined && !normalizeMessageUsageExecution(message.usageExecution)) {
        throw new Error('Invalid message usage reference.')
      }
      const status = normalizeMessageStatus(message.status)
      const startedAt = finiteNumber(message.startedAt)
      const completedAt = finiteNumber(message.completedAt)
      const responseLifecycle = message.role === 'assistant'
        ? normalizeResponseLifecycle(
            message.responseLifecycle,
            startedAt ?? message.timestamp,
            status,
            completedAt,
          )
        : undefined
      return {
        ...message,
        usageExecution: message.role === 'assistant' ? normalizeMessageUsageExecution(message.usageExecution) : undefined,
        generationProtocol: isMessageProtocol(message.generationProtocol)
          ? { schema: 'islemind.message-protocol.v1' as const, adapterId: message.generationProtocol.adapterId }
          : undefined,
        status,
        responseText: typeof message.responseText === 'string'
          ? message.responseText
          : undefined,
        reasoning: normalizeTraces(message.reasoning),
        toolCalls: normalizeTraces(message.toolCalls),
        retrievalTrace: normalizeTraces(message.retrievalTrace),
        attachments: sanitizeAttachmentsForPortableData(message.attachments),
        usage: normalizeUsage(message.usage),
        durationMs: finiteNumber(message.durationMs),
        startedAt,
        completedAt,
        estimatedTokens: Boolean(message.estimatedTokens || message.usage?.source === 'estimated'),
        ...(responseLifecycle ? { responseLifecycle } : {}),
      }
    }),
    createdAt: conversation.createdAt ?? Date.now(),
    updatedAt: conversation.updatedAt ?? Date.now(),
  }
  if (Object.prototype.hasOwnProperty.call(conversation, 'generationParameterOverrides')) {
    normalized.generationParameterOverrides =
      normalizeGenerationParameterOverrides(conversation.generationParameterOverrides) ?? {}
  } else {
    delete normalized.generationParameterOverrides
  }
  return normalized
}

function normalizeGenerationParameterOverrides(
  overrides: Conversation['generationParameterOverrides'],
): Conversation['generationParameterOverrides'] {
  if (!isRecord(overrides)) return undefined
  const normalized: NonNullable<Conversation['generationParameterOverrides']> = {}
  if (overrides.temperature === true) normalized.temperature = true
  if (overrides.topP === true) normalized.topP = true
  if (overrides.topK === true) normalized.topK = true
  if (overrides.maxTokens === true) normalized.maxTokens = true
  return Object.keys(normalized).length ? normalized : undefined
}

function sanitizeAttachmentsForPortableData(
  attachments: Conversation['messages'][number]['attachments'],
): Conversation['messages'][number]['attachments'] {
  if (!attachments?.length) return undefined
  assertCapturedTextAttachments(attachments)
  return attachments.map((attachment) => ({
    ...attachment,
    uri: safeHttpUrl(attachment.uri) ?? '',
    base64: undefined,
    ...(attachment.textSnapshot ? { textSnapshot: parseDocumentTextSnapshot(attachment.textSnapshot) } : {}),
  }))
}

function normalizeSkill(skill: SkillDefinition): SkillDefinition | null {
  if (!isRecord(skill)) return null
  if (
    skill.schema !== 'islemind.skill.v1' ||
    typeof skill.id !== 'string' ||
    typeof skill.name !== 'string'
  ) return null
  const now = Date.now()
  const safeSkill = sanitizeSkillForBackup(skill)
  return {
    ...safeSkill,
    layer: ['base', 'advanced', 'adaptive'].includes(skill.layer)
      ? skill.layer
      : 'base',
    tags: stringArray(safeSkill.tags) ?? [],
    priority: Number.isFinite(skill.priority) ? skill.priority : 0,
    systemPrompt: typeof safeSkill.systemPrompt === 'string' ? safeSkill.systemPrompt : '',
    variables: Array.isArray(safeSkill.variables) ? safeSkill.variables : undefined,
    enabledTools: stringArray(safeSkill.enabledTools),
    knowledgeSources: stringArray(safeSkill.knowledgeSources),
    createdAt: Number.isFinite(skill.createdAt) ? skill.createdAt : now,
    updatedAt: Number.isFinite(skill.updatedAt) ? skill.updatedAt : now,
  }
}

function normalizeMcpServer(server: McpServerConfig): McpServerConfig | null {
  if (!isRecord(server)) return null
  if (
    typeof server.id !== 'string' ||
    typeof server.name !== 'string' ||
    typeof server.url !== 'string'
  ) return null
  const url = server.id === 'islemind-builtins' ? server.url : safeHttpUrl(server.url)
  if (!url) return null
  const now = Date.now()
  return {
    ...server,
    transport: server.transport === 'websocket' || server.transport === 'streamable-http'
      ? server.transport
      : 'sse',
    enabled: Boolean(server.enabled),
    status: ['disconnected', 'connecting', 'connected', 'error'].includes(server.status)
      ? server.status
      : 'disconnected',
    manifestTtlMs: Number.isFinite(server.manifestTtlMs)
      ? server.manifestTtlMs
      : 6 * 60 * 60 * 1000,
    tools: Array.isArray(server.tools) ? server.tools : [],
    resources: Array.isArray(server.resources) ? server.resources : [],
    prompts: Array.isArray(server.prompts) ? server.prompts : [],
    approvedToolNames: stringArray(server.approvedToolNames) ?? [],
    url,
    createdAt: Number.isFinite(server.createdAt) ? server.createdAt : now,
    updatedAt: Number.isFinite(server.updatedAt) ? server.updatedAt : now,
  }
}

function sanitizeMcpServerForPortableExport(
  server: McpServerConfig,
): McpServerConfig | null {
  const normalized = normalizeMcpServer(server)
  if (!normalized) return null
  const url = sanitizeProviderPortableExportUrl(normalized.url) ?? normalized.url
  return {
    ...normalized,
    url,
    name: sanitizeMcpPortableText(normalized.name) || normalized.name,
    tools: normalized.tools.map((tool) =>
      sanitizeMcpToolForPortableExport(tool, normalized.id)),
    resources: normalized.resources.map((resource) =>
      sanitizeMcpResourceForPortableExport(resource, normalized.id)),
    prompts: normalized.prompts.map((prompt) =>
      sanitizeMcpPromptForPortableExport(prompt, normalized.id)),
    approvedToolNames: uniqueStrings(
      normalized.approvedToolNames
        .map((name) => sanitizeMcpPortableText(name))
        .filter((name): name is string => Boolean(name)),
    ),
    lastError: normalized.lastError
      ? sanitizeMcpPortableText(normalized.lastError)
      : undefined,
  }
}

function sanitizeMcpToolForPortableExport(
  tool: McpToolManifest,
  serverId: string,
): McpToolManifest {
  return {
    name: sanitizeMcpPortableText(tool.name) || tool.name,
    description: tool.description
      ? sanitizeMcpPortableText(tool.description)
      : undefined,
    inputSchema: sanitizeMcpSchemaForPortableExport(tool.inputSchema),
    permission: tool.permission === 'read-write' || tool.permission === 'destructive'
      ? tool.permission
      : 'read-only',
    serverId,
    enabled: tool.enabled !== false,
  }
}

function sanitizeMcpResourceForPortableExport(
  resource: McpResourceManifest,
  serverId: string,
): McpResourceManifest {
  const normalizedUri = sanitizeMcpPortableText(resource.uri) || resource.uri
  const uri = /^https?:/i.test(normalizedUri)
    ? sanitizeProviderPortableExportUrl(normalizedUri) ?? '[redacted]'
    : redactSensitiveText(normalizedUri)
  return {
    uri,
    name: resource.name ? sanitizeMcpPortableText(resource.name) : undefined,
    description: resource.description
      ? sanitizeMcpPortableText(resource.description)
      : undefined,
    mimeType: resource.mimeType
      ? sanitizeMcpPortableText(resource.mimeType)
      : undefined,
    serverId,
  }
}

function sanitizeMcpPromptForPortableExport(
  prompt: McpPromptManifest,
  serverId: string,
): McpPromptManifest {
  const sanitizedArguments = Array.isArray(prompt.arguments)
    ? prompt.arguments
        .map((argument) => sanitizeTraceMetadata(argument))
        .filter((argument): argument is Record<string, unknown> => Boolean(argument))
    : undefined
  return {
    name: sanitizeMcpPortableText(prompt.name) || prompt.name,
    description: prompt.description
      ? sanitizeMcpPortableText(prompt.description)
      : undefined,
    arguments: sanitizedArguments?.length ? sanitizedArguments : undefined,
    serverId,
  }
}

function sanitizeMcpSchemaForPortableExport(
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const sanitized = sanitizeTraceMetadataValue(schema)
  return isRecord(sanitized) ? sanitized : undefined
}

function sanitizeMcpPortableText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const redacted = redactSensitiveText(value.replace(/\s+/g, ' ').trim())
  if (!redacted) return undefined
  return redacted.length > MCP_PORTABLE_TEXT_LIMIT
    ? `${redacted.slice(0, MCP_PORTABLE_TEXT_LIMIT - 3)}...`
    : redacted
}

function normalizeTraces(traces: ProcessTrace[] | undefined): ProcessTrace[] | undefined {
  if (!Array.isArray(traces)) return undefined
  const normalized = traces
    .filter((trace) => trace && typeof trace.id === 'string' && typeof trace.title === 'string')
    .map((trace) => ({
      id: trace.id,
      type: ['reasoning', 'tool', 'retrieval', 'search', 'memory', 'knowledge', 'system'].includes(trace.type)
        ? trace.type
        : 'system',
      title: redactSensitiveText(trace.title),
      content: typeof trace.content === 'string'
        ? redactSensitiveText(trace.content)
        : undefined,
      status: ['pending', 'running', 'done', 'error', 'skipped', 'cancelled'].includes(trace.status)
        ? trace.status
        : 'done',
      startedAt: finiteNumber(trace.startedAt),
      completedAt: finiteNumber(trace.completedAt),
      durationMs: finiteNumber(trace.durationMs),
      metadata: sanitizeTraceMetadata(trace.metadata),
    })) as ProcessTrace[]
  return normalized.length ? normalized : undefined
}

function normalizeUsage(usage: Conversation['messages'][number]['usage']) {
  if (!usage || (usage.source !== 'provider' && usage.source !== 'estimated')) return undefined
  const cacheCreationInputTokens = finiteNumber(usage.cacheCreationInputTokens)
  const cacheReadInputTokens = finiteNumber(usage.cacheReadInputTokens)
  const cachedInputTokens = finiteNumber(usage.cachedInputTokens)
  const reasoningTokens = finiteNumber(usage.reasoningTokens)
  return {
    inputTokens: finiteNumber(usage.inputTokens),
    outputTokens: finiteNumber(usage.outputTokens),
    totalTokens: finiteNumber(usage.totalTokens),
    ...(cacheCreationInputTokens === undefined ? {} : { cacheCreationInputTokens }),
    ...(cacheReadInputTokens === undefined ? {} : { cacheReadInputTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    source: usage.source,
  }
}

function finiteNumber(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalizeMessageStatus(status: MessageStatus | undefined): MessageStatus {
  return status && ['sending', 'streaming', 'done', 'error', 'cancelled'].includes(status)
    ? status
    : 'done'
}

function normalizeProvider(provider: AIProvider): AIProvider {
  // Runtime evidence must not influence a portable catalog, even on older imports.
  provider = { ...provider, modelDeploymentObservations: undefined }
  const models = normalizeProviderModels(provider)
  const manualModels = normalizeProviderManualModels(provider, models)
  const modelAliases = normalizeProviderModelAliases(provider)
  const presetSelection = normalizeProviderPresetSelection(provider)
  return {
    ...provider,
    presetId: presetSelection.presetId,
    detectedPresetId: provider.detectedPresetId
      ? normalizeProviderPresetId(provider.detectedPresetId)
      : presetSelection.presetId,
    apiKey: '',
    apiKeySource: undefined,
    enabled: provider.enabled ?? false,
    baseUrl: sanitizeProviderBaseUrl(provider.baseUrl),
    models,
    manualModels,
    modelAliases,
    credentialMode: provider.type === 'xiaomi-mimo'
      ? defaultProviderCredentialMode(provider.credentialMode)
      : provider.credentialMode,
    tokenPlanRegion: provider.type === 'xiaomi-mimo'
      ? defaultProviderTokenPlanRegion(provider.tokenPlanRegion)
      : provider.tokenPlanRegion,
    wireProtocol: presetSelection.presetId === 'custom-endpoint'
      ? presetSelection.wireProtocol
      : provider.type === 'xiaomi-mimo'
        ? defaultProviderWireProtocol(provider.wireProtocol)
        : undefined,
    clientCompatibilityProfile: normalizeProviderClientCompatibilityMode(
      provider.clientCompatibilityProfile,
    ),
    usageQueryConfiguration: sanitizeProviderUsageQueryConfiguration(
      provider.usageQueryConfiguration,
    ),
    modelParameterOverrides: parseProviderModelParameterConfiguration(provider.modelParameterOverrides),
    modelDeploymentOverrides: parseProviderModelDeploymentConfiguration(provider.modelDeploymentOverrides),
    credentialSelection: parseProviderCredentialSelection(provider.credentialSelection),
    enabledModels: parseProviderEnabledModels(provider.enabledModels),
    modelConfigs: buildProviderModelConfigsForStorage(
      provider,
      models,
      manualModels,
      modelAliases,
    ),
    credentialGroups: provider.credentialGroups?.map((group, index) => ({
      ...group,
      apiKey: '',
      id: group.id || `group-${index + 1}`,
      availableModels: group.availableModels?.length
        ? normalizeCredentialGroupModelsForStorage(group, provider)
        : [],
      enabled: group.enabled ?? true,
    })),
    lastTestStatus: provider.lastTestStatus ?? 'idle',
    lastModelSyncStatus: provider.lastModelSyncStatus ?? 'idle',
  }
}

function normalizeProviderModels(provider: AIProvider): string[] {
  const models = normalizeProviderModelsForStorage(provider)
  const existing = models.filter((model) =>
    !getModelConfig(model, provider.type, provider).deprecated)
  return uniqueStrings(existing)
}

function normalizeProviderManualModels(
  provider: AIProvider,
  normalizedModels: string[],
): string[] {
  const source = Array.isArray(provider.manualModels)
    ? provider.manualModels
    : hasRemoteProviderModelEvidence(provider) || getProviderRemoteModelSources(provider).some(source => source.confirmed || source.models.length)
      ? []
      : normalizedModels
  const cleaned = clearHistoricalInjectedProviderModels({ ...provider, models: source })
  return uniqueStrings(cleaned.filter((model) =>
    !getModelConfig(model, provider.type, provider).deprecated))
}

function normalizeProviderModelAliases(provider: AIProvider) {
  const byAlias = new Map<string, { alias: string; model: string }>()
  for (const item of provider.modelAliases ?? []) {
    const alias = item.alias?.trim()
    const model = item.model?.trim()
    if (!alias || !model || alias === model) continue
    byAlias.set(alias.toLowerCase(), { alias, model })
  }
  return Array.from(byAlias.values())
}

function sanitizeImportedSettingsUrls(settings: Settings): Settings {
  let sanitized: Settings | undefined
  for (const field of IMPORTED_SETTINGS_URL_FIELDS) {
    const value = settings[field]
    const next = typeof value === 'string' ? safeHttpUrl(value) ?? '' : ''
    if (value === next) continue
    sanitized ??= { ...settings }
    ;(sanitized as unknown as Record<string, unknown>)[field] = next
  }
  return sanitized ?? settings
}

function stringArray(value: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === 'string')
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  return values
    .map((value) => value.trim())
    .filter((value) => {
      if (!value || seen.has(value)) return false
      seen.add(value)
      return true
    })
}
