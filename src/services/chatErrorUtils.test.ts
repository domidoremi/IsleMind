import { classifyChatError, toUserFacingError } from './chatErrorUtils'

jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))

describe('classifyChatError', () => {
  test.each([
    ['max_tokens: 14010 requested', 'max_tokens_exceeded'],
    ['context length 14030 tokens', 'max_tokens_exceeded'],
    ['max_completion_tokens: 42900 requested', 'max_tokens_exceeded'],
    ['Provider request 14010 failed', 'unknown'],
    ['Provider request 4010 failed', 'unknown'],
    ['Provider request 14030 failed', 'unknown'],
    ['Provider request 4030 failed', 'unknown'],
    ['Provider request 14290 failed', 'unknown'],
    ['Provider request 4290 failed', 'unknown'],
    ['Provider request 14040 failed', 'unknown'],
    ['Provider request 4040 failed', 'unknown'],
    ['API error 4000', 'unknown'],
  ])('does not mistake a longer number in %s for an HTTP status', (message, expected) => {
    expect(classifyChatError(message)).toBe(expected)
  })

  test.each([
    ['401', 'bad_auth'],
    ['HTTP401', 'bad_auth'],
    ['HTTP 403', 'bad_auth'],
    ['status_code=403', 'bad_auth'],
    ['429', 'rate_limited'],
    ['HTTP429', 'rate_limited'],
    ['status=429, retry later', 'rate_limited'],
    ['404', 'model_unavailable'],
    ['HTTP404', 'model_unavailable'],
    ['request failed (404)', 'model_unavailable'],
    ['API error 400', 'bad_base_url'],
    ['API error 400: request rejected', 'bad_base_url'],
  ])('preserves status classification for %s', (message, expected) => {
    expect(classifyChatError(message)).toBe(expected)
  })

  test.each([
    ['Unauthorized request 14040', 'bad_auth'],
    ['Rate limit reached after 14010 tokens', 'rate_limited'],
    ['Model not found for request 14290', 'model_unavailable'],
    ['Unsupported URL for request 14040', 'bad_base_url'],
  ])('still recognizes descriptive errors in %s', (message, expected) => {
    expect(classifyChatError(message)).toBe(expected)
  })
})

describe('toUserFacingError', () => {
  it.each(['No response body', 'EMPTY RESPONSE', '模型返回为空'])('uses empty-response guidance for %s', message => {
    expect(classifyChatError(message)).toBe('network_error')
    expect(toUserFacingError(message)).toBe('chatRunner.userError.emptyResponse')
  })

  it('keeps generic network guidance for failures that are not empty responses', () => {
    expect(toUserFacingError('Network request failed')).toBe('chatRunner.userError.network')
  })

  it.each(['Empty response (HTTP 502)', '模型返回为空 (status_code=502)'])('preserves provider status detail in %s', message => {
    expect(toUserFacingError(message)).toBe('chatRunner.userError.network\n(' + message + ')')
  })

  it('keeps token-limit guidance and provider detail when the limit contains an auth status', () => {
    expect(toUserFacingError('max_tokens: 14010 requested')).toBe(
      'chatRunner.userError.maxTokens\n(max_tokens: 14010 requested)',
    )
  })

  it('keeps unknown failures available as detail when a request number contains a rate status', () => {
    expect(toUserFacingError('Provider request 14290 failed')).toBe(
      'chatRunner.error.sendFailed\n(Provider request 14290 failed)',
    )
  })
})
