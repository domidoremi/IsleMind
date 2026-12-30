import { act, fireEvent, render, screen } from '@testing-library/react-native'
import { createContext } from 'react'
import { router } from 'expo-router'
import { Platform } from 'react-native'
import { IslePressable } from '@/components/ui/isle'
import { CONVERSATION_HISTORY_PIN_LIMIT } from '@/modules/conversations'
import type { Conversation } from '@/types/chatContracts'
import { notifyConversationEditorInvalidation } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { ConversationRenameDrafts } from './ConversationRenameDrafts'
import { ConversationRow } from './ConversationRow'
import { toConversationRowData } from './conversationRowData'

const mockRename = jest.fn<Promise<boolean>, [string, string]>()
const mockDelete = jest.fn<Promise<boolean>, [string]>()
const mockPinnedIds = new Set<string>()
const mockSetPinned = jest.fn<Promise<'saved' | 'limit' | 'failed'>, [string, boolean]>()
const mockSelect = jest.fn()
const mockConfirm = jest.fn()
const mockToast = jest.fn()
const mockRowLanguageContext = createContext('zh-CN')
let mockShowDateValues = false
const mockTranslate = (key: string, values?: { title?: string; date?: string; preview?: string; meta?: string; status?: string; count?: number }) => {
  if (values?.title) return `${key}: ${values.title}`
  if (key === 'conversation.pinLimit') return `${key}: ${values?.count}`
  if (key === 'conversation.rowPinnedMeta') return `Pinned. ${values?.meta}`
  if (key === 'conversation.rowActiveMeta') return `Current. ${values?.meta}`
  if (key === 'conversation.rowStatusMeta') return `${values?.status} · ${values?.meta}`
  if (mockShowDateValues && values?.date) return `${key}: ${values.date}`
  if (mockShowDateValues && key === 'conversation.rowAccessibilityValue') return `${values?.preview}. ${values?.meta}.`
  return key
}

jest.mock('expo-router', () => ({ router: { push: jest.fn() } }))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: mockTranslate, i18n: { language: require('react').useContext(mockRowLanguageContext) },
}) }))
jest.mock('@/components/navigation/AnimatedNavigationTrigger', () => ({
  useNavigationTrigger: (callback: () => void) => ({ active: false, trigger: callback }),
}))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/AppText', () => {
  const { Text, TextInput } = require('react-native')
  return { Text, TextInput }
})
jest.mock('@/components/ui/isle', () => ({
  IslePressable: jest.fn((props: object) => require('react').createElement(require('react-native').Pressable, props)),
  useIsleDialog: () => ({ confirm: mockConfirm, toast: mockToast }),
}))
jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal' }),
}))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'reduced' }))
jest.mock('@/store/chatStore', () => ({
  useChatStore: (select: (state: unknown) => unknown) => select({
    rename: mockRename, delete: mockDelete, select: mockSelect, pinnedConversationIds: mockPinnedIds, setPinned: mockSetPinned,
  }),
}))

const conversation = { id: 'notes', title: 'Project notes', updatedAt: 1, preview: 'Draft outline' }
const actionsLabel = `messageBubble.actions: ${conversation.title}`
const pinLabel = `conversation.pinAccessibilityLabel: ${conversation.title}`
const unpinLabel = `conversation.unpinAccessibilityLabel: ${conversation.title}`
const renameLabel = `conversation.renameAccessibilityLabel: ${conversation.title}`
const deleteLabel = `conversation.deleteAccessibilityLabel: ${conversation.title}`
const submitEvent = { nativeEvent: { text: 'Revised notes' } }

function row(props: { interactionDisabled?: boolean; onOpen?: (id: string) => void; onRenamed?: (restoreFocus: boolean) => void } = {}) {
  return <ConversationRow conversation={conversation} index={0} themeId="minimal" now={1} {...props} />
}

function button(name: string) {
  return screen.getByRole('button', { name })
}

function retainedPress(name: string) {
  const handler = jest.mocked(IslePressable).mock.calls.filter(([props]) => props.accessibilityLabel === name).at(-1)?.[0].onPress
  if (!handler) throw new Error(`Missing press handler: ${name}`)
  return handler
}

async function editTitle(value = 'Revised notes') {
  await fireEvent.press(button(actionsLabel))
  await fireEvent.press(button('conversation.rename'))
  await fireEvent.changeText(screen.getByLabelText(renameLabel), value)
  return screen.getByLabelText(renameLabel)
}

beforeEach(() => {
  jest.clearAllMocks()
  mockShowDateValues = false
  mockPinnedIds.clear()
  mockSetPinned.mockReset().mockImplementation(async (id, pinned) => {
    if (pinned) mockPinnedIds.add(id)
    else mockPinnedIds.delete(id)
    return 'saved' as const
  })
  mockRename.mockReset().mockResolvedValue(true)
  mockDelete.mockReset().mockResolvedValue(true)
  mockConfirm.mockReset().mockResolvedValue(false)
})

it('keeps an edited title on blur and discards it when Cancel is activated', async () => {
  await render(row())
  const input = await editTitle()

  await fireEvent(input, 'blur')
  expect(mockRename).not.toHaveBeenCalled()
  expect(screen.getByDisplayValue('Revised notes')).toBeVisible()

  await fireEvent.press(button('common.cancel'))
  expect(mockRename).not.toHaveBeenCalled()
  expect(screen.queryByLabelText(renameLabel)).toBeNull()
  expect(button(conversation.title)).toBeVisible()
})

it('keeps the stored ID for selection when opening a standalone row with a literal escape', async () => {
  const imported = { ...conversation, id: 'chat%2Fpart' }
  await render(<ConversationRow conversation={imported} index={0} themeId="minimal" now={1} />)
  await fireEvent.press(button(imported.title))
  expect(mockSelect.mock.calls).toEqual([[imported.id]])
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'chat%252Fpart', returnTo: 'history' } })
})

it.each([Number.NaN, -8_640_000_000_000_001, 8_640_000_000_000_001])('keeps a legacy history row with an invalid date %s readable and openable', async updatedAt => {
  const imported = { ...conversation, updatedAt }
  const before = JSON.stringify(imported)
  const onOpen = jest.fn()
  const view = await render(<ConversationRow conversation={imported} index={0} themeId="minimal" now={1} onOpen={onOpen} />)
  expect(screen.getByText('conversation.updatedUnknown')).toBeVisible()
  await view.rerender(<ConversationRow conversation={{ ...imported }} index={0} themeId="minimal" now={60_001} onOpen={onOpen} />)
  expect(screen.getByText('conversation.updatedUnknown')).toBeVisible()
  await fireEvent.press(button(imported.title))
  expect(onOpen).toHaveBeenCalledWith(imported.id)
  expect(mockRename).not.toHaveBeenCalled()
  expect(mockDelete).not.toHaveBeenCalled()
  expect(JSON.stringify(imported)).toBe(before)
})

it.each([
  [-8_640_000_000_000_000, 'conversation.updatedDate'],
  [8_640_000_000_000_000, 'conversation.updatedJustNow'],
] as const)('retains the valid date boundary %s in a history row', async (updatedAt, label) => {
  const imported = { ...conversation, updatedAt }
  const before = JSON.stringify(imported)
  const onOpen = jest.fn()
  const view = await render(<ConversationRow conversation={imported} index={0} themeId="minimal" now={1} onOpen={onOpen} />)
  expect(screen.getByText(label)).toBeVisible()
  await view.rerender(<ConversationRow conversation={{ ...imported }} index={0} themeId="minimal" now={60_001} onOpen={onOpen} />)
  expect(screen.getByText(label)).toBeVisible()
  expect(JSON.stringify(imported)).toBe(before)
})

it.each([false, true])('shows a restored Unix epoch in the app language and accessible description (loaded=%s)', async loaded => {
  mockShowDateValues = true
  const restored: Conversation = { id: conversation.id, title: conversation.title, updatedAt: 0,
    createdAt: new Date(2026, 4, 16, 12).getTime(), providerId: null, model: null,
    systemPrompt: '', temperature: 1, maxTokens: 128,
    messages: [{ id: 'retained-message', role: 'user', status: 'done', content: conversation.preview, timestamp: new Date(2026, 4, 17, 12).getTime() }] }
  const restoredBefore = JSON.stringify(restored)
  const imported = loaded ? toConversationRowData(restored) : { ...conversation, updatedAt: restored.updatedAt }
  const before = JSON.stringify(imported)
  const onOpen = jest.fn()
  const page = (language: string) => <mockRowLanguageContext.Provider value={language}><ConversationRow conversation={imported}
    index={0} themeId="minimal" now={new Date(2026, 4, 26, 12).getTime()} onOpen={onOpen} /></mockRowLanguageContext.Provider>
  const view = await render(page('zh-CN'))
  const entry = button(imported.title)
  for (const language of ['zh-CN', 'en', 'ja', 'zh-CN']) {
    await view.rerender(page(language))
    const meta = `conversation.updatedDate: ${new Date(0).toLocaleDateString(language)}`
    expect(screen.getByText(meta)).toBeVisible()
    expect(button(imported.title)).toBe(entry)
    expect(entry.props.accessibilityValue.text).toBe(`${imported.preview}. ${meta}.`)
    expect(screen.queryByText('conversation.updatedUnknown')).toBeNull()
  }
  await fireEvent.press(entry)
  expect(onOpen).toHaveBeenCalledWith(imported.id)
  expect(mockRename).not.toHaveBeenCalled()
  expect(mockDelete).not.toHaveBeenCalled()
  expect(JSON.stringify(imported)).toBe(before)
  expect(JSON.stringify(restored)).toBe(restoredBefore)
})

it('updates the relative time of a known epoch when the history clock advances', async () => {
  mockShowDateValues = true
  const imported = { ...conversation, updatedAt: 0 }
  const before = JSON.stringify(imported)
  const onOpen = jest.fn()
  const view = await render(<ConversationRow conversation={imported} index={0} themeId="minimal" now={1} onOpen={onOpen} />)
  const entry = button(imported.title)
  await view.rerender(<ConversationRow conversation={{ ...imported }} index={0} themeId="minimal" now={60_001} onOpen={onOpen} />)
  expect(screen.getByText('conversation.updatedMinutesAgo')).toBeVisible()
  expect(button(imported.title)).toBe(entry)
  expect(entry.props.accessibilityValue.text).toBe(`${imported.preview}. conversation.updatedMinutesAgo.`)
  expect(onOpen).not.toHaveBeenCalled()
  expect(mockRename).not.toHaveBeenCalled()
  expect(mockDelete).not.toHaveBeenCalled()
  expect(JSON.stringify(imported)).toBe(before)
})

it.each([{ hour: 0, minute: 15 }, { hour: 23, minute: 45 }])('shows the local date near $hour:$minute in the app language and accessible description', async ({ hour, minute }) => {
  mockShowDateValues = true
  const imported = { ...conversation, updatedAt: new Date(2026, 4, 17, hour, minute).getTime() }
  const before = JSON.stringify(imported)
  const onOpen = jest.fn()
  const page = (language: string) => <mockRowLanguageContext.Provider value={language}><ConversationRow conversation={imported}
    index={0} themeId="minimal" now={new Date(2026, 4, 26, 12).getTime()} onOpen={onOpen} /></mockRowLanguageContext.Provider>
  const view = await render(page('zh-CN'))
  const entry = button(imported.title)
  await fireEvent.press(button(actionsLabel))
  for (const language of ['zh-CN', 'en', 'ja', 'zh-CN']) {
    await view.rerender(page(language))
    const meta = `conversation.updatedDate: ${new Date(imported.updatedAt).toLocaleDateString(language)}`
    expect(screen.getByText(meta)).toBeVisible()
    expect(button(imported.title)).toBe(entry)
    expect(entry.props.accessibilityValue.text).toBe(`${imported.preview}. ${meta}.`)
    expect(button('conversation.rename')).toBeVisible()
    expect(button(actionsLabel).props.accessibilityState.expanded).toBe(true)
  }
  await fireEvent.press(entry)
  expect(onOpen).toHaveBeenCalledWith(imported.id)
  expect(mockRename).not.toHaveBeenCalled()
  expect(mockDelete).not.toHaveBeenCalled()
  expect(JSON.stringify(imported)).toBe(before)
})

it('submits by Save after blur and ignores a second submission while the write is pending', async () => {
  let finish!: (saved: boolean) => void
  mockRename.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve }))
  const onRenamed = jest.fn()
  await render(row({ onRenamed }))
  const input = await editTitle('  Revised notes  ')

  await fireEvent(input, 'blur')
  expect(mockRename).not.toHaveBeenCalled()
  await act(async () => {
    await fireEvent.press(button('common.save'))
    await fireEvent(input, 'submitEditing', submitEvent)
  })
  expect(button('common.save')).toBeDisabled()
  expect(mockRename.mock.calls).toEqual([[conversation.id, 'Revised notes']])
  expect(onRenamed).not.toHaveBeenCalled()

  await act(async () => { finish(true) })
  expect(onRenamed).toHaveBeenCalledTimes(1)
  expect(screen.queryByLabelText(renameLabel)).toBeNull()
})

it('identifies the conversation on both rename start and input focus after the row moves', async () => {
  const onRenameFocus = jest.fn()
  const renderRow = (index: number) => <ConversationRow conversation={conversation} index={index} themeId="minimal" now={1} onRenameFocus={onRenameFocus} />
  const view = await render(renderRow(2))
  await editTitle()
  expect(onRenameFocus).toHaveBeenCalledWith(2, conversation.id)
  onRenameFocus.mockClear()
  await view.rerender(renderRow(1))
  await fireEvent(screen.getByLabelText(renameLabel), 'focus')
  expect(onRenameFocus).toHaveBeenCalledWith(1, conversation.id)
})

it.each(['save', 'submit'] as const)('saves the latest input when %s arrives before the next render', async action => {
  await render(row())
  const input = await editTitle('Intermediate title')
  const change = input.props.onChangeText
  const submit = action === 'save' ? retainedPress('common.save') : input.props.onSubmitEditing
  await act(() => {
    change('First pending title')
    change('  Final title · 最新 😀  ')
    submit(submitEvent)
    submit(submitEvent)
  })
  expect(mockRename.mock.calls).toEqual([[conversation.id, 'Final title · 最新 😀']])
  expect(screen.queryByLabelText(renameLabel)).toBeNull()
})

it('retains the latest unrendered title after a failed rename and saves it on explicit retry', async () => {
  mockRename.mockResolvedValueOnce(false)
  await render(row())
  const input = await editTitle('Intermediate title')
  const change = input.props.onChangeText
  const submit = input.props.onSubmitEditing
  await act(() => { change('  Latest draft  '); submit(submitEvent) })
  expect(mockRename.mock.calls).toEqual([[conversation.id, 'Latest draft']])
  expect(screen.getByDisplayValue('  Latest draft  ')).toBeEnabled()
  await fireEvent.press(button('common.save'))
  expect(mockRename.mock.calls).toEqual([[conversation.id, 'Latest draft'], [conversation.id, 'Latest draft']])
  expect(screen.queryByLabelText(renameLabel)).toBeNull()
})

it('closes an unchanged rename using the latest input without writing an intermediate title', async () => {
  await render(row())
  const input = await editTitle('Intermediate title')
  const change = input.props.onChangeText
  const submit = input.props.onSubmitEditing
  await act(() => { change(conversation.title); submit(submitEvent) })
  expect(mockRename).not.toHaveBeenCalled()
  expect(screen.queryByLabelText(renameLabel)).toBeNull()
})

it.each(['save', 'submit', 'cancel'] as const)('ignores a retained %s event from a replaced rename editor', async action => {
  await render(<ConversationRenameDrafts>{row()}</ConversationRenameDrafts>)
  const input = await editTitle('First editor title')
  const retained = action === 'submit' ? input.props.onSubmitEditing
    : retainedPress(action === 'save' ? 'common.save' : 'common.cancel')
  await act(() => notifyConversationEditorInvalidation(new Set([conversation.id])))
  await editTitle('New editor title')
  await act(() => retained(submitEvent))
  expect(mockRename).not.toHaveBeenCalled()
  expect(screen.getByDisplayValue('New editor title')).toBeEnabled()
})

it.each([true, false])('refreshes search without restoring focus only on a committed rename after row recycling (saved: %s)', async saved => {
  let finish!: (saved: boolean) => void
  mockRename.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve }))
  const onRenamed = jest.fn()
  const view = await render(row({ onRenamed }))
  await editTitle()
  await fireEvent.press(button('common.save'))
  await view.unmount()
  expect(onRenamed).not.toHaveBeenCalled()
  await act(async () => { finish(saved) })
  expect(onRenamed.mock.calls).toEqual(saved ? [[false]] : [])
})

it('keeps the draft when Done fails and accepts a retry', async () => {
  mockRename.mockResolvedValueOnce(false)
  const onRenamed = jest.fn()
  await render(row({ onRenamed }))
  const input = await editTitle()

  await fireEvent(input, 'submitEditing', submitEvent)
  expect(mockRename.mock.calls).toEqual([[conversation.id, 'Revised notes']])
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'conversation.renameFailed' }))
  expect(onRenamed).not.toHaveBeenCalled()
  expect(screen.getByDisplayValue('Revised notes')).toBeVisible()

  await fireEvent.press(button('common.save'))
  expect(mockRename.mock.calls).toEqual([[conversation.id, 'Revised notes'], [conversation.id, 'Revised notes']])
  expect(onRenamed).toHaveBeenCalledTimes(1)
  expect(screen.queryByLabelText(renameLabel)).toBeNull()
})

it('pins and unpins from Actions without changing the title, selection, match or long-press rename', async () => {
  mockShowDateValues = true
  await render(<ConversationRow conversation={{ ...conversation, status: 'streaming' }} index={3} themeId="minimal"
    active now={1} searchMatchSummary="Found" searchMatchFieldLabel="Message" searchMatchAccessibilitySummary="Message: Found" />)
  const entry = button(conversation.title)
  expect(screen.queryByRole('button', { name: pinLabel })).toBeNull()
  await fireEvent.press(button(actionsLabel))
  const pin = button(pinLabel)
  expect(pin).toHaveStyle({ minWidth: 44, minHeight: 44 })
  expect(pin.parent).toHaveStyle({ flexWrap: 'wrap' })
  await fireEvent.press(pin)
  expect(mockSetPinned.mock.calls).toEqual([[conversation.id, true]])
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'conversation.pinSaved' }))
  expect(button(actionsLabel).props.accessibilityState.expanded).toBe(false)
  expect(button(conversation.title)).toBe(entry)
  expect(entry.props.accessibilityState.selected).toBe(true)
  for (const label of ['conversation.pinned', 'conversation.current', 'conversation.rowStatusStreaming', 'Found']) {
    expect(screen.getByText(label)).toBeVisible()
  }
  expect(entry.props.accessibilityValue.text).toBe('Message: Found. Pinned. Current. conversation.rowStatusStreaming · conversation.updatedJustNow.')

  await fireEvent.press(button(actionsLabel))
  await fireEvent.press(button(unpinLabel))
  expect(mockSetPinned.mock.calls).toEqual([[conversation.id, true], [conversation.id, false]])
  expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'conversation.unpinSaved' }))
  expect(screen.queryByText('conversation.pinned')).toBeNull()
  expect(entry.props.accessibilityValue.text).not.toContain('Pinned')
  await fireEvent(entry, 'longPress')
  expect(screen.getByLabelText(renameLabel)).toBeVisible()
  expect(mockSelect).not.toHaveBeenCalled()
  expect(mockDelete).not.toHaveBeenCalled()
  expect(mockSetPinned).toHaveBeenCalledTimes(2)
})

it('allows only one pending pin and disables conflicting row actions until the write settles', async () => {
  let finish!: (result: 'saved') => void
  mockSetPinned.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await render(row())
  await fireEvent.press(button(actionsLabel))
  const press = retainedPress(pinLabel)
  await act(() => { press({} as never); press({} as never) })
  expect(mockSetPinned).toHaveBeenCalledTimes(1)
  for (const label of [conversation.title, actionsLabel, pinLabel, 'conversation.rename', deleteLabel]) {
    expect(button(label)).toBeDisabled()
  }
  expect(button(pinLabel).props.accessibilityState.busy).toBe(true)
  expect(mockToast).not.toHaveBeenCalled()
  await act(async () => { finish('saved') })
  expect(button(actionsLabel)).toBeEnabled()
  expect(screen.queryByRole('button', { name: pinLabel })).toBeNull()
})

it.each([
  ['limit', `conversation.pinLimit: ${CONVERSATION_HISTORY_PIN_LIMIT}`, 'amber'],
  ['failed', 'conversation.pinFailed', 'danger'],
  ['rejected', 'conversation.pinFailed', 'danger'],
] as const)('keeps the original pin state and offers an explicit retry after %s', async (outcome, title, tone) => {
  if (outcome === 'rejected') mockSetPinned.mockRejectedValueOnce(new Error('Write failed'))
  else mockSetPinned.mockResolvedValueOnce(outcome)
  await render(row())
  await fireEvent.press(button(actionsLabel))
  await fireEvent.press(button(pinLabel))
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title, tone }))
  expect(screen.queryByText('conversation.pinned')).toBeNull()
  expect(button(pinLabel)).toBeEnabled()
  await fireEvent.press(button(pinLabel))
  expect(screen.getByText('conversation.pinned')).toBeVisible()
  expect(button(conversation.title).props.accessibilityState?.selected).not.toBe(true)
})

it.each([['hidden', 'saved'], ['hidden', 'limit'], ['unmounted', 'failed']] as const)(
  'does not deliver late pin feedback or reuse stale handlers after the row is %s (%s)', async (change, outcome) => {
    let finish!: (result: typeof outcome) => void
    mockSetPinned.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const view = await render(row())
    await fireEvent.press(button(actionsLabel))
    const press = retainedPress(pinLabel)
    await fireEvent.press(button(pinLabel))
    if (change === 'unmounted') await view.unmount()
    else {
      await view.rerender(row({ interactionDisabled: true }))
      await view.rerender(row())
    }
    await act(async () => { finish(outcome) })
    await act(() => { press({} as never) })
    expect(mockToast).not.toHaveBeenCalled()
    expect(mockSetPinned).toHaveBeenCalledTimes(1)
    if (change === 'hidden') expect(button(actionsLabel)).toBeEnabled()
  },
)

it('makes open, Actions, Pin, Rename and Delete unavailable while search is pending', async () => {
  const onOpen = jest.fn()
  const view = await render(row({ onOpen }))
  await fireEvent.press(button(actionsLabel))
  expect(button(deleteLabel)).toBeEnabled()

  await view.rerender(row({ onOpen, interactionDisabled: true }))
  for (const label of [conversation.title, actionsLabel, pinLabel, 'conversation.rename', deleteLabel]) {
    expect(button(label)).toBeDisabled()
    await fireEvent.press(button(label))
  }
  await fireEvent(button(conversation.title), 'longPress')
  expect(onOpen).not.toHaveBeenCalled()
  expect(mockSetPinned).not.toHaveBeenCalled()
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockDelete).not.toHaveBeenCalled()
  expect(screen.queryByLabelText(renameLabel)).toBeNull()

  await view.rerender(row({ onOpen }))
  await fireEvent.press(button(conversation.title))
  expect(onOpen).toHaveBeenCalledWith(conversation.id)
})

it('does not save an existing draft while search is pending', async () => {
  const view = await render(row())
  await editTitle()

  await view.rerender(row({ interactionDisabled: true }))
  expect(button('common.save')).toBeDisabled()
  await fireEvent.press(button('common.save'))
  await fireEvent(screen.getByLabelText(renameLabel), 'submitEditing', submitEvent)
  expect(mockRename).not.toHaveBeenCalled()
  expect(screen.getByDisplayValue('Revised notes')).toBeVisible()

  await view.rerender(row())
  await fireEvent.press(button('common.save'))
  expect(mockRename.mock.calls).toEqual([[conversation.id, 'Revised notes']])
})

it.each([true, false])('keeps one pending rename across row recycling and settles the restored editor (saved: %s)', async saved => {
  let finish!: (saved: boolean) => void
  mockRename.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve }))
  const onRenamed = jest.fn()
  const list = (visible: boolean) => <ConversationRenameDrafts>{visible ? row({ onRenamed }) : null}</ConversationRenameDrafts>
  const view = await render(list(true))
  await editTitle()
  await fireEvent.press(button('common.save'))
  await view.rerender(list(false))
  await view.rerender(list(true))
  expect(screen.getByDisplayValue('Revised notes')).toBeDisabled()
  await fireEvent.press(button('common.save'))
  expect(mockRename).toHaveBeenCalledTimes(1)

  await act(async () => { finish(saved) })
  if (!saved) {
    expect(onRenamed).not.toHaveBeenCalled()
    expect(screen.getByDisplayValue('Revised notes')).toBeEnabled()
    await fireEvent.press(button('common.save'))
    expect(mockRename).toHaveBeenCalledTimes(2)
  }
  expect(onRenamed.mock.calls).toEqual([[false]])
  expect(screen.queryByLabelText(renameLabel)).toBeNull()
  await view.rerender(list(false))
  await view.rerender(list(true))
  expect(screen.queryByLabelText(renameLabel)).toBeNull()
})

it.each([true, false])('ignores the late rename of a replaced conversation when the same ID is edited again (saved: %s)', async saved => {
  let finish!: (saved: boolean) => void
  mockRename.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve }))
  const onRenamed = jest.fn()
  await render(<ConversationRenameDrafts>{row({ onRenamed })}</ConversationRenameDrafts>)
  const oldChange = (await editTitle()).props.onChangeText
  await fireEvent.press(button('common.save'))
  await act(() => notifyConversationEditorInvalidation(new Set([conversation.id])))
  expect(screen.queryByLabelText(renameLabel)).toBeNull()
  await editTitle('New title')
  await act(() => oldChange('Late text'))
  await act(async () => { finish(saved) })
  expect(screen.getByDisplayValue('New title')).toBeEnabled()
  expect(mockToast).not.toHaveBeenCalled()
  expect(onRenamed).not.toHaveBeenCalled()
})

describe('delete confirmation lifetime', () => {
  function deferredResult() {
    let resolve!: (value: boolean) => void
    let reject!: (error: Error) => void
    const promise = new Promise<boolean>((accept, fail) => { resolve = accept; reject = fail })
    return { promise, resolve, reject }
  }

  async function pressDelete() {
    if (!screen.queryByRole('button', { name: deleteLabel })) await fireEvent.press(button(actionsLabel))
    await fireEvent.press(button(deleteLabel))
  }

  it.each(['approval', 'rejection'] as const)('ignores late %s after a disabled row becomes interactive again', async outcome => {
    const confirmation = deferredResult()
    mockConfirm.mockReturnValueOnce(confirmation.promise)
    const view = await render(row())
    await pressDelete()
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    const signal: AbortSignal = mockConfirm.mock.calls[0][0].signal

    await view.rerender(row({ interactionDisabled: true }))
    const abortedWhileDisabled = signal.aborted
    await view.rerender(row())
    await act(async () => {
      if (outcome === 'approval') confirmation.resolve(true)
      else confirmation.reject(new Error('Confirmation unavailable'))
    })
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockToast).not.toHaveBeenCalled()
    expect(abortedWhileDisabled).toBe(true)

    mockConfirm.mockResolvedValueOnce(true)
    await pressDelete()
    expect(mockConfirm).toHaveBeenCalledTimes(2)
    expect(mockDelete.mock.calls).toEqual([[conversation.id]])
  })

  it('ignores a confirmation error after the row unmounts', async () => {
    const confirmation = deferredResult()
    mockConfirm.mockReturnValueOnce(confirmation.promise)
    const view = await render(row())
    await pressDelete()
    const signal: AbortSignal = mockConfirm.mock.calls[0][0].signal

    await view.unmount()
    await act(async () => { confirmation.reject(new Error('Confirmation unavailable')) })
    expect(signal.aborted).toBe(true)
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockToast).not.toHaveBeenCalled()
  })

  it.each([
    [true, 'conversation.deleteCompleted', 'mint'],
    [false, 'conversation.deleteFailed', 'danger'],
  ] as const)('reports the result of an approved deletion while the row is disabled (%s)', async (deleted, title, tone) => {
    const deletion = deferredResult()
    mockConfirm.mockResolvedValueOnce(true)
    mockDelete.mockReturnValueOnce(deletion.promise)
    const view = await render(row())
    await pressDelete()
    expect(mockDelete.mock.calls).toEqual([[conversation.id]])

    await view.rerender(row({ interactionDisabled: true }))
    expect(mockToast).not.toHaveBeenCalled()
    await act(async () => { deletion.resolve(deleted) })
    expect(mockToast).toHaveBeenCalledTimes(1)
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title, tone }))
    await view.rerender(row())
    expect(button(actionsLabel)).toBeEnabled()
  })
})

describe('Web row activation', () => {
  beforeEach(() => {
    jest.replaceProperty(Platform, 'OS', 'web')
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  function pointerEvent(clientX: number) {
    return { nativeEvent: { pointerId: 1, isPrimary: true, button: 0, clientX, clientY: 20 } }
  }

  const pointerClick = { nativeEvent: { type: 'click', detail: 1, pointerId: 1 } }
  const keyboardActivation = { nativeEvent: { type: 'keyup', key: 'Enter' } }
  const assistiveActivation = { nativeEvent: { type: 'click', detail: 0 } }

  it.each([
    ['a fresh pointer click', pointerClick],
    ['keyboard activation', keyboardActivation],
    ['assistive activation', assistiveActivation],
  ] as const)('rejects a click after a same-row drag and allows %s', async (_name, activation) => {
    const onOpen = jest.fn()
    await render(row({ onOpen }))
    const open = button(conversation.title)

    await fireEvent(open, 'pointerDown', pointerEvent(10))
    await fireEvent(open, 'pointerMove', pointerEvent(95))
    await fireEvent(open, 'pointerUp', pointerEvent(95))
    await fireEvent.press(open, pointerClick)
    expect(onOpen).not.toHaveBeenCalled()

    if (activation === pointerClick) {
      await fireEvent(open, 'pointerDown', pointerEvent(95))
      await fireEvent(open, 'pointerUp', pointerEvent(95))
    }
    await fireEvent.press(open, activation)
    expect(onOpen.mock.calls).toEqual([[conversation.id]])
  })

  it('rejects late pointer clicks after cancellation on Actions, Pin and Delete', async () => {
    await render(row())
    const actions = button(actionsLabel)

    await fireEvent(actions, 'pointerDown', pointerEvent(10))
    await fireEvent(actions, 'pointerCancel', pointerEvent(10))
    await fireEvent.press(actions, pointerClick)
    expect(screen.queryByRole('button', { name: deleteLabel })).toBeNull()

    await fireEvent.press(actions, keyboardActivation)
    const pin = button(pinLabel)
    await fireEvent(pin, 'pointerDown', pointerEvent(10))
    await fireEvent(pin, 'pointerCancel', pointerEvent(10))
    await fireEvent.press(pin, pointerClick)
    expect(mockSetPinned).not.toHaveBeenCalled()
    const remove = button(deleteLabel)
    await fireEvent(remove, 'pointerDown', pointerEvent(10))
    await fireEvent(remove, 'pointerCancel', pointerEvent(10))
    await fireEvent.press(remove, pointerClick)
    expect(mockConfirm).not.toHaveBeenCalled()

    await fireEvent.press(remove, assistiveActivation)
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(mockDelete).not.toHaveBeenCalled()
  })
})
