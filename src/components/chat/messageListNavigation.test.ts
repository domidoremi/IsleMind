import {
  buildAssistantNavigationItems,
  messageObservationKey,
  sampleAssistantNavigationIndices,
} from './messageListNavigation'

import type { Message } from '@/types/chatContracts'

function message(id: string, role: Message['role'], content = 'one\n\ntwo'): Message {
  return {
    id,
    role,
    content,
    timestamp: 0,
    status: 'done',
  }
}

describe('message list navigation', () => {
  it('keeps completed versions in the same unread slot while a new attempt has its own arrival', () => {
    const original = message('answer', 'assistant')
    const alternative = { ...original, id: 'new-answer', answerVersionOf: original.id }
    expect(messageObservationKey(alternative)).toBe(messageObservationKey(original))
    expect(messageObservationKey({ ...alternative, status: 'streaming' })).toBe('new-answer')
  })
  it('indexes assistant replies without changing their message-list positions', () => {
    const items = buildAssistantNavigationItems([
      message('u-1', 'user', 'question'),
      message('a-1', 'assistant'),
      message('u-2', 'user', 'follow up'),
      message('a-2', 'assistant', 'answer'),
    ])

    expect(items).toEqual([
      {
        messageId: 'a-1',
        messageIndex: 1,
        assistantIndex: 1,
        assistantCount: 2,
        paragraphCount: 2,
      },
      {
        messageId: 'a-2',
        messageIndex: 3,
        assistantIndex: 2,
        assistantCount: 2,
        paragraphCount: 1,
      },
    ])
  })

  it('counts only visible assistant paragraphs without reinterpreting the user message', () => {
    const internal = '<IsleMind_Tool_Call>Hidden first paragraph.\n\n<think>Hidden second paragraph.</think></islemind_tool_call>'
    const question = message('u-1', 'user', internal)
    const reply = { ...message('a-1', 'assistant'), responseText: `${internal}\n\nVisible reply.` }
    const hiddenOnly = message('a-2', 'assistant', internal)

    expect(buildAssistantNavigationItems([question, reply, hiddenOnly])).toEqual([
      { messageId: 'a-1', messageIndex: 1, assistantIndex: 1, assistantCount: 2, paragraphCount: 1 },
      { messageId: 'a-2', messageIndex: 2, assistantIndex: 2, assistantCount: 2, paragraphCount: 0 },
    ])
    expect(question.content).toBe(internal)
  })

  it('keeps the first, last, and active markers while bounding long tracks', () => {
    const markers = sampleAssistantNavigationIndices(500, 317, 12)

    expect(markers.length).toBeLessThanOrEqual(12)
    expect(markers[0]).toBe(0)
    expect(markers.at(-1)).toBe(499)
    expect(markers).toContain(317)
    expect([...markers].sort((left, right) => left - right)).toEqual(markers)
  })

  it('normalizes empty and small marker sets', () => {
    expect(sampleAssistantNavigationIndices(0)).toEqual([])
    expect(sampleAssistantNavigationIndices(3, 2, 2)).toEqual([0, 1, 2])
  })
})
