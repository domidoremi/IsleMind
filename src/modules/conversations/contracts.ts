import type {
  AssistantModelOperationSession,
  AssistantRun,
  AssistantContextPlanReceipt,
  AssistantRuntime,
  ResumeAssistantRunInput,
  ContextSnapshot,
  RunJournalEntry,
} from '@/modules/assistant-runtime'
import type {
  AssistantRunId,
  ChatRequest,
  Clock,
  IdGenerator,
  ProcessTrace,
  Result,
} from '@/core'
import type {
  AssembledContext,
  ContextCitation,
  ContextSnapshotAssembler,
} from '@/modules/knowledge'
import type { ProviderGatewayOptions } from '@/modules/providers'
import type { ConversationSnapshot } from './domain/conversationSnapshot'
import type { Conversation, MessageStatus } from '@/types/chatContracts'

export interface ConversationRepository {
  get(conversationId: string): Promise<ConversationSnapshot | undefined>
  loadRecord(conversationId: string, signal?: AbortSignal): Promise<Conversation | undefined>
  loadAll(): Promise<Conversation[]>
  loadPage(input?: ConversationPageInput): Promise<ConversationPage>
  loadReplacementSnapshot(): Promise<readonly Conversation[]>
  save(conversation: Conversation): Promise<void>
  replaceAll(conversations: readonly Conversation[]): Promise<void>
  clear(): Promise<void>
}

/** Remove only the explicitly selected record and its owned state/messages. */
export interface ConversationRecordRemoval {
  remove(conversationId: string): Promise<void>
}

/** Rename one saved conversation without replacing its messages or settings. */
export interface ConversationRecordTitleWriter {
  renameRecord(conversationId: string, title: string, updatedAt: number): Promise<boolean>
  /** Return the saved browse row from the same write, or false when the record is missing. */
  renameRecordWithHistoryRow?(conversationId: string, title: string, updatedAt: number): Promise<ConversationHistoryRow | false>
}

export type RecoveredWorkspaceWritebackTraceWrite =
  | { outcome: 'missing' }
  | { outcome: 'projected' | 'unchanged'; trace: ProcessTrace }

export interface ConversationRecoveredWorkspaceWritebackTraceWriter {
  persistRecoveredWorkspaceWritebackTrace(
    conversationId: string, assistantMessageId: string, trace: ProcessTrace, signal: AbortSignal,
  ): Promise<RecoveredWorkspaceWritebackTraceWrite>
}

export interface ConversationPageInput {
  cursor?: string
  limit?: number
  signal?: AbortSignal
}

export interface ConversationPage {
  conversations: Conversation[]
  nextCursor?: string
  hasMore: boolean
}

/** A display projection, never a hydrated or writable conversation. */
export interface ConversationHistoryRow {
  id: string
  title: string
  updatedAt: number
  preview: string
  status?: MessageStatus
}

export type ConversationHistoryPageInput = ConversationPageInput

export interface ConversationHistoryPage {
  rows: ConversationHistoryRow[]
  hasMore: boolean
  nextCursor?: string
}

export interface ConversationHistoryPageReader {
  loadHistoryPage(input?: ConversationHistoryPageInput): Promise<ConversationHistoryPage>
}

export const CONVERSATION_HISTORY_PIN_LIMIT = 20

/** Device-local favorites, independent of the chronological history cursor. */
export interface ConversationHistoryPins {
  loadPinnedHistoryRows(signal?: AbortSignal): Promise<ConversationHistoryRow[]>
  /** Return the current row, 'limit' for a new pin at capacity, or false for a missing conversation. */
  setHistoryPin(conversationId: string, pinned: boolean): Promise<ConversationHistoryRow | 'limit' | false>
}

/** Most recent saved chat per requested provider, without hydrating messages. */
export interface ProviderConversationRecencyReader {
  loadProviderConversationRecency(providerIds: readonly string[]): Promise<ReadonlyMap<string, number>>
}

export interface ConversationSearchPageInput extends ConversationPageInput {
  /** Pass the previous search page's opaque cursor unchanged. */
  cursor?: string
}

export interface ConversationSearchPage extends ConversationPage {
  /** Canonical records on this page that could not be reconstructed. */
  unreadable: number
}

export interface ConversationSearchPageReader {
  loadSearchPage(input?: ConversationSearchPageInput): Promise<ConversationSearchPage>
}

/** The pages can no longer form one snapshot. Start a new search without a cursor. */
export class ConversationSearchChangedError extends Error {
  constructor() {
    super('Conversations changed during search. Start the search again.')
    this.name = 'ConversationSearchChangedError'
  }
}

export type ConversationSummary = Pick<Conversation, 'id' | 'title' | 'updatedAt'>

export interface ConversationSummaryPageInput extends ConversationPageInput {
  query?: string
  untitledTitle?: string
}

export interface ConversationSummaryPage {
  summaries: ConversationSummary[]
  hasMore: boolean
  nextCursor?: string
}

/** Reads titles for browsing/search without hydrating conversation content. */
export interface ConversationSummaryReader {
  loadSummaryPage(input?: ConversationSummaryPageInput): Promise<ConversationSummaryPage>
}

/** Reads display titles for exact saved conversation IDs without hydrating messages. */
export interface ConversationTitleReader {
  loadConversationTitles(conversationIds: readonly string[]): Promise<ReadonlyMap<string, string>>
}

export interface ConversationRunProjectionEvent {
  conversationId: string
  run: AssistantRun
  journalEntry?: RunJournalEntry
  contextCitations?: readonly ContextCitation[]
}

export type ConversationRunProjection = (event: ConversationRunProjectionEvent) => void | Promise<void>

export interface StartConversationRunInput {
  conversationId: string
  runId?: AssistantRunId
  responseMessageId?: string
  cancellationSignal?: AbortSignal
  projection?: ConversationRunProjection
}

/**
 * Optional boundary for turning the loaded conversation and assembled local
 * context into the single provider-neutral request that will be dispatched.
 * The Conversations module owns the lifecycle; bootstrap supplies the
 * context-planning policy without making the use case depend on a concrete
 * provider, store, or UI implementation.
 */
export interface ConversationRunRequestPreparationInput {
  conversation: ConversationSnapshot
  request: ChatRequest
  context: ContextSnapshot
  assembledContext?: AssembledContext
  cancellationSignal?: AbortSignal
}

export interface ConversationRunRequestPreparation {
  prepare(
    input: ConversationRunRequestPreparationInput,
  ): ConversationRunPreparedRequest | ChatRequest | Promise<ConversationRunPreparedRequest | ChatRequest>
}

export interface ConversationRunPreparedRequest {
  readonly request: ChatRequest
  readonly contextReceipt?: AssistantContextPlanReceipt
}

export interface ResumeConversationModelOperationInput {
  runId: AssistantRunId
  approved: boolean
  continuationToken?: string
  continuationDigest?: string
  cancellationSignal?: AbortSignal
  projection?: ConversationRunProjection
}

export interface ResumePausedConversationRunInput {
  runId: AssistantRunId
  expectedJournalSequence: number
  cancellationSignal?: AbortSignal
  projection?: ConversationRunProjection
  onSettled?: ResumeAssistantRunInput['onSettled']
}

export type ConversationRunErrorCode =
  | 'conversation_not_found'
  | 'conversation_load_failed'
  | 'cancelled'
  | 'interrupted'
  | 'output_limit_exceeded'
  | 'provider_failed'
  | 'activity_failed'
  | 'run_already_exists'
  | 'run_not_active'
  | 'run_not_found'
  | 'context_assembly_failed'
  | 'persistence_failed'

export interface ConversationRunHandle {
  runId: AssistantRunId
  completion: Promise<Result<AssistantRun, ConversationRunErrorCode>>
}

export interface ConversationRunUseCaseDependencies {
  clock: Clock
  ids: IdGenerator
  conversations: ConversationRepository
  assistantRuntime: AssistantRuntime
  contextSnapshotAssembler?: ContextSnapshotAssembler
  requestPreparation?: ConversationRunRequestPreparation
  providerGatewayOptions?: Omit<ProviderGatewayOptions, 'signal'>
  createModelOperationSession?: () => Promise<AssistantModelOperationSession | undefined>
}

export interface ConversationRunUseCase {
  start(input: StartConversationRunInput): ConversationRunHandle
  cancel(runId: AssistantRunId): Promise<Result<AssistantRun, ConversationRunErrorCode>>
  resumePausedRun(input: ResumePausedConversationRunInput): Promise<Result<AssistantRun, ConversationRunErrorCode>>
  resumeModelOperation(input: ResumeConversationModelOperationInput): Promise<Result<AssistantRun, ConversationRunErrorCode>>
  recoverInterruptedRuns(projection?: ConversationRunProjection): Promise<Result<readonly AssistantRun[], 'persistence_failed'>>
}
