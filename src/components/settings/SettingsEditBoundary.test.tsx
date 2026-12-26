import { useRef, useState } from 'react'
import { Platform, Pressable as MockPressable, Text, TextInput } from 'react-native'
import { act, fireEvent, render } from '@testing-library/react-native'
import { installNavigationApiBrowserHistory } from '@/presentation/app-shell/navigationApiBrowserHistory'
import { SettingsEditBoundary, useSettingsDraft, useSettingsLeave } from './SettingsEditBoundary'

const mockConfirm = jest.fn()
const mockDispatch = jest.fn()
const mockNavigate = jest.fn()
let mockFocused = true
let mockRemove: (event: { data: { action: unknown } }) => void
const mockDialog = { confirm: mockConfirm }
let mockBeforeRemove: ((event: { data: { action: unknown }; defaultPrevented: boolean; preventDefault: () => void }) => void) | undefined
const mockRemoveListener = jest.fn()
const mockNavigation = { dispatch: mockDispatch, addListener: jest.fn((_event: string, listener: NonNullable<typeof mockBeforeRemove>) => {
  mockBeforeRemove = listener
  return mockRemoveListener
}) }
const mockTranslate = (key: string) => key
const mockDraftActions: Record<string, () => void> = {}
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => mockDialog }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate }) }))
jest.mock('expo-router', () => ({
  useNavigation: () => mockNavigation,
  useRoute: () => ({ key: 'settings-editor' }),
  useFocusEffect: (callback: () => void) => require('react').useEffect(() => mockFocused ? callback() : undefined, [callback, mockFocused]),
}))
jest.mock('@/presentation/app-shell/useBrowserLeaveGuard', () => jest.requireActual('@/presentation/app-shell/useBrowserLeaveGuard.web'))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: (_blocked: boolean, callback: typeof mockRemove) => { mockRemove = callback } }))
function Form({ busy = false, live = false, readBusy }: { busy?: boolean; live?: boolean; readBusy?: () => boolean }) {
  const [draft, setDraft] = useState('')
  const [help, setHelp] = useState(false)
  const snapshot = useRef({ draft })
  function changeDraft(draft: string) {
    if (snapshot.current.draft !== draft) snapshot.current = { draft }
    setDraft(draft)
  }
  const replaceDraft = useSettingsDraft(Boolean(draft), busy, () => changeDraft(''), draft,
    live ? () => snapshot.current : undefined, live ? () => Boolean(snapshot.current.draft) : undefined, readBusy)
  const leave = useSettingsLeave()
  mockDraftActions.leave = () => { void leave(mockNavigate) }
  mockDraftActions.replace = () => { void replaceDraft(mockNavigate) }
  return <><TextInput testID="draft" value={draft} onChangeText={changeDraft} />
    <MockPressable testID="help" onPress={() => setHelp(!help)}><Text>{help ? 'reader' : 'editor'}</Text></MockPressable>
    <MockPressable testID="replace" onPress={() => void replaceDraft(mockNavigate)}><Text>Replace</Text></MockPressable>
    <MockPressable testID="leave" onPress={() => void leave(mockNavigate)}><Text>Leave</Text></MockPressable></>
}
beforeEach(() => { jest.clearAllMocks(); mockFocused = true; mockBeforeRemove = undefined; mockConfirm.mockReset().mockResolvedValue(false) })
it('reading help does not submit, discard or serialize a draft', async () => {
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('draft'), 'partial configuration')
  await fireEvent.press(screen.getByTestId('help'))
  await fireEvent.press(screen.getByTestId('help'))
  expect(screen.getByTestId('draft').props.value).toBe('partial configuration')
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockNavigate).not.toHaveBeenCalled()
})
it('keeps editing on cancel and clears the session on confirmed navigation', async () => {
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('draft'), 'partial')
  await fireEvent.press(screen.getByTestId('leave'))
  expect(mockNavigate).not.toHaveBeenCalled()
  expect(screen.getByTestId('draft').props.value).toBe('partial')
  mockConfirm.mockResolvedValue(true)
  await fireEvent.press(screen.getByTestId('leave'))
  expect(mockNavigate).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('draft').props.value).toBe('')
})
it('guards native/route removal and blocks navigation during saving', async () => {
  const screen = await render(<SettingsEditBoundary><Form busy /></SettingsEditBoundary>)
  await fireEvent.press(screen.getByTestId('leave'))
  expect(mockNavigate).not.toHaveBeenCalled()
  await screen.rerender(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('draft'), 'partial')
  mockConfirm.mockResolvedValue(true)
  await act(async () => { mockRemove({ data: { action: { type: 'POP' } } }); await Promise.resolve() })
  expect(mockDispatch).toHaveBeenCalledWith({ type: 'POP' })
  expect(screen.getByTestId('draft').props.value).toBe('')
})

it.each(['leave', 'replace'])('blocks same-batch %s during a live save and requires an explicit retry', async action => {
  let saving = false
  const screen = await render(<SettingsEditBoundary><Form readBusy={() => saving} /></SettingsEditBoundary>)
  try {
    await act(() => {
      saving = true
      mockDraftActions[action]()
      expect(mockNavigate).not.toHaveBeenCalled()
    })
    expect(mockConfirm).not.toHaveBeenCalled()
    saving = false
    expect(mockNavigate).not.toHaveBeenCalled()
    await act(() => mockDraftActions[action]())
    expect(mockNavigate).toHaveBeenCalledTimes(1)
    expect(mockConfirm).not.toHaveBeenCalled()
  } finally { await screen.unmount() }
})

it.each(['leave', 'replace'])('rejects %s consent if a live save starts without rendering', async action => {
  let saving = false
  let accept: ((approved: boolean) => void) | undefined
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { accept = resolve }))
  const screen = await render(<SettingsEditBoundary><Form readBusy={() => saving} /></SettingsEditBoundary>)
  try {
    await fireEvent.changeText(screen.getByTestId('draft'), 'kept draft')
    await act(() => mockDraftActions[action]())
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    saving = true
    await act(() => accept?.(true))
    expect(mockNavigate).not.toHaveBeenCalled()
    expect(screen.getByTestId('draft')).toHaveProp('value', 'kept draft')
    saving = false
    expect(mockNavigate).not.toHaveBeenCalled()
    mockConfirm.mockResolvedValueOnce(true)
    await act(() => mockDraftActions[action]())
    expect(mockConfirm).toHaveBeenCalledTimes(2)
    expect(mockNavigate).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('draft')).toHaveProp('value', '')
  } finally {
    await act(() => accept?.(true))
    await screen.unmount()
  }
})

it('blocks same-batch Android removal during a live save and releases its listener', async () => {
  let saving = false
  const previousPlatform = Platform.OS
  Platform.OS = 'android'
  const screen = await render(<SettingsEditBoundary><Form readBusy={() => saving} /></SettingsEditBoundary>)
  try {
    expect(mockNavigation.addListener).toHaveBeenCalledWith('beforeRemove', expect.any(Function))
    const event = { data: { action: { type: 'GO_BACK' } }, defaultPrevented: false, preventDefault: jest.fn() }
    await act(() => {
      saving = true
      mockBeforeRemove?.(event)
      mockRemove(event)
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      expect(mockDispatch).not.toHaveBeenCalled()
    })
    expect(mockConfirm).not.toHaveBeenCalled()
    saving = false
    const retry = { ...event, preventDefault: jest.fn() }
    await act(() => mockBeforeRemove?.(retry))
    expect(retry.preventDefault).not.toHaveBeenCalled()
    await screen.unmount()
    expect(mockRemoveListener).toHaveBeenCalledTimes(1)
  } finally { await screen.unmount(); Platform.OS = previousPlatform }
})

it.each(['leave', 'replace'])('ignores a late %s approval after the editor unmounts', async action => {
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('draft'), 'kept draft')
  await fireEvent.press(screen.getByTestId(action))
  const options = mockConfirm.mock.calls[0][0]
  await screen.unmount()
  await act(async () => { resolve(true); await Promise.resolve() })
  expect(mockNavigate).not.toHaveBeenCalled()
  expect(options.signal?.aborted).toBe(true)
})

it.each(['leave', 'replace'])('cancels a pending %s confirmation when the retained editor loses focus', async action => {
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('draft'), 'kept draft')
  await fireEvent.press(screen.getByTestId(action))
  const options = mockConfirm.mock.calls[0][0]
  mockFocused = false
  await screen.rerender(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  await act(async () => { resolve(true); await Promise.resolve() })
  expect(options.signal.aborted).toBe(true)
  expect(mockNavigate).not.toHaveBeenCalled()
  expect(screen.getByTestId('draft').props.value).toBe('kept draft')
})

it.each(['leave', 'replace'])('keeps a fresh %s confirmation single-flight when the old request settles after refocus', async action => {
  let resolveOld!: (approved: boolean) => void
  let resolveNew!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolveOld = settle }))
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('draft'), 'kept draft')
  await fireEvent.press(screen.getByTestId(action))
  mockFocused = false
  await screen.rerender(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  mockFocused = true
  await screen.rerender(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolveNew = settle }))
  await fireEvent.press(screen.getByTestId(action))
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  await act(async () => { resolveOld(true); await Promise.resolve() })
  await fireEvent.press(screen.getByTestId(action))
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockNavigate).not.toHaveBeenCalled()
  expect(screen.getByTestId('draft').props.value).toBe('kept draft')
  await act(async () => { resolveNew(true); await Promise.resolve() })
  expect(mockNavigate).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('draft').props.value).toBe('')
})

it('retires an unfinished background leave confirmation when the editor regains focus', async () => {
  mockFocused = false
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('draft'), 'kept draft')
  await fireEvent.press(screen.getByTestId('leave'))
  mockFocused = true
  await screen.rerender(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  await act(async () => { resolve(true); await Promise.resolve() })
  expect(mockConfirm.mock.calls[0][0].signal.aborted).toBe(true)
  expect(mockNavigate).not.toHaveBeenCalled()
  expect(screen.getByTestId('draft').props.value).toBe('kept draft')
})

it.each(['leave', 'replace'])('keeps %s confirmation single-flight and rechecks an in-progress save', async action => {
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('draft'), 'kept draft')
  await fireEvent.press(screen.getByTestId(action))
  await fireEvent.press(screen.getByTestId(action))
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await screen.rerender(<SettingsEditBoundary><Form busy /></SettingsEditBoundary>)
  await act(async () => { resolve(true); await Promise.resolve() })
  expect(mockNavigate).not.toHaveBeenCalled()
  expect(screen.getByTestId('draft').props.value).toBe('kept draft')
})

it.each(['leave', 'replace'])('keeps the draft when a %s confirmation fails and allows another attempt', async action => {
  mockConfirm.mockRejectedValueOnce(new Error('prompt unavailable'))
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('draft'), 'kept draft')
  await fireEvent.press(screen.getByTestId(action))
  expect(mockNavigate).not.toHaveBeenCalled()
  expect(screen.getByTestId('draft').props.value).toBe('kept draft')
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(screen.getByTestId(action))
  expect(mockNavigate).toHaveBeenCalledTimes(1)
})

it.each(['leave', 'replace'])('rejects stale %s consent even when a dirty draft changes back to its reviewed value', async action => {
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('draft'), 'reviewed')
  await fireEvent.press(screen.getByTestId(action))
  await fireEvent.changeText(screen.getByTestId('draft'), 'new content')
  await fireEvent.changeText(screen.getByTestId('draft'), 'reviewed')
  await act(async () => { resolve(true); await Promise.resolve() })
  expect(mockNavigate).not.toHaveBeenCalled()
  expect(screen.getByTestId('draft').props.value).toBe('reviewed')
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(screen.getByTestId(action))
  expect(mockNavigate).toHaveBeenCalledTimes(1)
})

it.each(['leave', 'replace'])('rechecks live input before applying a pending %s approval', async action => {
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  const screen = await render(<SettingsEditBoundary><Form live /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('draft'), 'reviewed')
  await fireEvent.press(screen.getByTestId(action))
  await act(async () => {
    screen.getByTestId('draft').props.onChangeText('latest input')
    resolve(true)
    await Promise.resolve()
  })
  expect(mockNavigate).not.toHaveBeenCalled()
  expect(screen.getByTestId('draft')).toHaveProp('value', 'latest input')
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(screen.getByTestId(action))
  expect(mockNavigate).toHaveBeenCalledTimes(1)
})

it.each(['leave', 'replace'])('asks before %s discards the first live input before rendering', async action => {
  const screen = await render(<SettingsEditBoundary><Form live /></SettingsEditBoundary>)
  await act(async () => {
    screen.getByTestId('draft').props.onChangeText('first input')
    mockDraftActions[action]()
    await Promise.resolve()
  })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockNavigate).not.toHaveBeenCalled()
  expect(screen.getByTestId('draft')).toHaveProp('value', 'first input')
})

it.each(['leave', 'replace'])('can confirm %s after the first live input before rendering', async action => {
  mockConfirm.mockResolvedValueOnce(true)
  const screen = await render(<SettingsEditBoundary><Form live /></SettingsEditBoundary>)
  await act(async () => {
    screen.getByTestId('draft').props.onChangeText('first input')
    mockDraftActions[action]()
    await Promise.resolve()
  })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(mockNavigate).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('draft')).toHaveProp('value', '')
})

it.each(['leave', 'replace'])('allows %s when live input is restored to a clean draft before rendering', async action => {
  const screen = await render(<SettingsEditBoundary><Form live /></SettingsEditBoundary>)
  await act(async () => {
    const change = screen.getByTestId('draft').props.onChangeText
    change('temporary input')
    change('')
    mockDraftActions[action]()
    await Promise.resolve()
  })
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(mockNavigate).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('draft')).toHaveProp('value', '')
})

it.each(['leave', 'replace'])('does not invalidate %s consent just because help is opened', async action => {
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('draft'), 'reviewed')
  await fireEvent.press(screen.getByTestId(action))
  await fireEvent.press(screen.getByTestId('help'))
  await act(async () => { resolve(true); await Promise.resolve() })
  expect(mockNavigate).toHaveBeenCalledTimes(1)
})

it('does not let an old page prompt discard a newly mounted editor', async () => {
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  const screen = await render(<SettingsEditBoundary><Form key="original" /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('draft'), 'reviewed')
  await fireEvent.press(screen.getByTestId('leave'))
  await screen.rerender(<SettingsEditBoundary><Form key="replacement" /></SettingsEditBoundary>)
  await fireEvent.changeText(screen.getByTestId('draft'), 'replacement draft')
  await act(async () => { resolve(true); await Promise.resolve() })
  expect(mockNavigate).not.toHaveBeenCalled()
  expect(screen.getByTestId('draft').props.value).toBe('replacement draft')
})

function browserFixture(deferReplay = false) {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalPlatform = Platform.OS
  const traverse = (key: string, sameDocument = true, navigationType = 'traverse') => Object.assign(
    new Event('navigate', { cancelable: true }), { navigationType, destination: { key, sameDocument } },
  )
  const replayed: Event[] = []
  const navigation = Object.assign(new EventTarget(), { currentEntry: { key: 'editor-entry' }, traverseTo: jest.fn((key: string) => {
    if (!deferReplay) replay(key)
    return { finished: Promise.resolve() }
  }) })
  function replay(key: string) {
    const event = traverse(key)
    replayed.push(event)
    navigation.dispatchEvent(event)
    return event
  }
  const browser = Object.assign(new EventTarget(), { navigation })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  Platform.OS = 'web'
  const dispose = installNavigationApiBrowserHistory(navigation as unknown as Navigation, () => ({ routes: [{ key: 'settings-editor' }] }))
  return { browser, navigation, traverse, replay, replayed, restore() {
    dispose()
    Platform.OS = originalPlatform
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  } }
}

it('blocks same-batch browser traversal during a live save without replaying it', async () => {
  let saving = false
  const browser = browserFixture()
  const screen = await render(<SettingsEditBoundary><Form readBusy={() => saving} /></SettingsEditBoundary>)
  try {
    const back = browser.traverse('previous-entry')
    await act(() => {
      saving = true
      browser.navigation.dispatchEvent(back)
      expect(back.defaultPrevented).toBe(true)
    })
    expect(browser.navigation.traverseTo).not.toHaveBeenCalled()
    expect(mockConfirm).not.toHaveBeenCalled()
    saving = false
    expect(browser.navigation.traverseTo).not.toHaveBeenCalled()
    const retry = browser.traverse('previous-entry')
    await act(() => browser.navigation.dispatchEvent(retry))
    expect(retry.defaultPrevented).toBe(false)
  } finally { await screen.unmount(); browser.restore() }
})

it('protects the first live input on browser unload before rendering and releases clean drafts', async () => {
  const browser = browserFixture()
  const screen = await render(<SettingsEditBoundary><Form live /></SettingsEditBoundary>)
  try {
    const cleanUnload = new Event('beforeunload', { cancelable: true })
    browser.browser.dispatchEvent(cleanUnload)
    expect(cleanUnload.defaultPrevented).toBe(false)
    await act(async () => {
      screen.getByTestId('draft').props.onChangeText('first browser input')
      const unload = new Event('beforeunload', { cancelable: true })
      browser.browser.dispatchEvent(unload)
      expect(unload.defaultPrevented).toBe(true)
    })
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(screen.getByTestId('draft')).toHaveProp('value', 'first browser input')
    await act(async () => {
      screen.getByTestId('draft').props.onChangeText('')
      const unload = new Event('beforeunload', { cancelable: true })
      browser.browser.dispatchEvent(unload)
      expect(unload.defaultPrevented).toBe(false)
    })
    await screen.unmount()
    const afterUnmount = new Event('beforeunload', { cancelable: true })
    browser.browser.dispatchEvent(afterUnmount)
    expect(afterUnmount.defaultPrevented).toBe(false)
  } finally { await screen.unmount(); browser.restore() }
})

it.each([false, true])('reviews the first live input before browser traversal before rendering (approved: %s)', async approved => {
  const browser = browserFixture()
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(accept => { resolve = accept }))
  const screen = await render(<SettingsEditBoundary><Form live /></SettingsEditBoundary>)
  try {
    const back = browser.traverse('previous-entry')
    await act(async () => {
      screen.getByTestId('draft').props.onChangeText('first browser input')
      browser.navigation.dispatchEvent(back)
    })
    expect(back.defaultPrevented).toBe(true)
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(browser.navigation.traverseTo).not.toHaveBeenCalled()
    await act(async () => { resolve(approved) })
    expect(browser.navigation.traverseTo).toHaveBeenCalledTimes(approved ? 1 : 0)
    if (approved) expect(browser.replayed[0].defaultPrevented).toBe(false)
    else {
      mockConfirm.mockResolvedValueOnce(true)
      await act(async () => { browser.navigation.dispatchEvent(browser.traverse('previous-entry')) })
      expect(mockConfirm).toHaveBeenCalledTimes(2)
      expect(browser.navigation.traverseTo).toHaveBeenCalledTimes(1)
      expect(browser.replayed[0].defaultPrevented).toBe(false)
    }
    expect(screen.getByTestId('draft')).toHaveProp('value', 'first browser input')
  } finally { await screen.unmount(); browser.restore() }
})

it('returns to the retained editor entry without prompting while still guarding traversal past it', async () => {
  const browser = browserFixture()
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  try {
    await fireEvent.changeText(screen.getByTestId('draft'), 'retained import draft')
    browser.navigation.currentEntry = { key: 'reader-entry' }
    const backToEditor = browser.traverse('editor-entry')
    await act(async () => { browser.navigation.dispatchEvent(backToEditor) })
    expect(backToEditor.defaultPrevented).toBe(false)
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(screen.getByTestId('draft').props.value).toBe('retained import draft')
    const pastEditor = browser.traverse('another-entry-with-the-same-url')
    await act(async () => { browser.navigation.dispatchEvent(pastEditor) })
    expect(pastEditor.defaultPrevented).toBe(true)
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('draft').props.value).toBe('retained import draft')
  } finally { await screen.unmount(); browser.restore() }
})

it('holds browser history traversal until discard is confirmed, without losing the draft on cancel', async () => {
  const browser = browserFixture()
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  try {
    await fireEvent.changeText(screen.getByTestId('draft'), 'unsaved browser draft')
    const back = browser.traverse('previous-entry')
    await act(async () => { browser.navigation.dispatchEvent(back) })
    expect(back.defaultPrevented).toBe(true)
    expect(screen.getByTestId('draft').props.value).toBe('unsaved browser draft')
    expect(browser.navigation.traverseTo).not.toHaveBeenCalled()

    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => { browser.navigation.dispatchEvent(browser.traverse('previous-entry')) })
    expect(browser.navigation.traverseTo).toHaveBeenCalledTimes(1)
    expect(browser.navigation.traverseTo).toHaveBeenCalledWith('previous-entry')
    expect(browser.replayed[0].defaultPrevented).toBe(false)
    // This fixture dispatches navigation events without ever removing the route.
    expect(screen.getByTestId('draft').props.value).toBe('unsaved browser draft')
  } finally { await screen.unmount(); browser.restore() }
})

it('blocks a delayed replay if the editor changes after consent', async () => {
  const browser = browserFixture(true)
  browser.navigation.traverseTo.mockImplementationOnce(() => ({ finished: new Promise<void>(() => {}) }))
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  try {
    await fireEvent.changeText(screen.getByTestId('draft'), 'reviewed draft')
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => { browser.navigation.dispatchEvent(browser.traverse('previous-entry')) })
    expect(browser.navigation.traverseTo).toHaveBeenCalledWith('previous-entry')
    await fireEvent.changeText(screen.getByTestId('draft'), 'edited after consent')
    expect(browser.replay('previous-entry').defaultPrevented).toBe(true)
    expect(screen.getByTestId('draft').props.value).toBe('edited after consent')
    expect(mockConfirm).toHaveBeenCalledTimes(1)
  } finally { await screen.unmount(); browser.restore() }
})

it('revokes staged browser consent when live input arrives before rendering', async () => {
  const browser = browserFixture(true)
  browser.navigation.traverseTo.mockImplementationOnce(() => ({ finished: new Promise<void>(() => {}) }))
  const screen = await render(<SettingsEditBoundary><Form live /></SettingsEditBoundary>)
  try {
    await fireEvent.changeText(screen.getByTestId('draft'), 'reviewed draft')
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => { browser.navigation.dispatchEvent(browser.traverse('previous-entry')) })
    expect(browser.navigation.traverseTo).toHaveBeenCalledWith('previous-entry')
    await act(async () => {
      screen.getByTestId('draft').props.onChangeText('latest input')
      expect(browser.replay('previous-entry').defaultPrevented).toBe(true)
    })
    expect(screen.getByTestId('draft')).toHaveProp('value', 'latest input')
    expect(mockConfirm).toHaveBeenCalledTimes(1)
  } finally { await screen.unmount(); browser.restore() }
})

it.each([true, false])('invalidates staged browser consent when focus changes from %s', async initiallyFocused => {
  mockFocused = initiallyFocused
  const browser = browserFixture(true)
  browser.navigation.traverseTo.mockImplementationOnce(() => ({ finished: new Promise<void>(() => {}) }))
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  try {
    await fireEvent.changeText(screen.getByTestId('draft'), 'retained draft')
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => { browser.navigation.dispatchEvent(browser.traverse('previous-entry')) })
    expect(browser.navigation.traverseTo).toHaveBeenCalledWith('previous-entry')
    mockFocused = !initiallyFocused
    await screen.rerender(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
    expect(browser.replay('previous-entry').defaultPrevented).toBe(true)
    expect(screen.getByTestId('draft').props.value).toBe('retained draft')
    expect(mockConfirm).toHaveBeenCalledTimes(1)
  } finally { await screen.unmount(); browser.restore() }
})

it('blocks browser traversal while saving, keeps unload protection, and releases listeners on unmount', async () => {
  const browser = browserFixture()
  const screen = await render(<SettingsEditBoundary><Form busy /></SettingsEditBoundary>)
  try {
    const back = browser.traverse('previous-entry')
    await act(async () => { browser.navigation.dispatchEvent(back) })
    expect(back.defaultPrevented).toBe(true)
    expect(mockConfirm).not.toHaveBeenCalled()
    const unload = new Event('beforeunload', { cancelable: true })
    browser.browser.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(true)
    const push = browser.traverse('next-entry', true, 'push')
    browser.navigation.dispatchEvent(push)
    expect(push.defaultPrevented).toBe(false)
    const documentNavigation = browser.traverse('other-document', false)
    browser.navigation.dispatchEvent(documentNavigation)
    expect(documentNavigation.defaultPrevented).toBe(false)
    await screen.unmount()
    const afterUnmount = browser.traverse('previous-entry')
    browser.navigation.dispatchEvent(afterUnmount)
    expect(afterUnmount.defaultPrevented).toBe(false)
  } finally { await screen.unmount(); browser.restore() }
})

it('does not replay a pending browser traversal after its boundary unmounts', async () => {
  const browser = browserFixture()
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(settle => { resolve = settle }))
  const screen = await render(<SettingsEditBoundary><Form /></SettingsEditBoundary>)
  try {
    await fireEvent.changeText(screen.getByTestId('draft'), 'kept browser draft')
    await act(async () => { browser.navigation.dispatchEvent(browser.traverse('previous-entry')) })
    await screen.unmount()
    await act(async () => { resolve(true); await Promise.resolve() })
    expect(browser.navigation.traverseTo).not.toHaveBeenCalled()
  } finally { await screen.unmount(); browser.restore() }
})
