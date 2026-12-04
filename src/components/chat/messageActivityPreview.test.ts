import { createInstance } from 'i18next'
import en from '@/i18n/resources/en.json'
import type { Message } from '@/types/chatContracts'
import { getMessageActivityLabel, previewSystemStatusMessage } from './messageActivityPreview'

const i18n = createInstance()
beforeAll(async () => { await i18n.init({ lng: 'en', resources: { en: { translation: en } } }) })

it('reports paused rather than thinking or generating from retained unfinished status', () => {
  const message: Message = {
    id: 'owned-pause', role: 'assistant', status: 'streaming', content: '', timestamp: 100,
    responseLifecycle: {
      stage: 'paused', startedAt: 100, stageStartedAt: 200,
      history: [{ stage: 'paused', startedAt: 200 }],
    },
    reasoning: [{ id: 'old-progress', type: 'reasoning', title: 'Old progress', status: 'running' }],
  }
  expect(getMessageActivityLabel(message, i18n.t, 'Assistant')).toBe(i18n.t('agentTasks.status.paused'))
  expect(previewSystemStatusMessage(message, i18n.t)).toBe(i18n.t('agentTasks.status.paused'))
  expect(previewSystemStatusMessage({ ...message, content: '<think>Private pause note.</think>' }, i18n.t))
    .toBe(i18n.t('agentTasks.status.paused'))
})

const completedReply: Message = { id: 'reply', role: 'assistant', status: 'done', timestamp: 1, content: 'Stored reply.' }

it('builds the notification preview from the visible reply even after a long hidden block', () => {
  const responseText = `<islemind_tool_call>${'INTERNAL NOTIFICATION FIXTURE '.repeat(12)}</islemind_tool_call>\nPublic completion.\nDetails are ready.`
  expect(previewSystemStatusMessage({ ...completedReply, responseText }, i18n.t)).toBe('Public completion. Details are ready.')
})

it.each([
  ['done', 'common.done'],
  ['error', 'messageBubble.failed'],
  ['cancelled', 'messageBubble.stopped'],
] as const)('uses the %s status when an assistant reply has no visible body', (status, translationKey) => {
  const responseText = '<think>INTERNAL NOTIFICATION FIXTURE</think>'
  expect(previewSystemStatusMessage({ ...completedReply, status, responseText }, i18n.t)).toBe(i18n.t(translationKey))
})

it('keeps ordinary notification preview content and does not filter literal user markup', () => {
  expect(previewSystemStatusMessage(completedReply, i18n.t)).toBe('Stored reply.')
  const content = '<tool_call>User-authored example.</tool_call>'
  expect(previewSystemStatusMessage({ ...completedReply, role: 'user', content }, i18n.t)).toBe(content)
})

it.each([
  ['fits without truncation', 'a'.repeat(96), 'a'.repeat(96)],
  ['counts the suffix inside the preview budget', 'a'.repeat(97), `${'a'.repeat(93)}...`],
  ['preserves an emoji that fits', `${'a'.repeat(91)}\u{1F30A} more`, `${'a'.repeat(91)}\u{1F30A}...`],
  ['omits the whole emoji if it does not fit', `${'a'.repeat(92)}\u{1F30A} more`, `${'a'.repeat(92)}...`],
  ['does not leave an unpaired surrogate at the previous boundary', `${'a'.repeat(94)}\u{1F30A} more`, `${'a'.repeat(93)}...`],
] as const)('%s', (_case, content, expected) => {
  expect(previewSystemStatusMessage({ ...completedReply, content }, i18n.t)).toBe(expected)
})
