import { BackHandler, Platform, View } from 'react-native'
import { Suspense } from 'react'
import { act, fireEvent, render, within } from '@testing-library/react-native'
import { MainPagerShell, type MainPagerPage } from './MainPagerShell'
import { redirectSystemPath } from '../../../app/+native-intent'
import { AppNavigationContext } from '@/presentation/app-shell/AppNavigationContext'
import { getMainPagerNavigationIntent } from '@/presentation/app-shell/mainPagerNavigationIntent'

const mockRoute = { pathname: '/conversations' }
let mockFocused = true
const mockDismissTo = jest.fn()
const mockHomeEvents: string[] = []
let mockHomeSequence = 0
const mockNativeNavigation = { getState: jest.fn(), reset: jest.fn() }
const mockNativeRoute = { key: 'pager-route' }
let mockThemeFamily = 'minimal'
const mockScreenProps = jest.fn()

jest.mock('expo-router', () => ({
  usePathname: () => mockRoute.pathname,
  router: { dismissTo: (...args: unknown[]) => mockDismissTo(...args) },
}))
jest.mock('expo-router/react-navigation', () => ({
  useIsFocused: () => mockFocused,
  useNavigation: () => mockNativeNavigation,
  useNavigationState: (select: (state: unknown) => unknown) => select(mockNativeNavigation.getState()),
  useRoute: () => mockNativeRoute,
}))
jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({ colors: { background: { canvas: '#ffffff' }, ui: { family: mockThemeFamily, experience: { background: 'plain' } } } }),
}))
jest.mock('@/components/ui/isle', () => ({
  IsleScreen: ({ children, ...props }: { children: React.ReactNode }) => {
    mockScreenProps(props)
    const { View } = require('react-native')
    return <View>{children}</View>
  },
  IsleMotionFrame: ({ children, active }: { children: React.ReactNode; active: boolean }) => {
    const { View } = require('react-native')
    return <View testID={active ? 'active-page' : 'retained-page'}>{children}</View>
  },
}))
jest.mock('@/utils/lazyLoad', () => ({
  createLazyComponent: (loader: () => Promise<unknown>) => require('react').lazy(loader),
}))
jest.mock('./ConversationsScreenContent', () => ({
  ConversationsScreenContent: ({ onHome, onResumeConversation }: { onHome: () => void; onResumeConversation?: () => void }) => {
    const { Pressable: MockPressable, Text } = require('react-native')
    return <><MockPressable testID="history-new-chat" onPress={onHome}><Text>New chat</Text></MockPressable><MockPressable testID="history-return-chat" onPress={onResumeConversation}><Text>Return to chat</Text></MockPressable></>
  },
}))
jest.mock('./SettingsScreenContent', () => ({
  SettingsScreenContent: ({ onHome }: { onHome: () => void }) => {
    const { Pressable: MockPressable, Text } = require('react-native')
    return <MockPressable testID="settings-home" onPress={onHome}><Text>Home</Text></MockPressable>
  },
}))
jest.mock('./HomeScreenContent', () => ({
  HomeScreenContent: ({ active, onHistory, onSettings }: {
    active: boolean; onHistory: () => void; onSettings: () => void
  }) => {
    const React = require('react')
    const { Pressable: MockPressable, Text, TextInput, View } = require('react-native')
    const [instance] = React.useState(() => ++mockHomeSequence)
    const [draft, setDraft] = React.useState('')
    React.useEffect(() => {
      mockHomeEvents.push(`mount:${instance}`)
      return () => mockHomeEvents.push(`unmount:${instance}`)
    }, [instance])
    return (
      <View testID={`home-workspace-${instance}`}>
        <Text>{active ? 'Active composer' : 'Retained composer'}</Text>
        <TextInput testID="home-draft" value={draft} onChangeText={setDraft} />
        <MockPressable testID="home-history" onPress={onHistory}><Text>History</Text></MockPressable>
        <MockPressable testID="home-settings" onPress={onSettings}><Text>Settings</Text></MockPressable>
      </View>
    )
  },
}))

const shell = (initialPage: MainPagerPage) => (
  <Suspense fallback={null}><MainPagerShell initialPage={initialPage} /></Suspense>
)

beforeEach(() => {
  mockFocused = true
  mockRoute.pathname = '/conversations'
  mockDismissTo.mockReset()
  mockHomeEvents.length = 0
  mockHomeSequence = 0
  mockThemeFamily = 'minimal'
  mockScreenProps.mockReset()
  mockNativeNavigation.reset.mockReset()
  mockNativeNavigation.getState.mockReturnValue({ stale: false, type: 'stack', key: 'app-stack', index: 0,
    routeNames: ['conversations'], routes: [{ key: 'pager-route', name: 'conversations' }] })
})

it('keeps the animal-island main pager on the plain theme canvas', async () => {
  mockThemeFamily = 'animal-island-ui'
  const view = await render(shell('home'))
  expect(mockScreenProps.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ background: 'none' }))
  await view.unmount()
})

it('reuses a retained native main route before keeping another copy of its workspace', async () => {
  const retained = { key: 'retained-history', name: 'conversations' }
  mockNativeNavigation.getState.mockReturnValue({ stale: false, type: 'stack', key: 'app-stack', index: 2,
    routeNames: ['conversations', 'chat/[id]'], routes: [retained,
      { key: 'draft-owner', name: 'chat/[id]', params: { id: 'draft' } }, { key: 'pager-route', name: 'conversations' }] })
  const view = await render(shell('history'))
  expect(mockNativeNavigation.reset).toHaveBeenCalledTimes(1)
  expect(mockNativeNavigation.reset.mock.calls[0][0].routes).toEqual([{ ...retained, params: undefined, path: undefined }])
  expect(mockHomeEvents).toEqual([])
  await view.unmount()
})

it('rechecks the stack when the incoming native route is published after its first render', async () => {
  const retained = { key: 'retained-history', name: 'conversations' }
  const detail = { key: 'draft-owner', name: 'chat/[id]', params: { id: 'draft' } }
  const state = { stale: false, type: 'stack', key: 'app-stack', index: 1,
    routeNames: ['conversations', 'chat/[id]'], routes: [retained, detail] }
  mockNativeNavigation.getState.mockReturnValue(state)
  const view = await render(shell('history'))
  expect(mockNativeNavigation.reset).not.toHaveBeenCalled()
  mockNativeNavigation.getState.mockReturnValue({ ...state, index: 2,
    routes: [...state.routes, { key: 'pager-route', name: 'conversations' }] })
  await view.rerender(shell('history'))
  expect(mockNativeNavigation.reset).toHaveBeenCalledTimes(1)
  expect(mockNativeNavigation.reset.mock.calls[0][0].routes[0].key).toBe(retained.key)
  await view.unmount()
})

it('does not rewrite browser history when a main destination is repeated', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  try {
    mockNativeNavigation.getState.mockReturnValue({ stale: false, type: 'stack', key: 'app-stack', index: 1,
      routeNames: ['conversations'], routes: [{ key: 'previous', name: 'conversations' }, { key: 'pager-route', name: 'conversations' }] })
    const view = await render(shell('history'))
    expect(mockNativeNavigation.reset).not.toHaveBeenCalled()
    await view.unmount()
  } finally { platform.restore() }
})

it('pauses a covered root workspace without unmounting its composer or changing its draft', async () => {
  mockRoute.pathname = '/'
  const view = await render(shell('home'))
  await fireEvent.changeText(view.getByTestId('home-draft'), 'Keep this draft behind the document')
  mockFocused = false
  await view.rerender(shell('home'))
  expect(view.getByText('Retained composer')).toBeTruthy()
  expect(view.queryByTestId('active-page')).toBeNull()
  mockFocused = true
  await view.rerender(shell('home'))
  expect(view.getByText('Active composer')).toBeTruthy()
  expect(view.getByTestId('home-draft').props.value).toBe('Keep this draft behind the document')
  expect(mockHomeEvents).toEqual(['mount:1'])
})

it.each([
  ['/conversations', 'history', 'history-new-chat'],
  ['/settings', 'settings', 'settings-home'],
] as const)('does not mount a disposable composer before returning from %s to Home', async (pathname, page, trigger) => {
  mockRoute.pathname = pathname
  const view = await render(shell(page))
  expect(mockHomeEvents).toEqual([])

  await fireEvent.press(view.getByTestId(trigger))

  expect(mockDismissTo.mock.calls).toEqual([['/']])
  expect(mockHomeEvents).toEqual([])
  expect(view.queryByText('Retained composer')).toBeNull()
  expect(view.queryByText('Active composer')).toBeNull()
})

it.each([
  ['/conversations', 'history', 'history-new-chat'],
  ['/settings', 'settings', 'settings-home'],
] as const)('mounts one composer only after the %s handoff reaches the root route', async (pathname, page, trigger) => {
  mockRoute.pathname = pathname
  const outgoing = await render(shell(page))

  await fireEvent.press(outgoing.getByTestId(trigger))
  expect(outgoing.getByTestId(trigger)).toBeTruthy()
  expect(mockHomeEvents).toEqual([])
  await outgoing.unmount()

  mockRoute.pathname = '/'
  const root = await render(shell('home'))
  expect(root.getByText('Active composer')).toBeTruthy()
  expect(mockHomeEvents).toEqual(['mount:1'])
  expect(mockDismissTo.mock.calls).toEqual([['/']])

  await root.rerender(shell('home'))
  expect(mockHomeEvents).toEqual(['mount:1'])
})

it.each([
  ['home-history', 'history-new-chat'],
  ['home-settings', 'settings-home'],
])('keeps the existing root composer when returning through %s', async (outgoing, returning) => {
  mockRoute.pathname = '/'
  const view = await render(shell('home'))
  expect(mockHomeEvents).toEqual(['mount:1'])

  await fireEvent.press(view.getByTestId(outgoing))
  await view.findByTestId(returning)
  await fireEvent.press(view.getByTestId(returning))

  expect(view.getByText('Active composer')).toBeTruthy()
  expect(mockHomeEvents).toEqual(['mount:1'])
  expect(mockDismissTo).not.toHaveBeenCalled()
})

it('does not expose an outgoing Home workspace on repeated fast History New chat clicks', async () => {
  const view = await render(shell('history'))
  const trigger = view.getByTestId('history-new-chat')
  await fireEvent.press(trigger)
  await fireEvent.press(trigger)
  await view.rerender(shell('history'))

  expect(mockDismissTo.mock.calls).toEqual([['/'], ['/']])
  expect(mockHomeEvents).toEqual([])
  expect(view.queryByText('Retained composer')).toBeNull()

  await view.unmount()
  mockRoute.pathname = '/'
  const root = await render(shell('home'))
  expect(root.getByText('Active composer')).toBeTruthy()
  expect(mockHomeEvents).toEqual(['mount:1'])
})

it.each(['home-settings', 'home-history'])('honors repeated warm Home intents from %s while retaining the draft and composer', async outgoing => {
  mockRoute.pathname = '/'
  const view = await render(shell('home'))
  await fireEvent.changeText(view.getByTestId('home-draft'), 'Keep this unsent draft 日本語')
  for (let cycle = 0; cycle < 2; cycle++) {
    await fireEvent.press(view.getByTestId(outgoing))
    await view.findByText('Retained composer')
    await act(() => {
      expect(redirectSystemPath({ path: 'islemind://home', initial: false })).toBe('/')
    })
    expect(view.getByText('Active composer')).toBeTruthy()
    expect(view.getByTestId('home-draft').props.value).toBe('Keep this unsent draft 日本語')
  }
  expect(mockHomeEvents).toEqual(['mount:1'])
  expect(mockDismissTo).not.toHaveBeenCalled()
})

it.each([['/settings', 'settings'], ['/conversations', 'history']] as const)(
  'leaves the outgoing %s shell without mounting a disposable composer for a Home intent', async (pathname, page) => {
    mockRoute.pathname = pathname
    const outgoing = await render(shell(page))
    await act(() => { redirectSystemPath({ path: 'islemind://home', initial: false }) })
    mockRoute.pathname = '/'
    await outgoing.rerender(shell(page))
    expect(mockHomeEvents).toEqual([])
    await outgoing.unmount()
    const root = await render(shell('home'))
    expect(root.getByText('Active composer')).toBeTruthy()
    expect(mockHomeEvents).toEqual(['mount:1'])
  },
)

it('does not treat cold startup or unrelated child links as a fresh root-page intent', async () => {
  mockRoute.pathname = '/'
  const view = await render(shell('home'))
  await fireEvent.press(view.getByTestId('home-settings'))
  await view.findByText('Retained composer')
  const previous = getMainPagerNavigationIntent()
  await act(() => {
    expect(redirectSystemPath({ path: 'islemind://home', initial: true })).toBe('/')
    expect(redirectSystemPath({ path: 'islemind://settings/providers?setup=add', initial: false })).toBe('/settings/providers?setup=add')
  })
  expect(getMainPagerNavigationIntent()).toBe(previous)
  expect(view.getByText('Retained composer')).toBeTruthy()
})

it('keeps return-to-conversation separate from the explicit New chat action', async () => {
  mockRoute.pathname = '/conversations'
  const resumeConversation = jest.fn()
  const view = await render(<AppNavigationContext.Provider value={{ open: false, sidebarVisible: false, show: jest.fn(), resumeConversation, registerSource: jest.fn() }}>
    {shell('history')}
  </AppNavigationContext.Provider>)
  await fireEvent.press(view.getByTestId('history-return-chat'))
  expect(resumeConversation).toHaveBeenCalledTimes(1)
  expect(mockDismissTo).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('history-new-chat'))
  expect(resumeConversation).toHaveBeenCalledTimes(1)
  expect(mockDismissTo).toHaveBeenCalledWith('/')
  expect(mockHomeEvents).toEqual([])
})

it('uses the same original-conversation return for the system Back action', async () => {
  const subscription = jest.spyOn(BackHandler, 'addEventListener')
  const resumeConversation = jest.fn()
  try {
    const view = await render(<AppNavigationContext.Provider value={{ open: false, sidebarVisible: false, show: jest.fn(), resumeConversation, registerSource: jest.fn() }}>
      {shell('history')}
    </AppNavigationContext.Provider>)
    const handler = subscription.mock.calls.find(([event]) => event === 'hardwareBackPress')![1]
    await act(() => { expect(handler({ type: 'hardwareBackPress', timeStamp: 1 })).toBe(true) })
    expect(resumeConversation).toHaveBeenCalledTimes(1)
    expect(mockDismissTo).not.toHaveBeenCalled()
    await view.unmount()
  } finally { subscription.mockRestore() }
})

it('shows the retained root composer after New chat leaves a separate History route', async () => {
  const routes = (separateHistory: boolean) => (
    <Suspense fallback={null}>
      <View testID="retained-root-route"><MainPagerShell initialPage="home" /></View>
      {separateHistory ? <View testID="separate-history-route"><MainPagerShell initialPage="history" /></View> : null}
    </Suspense>
  )
  mockRoute.pathname = '/'
  const view = await render(routes(false))
  const root = within(view.getByTestId('retained-root-route'))
  const originalInput = root.getByTestId('home-draft')
  await fireEvent.changeText(originalInput, 'Keep this unsent root draft 日本語')

  for (let cycle = 0; cycle < 2; cycle++) {
    await fireEvent.press(root.getByTestId('home-history'))
    expect(root.getByText('Retained composer')).toBeTruthy()
    mockFocused = false
    mockRoute.pathname = '/conversations'
    await view.rerender(routes(false))

    mockFocused = true
    await view.rerender(routes(true))
    const outgoing = within(view.getByTestId('separate-history-route'))
    await fireEvent.press(outgoing.getByTestId('history-new-chat'))
    expect(mockHomeEvents).toEqual(['mount:1'])

    mockRoute.pathname = '/'
    await view.rerender(routes(false))
    expect(root.getByText('Active composer')).toBeTruthy()
    expect(root.getByTestId('home-draft')).toBe(originalInput)
    expect(root.getByTestId('home-draft').props.value).toBe('Keep this unsent root draft 日本語')
  }
  expect(mockDismissTo.mock.calls).toEqual([['/'], ['/']])
  expect(mockHomeEvents).toEqual(['mount:1'])
})
