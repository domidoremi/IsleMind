import {
  abortAllStreams,
  abortStream,
  clearActiveStream,
  clearAllStreamCleanupTasks,
  clearStreamCleanupTasks,
  hasActiveStream,
  listStreamCleanupTasks,
  registerStreamCleanupTask,
  setActiveStream,
  subscribeActiveStreams,
  type StreamCleanupTaskHandle,
} from './chatStreamLifecycle'

const conversationId = 'cleanup-conversation'

function task(id: string, overrides: Partial<StreamCleanupTaskHandle> = {}): StreamCleanupTaskHandle {
  return {
    id,
    conversationId,
    scope: 'agent-task',
    abortControllerLinked: true,
    cancel: jest.fn(),
    cleanupPartialArtifact: jest.fn(),
    ...overrides,
  }
}

afterEach(() => clearAllStreamCleanupTasks())

it('publishes stream membership changes after mutation and releases observers', () => {
  const handle = () => ({ controller: new AbortController(), messageId: 'reply' })
  const observed: boolean[] = []
  const unsubscribe = subscribeActiveStreams(() => observed.push(hasActiveStream(conversationId)))
  try {
    setActiveStream(conversationId, handle())
    setActiveStream(conversationId, handle())
    abortStream(conversationId)
    clearActiveStream(conversationId)
    setActiveStream(conversationId, handle())
    abortAllStreams()
    unsubscribe()
    setActiveStream(conversationId, handle())
    expect(observed).toEqual([true, false, true, false])
  } finally {
    unsubscribe()
    clearActiveStream(conversationId)
  }
})

describe.each([
  ['conversation', () => clearStreamCleanupTasks(conversationId)],
  ['all', clearAllStreamCleanupTasks],
] as const)('%s stream task cleanup', (_mode, clear) => {
  it('cleans each task once when a cancellation callback reenters cleanup', () => {
    let reentered = false
    const first = task('first', { cancel: jest.fn(() => {
      if (!reentered) {
        reentered = true
        clear()
      }
    }) })
    const second = task('second')
    registerStreamCleanupTask(first)
    registerStreamCleanupTask(second)

    clear()

    for (const entry of [first, second]) {
      expect(entry.cancel).toHaveBeenCalledTimes(1)
      expect(entry.cleanupPartialArtifact).toHaveBeenCalledTimes(1)
    }
    expect(listStreamCleanupTasks()).toEqual([])
  })

  it.each(['cancel', 'cleanupPartialArtifact'] as const)(
    'preserves a same-key replacement registered by %s', callback => {
      const replacement = task('replaced')
      const original = task('replaced', { [callback]: jest.fn(() => registerStreamCleanupTask(replacement)) })
      const releaseOriginal = registerStreamCleanupTask(original)

      clear()
      releaseOriginal()

      expect(listStreamCleanupTasks()).toEqual([replacement])
      expect(replacement.cancel).not.toHaveBeenCalled()
      expect(replacement.cleanupPartialArtifact).not.toHaveBeenCalled()
      clear()
      expect(replacement.cancel).toHaveBeenCalledTimes(1)
      expect(replacement.cleanupPartialArtifact).toHaveBeenCalledTimes(1)
      expect(listStreamCleanupTasks()).toEqual([])
    },
  )

  it('skips a stale snapshot entry replaced by an earlier cleanup callback', () => {
    const original = task('second')
    const replacement = task('second')
    registerStreamCleanupTask(task('first', { cancel: jest.fn(() => registerStreamCleanupTask(replacement)) }))
    registerStreamCleanupTask(original)

    clear()

    expect(original.cancel).not.toHaveBeenCalled()
    expect(original.cleanupPartialArtifact).not.toHaveBeenCalled()
    expect(replacement.cancel).not.toHaveBeenCalled()
    expect(listStreamCleanupTasks()).toEqual([replacement])
    clear()
    expect(replacement.cancel).toHaveBeenCalledTimes(1)
    expect(replacement.cleanupPartialArtifact).toHaveBeenCalledTimes(1)
  })

  it('still cleans partial artifacts and later tasks when callbacks throw', () => {
    const failing = task('failing', {
      cancel: jest.fn(() => { throw new Error('cancel failed') }),
      cleanupPartialArtifact: jest.fn(() => { throw new Error('artifact cleanup failed') }),
    })
    const later = task('later')
    registerStreamCleanupTask(failing)
    registerStreamCleanupTask(later)

    expect(clear).not.toThrow()
    for (const entry of [failing, later]) {
      expect(entry.cancel).toHaveBeenCalledTimes(1)
      expect(entry.cleanupPartialArtifact).toHaveBeenCalledTimes(1)
    }
    expect(listStreamCleanupTasks()).toEqual([])
  })
})

it('preserves tasks from other conversations during scoped cleanup', () => {
  const selected = task('selected')
  const other = task('other', { conversationId: 'other-conversation' })
  registerStreamCleanupTask(selected)
  registerStreamCleanupTask(other)

  clearStreamCleanupTasks(conversationId)

  expect(selected.cancel).toHaveBeenCalledTimes(1)
  expect(selected.cleanupPartialArtifact).toHaveBeenCalledTimes(1)
  expect(other.cancel).not.toHaveBeenCalled()
  expect(other.cleanupPartialArtifact).not.toHaveBeenCalled()
  expect(listStreamCleanupTasks()).toEqual([other])
})
