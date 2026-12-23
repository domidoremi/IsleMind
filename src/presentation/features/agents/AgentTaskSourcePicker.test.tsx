import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { AccessibilityInfo, Platform, TextInput } from 'react-native'
import type { ConversationSummary, ConversationSummaryPage, ConversationSummaryPageInput, ConversationSummaryReader } from '@/modules/conversations'
import { AgentTaskSourcePicker } from './AgentTaskSourcePicker'

jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values?: { count?: number }) => typeof values?.count === 'number' ? `${key}: ${values.count}` : key,
  i18n: { language: 'en' },
}) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', 'minimal')
  return { colors, design: colors.design, canonicalThemeId: 'minimal', mode: 'light', isDark: false }
} }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: (select: (state: unknown) => unknown) => select({ settings: { hapticsEnabled: false } }) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/hooks/useTransparencyPreference', () => ({ useTransparencyPreference: () => false }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))

function summary(id: string, title: string): ConversationSummary {
  return { id, title, updatedAt: 1 }
}

async function setup(loadSummaryPage: ConversationSummaryReader['loadSummaryPage']) {
  const onClose = jest.fn(), onSelect = jest.fn(), onOpenChat = jest.fn()
  return { onClose, onSelect, onOpenChat, view: await render(<AgentTaskSourcePicker repository={{ loadSummaryPage }}
    onClose={onClose} onSelect={onSelect} onOpenChat={onOpenChat} />) }
}

function retainedPress(element: ReturnType<Awaited<ReturnType<typeof render>>['getByRole']>): () => void {
  let fiber = element.unstable_fiber
  while (fiber !== null) {
    const props: unknown = fiber.memoizedProps
    if (props && typeof props === 'object' && 'onPress' in props && typeof props.onPress === 'function') {
      const handler = props.onPress
      return () => { handler() }
    }
    if (fiber.return === null || typeof fiber.return.type === 'string') break
    fiber = fiber.return
  }
  throw new Error('Press handler unavailable')
}

it('distinguishes same-day titles across pages by local time, including ties and unnamed sources', async () => {
  const now = new Date(2026, 3, 28, 10, 41, 35).getTime()
  const row = (id: string, title: string, updatedAt: number) => ({ id, title, updatedAt })
  const recent = row('recent', 'Résumé', now)
  const older = row('older', ' Résumé '.normalize('NFD'), now - 1000)
  const load = jest.fn(async ({ cursor }: ConversationSummaryPageInput = {}) => cursor
    ? { summaries: [recent, older, row('blank-1', ' ', 0), row('blank-2', '', 0)], hasMore: false }
    : { summaries: [recent, row('unique', 'Budget', now)], hasMore: true, nextCursor: 'older' })
  const { view, onSelect } = await setup(load)
  try {
    const date = new Date(now).toLocaleDateString('en')
    const time = (value: number) => new Date(value).toLocaleTimeString('en')
    const item = (id: string) => view.getByTestId('agent-task-source-' + id)
    expect(within(item('recent')).getByText(date)).toBeTruthy()
    await fireEvent.press(view.getByTestId('agent-task-sources-more'))
    expect(within(item('unique')).getByText(date)).toBeTruthy()
    expect(within(item('recent')).getByText(date + ' · ' + time(now))).toBeTruthy()
    expect(within(item('older')).getByText(date + ' · ' + time(now - 1000))).toBeTruthy()
    const tied = new Date(0).toLocaleDateString('en') + ' · ' + time(0)
    expect(within(item('blank-1')).getByText(tied + ' · 1/2')).toBeTruthy()
    expect(within(item('blank-2')).getByText(tied + ' · 2/2')).toBeTruthy()
    expect(view.getByRole('button', { name: 'conversation.untitled, ' + tied + ' · 2/2' })).toBe(item('blank-2'))
    await fireEvent.press(item('blank-2'))
    expect(onSelect.mock.calls).toEqual([['blank-2']])
    expect(load).toHaveBeenCalledTimes(2)
  } finally { await view.unmount() }
})

it('ignores presses retained across a search round trip and lets the new row win', async () => {
  let current = 'previous'
  const { view, onSelect } = await setup(async () => ({ summaries: [summary(current, 'Budget')], hasMore: false }))
  try {
    const choosePrevious = retainedPress(view.getByTestId('agent-task-source-previous'))
    await fireEvent.changeText(view.getByLabelText('taskExperience.searchSource'), 'other')
    current = 'current'
    await fireEvent.press(view.getByRole('button', { name: 'common.clearSearch' }))
    const row = await view.findByTestId('agent-task-source-current')
    await act(choosePrevious)
    expect(onSelect).not.toHaveBeenCalled()
    await fireEvent.press(row)
    expect(onSelect.mock.calls).toEqual([['current']])
  } finally { await view.unmount() }
})

it('invalidates a retained empty-state action as soon as the search changes, before render', async () => {
  const { view, onOpenChat } = await setup(async () => ({ summaries: [], hasMore: false }))
  try {
    const open = retainedPress(view.getByRole('button', { name: 'taskExperience.goToChat' }))
    await act(() => {
      view.getByLabelText('taskExperience.searchSource').props.onChangeText('report')
      open()
    })
    expect(onOpenChat).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'common.clearSearch' }))
    await fireEvent.press(view.getByRole('button', { name: 'taskExperience.goToChat' }))
    expect(onOpenChat).toHaveBeenCalledTimes(1)
  } finally { await view.unmount() }
})

it('ignores a delayed previous-page command instead of getting stuck loading its already-used cursor', async () => {
  const load = jest.fn(async ({ cursor }: ConversationSummaryPageInput = {}) => ({
    summaries: [summary(cursor ?? 'first', 'Page ' + (cursor ?? 'first'))], hasMore: cursor !== 'last',
    nextCursor: cursor ? 'last' : 'second',
  }))
  const { view } = await setup(load)
  try {
    const more = () => view.getByTestId('agent-task-sources-more')
    const previous = retainedPress(more())
    await fireEvent.press(more())
    expect(view.getByText('Page second')).toBeTruthy()
    await act(previous)
    await fireEvent.press(more())
    expect(view.getByText('Page last')).toBeTruthy()
    expect(load.mock.calls.map(([input]) => input?.cursor)).toEqual([undefined, 'second', 'last'])
  } finally { await view.unmount() }
})

it.each([
  { name: 'an invalid future date', updatedAt: Number.MAX_SAFE_INTEGER, expected: '—' },
  { name: 'an invalid past date', updatedAt: -Number.MAX_SAFE_INTEGER, expected: '—' },
  ...[0, -8_640_000_000_000_000, 8_640_000_000_000_000].map(updatedAt => ({
    name: `a valid date ${updatedAt}`, updatedAt, expected: new Date(updatedAt).toLocaleDateString('en'),
  })),
])('keeps the saved source selectable with $name', async ({ updatedAt, expected }) => {
  const source = { ...summary('saved-date', 'Saved notes'), updatedAt }
  const load = jest.fn(async () => ({ summaries: [source], hasMore: false }))
  const picker = await setup(load)
  try {
    const row = await picker.view.findByTestId('agent-task-source-saved-date')
    expect(within(row).getByText(expected)).toBeTruthy()
    expect(within(row).queryByText('Invalid Date')).toBeNull()
    await fireEvent.press(row)
    expect(picker.onSelect).toHaveBeenCalledTimes(1)
    expect(picker.onSelect).toHaveBeenCalledWith(source.id)
    expect(load).toHaveBeenCalledTimes(1)
    expect(source.updatedAt).toBe(updatedAt)
  } finally { await picker.view.unmount() }
})

it('searches all saved titles from a fresh cursor and selects exactly the tapped ID', async () => {
  const load = jest.fn(async ({ query }: ConversationSummaryPageInput = {}) => query === 'budget notes'
    ? { summaries: [summary('budget', 'Budget notes')], hasMore: false }
    : { summaries: [summary('weekly', 'Weekly recap')], hasMore: true, nextCursor: 'older' })
  const picker = await setup(load)
  await waitFor(() => expect(picker.view.getByText('Weekly recap')).toBeTruthy())
  await fireEvent.changeText(picker.view.getByLabelText('taskExperience.searchSource'), ' Budget　NOTES ')
  expect(picker.view.queryByText('Weekly recap')).toBeNull()
  expect(picker.view.queryByText('taskExperience.noSourceMatches')).toBeNull()
  expect(picker.onSelect).not.toHaveBeenCalled()
  await waitFor(() => expect(picker.view.getByText('Budget notes')).toBeTruthy())
  expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: undefined, limit: 24, query: 'budget notes' }))
  const result = picker.view.getByTestId('agent-task-source-budget')
  await fireEvent.press(result)
  await fireEvent.press(result)
  expect(picker.onSelect).toHaveBeenCalledTimes(1)
  expect(picker.onSelect).toHaveBeenCalledWith('budget')
  expect(picker.onOpenChat).not.toHaveBeenCalled()
})

it('shows a read failure and lets the user retry before offering to open chat on a true empty history', async () => {
  const load = jest.fn<Promise<ConversationSummaryPage>, [ConversationSummaryPageInput?]>()
    .mockRejectedValueOnce(new Error('read failed'))
    .mockResolvedValueOnce({ summaries: [], hasMore: false })
  const picker = await setup(load)
  await waitFor(() => expect(picker.view.getByText('taskExperience.sourceReadFailed')).toBeTruthy())
  expect(picker.view.queryByText('taskExperience.noSources')).toBeNull()
  await fireEvent.press(picker.view.getByRole('button', { name: 'common.retry' }))
  await waitFor(() => expect(picker.view.getByText('taskExperience.noSources')).toBeTruthy())
  expect(picker.onOpenChat).not.toHaveBeenCalled()
  await fireEvent.press(picker.view.getByRole('button', { name: 'taskExperience.goToChat' }))
  expect(picker.onOpenChat).toHaveBeenCalledTimes(1)
  expect(picker.onSelect).not.toHaveBeenCalled()
})

it('cancels superseded searches, ignores stale completions and restores recent titles when cleared', async () => {
  let finishStale!: (page: ConversationSummaryPage) => void
  const stale = new Promise<ConversationSummaryPage>(resolve => { finishStale = resolve })
  const load = jest.fn(async ({ query }: ConversationSummaryPageInput = {}) => {
    if (query === 'stale') return stale
    return { summaries: query ? [] : [summary('recent', 'Recent notes')], hasMore: false }
  })
  const picker = await setup(load)
  const search = picker.view.getByLabelText('taskExperience.searchSource')
  await fireEvent.changeText(search, 'stale')
  await waitFor(() => expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'stale' })))
  const staleSignal = load.mock.calls.at(-1)?.[0]?.signal
  expect(staleSignal?.aborted).toBe(false)
  await fireEvent.changeText(search, 'missing')
  expect(staleSignal?.aborted).toBe(true)
  await act(async () => finishStale({ summaries: [summary('stale', 'Stale result')], hasMore: false }))
  await waitFor(() => expect(picker.view.getByText('taskExperience.noSourceMatches')).toBeTruthy())
  expect(picker.view.queryByText('Stale result')).toBeNull()
  expect(picker.view.queryByText('taskExperience.goToChat')).toBeNull()
  await fireEvent.press(picker.view.getByRole('button', { name: 'common.clearSearch' }))
  await waitFor(() => expect(picker.view.getByText('Recent notes')).toBeTruthy())
  expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: undefined, query: '' }))
})

it.each(['web', 'android'] as const)('clears the retained source search with the expected focus on %s', async os => {
  const platform = jest.replaceProperty(Platform, 'OS', os)
  const focus = jest.spyOn(TextInput.prototype, 'focus').mockClear()
  try {
    const { view } = await setup(async () => ({ summaries: [summary('recent', 'Recent notes')], hasMore: false }))
    const search = view.getByLabelText('taskExperience.searchSource')
    await fireEvent.changeText(search, 'receipts')
    expect(search).toHaveProp('value', 'receipts')
    const clear = { name: 'common.clearSearch' }
    await fireEvent.press(view.getByRole('button', clear))
    expect(view.queryByRole('button', clear)).toBeNull()
    expect(view.getByLabelText('taskExperience.searchSource')).toBe(search)
    expect(search).toHaveProp('value', '')
    expect(focus).toHaveBeenCalledTimes(os === 'web' ? 1 : 0)
    await view.unmount()
  } finally {
    focus.mockRestore()
    platform.restore()
  }
})

it('keeps the current matches while retrying an older page of the same search', async () => {
  let failOlder = true
  const load = jest.fn(async ({ query, cursor }: ConversationSummaryPageInput = {}) => {
    if (!query) return { summaries: [], hasMore: false }
    if (!cursor) return { summaries: [summary('newer', 'Receipts this month')], hasMore: true, nextCursor: 'next' }
    if (failOlder) { failOlder = false; throw new Error('page unavailable') }
    return { summaries: [summary('older', 'Receipts from March')], hasMore: false }
  })
  const picker = await setup(load)
  await fireEvent.changeText(picker.view.getByLabelText('taskExperience.searchSource'), 'receipts')
  await waitFor(() => expect(picker.view.getByText('Receipts this month')).toBeTruthy())
  await fireEvent.press(picker.view.getByTestId('agent-task-sources-more'))
  await waitFor(() => expect(picker.view.getByText('taskExperience.sourceReadFailed')).toBeTruthy())
  expect(picker.view.getByText('Receipts this month')).toBeTruthy()
  expect(picker.view.queryByText('taskExperience.noSourceMatches')).toBeNull()
  await fireEvent.press(picker.view.getByRole('button', { name: 'common.retry' }))
  await waitFor(() => expect(picker.view.getByText('Receipts from March')).toBeTruthy())
  expect(picker.view.getByText('Receipts this month')).toBeTruthy()
  expect(load).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: 'next', query: 'receipts' }))
})

it('keeps the pagination focus anchor through loading and retry without duplicating reads', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  try {
    const recent = summary('recent', 'Recent notes')
    let failPage!: (error: Error) => void
    let finishRetry!: (page: ConversationSummaryPage) => void
    const load = jest.fn<Promise<ConversationSummaryPage>, [ConversationSummaryPageInput?]>()
      .mockResolvedValueOnce({ summaries: [recent], hasMore: true, nextCursor: 'older' })
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { failPage = reject }))
      .mockImplementationOnce(() => new Promise(resolve => { finishRetry = resolve }))
      .mockResolvedValueOnce({ summaries: [recent], hasMore: false })
    const { view, onSelect, onOpenChat } = await setup(load)
    const more = () => view.queryByTestId('agent-task-sources-more')
    const pageStatus = () => view.getByTestId('agent-task-source-page-status')
    const moreButton = await view.findByTestId('agent-task-sources-more')
    const anchor = pageStatus()
    expect(anchor).toHaveProp('tabIndex', -1)

    await act(async () => { await Promise.all([fireEvent.press(moreButton), fireEvent.press(moreButton)]) })
    expect(load).toHaveBeenCalledTimes(2)
    expect(pageStatus()).toBe(anchor)
    expect(view.getByText('Recent notes')).toBeTruthy()

    await act(async () => failPage(new Error('Page unavailable')))
    expect(view.getByRole('alert')).toHaveTextContent('taskExperience.sourceReadFailed')
    expect(pageStatus()).toBe(anchor)
    expect(view.getByText('Recent notes')).toBeTruthy()
    const retry = view.getByRole('button', { name: 'common.retry' })
    await act(async () => { await Promise.all([fireEvent.press(retry), fireEvent.press(retry)]) })
    expect(pageStatus()).toBe(anchor)
    expect(load.mock.calls.slice(1).map(([input]) => input?.cursor)).toEqual(['older', 'older'])

    await act(async () => finishRetry({ summaries: [summary('older', 'Older notes')], hasMore: true, nextCursor: 'oldest' }))
    expect(pageStatus()).toBe(anchor)
    expect(view.queryByRole('alert')).toBeNull()
    expect(view.getByText('Older notes')).toBeTruthy()

    await fireEvent.press(view.getByTestId('agent-task-sources-more'))
    expect(load.mock.calls.slice(1).map(([input]) => input?.cursor)).toEqual(['older', 'older', 'oldest'])
    expect(more()).toBeNull()
    expect(view.getByText('Older notes')).toBeTruthy()
    expect(view.getByTestId('agent-task-source-page-announcement')).toHaveProp('accessibilityLabel', 'taskExperience.noOlderSources')
    expect(onSelect).not.toHaveBeenCalled()
    expect(onOpenChat).not.toHaveBeenCalled()
    await view.unmount()
  } finally {
    platform.restore()
  }
})

it('announces only distinct conversations added by an appended page', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'ios')
  const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibilityWithOptions').mockImplementation(() => undefined)
  try {
    const recent = summary('recent', 'Recent notes')
    const older = summary('older', 'Older notes')
    const load = jest.fn<Promise<ConversationSummaryPage>, [ConversationSummaryPageInput?]>()
      .mockResolvedValueOnce({ summaries: [recent], hasMore: true, nextCursor: 'older' })
      .mockResolvedValueOnce({ summaries: [recent, older, older], hasMore: true, nextCursor: 'oldest' })
    const { view } = await setup(load)
    const more = () => view.getByTestId('agent-task-sources-more')
    await waitFor(() => expect(more()).toBeTruthy())
    announce.mockClear()

    await fireEvent.press(more())
    expect(view.getAllByText('Recent notes')).toHaveLength(1)
    expect(view.getAllByText('Older notes')).toHaveLength(1)
    expect(announce.mock.calls).toEqual([['taskExperience.sourcesAdded: 1', { queue: true }]])
    await view.unmount()
  } finally {
    announce.mockRestore()
    platform.restore()
  }
})

it('aborts an in-flight read when the picker closes', async () => {
  const load = jest.fn((_input?: ConversationSummaryPageInput) => new Promise<ConversationSummaryPage>(() => {}))
  const picker = await setup(load)
  const signal = load.mock.calls[0][0]?.signal
  expect(signal?.aborted).toBe(false)
  await picker.view.unmount()
  expect(signal?.aborted).toBe(true)
})
