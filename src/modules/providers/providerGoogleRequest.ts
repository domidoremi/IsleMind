import type { ProviderContentPart } from './providerContentParts'
import { toGoogleContentParts } from './providerContentParts'
import { mergeProviderToolDeclarations } from './providerToolDeclarations'
import { selectProviderAttachmentMessage } from './providerAttachments'
import { normalizeModelId } from '@/utils/modelId'

/** REST single-hop caps, without a long-decode continuation-token loop.
 * Reviewed 2026-11-26: https://aistudio.google.com/docs/long-decode?generate-content=true
 * With no transport supplied, use the larger streaming bound for admission.
 */
export function getGoogleGenerateContentOutputLimit(request: {
  provider: { type: string }
  model: string
  stream?: boolean
}): number | undefined {
  if (request.provider.type !== 'google') return undefined
  const model = normalizeModelId(request.model)
  if (!/^gemini-4-(?:carbon|argon|neon|hydrogen)$/.test(model)) return undefined
  return request.stream === false && /^gemini-4-(?:carbon|argon)$/.test(model) ? 32768 : 65536
}

export interface GoogleRequestMessage {
  role: 'user' | 'assistant' | 'tool'
  content: string | readonly ProviderContentPart[]
  attachmentTarget?: boolean
  googleContentParts?: readonly Record<string, unknown>[]
}

export interface GoogleRequestShape {
  messages: readonly GoogleRequestMessage[]
  systemPrompt?: string
  contextPrompt?: string
}

export interface GoogleRequestParameters {
  maxTokens?: number
  temperature?: number
  topP?: number
  topK?: number
}

export interface GoogleRequestBodyBuilderDependencies<
  Request extends GoogleRequestShape,
  Attachment,
> {
  selectAttachments(request: Request): readonly Attachment[]
  buildAttachmentPart(attachment: Attachment): Record<string, unknown> | undefined
  resolveRequestParameters(request: Request): GoogleRequestParameters
  resolveThinkingConfig(request: Request): Record<string, unknown> | undefined
  resolveStructuredOutputConfig(request: Request): Record<string, unknown> | undefined
  resolveDeclaredTools(request: Request): readonly unknown[] | undefined
  resolveNativeSearchTool(request: Request): Record<string, unknown> | undefined
}

export interface GoogleRequestBodyBuilder<Request extends GoogleRequestShape> {
  build(request: Request): Record<string, unknown>
}

/**
 * Owns Gemini content, generation-config, and tool request assembly while
 * provider/model capability decisions remain injected.
 */
export function createGoogleRequestBodyBuilder<
  Request extends GoogleRequestShape,
  Attachment,
>(
  dependencies: GoogleRequestBodyBuilderDependencies<Request, Attachment>,
): GoogleRequestBodyBuilder<Request> {
  return {
    build(request) {
      const contents: Record<string, unknown>[] = []
      const attachments = dependencies.selectAttachments(request)
      const attachmentMessage = attachments.length ? selectProviderAttachmentMessage(request.messages) : undefined
      const systemPrompt = [request.systemPrompt, request.contextPrompt].filter(Boolean).join('\n\n')
      const systemInstruction = systemPrompt
        ? { parts: [{ text: systemPrompt }] }
        : undefined

      for (const message of request.messages) {
        const parts = message.role === 'assistant' && message.googleContentParts?.length
          ? message.googleContentParts.map((part) => ({ ...part }))
          : toGoogleContentParts(message.content)
        if (message === attachmentMessage) {
          for (const attachment of attachments) {
            const part = dependencies.buildAttachmentPart(attachment)
            if (part) parts.push(part)
          }
        }
        const role = message.role === 'assistant' ? 'model' : 'user'
        const previous = contents[contents.length - 1]
        const previousParts = previous?.parts as Record<string, unknown>[] | undefined
        // Parallel results are a single user turn after all model call parts.
        if (role === 'user' && previous?.role === 'user'
          && parts.every((part) => part.functionResponse)
          && previousParts?.every((part) => part.functionResponse)) {
          previousParts.push(...parts)
        } else {
          contents.push({ role, parts })
        }
      }

      const requestParameters = dependencies.resolveRequestParameters(request)
      const generationConfig: Record<string, unknown> = {}
      if (requestParameters.maxTokens !== undefined) generationConfig.maxOutputTokens = requestParameters.maxTokens
      if (requestParameters.temperature !== undefined) generationConfig.temperature = requestParameters.temperature
      if (requestParameters.topP !== undefined) generationConfig.topP = requestParameters.topP
      if (requestParameters.topK !== undefined) generationConfig.topK = requestParameters.topK
      const thinkingConfig = dependencies.resolveThinkingConfig(request)
      if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig
      const structuredOutputConfig = dependencies.resolveStructuredOutputConfig(request)
      if (structuredOutputConfig) Object.assign(generationConfig, structuredOutputConfig)

      const nativeSearchTool = dependencies.resolveNativeSearchTool(request)
      const tools = mergeProviderToolDeclarations(
        dependencies.resolveDeclaredTools(request),
        nativeSearchTool ? [nativeSearchTool] : [],
      )
      return {
        contents,
        systemInstruction,
        generationConfig,
        ...(tools ? { tools } : {}),
      }
    },
  }
}
