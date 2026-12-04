import { resolveGlobalGenerationStatus } from '../globalGenerationStatusState'

describe('resolveGlobalGenerationStatus', () => {
  it('does not read loaded messages when no response is streaming', () => {
    const readStatus = jest.fn(() => 'done')
    const messages = Array.from({ length: 1_000 }, (_, index) => ({
      id: `answer-${index}`, role: 'assistant', get status() { return readStatus() },
    }))

    expect(resolveGlobalGenerationStatus([{ id: 'history', messages }], new Map())).toBeNull()
    expect(readStatus).not.toHaveBeenCalled()
  })

  it('does not turn a retained paused response and stale stream key into live generation', () => {
    expect(resolveGlobalGenerationStatus([{
      id: 'conversation-1', title: 'Paused',
      messages: [{ id: 'assistant-1', role: 'assistant', status: 'streaming', responseLifecycle: { stage: 'paused' } }],
    }], new Map([['conversation-1:assistant-1', true]]))).toBeNull()
  })

  it('selects a live assistant stream without relying on the active page', () => {
    const status = resolveGlobalGenerationStatus([
      {
        id: 'conversation-1',
        title: 'Draft review',
        messages: [
          { id: 'user-1', role: 'user', status: 'done' },
          { id: 'assistant-1', role: 'assistant', status: 'streaming' },
        ],
      },
    ], new Map([['conversation-1:assistant-1', true]]))

    expect(status).toEqual({
      conversationId: 'conversation-1',
      conversationTitle: 'Draft review',
      messageId: 'assistant-1',
    })
  })

  it('ignores stale stream keys and terminal messages', () => {
    expect(resolveGlobalGenerationStatus([
      {
        id: 'conversation-1',
        title: 'Done',
        messages: [{ id: 'assistant-1', role: 'assistant', status: 'done' }],
      },
    ], new Map([['conversation-1:assistant-1', true]]))).toBeNull()
  })
})
