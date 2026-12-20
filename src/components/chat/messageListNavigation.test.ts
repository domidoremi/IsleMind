import {
  buildAssistantNavigationItems,
  createAssistantNavigationItemsBuilder,
  messageObservationKey,
  sampleAssistantNavigationIndices,
} from './messageListNavigation'

import type { Message } from '@/types/chatContracts'
import * as visibleText from '@/services/chatInternalOutputGuard'
import { getServiceLanguage, setServiceLanguage } from '@/i18n/service'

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

  describe.each([
    ['uncached', () => buildAssistantNavigationItems],
    ['cached', createAssistantNavigationItemsBuilder],
  ] as const)('%s paragraph counts', (_label, createBuilder) => {
    it.each([
      ['LF blank line', 'first\n\nsecond', 2],
      ['CRLF blank line', 'first\r\n\r\nsecond', 2],
      ['CR blank line', 'first\r\rsecond', 2],
      ['spaces in a blank line', 'first\n  \nsecond', 2],
      ['tabs in a blank line', 'first\r\n\t\r\nsecond', 2],
      ['mixed blank lines', 'first\r\n \n\t\rsecond\r\rthird', 3],
      ['LF soft break', 'first\nsecond', 1],
      ['CRLF soft break', 'first\r\nsecond', 1],
      ['CR soft break', 'first\rsecond', 1],
      ['blank reply', ' \r\n\t\r\n ', 0],
    ])('handles %s', (_description, content, expected) => {
      const build = createBuilder()
      const reply = message('reply', 'assistant', content)
      expect(build([reply])[0].paragraphCount).toBe(expected)
      expect(build([reply])[0].paragraphCount).toBe(expected)
    })
  })

  it('keeps the first, last, and active markers while bounding long tracks', () => {
    const markers = sampleAssistantNavigationIndices(500, 317, 12)

    expect(markers.length).toBeLessThanOrEqual(12)
    expect(markers[0]).toBe(0)
    expect(markers.at(-1)).toBe(499)
    expect(markers).toContain(317)
    expect([...markers].sort((left, right) => left - right)).toEqual(markers)
  })

  it('does not reread stable history while a streamed reply grows', () => {
    const read = jest.spyOn(visibleText, 'readVisibleChatMessageText')
    try {
      const build = createAssistantNavigationItemsBuilder()
      const history = message('history', 'assistant')
      const streaming = { ...message('live', 'assistant', 'first'), status: 'streaming' as const }
      build([history, streaming])
      const next = { ...streaming, content: 'first\n\nsecond\n\nthird' }
      expect(build([history, next]).map(item => item.paragraphCount)).toEqual([2, 3])
      expect(read.mock.calls.filter(([source]) => source === history)).toHaveLength(1)
      expect(read).toHaveBeenCalledWith(next)
    } finally { read.mockRestore() }
  })

  it('refreshes counts when the same message changes its visible source or error state', () => {
    const build = createAssistantNavigationItemsBuilder()
    const reply = message('reply', 'assistant')
    const count = () => build([reply])[0].paragraphCount
    expect(count()).toBe(2)
    reply.content = 'first\n\nsecond\n\nthird'
    expect(count()).toBe(3)
    reply.responseText = ''
    expect(count()).toBe(0)
    reply.responseText = undefined
    expect(count()).toBe(3)
    reply.responseText = 'first\n\nsecond'
    expect(count()).toBe(2)
    reply.content = 'Superseded content'
    expect(count()).toBe(2)
    reply.status = 'error'
    reply.errorCode = 'timeout'
    expect(count()).toBe(1)
    reply.errorHasPartialResponse = true
    expect(count()).toBe(2)
    reply.errorHasPartialResponse = false
    expect(count()).toBe(1)
    const read = jest.spyOn(visibleText, 'readVisibleChatMessageText')
    try {
      reply.errorCode = 'network_error'
      expect(count()).toBe(1)
      expect(read).toHaveBeenCalledTimes(1)
      reply.status = 'done'
      expect(count()).toBe(2)
    } finally { read.mockRestore() }
  })

  it('rebuilds positions after reorder or deletion and separates messages with the same ID', () => {
    const build = createAssistantNavigationItemsBuilder()
    const first = message('first', 'assistant')
    const second = message('second', 'assistant', 'second')
    const question = message('question', 'user')
    build([first, question, second])
    expect(build([question, second, first])).toEqual(buildAssistantNavigationItems([question, second, first]))
    expect(build([first])).toEqual([{ messageId: 'first', messageIndex: 0, assistantIndex: 1, assistantCount: 1, paragraphCount: 2 }])
    expect(build([{ ...first, content: 'Replacement' }])[0].paragraphCount).toBe(1)
    expect(build([first])[0].paragraphCount).toBe(2)
    expect(createAssistantNavigationItemsBuilder()([{ ...first, content: '' }])[0].paragraphCount).toBe(0)
  })

  it('rereads localized completed and error replies after the service language changes', () => {
    const originalLanguage = getServiceLanguage()
    const read = jest.spyOn(visibleText, 'readVisibleChatMessageText')
    try {
      setServiceLanguage('en')
      const build = createAssistantNavigationItemsBuilder()
      const replies: Message[] = [
        { ...message('error', 'assistant'), status: 'error', errorCode: 'timeout' },
        message('receipt', 'assistant', JSON.stringify({ opened: true, target: 'alarm', hour: 9, minutes: 30 })),
        message('hidden', 'assistant', '<think>Hidden first.\n\nHidden second.</think>'),
      ]
      expect(build(replies).map(item => item.paragraphCount)).toEqual([1, 1, 0])
      read.mockClear()
      setServiceLanguage('ja')
      const next = build(replies)
      expect(read).toHaveBeenCalledTimes(3)
      expect(next).toEqual(buildAssistantNavigationItems(replies))
    } finally {
      setServiceLanguage(originalLanguage)
      read.mockRestore()
    }
  })

  it('normalizes empty and small marker sets', () => {
    expect(sampleAssistantNavigationIndices(0)).toEqual([])
    expect(sampleAssistantNavigationIndices(3, 2, 2)).toEqual([0, 1, 2])
  })
})
