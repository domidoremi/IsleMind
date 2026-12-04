import type { Attachment, MessageUsage } from '@/types/chatContracts'
import type { MessageCitation, RetrievalSource } from '@/types/contextContracts'
import type { AIProvider, ProviderOperationCode } from '@/types/providerContracts'
import type { WebSearchMode } from '@/types/settingsContracts'
import type { GenerationParameterSources, ModelParameterBaseline, ProcessTrace, ReasoningEffort, UsageExecutionReference } from '@/core'

import type { ProviderContentPart } from './providerContentParts'
import type { ProviderExecutionTargetObserver } from './providerExecutionTarget'
import type { ProviderFailoverPolicy, ProviderFailoverRoute } from './providerFailoverPolicy'
import type { ProviderModelTestEvidenceResult } from './providerModelTestEvidence'
import type { ProviderAudioTranscriptionInput, ProviderSpeechInput } from './providerMediaAdapter'
import type { ProviderResponseParsingResult } from './providerResponseParsing'
import type { ProviderRequestParameterPlan } from './providerRequestParameterPolicy'
import type { ProviderStreamCallbacks, ProviderStreamHandle, ProviderStreamRuntime } from './providerStreamRuntime'
import type { ProviderStructuredOutputRequest } from './providerStructuredOutput'
import type { ProviderToolCall } from './providerToolCalls'
import type { ProviderChatExecutionConstraint } from './providerChatResolution'
import type { ProviderLocalCompressionPrivacySettings } from './providerContextManagementPolicy'
import type { ProviderModelAccessSettings } from './providerModelAccessPolicy'

export type ProviderModelParameterBaseline = ModelParameterBaseline

export interface ProviderRuntimeChatMessage {
  role: 'user' | 'assistant' | 'tool'
  content: string | ProviderContentPart[]
  /** Host-only binding; serializers never forward this marker to a provider. */
  attachmentTarget?: boolean
  reasoningContent?: string
  responseItems?: Record<string, unknown>[]
  providerContentBlocks?: Record<string, unknown>[]
  googleContentParts?: Record<string, unknown>[]
  toolCallId?: string
  name?: string
  toolCalls?: ProviderToolCall[]
}

export interface ProviderRuntimeChatSettings extends ProviderLocalCompressionPrivacySettings {
  transportMode?: 'auto' | 'http' | 'websocket'
  payloadPolicyMode?: 'off' | 'warn' | 'block'
  proxyMode?: 'off' | 'custom-base-url' | 'system-detected'
  proxyBaseUrl?: string
  providerAllowlist?: string[]
  providerBlocklist?: string[]
  modelAllowlist?: string[]
  modelBlocklist?: string[]
  runtimeLogEnabled?: boolean
  runtimeLogMaxBytes?: number
  sessionConcurrencyLimit?: number
  sessionQueueTimeoutMs?: number
  sessionAffinityEnabled?: boolean
  sessionAffinityTtlMs?: number
  remoteCompactMode?: 'off' | 'auto' | 'required'
  modelContextCompressionEnabled?: boolean
  remoteCompactThreshold?: number
  remoteCompactThresholdTokens?: number
  anthropicRemoteCompactThresholdTokens?: number
  openAIRemoteCompactThresholdTokens?: number
  upstreamRequestTimeoutMs?: number
  upstreamMaxRetries?: number
  upstreamCircuitBreakerEnabled?: boolean
  upstreamCircuitBreakerFailureThreshold?: number
  upstreamCircuitBreakerCooldownMs?: number
  requestRectificationEnabled?: boolean
  anthropicThinkingSignatureRectificationEnabled?: boolean
  anthropicThinkingBudgetRectificationEnabled?: boolean
  bedrockRequestOptimizerEnabled?: boolean
  thinkingOptimizerEnabled?: boolean
  cacheInjectionEnabled?: boolean
  cacheTtl?: 'default' | '5m' | '1h'
  modelTestModel?: string
  modelTestCheckParameters?: boolean
}

export type ProviderRuntimeUsageSource =
  | 'chat'
  | 'agent'
  | 'tavern'
  | 'tool-continuation'
  | 'memory'
  | 'context'
  | 'knowledge'
  | 'embedding'
  | 'transcription'
  | 'speech'
  | 'media'
  | 'other'

export interface ProviderRuntimeUsageContext {
  source: ProviderRuntimeUsageSource
  correlationId?: string
  runId?: string
  execution?: UsageExecutionReference
}

export interface ProviderRuntimeChatRequest {
  provider: AIProvider
  model: string
  messages: ProviderRuntimeChatMessage[]
  systemPrompt?: string
  temperature?: number
  topP?: number
  topK?: number
  reasoningEffort?: ReasoningEffort
  maxTokens?: number
  generationParameterSources: GenerationParameterSources
  generationParameterPlan?: ProviderRequestParameterPlan
  /** Host-only baseline; restoring it prevents a fallback from inheriting another model's overrides. */
  modelParameterBaseline?: ProviderModelParameterBaseline
  /** Harness requests must retain a finite output reservation after fallback/default resolution. */
  requireOutputTokenBound?: boolean
  /** Host-only fence for the sampled stateless Chat HTTP body. A changed body cannot be dispatched. */
  expectedFirstDispatchBodyDigest?: string
  attachments?: Attachment[]
  contextPrompt?: string
  retrievalSources?: RetrievalSource[]
  webSearchMode?: WebSearchMode
  stream?: boolean
  signal?: AbortSignal
  conversationId?: string
  sessionId?: string
  usageContext?: ProviderRuntimeUsageContext
  settings?: ProviderRuntimeChatSettings
  remoteCompactEligible?: boolean
  remoteCompactFallback?: {
    messages: { role: 'user' | 'assistant'; content: string }[]
    contextPrompt: string
    trace?: Record<string, unknown>
  }
  previousResponseId?: string
  requestedModel?: string
  /** Explicit group pins are strict; session affinity remains a separate soft preference. */
  targetCredentialGroupId?: string
  /** Hydrated runtime candidates, never expected metadata for secure-store reads. */
  fallbackProviders?: AIProvider[]
  /** Explicit single-target operations may prohibit provider/model/credential fallback candidates. */
  allowFallback?: boolean
  /** Chat supplies ask-before-cross-provider; other existing use cases retain their policy. */
  failoverPolicy?: Partial<ProviderFailoverPolicy>
  confirmFallback?: (candidate: ProviderFailoverRoute, signal: AbortSignal) => Promise<boolean>
  onExecutionTarget?: ProviderExecutionTargetObserver
  /** Host-only notice of transport submission, once per attempt. Does not acknowledge upstream receipt. */
  onRequestDispatched?: () => void
  /** Safe attempt classification before retry/fallback; never a provider payload. */
  onExecutionFailure?: (code: ProviderOperationCode) => void
  /** Ephemeral pre-dispatch admission fence; never copied into Conversation or messages. */
  executionConstraint?: ProviderChatExecutionConstraint
  /** Live revocation ports survive data snapshots; neither can grant new authority. */
  readCurrentAccessSettings?: () => ProviderModelAccessSettings | undefined
  isSelectionPolicyCurrent?: () => boolean
  /** Host-only guard for requests without a Chat constraint. Validate the captured connection before reading matching bounds. */
  readCurrentDeploymentLimits?: (providerId: string, model: string, credentialGroupId?: string, upstreamProviderId?: string) => {
    contextWindow?: number
    maxOutputTokens?: number
  } | undefined
  providerToolDeclarations?: readonly unknown[]
  structuredOutput?: ProviderStructuredOutputRequest
}

/** Ephemeral actual-producing-route data plus a live, revocation-only admission port. */
export interface ProviderContinuationAdmission {
  readonly provider: AIProvider
  readonly model: string
  admit(request: ProviderRuntimeChatRequest): Promise<ProviderRuntimeChatRequest>
}

export type ProviderRuntimeCompletionResult = ProviderResponseParsingResult
export type ProviderRuntimeModelTestResult = ProviderModelTestEvidenceResult
export type ProviderRuntimeAudioTranscriptionInput = ProviderAudioTranscriptionInput
export type ProviderRuntimeSpeechInput = ProviderSpeechInput
export type ProviderRuntimeChunkCallback = (chunk: string) => void
export type ProviderRuntimeDoneCallback = (result: ProviderRuntimeCompletionResult) => void
export type ProviderRuntimeCitationCallback = (citations: MessageCitation[]) => void
export type ProviderRuntimeTraceCallback = (trace: ProcessTrace) => void
export type ProviderRuntimeErrorCallback = (error: Error) => void
export type ProviderRuntimeStreamHandle = ProviderStreamHandle
export type ProviderRuntimeChatCallbacks = ProviderStreamCallbacks<
  string,
  ProviderRuntimeCompletionResult,
  Error,
  MessageCitation[],
  ProcessTrace
>
export type ProviderRuntimeChatStreamRuntime = ProviderStreamRuntime<
  ProviderRuntimeChatRequest,
  string,
  ProviderRuntimeCompletionResult,
  Error,
  MessageCitation[],
  ProcessTrace
>
