import { fireEvent, render } from '@testing-library/react-native'
import type { Message } from '@/types/chatContracts'
import { AnswerVersionNavigator } from './AnswerVersionNavigator'

let mockTheme = 'minimal'
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, data?: Record<string, unknown>) => `${key}${data ? ':' + JSON.stringify(data) : ''}` }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', mockTheme) }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/isle', () => ({ IslePressable: require('react-native').Pressable }))

it('switches complete answers by exact message identity and exposes interrupted attempts separately across themes', async () => {
  const a: Message = { id: 'a', role: 'assistant', content: 'A', status: 'done', timestamp: 1 }
  const b: Message = { ...a, id: 'b', answerVersionOf: 'a', content: 'B' }
  const stopped: Message = { ...b, id: 'stopped', status: 'cancelled', content: 'Partial', model: 'Captured model' }
  const input = { group: { rootId: 'a', messages: [a, b, stopped], selected: b }, displayedMessage: b,
    busy: false, disabled: false, onSelect: jest.fn(), onPreviewAttempt: jest.fn() }
  const screen = await render(<AnswerVersionNavigator {...input} />)
  expect(screen.getByText('answerVersions.position:{"current":2,"total":2}')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'answerVersions.previous' }))
  expect(input.onSelect).toHaveBeenCalledWith(a)
  await fireEvent.press(screen.getByText('answerVersions.attempts:{"count":1}'))
  for (const theme of ['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui']) {
    mockTheme = theme
    await screen.rerender(<AnswerVersionNavigator {...input} />)
    expect(screen.getByText('Captured model')).toBeTruthy()
  }
  await fireEvent.press(screen.getByText('Captured model'))
  expect(input.onPreviewAttempt).toHaveBeenCalledWith(stopped)
  expect(input.onSelect).toHaveBeenCalledTimes(1)
  await screen.rerender(<AnswerVersionNavigator {...input} displayedMessage={stopped} />)
  await fireEvent.press(screen.getByText('answerVersions.returnToAnswer'))
  expect(input.onPreviewAttempt).toHaveBeenLastCalledWith()
  await screen.rerender(<AnswerVersionNavigator {...input} busy />)
  expect(screen.getByRole('button', { name: 'answerVersions.previous' })).toBeDisabled()
  expect(screen.queryByText('answerVersions.generating')).toBeNull()
  const running = { ...stopped, status: 'streaming' as const }
  const stop = jest.fn()
  await screen.rerender(<AnswerVersionNavigator {...input} group={{ ...input.group, messages: [a, b, running] }} busy onStop={stop} />)
  expect(screen.getByText('answerVersions.generating')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'chat.stopGenerating' }))
  expect(stop).toHaveBeenCalledTimes(1)
})

it('labels the viewed completed version separately from the selected context and never selects it on mount', async () => {
  const a: Message = { id: 'a', role: 'assistant', content: 'A', status: 'done', timestamp: 1 }
  const b: Message = { ...a, id: 'b', answerVersionOf: 'a', content: 'B' }
  const onSelect = jest.fn()
  const view = await render(<AnswerVersionNavigator group={{ rootId: 'a', messages: [a, b], selected: b }}
    displayedMessage={a} busy={false} disabled={false} onSelect={onSelect} onPreviewAttempt={jest.fn()} />)
  expect(view.getByText('answerVersions.position:{"current":1,"total":2}')).toBeTruthy()
  expect(view.getByText('messageFocus.selectedVersion:{"number":2}')).toBeTruthy()
  expect(view.getByRole('button', { name: 'answerVersions.previous' })).toBeDisabled()
  expect(onSelect).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'answerVersions.next' }))
  expect(onSelect).toHaveBeenCalledWith(b)
})

it('lets a paused attempt be previewed without advertising an active generation', async () => {
  const answer: Message = { id: 'a', role: 'assistant', content: 'Answer', status: 'done', timestamp: 1 }
  const running: Message = { id: 'b', role: 'assistant', content: '', status: 'streaming', timestamp: 2, answerVersionOf: 'a' }
  const paused: Message = { ...running, responseLifecycle: { stage: 'paused', startedAt: 2, stageStartedAt: 3,
    history: [{ stage: 'paused', startedAt: 3 }] } }
  const onPreviewAttempt = jest.fn()
  const input = { group: { rootId: answer.id, messages: [answer, running], selected: answer }, displayedMessage: answer,
    busy: false, disabled: false, onSelect: jest.fn(), onPreviewAttempt, onStop: jest.fn() }
  const view = await render(<AnswerVersionNavigator {...input} />)
  await fireEvent.press(view.getByText('answerVersions.attempts:{"count":1}'))
  expect(view.getByRole('button', { name: /answerVersions.running/ })).toBeDisabled()
  expect(view.getByRole('button', { name: 'chat.stopGenerating' })).toBeEnabled()

  await view.rerender(<AnswerVersionNavigator {...input} group={{ ...input.group, messages: [answer, paused] }} />)
  expect(view.queryByText('answerVersions.generating')).toBeNull()
  expect(view.queryByRole('button', { name: 'chat.stopGenerating' })).toBeNull()
  const row = view.getByRole('button', { name: /agentTasks.status.paused/ })
  expect(row).toBeEnabled()
  await fireEvent.press(row)
  expect(onPreviewAttempt).toHaveBeenCalledWith(paused)
})

it.each([false, true])('keeps the viewed attempt while message selection disables version navigation (completed answer: %s)', async completed => {
  const selected: Message = { id: 'selected', role: 'assistant', content: 'Selected answer', status: completed ? 'done' : 'cancelled', timestamp: 1 }
  const preview: Message = { ...selected, id: 'preview', answerVersionOf: selected.id, content: 'Viewed attempt', status: 'cancelled' }
  const onPreviewAttempt = jest.fn(), onSelect = jest.fn()
  const input = { group: { rootId: selected.id, messages: [selected, preview], selected }, displayedMessage: preview,
    busy: false, disabled: false, onSelect, onPreviewAttempt }
  const label = completed ? 'answerVersions.returnToAnswer' : 'answerVersions.returnToAttempt'
  const view = await render(<AnswerVersionNavigator {...input} />)
  try {
    expect(view.getByRole('button', { name: label })).toBeEnabled()
    await view.rerender(<AnswerVersionNavigator {...input} disabled />)
    await fireEvent.press(view.getByRole('button', { name: label }))
    expect(onPreviewAttempt).not.toHaveBeenCalled()
    expect(view.getByRole('button', { name: label })).toBeDisabled()
    await view.rerender(<AnswerVersionNavigator {...input} />)
    await fireEvent.press(view.getByRole('button', { name: label }))
    expect(onPreviewAttempt.mock.calls).toEqual([[]])
    expect(onSelect).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})
