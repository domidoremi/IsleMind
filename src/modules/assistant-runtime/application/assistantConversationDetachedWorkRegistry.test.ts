import {
  createAssistantConversationDetachedWorkRegistry,
  type AssistantConversationDetachedWorkLease,
} from './assistantConversationDetachedWorkRegistry'

describe('assistant conversation detached work registry', () => {
  it.each(['cancelConversation', 'cancelAll'] as const)('%s cancels the full batch despite synchronous listeners', mode => {
    const registry = createAssistantConversationDetachedWorkRegistry()
    const job = { conversationId: 'a', workId: 'first' }
    const first = registry.acquire(job)
    const second = registry.acquire({ ...job, workId: 'second' })
    let replacement: AssistantConversationDetachedWorkLease | undefined
    let other: AssistantConversationDetachedWorkLease | undefined
    first.signal.addEventListener('abort', () => {
      second.release()
      replacement = registry.acquire(job)
      other = registry.acquire({ ...job, conversationId: 'b' })
    })

    if (mode === 'cancelAll') registry.cancelAll()
    else registry.cancelConversation('a')

    expect(second.signal.aborted).toBe(true)
    expect(replacement?.signal.aborted).toBe(true)
    expect(other?.signal.aborted).toBe(mode === 'cancelAll')
    const next = registry.acquire(job)
    expect(next.signal.aborted).toBe(false)
    registry.cancelAll()
    expect(next.signal.aborted).toBe(true)
    expect(other?.signal.aborted).toBe(true)
  })

  it('keeps later conversations in the global batch across nested cancellation and release', () => {
    const registry = createAssistantConversationDetachedWorkRegistry()
    const first = registry.acquire({ conversationId: 'a', workId: 'first' })
    const second = registry.acquire({ conversationId: 'b', workId: 'second' })
    let nested: AssistantConversationDetachedWorkLease | undefined
    first.signal.addEventListener('abort', () => {
      second.settle()
      registry.cancelAll()
      nested = registry.acquire({ conversationId: 'c', workId: 'nested' })
    })

    registry.cancelAll()
    expect(second.signal.aborted).toBe(true)
    expect(nested?.signal.aborted).toBe(true)
  })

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
