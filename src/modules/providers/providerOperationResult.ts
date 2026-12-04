import type { AIProvider, ProviderOperationCode } from '@/types/providerContracts'

export const PROVIDER_OPERATION_RESULT_SCHEMA = 'islemind.provider-operation-result.v1'

export interface ProviderOperationResult<T = undefined> {
  ok: boolean
  code: ProviderOperationCode
  message: string
  data?: T
  credentialGroupId?: string
}

export interface ProviderOperationResultMessages {
  translate(key: string, values?: Record<string, unknown>): string
  redact(value: string): string
}

export class ProviderOperationFailure extends Error {
  constructor(public readonly code: ProviderOperationCode, message: string) {
    super(message)
    this.name = 'ProviderOperationFailure'
  }
}

export class ProviderHttpError extends Error {
  constructor(
    public status: number,
    public responseText: string,
    public retryAfterMs?: number,
  ) {
    super(responseText)
    this.name = 'ProviderHttpError'
  }
}

/**
 * Codes whose HTTP failure message is pure localized copy.
 *
 * `formatProviderHttpError` resolves these straight from the bundle and drops the
 * upstream detail, so a stored message for one of them restates its own headline in
 * whatever language was selected when the request failed. Replaying it later would
 * leak that language, so display paths rebuild the copy from the code instead. Codes
 * outside this map fall through to the summary branches, whose message embeds the
 * upstream payload and stays worth keeping as technical detail.
 */
export const PROVIDER_HTTP_COPY_ONLY_CODE_KEYS = {
  bad_auth: 'badAuth',
  model_unavailable: 'modelUnavailable',
  models_endpoint_unavailable: 'modelsEndpointUnavailable',
  rate_limited: 'rateLimited',
  max_tokens_exceeded: 'maxTokensExceeded',
  timeout: 'timeout',
  bad_base_url: 'badBaseUrl',
} as const satisfies Partial<Record<ProviderOperationCode, string>>

export function isProviderHttpCopyOnlyCode(code: unknown): boolean {
  return typeof code === 'string' && Object.hasOwn(PROVIDER_HTTP_COPY_ONLY_CODE_KEYS, code)
}

export function success<T>(message: string, data?: T, credentialGroupId?: string): ProviderOperationResult<T> {
  return { ok: true, code: 'ok', message, data, credentialGroupId }
}

export function failure<T>(code: ProviderOperationCode, message: string, data?: T, credentialGroupId?: string): ProviderOperationResult<T> {
  return { ok: false, code, message, data, credentialGroupId }
}

export function createProviderOperationResultPolicy(messages: ProviderOperationResultMessages) {
  const t = messages.translate
  function extractProviderErrorDetail(responseText = ''): string {
    const trimmed = responseText.trim()
    if (!trimmed) return ''
    if (/^\s*</.test(trimmed)) return t('providerOperation.http.htmlResponse')
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      const error = typeof parsed.error === 'object' && parsed.error ? parsed.error as Record<string, unknown> : parsed
      const type = messages.redact(stringValue(error.type) || stringValue(error.code) || stringValue(parsed.code))
      const message = messages.redact(stringValue(error.message) || stringValue(parsed.message))
      const requestId = stringValue(error.request_id) || stringValue(error.requestId) || stringValue(parsed.request_id) || stringValue(parsed.requestId) || findRequestId(trimmed)
      return [
        type ? t('providerOperation.http.errorType', { type }) : '',
        message ? t('providerOperation.http.errorMessage', { message: message.slice(0, 140) }) : '',
        requestId ? t('providerOperation.http.requestId', { requestId }) : '',
        t('providerOperation.http.suggestion'),
      ].filter(Boolean).join(' · ')
    } catch {
      const plain = messages.redact(trimmed.replace(/\s+/g, ' ')).slice(0, 180)
      const requestId = findRequestId(trimmed)
      return [plain, requestId ? t('providerOperation.http.requestId', { requestId }) : '', t('providerOperation.http.suggestion')].filter(Boolean).join(' · ')
    }
  }

  function formatProviderHttpError(status: number, responseText = '', provider?: AIProvider, model = ''): string {
    const code = classifyHttpStatus(status, responseText, model, provider)
    const providerName = provider?.name ?? t('providerOperation.provider')
    const detail = extractProviderErrorDetail(responseText)
    const key = (PROVIDER_HTTP_COPY_ONLY_CODE_KEYS as Partial<Record<ProviderOperationCode, string>>)[code]
    if (key === 'modelUnavailable') return t(`providerOperation.http.${key}`, { model: model || t('providerOperation.currentModel') })
    if (key) return t(`providerOperation.http.${key}`, { provider: providerName })
    if (['access_denied', 'client_restricted', 'invalid_request', 'endpoint_unavailable', 'upstream_error'].includes(code)) {
      return t('providerOperation.http.errorWithSummary', { provider: providerName, status,
        detail: [t(`messageBubble.error.${code}`), detail].filter(Boolean).join(' · ') })
    }
    if (code === 'network_error') return detail ? t('providerOperation.http.errorWithSummary', { provider: providerName, status, detail }) : t('providerOperation.http.network', { provider: providerName })
    return detail ? t('providerOperation.http.errorWithSummary', { provider: providerName, status, detail }) : t('providerOperation.http.error', { provider: providerName, status })
  }

  function providerFetchFailure<T>(error: unknown, credentialGroupId?: string): ProviderOperationResult<T> {
    if (error instanceof ProviderHttpError) return failure<T>(classifyHttpStatus(error.status, error.responseText), formatProviderHttpError(error.status, error.responseText), undefined, credentialGroupId)
    if (error instanceof ProviderOperationFailure) return failure<T>(error.code, messages.redact(error.message), undefined, credentialGroupId)
    if (error instanceof Error && error.name === 'AbortError') return failure<T>('timeout', t('providerOperation.timeout'), undefined, credentialGroupId)
    const message = error instanceof Error ? error.message : ''
    if (/failed to fetch|network|network request failed/i.test(message)) return failure<T>('network_error', t('providerOperation.networkError'), undefined, credentialGroupId)
    return failure<T>('unknown', messages.redact(message) || t('providerOperation.requestFailed'), undefined, credentialGroupId)
  }

  return { extractProviderErrorDetail, formatProviderHttpError, providerFetchFailure }
}

export function classifyHttpStatus(status: number, responseText = '', model = '', _provider?: Pick<AIProvider, 'type'>): ProviderOperationCode {
  const text = providerClassificationText(responseText)
  // Explicit transport status wins over incidental wording in the payload.
  if (status === 408 || status === 504) return 'timeout'
  if (status === 429) return 'rate_limited'
  if (status === 401 || /invalid api key|invalid_api_key|unauthorized|authentication[_ -]?(?:failed|error)/.test(text)) return 'bad_auth'
  if (/(?:only|restrict(?:ed|ion)?|require[ds]?|must).{0,80}(?:codex|claude.code|user.agent)|only.{0,80}clients?.{0,30}(?:allowed|supported)|(?:client|user.agent).{0,80}(?:not.allowed|unsupported|restrict)/.test(text)) return 'client_restricted'
  if (/model[_ -]?not[_ -]?found|\bmodel(?:\s+(?:id\s*[:=]?\s*)?['"`]?[\w][\w./:@+-]*['"`]?)?\s+(?:is\s+)?(?:not found|not exist|does not exist)\b/i.test(text)) return 'model_unavailable'
  if (status < 500 && /\bmodel(?:\s+['"`]?[\w][\w./:@+-]*['"`]?)?\s+(?:is\s+)?(?:temporarily\s+)?unavailable\b|模型[^。.,，]*无可用/.test(text)) return 'model_unavailable'
  if (status === 403) return 'access_denied'
  if (/rate limit|too many requests|quota/.test(text)) return 'rate_limited'
  if (/maximum context|context length|too many tokens|(?:max_tokens|max_completion_tokens).{0,80}(?:exceed|too (?:large|high)|at most|maximum)/.test(text)) return 'max_tokens_exceeded'
  if (status === 404) return !model && /(?:models|missing endpoint)/.test(text) ? 'models_endpoint_unavailable' : 'endpoint_unavailable'
  if (status === 400 && /base[\s_-]?url|unsupported url|invalid url/.test(text)) return 'bad_base_url'
  if (status === 400 || status === 422) return 'invalid_request'
  if (status >= 500) return 'upstream_error'
  return 'unknown'
}

function providerClassificationText(responseText: string): string {
  const trimmed = responseText.trim()
  if (trimmed.startsWith('<')) return ''
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ''
    const payload = parsed as Record<string, unknown>
    const error = payload.error && typeof payload.error === 'object' ? payload.error as Record<string, unknown> : payload
    // Echoed request/model fields and arbitrary metadata are not error evidence.
    return [error.code, error.type, error.message, typeof payload.error === 'string' ? payload.error : '']
      .map(stringValue).join(' ').toLowerCase()
  } catch { return trimmed.toLowerCase() }
}

function stringValue(value: unknown): string { return typeof value === 'string' ? value.trim() : '' }
function findRequestId(text: string): string { return text.match(/(?:request[_ -]?id|req[_ -]?id)["':=\s]+([a-z0-9._:-]+)/i)?.[1] ?? '' }
