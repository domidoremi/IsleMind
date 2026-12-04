import { act, fireEvent, render, screen } from '@testing-library/react-native'
import { router } from 'expo-router'
import { Platform } from 'react-native'
import { ConversationRow } from './ConversationRow'

const mockRename = jest.fn<Promise<boolean>, [string, string]>()
const mockDelete = jest.fn<Promise<boolean>, [string]>()
const mockSelect = jest.fn()
const mockConfirm = jest.fn()
const mockToast = jest.fn()

jest.mock('expo-router', () => ({ router: { push: jest.fn() } }))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values?: { title?: string }) => values?.title ? `${key}: ${values.title}` : key,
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
  IslePressable: require('react-native').Pressable,
  useIsleDialog: () => ({ confirm: mockConfirm, toast: mockToast }),
}))
jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal' }),
}))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'reduced' }))
jest.mock('@/store/chatStore', () => ({
  useChatStore: (select: (state: unknown) => unknown) => select({ rename: mockRename, delete: mockDelete, select: mockSelect }),
}))

const conversation = { id: 'notes', title: 'Project notes', updatedAt: 1, preview: 'Draft outline' }
const actionsLabel = `messageBubble.actions: ${conversation.title}`
const renameLabel = `conversation.renameAccessibilityLabel: ${conversation.title}`
const deleteLabel = `conversation.deleteAccessibilityLabel: ${conversation.title}`
const submitEvent = { nativeEvent: { text: 'Revised notes' } }

function row(props: { interactionDisabled?: boolean; onOpen?: (id: string) => void; onRenamed?: () => void } = {}) {
  return <ConversationRow conversation={conversation} index={0} themeId="minimal" now={1} {...props} />
}

function button(name: string) {
  return screen.getByRole('button', { name })
}

async function editTitle(value = 'Revised notes') {
  await fireEvent.press(button(actionsLabel))
  await fireEvent.press(button('conversation.rename'))
  await fireEvent.changeText(screen.getByLabelText(renameLabel), value)
  return screen.getByLabelText(renameLabel)
}

beforeEach(() => {
  jest.clearAllMocks()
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

it('makes open, Actions, Rename and Delete unavailable while search is pending', async () => {
  const onOpen = jest.fn()
  const view = await render(row({ onOpen }))
  await fireEvent.press(button(actionsLabel))
  expect(button(deleteLabel)).toBeEnabled()

  await view.rerender(row({ onOpen, interactionDisabled: true }))
  for (const label of [conversation.title, actionsLabel, 'conversation.rename', deleteLabel]) {
    expect(button(label)).toBeDisabled()
    await fireEvent.press(button(label))
  }
  await fireEvent(button(conversation.title), 'longPress')
  expect(onOpen).not.toHaveBeenCalled()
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

  it('rejects late pointer clicks after cancellation on Actions and Delete', async () => {
    await render(row())
    const actions = button(actionsLabel)

    await fireEvent(actions, 'pointerDown', pointerEvent(10))
    await fireEvent(actions, 'pointerCancel', pointerEvent(10))
    await fireEvent.press(actions, pointerClick)
    expect(screen.queryByRole('button', { name: deleteLabel })).toBeNull()

    await fireEvent.press(actions, keyboardActivation)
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
