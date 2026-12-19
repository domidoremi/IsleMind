import type { ChatErrorCode } from '@/types/providerContracts'
import { composeUserFacingError } from '@/core'
import { st } from '@/i18n/service'
export function buildSetupGuide(): string {
  return [
    st('chatRunner.setup.noProvider'),
    '',
    st('chatRunner.setup.stepProvider'),
    st('chatRunner.setup.stepKey'),
    st('chatRunner.setup.stepModel'),
  ].join('\n')
}

export function classifyChatError(message: string): ChatErrorCode {
  const text = message.toLowerCase()
  if (/(?:^|\D)(?:401|403)(?:\D|$)/.test(text) || text.includes('unauthorized') || text.includes('invalid api key') || text.includes('permission')) {
    return 'bad_auth'
  }
  if (text.includes('credential_mismatch') || text.includes('token plan') || text.includes('tp-') || text.includes('sk-')) {
    return 'credential_mismatch'
  }
  if (text.includes('provider_conformance_blocked')) {
    return 'provider_conformance_blocked'
  }
  if (text.includes('aborterror') || text.includes('timeout') || text.includes('timed out') || text.includes('超时')) {
    return 'timeout'
  }
  if (isEmptyResponseError(text)) {
    return 'network_error'
  }
  if (text.includes('rate limit') || text.includes('too many requests') || /(?:^|\D)429(?:\D|$)/.test(text) || text.includes('quota') || text.includes('额度')) return 'rate_limited'
  if (text.includes('max_tokens') || text.includes('max_completion_tokens') || text.includes('too many tokens') || text.includes('context length') || text.includes('输出上限')) return 'max_tokens_exceeded'
  if (/(?:^|\D)404(?:\D|$)/.test(text) || text.includes('model') || text.includes('not found')) {
    return 'model_unavailable'
  }
  if (text.includes('failed to fetch') || text.includes('network') || text.includes('timeout')) {
    return 'network_error'
  }
  if (/api error 400(?:\D|$)/.test(text) || text.includes('base url') || text.includes('unsupported url')) {
    return 'bad_base_url'
  }
  return 'unknown'
}

function isEmptyResponseError(message: string): boolean {
  const text = message.toLowerCase()
  return text.includes('no response body') || text.includes('empty response') || text.includes('模型返回为空')
}

function hasProviderHttpStatusDetail(message: string): boolean {
  return /\bHTTP\s*[45]\d{2}\b/i.test(message) || /\bstatus[_ -]?code\s*=?\s*[45]\d{2}\b/i.test(message) || /\bbad response status code\s*[45]\d{2}\b/i.test(message)
}

/**
 * Maps a chat failure onto localized copy. Upstream provider text is never returned on
 * its own: it is appended as a detail behind the localized sentence so the message the
 * user reads always follows the selected language.
 */
export function toUserFacingError(message: string, code: ChatErrorCode = classifyChatError(message)): string {
  switch (code) {
    case 'access_denied':
    case 'client_restricted':
    case 'invalid_request':
    case 'endpoint_unavailable':
    case 'upstream_error':
      return composeUserFacingError(st(`messageBubble.error.${code}`), message)
    case 'bad_auth':
      return st('chatRunner.userError.badAuth')
    case 'credential_mismatch':
      return composeUserFacingError(st('chatRunner.userError.credentialMismatch'), message)
    case 'model_unavailable':
      return st('chatRunner.userError.modelUnavailable')
    case 'provider_cooldown':
      return st('messageBubble.errorDescription.provider_cooldown')
    case 'network_error':
      if (hasProviderHttpStatusDetail(message)) {
        return composeUserFacingError(st('chatRunner.userError.network'), message)
      }
      return isEmptyResponseError(message)
        ? st('chatRunner.userError.emptyResponse')
        : st('chatRunner.userError.network')
    case 'timeout':
      return st('chatRunner.userError.timeout')
    case 'rate_limited':
      return st('chatRunner.userError.rateLimited')
    case 'context_capacity':
      return st('messageBubble.error.context_capacity')
    case 'max_tokens_exceeded':
      return composeUserFacingError(st('chatRunner.userError.maxTokens'), message)
    case 'bad_base_url':
      return st('chatRunner.userError.badBaseUrl')
    case 'provider_conformance_blocked':
      return st('chatRunner.userError.providerConformanceBlocked')
    case 'missing_key':
      return composeUserFacingError(st('chatRunner.error.missingKey'), message)
    case 'disabled_provider':
      return composeUserFacingError(st('chatRunner.error.providerDisabled'), message)
    case 'unknown':
      return composeUserFacingError(st('chatRunner.error.sendFailed'), message)
  }
}
