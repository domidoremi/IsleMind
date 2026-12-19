import {
  assertConversationUnlocked,
  getConversationLockRevision,
  isConversationLocked,
  lockConversation,
  resetConversationLocksForTests,
  subscribeConversationLocks,
} from './conversationLock'

describe('conversation lock', () => {
  beforeEach(() => {
    resetConversationLocksForTests()
  })

  it('supports nested owners and idempotent release', () => {
    const firstRelease = lockConversation('conversation-1')
    const secondRelease = lockConversation('conversation-1')

    expect(isConversationLocked('conversation-1')).toBe(true)
    expect(() => assertConversationUnlocked('conversation-1')).toThrow('conversation_locked_during_context_compression')

    firstRelease()
    firstRelease()
    expect(isConversationLocked('conversation-1')).toBe(true)

    secondRelease()
    expect(isConversationLocked('conversation-1')).toBe(false)
    expect(() => assertConversationUnlocked('conversation-1')).not.toThrow()
  })

  it('uses the same normalized identity when acquiring and checking a lock', () => {
    const release = lockConversation(' conversation-3 ')

    expect(isConversationLocked('conversation-3')).toBe(true)
    expect(isConversationLocked(' conversation-3 ')).toBe(true)
    expect(() => assertConversationUnlocked(' conversation-3 ')).toThrow('conversation_locked_during_context_compression')

    release()
    expect(isConversationLocked('conversation-3')).toBe(false)
  })

  it('notifies subscribers when lock state changes', () => {
    const listener = jest.fn()
    const unsubscribe = subscribeConversationLocks(listener)

    const release = lockConversation('conversation-2')
    release()
    unsubscribe()
    lockConversation('conversation-2')()

    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('notifies a subscriber only once when it resubscribes during an update', () => {
    let calls = 0
    let unsubscribe: () => void = () => undefined
    const listener = jest.fn(() => {
      calls += 1
      if (calls === 1) {
        unsubscribe()
        unsubscribe = subscribeConversationLocks(listener)
      }
    })
    unsubscribe = subscribeConversationLocks(listener)
    const initialRevision = getConversationLockRevision()
    let release: (() => void) | undefined

    try {
      release = lockConversation('conversation-resubscribe')

      expect(getConversationLockRevision()).toBe(initialRevision + 1)
      expect(listener).toHaveBeenCalledTimes(1)
      expect(isConversationLocked('conversation-resubscribe')).toBe(true)

      release()
      expect(listener).toHaveBeenCalledTimes(2)
      expect(isConversationLocked('conversation-resubscribe')).toBe(false)
    } finally {
      unsubscribe()
      release?.()
    }
  })

  it('defers a subscriber added during notification until the next update', () => {
    const added = jest.fn()
    let unsubscribeAdded: () => void = () => undefined
    const unsubscribeFirst = subscribeConversationLocks(() => {
      unsubscribeAdded = subscribeConversationLocks(added)
    })
    let release: (() => void) | undefined

    try {
      release = lockConversation('conversation-add-subscriber')
      expect(added).not.toHaveBeenCalled()

      release()
      expect(added).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribeFirst()
      unsubscribeAdded()
      release?.()
    }
  })

  it('skips a subscriber removed before its turn in the notification', () => {
    const removed = jest.fn()
    let unsubscribeRemoved: () => void = () => undefined
    const unsubscribeFirst = subscribeConversationLocks(() => unsubscribeRemoved())
    unsubscribeRemoved = subscribeConversationLocks(removed)
    const later = jest.fn()
    const unsubscribeLater = subscribeConversationLocks(later)
    let release: (() => void) | undefined

    try {
      release = lockConversation('conversation-remove-subscriber')
      expect(removed).not.toHaveBeenCalled()
      expect(later).toHaveBeenCalledTimes(1)

      release()
      expect(removed).not.toHaveBeenCalled()
      expect(later).toHaveBeenCalledTimes(2)
    } finally {
      unsubscribeFirst()
      unsubscribeRemoved()
      unsubscribeLater()
      release?.()
    }
  })

  it('keeps ownership releasable and notifies other subscribers when an observer throws', () => {
    const conversationId = 'conversation-observer-error'
    const failingListener = jest.fn(() => { throw new Error('Synthetic observer failure') })
    const states: boolean[] = []
    const unsubscribeFailing = subscribeConversationLocks(failingListener)
    const unsubscribeHealthy = subscribeConversationLocks(() => {
      states.push(isConversationLocked(conversationId))
    })
    let release: (() => void) | undefined

    try {
      release = lockConversation(conversationId)
      expect(isConversationLocked(conversationId)).toBe(true)
      expect(states).toEqual([true])

      release()
      expect(isConversationLocked(conversationId)).toBe(false)
      expect(states).toEqual([true, false])

      release()
      expect(failingListener).toHaveBeenCalledTimes(2)
      expect(states).toEqual([true, false])
    } finally {
      unsubscribeFailing()
      unsubscribeHealthy()
      release?.()
      resetConversationLocksForTests()
    }
  })
})
