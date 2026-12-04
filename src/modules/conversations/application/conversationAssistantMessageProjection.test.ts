import { createConversationAssistantMessageProjectionPolicy } from './conversationAssistantMessageProjection'

describe('conversation assistant message projection identity', () => {
  it.each(['', '   '])('keeps a failed turn without provider output unmeasured (%j)', content => {
    const estimate = jest.fn(() => ({ source: 'estimated' as const, outputTokens: 99 }))
    const policy = createConversationAssistantMessageProjectionPolicy({ buildEstimatedUsage: estimate, estimateTextTokens: () => 99 })
    const plan = policy.buildFailurePlan({ message: { id: 'a', role: 'assistant', content, status: 'streaming', timestamp: 1 },
      content: 'Admission denied', errorCode: 'access_denied', completedAt: 10 })
    expect(plan.messagePatch.usage).toBeUndefined()
    expect(plan.messagePatch.tokenCount).toBeUndefined()
    expect(plan.messagePatch.estimatedTokens).toBeUndefined()
    expect(plan.messagePatch.usageAccounting).toBe('provider-attempts')
    expect(estimate).not.toHaveBeenCalled()
  })

  it('does not count an existing error explanation as provider output on repeated failure projection', () => {
    const estimate = jest.fn(() => ({ source: 'estimated' as const }))
    const policy = createConversationAssistantMessageProjectionPolicy({ buildEstimatedUsage: estimate, estimateTextTokens: () => 99 })
    const plan = policy.buildFailurePlan({ message: { id: 'a', role: 'assistant', content: 'Old error', responseText: 'Old error',
      status: 'error', timestamp: 1, usage: { source: 'estimated', totalTokens: 42 } },
      content: 'New error', errorCode: 'unknown', completedAt: 10 })
    expect(plan.messagePatch).toMatchObject({ content: 'New error', usage: undefined, tokenCount: undefined, errorHasPartialResponse: false })
    expect(estimate).not.toHaveBeenCalled()
  })

  it('estimates only the actual partial response and keeps reported input-only usage incomplete', () => {
    const estimate = jest.fn(() => ({ source: 'estimated' as const, outputTokens: 2 }))
    const policy = createConversationAssistantMessageProjectionPolicy({ buildEstimatedUsage: estimate, estimateTextTokens: text => text.length })
    const input = { message: { id: 'a', role: 'assistant' as const, content: 'partial', status: 'streaming' as const, timestamp: 1 },
      content: 'Server failed', errorCode: 'unknown' as const, completedAt: 10 }
    expect(policy.buildFailurePlan(input).messagePatch).toMatchObject({ content: 'partial', tokenCount: 2, errorHasPartialResponse: true })
    expect(estimate).toHaveBeenCalledWith([], 'partial')
    estimate.mockClear()
    const reported = policy.buildFailurePlan({ ...input, message: { ...input.message, content: '' }, providerUsage: { source: 'provider', inputTokens: 10 } })
    expect(reported.messagePatch.usage).toEqual({ source: 'provider', inputTokens: 10 })
    expect(reported.messagePatch.tokenCount).toBeUndefined()
    expect(estimate).not.toHaveBeenCalled()
  })

  it('retains partial answer text and provider usage on failed or incomplete streams', () => {
    const buildEstimatedUsage = jest.fn(() => ({ source: 'estimated' as const, outputTokens: 99 }))
    const policy = createConversationAssistantMessageProjectionPolicy({
      buildEstimatedUsage, estimateTextTokens: () => 99,
    })
    const plan = policy.buildFailurePlan({
      conversation: { messages: [] },
      message: { id: 'partial', role: 'assistant', content: 'Already shown answer',
        timestamp: 1, status: 'streaming', startedAt: 1 },
      content: 'The provider stopped at its output limit.',
      errorCode: 'max_tokens_exceeded', providerId: 'provider', completedAt: 10,
      providerUsage: { source: 'provider', inputTokens: 12, outputTokens: 4 },
    })
    expect(plan.messagePatch).toMatchObject({
      status: 'error', content: 'Already shown answer', responseText: 'Already shown answer',
      usage: { source: 'provider', inputTokens: 12, outputTokens: 4 },
      tokenCount: 4, estimatedTokens: false, errorCode: 'max_tokens_exceeded',
    })
    expect(plan.taskCompletion.error).toBe('The provider stopped at its output limit.')
    expect(buildEstimatedUsage).not.toHaveBeenCalled()
  })

  it('projects the provider and model that actually completed the response', () => {
    const policy = createConversationAssistantMessageProjectionPolicy({
      buildEstimatedUsage: () => ({ source: 'estimated', outputTokens: 4, totalTokens: 7 }),
      estimateTextTokens: () => 4,
    })
    const outcome = policy.buildSuccessPlan({
      conversation: { messages: [] },
      message: {
        id: 'assistant-1',
        role: 'assistant',
        content: '',
        timestamp: 1,
        status: 'streaming',
        startedAt: 1,
      },
      outputText: 'done',
      citations: [],
      providerId: 'anthropic-fallback',
      model: 'claude-sonnet-4-5',
      completedAt: 10,
    })

    expect(outcome.kind).toBe('project')
    if (outcome.kind !== 'project') return
    expect(outcome.messagePatch).toEqual(expect.objectContaining({
      providerId: 'anthropic-fallback',
      model: 'claude-sonnet-4-5',
    }))
  })
})
