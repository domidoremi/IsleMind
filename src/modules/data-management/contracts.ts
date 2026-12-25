import type { UsagePortableSnapshot } from '@/modules/diagnostics'
import type { SavedDocument } from '@/modules/documents'
import type { AgentDefinition } from '@/modules/assistant-runtime'
import type { PortableKnowledgeSnapshot } from '@/modules/knowledge'
import type {
  TavernExportAudit,
  TavernExportOptions,
  TavernSnapshot,
} from '@/modules/workspaces'
import type { Conversation } from '@/types/chatContracts'
import type { McpServerConfig } from '@/types/mcpContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'
import type { SkillDefinition } from '@/types/skillContracts'
import type { Mem0MemoryEnvelope } from '@/utils/mem0Interop'

export interface PortableDataExportOptions {
  /** Cancels publication before the backup file is handed off for export. */
  signal?: AbortSignal
  /** Historical workspace export controls retained for portable schema v1. */
  tavern?: TavernExportOptions
  /** Optional category filter; omitted means a complete portable export. */
  selection?: PortableBackupSelection
}

export type PortableBackupCategory =
  | 'settings'
  | 'providers'
  | 'models'
  | 'conversations'
  | 'workspaces'
  | 'knowledge'
  | 'skills'
  | 'mcp'
  | 'usage'
  | 'documents'

export interface PortableBackupSelection {
  mode: 'full' | 'selective'
  categories?: readonly PortableBackupCategory[]
}

export type PortableDataRestoreConflictMode = 'skip' | 'replace' | 'merge' | 'fail'

export interface PortableDataRestorePreview {
  schema: 'islemind.portable-backup.v2'
  selection: Required<PortableBackupSelection>
  conflictMode: PortableDataRestoreConflictMode
  counts: Record<PortableBackupCategory, number>
  selectedCategories: PortableBackupCategory[]
  missingDependencies: string[]
  conflicts: Array<{ category: PortableBackupCategory; id: string }>
  actions: Array<{ category: PortableBackupCategory; action: 'skip' | 'replace' | 'merge' | 'create'; id?: string }>
  /** The selected backup contains workspace links that may apply to matching conversations. */
  hasWorkspaceLinkCandidates?: true
  safeRollbackRequired: true
  secretsIncluded: false
  preserveSecureState: boolean
}

export type PortableDataLanguagePreferenceSource = 'system' | 'user'

export interface PortableDataExportPayload {
  app: 'islemind'
  version: 1 | 2
  conversations: Conversation[]
  settings: Settings | null
  languagePreferenceSource?: PortableDataLanguagePreferenceSource
  providers: AIProvider[]
  skills?: SkillDefinition[]
  mcpServers?: McpServerConfig[]
  context?: PortableKnowledgeSnapshot
  tavernSnapshots?: Record<string, TavernSnapshot>
  tavernSnapshotAudits?: Record<string, TavernExportAudit>
  tavernActiveScopes?: Record<string, string>
  mem0?: Mem0MemoryEnvelope
  usage?: UsagePortableSnapshot
  savedDocuments?: SavedDocument[]
  /** Data-only Agent configuration, included with the settings category. */
  agentDefinitions?: AgentDefinition[]
  exportedAt: number
}

export const MAX_PORTABLE_DATA_IMPORT_BYTES = 64 * 1024 * 1024

export interface PortableDataImportOptions {
  signal?: AbortSignal
  /** Called after choosing and reading a local file, before validation or any durable write. */
  onFileSelectionSettled?: () => void
  /** Called after validation and conflict discovery, before any durable write. */
  confirmRestore?: (preview: PortableDataRestorePreview) => boolean | Promise<boolean>
  /** Called synchronously after acquiring the restore lock, before recovery work begins. */
  onRestoreAdmitted?: () => void
}

export type PortableDataImportFailureReason =
  | 'selection_cancelled'
  | 'picker_failed'
  | 'file_too_large'
  | 'read_failed'
  | 'invalid_json'
  | 'invalid_structure'
  | 'operation_cancelled'
  | 'protected_storage_required'
  | 'usage_unreadable'
  | 'persistence_failed'
  | 'recovery_required'
  | 'preview_changed'
  | 'workspace_limit_exceeded'
  | 'workspace_link_limit_exceeded'
  | 'chat_reply_active'

export type PortableDataImportResult =
  | { ok: true; kind: 'islemind'; conversations: number; settingsRefreshPending?: true }
  | { ok: true; kind: 'mem0'; memories: number }
  | { ok: false; kind: 'invalid'; reason: PortableDataImportFailureReason }

export interface PortableDataExportResult extends PortableDataTransferExportResult {
  tavernSnapshotAudits?: Record<string, TavernExportAudit>
}

export interface PortableDataSerializedExport {
  json: string
  tavernSnapshotAudits?: Record<string, TavernExportAudit>
}

export type PortableDataTransferFailureReason =
  | 'selection_cancelled'
  | 'picker_failed'
  | 'file_too_large'
  | 'read_failed'
  | 'operation_cancelled'

export type PortableDataTransferSelectionResult =
  | { ok: true; json: string }
  | { ok: false; reason: PortableDataTransferFailureReason }

export interface PortableDataTransferExportResult {
  uri: string
  publicUri?: string
  /** A Downloads copy exists, but the optional system share sheet was unavailable or rejected. */
  sharingFailed?: true
  /** The complete file was exported, but exceeds this app's restore size limit. */
  importLimitExceeded?: true
}

export class PortableImportRecoveryPendingError extends Error {
  constructor() {
    super('Portable import recovery requires attention.')
    this.name = 'PortableImportRecoveryPendingError'
  }
}

export interface PortableDataPayloadPort {
  exportJson(
    options?: PortableDataExportOptions,
  ): Promise<PortableDataSerializedExport>
  importJson(
    json: string,
    options?: PortableDataImportOptions,
  ): Promise<PortableDataImportResult>
  clearAllData(): Promise<void>
}

export interface PortableDataTransferPort {
  exportJsonFile(
    json: string,
    options?: { signal?: AbortSignal },
  ): Promise<PortableDataTransferExportResult>
  selectJsonFile(
    options?: PortableDataImportOptions,
  ): Promise<PortableDataTransferSelectionResult>
}

export interface PortableDataProjectionPort {
  refresh(): Promise<void>
}

export interface PortableDataApplication {
  exportToJsonFileDetailed(
    options?: PortableDataExportOptions,
  ): Promise<PortableDataExportResult>
  importFromJsonFileDetailed(
    options?: PortableDataImportOptions,
  ): Promise<PortableDataImportResult>
  clearAllData(): Promise<void>
}

export interface PortableDataApplicationDependencies {
  payload: PortableDataPayloadPort
  transfer: PortableDataTransferPort
  projections?: PortableDataProjectionPort
  reportProjectionRefreshFailure?: (error: unknown) => void | Promise<void>
}
