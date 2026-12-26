import { planUnifiedConversationCapabilities } from './unifiedConversationCapabilityPolicy'

describe('unified conversation Web admission', () => {
  it.each(['今天的天气', 'What is the latest news?', 'Search for current information'])(
    'keeps an explicit non-admission authoritative for %s',
    text => {
      const plan = planUnifiedConversationCapabilities({
        conversationId: 'web-not-admitted', text, webEnabled: true, webRequested: false,
        retrievalEnabled: true, workspaceAvailable: true,
      })

      expect(plan.web).toBe(false)
      expect(plan.lanes).toEqual(['chat', 'local-state', 'retrieval'])
      expect(plan.reasons).not.toContain('web-admitted')
      expect(plan.reasons).not.toContain('current-information-cue')
    },
  )

  it.each(['今天的天气', 'What is the latest news?'])(
    'uses a current-information cue only when admission is unspecified for %s',
    text => {
      const plan = planUnifiedConversationCapabilities({
        conversationId: 'web-unspecified', text, webEnabled: true,
      })

      expect(plan.web).toBe(true)
      expect(plan.lanes).toEqual(['chat', 'web'])
      expect(plan.reasons).toContain('current-information-cue')
    },
  )

  it('retains an explicitly admitted Web lane without a text cue', () => {
    const plan = planUnifiedConversationCapabilities({
      conversationId: 'web-admitted', text: 'Continue.', webEnabled: true, webRequested: true,
    })

    expect(plan.web).toBe(true)
    expect(plan.lanes).toEqual(['chat', 'web'])
    expect(plan.reasons).toContain('web-admitted')
    expect(plan.reasons).not.toContain('current-information-cue')
  })

  it.each([true, false, undefined])('keeps disabled Web unavailable with admission %s', webRequested => {
    const plan = planUnifiedConversationCapabilities({
      conversationId: 'web-disabled', text: '今天的最新新闻', webEnabled: false, webRequested,
    })

    expect(plan.web).toBe(false)
    expect(plan.lanes).toEqual(['chat'])
    expect(plan.reasons).toEqual([])
  })

  it('does not infer a Web lane from ordinary text', () => {
    const plan = planUnifiedConversationCapabilities({
      conversationId: 'ordinary-chat', text: 'Continue.', webEnabled: true,
    })

    expect(plan.web).toBe(false)
    expect(plan.lanes).toEqual(['chat'])
  })
})
