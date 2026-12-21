import { throwIfAborted } from '@/core/abortSignal'
import type { AIProvider } from '@/types/providerContracts'
import { ProviderHttpError } from './providerOperationResult'
import { safeProviderResponseJson, safeProviderResponseText, withProviderOperationTimeout } from './providerTransportUtils'

export interface ProviderEmbeddingResult {
  embedding: number[]
  source: 'provider'
  model: string
}

export interface ProviderEmbeddingOptions {
  signal?: AbortSignal
}

export interface ProviderEmbeddingAdapterDependencies {
  request(input: RequestInfo | URL, init: RequestInit | undefined, timeoutMs: number): Promise<Response>
  timeoutMs: number
  supportsEmbeddings(provider: AIProvider): boolean
  configurationIssue(provider: AIProvider): string | undefined
  resolveBaseUrl(provider: AIProvider): string
  resolveHeaders(provider: AIProvider): Record<string, string>
}

export interface ProviderEmbeddingAdapter {
  embed(
    provider: AIProvider,
    text: string,
    options?: ProviderEmbeddingOptions,
  ): Promise<ProviderEmbeddingResult>
}

/** Owns provider embedding validation, wire payload, cancellation, and response parsing. */
export function createProviderEmbeddingAdapter(
  dependencies: ProviderEmbeddingAdapterDependencies,
): ProviderEmbeddingAdapter {
  return {
    async embed(provider, text, options = {}) {
      if (!provider.apiKey.trim()) throw new Error('missing_key')
      if (!text.trim()) throw new Error('empty_text')
      if (!isOpenAICompatibleEmbeddingProvider(provider)) {
        throw new Error('embeddings_endpoint_unavailable')
      }
      if (!dependencies.supportsEmbeddings(provider)) {
        throw new Error('embeddings_unsupported_by_contract')
      }
      const issue = dependencies.configurationIssue(provider)
      if (issue) throw new Error(issue)

      const model = resolveProviderEmbeddingModel(provider)
      if (!model) throw new Error('embedding_model_required')
      let operationSignal: AbortSignal | undefined
      try {
        throwIfAborted(options.signal)
        return await withProviderOperationTimeout(dependencies.timeoutMs, options.signal, async (signal, wait) => {
          operationSignal = signal
          const response = await wait(dependencies.request(
            `${trimTrailingSlash(dependencies.resolveBaseUrl(provider))}/embeddings`,
            {
              method: 'POST',
              headers: dependencies.resolveHeaders(provider),
              body: JSON.stringify({
                model,
                input: text.slice(0, 8000),
              }),
              signal,
            },
            dependencies.timeoutMs,
          ))
          throwIfAborted(signal)
          if (!response.ok) {
            const responseText = await wait(safeProviderResponseText(response, signal))
            throwIfAborted(signal)
            throw new ProviderHttpError(response.status, responseText)
          }
          const json = await wait(safeProviderResponseJson<{ data?: Array<{ embedding?: unknown }> }>(response, signal))
          throwIfAborted(signal)
          const embedding = json.data?.[0]?.embedding
          if (!Array.isArray(embedding) || !embedding.length || embedding.length > 8192
            || !embedding.every((value) => typeof value === 'number' && Number.isFinite(value))) {
            throw new Error('invalid_embedding')
          }
          return {
            embedding,
            source: 'provider',
            model,
          }
        })
      } catch (error) {
        throwIfAborted(options.signal)
        // React Native's local controller can drop the deadline's abort reason.
        if (operationSignal?.aborted && !(error instanceof Error && error.name === 'TimeoutError')) {
          throw Object.assign(new Error('The provider operation timed out', { cause: error }), { name: 'TimeoutError' })
        }
        throw error
      }
    },
  }
}

export function resolveProviderEmbeddingModel(provider: AIProvider): string | undefined {
  const configured = provider.models.find((model) => /embed|embedding|text-embedding|(?:^|[/_-])bge(?:[/_-]|$)|(?:^|[/_-])e5(?:[/_-]|$)|(?:^|[/_-])gte(?:[/_-]|$)/i.test(model))
  if (configured) return configured
  return undefined
}

function isOpenAICompatibleEmbeddingProvider(provider: AIProvider): boolean {
  return provider.type === 'openai'
    || provider.type === 'openai-compatible'
    || provider.type === 'xiaomi-mimo'
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '')
}
