import { isUserFacingErrorCode } from '@/core'
import type { ChatErrorCode } from '@/types/providerContracts'
import type {
  AssistantRunId,
  ChatRequest,
  ChatReasoningReplayPart,
  ChatToolCallProviderMetadata,
  Clock,
  ContextSnapshotId,
  IdGenerator,
  JsonRecord,
  ProcessTrace,
  Result,
  StreamEvent,
} from '@/core'
import type { ProviderExecutionTarget, ProviderGateway, ProviderGatewayOptions } from '@/modules/providers'
import type { AssistantConversationWorkspaceWritebackHandoff } from './workspaceWritebackContracts'
import type { AgentDefinition, FrozenAgentDefinition } from './agentDefinition'
import type { AssistantSummaryRecoveryBinding, HarnessCheckpoint } from './harnessCheckpointTypes'
export type { AssistantSummaryRecoveryBinding } from './harnessCheckpointTypes'
import type { ModelOperationBatch } from './application/modelOperationBatch'
import type { HarnessPauseReason } from './harnessPauseReason'
export type { HarnessPauseReason } from './harnessPauseReason'

export const CONTEXT_SNAPSHOT_SCHEMA = 'islemind.context-snapshot.v1'
export const RUN_JOURNAL_ENTRY_SCHEMA = 'islemind.assistant-run-journal-entry.v1'
export const PENDING_MODEL_OPERATION_SCHEMA = 'islemind.pending-model-operation.v1'
/** A confirmation authorizes one concrete call only within this lifetime. */
export const MODEL_OPERATION_CONFIRMATION_TTL_MS = 15 * 60_000
const CONFIRMATION_CLOCK_SKEW_MS = 60_000

/** Fails closed for missing timestamps and clocks moved backwards beyond small skew. */
export function isModelOperationConfirmationExpired(requestedAt: number, now: number): boolean {
  if (!Number.isFinite(requestedAt) || !Number.isFinite(now)) return true
  return now - requestedAt > MODEL_OPERATION_CONFIRMATION_TTL_MS || requestedAt - now > CONFIRMATION_CLOCK_SKEW_MS
}
export const ASSISTANT_RUN_REQUEST_SNAPSHOT_SCHEMA = 'islemind.assistant-run-request-snapshot.v1'
export const ASSISTANT_ACTIVITY_REQUEST_EVIDENCE_SCHEMA = 'islemind.assistant-activity-request-evidence.v1'
export const ASSISTANT_RUN_ACTIVITY_REQUEST_SNAPSHOT_SCHEMA = 'islemind.assistant-run-activity-request-snapshot.v1'
export const ASSISTANT_CONTEXT_PLAN_RECEIPT_SCHEMA = 'islemind.assistant-context-plan-receipt.v1'
export const ASSISTANT_ACTIVITY_CONTINUATION_IDENTITY_SCHEMA = 'islemind.assistant-activity-continuation-identity.v1'

export type AssistantRunStatus =
  | 'queued'
  | 'running'
  | 'awaiting-confirmation'
  | 'paused'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

export interface ContextSnapshot {
  schema: typeof CONTEXT_SNAPSHOT_SCHEMA
  id: ContextSnapshotId
  createdAt: number
  conversationMessageIds: readonly string[]
  memoryIds: readonly string[]
  knowledgeSourceIds: readonly string[]
  attachmentIds: readonly string[]
  approvedToolContextIds: readonly string[]
}

export interface AssistantRunCheckpoint {
  outputText: string
  streamEventCount: number
}

/**
 * Bounded evidence that a Rich provider turn was open when the process stopped.
 * It identifies the interrupted turn but is deliberately not a replay token.
 */
export interface AssistantActivityContinuationIdentity {
  readonly schema: typeof ASSISTANT_ACTIVITY_CONTINUATION_IDENTITY_SCHEMA
  readonly id: string
  readonly phase: 'provider-turn'
  readonly providerId: string
  readonly model: string
  readonly requestHash: string
  readonly stepIndex: number
  readonly mode: 'native' | 'structured'
  readonly resume: 'new-turn-only'
}

export interface AssistantRunFailure {
  code: Exclude<AssistantRuntimeErrorCode, 'run_not_found' | 'run_not_active' | 'run_already_exists' | 'persistence_failed'>
  message: string
  /** Safe transport evidence only; provider response bodies are never persisted here. */
  httpStatus?: number
  /** Validated provider classification, including callback-based runtime adapters. */
  providerErrorCode?: ChatErrorCode
  continuation?: AssistantActivityContinuationIdentity
}

export class AssistantToolRemoteCompactRequiredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AssistantToolRemoteCompactRequiredError'
  }
}

export function isAssistantRunFailureHttpStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 400 && value <= 599
}

export function isAssistantRunFailureProviderErrorCode(value: unknown): value is ChatErrorCode {
  return value === 'unknown' || (isUserFacingErrorCode(value)
    && value !== 'models_endpoint_unavailable' && value !== 'empty_models')
}

export interface AssistantRunResult {
  outputText: string
  streamEventCount: number
}

export interface PendingModelOperation {
  readonly schema: typeof PENDING_MODEL_OPERATION_SCHEMA
  readonly runId: AssistantRunId
  readonly callId: string
  readonly operationId: string
  readonly catalogRevision: string
  readonly argumentDigest: string
  readonly idempotencyKey: string
  readonly continuationToken: string
  readonly stepIndex: number
  readonly maxSteps: number
  readonly requestedAt: number
  readonly continuationRequest: ChatRequest
  readonly continuationMode: 'native' | 'structured'
  readonly continuationOutputText: string
  readonly continuationState: JsonRecord
  readonly continuationDigest: string
}

export interface AssistantRunRouteDetails extends Pick<ProviderExecutionTarget, 'protocolAdapterId' | 'endpointVariant' | 'credentialSource' | 'attemptId' | 'scope'> {
  readonly schema: 'islemind.assistant-run-route-details.v1'
}

export interface AssistantRun {
  id: AssistantRunId
  rootRunId?: AssistantRunId
  parentRunId?: AssistantRunId
  taskKind?: 'chat' | 'research' | 'artifact'
  delegation?: AssistantDelegationState
  /** Absent on legacy records, which cannot be resumed by the Harness. */
  engineVersion?: 'islemind.harness.v1'
  /** Immutable invocation binding; imported definitions never grant permissions. */
  agentDefinition?: FrozenAgentDefinition
  /** Exact safe continuation plus the durable effect/recovery fence. */
  lifecycleCheckpoint?: HarnessCheckpoint
  /** The persisted invocation owner; unsupported kinds fail closed. */
  kind: 'chat'
  conversationId: string
  responseMessageId?: string
  workspaceWritebackHandoff?: AssistantConversationWorkspaceWritebackHandoff
  providerId: string
  model: string
  /** Latest producing route. Attempt-only selections remain in the existing journal. */
  routeDetails?: AssistantRunRouteDetails
  contextSnapshotId: ContextSnapshotId
  status: AssistantRunStatus
  createdAt: number
  startedAt?: number
  cancellationRequestedAt?: number
  completedAt?: number
  journalSequence: number
  checkpoint?: AssistantRunCheckpoint
  pendingModelOperation?: PendingModelOperation
  result?: AssistantRunResult
  failure?: AssistantRunFailure
}

export type RunJournalEventType =
  | 'run.created'
  | 'run.started'
  | 'run.paused'
  | 'run.resumed'
  | 'run.steered'
  | 'run.checkpointed'
  | 'provider.route-selected'
  | 'provider-continuation.started'
  | 'provider-continuation.completed'
  | 'stream.event'
  | 'model-operation.selected'
  | 'run.awaiting-confirmation'
  | 'run.confirmation-resolved'
  | 'run.cancellation-requested'
  | 'run.succeeded'
  | 'run.failed'
  | 'run.cancelled'

export interface RunJournalEntry {
  schema: typeof RUN_JOURNAL_ENTRY_SCHEMA
  runId: AssistantRunId
  sequence: number
  type: RunJournalEventType
  occurredAt: number
  data?: JsonRecord
}

/**
 * Exact provider-neutral request frozen before the first provider dispatch.
 * It is durable diagnostic evidence only and does not authorize replay.
 */
export interface AssistantRunRequestSnapshot {
  schema: typeof ASSISTANT_RUN_REQUEST_SNAPSHOT_SCHEMA
  runId: AssistantRunId
  capturedAt: number
  request: ChatRequest
  /** Versioned capability identity used when the request was planned. */
  capabilityRevision?: string
  /** Stable diagnostic identity of the exact provider-neutral request. */
  requestHash?: string
  /** Bounded context diagnostics; raw prompt/context text is deliberately excluded. */
  contextReceipt?: AssistantContextPlanReceipt
}

/**
 * Redacted, provider-neutral request evidence for a Chat compatibility
 * activity. Credentials, cancellation objects, and large binary bodies are
 * intentionally replaced before persistence, so this evidence never grants
 * replay authority.
 */
export interface AssistantActivityRequestEvidence {
  schema: typeof ASSISTANT_ACTIVITY_REQUEST_EVIDENCE_SCHEMA
  conversationId: string
  providerId: string
  model: string
  payload: JsonRecord
  redactedFields: readonly string[]
  /** Bounded context diagnostics; raw prompt/context text is deliberately excluded. */
  contextReceipt?: AssistantContextPlanReceipt
}

export interface AssistantContextPlanReceiptSource {
  readonly fragmentId: string
  readonly type: string
  readonly priority: string
  readonly sourceId: string
  readonly decision: 'included' | 'capped' | 'excluded'
  readonly tokenCap: number
  readonly estimatedTokens: number
  readonly originalEstimatedTokens: number
  readonly authority?: string
  readonly reliability?: string
  readonly budgetShare?: number
  readonly sourceCount?: number
  /** Ranked evidence blocks that remain in the model-visible fragment. */
  readonly includedSourceIds?: readonly string[]
  /** Ranked evidence blocks omitted while enforcing the fragment token cap. */
  readonly excludedSourceIds?: readonly string[]
  readonly reason?: string
}

export interface AssistantContextArtifactPointerReceipt {
  readonly schema: string
  readonly artifactId: string
  readonly authority: string
  readonly contentHash: string
  readonly uri: string
  readonly expiresAt: number
}

export interface AssistantContextCacheDiagnosticsReceipt {
  readonly prefixHash?: string
  readonly changedSourceCount?: number
  readonly diagnosticCount?: number
}

export interface AssistantContextCapabilityPlanReceipt {
  readonly schema: string
  readonly createsConversation: false
  readonly exposesMode: false
  readonly lanes: readonly string[]
  readonly retrieval: boolean
  readonly web: boolean
  readonly readOnlyTools: boolean
  readonly workflow: boolean
  readonly localState: boolean
  readonly requiresConfirmation: boolean
  readonly reasons: readonly string[]
}

export interface AssistantContextPlanReceipt {
  readonly schema: typeof ASSISTANT_CONTEXT_PLAN_RECEIPT_SCHEMA
  readonly providerId: string
  readonly model: string
  readonly manifestId?: string
  readonly budget: {
    readonly modelContextWindow: number
    readonly requestBudgetTokens: number
    readonly contextPromptTokens: number
    readonly estimatedInputTokens: number
    readonly fixedTokens: number
    readonly messageTokens: number
    readonly includedFragmentTokens: number
    readonly originalFragmentTokens: number
    readonly totalTokenCap: number
    readonly activeContextTokens: number
    readonly tokensUntilCompaction: number
  }
  readonly compression: {
    readonly triggered: boolean
    readonly strategy: string
    readonly triggerReason: string
    readonly sourceMessageCount: number
    readonly keptMessageCount: number
    readonly sourceTokens: number
    readonly compressedTokens: number
    readonly estimatedSavedTokens: number
    readonly compressionRatio: number
    readonly summaryTokens: number
    readonly summarySectionCount: number
  }
  readonly sourceManifest: readonly AssistantContextPlanReceiptSource[]
  readonly failureCodes: readonly string[]
  readonly conversationId?: string
  readonly sourceMessageIds?: readonly string[]
  readonly excludedSourceIds?: readonly string[]
  readonly artifactPointers?: readonly AssistantContextArtifactPointerReceipt[]
  readonly compressionEpoch?: number
  readonly continuationId?: string
  readonly prefixHash?: string
  readonly cacheDiagnostics?: AssistantContextCacheDiagnosticsReceipt
  readonly capabilityPlan?: AssistantContextCapabilityPlanReceipt
  readonly contextPolicy?: AssistantContextPolicyReceipt
  readonly toolDeclarations?: AssistantToolDeclarationReceipt
}

/** Prepared declaration characters, not provider token counts or execution authority. */
export interface AssistantToolDeclarationReceipt {
  readonly schema: 'islemind.tool-declaration-receipt.v1'
  readonly mode: 'full' | 'discovery'
  readonly catalogRevision: string
  readonly totalCount: number
  readonly declaredCount: number
  readonly deferredCount: number
  readonly declarationChars: number
  readonly fullDeclarationChars: number
  readonly summaryChars: number
  readonly budgetChars: number
}

export function isAssistantToolDeclarationReceipt(value: unknown): value is AssistantToolDeclarationReceipt {
  if (!isRecord(value) || !hasReceiptKeys(value, [
    'schema', 'mode', 'catalogRevision', 'totalCount', 'declaredCount', 'deferredCount',
    'declarationChars', 'fullDeclarationChars', 'summaryChars', 'budgetChars',
  ], []) || value.schema !== 'islemind.tool-declaration-receipt.v1'
    || (value.mode !== 'full' && value.mode !== 'discovery')
    || !isBoundedReceiptString(value.catalogRevision, 128)
    || !/^islemind\.model\.operation\.catalog\.v1:[a-z0-9]+$/u.test(value.catalogRevision as string)) return false
  if (!['totalCount', 'declaredCount', 'deferredCount'].every(key => isBoundedReceiptNumber(value[key], 64))
    || (value.declaredCount as number) + (value.deferredCount as number) !== value.totalCount
    || !['declarationChars', 'fullDeclarationChars', 'summaryChars'].every(key => isBoundedReceiptNumber(value[key], 4_194_304))
    || value.budgetChars !== 12_000) return false
  return value.mode === 'full'
    ? value.deferredCount === 0 && value.summaryChars === 0 && value.declarationChars === value.fullDeclarationChars
    : (value.declaredCount as number) <= 8 && (value.summaryChars as number) > 0
      && (value.summaryChars as number) <= (value.declarationChars as number)
}

export interface AssistantContextPolicyReceipt {
  readonly schema: 'islemind.context-policy-receipt.v1'
  readonly mode: 'off' | 'auto' | 'required'
  readonly threshold: number
  readonly source: 'conversation' | 'global' | 'default'
  readonly requestBudgetTokens: number
  /** History estimate the planner compared to the threshold, before local packing. */
  readonly estimatedPreCompactionTokens?: number
  readonly enabled: boolean
  readonly strategy: string
  readonly modelSummaryEnabled: boolean
}
/**
 * Runtime/persistence boundary validation for the diagnostic-only context
 * receipt. Keeping this here avoids adapters importing application policy.
 */
export function isAssistantContextPlanReceipt(
  value: unknown,
): value is AssistantContextPlanReceipt {
  if (!isRecord(value) || !hasReceiptKeys(value, [
    'schema',
    'providerId',
    'model',
    'budget',
    'compression',
    'sourceManifest',
    'failureCodes',
  ], [
    'manifestId',
    'conversationId',
    'sourceMessageIds',
    'excludedSourceIds',
    'artifactPointers',
    'compressionEpoch',
    'continuationId',
    'prefixHash',
    'cacheDiagnostics',
    'capabilityPlan',
    'contextPolicy',
    'toolDeclarations',
  ]) || value.schema !== ASSISTANT_CONTEXT_PLAN_RECEIPT_SCHEMA) return false
  if (!isBoundedReceiptString(value.providerId, 320) || !isBoundedReceiptString(value.model, 320)) return false
  if (value.manifestId !== undefined && !isBoundedReceiptString(value.manifestId, 512)) return false
  if (!isReceiptBudget(value.budget) || !isReceiptCompression(value.compression)) return false
  if (!Array.isArray(value.sourceManifest) || value.sourceManifest.length > 256 ||
    !value.sourceManifest.every(isReceiptSource)) return false
  if (!Array.isArray(value.failureCodes) || value.failureCodes.length > 64 ||
    !value.failureCodes.every((code) => isBoundedReceiptString(code, 160))) return false
  if (value.conversationId !== undefined && !isBoundedReceiptString(value.conversationId, 512)) return false
  if (!isOptionalReceiptStringArray(value.sourceMessageIds, 256, 512)) return false
  if (!isOptionalReceiptStringArray(value.excludedSourceIds, 256, 512)) return false
  if (value.artifactPointers !== undefined && (
    !Array.isArray(value.artifactPointers)
    || value.artifactPointers.length > 32
    || !value.artifactPointers.every(isReceiptArtifactPointer)
  )) return false
  if (value.compressionEpoch !== undefined && !isBoundedReceiptNumber(value.compressionEpoch, 1_000_000)) return false
  if (value.continuationId !== undefined && !isBoundedReceiptString(value.continuationId, 512)) return false
  if (value.prefixHash !== undefined && !isBoundedReceiptString(value.prefixHash, 512)) return false
  if (value.cacheDiagnostics !== undefined && !isReceiptCacheDiagnostics(value.cacheDiagnostics)) return false
  if (value.capabilityPlan !== undefined && !isReceiptCapabilityPlan(value.capabilityPlan)) return false
  if (value.contextPolicy !== undefined && !isReceiptContextPolicy(value.contextPolicy)) return false
  if (value.toolDeclarations !== undefined && !isAssistantToolDeclarationReceipt(value.toolDeclarations)) return false
  try {
    return JSON.stringify(value).length <= 512 * 1024
  } catch {
    return false
  }
}

export function cloneAssistantContextPlanReceipt(
  value: AssistantContextPlanReceipt,
): AssistantContextPlanReceipt {
  const cloned = JSON.parse(JSON.stringify(value)) as unknown
  if (!isAssistantContextPlanReceipt(cloned)) {
    throw new Error('The assistant context plan receipt is invalid.')
  }
  return cloned
}

export interface AssistantRunActivityRequestSnapshot {
  schema: typeof ASSISTANT_RUN_ACTIVITY_REQUEST_SNAPSHOT_SCHEMA
  runId: AssistantRunId
  capturedAt: number
  request: AssistantActivityRequestEvidence
  /** Versioned capability identity used when the activity was planned. */
  capabilityRevision?: string
  /** Stable diagnostic identity of the redacted provider-neutral evidence. */
  requestHash?: string
}

export type AssistantRunCapturedRequestSnapshot =
  | AssistantRunRequestSnapshot
  | AssistantRunActivityRequestSnapshot

/**
 * Most recent durable context receipt captured for a conversation. This is a
 * read-only diagnostic projection input; it never grants replay authority and
 * never carries raw prompt or context text.
 */
export interface AssistantConversationContextReceipt {
  readonly runId: AssistantRunId
  readonly capturedAt: number
  readonly receipt: AssistantContextPlanReceipt
}

export interface AssistantRunRepository {
  get(runId: AssistantRunId): Promise<AssistantRun | undefined>
  /** Includes terminal runs so a lost disposable message projection can be rebuilt. */
  getLatestForResponseMessage(conversationId: string, responseMessageId: string): Promise<AssistantRun | undefined>
  listRecoverable(): Promise<readonly AssistantRun[]>
  /** Bounded history projection without prompts/results. Allows 51 rows for a 50-row page with lookahead. */
  listRuns?(input?: { conversationId?: string; limit?: number; before?: { createdAt: number; id: string }; statuses?: readonly AssistantRunStatus[] }): Promise<readonly AssistantRunSummary[]>
  save(run: AssistantRun): Promise<void>
}

export type AssistantRunSummary = Pick<AssistantRun, 'id' | 'conversationId' | 'status' | 'engineVersion' | 'createdAt' | 'cancellationRequestedAt' | 'providerId' | 'model' | 'rootRunId' | 'parentRunId' | 'taskKind'> & {
  /** Name captured by this run, never the current editable definition. */
  readonly agentName?: string
  /** Bounded hints only; never use these to authorize recovery. */
  readonly progress?: 'provider' | 'operation' | 'review' | 'paused' | 'chatPaused'
}

export interface AssistantDelegationState {
  readonly children: readonly { readonly runId: AssistantRunId; readonly agentId: string; readonly role: 'delegate' | 'reviewer' }[]
  readonly reviewCount: number
  readonly reworkCount: number
}

/** Host binding only. Model output may select an allowlisted ID, never supply this port. */
export interface AssistantAgentResolver {
  resolve(agentId: string): Promise<AgentDefinition | undefined>
  bind(definition: FrozenAgentDefinition, task: string): Promise<Pick<StartAssistantRunInput,
    'request' | 'context' | 'modelOperationSession' | 'providerGateway' | 'providerGatewayOptions'>>
}

export interface RunJournal {
  append(entry: RunJournalEntry): Promise<void>
  list(runId: AssistantRunId): Promise<readonly RunJournalEntry[]>
  /** Bounded citation-only projection; never hydrate the full streamed journal for UI. */
  listCitations?(runId: AssistantRunId): Promise<readonly Extract<StreamEvent, { type: 'citation' }>[]>
  /** Latest state per operation, paged by its stable first sequence. No prompts or protocol state. */
  listOperationActivities?(runId: AssistantRunId, before?: number): Promise<OperationActivityPage>
}

export interface AssistantRunPersistence extends AssistantRunRepository, RunJournal {
  getRequestSnapshot(runId: AssistantRunId): Promise<AssistantRunCapturedRequestSnapshot | undefined>
  /**
   * Latest captured context receipt for a conversation, newest first. Returns
   * undefined when the conversation has no run that captured one.
   */
  getLatestContextReceipt(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<AssistantConversationContextReceipt | undefined>
  clear(): Promise<void>
  appendAndSave(
    entry: RunJournalEntry,
    run: AssistantRun,
    requestSnapshot?: AssistantRunCapturedRequestSnapshot,
    /** Optional predecessor for incremental checkpoint storage; sequence-checked by the adapter. */
    previousRun?: AssistantRun,
  ): Promise<void>
}

export interface AssistantRunProjectionEvent {
  run: AssistantRun
  journalEntry: RunJournalEntry
  /** The persisted provider or model differs from the preceding run snapshot. */
  readonly routeChanged?: true
}

export type AssistantRunProjection = (event: AssistantRunProjectionEvent) => void | Promise<void>

export type AssistantRuntimeErrorCode =
  | 'cancelled'
  | 'interrupted'
  | 'output_limit_exceeded'
  | 'provider_failed'
  | 'activity_failed'
  | 'run_already_exists'
  | 'run_not_active'
  | 'run_not_found'
  | 'persistence_failed'

export interface StartAssistantRunInput {
  runId?: AssistantRunId
  taskKind?: AssistantRun['taskKind']
  agentResolver?: AssistantAgentResolver
  request: ChatRequest
  agentDefinition?: AgentDefinition
  context: ContextSnapshot
  /** Diagnostic-only receipt for the exact context plan used to prepare request. */
  contextReceipt?: AssistantContextPlanReceipt
  responseMessageId?: string
  cancellationSignal?: AbortSignal
  providerGatewayOptions?: Omit<ProviderGatewayOptions, 'signal'>
  modelOperationSession?: AssistantModelOperationSession
  /** Per-invocation transport binding; does not own run state or survive persistence. */
  providerGateway?: ProviderGateway
  /** Positive evidence for this invocation only: lookup confirmed absence and
   * preparation or resource admission failed before any budget or journal
   * write was attempted. Never a retry grant. */
  onPreparationRejected?: (runId: AssistantRunId) => void
  onPersisted?: AssistantRunProjection
}

export interface AssistantModelOperationProviderCall {
  readonly callId: string
  readonly name: string
  readonly arguments: JsonRecord
  readonly providerMetadata?: ChatToolCallProviderMetadata
}

export interface AssistantModelOperationTurnInput {
  readonly operationBatch?: ModelOperationBatch
  readonly run: AssistantRun
  readonly request: ChatRequest
  readonly outputText: string
  readonly calls: readonly AssistantModelOperationProviderCall[]
  readonly reasoningReplay: readonly ChatReasoningReplayPart[]
  readonly stepIndex: number
  readonly signal: AbortSignal
  /** Awaited durable activity boundary; failure must prevent effect dispatch. */
  readonly onOperationStarted?: (operation: { callId: string; operationId: string; inputSummary: string }) => Promise<void>
}

export type AssistantModelOperationTurnOutcome =
  | Readonly<{ kind: 'no-operation' }>
  | Readonly<{
    kind: 'continue'
    request: ChatRequest
    receipt: JsonRecord
    operationBatch?: ModelOperationBatch
  }>
  | Readonly<{
    kind: 'awaiting-confirmation'
    pending: PendingModelOperation
    receipt: JsonRecord
    operationBatch?: ModelOperationBatch
  }>
  | Readonly<{ kind: 'cancelled'; receipt: JsonRecord }>

export interface AssistantModelOperationSession {
  readonly supportsOperationBatches?: boolean
  /** Tasks-owned catalog/permission intersection. Absence forbids Agent tool dispatch. */
  forAgent?(definition: FrozenAgentDefinition, options?: { independentReadOnly: boolean }): Promise<AssistantModelOperationSession | undefined>
  /** Host-only intersection with this invocation's effective frozen authority, not a requested allowlist. */
  forIndependentChild?(definition: FrozenAgentDefinition, candidate: AssistantModelOperationSession | undefined): Promise<AssistantModelOperationSession | undefined>
  prepareRequest(request: ChatRequest): ChatRequest
  /** Metadata describing this exact prepared request; no catalog bodies or execution authority. */
  describeDeclarations?(request: ChatRequest): AssistantToolDeclarationReceipt
  evaluateTurn(input: AssistantModelOperationTurnInput): Promise<AssistantModelOperationTurnOutcome>
  validatePending(input: {
    readonly run: AssistantRun
    readonly pending: PendingModelOperation
  }): boolean
  resume(input: {
    readonly run: AssistantRun
    readonly pending: PendingModelOperation
    readonly approved: boolean
    /** Set by the Harness when approval arrived after the confirmation lifetime. */
    readonly authorizationExpired?: boolean
    readonly signal: AbortSignal
    readonly onOperationStarted?: AssistantModelOperationTurnInput['onOperationStarted']
  }): Promise<AssistantModelOperationTurnOutcome>
}

export interface ResumePendingModelOperationInput {
  readonly runId: AssistantRunId
  readonly agentResolver?: AssistantAgentResolver
  readonly approved: boolean
  /** Exact persisted identity; public approve always requires both fields. */
  readonly continuationToken?: string
  readonly continuationDigest?: string
  readonly session: AssistantModelOperationSession
  readonly cancellationSignal?: AbortSignal
  readonly providerGatewayOptions?: Omit<ProviderGatewayOptions, 'signal'>
  readonly providerGateway?: ProviderGateway
  readonly onPersisted?: AssistantRunProjection
}

export interface AssistantActivityExecutionResult {
  /** Visible output retained in the durable result or terminal checkpoint. */
  outputText?: string
  /** Activity implementations may report a bounded unit count; defaults to zero. */
  eventCount?: number
  /** An activity can report durable failure or cancellation without throwing. */
  outcome?: 'succeeded' | 'failed' | 'cancelled'
  failureMessage?: string
}

export interface AssistantActivityProviderContinuationInput {
  readonly request: ChatRequest
  readonly session: AssistantModelOperationSession
  readonly calls: readonly AssistantModelOperationProviderCall[]
  readonly reasoningReplay: readonly ChatReasoningReplayPart[]
  readonly outputText: string
  readonly stream: ProviderGateway['stream']
  readonly onStreamEvent?: (event: StreamEvent, isToolTurn: boolean) => void
}

export interface AssistantActivityProviderContinuationResult {
  readonly outputText: string
  readonly eventCount: number
  /** A durable wait for user approval, not a completed or failed reply. */
  readonly pendingConfirmation?: PendingModelOperation
}

export interface AssistantActivityExecutionInput {
  readonly run: AssistantRun
  readonly signal: AbortSignal
  /** When opted in, must succeed before dispatching the first main provider request. */
  readonly checkpointFirstProviderDispatch?: (input: {
    readonly request: ChatRequest
    readonly contextReceipt: AssistantContextPlanReceipt
    readonly summaryRecovery?: AssistantSummaryRecoveryBinding
  }) => Promise<void>
  readonly recordProviderExecutionTarget?: (target: ProviderExecutionTarget, contextSummaryAttemptId?: string) => Promise<void>
  /**
   * Persists one normalized, bounded provider event before terminal activity
   * completion. Trace events intentionally contain identifiers and lifecycle
   * state only, never raw content or metadata.
   */
  readonly checkpointStreamEvent?: (event: StreamEvent) => Promise<void>
  /**
   * Persist one visible text delta before the activity reports completion.
   * This remains a compatibility convenience for non-streaming Chat-owned
   * activities; new streaming activities should use checkpointStreamEvent.
   */
  readonly checkpointTextDelta?: (text: string) => Promise<void>
  /** Continues a completed Rich provider turn through the canonical operation loop. */
  readonly continueProviderTurns?: (
    input: AssistantActivityProviderContinuationInput,
  ) => Promise<AssistantActivityProviderContinuationResult>
}

export interface AssistantActivityExecutor {
  execute(
    input: AssistantActivityExecutionInput,
  ): Promise<AssistantActivityExecutionResult>
}

export interface StartAssistantActivityRunInput {
  runId?: AssistantRunId
  /** Tagged model operations may occur in the externally streamed first turn. */
  allowTaggedToolCalls?: boolean
  /** Activities are Chat-owned; unsupported kinds are rejected before persistence. */
  kind: 'chat'
  conversationId: string
  /**
   * Chat-owned compatibility activities retain the concrete provider route.
   * Non-provider activities omit these fields and use the internal envelope.
   */
  providerId?: string
  model?: string
  /** Exact provider-neutral request captured for new Chat activity writes. */
  request?: ChatRequest
  /** Diagnostic-only receipt for the exact context plan used to prepare request. */
  contextReceipt?: AssistantContextPlanReceipt
  /** Start without a provisional request and capture it through the executor instead. */
  deferFirstRequestCapture?: boolean
  context: ContextSnapshot
  responseMessageId?: string
  workspaceWritebackHandoff?: AssistantConversationWorkspaceWritebackHandoff
  cancellationSignal?: AbortSignal
  executor: AssistantActivityExecutor
  onPersisted?: AssistantRunProjection
}

export interface AssistantRuntimeOptions {
  maxOutputChars?: number
  /** Rollback closes new admission; it never hands new-format runs to an old engine. */
  newRunsEnabled?: boolean
}

export interface AssistantRuntimeDependencies {
  clock: Clock
  ids: IdGenerator
  providerGateway: ProviderGateway
  persistence: AssistantRunPersistence
  governance?: AssistantRunGovernance
  options?: AssistantRuntimeOptions
}

/** Admission/accounting port; the assistant runtime remains the execution owner. */
export interface AssistantRunGovernance {
  /** Invocation/subtree CPU authority, separate from durable status and retained
   * resources. The idempotent synchronous disposer also revokes on pause/cancel;
   * an uninterruptible operation need not settle before CPU authority ends. */
  executionStarted?(scope: { runId: AssistantRunId; rootRunId: AssistantRunId }): () => void
  /** Shared managed UTF-16 text/copy budget, not a JavaScript heap estimate.
   * Release only after the underlying work retaining the text has settled. */
  reserveText?(bytes: number): () => void
  /** Existing-run pause/cancel persistence may ignore critical-pressure
   * admission, but must still consume the same bounded text budget. */
  reserveStopText?(bytes: number): () => void
  /** Reconcile stale process-owned accounting before writing recovery events.
   * The callback must be checked at commit time so live invocations are preserved. */
  recoverInterrupted?(isActiveRoot: (rootRunId: string) => boolean): Promise<void>
  /** Synchronous, before created() can persist any accounting. */
  assertCreationAdmission?(): void
  created(run: AssistantRun): Promise<void>
  lifecycle(run: AssistantRun): Promise<void>
  beforeAttempt(run: AssistantRun, target: ProviderExecutionTarget, contextSummaryAttemptId?: string): Promise<void>
  admissionPauseReason?(error: unknown): HarnessPauseReason | undefined
}

export interface AssistantRuntime {
  /** Starts the same provider loop and returns after durable admission, not completion. */
  start(input: StartAssistantRunInput & { agentDefinition: AgentDefinition }): Promise<Result<AssistantRun, AssistantRuntimeErrorCode>>
  /** Only live, steerable replies are discoverable by a streaming composer. */
  getSteerableResponse?(conversationId: string, responseMessageId: string): AssistantRunId | undefined
  canSteerLiveRun?(runId: AssistantRunId): boolean
  steer(runId: AssistantRunId, text: string): Promise<Result<AssistantRun, AssistantRuntimeErrorCode>>
  pause(runId: AssistantRunId, reason?: HarnessPauseReason): Promise<Result<AssistantRun, AssistantRuntimeErrorCode>>
  resume(input: ResumeAssistantRunInput): Promise<Result<AssistantRun, AssistantRuntimeErrorCode>>
  approve(input: ResumePendingModelOperationInput & { continuationToken: string; continuationDigest: string }): Promise<Result<AssistantRun, AssistantRuntimeErrorCode>>
  execute(input: StartAssistantRunInput): Promise<Result<AssistantRun, AssistantRuntimeErrorCode>>
  executeActivity(input: StartAssistantActivityRunInput): Promise<Result<AssistantRun, AssistantRuntimeErrorCode>>
  resumeModelOperation(input: ResumePendingModelOperationInput): Promise<Result<AssistantRun, AssistantRuntimeErrorCode>>
  cancel(runId: AssistantRunId): Promise<Result<AssistantRun, AssistantRuntimeErrorCode>>
  getRun(runId: AssistantRunId): Promise<AssistantRun | undefined>
  recoverInterruptedRuns(): Promise<Result<readonly AssistantRun[], 'persistence_failed'>>
  /** Disposable projections only; observers cannot grant execution authority. */
  subscribe(listener: AssistantRunProjection): () => void
}


export interface ResumeAssistantRunInput {
  readonly runId: AssistantRunId
  /** Exact pause selected by the user; a later pause is a different decision. */
  readonly expectedJournalSequence?: number
  readonly agentResolver?: AssistantAgentResolver
  readonly modelOperationSession?: AssistantModelOperationSession
  readonly cancellationSignal?: AbortSignal
  readonly providerGatewayOptions?: Omit<ProviderGatewayOptions, 'signal'>
  readonly providerGateway?: ProviderGateway
  /** Current admission for an undispatched, exact first summary request. No generic fallback. */
  readonly bindSummaryRecovery?: (input: {
    readonly run: AssistantRun
    readonly checkpoint: HarnessCheckpoint & { readonly summaryRecovery: AssistantSummaryRecoveryBinding }
    readonly contextReceipt: AssistantContextPlanReceipt
    readonly signal: AbortSignal
  }) => Promise<ProviderGateway | undefined>
  readonly onPersisted?: AssistantRunProjection
  /** Admission returns early; this disposable observer releases caller lifetimes. */
  readonly onSettled?: (result: Result<AssistantRun, AssistantRuntimeErrorCode>) => void | Promise<void>
}

function isReceiptBudget(value: unknown): boolean {
  if (!isRecord(value) || !hasReceiptKeys(value, [
    'modelContextWindow',
    'requestBudgetTokens',
    'contextPromptTokens',
    'estimatedInputTokens',
    'fixedTokens',
    'messageTokens',
    'includedFragmentTokens',
    'originalFragmentTokens',
    'totalTokenCap',
    'activeContextTokens',
    'tokensUntilCompaction',
  ])) return false
  const keys = [
    'modelContextWindow',
    'requestBudgetTokens',
    'contextPromptTokens',
    'estimatedInputTokens',
    'fixedTokens',
    'messageTokens',
    'includedFragmentTokens',
    'originalFragmentTokens',
    'totalTokenCap',
    'activeContextTokens',
    'tokensUntilCompaction',
  ] as const
  return keys.every((key) => isBoundedReceiptNumber(value[key], 10_000_000))
}

function isReceiptContextPolicy(value: unknown): value is AssistantContextPolicyReceipt {
  return isRecord(value) && hasReceiptKeys(value, [
    'schema', 'mode', 'threshold', 'source', 'requestBudgetTokens', 'enabled', 'strategy', 'modelSummaryEnabled',
  ], ['estimatedPreCompactionTokens']) && value.schema === 'islemind.context-policy-receipt.v1'
    && (value.mode === 'off' || value.mode === 'auto' || value.mode === 'required')
    && typeof value.threshold === 'number' && Number.isFinite(value.threshold) && value.threshold >= 0.1 && value.threshold <= 2
    && (value.source === 'conversation' || value.source === 'global' || value.source === 'default')
    && isBoundedReceiptNumber(value.requestBudgetTokens, 10_000_000)
    && (value.estimatedPreCompactionTokens === undefined || isBoundedReceiptNumber(value.estimatedPreCompactionTokens, 10_000_000))
    && typeof value.enabled === 'boolean' && typeof value.modelSummaryEnabled === 'boolean'
    && isBoundedReceiptString(value.strategy, 160)
}

function isReceiptCompression(value: unknown): boolean {
  if (!isRecord(value) || !hasReceiptKeys(value, [
    'triggered',
    'strategy',
    'triggerReason',
    'sourceMessageCount',
    'keptMessageCount',
    'sourceTokens',
    'compressedTokens',
    'estimatedSavedTokens',
    'compressionRatio',
    'summaryTokens',
    'summarySectionCount',
  ])) return false
  return typeof value.triggered === 'boolean'
    && isBoundedReceiptString(value.strategy, 160)
    && isBoundedReceiptString(value.triggerReason, 160)
    && isBoundedReceiptNumber(value.sourceMessageCount, 1_000_000)
    && isBoundedReceiptNumber(value.keptMessageCount, 1_000_000)
    && isBoundedReceiptNumber(value.sourceTokens, 10_000_000)
    && isBoundedReceiptNumber(value.compressedTokens, 10_000_000)
    && isBoundedReceiptNumber(value.estimatedSavedTokens, 10_000_000)
    && isBoundedReceiptFiniteNumber(value.compressionRatio, 10_000_000)
    && isBoundedReceiptNumber(value.summaryTokens, 10_000_000)
    && isBoundedReceiptNumber(value.summarySectionCount, 1_000_000)
}

function isReceiptSource(value: unknown): value is AssistantContextPlanReceiptSource {
  if (!isRecord(value)
    || !hasReceiptKeys(value, [
      'fragmentId',
      'type',
      'priority',
      'sourceId',
      'decision',
      'tokenCap',
      'estimatedTokens',
      'originalEstimatedTokens',
    ], [
      'authority',
      'reliability',
      'budgetShare',
      'sourceCount',
      'includedSourceIds',
      'excludedSourceIds',
      'reason',
    ])
    || !isBoundedReceiptString(value.fragmentId, 512)
    || !isBoundedReceiptString(value.type, 160)
    || !isBoundedReceiptString(value.priority, 80)
    || !isBoundedReceiptString(value.sourceId, 512)
    || (value.decision !== 'included' && value.decision !== 'capped' && value.decision !== 'excluded')
    || !isBoundedReceiptNumber(value.tokenCap, 10_000_000)
    || !isBoundedReceiptNumber(value.estimatedTokens, 10_000_000)
    || !isBoundedReceiptNumber(value.originalEstimatedTokens, 10_000_000)) {
    return false
  }
  return (value.authority === undefined || isBoundedReceiptString(value.authority, 160))
    && (value.reliability === undefined || isBoundedReceiptString(value.reliability, 160))
    && (value.budgetShare === undefined || isBoundedReceiptFiniteNumber(value.budgetShare, 10_000_000))
    && (value.sourceCount === undefined || isBoundedReceiptNumber(value.sourceCount, 1_000_000))
    && isOptionalReceiptStringArray(value.includedSourceIds, 256, 512)
    && isOptionalReceiptStringArray(value.excludedSourceIds, 256, 512)
    && (value.reason === undefined || isBoundedReceiptString(value.reason, 160))
}

function isOptionalReceiptStringArray(
  value: unknown,
  maxEntries: number,
  maxLength: number,
): boolean {
  return value === undefined || (
    Array.isArray(value)
    && value.length <= maxEntries
    && value.every((item) => isBoundedReceiptString(item, maxLength))
  )
}

function isReceiptArtifactPointer(value: unknown): value is AssistantContextArtifactPointerReceipt {
  return isRecord(value)
    && hasReceiptKeys(value, [
      'schema',
      'artifactId',
      'authority',
      'contentHash',
      'uri',
      'expiresAt',
    ])
    && isBoundedReceiptString(value.schema, 160)
    && isBoundedReceiptString(value.artifactId, 512)
    && isBoundedReceiptString(value.authority, 160)
    && isBoundedReceiptString(value.contentHash, 512)
    && isBoundedReceiptString(value.uri, 1_024)
    && isBoundedReceiptNumber(value.expiresAt, Number.MAX_SAFE_INTEGER)
}

function isReceiptCacheDiagnostics(value: unknown): boolean {
  if (!isRecord(value) || !hasReceiptKeys(
    value,
    [],
    ['prefixHash', 'changedSourceCount', 'diagnosticCount'],
  )) return false
  return (value.prefixHash === undefined || isBoundedReceiptString(value.prefixHash, 512))
    && (value.changedSourceCount === undefined || isBoundedReceiptNumber(value.changedSourceCount, 1_000_000))
    && (value.diagnosticCount === undefined || isBoundedReceiptNumber(value.diagnosticCount, 1_000_000))
}

function isReceiptCapabilityPlan(value: unknown): value is AssistantContextCapabilityPlanReceipt {
  if (!isRecord(value) || !hasReceiptKeys(value, [
    'schema',
    'createsConversation',
    'exposesMode',
    'lanes',
    'retrieval',
    'web',
    'readOnlyTools',
    'workflow',
    'localState',
    'requiresConfirmation',
    'reasons',
  ])) return false
  return isBoundedReceiptString(value.schema, 160)
    && value.createsConversation === false
    && value.exposesMode === false
    && isOptionalReceiptStringArray(value.lanes, 8, 80)
    && Array.isArray(value.lanes)
    && typeof value.retrieval === 'boolean'
    && typeof value.web === 'boolean'
    && typeof value.readOnlyTools === 'boolean'
    && typeof value.workflow === 'boolean'
    && typeof value.localState === 'boolean'
    && typeof value.requiresConfirmation === 'boolean'
    && isOptionalReceiptStringArray(value.reasons, 16, 160)
    && Array.isArray(value.reasons)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasReceiptKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value)
  const allowed = new Set([...required, ...optional])
  return required.every((key) => Object.prototype.hasOwnProperty.call(value, key))
    && keys.every((key) => allowed.has(key))
}

function isBoundedReceiptString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
}

function isBoundedReceiptNumber(value: unknown, maxValue: number): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
    && value <= maxValue
}

function isBoundedReceiptFiniteNumber(value: unknown, maxValue: number): value is number {
  return typeof value === 'number'
    && Number.isFinite(value)
    && value >= 0
    && value <= maxValue
}

export interface OperationActivity {
  readonly trace: ProcessTrace
  readonly sequence: number
  readonly firstSequence: number
}

export interface OperationActivityPage {
  readonly entries: readonly OperationActivity[]
  readonly before?: number
}
