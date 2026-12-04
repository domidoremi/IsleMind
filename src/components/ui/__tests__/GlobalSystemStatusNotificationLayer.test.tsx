import { act, render, waitFor } from '@testing-library/react-native'
import type { Message } from '@/types/chatContracts'

import { GlobalSystemStatusNotificationLayer } from '../GlobalSystemStatusNotificationLayer'

let mockNotificationsEnabled = false
let mockConversations: { id: string; title: string; messages: Message[] }[] = []
let mockActiveStreams = new Map<string, boolean>()
const mockClearNotification = jest.fn(async (_options?: unknown) => ({ shown: false, reason: 'cleared', backgroundReliable: false }))
const mockUpdateNotification = jest.fn(async (_payload?: unknown, _options?: unknown) => ({
  shown: true,
  reason: 'shown',
  backgroundReliable: false,
}))

jest.mock('@/bootstrap/androidStatusNotification', () => ({
  clearAndroidStatusNotification: (options?: unknown) => mockClearNotification(options),
  updateAndroidStatusNotification: (payload: unknown, options?: unknown) => mockUpdateNotification(payload, options),
}))

jest.mock('@/store/settingsStore', () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) => selector({
    settings: { systemStatusNotificationsEnabled: mockNotificationsEnabled },
  }),
}))

jest.mock('@/store/chatStore', () => ({
  useChatStore: (selector: (state: unknown) => unknown) => selector({ conversations: mockConversations }),
}))

jest.mock('@/store/chatStreamingStore', () => ({
  useChatStreamingStore: (selector: (state: unknown) => unknown) => selector({ activeStreams: mockActiveStreams }),
}))

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

describe('GlobalSystemStatusNotificationLayer', () => {
  beforeEach(() => {
    mockNotificationsEnabled = false
    mockConversations = []
    mockActiveStreams = new Map()
    mockClearNotification.mockClear()
    mockUpdateNotification.mockClear()
  })

  it('keeps the native bridge deferred until notifications have been enabled', async () => {
    const view = await render(<GlobalSystemStatusNotificationLayer />)

    await act(async () => Promise.resolve())
    expect(mockClearNotification).not.toHaveBeenCalled()
    expect(mockUpdateNotification).not.toHaveBeenCalled()

    mockNotificationsEnabled = true
    await view.rerender(<GlobalSystemStatusNotificationLayer />)
    mockNotificationsEnabled = false
    await view.rerender(<GlobalSystemStatusNotificationLayer />)

    await waitFor(() => expect(mockClearNotification).toHaveBeenCalledTimes(1))
  })

  it('clears live progress for a paused response without reporting completion, and shows it again when resumed', async () => {
    mockNotificationsEnabled = true
    const answer: Message = { id: 'answer', role: 'assistant', status: 'streaming', content: '', timestamp: 1 }
    const chat = { id: 'chat', title: 'Draft review', messages: [answer] }
    const owner = 'chat-generation:chat:answer'
    mockConversations = [chat]
    mockActiveStreams = new Map([['chat:answer', true]])
    const view = await render(<GlobalSystemStatusNotificationLayer />)
    expect(mockUpdateNotification).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'generating' }), { owner, enabled: true })

    // The projection first flushes and releases the stream, then marks the message paused.
    mockActiveStreams = new Map()
    await view.rerender(<GlobalSystemStatusNotificationLayer />)
    expect(mockClearNotification).not.toHaveBeenCalled()

    mockConversations = [{ ...chat, messages: [{ ...answer,
      responseLifecycle: { stage: 'paused', startedAt: 1, stageStartedAt: 2, history: [{ stage: 'paused', startedAt: 2 }] },
    }] }]
    await view.rerender(<GlobalSystemStatusNotificationLayer />)
    expect(mockClearNotification).toHaveBeenCalledWith({ owner })
    expect(mockUpdateNotification).toHaveBeenCalledTimes(1)

    mockConversations = [chat]
    mockActiveStreams = new Map([['chat:answer', true]])
    await view.rerender(<GlobalSystemStatusNotificationLayer />)
    expect(mockUpdateNotification).toHaveBeenCalledTimes(2)
    expect(mockUpdateNotification).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'generating' }), { owner, enabled: true })
  })

  it('links both progress and completion notifications to one exact imported conversation', async () => {
    mockNotificationsEnabled = true
    const answer: Message = { id: 'answer', role: 'assistant', status: 'streaming', content: '', timestamp: 1 }
    const conversationId = 'legacy/import?part=2#note%2F'
    const chat = { id: conversationId, title: 'Imported chat', messages: [answer] }
    const deepLink = 'islemind://chat/legacy%252Fimport%253Fpart%253D2%2523note%25252F'
    mockConversations = [chat]
    mockActiveStreams = new Map([[`${conversationId}:answer`, true]])
    const view = await render(<GlobalSystemStatusNotificationLayer />)
    expect(mockUpdateNotification).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'generating', conversationId, deepLink }), expect.anything())

    mockConversations = [{ ...chat, messages: [{ ...answer, status: 'done' }] }]
    mockActiveStreams = new Map()
    await view.rerender(<GlobalSystemStatusNotificationLayer />)
    expect(mockUpdateNotification).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'completed', conversationId, deepLink }), expect.anything())
  })

  it.each(['unrelated update', 'new generation'] as const)('handles notification expiry after: %s', async change => {
    jest.useFakeTimers()
    mockNotificationsEnabled = true
    const answer: Message = { id: 'answer', role: 'assistant', status: 'streaming', content: '', timestamp: 1 }
    const chat = { id: 'first', title: 'First chat', messages: [answer] }
    mockConversations = [chat]
    mockActiveStreams = new Map([['first:answer', true]])

    try {
      const view = await render(<GlobalSystemStatusNotificationLayer />)
      expect(mockUpdateNotification).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'generating' }), { owner: 'chat-generation:first:answer', enabled: true })

      const finished = { ...chat, messages: [{ ...answer, status: 'done' as const, content: 'Synthetic answer' }] }
      mockConversations = [finished]
      mockActiveStreams = new Map()
      await view.rerender(<GlobalSystemStatusNotificationLayer />)
      expect(mockUpdateNotification).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'completed' }), { owner: 'chat-generation:first:answer', enabled: true })

      await act(async () => { await jest.advanceTimersByTimeAsync(1_000) })
      const next = { id: 'second', title: 'Another chat', messages: change === 'new generation' ? [answer] : [] }
      mockConversations = [finished, next]
      if (change === 'new generation') mockActiveStreams = new Map([['second:answer', true]])
      await view.rerender(<GlobalSystemStatusNotificationLayer />)
      await act(async () => { await jest.advanceTimersByTimeAsync(10_999) })
      expect(mockClearNotification).not.toHaveBeenCalled()
      await act(async () => { await jest.advanceTimersByTimeAsync(1) })

      if (change === 'new generation') {
        expect(mockUpdateNotification).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'generating' }), { owner: 'chat-generation:second:answer', enabled: true })
        expect(mockClearNotification).not.toHaveBeenCalled()
      } else {
        expect(mockClearNotification).toHaveBeenCalledTimes(1)
        expect(mockClearNotification).toHaveBeenCalledWith({ owner: 'chat-generation:first:answer' })
      }
      await view.unmount()
    } finally {
      jest.useRealTimers()
    }
  })
})
