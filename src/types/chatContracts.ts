import type { ConversationContextPolicyOverride, ConversationResourceScopeOverride, ConversationScenePlanSource, ReasoningEffort, ToolDeclarationMode } from '@/core'
import type { MessageCitation } from './contextContracts'
import type { ChatErrorCode, ProviderProtocolAdapterId } from './providerContracts'
import type { ProcessTrace } from '@/core'
import type { SkillSnapshot } from './skillContracts'
import type { SavedDocumentTextSnapshot } from '@/core'

export interface Attachment {
  id: string
  type: AttachmentType
  uri: string
  name: string
  mimeType: string
  size: number
  base64?: string
  /** Composer selection only. Resolved from the saved document before accepting a turn. */
  savedDocumentId?: string
  /** Immutable user-selected text, retained with the message rather than a live read handle. */
  textSnapshot?: SavedDocumentTextSnapshot
}


export interface CommandReference {
  id: string
  type: 'skill' | 'provider' | 'model' | 'knowledge' | 'memory'
  label: string
  value: string
  metadata?: Record<string, unknown>
}

/**
 * The user-visible lifecycle of one assistant response. This is deliberately
 * separate from MessageStatus: the latter remains the compact persistence and
 * action-state discriminator, while this field records the observable work
 * phases between sending and completion.
 */
export type ResponseLifecycleStage =
  | 'preparing'
  | 'sending'
  | 'waiting'
  | 'thinking'
  | 'working'
  | 'tool_calling'
  | 'tool_result'
  | 'generating'
  | 'paused'
  | 'completed'
  | 'error'
  | 'cancelled'

export interface MessageResponseLifecycleEntry {
  stage: ResponseLifecycleStage
  startedAt: number
  completedAt?: number
  /** A short, safe, high-level description; never raw chain-of-thought. */
  summary?: string
  traceId?: string
}

export interface MessageResponseLifecycle {
  stage: ResponseLifecycleStage
  startedAt: number
  stageStartedAt: number
  completedAt?: number
  history: MessageResponseLifecycleEntry[]
}

export interface Message {
  id: string
  role: MessageRole
  /** Another attempt at the same answer; points to the first assistant row, never a run. */
  answerVersionOf?: string
  /** Provider/model captured for this assistant turn; absent on legacy rows. */
  providerId?: string
  model?: string
  generationProtocol?: {
    schema: 'islemind.message-protocol.v1'
    adapterId: ProviderProtocolAdapterId
  }
  content: string
  responseText?: string
  reasoning?: ProcessTrace[]
  toolCalls?: ProcessTrace[]
  retrievalTrace?: ProcessTrace[]
  attachments?: Attachment[]
  citations?: MessageCitation[]
  timestamp: number
  status: MessageStatus
  tokenCount?: number
  usage?: MessageUsage
  /** Provider attempts own accounting, including turns that never reached transport. */
  usageAccounting?: 'provider-attempts'
  durationMs?: number
  startedAt?: number
  completedAt?: number
  estimatedTokens?: boolean
  errorCode?: ChatErrorCode
  /** A failed provider turn produced answer text; render it separately from error guidance. */
  errorHasPartialResponse?: boolean
  errorProviderId?: string
  responseLifecycle?: MessageResponseLifecycle
  /** Explicit diagnostics references; absent on historical and copied branch messages. */
  usageExecution?: MessageUsageExecution
}

export interface MessageUsageExecution {
  schema: 'islemind.message-usage-reference.v1'
  responseExecutionId: string
  requestIds: string[]
}

export interface MessageUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheCreationInputTokens?: number
  cacheReadInputTokens?: number
  cachedInputTokens?: number
  reasoningTokens?: number
  source: 'provider' | 'estimated'
}

export type ConversationGenerationParameterKey = 'temperature' | 'topP' | 'topK' | 'maxTokens'
export type ConversationGenerationParameterOverrides = Partial<Record<ConversationGenerationParameterKey, boolean>>

export interface Conversation {
  id: string
  title: string
  /** Nullable for legacy/unbound conversations; only a complete nonblank pair may execute. */
  providerId: string | null
  model: string | null
  providerModelMode?: ConversationProviderModelMode
  /** Explicit selection snapshot; editing a saved plan does not alter this conversation. */
  routingPlan?: import('@/core/modelRoutingPlan').ModelRoutingPlan
  skillIds?: string[]
  skillSnapshot?: SkillSnapshot
  enabledTools?: string[]
  knowledgeSources?: string[]
  /** Recent @ choices. Older records may include display data; resolve it from live sources only. */
  commandRefs?: (Pick<CommandReference, 'type' | 'id'> | CommandReference)[]
  systemPrompt: string
  temperature: number
  topP?: number
  topK?: number
  reasoningEffort?: ReasoningEffort
  maxTokens: number
  generationParameterOverrides?: ConversationGenerationParameterOverrides
  contextPolicyOverride?: ConversationContextPolicyOverride
  toolDeclarationModeOverride?: ToolDeclarationMode
  scenePlanSource?: ConversationScenePlanSource
  resourceScopeOverride?: ConversationResourceScopeOverride
  messages: Message[]
  /** Explicit completed-answer selection by first assistant row ID. Absent means latest completed. */
  answerVersionSelections?: Record<string, string>
  createdAt: number
  updatedAt: number
}

export type ConversationSkillUpdates = Partial<Pick<Conversation,
  'skillIds' | 'skillSnapshot' | 'systemPrompt' | 'enabledTools' | 'knowledgeSources' |
  'providerId' | 'model' | 'temperature' | 'maxTokens' | 'generationParameterOverrides'
>>

export type MessageRole = 'user' | 'assistant'
export type MessageStatus = 'sending' | 'streaming' | 'done' | 'error' | 'cancelled'
export type ConversationProviderModelMode = 'inherited' | 'manual'
/** Runtime narrowing only; the stored Conversation remains the sole preference authority. */
export type BoundConversation = Conversation & { providerId: string; model: string }
export type AttachmentType = 'image' | 'pdf' | 'text' | 'document'
