import {
  createAssistantConversationDetachedWorkRegistry,
  type AssistantConversationDetachedWorkLease,
} from './assistantConversationDetachedWorkRegistry'

describe('assistant conversation detached work registry', () => {
  it('keeps reentrant leases cancellable when aborting the prior lease', () => {
    const registry = createAssistantConversationDetachedWorkRegistry()
    const first = registry.acquire({ conversationId: 'conversation', workId: 'memory-extraction' })
    let reentrant: AssistantConversationDetachedWorkLease | undefined
    first.signal.addEventListener('abort', () => {
      reentrant = registry.acquire({ conversationId: 'conversation', workId: 'memory-extraction' })
    })

    const outer = registry.acquire({ conversationId: 'conversation', workId: 'memory-extraction' })

    expect(first.signal.aborted).toBe(true)
    expect(reentrant).toBeDefined()
    expect(reentrant?.signal.aborted).toBe(false)

    registry.cancelConversation('conversation')
    expect(outer.signal.aborted).toBe(true)
    expect(reentrant?.signal.aborted).toBe(true)
  })
})
