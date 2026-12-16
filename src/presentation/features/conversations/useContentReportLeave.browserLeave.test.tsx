import { useRef, useState } from 'react'
import { Platform, TextInput } from 'react-native'
import { act, fireEvent, render } from '@testing-library/react-native'
import { installNavigationApiBrowserHistory } from '@/presentation/app-shell/navigationApiBrowserHistory'
import { useContentReportLeave } from './useContentReportLeave'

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
  useRoute: () => ({ key: 'report-editor' }),
  useFocusEffect: (callback: () => void) => require('react').useEffect(callback, [callback]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('@/presentation/app-shell/useBrowserLeaveGuard', () => jest.requireActual('@/presentation/app-shell/useBrowserLeaveGuard.web'))

function ReportProbe() {
  const [note, setNote] = useState('')
  const live = useRef({ blocked: false, snapshot: { note: '' } })
  function changeNote(note: string) {
    if (live.current.snapshot.note !== note) live.current = { blocked: Boolean(note), snapshot: { note } }
    setNote(note)
  }
  useContentReportLeave(() => live.current, mockDiscard, mockClose)
  return <TextInput testID="note" value={note} onChangeText={changeNote} />
}

function browserFixture(deferReplay = false) {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalPlatform = Platform.OS
  const traverse = (key: string) => Object.assign(new Event('navigate', { cancelable: true }), {
    navigationType: 'traverse', destination: { key, sameDocument: true },
  })
  const replayed: Event[] = []
  const navigation = Object.assign(new EventTarget(), {
    currentEntry: { key: 'report-entry' },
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
  const dispose = installNavigationApiBrowserHistory(navigation as unknown as Navigation, () => ({ routes: [{ key: 'report-editor' }] }))
  return { browser, navigation, traverse, replay, replayed, restore() {
    dispose()
    Platform.OS = originalPlatform
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  } }
}

beforeEach(() => { jest.clearAllMocks(); mockConfirm.mockReset().mockResolvedValue(false) })

it('protects the first report input before rendering, releases a clean draft, and removes unload protection on unmount', async () => {
  const browser = browserFixture()
  const screen = await render(<ReportProbe />)
  try {
    const clean = new Event('beforeunload', { cancelable: true })
    browser.browser.dispatchEvent(clean)
    expect(clean.defaultPrevented).toBe(false)
    await act(async () => {
      screen.getByTestId('note').props.onChangeText('first report input')
      const unload = new Event('beforeunload', { cancelable: true })
      browser.browser.dispatchEvent(unload)
      expect(unload.defaultPrevented).toBe(true)
    })
    expect(screen.getByTestId('note')).toHaveProp('value', 'first report input')
    await act(async () => {
      screen.getByTestId('note').props.onChangeText('')
      const restored = new Event('beforeunload', { cancelable: true })
      browser.browser.dispatchEvent(restored)
      expect(restored.defaultPrevented).toBe(false)
    })
    await fireEvent.changeText(screen.getByTestId('note'), 'kept before unmount')
    const dirty = new Event('beforeunload', { cancelable: true })
    browser.browser.dispatchEvent(dirty)
    expect(dirty.defaultPrevented).toBe(true)
    await screen.unmount()
    const afterUnmount = new Event('beforeunload', { cancelable: true })
    browser.browser.dispatchEvent(afterUnmount)
    expect(afterUnmount.defaultPrevented).toBe(false)
    const backAfterUnmount = browser.traverse('previous-entry')
    browser.navigation.dispatchEvent(backAfterUnmount)
    expect(backAfterUnmount.defaultPrevented).toBe(false)
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(mockDiscard).not.toHaveBeenCalled()
    expect(mockClose).not.toHaveBeenCalled()
  } finally { await screen.unmount(); browser.restore() }
})

it.each([false, true])('reviews the first report input before rendering and keeps approval valid after rendering (approved: %s)', async approved => {
  const browser = browserFixture()
  let resolve!: (approved: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(accept => { resolve = accept }))
  const screen = await render(<ReportProbe />)
  try {
    const back = browser.traverse('previous-entry')
    await act(async () => {
      screen.getByTestId('note').props.onChangeText('first report input')
      browser.navigation.dispatchEvent(back)
    })
    expect(back.defaultPrevented).toBe(true)
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('note')).toHaveProp('value', 'first report input')
    expect(browser.navigation.traverseTo).not.toHaveBeenCalled()
    await act(async () => { resolve(approved) })
    expect(browser.navigation.traverseTo).toHaveBeenCalledTimes(approved ? 1 : 0)
    if (!approved) {
      expect(screen.getByTestId('note')).toHaveProp('value', 'first report input')
      mockConfirm.mockResolvedValueOnce(true)
      await act(async () => { browser.navigation.dispatchEvent(browser.traverse('previous-entry')) })
      expect(mockConfirm).toHaveBeenCalledTimes(2)
      expect(browser.navigation.traverseTo).toHaveBeenCalledTimes(1)
    }
    expect(browser.navigation.traverseTo).toHaveBeenCalledWith('previous-entry')
    expect(browser.replayed).toHaveLength(1)
    expect(browser.replayed[0].defaultPrevented).toBe(false)
    // This fixture leaves the report mounted when it dispatches a traversal.
    expect(screen.getByTestId('note')).toHaveProp('value', 'first report input')
    expect(mockDiscard).not.toHaveBeenCalled()
    expect(mockClose).not.toHaveBeenCalled()
  } finally { await screen.unmount(); browser.restore() }
})

it('rejects delayed browser replay when live report input changes after approval before rendering', async () => {
  const browser = browserFixture(true)
  const screen = await render(<ReportProbe />)
  try {
    await fireEvent.changeText(screen.getByTestId('note'), 'reviewed report input')
    mockConfirm.mockResolvedValueOnce(true)
    await act(async () => { browser.navigation.dispatchEvent(browser.traverse('previous-entry')) })
    expect(browser.navigation.traverseTo).toHaveBeenCalledWith('previous-entry')
    await act(async () => {
      screen.getByTestId('note').props.onChangeText('latest report input')
      expect(browser.replay('previous-entry').defaultPrevented).toBe(true)
    })
    expect(screen.getByTestId('note')).toHaveProp('value', 'latest report input')
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(mockDiscard).not.toHaveBeenCalled()
    expect(mockClose).not.toHaveBeenCalled()
  } finally { await screen.unmount(); browser.restore() }
})
