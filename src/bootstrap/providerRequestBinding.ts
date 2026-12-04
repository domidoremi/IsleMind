import type { ProviderRouteContext } from '@/modules/providers'
import { resolveProxyPolicy } from './providerProxyPolicy'
import { resolveProviderRoute } from './providerRouteBinding'
import type { ProviderFailoverInput } from '@/modules/providers'
import { optimizeRequestBody as optimizeProviderRequestBody } from './providerRequestPolicies'
import {
  buildProviderOpenAIChatResponseFormat,
  buildProviderOpenAIResponsesResponseFormat,
  buildProviderOpenAIResponsesTextConfig,
  createAnthropicRequestBodyBuilder,
  createGoogleRequestBodyBuilder,
  createOpenAIChatRequestBodyBuilder,
  createOpenAIResponsesRequestBodyBuilder,
  createProviderAttachmentEncodingPolicy,
  createProviderNativeSearchPolicy,
  createProviderRequestCompatibilityPolicy,
  createProviderRequestSerializationPolicy,
  createProviderRequestShapePolicy,
  dashScopeAdditionalOutputReservation,
  getProviderApiEndpoint,
  isDashScopeChatContract,
  providerRequestCompatibilityCapabilityCanBeSent,
  providerOpenAIResponsesTextFormatAllowed,
  resolveProviderRequestCompatibilityEvidence,
  shouldRequestOpenAIChatStreamUsage,
} from '@/modules/providers'
import { clampMaxTokens } from './providerRequestPolicies'
import { getOpenAIChatMaxTokensField } from '@/modules/providers'
import { openAICompatibleReasoningReplayField, openAIResponsesNativeWebSearchTool } from './providerRequestPolicies'
import { providerProtocolAdapterPolicy } from './providerModelExecutionProfile'
import { providerRequestReasoningPolicy } from './providerRequestReasoning'
import type { Attachment } from '@/types/chatContracts'
import type { ProviderRuntimeChatRequest } from '@/modules/providers'
import { providerModelCapabilityCanBeSent } from './providerCapabilityMatrix'
import { resolveProviderModelAlias } from '@/utils/providerModels'
import type { ProviderConformanceRequest } from '@/modules/providers'

export { resolveProviderRoute } from './providerRouteBinding'

export const resolveProviderProtocolAdapter = providerProtocolAdapterPolicy.resolve

const providerRequestCompatibilityPolicy = createProviderRequestCompatibilityPolicy({
  resolveEvidence: resolveProviderRequestCompatibilityEvidence,
  capabilityCanBeSent: providerRequestCompatibilityCapabilityCanBeSent,
})

const providerRequestShapePolicy = createProviderRequestShapePolicy<Attachment, ProviderRuntimeChatRequest>({
  compatibilityCapabilityCanBeSent: providerRequestCompatibilityPolicy.capabilityCanBeSent,
  compatibilityCapabilityStatus: providerRequestCompatibilityPolicy.capabilityStatus,
  usesProtocolReferenceEvidence: providerRequestCompatibilityPolicy.usesProtocolReferenceEvidence,
  modelCapabilityCanBeSent: providerModelCapabilityCanBeSent,
  resolveProtocolAdapter: resolveProviderProtocolAdapter,
})

const providerNativeSearchPolicy = createProviderNativeSearchPolicy<ProviderRuntimeChatRequest>({
  providerNativeSearchCanBeSent(provider, explicitDeclaration) {
    return providerRequestCompatibilityPolicy.capabilityCanBeSent(provider, 'nativeSearch', explicitDeclaration)
  },
  requestModelCapabilityCanBeSent: providerRequestShapePolicy.requestModelCapabilityCanBeSent,
  openAIResponsesTool: openAIResponsesNativeWebSearchTool,
})

const providerAttachmentEncodingPolicy = createProviderAttachmentEncodingPolicy<ProviderRuntimeChatRequest, Attachment>()

const openAIChatRequestBodyBuilder = createOpenAIChatRequestBodyBuilder<ProviderRuntimeChatRequest, Attachment>({
  selectAttachments: providerRequestShapePolicy.selectAttachments,
  buildAttachmentPart: providerAttachmentEncodingPolicy.openAIChat,
  resolveReasoningReplayField(req, message) {
    return openAICompatibleReasoningReplayField(req, {
      ...(message.toolCalls ? { toolCalls: [...message.toolCalls] } : {}),
    })
  },
  resolveDeclaredTools: providerRequestShapePolicy.selectDeclaredTools,
  resolveNativeSearchTool: providerNativeSearchPolicy.openAIChat,
  includeStreamUsage(req) {
    return shouldRequestOpenAIChatStreamUsage(req)
  },
  resolveResponseFormat(req) {
    return buildProviderOpenAIChatResponseFormat(providerRequestShapePolicy.resolveStructuredOutputRequestPolicy(req))
  },
  resolveReasoningPolicy: providerRequestReasoningPolicy.openAIChatReasoning,
  resolveMaxTokensField: getOpenAIChatMaxTokensField,
  resolveRequestParameters(req, options) {
    return providerRequestReasoningPolicy.resolveParameters(req, {
      omitSampling: options.omitSampling,
      maxTokenParameterNames: [options.maxTokensField],
      endpoint: 'openai-chat',
    })
  },
})

const anthropicRequestBodyBuilder = createAnthropicRequestBodyBuilder<ProviderRuntimeChatRequest, Attachment>({
  selectAttachments: providerRequestShapePolicy.selectAttachments,
  buildAttachmentPart: providerAttachmentEncodingPolicy.anthropic,
  resolveDeclaredTools: providerRequestShapePolicy.selectDeclaredTools,
  resolveNativeSearchTool: providerNativeSearchPolicy.anthropic,
  resolveStructuredOutputTool: providerRequestShapePolicy.buildAnthropicStructuredOutputTool,
  resolveStructuredOutputConfig: providerRequestShapePolicy.buildAnthropicStructuredOutputConfig,
  resolveReasoningPolicy: providerRequestReasoningPolicy.anthropicReasoning,
  resolveRequestParameters(req, options) {
    return providerRequestReasoningPolicy.resolveParameters(req, {
      omitSampling: options.omitSampling,
      includeDefaultTopP: true,
      maxTokenParameterNames: ['max_tokens'],
      endpoint: 'anthropic',
      maxTokensRequired: true,
    })
  },
})

const googleRequestBodyBuilder = createGoogleRequestBodyBuilder<ProviderRuntimeChatRequest, Attachment>({
  selectAttachments: providerRequestShapePolicy.selectAttachments,
  buildAttachmentPart: providerAttachmentEncodingPolicy.google,
  resolveRequestParameters(req) {
    return providerRequestReasoningPolicy.resolveParameters(req, {
      includeDefaultTopP: true,
      maxTokenParameterNames: ['maxOutputTokens', 'generationConfig.maxOutputTokens'],
      endpoint: 'google',
    })
  },
  resolveThinkingConfig: providerRequestReasoningPolicy.googleThinking,
  resolveStructuredOutputConfig: providerRequestShapePolicy.buildGoogleStructuredOutputConfig,
  resolveDeclaredTools: providerRequestShapePolicy.selectDeclaredTools,
  resolveNativeSearchTool: providerNativeSearchPolicy.google,
})

const openAIResponsesRequestBodyBuilder = createOpenAIResponsesRequestBodyBuilder<ProviderRuntimeChatRequest, Attachment>({
  selectAttachments: providerRequestShapePolicy.selectAttachments,
  buildAttachmentPart: providerAttachmentEncodingPolicy.openAIResponses,
  resolveDeclaredTools: providerRequestShapePolicy.selectDeclaredTools,
  resolveNativeSearchTool: providerNativeSearchPolicy.openAIResponses,
  resolveRequestParameters(req) {
    return providerRequestReasoningPolicy.resolveParameters(req, {
      maxTokenParameterNames: ['max_output_tokens', 'maxOutputTokens'],
      endpoint: 'openai-responses',
    })
  },
  resolveReasoningPolicy: providerRequestReasoningPolicy.openAIResponsesReasoning,
  resolveTextConfig(req) {
    return buildProviderOpenAIResponsesTextConfig({
      ...providerRequestShapePolicy.resolveStructuredOutputRequestPolicy(req),
      responsesTextFormatAllowed: providerOpenAIResponsesTextFormatAllowed(req.provider, req.model),
    })
  },
  resolveResponseFormat(req) {
    return buildProviderOpenAIResponsesResponseFormat(providerRequestShapePolicy.resolveStructuredOutputRequestPolicy(req))
  },
})

const providerProtocolBodyBuilder = providerProtocolAdapterPolicy.bindBodyBuilders({
  openAIChat: openAIChatRequestBodyBuilder.build,
  openAIResponses: openAIResponsesRequestBodyBuilder.build,
  anthropic: anthropicRequestBodyBuilder.build,
  google: googleRequestBodyBuilder.build,
  xiaomiMimoAnthropic: anthropicRequestBodyBuilder.build,
})

export function buildProviderProtocolRequestBody(req: ProviderRuntimeChatRequest): Record<string, unknown> {
  return providerProtocolBodyBuilder.build(resolveRequestModel(req)).body
}

function resolveRequestModel(req: ProviderRuntimeChatRequest): ProviderRuntimeChatRequest {
  const requestedModel = req.requestedModel ?? req.model
  const model = resolveProviderModelAlias(req.provider, requestedModel)
  return model === req.model ? req : { ...req, model, requestedModel }
}

function prepareProviderProtocolRequest(input: ProviderRuntimeChatRequest): ProviderRuntimeChatRequest & Pick<ProviderConformanceRequest, 'protocolAdapterId'> {
  const req = resolveRequestModel(input)
  const adapter = resolveProviderProtocolAdapter(req)
  let parameterPlan
  switch (adapter.bodyTarget) {
    case 'openai-chat': {
      const reasoning = providerRequestReasoningPolicy.openAIChatReasoning(req)
      const maxTokensField = getOpenAIChatMaxTokensField(req)
      parameterPlan = providerRequestReasoningPolicy.resolveParameters(req, {
        omitSampling: reasoning.omitSampling,
        maxTokenParameterNames: [maxTokensField],
        endpoint: 'openai-chat',
      }).parameterPlan
      break
    }
    case 'anthropic':
    case 'xiaomi-mimo-anthropic': {
      const reasoning = providerRequestReasoningPolicy.anthropicReasoning(req)
      parameterPlan = providerRequestReasoningPolicy.resolveParameters(req, {
        omitSampling: reasoning.omitSampling,
        includeDefaultTopP: true,
        maxTokenParameterNames: ['max_tokens'],
        endpoint: 'anthropic',
        maxTokensRequired: true,
      }).parameterPlan
      break
    }
    case 'google':
      parameterPlan = providerRequestReasoningPolicy.resolveParameters(req, {
        includeDefaultTopP: true,
        maxTokenParameterNames: ['maxOutputTokens', 'generationConfig.maxOutputTokens'],
        endpoint: 'google',
      }).parameterPlan
      break
    case 'openai-responses':
      parameterPlan = providerRequestReasoningPolicy.resolveParameters(req, {
        maxTokenParameterNames: ['max_output_tokens', 'maxOutputTokens'],
        endpoint: 'openai-responses',
      }).parameterPlan
      break
  }
  return { ...req, generationParameterPlan: parameterPlan, protocolAdapterId: adapter.id }
}

export const providerRequestSerializer = createProviderRequestSerializationPolicy<
  ProviderRuntimeChatRequest,
  ProviderRouteContext,
  ProviderFailoverInput,
  Record<string, unknown>,
  ReturnType<typeof resolveProviderRoute>
>({
  prepareRequest: prepareProviderProtocolRequest,
  buildBody: buildProviderProtocolRequestBody,
  optimizeBody: optimizeProviderRequestBody,
  resolveFallbackMaxTokens: clampMaxTokens,
  resolveRoute(input) {
    return resolveProviderRoute(input)
  },
})

/** Bound the combined output before packing, without constructing the actual messages twice. */
export function resolveExplicitDashScopeOutputReservation(input: Pick<ProviderRuntimeChatRequest,
  'provider' | 'model' | 'requestedModel' | 'reasoningEffort' | 'maxTokens' | 'generationParameterSources' | 'settings'>): number | undefined {
  if (input.generationParameterSources?.maxTokens !== 'explicit'
      || !isDashScopeChatContract(input.provider)
      || !usesOfficialDashScopeChatEndpoint(input.provider, input.settings)) return undefined
  const request = resolveRequestModel({ ...input, messages: [] })
  if (getOpenAIChatMaxTokensField(request) !== 'max_completion_tokens' || resolveProviderProtocolAdapter(request).bodyTarget !== 'openai-chat') return undefined

  const { body, decision } = providerRequestSerializer.serialize(request)
  const cap = body.max_completion_tokens
  if (decision.blocked || Object.hasOwn(body, 'max_tokens') || Object.hasOwn(body, 'max_output_tokens')
      || typeof cap !== 'number' || !Number.isSafeInteger(cap) || cap <= 0) return undefined
  const tolerance = dashScopeAdditionalOutputReservation(request.provider, request.model, body)
  if (tolerance === undefined) return undefined
  const reservation = cap + tolerance
  return Number.isSafeInteger(reservation) ? reservation : undefined
}

function usesOfficialDashScopeChatEndpoint(
  provider: ProviderRuntimeChatRequest['provider'],
  settings: ProviderRuntimeChatRequest['settings'],
): boolean {
  try {
    const url = getProviderApiEndpoint(provider)
    const endpoint = new URL(url)
    if (endpoint.href !== `${endpoint.origin}/compatible-mode/v1/chat/completions`
        || !['https://dashscope.aliyuncs.com', 'https://dashscope-intl.aliyuncs.com', 'https://dashscope-us.aliyuncs.com'].includes(endpoint.origin)) return false
    // An application proxy can rewrite a saved official endpoint's host or path.
    const { effectiveUrl } = resolveProxyPolicy({ provider, url, settings })
    return new URL(effectiveUrl).href === endpoint.href
  } catch {
    return false
  }
}
