import { useEffect } from 'react'
import { Platform, TextInput } from 'react-native'
import { act, render } from '@testing-library/react-native'
import { installNavigationApiBrowserHistory } from '@/presentation/app-shell/navigationApiBrowserHistory'
import type { AgentTaskPort } from './agentTaskPort'
import { useAgentTaskLaunch } from './useAgentTaskLaunch'

const mockConfirm = jest.fn()
const mockNotice = jest.fn()
const mockOpenRun = jest.fn()
const mockNavigation = { dispatch: jest.fn() }
const mockDialog = { confirm: mockConfirm, notice: mockNotice }
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => mockDialog }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('expo-router', () => ({
  useNavigation: () => mockNavigation,
  useRoute: () => ({ key: 'task-launch' }),
  useFocusEffect: (callback: () => void) => require('react').useEffect(callback, [callback]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('@/presentation/app-shell/useBrowserLeaveGuard', () => jest.requireActual('@/presentation/app-shell/useBrowserLeaveGuard.web'))

function runtimeFixture() {
  const unexpected = async () => { throw new Error('Unexpected task command') }
  return {
    definitions: { list: async () => [] }, listRuns: async () => [], get: async () => undefined,
    budget: async () => undefined, sources: async () => [], activities: async () => ({ entries: [] }),
    effects: { list: async () => ({ entries: [] }), subscribe: () => () => {} },
    subscribe: () => () => {}, canSteerLiveRun: () => false, backgroundEnabled: () => false, setBackground: unexpected,
    subscribeExecutionCheck: () => () => {}, hasUnconfirmedExecution: () => false,
    start: jest.fn<ReturnType<AgentTaskPort['start']>, Parameters<AgentTaskPort['start']>>(unexpected),
    resume: unexpected, approve: unexpected, pause: unexpected, cancel: unexpected, steer: unexpected, saveDocument: unexpected,
  } satisfies AgentTaskPort
}

const launchActions = { start: async () => {} }
function Launch({ runtime }: { runtime: AgentTaskPort }) {
  const launch = useAgentTaskLaunch(runtime, 'source-chat', mockOpenRun)
  useEffect(() => { launch.acceptAgents(['agent']) }, [launch.acceptAgents])
  launchActions.start = () => launch.start({ id: 'agent', revision: 1 })
  return <TextInput testID="request" value={launch.draft.text} onChangeText={text => launch.change({ text })} />
}

function browserFixture() {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const originalPlatform = Platform.OS
  const traverse = (key: string) => Object.assign(new Event('navigate', { cancelable: true }), {
    navigationType: 'traverse', destination: { key, sameDocument: true },
  })
  const replayed: Event[] = []
  const navigation = Object.assign(new EventTarget(), {
    currentEntry: { key: 'launch-entry' },
    traverseTo: jest.fn((key: string) => {
      const event = traverse(key)
      replayed.push(event)
      navigation.dispatchEvent(event)
      return { finished: Promise.resolve() }
    }),
  })
  const browser = Object.assign(new EventTarget(), { navigation })
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  Platform.OS = 'web'
  const dispose = installNavigationApiBrowserHistory(navigation as unknown as Navigation, () => ({ routes: [{ key: 'task-launch' }] }))
  return { browser, navigation, traverse, replayed, unload() {
    const event = new Event('beforeunload', { cancelable: true })
    browser.dispatchEvent(event)
    return event.defaultPrevented
  }, restore() {
    dispose()
    Platform.OS = originalPlatform
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  } }
}

beforeEach(() => { jest.clearAllMocks(); mockConfirm.mockReset().mockResolvedValue(false) })

it('protects the first task input on unload before rendering and releases clean or unmounted drafts', async () => {
  const browser = browserFixture()
  const runtime = runtimeFixture()
  const screen = await render(<Launch runtime={runtime} />)
  try {
    expect(browser.unload()).toBe(false)
    await act(async () => {
      screen.getByTestId('request').props.onChangeText('Keep this task')
      expect(browser.unload()).toBe(true)
    })
    await act(async () => {
      screen.getByTestId('request').props.onChangeText('  ')
      expect(browser.unload()).toBe(false)
    })
    await act(async () => { screen.getByTestId('request').props.onChangeText('Unsaved task') })
    expect(browser.unload()).toBe(true)
    await screen.unmount()
    expect(browser.unload()).toBe(false)
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(runtime.start).not.toHaveBeenCalled()
  } finally { await screen.unmount(); browser.restore() }
})

it.each([false, true])('reviews the first task input before browser traversal (approved: %s)', async approved => {
  const browser = browserFixture()
  let resolve!: (accepted: boolean) => void
  mockConfirm.mockImplementationOnce(() => new Promise<boolean>(accept => { resolve = accept }))
  const runtime = runtimeFixture()
  const screen = await render(<Launch runtime={runtime} />)
  try {
    const back = browser.traverse('previous-entry')
    await act(async () => {
      screen.getByTestId('request').props.onChangeText('Keep this task')
      browser.navigation.dispatchEvent(back)
    })
    expect(back.defaultPrevented).toBe(true)
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(browser.navigation.traverseTo).not.toHaveBeenCalled()
    await act(async () => { resolve(approved) })
    expect(browser.navigation.traverseTo).toHaveBeenCalledTimes(approved ? 1 : 0)
    if (!approved) {
      mockConfirm.mockResolvedValueOnce(true)
      await act(async () => { browser.navigation.dispatchEvent(browser.traverse('previous-entry')) })
      expect(mockConfirm).toHaveBeenCalledTimes(2)
      expect(browser.navigation.traverseTo).toHaveBeenCalledTimes(1)
    }
    expect(browser.replayed[0].defaultPrevented).toBe(false)
    expect(screen.getByTestId('request')).toHaveProp('value', 'Keep this task')
    expect(runtime.start).not.toHaveBeenCalled()
  } finally { await screen.unmount(); browser.restore() }
})

it('guards an immediate task start before rendering and releases the draft after failure and clear', async () => {
  const browser = browserFixture()
  let rejectStart!: (reason: Error) => void
  const runtime = runtimeFixture()
  runtime.start.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectStart = reject }))
  let started: Promise<void> | undefined
  const screen = await render(<Launch runtime={runtime} />)
  try {
    const back = browser.traverse('previous-entry')
    await act(async () => {
      screen.getByTestId('request').props.onChangeText('Start this task')
      started = launchActions.start()
      expect(browser.unload()).toBe(true)
      browser.navigation.dispatchEvent(back)
    })
    expect(runtime.start).toHaveBeenCalledTimes(1)
    expect(back.defaultPrevented).toBe(true)
    expect(mockNotice).toHaveBeenCalledWith(expect.objectContaining({ title: 'taskExperience.launchPendingTitle' }))
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(browser.navigation.traverseTo).not.toHaveBeenCalled()
    await act(async () => { rejectStart(new Error('Synthetic start failure')) })
    expect(screen.getByTestId('request')).toHaveProp('value', 'Start this task')
    await act(async () => {
      screen.getByTestId('request').props.onChangeText('')
      expect(browser.unload()).toBe(false)
    })
    expect(mockOpenRun).not.toHaveBeenCalled()
  } finally {
    if (started) await act(async () => { rejectStart(new Error('Synthetic cleanup')); await started })
    await screen.unmount()
    browser.restore()
  }
})
