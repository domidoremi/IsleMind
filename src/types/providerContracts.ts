import type { ReasoningEffort } from '@/core'

export type ModelReasoningMode = 'openai-effort' | 'gemini-thinking-level' | 'gemini-thinking-budget' | 'deepseek-thinking' | 'anthropic-thinking' | 'dashscope-thinking' | 'kimi-thinking' | 'minimax-thinking' | 'xai-reasoning-effort' | 'groq-reasoning-effort' | 'together-reasoning-effort' | 'fireworks-reasoning-effort' | 'perplexity-reasoning-effort' | 'cohere-reasoning-effort' | 'cerebras-reasoning-effort' | 'sambanova-reasoning-effort' | 'huggingface-reasoning-effort' | 'deepinfra-reasoning-effort' | 'siliconflow-thinking-budget' | 'none'
export type ProviderType = 'openai' | 'anthropic' | 'google' | 'openai-compatible' | 'xiaomi-mimo'
export const PROVIDER_PROTOCOL_ADAPTER_IDS = [
  'openai-chat', 'openai-responses', 'anthropic', 'google',
  'openai-compatible-chat', 'openai-compatible-responses', 'openai-compatible-anthropic',
  'xiaomi-mimo-chat', 'xiaomi-mimo-anthropic',
] as const
export type ProviderProtocolAdapterId = typeof PROVIDER_PROTOCOL_ADAPTER_IDS[number]
export type ProviderPresetId =
  | 'custom-endpoint'
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'deepseek'
  | 'dashscope'
  | 'moonshot'
  | 'bigmodel'
  | 'minimax'
  | 'xai'
  | 'xiaomi-mimo'
  | 'mistral'
  | 'groq'
  | 'together'
  | 'fireworks'
  | 'perplexity'
  | 'cohere'
  | 'cerebras'
  | 'sambanova'
  | 'nvidia-nim'
  | 'huggingface'
  | 'github-models'
  | 'deepinfra'
  | 'novita'
  | 'siliconflow'
  | 'modelscope'
  | 'volcengine-ark'
  | 'baidu-qianfan'
  | 'tencent-hunyuan'
  | 'baichuan'
  | 'stepfun'
  | 'zero-one'
  | 'azure-openai'
  | 'aws-bedrock'
  | 'vertex-ai'
  | 'ollama'
  | 'lm-studio'
  | 'localai'
  | 'vllm'
  | 'sglang'
  | 'openrouter'
  | 'newapi'
  | 'sub2api'
export type ProviderDetectionStatus = 'idle' | 'detected' | 'manual' | 'testing' | 'failed'
export type ProviderTestStatus = 'idle' | 'ok' | 'bad'
export type ProviderCredentialMode = 'payg' | 'token-plan'
export type ProviderRegion = 'cn' | 'sgp' | 'ams'
export type ProviderWireProtocol = 'openai-compatible' | 'anthropic-compatible'

export type ProviderClientSimulationProfileId =
  | 'islemind'
  | 'codex-cli'
  | 'codex-desktop'
  | 'claude-code'
  | 'claude-code-desktop'
  | 'grok-build'
  | 'openai-api'
  | 'anthropic-api'
  | 'deepseek-api'
  | 'glm-api'

export type ProviderClientCompatibilityMode = 'auto' | ProviderClientSimulationProfileId
export type ChatErrorCode =
  | 'missing_key'
  | 'disabled_provider'
  | 'provider_cooldown'
  | 'credential_mismatch'
  | 'bad_auth'
  | 'access_denied'
  | 'client_restricted'
  | 'invalid_request'
  | 'endpoint_unavailable'
  | 'upstream_error'
  | 'bad_base_url'
  | 'model_unavailable'
  | 'network_error'
  | 'timeout'
  | 'rate_limited'
  | 'context_capacity'
  | 'max_tokens_exceeded'
  | 'provider_conformance_blocked'
  | 'unknown'
export type ProviderOperationCode =
  | 'ok'
  | 'missing_key'
  | 'credential_mismatch'
  | 'bad_auth'
  | 'access_denied'
  | 'client_restricted'
  | 'invalid_request'
  | 'endpoint_unavailable'
  | 'upstream_error'
  | 'bad_base_url'
  | 'model_unavailable'
  | 'models_endpoint_unavailable'
  | 'network_error'
  | 'timeout'
  | 'rate_limited'
  | 'max_tokens_exceeded'
  | 'empty_models'
  | 'unknown'

export type ProviderModelTestCapabilityCheckStatus = 'sent' | 'available' | 'blocked'

export interface ProviderModelTestCapabilityCheck {
  capability:
    | 'chat'
    | 'streaming'
    | 'tools'
    | 'vision'
    | 'files'
    | 'reasoning'
    | 'responseFormat'
    | 'responsesApi'
    | 'nativeSearch'
  status: ProviderModelTestCapabilityCheckStatus
  sent: boolean
  canSend: boolean
  evidence?: {
    status: 'verified' | 'inferred' | 'manual' | 'unsupported'
    source: string
    reason: string
  }
}

export type ProviderCredentialSource =
  | { kind: 'primary' }
  | { kind: 'group'; groupId: string }
  | { kind: 'none' }

export interface ProviderCredentialSelectionPolicy {
  strategy: 'balanced' | 'least-recently-used'
  preferredGroupId?: string
}

export interface ProviderCredentialGroup {
  id: string
  label: string
  apiKey?: string
  enabled: boolean
  availableModels?: string[]
  /** A successful model list, including an empty list, has been received. */
  modelCatalogKnown?: boolean
  /** Former catalog IDs not yet rediscovered after key replacement; never counted as available. */
  invalidatedCatalogModels?: string[]
  lastModelSyncAt?: number
  lastModelSyncStatus?: ProviderTestStatus
  lastModelSyncMessage?: string
  lastModelSyncCode?: ProviderOperationCode
  lastUsedAt?: number
  lastFailureAt?: number
  failureCount?: number
  /** Distinguishes normalization's synthetic primary from a real group named default. */
  source?: ProviderCredentialSource
}

export interface ProviderCapabilities {
  chat: boolean
  streaming: boolean
  modelList: boolean
  vision: boolean
  files: boolean
  audioInput: boolean
  audioTranscription: boolean
  speech: boolean
  nativeSearch: boolean
  reasoningEffort: boolean
  nativeTools?: boolean
  topP: boolean
  embeddings?: boolean
  rerank?: boolean
  responsesApi?: boolean
  responsesWebSocket?: boolean
  remoteCompact?: boolean
  payloadPolicy?: boolean
}

export interface ModelAlias {
  alias: string
  model: string
}

export interface ProviderModelAvailability {
  modelId: string
  credentialGroupIds: string[]
  lastSyncedAt?: number
}

export interface ProviderSyncPolicy {
  minDelayMs: number
  maxDelayMs: number
  timeoutMs: number
  strategy: 'sequential-low-rate' | 'parallel-balanced'
  concurrency?: number
}

export interface AIModel {
  id: string
  name: string
  provider: ProviderType
  contextWindow: number
  /** Legacy alias for contextWindow; retained by provider-intelligence contract tests. */
  maxTokens: number
  maxOutputTokens: number
  /** Original provider/catalog output bound, never an app default or context-clamped display value. */
  outputTokenLimit?: { tokens: number; source: 'provider' | 'catalog' | 'manual' | 'observed' | 'models.dev' }
  /** Evidence for individual fields; inherited catalog values are never provider declarations. */
  fieldEvidence?: Partial<Record<ModelDeploymentField, ModelFieldEvidence>>
  defaultMaxTokens: number
  defaultTemperature?: number
  maxTemperature?: number
  supportsVision: boolean
  supportsFiles: boolean
  /** null means discovery did not report support; false is an explicit denial. */
  supportsTools?: boolean | null
  supportedParameters?: string[]
  /** A gateway route's supplier identity; independent of the saved API connection. */
  upstreamProvider?: { id: string; name: string; automatic?: boolean }
  supportsStreaming?: boolean
  preferredEndpoint?: 'chat-completions' | 'responses'
  reasoningMode?: ModelReasoningMode
  reasoningEfforts?: ReasoningEffort[]
  /** Supplier wire names for the app's semantic effort levels, declared by model discovery. */
  reasoningEffortWireValues?: Partial<Record<ReasoningEffort, string>>
  sourceUrl?: string
  verifiedAt?: string
  deprecatedReason?: string
  source?: 'built-in' | 'remote' | 'inferred'
  deprecated?: boolean
  chatCompatible?: boolean
}

export interface AIProvider {
  id: string
  type: ProviderType
  presetId?: ProviderPresetId
  detectedPresetId?: ProviderPresetId
  detectionStatus?: ProviderDetectionStatus
  name: string
  apiKey: string
  /** Hydrated runtime provenance only; stripped with apiKey before storage or publication. */
  apiKeySource?: ProviderCredentialSource
  baseUrl?: string
  credentialMode?: ProviderCredentialMode
  tokenPlanRegion?: ProviderRegion
  wireProtocol?: ProviderWireProtocol
  clientCompatibilityProfile?: ProviderClientCompatibilityMode
  credentialGroups?: ProviderCredentialGroup[]
  /** Models from removed key groups. This history does not authorize any credential. */
  invalidatedCatalogModels?: string[]
  credentialSelection?: ProviderCredentialSelectionPolicy
  capabilities?: ProviderCapabilities
  modelAvailability?: ProviderModelAvailability[]
  syncPolicy?: ProviderSyncPolicy
  models: string[]
  manualModels?: string[]
  /** Selected models. Undefined retains legacy catalog behavior; [] enables none. */
  enabledModels?: string[]
  modelAliases?: ModelAlias[]
  modelConfigs?: AIModel[]
  enabled: boolean
  /** Retains successful catalog authority after a later refresh failure. */
  modelCatalogKnown?: boolean
  lastModelSyncAt?: number
  lastModelSyncStatus?: ProviderTestStatus
  lastModelSyncMessage?: string
  lastModelSyncCode?: ProviderOperationCode
  lastTestStatus?: ProviderTestStatus
  lastTestedAt?: number
  lastTestModel?: string
  lastTestMessage?: string
  lastTestCode?: ProviderOperationCode
  lastModelTestCapabilityChecks?: ProviderModelTestCapabilityCheck[]
  /** Provider-owned persisted data. Validate through the Providers module before use. */
  usageQueryConfiguration?: unknown
  modelParameterOverrides?: ProviderModelParameterConfiguration
  modelDeploymentOverrides?: ProviderModelDeploymentConfiguration
  modelDeploymentObservations?: ProviderModelDeploymentObservations
}

export interface ModelDeploymentValues {
  contextWindow?: number
  maxOutputTokens?: number
  maxTemperature?: number
  supportsVision?: boolean
  supportsFiles?: boolean
  supportsTools?: boolean
  supportsStreaming?: boolean
  preferredEndpoint?: 'chat-completions' | 'responses'
  reasoningMode?: ModelReasoningMode
  reasoningEfforts?: ReasoningEffort[]
  supportedParameters?: string[]
}

export type ModelDeploymentField = keyof ModelDeploymentValues
export interface ModelFieldEvidence {
  source: 'catalog' | 'provider' | 'manual' | 'observed' | 'inferred' | 'unknown' | 'models.dev'
  verifiedAt?: string
  sourceUrl?: string
}

export interface ProviderModelDeploymentConfiguration {
  schema: 'islemind.provider-model-deployments.v1'
  /** Actual request model IDs, independent of display aliases. */
  models: Record<string, ModelDeploymentValues>
}

export interface ProviderModelDeploymentObservation {
  contextWindow?: number
  maxOutputTokens?: number
  observedAt: number
  upstreamProviderId?: string
  credentialGroupId?: string
}

export type ProviderModelDeploymentObservations = {
  schema: 'islemind.provider-model-observations.v1'
  models: Record<string, ProviderModelDeploymentObservation>
} | {
  schema: 'islemind.provider-model-observations.v2'
  models: Record<string, ProviderModelDeploymentObservation[]>
}

export type ProviderModelConfigurationContext = Pick<AIProvider,
  'modelConfigs' | 'modelDeploymentOverrides' | 'modelDeploymentObservations'>
  & Partial<Pick<AIProvider, 'id' | 'apiKey' | 'apiKeySource' | 'credentialGroups' | 'baseUrl' | 'credentialMode' | 'tokenPlanRegion' | 'wireProtocol'>>

export interface ProviderModelParameterConfiguration {
  schema: 'islemind.provider-model-parameters.v1'
  models: Record<string, {
    temperature?: number
    topP?: number
    topK?: number
    maxTokens?: number
  }>
}
