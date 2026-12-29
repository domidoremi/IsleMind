import { useRef, useState } from 'react'
import { Platform, TextInput } from 'react-native'
import { act, fireEvent, render } from '@testing-library/react-native'
import { installNavigationApiBrowserHistory } from '@/presentation/app-shell/navigationApiBrowserHistory'
import { useDesktopDraftLeave } from './useDesktopDraftLeave'

const mockConfirm = jest.fn<Promise<boolean>, [{ signal?: AbortSignal }]>()
const mockDiscard = jest.fn()
const mockClose = jest.fn()
const mockDialog = { confirm: mockConfirm }
const mockNavigation = { dispatch: jest.fn() }
const mockTranslate = (key: string) => key
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => mockDialog }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate }) }))
jest.mock('expo-router', () => ({
  useNavigation: () => mockNavigation,
  useRoute: () => ({ key: 'desktop-editor' }),
  useFocusEffect: (callback: () => void) => require('react').useEffect(callback, [callback]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('@/presentation/app-shell/useBrowserLeaveGuard', () => jest.requireActual('@/presentation/app-shell/useBrowserLeaveGuard.web'))

function SessionProbe() {
  const [text, setText] = useState('')
  const live = useRef({ blocked: false, snapshot: { text: '' } })
  function change(text: string) {
    if (live.current.snapshot.text !== text) live.current = { blocked: Boolean(text), snapshot: { text } }
    setText(text)
  }
  useDesktopDraftLeave(() => live.current, mockDiscard, mockClose)
  return <TextInput testID="session-input" value={text} onChangeText={change} />
}

function browserFixture(deferReplay = false) {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalPlatform = Platform.OS
  const traverse = (key: string) => Object.assign(new Event('navigate', { cancelable: true }), {
    navigationType: 'traverse', destination: { key, sameDocument: true },
  })
  const replayed: Event[] = []
  const navigation = Object.assign(new EventTarget(), {
    currentEntry: { key: 'session-entry' },
    traverseTo: jest.fn((key: string) => {
      if (!deferReplay) replay(key)
      return { finished: deferReplay ? new Promise<void>(() => {}) : Promise.resolve() }
    }),
  })
  function replay(key: string) {
    const event = traverse(key)
    replayed.push(event)
    navigation.dispatchEvent(event)
    return event
  }
  const browser = Object.assign(new EventTarget(), { navigation })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  Platform.OS = 'web'
  const dispose = installNavigationApiBrowserHistory(navigation as unknown as Navigation, () => ({ routes: [{ key: 'desktop-editor' }] }))
  return { browser, navigation, traverse, replay, replayed, restore() {
    dispose()
    Platform.OS = originalPlatform
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  } }
}

beforeEach(() => { jest.clearAllMocks(); mockConfirm.mockReset().mockResolvedValue(false) })

it('guards the first input before rendering and cleans up unload and history listeners', async () => {
  const browser = browserFixture()
  const screen = await render(<SessionProbe />)
  try {
    const clean = new Event('beforeunload', { cancelable: true })
    browser.browser.dispatchEvent(clean)
    expect(clean.defaultPrevented).toBe(false)
    await act(async () => {
      screen.getByTestId('session-input').props.onChangeText('First unsaved input')
      const unload = new Event('beforeunload', { cancelable: true })
      browser.browser.dispatchEvent(unload)
      expect(unload.defaultPrevented).toBe(true)
    })
    await act(async () => {
      screen.getByTestId('session-input').props.onChangeText('')
      const cleanAgain = new Event('beforeunload', { cancelable: true })
      browser.browser.dispatchEvent(cleanAgain)
      expect(cleanAgain.defaultPrevented).toBe(false)
    })
    await fireEvent.changeText(screen.getByTestId('session-input'), 'Held until unmount')
    await screen.unmount()
    const afterUnmount = new Event('beforeunload', { cancelable: true })
    browser.browser.dispatchEvent(afterUnmount)
    expect(afterUnmount.defaultPrevented).toBe(false)
    const back = browser.traverse('previous-entry')
    browser.navigation.dispatchEvent(back)
    expect(back.defaultPrevented).toBe(false)
    expect(mockConfirm).not.toHaveBeenCalled()
  } finally { await screen.unmount(); browser.restore() }
})

it.each([false, true])('reviews same-batch history Back without discarding before replay (approved: %s)', async accepted => {
  const browser = browserFixture()
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(done => { resolve = done }))
  const screen = await render(<SessionProbe />)
  try {
    const back = browser.traverse('previous-entry')
    await act(async () => {
      screen.getByTestId('session-input').props.onChangeText('Review this local input')
      browser.navigation.dispatchEvent(back)
    })
    expect(back.defaultPrevented).toBe(true)
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(browser.navigation.traverseTo).not.toHaveBeenCalled()
    await act(async () => { resolve(accepted) })
    expect(browser.navigation.traverseTo).toHaveBeenCalledTimes(accepted ? 1 : 0)
    if (!accepted) {
      mockConfirm.mockResolvedValueOnce(true)
      await act(async () => { browser.navigation.dispatchEvent(browser.traverse('previous-entry')) })
      expect(mockConfirm).toHaveBeenCalledTimes(2)
    }
    expect(browser.navigation.traverseTo).toHaveBeenCalledWith('previous-entry')
    expect(browser.replayed).toHaveLength(1)
    expect(browser.replayed[0].defaultPrevented).toBe(false)
    expect(screen.getByTestId('session-input')).toHaveProp('value', 'Review this local input')
    expect(mockDiscard).not.toHaveBeenCalled()
    expect(mockClose).not.toHaveBeenCalled()
  } finally { await screen.unmount(); browser.restore() }
})

it('rejects delayed browser replay if text changes after approval before rendering', async () => {
  const browser = browserFixture(true)
  const screen = await render(<SessionProbe />)
  try {
    await fireEvent.changeText(screen.getByTestId('session-input'), 'Reviewed input')
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => { browser.navigation.dispatchEvent(browser.traverse('previous-entry')) })
    expect(browser.navigation.traverseTo).toHaveBeenCalledWith('previous-entry')
    await act(async () => {
      screen.getByTestId('session-input').props.onChangeText('New input')
      expect(browser.replay('previous-entry').defaultPrevented).toBe(true)
    })
    expect(screen.getByTestId('session-input')).toHaveProp('value', 'New input')
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(mockDiscard).not.toHaveBeenCalled()
  } finally { await screen.unmount(); browser.restore() }
})

it('does not replay an approved Back after text changes and is restored during confirmation', async () => {
  const browser = browserFixture()
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(done => { resolve = done }))
  const screen = await render(<SessionProbe />)
  try {
    await fireEvent.changeText(screen.getByTestId('session-input'), 'Reviewed input')
    await act(async () => { browser.navigation.dispatchEvent(browser.traverse('previous-entry')) })
    await act(async () => {
      screen.getByTestId('session-input').props.onChangeText('New input')
      screen.getByTestId('session-input').props.onChangeText('Reviewed input')
      resolve(true)
    })
    expect(browser.navigation.traverseTo).not.toHaveBeenCalled()
    expect(screen.getByTestId('session-input')).toHaveProp('value', 'Reviewed input')
    expect(mockDiscard).not.toHaveBeenCalled()
  } finally { await screen.unmount(); browser.restore() }
})

it('aborts pending browser confirmation on unmount without replaying or discarding', async () => {
  const browser = browserFixture()
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(done => { resolve = done }))
  const screen = await render(<SessionProbe />)
  try {
    await fireEvent.changeText(screen.getByTestId('session-input'), 'Input before unmount')
    await act(async () => { browser.navigation.dispatchEvent(browser.traverse('previous-entry')) })
    const signal = mockConfirm.mock.calls[0][0].signal
    await screen.unmount()
    expect(signal?.aborted).toBe(true)
    await act(async () => { resolve(true) })
    expect(browser.navigation.traverseTo).not.toHaveBeenCalled()
    expect(mockDiscard).not.toHaveBeenCalled()
    expect(mockClose).not.toHaveBeenCalled()
  } finally { await screen.unmount(); browser.restore() }
})
