import type { AIModel, AIProvider, ProviderPresetId } from '@/types/providerContracts'
import { modelFieldIsDeploymentDeclared } from '@/types/modelDeployment'
import { isAzureOpenAIProvider, isAzureOpenAIV1Provider } from './providerAzureRouting'
import {
  getBedrockRuntimeSupportIssue,
  isAwsBedrockProvider,
  isBedrockMantleProvider,
  isBedrockRuntimeProvider,
} from './providerAwsBedrockRouting'
import {
  explainProviderCompatibilityCapabilityStatus,
  getProviderCompatibilityEvidenceForProvider,
  providerCompatibilityCapabilityCanBeSentForProvider,
  resolveProviderCompatibilityCapabilitySendPolicy,
  resolveProviderCompatibilityCapabilityStatus,
  type ProviderCompatibilityBehavior,
  type ProviderCompatibilityCapabilityStatus,
  type ProviderCompatibilityEvidenceId,
} from './providerCompatibilityCatalog'
import {
  isVertexAIOpenAICompatibleProvider,
  isVertexAIProvider,
} from './providerHostedBoundaryPolicy'
import { isPerplexityProvider } from './providerIdentityPolicy'
import {
  explainProviderBuiltinToolBlockReason,
  resolveOpenAIResponsesWebSearchToolPolicy,
} from './providerNativeSearch'

export type ProviderHostingProfile =
  | 'official'
  | 'aggregator'
  | 'relay'
  | 'local-runtime'
  | 'cloud-hosted'

export type ProviderSupportLevel =
  | 'full'
  | 'partial'
  | 'planned'
  | 'unsupported'

export type ProviderCapabilityArea =
  | 'response'
  | 'streaming'
  | 'modelCatalog'
  | 'contextLimit'
  | 'systemPromptPolicy'
  | 'safetyPolicy'
  | 'errors'
  | 'rateLimits'
  | 'deprecation'
  | 'citations'
  | 'vision'
  | 'files'
  | 'audio'
  | 'nativeSearch'
  | 'reasoning'
  | 'embeddings'
  | 'rerank'
  | 'routingTopology'
  | 'protocol'
  | 'transport'
  | 'remoteCompact'
  | 'cache'
  | 'retryPolicy'
  | 'tools'
  | 'structuredOutput'
  | 'multimodal'
  | 'complexChain'

export interface ProviderCapabilityStatus {
  area: ProviderCapabilityArea
  level: ProviderSupportLevel
  reason: string
  contractStatus?: ProviderCompatibilityCapabilityStatus
}

export interface ProviderCapabilityMatrix {
  hostingProfile: ProviderHostingProfile
  providerFamily: string
  summaryLevel: ProviderSupportLevel
  statuses: ProviderCapabilityStatus[]
}

export type ProviderModelCapabilityKey =
  | 'chat'
  | 'streaming'
  | 'tools'
  | 'vision'
  | 'files'
  | 'reasoning'
  | 'responseFormat'
  | 'responsesApi'
  | 'nativeSearch'

export type ProviderModelCapabilityEvidenceStatus =
  | 'verified'
  | 'inferred'
  | 'manual'
  | 'unsupported'

export type ProviderModelCapabilityEvidenceSource =
  | 'provider-test'
  | 'remote-model-metadata'
  | 'model-catalog'
  | 'provider-contract'
  | 'manual-declaration'
  | 'protocol-default'
  | 'unsupported-contract'
  | 'model-metadata'

export interface ProviderModelCapabilityStatus {
  capability: ProviderModelCapabilityKey
  status: ProviderModelCapabilityEvidenceStatus
  source: ProviderModelCapabilityEvidenceSource
  reason: string
}

export interface ProviderModelCapabilityMatrix {
  providerId: string
  modelId: string
  resolvedModelId?: string
  capabilities: ProviderModelCapabilityStatus[]
}

export interface ProviderModelCapabilityProviderSummary {
  providerId: string
  modelIds: string[]
  modelCount: number
  statusCounts: Record<ProviderModelCapabilityEvidenceStatus, number>
  capabilityStatusCounts: Record<ProviderModelCapabilityKey, Record<ProviderModelCapabilityEvidenceStatus, number>>
  sendableAdvancedCapabilities: ProviderModelCapabilityKey[]
  unsupportedAdvancedCapabilities: ProviderModelCapabilityKey[]
}

export type ProviderCapabilityMatrixHostedOperation = 'chat' | 'modelList' | 'remoteCompact' | 'tools'

export interface ProviderCapabilityMatrixHostedIssue {
  message: string
}

export interface ProviderCapabilityMatrixNativeToolSupport {
  supported: boolean
  reason: string
}

export interface ProviderCapabilityMatrixPolicyDependencies {
  getModelConfig(modelId: string, providerType?: AIProvider['type'], modelConfigs?: AIModel[] | AIProvider): AIModel
  getProviderPreset(presetId: ProviderPresetId | undefined): { id: ProviderPresetId }
  getHostedProviderSupportIssue(
    provider: AIProvider,
    operation: ProviderCapabilityMatrixHostedOperation,
  ): ProviderCapabilityMatrixHostedIssue | null
  isAwsBedrockHostedProvider(provider: AIProvider): boolean
  isHostedProviderGap(provider: AIProvider): boolean
  providerSupportsFileInput(provider: AIProvider, modelConfig: AIModel): boolean
  providerSupportsVisionInput(provider: AIProvider, modelConfig: AIModel): boolean
  resolveProviderNativeToolSupport(provider: AIProvider, modelConfig: AIModel): ProviderCapabilityMatrixNativeToolSupport
  providerSupportsReasoning(provider: AIProvider, modelId: string): boolean
  resolveProviderModelAlias(provider: AIProvider, modelId: string): string
}

export interface ProviderCapabilityMatrixPolicy {
  buildProviderCapabilityMatrix(provider: AIProvider): ProviderCapabilityMatrix
  buildProviderModelCapabilityMatrix(provider: AIProvider, modelId: string): ProviderModelCapabilityMatrix
  getProviderModelCapabilityModelIds(provider: AIProvider): string[]
  summarizeProviderModelCapabilityProvider(
    provider: AIProvider,
    modelIds?: string[],
  ): ProviderModelCapabilityProviderSummary
  getProviderModelCapabilityStatus(
    provider: AIProvider,
    modelId: string,
    capability: ProviderModelCapabilityKey,
  ): ProviderModelCapabilityStatus | undefined
  providerModelCapabilityCanBeSent(
    provider: AIProvider,
    modelId: string,
    capability: ProviderModelCapabilityKey,
  ): boolean
  summarizeProviderCapabilityMatrix(matrix: ProviderCapabilityMatrix): string
  summarizeProviderCapabilityMatrixDetails(
    provider: AIProvider,
    matrix?: ProviderCapabilityMatrix,
    limit?: number,
  ): string
  describeProviderCapabilityStatus(
    matrix: ProviderCapabilityMatrix,
    area: ProviderCapabilityArea,
  ): string | undefined
  buildProviderCoverageBuckets(providers: AIProvider[]): Record<ProviderHostingProfile, number>
  providerNeedsHostedCompatibilityWork(provider: AIProvider): boolean
  providerSuppressesGenericModelList(provider: AIProvider): boolean
}

export const PROVIDER_MODEL_CAPABILITY_KEYS: ProviderModelCapabilityKey[] = [
  'chat',
  'streaming',
  'tools',
  'vision',
  'files',
  'reasoning',
  'responseFormat',
  'responsesApi',
  'nativeSearch',
]

const ADVANCED_PROVIDER_MODEL_CAPABILITY_KEYS: ProviderModelCapabilityKey[] = PROVIDER_MODEL_CAPABILITY_KEYS
  .filter((capability) => capability !== 'chat' && capability !== 'streaming')

export function createProviderCapabilityMatrixPolicy(
  dependencies: ProviderCapabilityMatrixPolicyDependencies,
): ProviderCapabilityMatrixPolicy {
function buildProviderCapabilityMatrix(provider: AIProvider): ProviderCapabilityMatrix {
  const preset = dependencies.getProviderPreset(provider.presetId ?? provider.detectedPresetId)
  const family = provider.presetId ?? provider.detectedPresetId ?? preset.id
  const hostingProfile = inferHostingProfile(provider)
  const statuses: ProviderCapabilityStatus[] = [
    buildResponseStatus(provider, hostingProfile),
    buildStreamingStatus(provider),
    buildModelCatalogStatus(provider, hostingProfile),
    buildContextLimitStatus(provider),
    buildSystemPromptPolicyStatus(provider),
    buildSafetyPolicyStatus(provider),
    buildErrorStatus(provider),
    buildRateLimitStatus(provider),
    buildDeprecationStatus(provider),
    buildCitationStatus(provider),
    buildVisionStatus(provider),
    buildFileStatus(provider),
    buildAudioStatus(provider),
    buildNativeSearchStatus(provider),
    buildReasoningStatus(provider),
    buildEmbeddingStatus(provider),
    buildRerankStatus(provider),
    buildRoutingTopologyStatus(provider, hostingProfile),
    buildProtocolStatus(provider, hostingProfile),
    buildTransportStatus(provider, hostingProfile),
    buildRemoteCompactStatus(provider, hostingProfile),
    buildCacheStatus(provider, hostingProfile),
    buildRetryPolicyStatus(provider),
    buildToolStatus(provider, hostingProfile),
    buildStructuredOutputStatus(provider, hostingProfile),
    buildMultimodalStatus(provider),
    buildComplexChainStatus(provider, hostingProfile),
  ]
  return {
    hostingProfile,
    providerFamily: family,
    summaryLevel: summarizeSupportLevel(statuses),
    statuses,
  }
}

function buildProviderModelCapabilityMatrix(provider: AIProvider, modelId: string): ProviderModelCapabilityMatrix {
  const resolvedModelId = dependencies.resolveProviderModelAlias(provider, modelId)
  const modelConfig = dependencies.getModelConfig(resolvedModelId, provider.type, provider)
  return {
    providerId: provider.id,
    modelId,
    ...(sameModelId(modelId, resolvedModelId) ? {} : { resolvedModelId }),
    capabilities: [
      buildModelChatCapability(provider, modelConfig),
      buildModelStreamingCapability(provider, modelConfig),
      buildModelToolsCapability(provider, modelConfig),
      buildModelVisionCapability(provider, modelConfig),
      buildModelFilesCapability(provider, modelConfig),
      buildModelReasoningCapability(provider, modelConfig),
      buildModelResponseFormatCapability(provider, modelConfig),
      buildModelResponsesApiCapability(provider, modelConfig),
      buildModelNativeSearchCapability(provider, modelConfig),
    ],
  }
}

function getProviderModelCapabilityModelIds(provider: AIProvider): string[] {
  return providerKnownModelIds(provider)
}

function summarizeProviderModelCapabilityProvider(
  provider: AIProvider,
  modelIds = providerKnownModelIds(provider),
): ProviderModelCapabilityProviderSummary {
  const knownModelIds = normalizeModelIdList(modelIds)
  const statusCounts = emptyProviderModelCapabilityStatusCounts()
  const capabilityStatusCounts = Object.fromEntries(
    PROVIDER_MODEL_CAPABILITY_KEYS.map((capability) => [capability, emptyProviderModelCapabilityStatusCounts()]),
  ) as Record<ProviderModelCapabilityKey, Record<ProviderModelCapabilityEvidenceStatus, number>>

  for (const modelId of knownModelIds) {
    for (const status of buildProviderModelCapabilityMatrix(provider, modelId).capabilities) {
      statusCounts[status.status] += 1
      capabilityStatusCounts[status.capability][status.status] += 1
    }
  }

  return {
    providerId: provider.id,
    modelIds: knownModelIds,
    modelCount: knownModelIds.length,
    statusCounts,
    capabilityStatusCounts,
    sendableAdvancedCapabilities: ADVANCED_PROVIDER_MODEL_CAPABILITY_KEYS
      .filter((capability) => capabilityStatusCounts[capability].verified + capabilityStatusCounts[capability].manual > 0),
    unsupportedAdvancedCapabilities: ADVANCED_PROVIDER_MODEL_CAPABILITY_KEYS
      .filter((capability) => knownModelIds.length > 0 && capabilityStatusCounts[capability].unsupported === knownModelIds.length),
  }
}

function getProviderModelCapabilityStatus(
  provider: AIProvider,
  modelId: string,
  capability: ProviderModelCapabilityKey,
): ProviderModelCapabilityStatus | undefined {
  return buildProviderModelCapabilityMatrix(provider, modelId)
    .capabilities
    .find((item) => item.capability === capability)
}

function providerModelCapabilityCanBeSent(
  provider: AIProvider,
  modelId: string,
  capability: ProviderModelCapabilityKey,
): boolean {
  const status = getProviderModelCapabilityStatus(provider, modelId, capability)?.status
  if (!status || status === 'unsupported') return false
  if (capability === 'chat' || capability === 'streaming') return true
  return status === 'verified' || status === 'manual'
}

function inferHostingProfile(provider: AIProvider): ProviderHostingProfile {
  const presetId = provider.presetId ?? provider.detectedPresetId
  const text = [provider.id, provider.name, provider.baseUrl, presetId].filter(Boolean).join(' ').toLowerCase()
  if (isAzureOpenAIProvider(provider)) return 'cloud-hosted'
  if (dependencies.isAwsBedrockHostedProvider(provider) || isVertexAIProvider(provider)) return 'cloud-hosted'
  if (presetId === 'custom-endpoint') return 'relay'
  if (provider.type === 'openai' || provider.type === 'anthropic' || provider.type === 'google' || provider.type === 'xiaomi-mimo') return 'official'
  if (['openrouter', 'newapi', 'sub2api'].includes(presetId ?? '')) return 'aggregator'
  if (['ollama', 'lm-studio', 'localai', 'vllm', 'sglang'].includes(presetId ?? '')) return 'local-runtime'
  if (/azure\.com|openai\.azure\.com|bedrock|amazonaws\.com|vertexai|aiplatform\.googleapis\.com|generativelanguage\.googleapis\.com\/v1beta\/projects\//.test(text)) return 'cloud-hosted'
  return 'relay'
}

function buildResponseStatus(provider: AIProvider, hostingProfile: ProviderHostingProfile): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'chat')
  if (hostingProfile === 'cloud-hosted' && isAzureOpenAIV1Provider(provider)) {
    return { area: 'response', level: 'full', contractStatus, reason: 'Azure OpenAI v1 chat and Responses paths are routed through the /openai/v1 namespace with Azure API-key auth' }
  }
  if (hostingProfile === 'cloud-hosted' && isVertexAIOpenAICompatibleProvider(provider)) {
    return { area: 'response', level: 'partial', contractStatus, reason: 'Vertex AI OpenAI-compatible chat routes through the hosted /endpoints/openapi namespace with Google Cloud access-token auth' }
  }
  if (hostingProfile === 'cloud-hosted' && isBedrockMantleProvider(provider)) {
    return { area: 'response', level: 'partial', contractStatus, reason: 'AWS Bedrock Mantle uses the OpenAI-compatible /v1 chat endpoint with Bedrock API-key bearer auth; Responses remains unclaimed until current AWS docs or live smoke prove it' }
  }
  if (hostingProfile === 'cloud-hosted' && isBedrockRuntimeProvider(provider) && !getBedrockRuntimeSupportIssue(provider)) {
    return { area: 'response', level: 'partial', contractStatus, reason: 'AWS Bedrock Runtime InvokeModel request preparation and SigV4 signing are available for non-streaming Anthropic-style chat; streaming and Converse remain planned' }
  }
  const hostedIssue = hostingProfile === 'cloud-hosted' ? dependencies.getHostedProviderSupportIssue(provider, 'chat') : null
  if (hostedIssue) {
    return { area: 'response', level: 'planned', contractStatus, reason: hostedIssue.message }
  }
  return { area: 'response', level: 'full', contractStatus, reason: 'chat request path is available through the current provider runtime' }
}

function buildStreamingStatus(provider: AIProvider): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'streaming')
  if (provider.capabilities?.streaming === false) {
    return { area: 'streaming', level: 'partial', contractStatus, reason: 'provider configuration disables streaming; runtime falls back to non-streaming requests even when the provider contract has streaming evidence' }
  }
  const nonStreamingModels = providerKnownModelIds(provider)
    .filter((modelId) => dependencies.getModelConfig(modelId, provider.type, provider).supportsStreaming === false)
  if (nonStreamingModels.length) {
    return { area: 'streaming', level: 'partial', contractStatus, reason: `streaming is contract-aware, but ${nonStreamingModels.slice(0, 3).join(', ')} ${nonStreamingModels.length === 1 ? 'is' : 'are'} model-cataloged as non-streaming so runtime and fallback use non-streaming requests for those models` }
  }
  if (contractStatus === 'supported') {
    return { area: 'streaming', level: 'full', contractStatus, reason: 'provider streaming is contract-backed and still narrowed by model catalog metadata before requests are sent' }
  }
  if (contractStatus === 'requiresLiveKey') {
    return { area: 'streaming', level: 'partial', contractStatus, reason: 'streaming is documented for this provider family, but live smoke is still required before streaming behavior is treated as verified' }
  }
  if (contractStatus === 'partial') {
    return { area: 'streaming', level: 'partial', contractStatus, reason: 'streaming stays partially verified; runtime can fall back to non-streaming requests when model or endpoint evidence is missing' }
  }
  return { area: 'streaming', level: 'partial', contractStatus, reason: 'streaming is unclaimed by the provider contract; runtime should avoid provider-specific streaming assumptions and keep non-streaming fallback available' }
}

function providerKnownModelIds(provider: AIProvider): string[] {
  return normalizeModelIdList([
    ...provider.models,
    ...(provider.manualModels ?? []),
    ...(provider.modelConfigs ?? []).map((model) => model.id),
    ...(provider.modelAliases ?? []).map((alias) => alias.model),
  ])
}

function normalizeModelIdList(modelIds: string[]): string[] {
  return Array.from(new Set(modelIds.map((model) => model.trim()).filter(Boolean)))
}

function emptyProviderModelCapabilityStatusCounts(): Record<ProviderModelCapabilityEvidenceStatus, number> {
  return {
    verified: 0,
    inferred: 0,
    manual: 0,
    unsupported: 0,
  }
}

function buildModelChatCapability(provider: AIProvider, modelConfig: AIModel): ProviderModelCapabilityStatus {
  if (modelConfig.chatCompatible === false) {
    return modelCapability('chat', 'unsupported', 'model-metadata', 'model metadata marks this model as non-chat-compatible')
  }
  if (providerModelWasTested(provider, modelConfig.id)) {
    return modelCapability('chat', 'verified', 'provider-test', 'the provider test succeeded with this model')
  }
  if (modelConfig.source === 'remote') {
    return modelCapability('chat', 'verified', 'remote-model-metadata', 'remote model metadata lists this model for the provider')
  }
  if (modelHasNonRelayCatalogEvidence(provider, modelConfig)) {
    return modelCapability('chat', 'verified', 'model-catalog', 'model catalog metadata covers this non-relay provider/model pair')
  }
  if (modelWasManuallyDeclared(provider, modelConfig.id)) {
    return modelCapability('chat', 'manual', 'manual-declaration', 'the model id is manually declared for this provider')
  }
  return modelCapability('chat', 'inferred', 'protocol-default', 'basic chat is inferred from the provider protocol and remains validated by runtime fallback')
}

function buildModelStreamingCapability(provider: AIProvider, modelConfig: AIModel): ProviderModelCapabilityStatus {
  if (provider.capabilities?.streaming === false || modelConfig.supportsStreaming === false) {
    return modelCapability('streaming', 'unsupported', 'model-metadata', 'provider or model metadata disables streaming for this model')
  }
  if (modelConfig.supportsStreaming === true && modelConfig.fieldEvidence?.supportsStreaming?.source === 'manual') {
    return modelCapability('streaming', 'manual', 'manual-declaration', 'streaming is explicitly configured for this deployment')
  }
  if (modelConfig.supportsStreaming === true && modelFieldIsDeploymentDeclared(modelConfig, 'supportsStreaming')) {
    return modelCapability('streaming', 'verified', 'remote-model-metadata', 'remote model metadata declares streaming')
  }
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'streaming')
  if (contractStatus === 'supported' && modelHasNonRelayCatalogEvidence(provider, modelConfig)) {
    return modelCapability('streaming', 'verified', 'provider-contract', 'provider contract supports streaming and model catalog metadata does not disable it')
  }
  return modelCapability('streaming', 'inferred', 'protocol-default', 'streaming is inferred from the compatible chat protocol unless provider/model metadata disables it')
}

function buildModelToolsCapability(provider: AIProvider, modelConfig: AIModel): ProviderModelCapabilityStatus {
  const decision = dependencies.resolveProviderNativeToolSupport(provider, modelConfig)
  if (!decision.supported) {
    return modelCapability('tools', 'unsupported', decision.reason === 'blocked_model_tools_disabled' ? 'model-metadata' : 'unsupported-contract', `provider-native tools are blocked: ${decision.reason}`)
  }
  if (modelConfig.fieldEvidence?.supportsTools?.source === 'manual') {
    return modelCapability('tools', 'manual', 'manual-declaration', 'tool support is explicitly configured for this deployment')
  }
  if (provider.capabilities?.nativeTools === true && providerUsesProtocolReferenceEvidence(provider) && modelConfig.source !== 'remote') {
    return modelCapability('tools', 'manual', 'manual-declaration', 'provider-native tools are enabled by an explicit relay capability declaration')
  }
  if (modelFieldIsDeploymentDeclared(modelConfig, 'supportsTools') && modelConfig.supportsTools === true) {
    return modelCapability('tools', 'verified', 'remote-model-metadata', 'remote model metadata declares tool support')
  }
  if (modelHasNonRelayCatalogEvidence(provider, modelConfig)) {
    return modelCapability('tools', 'verified', 'provider-contract', 'provider contract and model catalog allow native tool declarations')
  }
  if (provider.capabilities?.nativeTools === true) {
    return modelCapability('tools', 'manual', 'manual-declaration', 'provider-native tools are enabled by explicit provider configuration')
  }
  return modelCapability('tools', 'inferred', 'provider-contract', 'provider contract allows native tools, but model-level metadata is not explicit')
}

function buildModelVisionCapability(provider: AIProvider, modelConfig: AIModel): ProviderModelCapabilityStatus {
  if (!dependencies.providerSupportsVisionInput(provider, modelConfig)) {
    return modelCapability('vision', 'unsupported', unsupportedInputCapabilitySource(provider, modelConfig, 'vision'), 'vision input is not allowed by provider contract, explicit declarations, or model metadata')
  }
  if (modelConfig.fieldEvidence?.supportsVision?.source === 'manual') {
    return modelCapability('vision', 'manual', 'manual-declaration', 'image input is explicitly configured for this deployment')
  }
  if (provider.capabilities?.vision === true && providerUsesProtocolReferenceEvidence(provider) && modelConfig.source !== 'remote') {
    return modelCapability('vision', 'manual', 'manual-declaration', 'vision is enabled by an explicit relay capability declaration')
  }
  if (modelFieldIsDeploymentDeclared(modelConfig, 'supportsVision') && modelConfig.supportsVision === true) {
    return modelCapability('vision', 'verified', 'remote-model-metadata', 'remote model metadata declares vision support')
  }
  if (modelHasNonRelayCatalogEvidence(provider, modelConfig) && modelConfig.supportsVision === true) {
    return modelCapability('vision', 'verified', 'model-catalog', 'model catalog metadata declares vision support for this provider/model pair')
  }
  if (provider.capabilities?.vision === true) {
    return modelCapability('vision', 'manual', 'manual-declaration', 'vision is enabled by explicit provider configuration')
  }
  return modelCapability('vision', 'inferred', 'provider-contract', 'vision is allowed by provider contract, but model-level metadata is not explicit')
}

function buildModelFilesCapability(provider: AIProvider, modelConfig: AIModel): ProviderModelCapabilityStatus {
  if (!dependencies.providerSupportsFileInput(provider, modelConfig)) {
    return modelCapability('files', 'unsupported', unsupportedInputCapabilitySource(provider, modelConfig, 'files'), 'file input is not allowed by provider contract, explicit declarations, or model metadata')
  }
  if (modelConfig.fieldEvidence?.supportsFiles?.source === 'manual') {
    return modelCapability('files', 'manual', 'manual-declaration', 'file input is explicitly configured for this deployment')
  }
  if (provider.capabilities?.files === true && providerUsesProtocolReferenceEvidence(provider) && modelConfig.source !== 'remote') {
    return modelCapability('files', 'manual', 'manual-declaration', 'file input is enabled by an explicit relay capability declaration')
  }
  if (modelFieldIsDeploymentDeclared(modelConfig, 'supportsFiles') && modelConfig.supportsFiles === true) {
    return modelCapability('files', 'verified', 'remote-model-metadata', 'remote model metadata declares file input support')
  }
  if (modelHasNonRelayCatalogEvidence(provider, modelConfig) && modelConfig.supportsFiles === true) {
    return modelCapability('files', 'verified', 'model-catalog', 'model catalog metadata declares file support for this provider/model pair')
  }
  if (provider.capabilities?.files === true) {
    return modelCapability('files', 'manual', 'manual-declaration', 'file input is enabled by explicit provider configuration')
  }
  return modelCapability('files', 'inferred', 'provider-contract', 'file input is allowed by provider contract, but model-level metadata is not explicit')
}

function buildModelReasoningCapability(provider: AIProvider, modelConfig: AIModel): ProviderModelCapabilityStatus {
  if (!dependencies.providerSupportsReasoning(provider, modelConfig.id)) {
    return modelCapability('reasoning', 'unsupported', providerCompatibilityCapabilityCanBeSentForProvider(provider, 'reasoning', provider.capabilities?.reasoningEffort === true) ? 'model-metadata' : 'unsupported-contract', 'reasoning controls are not allowed by provider contract, explicit declarations, or model metadata')
  }
  if (modelConfig.fieldEvidence?.reasoningMode?.source === 'manual' || modelConfig.fieldEvidence?.reasoningEfforts?.source === 'manual') {
    return modelCapability('reasoning', 'manual', 'manual-declaration', 'reasoning controls are explicitly configured for this deployment')
  }
  if (provider.capabilities?.reasoningEffort === true && providerUsesProtocolReferenceEvidence(provider) && modelConfig.source !== 'remote') {
    return modelCapability('reasoning', 'manual', 'manual-declaration', 'reasoning controls are enabled by an explicit relay capability declaration')
  }
  if (modelFieldIsDeploymentDeclared(modelConfig, 'reasoningMode') && Boolean(modelConfig.reasoningMode || modelConfig.reasoningEfforts?.length)) {
    return modelCapability('reasoning', 'verified', 'remote-model-metadata', 'remote model metadata declares reasoning controls')
  }
  if (modelHasNonRelayCatalogEvidence(provider, modelConfig) && Boolean(modelConfig.reasoningMode || modelConfig.reasoningEfforts?.length)) {
    return modelCapability('reasoning', 'verified', 'model-catalog', 'model catalog metadata declares reasoning controls')
  }
  if (provider.capabilities?.reasoningEffort === true) {
    return modelCapability('reasoning', 'manual', 'manual-declaration', 'reasoning controls are enabled by explicit provider configuration')
  }
  return modelCapability('reasoning', 'inferred', 'provider-contract', 'reasoning is allowed by provider contract, but model-level controls are not explicit')
}

function buildModelResponseFormatCapability(provider: AIProvider, modelConfig: AIModel): ProviderModelCapabilityStatus {
  const modelDeclaresResponseFormat = modelSupportsResponseFormat(modelConfig)
  const allowed = providerCompatibilityCapabilityCanBeSentForProvider(provider, 'structuredOutput', modelDeclaresResponseFormat)
  if (!allowed) {
    return modelCapability('responseFormat', 'unsupported', 'unsupported-contract', 'response_format is not allowed until provider contract, remote metadata, or manual model metadata declares it')
  }
  if (modelDeclaresResponseFormat && modelConfig.fieldEvidence?.supportedParameters?.source === 'manual') {
    return modelCapability('responseFormat', 'manual', 'manual-declaration', 'request parameters are explicitly configured for this deployment')
  }
  if (modelConfig.source === 'remote' && modelDeclaresResponseFormat) {
    return modelCapability('responseFormat', 'verified', 'remote-model-metadata', 'remote model metadata declares response_format support')
  }
  if (modelOwnConfigWasDeclared(provider, modelConfig.id) && modelDeclaresResponseFormat && modelConfig.source !== 'remote') {
    return modelCapability('responseFormat', 'manual', 'manual-declaration', 'provider model metadata explicitly declares response_format support')
  }
  if (modelHasNonRelayCatalogEvidence(provider, modelConfig)) {
    return modelCapability('responseFormat', 'verified', 'provider-contract', 'provider contract maps structured-output request controls for this family')
  }
  return modelCapability('responseFormat', 'inferred', 'provider-contract', 'structured output is allowed, but model-level response_format metadata is not explicit')
}

function buildModelResponsesApiCapability(provider: AIProvider, modelConfig: AIModel): ProviderModelCapabilityStatus {
  const allowed = providerCompatibilityCapabilityCanBeSentForProvider(provider, 'responsesApi', provider.capabilities?.responsesApi === true)
  if (!allowed) {
    return modelCapability('responsesApi', 'unsupported', 'unsupported-contract', 'Responses API routing is not allowed for this provider/model without contract or explicit provider evidence')
  }
  if (modelConfig.preferredEndpoint === 'responses' && modelConfig.source === 'remote') {
    return modelCapability('responsesApi', 'verified', 'remote-model-metadata', 'remote model metadata selects Responses routing')
  }
  if (modelConfig.preferredEndpoint === 'responses' && modelHasNonRelayCatalogEvidence(provider, modelConfig)) {
    return modelCapability('responsesApi', 'verified', 'model-catalog', 'model catalog metadata selects Responses routing')
  }
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'responsesApi')
  if (contractStatus === 'supported' && !providerUsesProtocolReferenceEvidence(provider)) {
    return modelCapability('responsesApi', 'verified', 'provider-contract', 'provider contract supports Responses API routing')
  }
  if (provider.capabilities?.responsesApi === true) {
    return modelCapability('responsesApi', 'manual', 'manual-declaration', 'Responses API routing is enabled by explicit provider configuration')
  }
  return modelCapability('responsesApi', 'inferred', 'provider-contract', 'Responses API routing is allowed, but model-level endpoint preference is not explicit')
}

function buildModelNativeSearchCapability(provider: AIProvider, modelConfig: AIModel): ProviderModelCapabilityStatus {
  const modelDeclaresNativeSearch = modelSupportsNativeSearch(modelConfig)
  const explicitDeclaration = provider.capabilities?.nativeSearch === true || modelDeclaresNativeSearch
  const allowed = providerCompatibilityCapabilityCanBeSentForProvider(provider, 'nativeSearch', explicitDeclaration)
  if (!allowed) {
    return modelCapability('nativeSearch', 'unsupported', 'unsupported-contract', 'provider-native search is not allowed until provider contract, remote metadata, or manual capability declaration proves it')
  }
  const openAIResponsesSearchPolicy = nativeSearchWouldUseOpenAIResponsesBuiltinTool(provider, modelConfig)
    ? resolveOpenAIResponsesWebSearchToolPolicy(provider, modelConfig.id)
    : undefined
  if (openAIResponsesSearchPolicy && !openAIResponsesSearchPolicy.allowed && openAIResponsesSearchPolicy.reason) {
    return modelCapability('nativeSearch', 'unsupported', 'unsupported-contract', explainProviderBuiltinToolBlockReason(openAIResponsesSearchPolicy.reason))
  }
  if (modelConfig.source === 'remote' && modelDeclaresNativeSearch) {
    return modelCapability('nativeSearch', 'verified', 'remote-model-metadata', 'remote model metadata declares provider-native search support')
  }
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'nativeSearch')
  if (modelHasNonRelayCatalogEvidence(provider, modelConfig) && (modelDeclaresNativeSearch || contractStatus === 'supported')) {
    return modelCapability('nativeSearch', 'verified', modelDeclaresNativeSearch ? 'model-catalog' : 'provider-contract', 'provider-native search is backed by provider contract and model catalog evidence')
  }
  if (provider.capabilities?.nativeSearch === true) {
    return modelCapability('nativeSearch', 'manual', 'manual-declaration', 'provider-native search is enabled by explicit provider configuration')
  }
  return modelCapability('nativeSearch', 'inferred', 'provider-contract', 'provider-native search is allowed by the provider contract, but model-level search metadata is not explicit')
}

function modelCapability(
  capability: ProviderModelCapabilityKey,
  status: ProviderModelCapabilityEvidenceStatus,
  source: ProviderModelCapabilityEvidenceSource,
  reason: string,
): ProviderModelCapabilityStatus {
  return { capability, status, source, reason }
}

function providerUsesProtocolReferenceEvidence(provider: AIProvider): boolean {
  return getProviderCompatibilityEvidenceForProvider(provider).auditState === 'protocol-reference'
}

function providerModelWasTested(provider: AIProvider, modelId: string): boolean {
  const testedModel = provider.lastTestModel ? dependencies.resolveProviderModelAlias(provider, provider.lastTestModel) : undefined
  return provider.lastTestStatus === 'ok' && sameModelId(testedModel, modelId)
}

function modelWasManuallyDeclared(provider: AIProvider, modelId: string): boolean {
  return (provider.manualModels ?? []).some((item) => sameModelId(item, modelId)) ||
    (providerUsesProtocolReferenceEvidence(provider) && provider.models.some((item) => sameModelId(item, modelId)))
}

function modelOwnConfigWasDeclared(provider: AIProvider, modelId: string): boolean {
  return (provider.modelConfigs ?? []).some((item) => sameModelId(item.id, modelId))
}

function modelHasNonRelayCatalogEvidence(provider: AIProvider, modelConfig: AIModel): boolean {
  if (providerUsesProtocolReferenceEvidence(provider)) return false
  return modelConfig.source === 'built-in' || Boolean(modelConfig.sourceUrl || modelConfig.verifiedAt)
}

function modelSupportsResponseFormat(modelConfig: AIModel): boolean {
  return modelConfig.supportedParameters?.some((item) => [
    'response_format',
    'structured_outputs',
    'json_schema',
    'text.format',
  ].includes(item.toLowerCase())) === true
}

function modelSupportsNativeSearch(modelConfig: AIModel): boolean {
  return modelConfig.supportedParameters?.some((item) => [
    'native_search',
    'web_search',
    'web_search_preview',
    'web_search_options',
    'search_parameters',
  ].includes(item.toLowerCase())) === true
}

function nativeSearchWouldUseOpenAIResponsesBuiltinTool(provider: AIProvider, modelConfig: AIModel): boolean {
  if (provider.type !== 'openai-compatible') return false
  if (provider.wireProtocol === 'anthropic-compatible') return false
  return provider.capabilities?.responsesApi === true || modelConfig.preferredEndpoint === 'responses'
}

function unsupportedInputCapabilitySource(
  provider: AIProvider,
  modelConfig: AIModel,
  capability: 'vision' | 'files',
): ProviderModelCapabilityEvidenceSource {
  if (modelConfig[capability === 'vision' ? 'supportsVision' : 'supportsFiles'] === false) return 'model-metadata'
  return providerCompatibilityCapabilityCanBeSentForProvider(provider, capability, provider.capabilities?.[capability] === true) ? 'model-metadata' : 'unsupported-contract'
}

function sameModelId(left: string | undefined, right: string | undefined): boolean {
  return Boolean(left && right && left.trim().toLowerCase() === right.trim().toLowerCase())
}

function buildModelCatalogStatus(provider: AIProvider, hostingProfile: ProviderHostingProfile): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'modelList')
  if (provider.capabilities?.modelList === false) {
    return { area: 'modelCatalog', level: 'partial', contractStatus, reason: 'generic model-list sync is intentionally disabled for this provider shape' }
  }
  if (hostingProfile === 'cloud-hosted' && isAzureOpenAIV1Provider(provider)) {
    return { area: 'modelCatalog', level: 'partial', contractStatus, reason: 'Azure OpenAI v1 model-list routing is available, but deployment and model availability can still be resource-specific' }
  }
  if (hostingProfile === 'cloud-hosted' && isVertexAIOpenAICompatibleProvider(provider)) {
    return { area: 'modelCatalog', level: 'partial', contractStatus, reason: 'Vertex AI OpenAI-compatible automatic model-list routing is not claimed by the current contract; keep model ids manual until Google Cloud docs or live smoke prove /models support' }
  }
  if (hostingProfile === 'cloud-hosted' && isBedrockMantleProvider(provider)) {
    return { area: 'modelCatalog', level: 'partial', contractStatus, reason: 'AWS Bedrock Mantle model-list routing is available through /v1/models, but region, model access, and Bedrock API key scope still apply' }
  }
  const hostedIssue = hostingProfile === 'cloud-hosted' ? dependencies.getHostedProviderSupportIssue(provider, 'modelList') : null
  if (hostedIssue) {
    return { area: 'modelCatalog', level: 'planned', contractStatus, reason: hostedIssue.message }
  }
  const modelListAllowed = providerCompatibilityCapabilityCanBeSentForProvider(provider, 'modelList', provider.capabilities?.modelList === true)
  if (!modelListAllowed) {
    return { area: 'modelCatalog', level: 'partial', contractStatus, reason: 'model-list sync remains manual until the provider compatibility contract or explicit protocol-reference declaration allows /models requests' }
  }
  if (contractStatus !== 'supported') {
    return { area: 'modelCatalog', level: 'partial', contractStatus, reason: 'model-list sync is explicitly allowed for this provider, but compatibility evidence is not conformance-ready yet' }
  }
  return { area: 'modelCatalog', level: 'full', contractStatus, reason: 'provider can use the current model discovery and alias lifecycle flow' }
}

function buildContextLimitStatus(provider: AIProvider): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'contextLimit')
  if (contractStatus === 'supported') {
    return { area: 'contextLimit', level: 'full', contractStatus, reason: 'provider context and output limits flow through model catalog metadata and provider conformance clamps before requests are sent' }
  }
  if (contractStatus === 'requiresLiveKey') {
    return { area: 'contextLimit', level: 'partial', contractStatus, reason: 'context-limit policy exists, but this provider family still needs live smoke before limits can be treated as verified' }
  }
  if (contractStatus === 'partial') {
    return { area: 'contextLimit', level: 'partial', contractStatus, reason: 'context-limit policy uses configured or discovered model metadata; provider-specific limits remain partial until endpoint evidence is verified' }
  }
  return { area: 'contextLimit', level: 'partial', contractStatus, reason: 'context-limit policy falls back to local model defaults until provider evidence proves limits' }
}

function buildSystemPromptPolicyStatus(provider: AIProvider): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'systemPromptPolicy')
  if (contractStatus === 'supported') {
    return { area: 'systemPromptPolicy', level: 'full', contractStatus, reason: 'system prompt is built once with provider-aware capability rules, counted in context budgeting, and emitted through the provider-specific request shape' }
  }
  if (contractStatus === 'requiresLiveKey') {
    return { area: 'systemPromptPolicy', level: 'partial', contractStatus, reason: 'system prompt policy is mapped in the shared runtime, but this provider family still needs live smoke to verify provider-specific instruction handling' }
  }
  if (contractStatus === 'partial') {
    return { area: 'systemPromptPolicy', level: 'partial', contractStatus, reason: 'system prompt policy uses the shared prompt builder and provider-specific request shapes; endpoint-specific instruction semantics remain partial until verified' }
  }
  return { area: 'systemPromptPolicy', level: 'partial', contractStatus, reason: 'system prompt policy falls back to generic prompt packing until provider evidence proves instruction semantics' }
}

function buildSafetyPolicyStatus(provider: AIProvider): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'safetyPolicy')
  if (contractStatus === 'supported') {
    return { area: 'safetyPolicy', level: 'full', contractStatus, reason: 'runtime applies provider-aware capability boundaries, conformance blockers, payload-policy checks, and non-retryable safety-refusal classification before fallback decisions' }
  }
  if (contractStatus === 'requiresLiveKey') {
    return { area: 'safetyPolicy', level: 'partial', contractStatus, reason: 'runtime safety guardrails are available, but this provider family still needs live smoke to verify provider-specific refusal and policy behavior' }
  }
  if (contractStatus === 'partial') {
    return { area: 'safetyPolicy', level: 'partial', contractStatus, reason: 'runtime safety guardrails are available through generic conformance and payload policy; provider-specific safety settings remain partially verified' }
  }
  return { area: 'safetyPolicy', level: 'partial', contractStatus, reason: 'runtime safety guardrails fall back to generic conformance and payload policy until provider evidence proves safety semantics' }
}

function buildErrorStatus(provider: AIProvider): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'errors')
  if (contractStatus === 'supported') {
    return { area: 'errors', level: 'full', contractStatus, reason: 'provider HTTP failures are normalized through shared status classification, safe error-detail extraction, chat error mapping, upstream.error logging, and fallback diagnostics' }
  }
  if (contractStatus === 'requiresLiveKey') {
    return { area: 'errors', level: 'partial', contractStatus, reason: 'generic provider error classification is available, but this provider family still needs live smoke to verify provider-specific error payloads' }
  }
  if (contractStatus === 'partial') {
    return { area: 'errors', level: 'partial', contractStatus, reason: 'generic provider error classification and safe detail extraction are available; provider-specific error shapes remain partially verified' }
  }
  return { area: 'errors', level: 'partial', contractStatus, reason: 'provider errors fall back to generic HTTP and message classification until provider evidence proves error payload semantics' }
}

function buildRateLimitStatus(provider: AIProvider): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'rateLimits')
  if (contractStatus === 'supported') {
    return { area: 'rateLimits', level: 'full', contractStatus, reason: '429 and documented rate-limit failures map to rate_limited, bounded retry/backoff, provider-health cooldown, circuit-breaker logging, and runtime fallback decisions' }
  }
  if (contractStatus === 'requiresLiveKey') {
    return { area: 'rateLimits', level: 'partial', contractStatus, reason: 'generic 429 and rate-limit handling is available, but this provider family still needs live smoke to verify quota, reset, and retry-after behavior' }
  }
  if (contractStatus === 'partial') {
    return { area: 'rateLimits', level: 'partial', contractStatus, reason: 'generic 429 and rate-limit text handling is available; provider-specific quota, reset, and retry-after semantics remain partially verified' }
  }
  return { area: 'rateLimits', level: 'partial', contractStatus, reason: 'rate-limit handling falls back to generic 429 detection and local cooldown until provider evidence proves rate-limit semantics' }
}

function buildDeprecationStatus(provider: AIProvider): ProviderCapabilityStatus {
  const evidence = getProviderCompatibilityEvidenceForProvider(provider)
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(evidence.id, 'deprecation')
  if (evidence.serviceLifecycle?.status === 'retired') {
    return { area: 'deprecation', level: 'full', contractStatus,
      reason: `service retired on ${evidence.serviceLifecycle.effectiveDate}; saved configuration is retained, official endpoint dispatch is blocked, and migration requires explicit provider selection. ${evidence.serviceLifecycle.sourceUrl}` }
  }
  if (evidence.serviceMigration) {
    return { area: 'deprecation', level: 'partial', contractStatus,
      reason: `service migration notice effective ${evidence.serviceMigration.effectiveDate}: ${evidence.serviceMigration.notes} ${evidence.serviceMigration.sourceUrl}` }
  }
  const deprecatedModels = providerKnownModelIds(provider)
    .map((modelId) => ({ modelId, config: dependencies.getModelConfig(modelId, provider.type, provider) }))
    .filter((item) => item.config.deprecated === true)
  if (deprecatedModels.length) {
    const examples = deprecatedModels
      .slice(0, 3)
      .map((item) => item.config.deprecatedReason ? `${item.modelId}: ${item.config.deprecatedReason}` : item.modelId)
      .join('; ')
    return { area: 'deprecation', level: 'partial', contractStatus, reason: `model catalog marks ${deprecatedModels.length} configured model(s) as deprecated; fallback rejects those models before retrying candidates. ${examples}` }
  }
  if (contractStatus === 'supported') {
    return { area: 'deprecation', level: 'full', contractStatus, reason: 'model deprecation state is contract-backed through model catalog metadata and fallback candidate rejection' }
  }
  if (contractStatus === 'requiresLiveKey') {
    return { area: 'deprecation', level: 'partial', contractStatus, reason: 'deprecation handling exists in the model catalog and fallback planner, but this provider family still needs live smoke or upstream model metadata to verify current model retirement state' }
  }
  if (contractStatus === 'partial') {
    return { area: 'deprecation', level: 'partial', contractStatus, reason: 'model deprecation handling falls back to local catalog metadata until provider-specific retirement metadata is verified' }
  }
  return { area: 'deprecation', level: 'partial', contractStatus, reason: 'model deprecation behavior is unclaimed by the provider contract; fallback only uses local catalog metadata and explicit configured model flags' }
}

function buildCitationStatus(provider: AIProvider): ProviderCapabilityStatus {
  const evidence = getProviderCompatibilityEvidenceForProvider(provider)
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(evidence.id, 'citations')
  const parserBacked = providerNativeCitationParserCovered(evidence.id)
  if (contractStatus === 'supported' && parserBacked) {
    return { area: 'citations', level: 'full', contractStatus, reason: 'provider-native citation payloads are contract-backed and parsed with local RAG/retrieval-source citations as fallback evidence' }
  }
  if (contractStatus === 'supported') {
    return { area: 'citations', level: 'partial', contractStatus, reason: 'citation behavior is source-backed in the provider contract, but provider-native citation payload parsing still needs provider-specific fixtures before full runtime support' }
  }
  if (contractStatus === 'requiresLiveKey') {
    return { area: 'citations', level: 'partial', contractStatus, reason: 'citation behavior is documented, but provider-native citation payload parsing still needs live smoke before it can be treated as verified' }
  }
  if (contractStatus === 'partial') {
    return { area: 'citations', level: 'partial', contractStatus, reason: 'local RAG and retrieval-source citations are available; provider-native citation payload shapes remain partially verified' }
  }
  return { area: 'citations', level: 'partial', contractStatus, reason: 'provider-native citation payloads are unclaimed; IsleMind keeps local RAG, web, and retrieval-source citations as fallback evidence' }
}

function providerNativeCitationParserCovered(evidenceId: ProviderCompatibilityEvidenceId): boolean {
  return evidenceId === 'anthropic' ||
    evidenceId === 'google' ||
    evidenceId === 'perplexity' ||
    evidenceId === 'xiaomi-mimo'
}

function buildVisionStatus(provider: AIProvider): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'vision')
  const modelIds = providerKnownModelIds(provider)
  const visionModels = modelIds
    .map((modelId) => ({ modelId, config: dependencies.getModelConfig(modelId, provider.type, provider) }))
    .filter((item) => dependencies.providerSupportsVisionInput(provider, item.config))
  if (visionModels.length) {
    const sourceBacked = visionModels.some((item) => item.config.source === 'remote' || item.config.sourceUrl)
    const examples = visionModels.slice(0, 3).map((item) => item.modelId).join(', ')
    if (contractStatus === 'supported' && sourceBacked) {
      return { area: 'vision', level: 'full', contractStatus, reason: `vision input is contract-backed and model-catalog gated for ${examples}` }
    }
    return { area: 'vision', level: 'partial', contractStatus, reason: `vision input is allowed for ${examples}, but endpoint/model evidence is not complete enough to treat every configured model as vision-capable` }
  }
  if (provider.capabilities?.vision === true) {
    return { area: 'vision', level: 'partial', contractStatus, reason: 'provider configuration declares vision, but model metadata or the compatibility contract does not allow image input for the configured models' }
  }
  if (contractStatus === 'supported') {
    return { area: 'vision', level: 'partial', contractStatus, reason: 'provider contract includes vision, but no configured model currently proves image input support through model catalog metadata' }
  }
  if (contractStatus === 'requiresLiveKey') {
    return { area: 'vision', level: 'partial', contractStatus, reason: 'vision input is documented for this provider family, but live smoke or remote model metadata is still required before image parameters are treated as verified' }
  }
  if (contractStatus === 'partial') {
    return { area: 'vision', level: 'partial', contractStatus, reason: 'vision input remains partially verified; image attachments stay model-metadata gated before request payloads include image_url parts' }
  }
  return { area: 'vision', level: 'partial', contractStatus, reason: 'vision input is unclaimed by the provider contract; image attachments remain disabled unless endpoint evidence or remote model metadata proves support' }
}

function buildFileStatus(provider: AIProvider): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'files')
  const modelIds = providerKnownModelIds(provider)
  const fileModels = modelIds
    .map((modelId) => ({ modelId, config: dependencies.getModelConfig(modelId, provider.type, provider) }))
    .filter((item) => dependencies.providerSupportsFileInput(provider, item.config))
  if (fileModels.length) {
    const sourceBacked = fileModels.some((item) => item.config.source === 'remote' || item.config.sourceUrl)
    const modelMetadataBacked = fileModels.some((item) => item.config.supportsFiles === true)
    const examples = fileModels.slice(0, 3).map((item) => item.modelId).join(', ')
    if (contractStatus === 'supported' && sourceBacked && modelMetadataBacked) {
      return { area: 'files', level: 'full', contractStatus, reason: `file input is contract-backed and model-catalog gated for ${examples}` }
    }
    if (contractStatus === 'supported' && sourceBacked) {
      return { area: 'files', level: 'partial', contractStatus, reason: `file input is contract-backed for ${examples}, but the configured model metadata does not prove file attachment support yet` }
    }
    return { area: 'files', level: 'partial', contractStatus, reason: `file input is allowed for ${examples}, but endpoint/model evidence is not complete enough to treat every configured model as file-capable` }
  }
  if (provider.capabilities?.files === true) {
    return { area: 'files', level: 'partial', contractStatus, reason: 'provider configuration declares files, but model metadata or the compatibility contract does not allow file attachments for the configured models' }
  }
  if (contractStatus === 'supported') {
    return { area: 'files', level: 'partial', contractStatus, reason: 'provider contract includes files, but no configured model currently proves file attachment support through model catalog metadata' }
  }
  if (contractStatus === 'requiresLiveKey') {
    return { area: 'files', level: 'partial', contractStatus, reason: 'file input is documented for this provider family, but live smoke or remote model metadata is still required before file_data or file_url parameters are treated as verified' }
  }
  if (contractStatus === 'partial') {
    return { area: 'files', level: 'partial', contractStatus, reason: 'file input remains partially verified; file attachments stay model-metadata gated before request payloads include file_data or file_url parts' }
  }
  return { area: 'files', level: 'partial', contractStatus, reason: 'file input is unclaimed by the provider contract; file attachments remain disabled unless endpoint evidence or remote model metadata proves support' }
}

function buildAudioStatus(provider: AIProvider): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'audio')
  const declarations = [
    { label: 'chat audio input', enabled: provider.capabilities?.audioInput === true },
    { label: 'audio transcription', enabled: provider.capabilities?.audioTranscription === true },
    { label: 'speech output', enabled: provider.capabilities?.speech === true },
  ].filter((item) => item.enabled)
  const sendable = providerCompatibilityCapabilityCanBeSentForProvider(provider, 'audio', true)
  if (declarations.length && sendable) {
    const labels = declarations.map((item) => item.label).join(', ')
    if (contractStatus === 'supported') {
      return { area: 'audio', level: 'full', contractStatus, reason: `audio is contract-backed for ${labels}; transcription and speech requests are still gated by explicit provider flags before runtime sends audio endpoints` }
    }
    if (contractStatus === 'requiresLiveKey') {
      return { area: 'audio', level: 'partial', contractStatus, reason: `audio is declared for ${labels}, but live smoke is still required before audio endpoints are treated as verified` }
    }
    return { area: 'audio', level: 'partial', contractStatus, reason: `audio is explicitly declared for ${labels}, but provider-specific endpoint behavior still needs fixture or live-smoke evidence before full support` }
  }
  if (declarations.length) {
    const labels = declarations.map((item) => item.label).join(', ')
    return { area: 'audio', level: 'partial', contractStatus, reason: `provider configuration declares ${labels}, but the compatibility contract does not allow audio parameters or audio endpoints for this provider family yet` }
  }
  if (contractStatus === 'supported') {
    return { area: 'audio', level: 'partial', contractStatus, reason: 'provider contract includes audio, but no configured audio input, transcription, or speech capability is enabled for runtime requests' }
  }
  if (contractStatus === 'requiresLiveKey') {
    return { area: 'audio', level: 'partial', contractStatus, reason: 'audio is documented for this provider family, but live smoke and explicit provider audio flags are still required before runtime sends audio endpoints' }
  }
  if (contractStatus === 'partial') {
    return { area: 'audio', level: 'partial', contractStatus, reason: 'audio remains partially verified; runtime keeps audio input, transcription, and speech disabled unless provider flags and contract evidence agree' }
  }
  return { area: 'audio', level: 'partial', contractStatus, reason: 'audio is unclaimed by the provider contract; runtime omits audio input, transcription, and speech endpoints unless endpoint evidence proves support' }
}

function buildNativeSearchStatus(provider: AIProvider): ProviderCapabilityStatus {
  const evidence = getProviderCompatibilityEvidenceForProvider(provider)
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(evidence.id, 'nativeSearch')
  const explicitDeclaration = provider.capabilities?.nativeSearch === true
  const sendPolicy = resolveProviderCompatibilityCapabilitySendPolicy(provider, 'nativeSearch', explicitDeclaration)
  const allowed = sendPolicy.allowed
  if (allowed && contractStatus === 'supported') {
    const reason = sendPolicy.sendSource === 'explicit_declaration'
      ? 'provider-native search is explicitly declared and contract-allowed; runtime may emit provider-specific search tools while fallback keeps native-search requirements visible'
      : 'provider-native search is identity-bound and contract-backed; runtime may emit provider-specific search tools while fallback keeps native-search requirements visible'
    return { area: 'nativeSearch', level: 'full', contractStatus, reason }
  }
  if (allowed && contractStatus === 'requiresLiveKey') {
    return { area: 'nativeSearch', level: 'partial', contractStatus, reason: 'provider-native search is declared and may be sent, but this provider family still needs live smoke to verify provider-specific search tool behavior' }
  }
  if (allowed && explicitDeclaration) {
    return { area: 'nativeSearch', level: 'partial', contractStatus, reason: 'provider-native search is explicitly declared and allowed as a protocol-reference capability; endpoint behavior still needs fixture or live-smoke evidence before full support' }
  }
  if (explicitDeclaration) {
    return { area: 'nativeSearch', level: 'partial', contractStatus, reason: 'provider configuration declares native search, but the compatibility contract does not allow provider-native search parameters for this provider family yet' }
  }
  if (contractStatus === 'supported' || contractStatus === 'requiresLiveKey') {
    return { area: 'nativeSearch', level: 'partial', contractStatus, reason: 'provider-native search is documented, but this provider identity or endpoint has not explicitly proven it can receive native search parameters' }
  }
  if (contractStatus === 'partial') {
    return { area: 'nativeSearch', level: 'partial', contractStatus, reason: 'native search evidence is partial; web search stays on app-side tools until provider-specific request fields are verified' }
  }
  return { area: 'nativeSearch', level: 'partial', contractStatus, reason: 'provider-native search is unclaimed; web search falls back to IsleMind app-side search tools instead of provider-specific request parameters' }
}

function buildReasoningStatus(provider: AIProvider): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'reasoning')
  const reasoningModels = providerKnownModelIds(provider)
    .map((modelId) => ({ modelId, config: dependencies.getModelConfig(modelId, provider.type, provider) }))
    .filter((item) => dependencies.providerSupportsReasoning(provider, item.modelId))
  if (reasoningModels.length) {
    const sourceBacked = reasoningModels.some((item) => item.config.source === 'remote' || item.config.sourceUrl)
    const modelMetadataBacked = reasoningModels.some((item) => Boolean(item.config.reasoningMode || item.config.reasoningEfforts?.length))
    const examples = reasoningModels.slice(0, 3).map((item) => item.modelId).join(', ')
    if (contractStatus === 'supported' && sourceBacked && modelMetadataBacked) {
      return { area: 'reasoning', level: 'full', contractStatus, reason: `reasoning controls are contract-backed and model-catalog gated for ${examples}` }
    }
    if (contractStatus === 'supported' && sourceBacked) {
      return { area: 'reasoning', level: 'partial', contractStatus, reason: `reasoning controls are contract-backed for ${examples}, but the configured model metadata does not prove reasoning request shape yet` }
    }
    return { area: 'reasoning', level: 'partial', contractStatus, reason: `reasoning controls are allowed for ${examples}, but endpoint/model evidence is not complete enough to treat every configured model as reasoning-capable` }
  }
  if (provider.capabilities?.reasoningEffort === true) {
    return { area: 'reasoning', level: 'partial', contractStatus, reason: 'provider configuration declares reasoning controls, but model metadata or the compatibility contract does not allow reasoning parameters for the configured models' }
  }
  if (contractStatus === 'supported') {
    return { area: 'reasoning', level: 'partial', contractStatus, reason: 'provider contract includes reasoning, but no configured model currently proves reasoning controls through model catalog metadata' }
  }
  if (contractStatus === 'requiresLiveKey') {
    return { area: 'reasoning', level: 'partial', contractStatus, reason: 'reasoning controls are documented for this provider family, but live smoke or remote model metadata is still required before reasoning_effort or thinking parameters are treated as verified' }
  }
  if (contractStatus === 'partial') {
    return { area: 'reasoning', level: 'partial', contractStatus, reason: 'reasoning controls remain partially verified; request parameters stay model-metadata gated before runtime emits reasoning_effort or provider thinking fields' }
  }
  return { area: 'reasoning', level: 'partial', contractStatus, reason: 'reasoning controls are unclaimed by the provider contract; runtime omits reasoning_effort and provider thinking parameters unless endpoint evidence or remote model metadata proves support' }
}

function buildEmbeddingStatus(provider: AIProvider): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'embeddings')
  const explicitDeclaration = provider.capabilities?.embeddings === true
  const allowed = providerCompatibilityCapabilityCanBeSentForProvider(provider, 'embeddings', explicitDeclaration)
  if (allowed && contractStatus === 'supported') {
    return { area: 'embeddings', level: 'full', contractStatus, reason: 'provider embeddings can be sent through the contract-backed /embeddings route and used as a RAG quality upgrade' }
  }
  if (allowed) {
    return { area: 'embeddings', level: 'partial', contractStatus, reason: 'provider embeddings are explicitly declared and can be sent, but provider/model availability remains endpoint-specific' }
  }
  if (explicitDeclaration) {
    return { area: 'embeddings', level: 'partial', contractStatus, reason: 'provider configuration declares embeddings, but the compatibility contract does not allow /embeddings requests for this provider family yet' }
  }
  if (contractStatus === 'partial') {
    return { area: 'embeddings', level: 'partial', contractStatus, reason: 'provider docs mention embeddings, but IsleMind waits for an explicit endpoint/model declaration before sending provider embedding requests' }
  }
  return { area: 'embeddings', level: 'partial', contractStatus, reason: 'provider embeddings are unclaimed; RAG falls back to local ONNX or hash embeddings' }
}

function buildRerankStatus(provider: AIProvider): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'rerank')
  const explicitDeclaration = provider.capabilities?.rerank === true
  const allowed = providerCompatibilityCapabilityCanBeSentForProvider(provider, 'rerank', explicitDeclaration)
  if (allowed) {
    return { area: 'rerank', level: 'partial', contractStatus, reason: 'provider rerank is allowed by the compatibility contract, but IsleMind RAG still needs a provider rerank adapter and fixtures before replacing local rerank fallbacks' }
  }
  if (explicitDeclaration) {
    return { area: 'rerank', level: 'partial', contractStatus, reason: 'provider configuration declares rerank, but the compatibility contract does not allow provider rerank requests; RAG keeps local statistical, cross-encoder fallback, or ColBERT-lite ordering' }
  }
  if (contractStatus === 'partial') {
    return { area: 'rerank', level: 'partial', contractStatus, reason: 'provider rerank evidence is partial; RAG keeps local rerank ordering until request shape, model selection, and response parsing are covered' }
  }
  return { area: 'rerank', level: 'partial', contractStatus, reason: 'provider rerank is unclaimed; RAG uses local statistical, cross-encoder fallback, or ColBERT-lite ordering' }
}

function buildRoutingTopologyStatus(provider: AIProvider, hostingProfile: ProviderHostingProfile): ProviderCapabilityStatus {
  const evidence = getProviderCompatibilityEvidenceForProvider(provider)
  if (hostingProfile === 'local-runtime') {
    const contractStatus = resolveProviderCompatibilityCapabilityStatus(evidence.id, 'localRuntime')
    if (contractStatus === 'supported') {
      return { area: 'routingTopology', level: 'full', contractStatus, reason: 'local runtime routing is contract-backed; requests still depend on the reachable local server, installed model, and declared local capabilities' }
    }
    if (contractStatus === 'requiresLiveKey') {
      return { area: 'routingTopology', level: 'partial', contractStatus, reason: 'local runtime routing is documented, but reachability and installed-model behavior still need live smoke before requests are treated as verified' }
    }
    return { area: 'routingTopology', level: 'partial', contractStatus, reason: 'local runtime routing is unclaimed by the provider contract; keep capabilities manual or discovered before sending provider-specific parameters' }
  }
  if (hostingProfile === 'cloud-hosted') {
    const contractStatus = resolveProviderCompatibilityCapabilityStatus(evidence.id, 'hostedRouting')
    if (contractStatus === 'supported') {
      return { area: 'routingTopology', level: 'partial', contractStatus, reason: 'hosted routing is contract-backed, but resource, region, deployment, and account-scope differences remain provider-specific' }
    }
    if (contractStatus === 'requiresLiveKey') {
      return { area: 'routingTopology', level: 'partial', contractStatus, reason: 'hosted routing is documented but still needs live smoke for the configured cloud resource, region, deployment, and credentials' }
    }
    return { area: 'routingTopology', level: 'partial', contractStatus, reason: 'hosted routing is not claimed by the compatibility contract for this provider shape; requests stay behind hosted-boundary checks and provider-specific route detection' }
  }
  if (hostingProfile === 'aggregator' || hostingProfile === 'relay') {
    const contractStatus = resolveProviderCompatibilityCapabilityStatus(evidence.id, 'relayRouting')
    if (contractStatus === 'supported') {
      return { area: 'routingTopology', level: 'partial', contractStatus, reason: 'relay routing is contract-backed, while upstream model/provider capability differences still require model metadata, explicit declarations, or fallback planning' }
    }
    if (contractStatus === 'requiresLiveKey') {
      return { area: 'routingTopology', level: 'partial', contractStatus, reason: 'relay routing requires live smoke or explicit endpoint declarations before upstream capabilities can be trusted' }
    }
    return { area: 'routingTopology', level: 'partial', contractStatus, reason: 'relay routing is only protocol-referenced; keep optional provider parameters disabled until endpoint evidence, model metadata, or explicit declarations prove them' }
  }
  return { area: 'routingTopology', level: 'full', contractStatus: 'unsupported', reason: 'official direct provider routing is modeled without hosted, relay, or local-runtime indirection' }
}

function buildProtocolStatus(provider: AIProvider, hostingProfile: ProviderHostingProfile): ProviderCapabilityStatus {
  if (hostingProfile === 'cloud-hosted' && isAzureOpenAIV1Provider(provider)) {
    return { area: 'protocol', level: 'partial', reason: 'Azure OpenAI v1 follows OpenAI-compatible request shapes, while deployment and Foundry resource semantics remain provider-specific' }
  }
  if (hostingProfile === 'cloud-hosted' && isVertexAIOpenAICompatibleProvider(provider)) {
    return { area: 'protocol', level: 'partial', reason: 'Vertex AI OpenAI-compatible endpoints use OpenAI chat-completions shapes, while native Gemini Vertex paths remain provider-specific' }
  }
  if (hostingProfile === 'cloud-hosted' && isBedrockMantleProvider(provider)) {
    return { area: 'protocol', level: 'partial', reason: 'AWS Bedrock Mantle exposes OpenAI-compatible Chat Completions and Models APIs, while Responses and Bedrock Runtime Converse remain unclaimed until source-backed' }
  }
  if (hostingProfile === 'cloud-hosted' && isBedrockRuntimeProvider(provider) && !getBedrockRuntimeSupportIssue(provider)) {
    return { area: 'protocol', level: 'partial', reason: 'AWS Bedrock Runtime can prepare signed InvokeModel requests with Bedrock Anthropic Messages payloads; Converse and model-family transforms remain incomplete' }
  }
  const hostedIssue = hostingProfile === 'cloud-hosted' ? dependencies.getHostedProviderSupportIssue(provider, 'chat') : null
  if (hostedIssue) {
    return { area: 'protocol', level: 'planned', reason: hostedIssue.message }
  }
  if (provider.wireProtocol === 'anthropic-compatible') {
    return { area: 'protocol', level: 'partial', reason: 'Anthropic-compatible protocol is supported, but not all OpenAI Responses semantics apply' }
  }
  return { area: 'protocol', level: 'full', reason: 'provider routes through a known official or compatible protocol family' }
}

function buildTransportStatus(provider: AIProvider, hostingProfile: ProviderHostingProfile): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'responsesWebSocket')
  const hostedIssue = hostingProfile === 'cloud-hosted' ? dependencies.getHostedProviderSupportIssue(provider, 'chat') : null
  if (hostedIssue) {
    return { area: 'transport', level: 'planned', contractStatus, reason: hostedIssue.message }
  }
  if (hostingProfile === 'cloud-hosted' && isBedrockRuntimeProvider(provider)) {
    return { area: 'transport', level: 'partial', contractStatus, reason: 'AWS Bedrock Runtime currently supports signed non-streaming InvokeModel preparation; response streaming requires InvokeModelWithResponseStream or ConverseStream support' }
  }
  if (provider.capabilities?.responsesWebSocket === true && contractStatus === 'supported' && providerCompatibilityCapabilityCanBeSentForProvider(provider, 'responsesWebSocket', true)) {
    return { area: 'transport', level: 'full', contractStatus, reason: 'provider declares contract-backed Responses WebSocket support in addition to HTTP streaming' }
  }
  if (provider.capabilities?.responsesWebSocket === true) {
    return { area: 'transport', level: 'partial', contractStatus, reason: 'provider configuration declares WebSocket support, but the compatibility contract does not allow this route yet' }
  }
  return { area: 'transport', level: 'partial', contractStatus, reason: 'provider currently relies on HTTP or SSE transport without declared WebSocket support' }
}

function buildRemoteCompactStatus(provider: AIProvider, _hostingProfile: ProviderHostingProfile): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'remoteCompact')
  const evidenceId = getProviderCompatibilityEvidenceForProvider(provider).id
  const directOpenAI = evidenceId === 'openai' && provider.type === 'openai' && provider.wireProtocol === undefined
  const directAnthropic = evidenceId === 'anthropic' && provider.type === 'anthropic' && provider.wireProtocol === undefined
  if (directOpenAI && provider.capabilities?.remoteCompact === true && provider.capabilities?.responsesApi === true && contractStatus === 'supported' && providerCompatibilityCapabilityCanBeSentForProvider(provider, 'remoteCompact', true)) {
    return { area: 'remoteCompact', level: 'full', contractStatus, reason: 'direct OpenAI Responses declares contract-backed native context_management compaction' }
  }
  if (directAnthropic && provider.capabilities?.remoteCompact === true && contractStatus === 'supported' && providerCompatibilityCapabilityCanBeSentForProvider(provider, 'remoteCompact', true)) {
    return { area: 'remoteCompact', level: 'full', contractStatus, reason: 'direct Anthropic Messages declares beta native compaction (compact-2026-01-12 / compact_20260112)' }
  }
  if (evidenceId === 'google' || provider.type === 'google') {
    return { area: 'remoteCompact', level: 'unsupported', contractStatus, reason: 'Gemini context caching is evidenced, but it is caching rather than native context compaction' }
  }
  if (evidenceId === 'xai' || evidenceId === 'openrouter') {
    return { area: 'remoteCompact', level: 'partial', contractStatus, reason: 'context-window behavior or upstream message transforms are known, but native compaction remains unknown and no compact field is sent' }
  }
  return { area: 'remoteCompact', level: 'unsupported', contractStatus, reason: 'generic compatible or provider-specific endpoint has no evidenced native compaction contract' }
}

function buildCacheStatus(provider: AIProvider, hostingProfile: ProviderHostingProfile): ProviderCapabilityStatus {
  const hostedIssue = hostingProfile === 'cloud-hosted' ? dependencies.getHostedProviderSupportIssue(provider, 'chat') : null
  if (hostedIssue) {
    return { area: 'cache', level: 'planned', reason: hostedIssue.message }
  }
  if (isBedrockMantleProvider(provider)) {
    return { area: 'cache', level: 'partial', reason: 'AWS Bedrock Mantle can route OpenAI-compatible requests, while prompt-cache semantics remain model/provider-specific and require runtime observation' }
  }
  if (isAwsBedrockProvider(provider)) {
    return { area: 'cache', level: 'full', reason: 'Anthropic-wire cache_control injection and cache read/write usage fields are implemented for Bedrock requests when request optimization is enabled' }
  }
  if (provider.type === 'anthropic' && provider.wireProtocol === undefined) {
    return { area: 'cache', level: 'full', reason: 'Direct Anthropic Messages supports opt-in cache_control breakpoints, 5-minute or 1-hour TTL, and separate cache read/write token usage' }
  }
  if (provider.type === 'google' || getProviderCompatibilityEvidenceForProvider(provider).id === 'google') {
    return { area: 'cache', level: 'partial', reason: 'Gemini context caching is documented as a reusable-prefix cache; it must not be reported as native context compaction' }
  }
  return { area: 'cache', level: 'partial', reason: 'cache behavior is provider-specific and only partially implemented outside Bedrock-style paths' }
}

function buildRetryPolicyStatus(provider: AIProvider): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'retryPolicy')
  if (contractStatus === 'supported') {
    return { area: 'retryPolicy', level: 'full', contractStatus, reason: 'runtime applies timeout, retry, retry-delay, and circuit-breaker policy before provider fallback decisions' }
  }
  if (contractStatus === 'requiresLiveKey') {
    return { area: 'retryPolicy', level: 'partial', contractStatus, reason: 'runtime retry policy is available, but this provider family still needs live smoke to verify rate-limit and transient-error behavior' }
  }
  if (contractStatus === 'partial') {
    return { area: 'retryPolicy', level: 'partial', contractStatus, reason: 'runtime retry policy is available with generic transient-status handling; provider-specific retry and rate-limit semantics remain partially verified' }
  }
  return { area: 'retryPolicy', level: 'partial', contractStatus, reason: 'runtime retry policy falls back to generic transient-error handling until provider evidence proves retry semantics' }
}

function buildToolStatus(provider: AIProvider, hostingProfile: ProviderHostingProfile): ProviderCapabilityStatus {
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(getProviderCompatibilityEvidenceForProvider(provider).id, 'tools')
  const hostedIssue = hostingProfile === 'cloud-hosted' ? dependencies.getHostedProviderSupportIssue(provider, 'tools') : null
  if (hostedIssue) {
    return { area: 'tools', level: 'planned', contractStatus, reason: hostedIssue.message }
  }
  if (provider.capabilities?.nativeTools === true && contractStatus === 'supported' && providerCompatibilityCapabilityCanBeSentForProvider(provider, 'tools', true)) {
    if (isBedrockMantleProvider(provider)) {
      return { area: 'tools', level: 'partial', contractStatus, reason: 'AWS Bedrock Mantle can pass OpenAI-compatible tool declarations, while model-specific native tool behavior must still be verified per model' }
    }
    return { area: 'tools', level: 'full', contractStatus, reason: 'provider declares contract-backed native tool support and can also use IsleMind MCP/tool runtime' }
  }
  if (provider.capabilities?.nativeTools === true) {
    return { area: 'tools', level: 'partial', contractStatus, reason: 'provider configuration declares native tools, but the compatibility contract does not allow native tool request fields yet' }
  }
  return { area: 'tools', level: 'partial', contractStatus, reason: 'provider can still use IsleMind tool runtime, but provider-native tool semantics are limited' }
}

function buildStructuredOutputStatus(provider: AIProvider, hostingProfile: ProviderHostingProfile): ProviderCapabilityStatus {
  const evidence = getProviderCompatibilityEvidenceForProvider(provider)
  const contractStatus = resolveProviderCompatibilityCapabilityStatus(evidence.id, 'structuredOutput')
  if (evidence.id === 'openai') {
    return {
      area: 'structuredOutput',
      level: 'partial',
      contractStatus,
      reason: 'provider contract has source-backed OpenAI Responses text.format and Chat Completions response_format controls for JSON object/schema output; live model behavior still needs optional smoke coverage',
    }
  }
  if (evidence.id === 'anthropic') {
    return {
      area: 'structuredOutput',
      level: 'partial',
      contractStatus,
      reason: 'provider contract has source-backed Anthropic tool input_schema controls for JSON object/schema output; live model behavior still needs optional smoke coverage',
    }
  }
  if (evidence.id === 'google') {
    return {
      area: 'structuredOutput',
      level: 'partial',
      contractStatus,
      reason: 'provider contract has source-backed Gemini generationConfig responseMimeType/responseSchema controls for JSON object/schema output; live model behavior still needs optional smoke coverage',
    }
  }
  if (evidence.id === 'deepseek') {
    return {
      area: 'structuredOutput',
      level: 'partial',
      contractStatus,
      reason: 'provider contract has source-backed DeepSeek response_format JSON object mode; JSON Schema request controls are intentionally unsupported until official docs add them',
    }
  }
  if (evidence.id === 'xai') {
    return {
      area: 'structuredOutput',
      level: 'partial',
      contractStatus,
      reason: 'provider contract has source-backed xAI response_format controls for JSON object/schema output on Chat and Responses routes; live model behavior still needs optional smoke coverage',
    }
  }
  if (evidence.id === 'openrouter') {
    return {
      area: 'structuredOutput',
      level: 'partial',
      contractStatus,
      reason: 'provider contract has source-backed OpenRouter response_format controls, gated by remote model supported_parameters when available; live upstream behavior still needs optional smoke coverage',
    }
  }
  if (evidence.id === 'cerebras' || evidence.id === 'sambanova') {
    return {
      area: 'structuredOutput',
      level: 'partial',
      contractStatus,
      reason: 'provider contract has source-backed OpenAI-compatible response_format controls for JSON object/schema output; model-specific schema behavior still needs provider conformance fixtures',
    }
  }
  if (providerCompatibilityCapabilityCanBeSentForProvider(provider, 'structuredOutput')) {
    return {
      area: 'structuredOutput',
      level: 'partial',
      contractStatus,
      reason: 'provider contract claims structured-output docs, but the generic chat runtime does not emit response_format or schema request controls yet',
    }
  }
  if (hostingProfile === 'relay' || evidence.auditState === 'protocol-reference') {
    return {
      area: 'structuredOutput',
      level: 'partial',
      contractStatus,
      reason: 'structured output is unclaimed until the endpoint, remote model metadata, or manual capability configuration declares a supported schema request shape',
    }
  }
  return {
    area: 'structuredOutput',
    level: 'partial',
    contractStatus,
    reason: 'structured output is not claimed by this provider contract until official docs and runtime request controls are mapped together',
  }
}

function buildMultimodalStatus(provider: AIProvider): ProviderCapabilityStatus {
  const capabilities = provider.capabilities
  const declarations = [
    { capability: 'vision' as const, enabled: capabilities?.vision === true, label: 'vision' },
    { capability: 'files' as const, enabled: capabilities?.files === true, label: 'files' },
    { capability: 'audio' as const, enabled: capabilities?.audioInput === true, label: 'audio input' },
    { capability: 'audio' as const, enabled: capabilities?.audioTranscription === true, label: 'audio transcription' },
    { capability: 'audio' as const, enabled: capabilities?.speech === true, label: 'speech output' },
  ].filter((item) => item.enabled)
  const sendable = declarations.filter((item) => providerCompatibilityCapabilityCanBeSentForProvider(provider, item.capability, true))
  const blocked = declarations.filter((item) => !providerCompatibilityCapabilityCanBeSentForProvider(provider, item.capability, true))
  const contractStatus = summarizeMultimodalContractStatus(provider, declarations.map((item) => item.capability))
  if (sendable.length >= 3 && blocked.length === 0 && contractStatus === 'supported') {
    return { area: 'multimodal', level: 'full', contractStatus, reason: 'provider declares multiple multimodal paths and each declared modality is allowed by the compatibility contract' }
  }
  if (sendable.length > 0) {
    const blockedText = blocked.length ? `; blocked declarations: ${blocked.map((item) => item.label).join(', ')}` : ''
    return { area: 'multimodal', level: 'partial', contractStatus, reason: `provider has ${sendable.length} contract-allowed multimodal path(s)${blockedText}` }
  }
  if (declarations.length > 0) {
    return { area: 'multimodal', level: 'partial', contractStatus, reason: `provider configuration declares multimodal paths, but the compatibility contract does not allow those request parameters yet; blocked declarations: ${blocked.map((item) => item.label).join(', ')}` }
  }
  return { area: 'multimodal', level: 'partial', contractStatus, reason: 'provider currently behaves as text-first in the access layer' }
}

function summarizeMultimodalContractStatus(
  provider: AIProvider,
  capabilities: readonly ProviderCompatibilityBehavior[],
): ProviderCompatibilityCapabilityStatus {
  const evidence = getProviderCompatibilityEvidenceForProvider(provider)
  const uniqueCapabilities = Array.from(new Set(capabilities))
  if (!uniqueCapabilities.length) return 'unsupported'
  const statuses = uniqueCapabilities.map((capability) => resolveProviderCompatibilityCapabilityStatus(evidence.id, capability))
  if (statuses.includes('docsChanged')) return 'docsChanged'
  const sendableCount = uniqueCapabilities.filter((capability) => providerCompatibilityCapabilityCanBeSentForProvider(provider, capability, true)).length
  if (sendableCount === uniqueCapabilities.length && statuses.every((status) => status === 'supported')) return 'supported'
  if (sendableCount > 0) return 'partial'
  if (statuses.includes('requiresLiveKey')) return 'requiresLiveKey'
  if (statuses.includes('partial')) return 'partial'
  return 'unsupported'
}

function buildComplexChainStatus(provider: AIProvider, hostingProfile: ProviderHostingProfile): ProviderCapabilityStatus {
  if (hostingProfile === 'aggregator') {
    return { area: 'complexChain', level: 'partial', reason: 'aggregator chains are supported through explicit capability declaration and runtime fallbacks' }
  }
  if (hostingProfile === 'relay') {
    return { area: 'complexChain', level: 'partial', reason: 'relay chains work when they declare compatible semantics, but automatic probing is still incomplete' }
  }
  const hostedIssue = hostingProfile === 'cloud-hosted' ? dependencies.getHostedProviderSupportIssue(provider, 'chat') : null
  if (hostedIssue) {
    return { area: 'complexChain', level: 'planned', reason: hostedIssue.message }
  }
  if (hostingProfile === 'cloud-hosted' && isBedrockMantleProvider(provider)) {
    return { area: 'complexChain', level: 'partial', reason: 'AWS Bedrock Mantle is a modeled hosted compatibility chain; Bedrock Runtime and third-party relays still require explicit capability declarations' }
  }
  if (hostingProfile === 'local-runtime') {
    return { area: 'complexChain', level: 'partial', reason: 'local runtimes work through compatible endpoints, but upstream relay semantics depend on the gateway in front of them' }
  }
  return { area: 'complexChain', level: 'full', reason: 'official provider path is directly modeled by the current runtime' }
}

function summarizeSupportLevel(statuses: ProviderCapabilityStatus[]): ProviderSupportLevel {
  if (statuses.some((status) => status.level === 'unsupported')) return 'unsupported'
  if (statuses.some((status) => status.level === 'planned')) return 'planned'
  if (statuses.some((status) => status.level === 'partial')) return 'partial'
  return 'full'
}

function summarizeProviderCapabilityMatrix(matrix: ProviderCapabilityMatrix): string {
  return `${matrix.hostingProfile} · ${matrix.summaryLevel}`
}

function summarizeProviderCapabilityMatrixDetails(
  provider: AIProvider,
  matrix: ProviderCapabilityMatrix = buildProviderCapabilityMatrix(provider),
  limit = 2,
): string {
  const evidence = getProviderCompatibilityEvidenceForProvider(provider)
  const priority: Record<ProviderSupportLevel, number> = {
    planned: 0,
    unsupported: 1,
    partial: 2,
    full: 3,
  }
  return matrix.statuses
    .filter((status) => status.level !== 'full')
    .sort((a, b) => priority[a.level] - priority[b.level])
    .slice(0, Math.max(1, limit))
    .map((status) => {
      const contract = status.contractStatus ? `/${status.contractStatus}` : ''
      const explanation = status.contractStatus
        ? explainProviderCompatibilityCapabilityStatus(status.contractStatus, evidence.auditState)
        : undefined
      const explanationText = explanation ? ` ${explanation.limitationReason}/${explanation.degradationPath}` : ''
      return `${status.area}:${status.level}${contract}${explanationText}`
    })
    .join(' · ')
}

function describeProviderCapabilityStatus(matrix: ProviderCapabilityMatrix, area: ProviderCapabilityArea): string | undefined {
  return matrix.statuses.find((status) => status.area === area)?.reason
}

function buildProviderCoverageBuckets(providers: AIProvider[]): Record<ProviderHostingProfile, number> {
  return providers.reduce<Record<ProviderHostingProfile, number>>((acc, provider) => {
    const profile = buildProviderCapabilityMatrix(provider).hostingProfile
    acc[profile] = (acc[profile] ?? 0) + 1
    return acc
  }, {
    official: 0,
    aggregator: 0,
    relay: 0,
    'local-runtime': 0,
    'cloud-hosted': 0,
  })
}

function providerNeedsHostedCompatibilityWork(provider: AIProvider): boolean {
  return dependencies.isHostedProviderGap(provider)
}

function providerSuppressesGenericModelList(provider: AIProvider): boolean {
  return provider.capabilities?.modelList === false || isPerplexityProvider(provider)
}

return {
  buildProviderCapabilityMatrix,
  buildProviderModelCapabilityMatrix,
  getProviderModelCapabilityModelIds,
  summarizeProviderModelCapabilityProvider,
  getProviderModelCapabilityStatus,
  providerModelCapabilityCanBeSent,
  summarizeProviderCapabilityMatrix,
  summarizeProviderCapabilityMatrixDetails,
  describeProviderCapabilityStatus,
  buildProviderCoverageBuckets,
  providerNeedsHostedCompatibilityWork,
  providerSuppressesGenericModelList,
}
}
