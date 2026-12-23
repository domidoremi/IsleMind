import { renderHook } from '@testing-library/react-native'
import type { TFunction } from 'i18next'
import { conversationAnswerGroups } from '@/modules/conversations'
import type { Message } from '@/types/chatContracts'
import { useChatCompressionToast } from './chatCompressionToast'
import { findLatestCompressionSummary } from './compressionSummary'

const t = ((key: string) => key) as TFunction

function compression(messageId: string, savedTokens = 200) {
  const message: Message = { id: messageId, role: 'assistant', content: '', timestamp: 1, status: 'done',
    reasoning: [{ id: `${messageId}:compression`, type: 'system', title: 'Context', status: 'done', startedAt: 1,
      metadata: { compressionTriggered: true, compressionStrategy: 'structured-v2',
        summarySourceMessageCount: 4, summaryKeptMessageCount: 6, compressionEstimatedSavedTokens: savedTokens } }] }
  const result = findLatestCompressionSummary(conversationAnswerGroups({ messages: [message] }).at(-1))
  if (!result) throw new Error('Expected a compression summary')
  return result
}

it('announces each compressed reply even when its compression statistics match the previous reply', async () => {
  const dialog = { toast: jest.fn() }
  const view = await renderHook(({ summary }: { summary: ReturnType<typeof compression> | null }) => useChatCompressionToast({ active: true, conversationId: 'chat',
    compression: summary, dialog, t }), { initialProps: { summary: compression('first') } })
  expect(dialog.toast).toHaveBeenCalledTimes(1)
  await view.rerender({ summary: null })
  await view.rerender({ summary: compression('second') })
  expect(dialog.toast).toHaveBeenCalledTimes(2)
})

it('keeps the same reply deduplicated through rerenders and foreground changes', async () => {
  const dialog = { toast: jest.fn() }
  const view = await renderHook(({ active, summary }: { active: boolean; summary: ReturnType<typeof compression> }) => useChatCompressionToast({ active, conversationId: 'chat',
    compression: summary, dialog, t }), { initialProps: { active: true, summary: compression('first') } })
  await view.rerender({ active: true, summary: compression('first') })
  await view.rerender({ active: false, summary: compression('first') })
  await view.rerender({ active: true, summary: compression('first') })
  expect(dialog.toast).toHaveBeenCalledTimes(1)
})

it('keeps matching reply IDs in different conversations separate', async () => {
  const dialog = { toast: jest.fn() }
  const summary = compression('first')
  const view = await renderHook(({ conversationId }: { conversationId: string }) => useChatCompressionToast({ active: true, conversationId,
    compression: summary, dialog, t }), { initialProps: { conversationId: 'original' } })
  await view.rerender({ conversationId: 'other' })
  expect(dialog.toast).toHaveBeenCalledTimes(2)
})

it('still announces changed compression statistics for the current reply', async () => {
  const dialog = { toast: jest.fn() }
  const view = await renderHook(({ summary }: { summary: ReturnType<typeof compression> }) => useChatCompressionToast({ active: true, conversationId: 'chat',
    compression: summary, dialog, t }), { initialProps: { summary: compression('first') } })
  await view.rerender({ summary: compression('first', 300) })
  expect(dialog.toast).toHaveBeenCalledTimes(2)
})

it('re-announces a current reply when its ratio or explanation changes', async () => {
  const dialog = { toast: jest.fn() }
  const initial = compression('first')
  const view = await renderHook(({ summary }: { summary: ReturnType<typeof compression> }) => useChatCompressionToast({ active: true,
    conversationId: 'chat', compression: summary, dialog, t }), { initialProps: { summary: initial } })
  await view.rerender({ summary: { ...initial, ratio: 0.25, reasonKey: 'chat.compressionReasonRemote' } })
  expect(dialog.toast).toHaveBeenCalledTimes(2)
})
