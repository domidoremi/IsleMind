import { render } from '@testing-library/react-native'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { ChatWorkspace } from '@/components/chat/ChatWorkspace'
import en from '@/i18n/resources/en.json'
import type { Conversation } from '@/types/chatContracts'
import { RuntimeRepairConversationWorkspace } from './RuntimeRepairConversationWorkspace'

jest.mock('@/components/chat/ChatWorkspace', () => ({ ChatWorkspace: jest.fn(() => null) }))

it('keeps the original request and the visible failure in the repair draft and replay payload', async () => {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, interpolation: { escapeValue: false } })
  const request = 'Review the literal markup <think>example</think>.'
  const hidden = `<islemind_tool_call>${'INTERNAL RESPONSE FIXTURE '.repeat(30)}</islemind_tool_call>`
  const conversation: Conversation = {
    id: 'conversation', title: 'Synthetic repair', messages: [
      { id: 'user', role: 'user', content: request, status: 'done', timestamp: 1 },
      { id: 'reply', role: 'assistant', content: 'Old answer.', status: 'error', timestamp: 2, errorHasPartialResponse: true,
        responseText: `${hidden}The request timed out.`, toolCalls: [{
          id: 'tool', type: 'tool', status: 'error', title: '<think>INTERNAL TITLE FIXTURE</think>Read failure',
          content: '<tool_call>INTERNAL TRACE FIXTURE</tool_call>Retryable read error.',
        }],
      },
    ],
    providerId: null, model: null, systemPrompt: '', temperature: 0, maxTokens: 100, createdAt: 1, updatedAt: 2,
  }
  await render(<I18nextProvider i18n={i18n}>
    <RuntimeRepairConversationWorkspace conversation={conversation} active params={{ source: 'runtime-repair' }} onHistory={jest.fn()} />
  </I18nextProvider>)

  const props = jest.mocked(ChatWorkspace).mock.calls.at(-1)?.[0]
  const payload = JSON.parse(props?.runtimeRepairIntent?.payloadJson ?? '{}')
  expect(payload).toMatchObject({ previousUserMessage: request, failureSummary: 'error · The request timed out. · Read failure: Retryable read error.' })
  expect(props?.initialDraft).toContain(request)
  expect(props?.initialDraft).toContain('The request timed out.')
  expect(props?.initialDraft).not.toMatch(/INTERNAL (?:RESPONSE|TITLE|TRACE) FIXTURE|Old answer/)
})
