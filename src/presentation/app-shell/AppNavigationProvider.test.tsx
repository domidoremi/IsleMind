import { useEffect, useState } from 'react'
import { TextInput, Text, type GestureResponderEvent } from 'react-native'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { fireEvent, render, act } from '@testing-library/react-native'
import { AppNavigationProvider } from './AppNavigationProvider'
import { AppNavigationButton } from './AppNavigationButton'
import { MainNavigationScope, NavigationLeaveBoundary, useAppNavigation, type NavigationLeave, type NavigationOrigin, type NavigationSource } from './AppNavigationContext'

let mockViewport = { width: 390, height: 844, scale: 1, fontScale: 1 }
let mockGenerationStatus: { conversationId: string; conversationTitle: string; messageId: string } | null = null
jest.mock('@/components/ui/useGlobalGenerationStatus', () => ({ useGlobalGenerationStatus: () => mockGenerationStatus }))
jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => ({ currentId: 'selected-chat' }) } }))
const mockPush = jest.fn(), mockDismiss = jest.fn(), mockIntent = jest.fn(), mockReplace = jest.fn(), mockDispatch = jest.fn()
const mockLocation = { path: '/documents', routes: [{ name: 'index' }, { name: 'documents/index' }] as { name: string; key?: string; params?: object }[] }
const mockNavigationStateListeners = new Set<() => void>()
const mockNavigationRef = {
  dispatch: mockDispatch,
  getRootState: () => ({ routes: [{ name: '__root', state: { key: 'app-stack', routes: mockLocation.routes.map(route => ({ key: route.name, ...route })), index: mockLocation.routes.length - 1 } }], index: 0 }),
  addListener: (_event: 'state', callback: () => void) => {
    mockNavigationStateListeners.add(callback)
    return () => { mockNavigationStateListeners.delete(callback) }
  },
}
jest.mock('expo-router', () => ({
  usePathname: () => mockLocation.path,
  useNavigationContainerRef: () => mockNavigationRef,
  router: { push: (...args: unknown[]) => mockPush(...args), dismissTo: (...args: unknown[]) => mockDismiss(...args), replace: (...args: unknown[]) => mockReplace(...args) },
}))
jest.mock('expo-router/react-navigation', () => ({ useIsFocused: () => true, useRoute: () => ({ key: mockLocation.routes.at(-1)?.key ?? mockLocation.routes.at(-1)?.name }) }))
jest.mock('./mainPagerNavigationIntent', () => ({ recordMainPagerNavigationIntent: (...args: unknown[]) => mockIntent(...args) }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', 'minimal')
  return { colors, design: colors.design, canonicalThemeId: 'minimal' }
} }))
jest.mock('@/components/ui/isle', () => {
  const { View, Pressable } = require('react-native')
  return { IslePressable: Pressable, IsleMotionFrame: View }
})
jest.mock('@/components/ui/isle/GlassSurface', () => ({ GlassSurface: require('react-native').View }))
jest.mock('@/components/ui/isle/IsleLandscape', () => ({ IsleLandscape: () => null }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/AppModal', () => ({ Modal: require('react-native').Modal }))
const mockRestoreFocus = jest.fn((..._args: unknown[]) => () => undefined)
jest.mock('@/platform/native/restoreAccessibilityFocus', () => ({ restoreAccessibilityFocus: (...args: unknown[]) => mockRestoreFocus(...args) }))

beforeEach(() => {
  jest.clearAllMocks()
  mockGenerationStatus = null
  mockViewport = { width: 390, height: 844, scale: 1, fontScale: 1 }
  jest.spyOn(require('react-native'), 'useWindowDimensions').mockImplementation(() => mockViewport)
  mockLocation.path = '/documents'
  mockLocation.routes = [{ name: 'index' }, { name: 'documents/index' }]
})
afterEach(() => jest.restoreAllMocks())
const tree = (leave: NavigationLeave = action => action()) => <AppNavigationProvider>
  <NavigationLeaveBoundary leave={leave}><AppNavigationButton /></NavigationLeaveBoundary>
</AppNavigationProvider>
const open = (view: Awaited<ReturnType<typeof render>>) => fireEvent.press(view.getByTestId('app-navigation-open'), { currentTarget: { focus: jest.fn() } })

it('restores the current navigation control when opening the menu unmounts the composer trigger', async () => {
  jest.useFakeTimers()
  const header = { focus: jest.fn() } as unknown as GestureResponderEvent['currentTarget']
  const composer = { focus: jest.fn() } as unknown as GestureResponderEvent['currentTarget']
  let composerMounted = true
  const resolveComposer = () => composerMounted ? composer : null
  function Controls() {
    const navigation = useAppNavigation()!
    useEffect(() => navigation.registerSource('header', {
      routeKey: 'documents/index', resolveControl: () => header,
    } as NavigationSource), [navigation.registerSource])
    useEffect(() => {
      if (navigation.open) composerMounted = false
    }, [navigation.open])
    return <Text testID="open-composer-menu" onPress={() => navigation.show({
      control: composer, resolveControl: resolveComposer,
    } as NavigationOrigin)}>Navigate</Text>
  }
  try {
    const view = await render(<AppNavigationProvider><Controls /></AppNavigationProvider>)
    await fireEvent.press(view.getByTestId('open-composer-menu'))
    await fireEvent.press(view.getByTestId('app-navigation-close'))
    await act(() => jest.runOnlyPendingTimers())
    expect(mockRestoreFocus).toHaveBeenLastCalledWith(header)
    expect(mockRestoreFocus).not.toHaveBeenCalledWith(composer)
  } finally { jest.useRealTimers() }
})

it('cancels deferred menu focus when another route opens before the frame', async () => {
  jest.useFakeTimers()
  try {
    const view = await render(tree())
    await open(view)
    await fireEvent.press(view.getByTestId('app-navigation-close'))
    mockLocation.path = '/help'
    mockLocation.routes.push({ name: 'help/index' })
    await view.rerender(tree())
    await act(() => jest.runOnlyPendingTimers())
    expect(mockRestoreFocus).not.toHaveBeenCalled()
  } finally { jest.useRealTimers() }
})

it('closes an open navigation menu when a different editor takes over the same path', async () => {
  mockLocation.path = '/agent'
  mockLocation.routes = [{ name: 'index' }, { name: 'agent/index', key: 'form-one', params: { conversationId: 'one' } }]
  const view = await render(tree())
  await open(view)
  expect(view.getByTestId('app-navigation-menu')).toBeTruthy()

  mockLocation.routes[1] = { name: 'agent/index', key: 'form-two', params: { conversationId: 'two' } }
  await act(() => mockNavigationStateListeners.forEach(listener => listener()))

  expect(view.queryByTestId('app-navigation-menu')).toBeNull()
  expect(mockRestoreFocus).not.toHaveBeenCalled()
})

it.each(['settings', 'generation-status'] as const)('ignores a stale %s menu press before the new editor renders', async destination => {
  mockLocation.path = '/agent'
  mockLocation.routes = [{ name: 'index' }, { name: 'agent/index', key: 'form-one', params: { conversationId: 'one' } }]
  mockGenerationStatus = { conversationId: 'running-chat', conversationTitle: 'Original chat', messageId: 'response' }
  const leave = jest.fn((action: () => void) => action())
  const view = await render(tree(leave))
  await open(view)

  mockLocation.routes[1] = { name: 'agent/index', key: 'form-two', params: { conversationId: 'two' } }
  await fireEvent.press(view.getByTestId(`app-navigation-${destination}`), { currentTarget: {} })

  expect(leave).not.toHaveBeenCalled()
  expect(mockPush).not.toHaveBeenCalled()
  expect(view.queryByTestId('app-navigation-menu')).toBeNull()
})

it('opens and closes without navigating, then resumes the retained root composer with a pager intent', async () => {
  const view = await render(tree())
  await open(view)
  expect(mockPush).not.toHaveBeenCalled()
  expect(mockDismiss).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('app-navigation-close'))
  expect(view.queryByTestId('app-navigation-menu')).toBeNull()
  await open(view)
  await fireEvent.press(view.getByTestId('app-navigation-chat'))
  expect(mockIntent).toHaveBeenCalledWith('/')
  expect(mockDismiss).toHaveBeenCalledWith('/')
})

it('keeps running status inside navigation and respects the editor before opening the exact active conversation', async () => {
  mockGenerationStatus = { conversationId: 'running-chat', conversationTitle: 'Original chat', messageId: 'response' }
  let proceed: (() => void) | undefined
  const leave = jest.fn((action: () => void) => { proceed = action })
  const view = await render(tree(leave))
  expect(view.getByTestId('app-navigation-generation-marker')).toBeTruthy()
  expect(view.queryByTestId('app-navigation-generation-status')).toBeNull()
  await open(view)
  await fireEvent.press(view.getByTestId('app-navigation-generation-status'), { currentTarget: {} })
  expect(leave).toHaveBeenCalledTimes(1)
  expect(mockPush).not.toHaveBeenCalled()
  await act(() => proceed!())
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'running-chat' } })
})

it('ignores an old generation-navigation approval after a different editor takes over the same path', async () => {
  mockLocation.path = '/agent'
  mockLocation.routes = [{ name: 'index' }, { name: 'agent/index', key: 'form-one', params: { conversationId: 'one' } }]
  mockGenerationStatus = { conversationId: 'running-chat', conversationTitle: 'Original chat', messageId: 'response' }
  let proceed: (() => void) | undefined
  const view = await render(tree(action => { proceed = action }))
  await open(view)
  await fireEvent.press(view.getByTestId('app-navigation-generation-status'), { currentTarget: {} })

  mockLocation.routes[1] = { name: 'agent/index', key: 'form-two', params: { conversationId: 'two' } }
  await act(() => proceed!())

  expect(mockPush).not.toHaveBeenCalled()
  expect(mockDismiss).not.toHaveBeenCalled()
})

it('shows an inline running conversation in the collapsed desktop sidebar without a floating footer', async () => {
  mockViewport = { width: 1440, height: 900, scale: 1, fontScale: 1 }
  mockGenerationStatus = { conversationId: 'running-chat', conversationTitle: 'Original chat', messageId: 'response' }
  const view = await render(tree())
  await fireEvent.press(view.getByTestId('app-navigation-toggle-sidebar'))
  await fireEvent.press(view.getByTestId('app-navigation-generation-status'), { currentTarget: {} })
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'running-chat' } })
})

it('clears the native navigation value when the running response stops', async () => {
  mockGenerationStatus = { conversationId: 'running-chat', conversationTitle: 'Original chat', messageId: 'response' }
  const view = await render(tree())
  expect(view.getByTestId('app-navigation-open').props.accessibilityValue.text).toBeTruthy()
  mockGenerationStatus = null
  await view.rerender(tree())
  expect(view.queryByTestId('app-navigation-generation-marker')).toBeNull()
  // Android retains the previous description when this prop is removed.
  expect(view.getByTestId('app-navigation-open').props.accessibilityValue).toEqual({ text: '' })
  await open(view)
  expect(view.queryByTestId('app-navigation-generation-status')).toBeNull()
})

it('resumes the selected running conversation inside the existing Home pager', async () => {
  mockLocation.path = '/'
  mockLocation.routes = [{ name: 'index' }]
  mockGenerationStatus = { conversationId: 'selected-chat', conversationTitle: 'Home', messageId: 'response' }
  const navigate = jest.fn()
  const view = await render(<AppNavigationProvider><MainNavigationScope value={{ current: 'history', navigate }}>
    <AppNavigationButton />
  </MainNavigationScope></AppNavigationProvider>)
  await open(view)
  await fireEvent.press(view.getByTestId('app-navigation-generation-status'), { currentTarget: {} })
  expect(navigate).toHaveBeenCalledWith('chat')
  expect(mockPush).not.toHaveBeenCalled()
  expect(mockDismiss).not.toHaveBeenCalled()
})

it.each(['standalone chat', 'Home chat'] as const)('restores focus without navigating when generation is already visible in %s', async page => {
  jest.useFakeTimers()
  try {
    const id = 'selected-chat'
    const home = page === 'Home chat'
    mockLocation.path = home ? '/' : `/chat/${id}`
    mockLocation.routes = home ? [{ name: 'index' }] : [{ name: 'chat/[id]', params: { id } }]
    mockGenerationStatus = { conversationId: id, conversationTitle: 'Current chat', messageId: 'response' }
    const control = { focus: jest.fn() } as unknown as GestureResponderEvent['currentTarget']
    const beforeNavigate = jest.fn((action: () => void) => action())
    const navigate = jest.fn()
    function MenuTrigger() {
      const navigation = useAppNavigation()!
      return <Text testID="menu-trigger" onPress={() => navigation.show({
        control, beforeNavigate, main: home ? { current: 'chat', navigate } : undefined,
      })}>Navigate</Text>
    }
    const view = await render(<AppNavigationProvider><MenuTrigger /></AppNavigationProvider>)
    await fireEvent.press(view.getByTestId('menu-trigger'))
    await fireEvent.press(view.getByTestId('app-navigation-generation-status'), { currentTarget: {} })
    await act(() => jest.runOnlyPendingTimers())

    expect(view.queryByTestId('app-navigation-menu')).toBeNull()
    expect(mockRestoreFocus).toHaveBeenLastCalledWith(control)
    expect(beforeNavigate).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
    expect(mockPush).not.toHaveBeenCalled()
    expect(mockDismiss).not.toHaveBeenCalled()
  } finally { jest.useRealTimers() }
})

it('waits for the owning editor before navigation and never clears the draft itself', async () => {
  let proceed: (() => void) | undefined
  const leave = jest.fn((action: () => void) => { proceed = action })
  const view = await render(tree(leave))
  await open(view)
  await fireEvent.press(view.getByTestId('app-navigation-tasks'))
  expect(view.queryByTestId('app-navigation-menu')).toBeNull()
  expect(leave).toHaveBeenCalledTimes(1)
  expect(mockPush).not.toHaveBeenCalled()
  await act(() => proceed!())
  expect(mockPush).toHaveBeenCalledWith('/agent')
})

it('pops the exact route count to the retained task overview and never rewrites a scoped form', async () => {
  mockLocation.path = '/agent'
  mockLocation.routes = [{ name: 'index' }, { name: 'agent/index', key: 'task-overview' }, { name: 'settings/agents' },
    { name: 'agent/index', key: 'task-form', params: { conversationId: 'fixture' } }]
  const view = await render(tree())
  await open(view)
  await fireEvent.press(view.getByTestId('app-navigation-tasks'))
  expect(mockDispatch).toHaveBeenCalledWith({ type: 'POP', target: 'app-stack', payload: { count: 2 } })
  expect(mockDismiss).not.toHaveBeenCalled()
  expect(mockReplace).not.toHaveBeenCalled()
})

it('replaces a direct-linked task form with the overview instead of clearing route parameters in place', async () => {
  mockLocation.path = '/agent'
  mockLocation.routes = [{ name: 'agent/index', key: 'task-form', params: { conversationId: 'fixture' } }]
  const view = await render(tree())
  await open(view)
  await fireEvent.press(view.getByTestId('app-navigation-tasks'))
  expect(mockReplace).toHaveBeenCalledWith('/agent')
  expect(mockDispatch).not.toHaveBeenCalled()
  expect(mockDismiss).not.toHaveBeenCalled()
})

it('cancels a delayed exact pop when the active route changes but its pathname stays the same', async () => {
  mockLocation.path = '/agent'
  mockLocation.routes = [{ name: 'agent/index', key: 'task-overview' }, { name: 'agent/index', key: 'form-one', params: { conversationId: 'one' } }]
  let proceed: (() => void) | undefined
  const view = await render(tree(action => { proceed = action }))
  await open(view)
  await fireEvent.press(view.getByTestId('app-navigation-tasks'))
  mockLocation.routes[1] = { name: 'agent/index', key: 'form-two', params: { conversationId: 'two' } }
  await act(() => proceed!())
  expect(mockDispatch).not.toHaveBeenCalled()
  expect(mockDismiss).not.toHaveBeenCalled()
})

it('does not ask to discard an edit when selecting the current destination', async () => {
  const leave = jest.fn()
  const view = await render(tree(leave))
  await open(view)
  await fireEvent.press(view.getByTestId('app-navigation-documents'))
  expect(leave).not.toHaveBeenCalled()
  expect(mockPush).not.toHaveBeenCalled()
  expect(mockDismiss).not.toHaveBeenCalled()
})

it('uses the retained main pager instead of creating another composer route', async () => {
  mockLocation.path = '/'
  mockLocation.routes = [{ name: 'index' }]
  const navigate = jest.fn()
  const view = await render(<AppNavigationProvider><MainNavigationScope value={{ current: 'settings', navigate }}>
    <AppNavigationButton />
  </MainNavigationScope></AppNavigationProvider>)
  await open(view)
  await fireEvent.press(view.getByTestId('app-navigation-chat'))
  expect(navigate).toHaveBeenCalledWith('chat')
  expect(mockPush).not.toHaveBeenCalled()
  expect(mockDismiss).not.toHaveBeenCalled()
})

it('ignores an old leave approval after navigation has changed', async () => {
  let proceed: (() => void) | undefined
  const leave = (action: () => void) => { proceed = action }
  const view = await render(tree(leave))
  await open(view)
  await fireEvent.press(view.getByTestId('app-navigation-tasks'))
  mockLocation.path = '/help'
  mockLocation.routes.push({ name: 'help/index' })
  await view.rerender(tree(leave))
  await act(() => proceed!())
  expect(mockPush).not.toHaveBeenCalled()
  expect(mockDismiss).not.toHaveBeenCalled()
})

it.each(['settings', 'tasks'] as const)('ignores a delayed %s approval when the focused editor changes at the same path', async destination => {
  mockLocation.path = '/agent'
  mockLocation.routes = [{ name: 'index' }, { name: 'agent/index', key: 'form-one', params: { conversationId: 'one' } }]
  let proceed: (() => void) | undefined
  const view = await render(tree(action => { proceed = action }))
  await open(view)
  await fireEvent.press(view.getByTestId(`app-navigation-${destination}`))

  mockLocation.routes[1] = { name: 'agent/index', key: 'form-two', params: { conversationId: 'two' } }
  await act(() => proceed!())

  expect(mockPush).not.toHaveBeenCalled()
  expect(mockReplace).not.toHaveBeenCalled()
  expect(mockDismiss).not.toHaveBeenCalled()
  expect(mockIntent).not.toHaveBeenCalled()
})

it.each(['settings', 'generation-status'] as const)('invalidates pending %s approval even if the original editor regains focus', async destination => {
  mockLocation.path = '/agent'
  const first = { name: 'agent/index', key: 'form-one', params: { conversationId: 'one' } }
  mockLocation.routes = [{ name: 'index' }, first]
  mockGenerationStatus = { conversationId: 'running-chat', conversationTitle: 'Running chat', messageId: 'response' }
  let proceed: (() => void) | undefined
  const view = await render(tree(action => { proceed = action }))
  await open(view)
  await fireEvent.press(view.getByTestId(`app-navigation-${destination}`), { currentTarget: {} })
  expect(view.queryByTestId('app-navigation-menu')).toBeNull()

  mockLocation.routes.push({ name: 'agent/index', key: 'form-two', params: { conversationId: 'two' } })
  await act(() => mockNavigationStateListeners.forEach(listener => listener()))
  mockLocation.routes.pop()
  await act(() => mockNavigationStateListeners.forEach(listener => listener()))
  await act(() => proceed!())

  expect(mockPush).not.toHaveBeenCalled()
  expect(mockIntent).not.toHaveBeenCalled()
})

it('leaves a standalone history shell to resume the original conversation', async () => {
  mockLocation.path = '/conversations'
  mockLocation.routes = [{ name: 'chat/[id]', params: { id: 'original' } }, { name: 'conversations' }]
  const navigate = jest.fn()
  const view = await render(<AppNavigationProvider><MainNavigationScope value={{ current: 'history', navigate }}>
    <AppNavigationButton />
  </MainNavigationScope></AppNavigationProvider>)
  await open(view)
  await fireEvent.press(view.getByTestId('app-navigation-chat'))
  expect(navigate).not.toHaveBeenCalled()
  expect(mockPush).not.toHaveBeenCalled()
  expect(mockDismiss).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'original' } })
})

it('applies the editor leave boundary to desktop navigation while hiding the mobile trigger', async () => {
  mockViewport = { width: 1440, height: 900, scale: 1, fontScale: 1 }
  let proceed: (() => void) | undefined
  const leave = jest.fn((action: () => void) => { proceed = action })
  const view = await render(tree(leave))
  expect(view.queryByTestId('app-navigation-open')).toBeNull()
  expect(view.getByTestId('app-sidebar-documents')).toBeEnabled()
  await fireEvent.press(view.getByTestId('app-sidebar-tasks'), { currentTarget: { focus: jest.fn() } })
  expect(leave).toHaveBeenCalledTimes(1)
  expect(mockPush).not.toHaveBeenCalled()
  await act(() => proceed!())
  expect(mockPush).toHaveBeenCalledWith('/agent')
})

it('keeps the content owner and draft mounted through sidebar collapse and mobile resizing', async () => {
  mockViewport = { width: 1440, height: 900, scale: 1, fontScale: 1 }
  const mounted = jest.fn(), unmounted = jest.fn()
  function Draft() {
    const viewport = useWorkspaceViewport()
    const [text, setText] = useState('')
    useEffect(() => { mounted(); return unmounted }, [])
    return <><TextInput testID="workspace-draft" value={text} onChangeText={setText} /><Text testID="canvas-width">{viewport.width}</Text><AppNavigationButton /></>
  }
  const page = () => <AppNavigationProvider><Draft /></AppNavigationProvider>
  const view = await render(page())
  await fireEvent.changeText(view.getByTestId('workspace-draft'), 'Keep this draft')
  expect(view.getByTestId('canvas-width')).toHaveTextContent('1216')
  await fireEvent.press(view.getByTestId('app-navigation-toggle-sidebar'))
  expect(view.getByTestId('canvas-width')).toHaveTextContent('1368')
  mockViewport = { width: 390, height: 844, scale: 1, fontScale: 1 }
  await view.rerender(page())
  expect(view.getByTestId('canvas-width')).toHaveTextContent('390')
  expect(view.queryByTestId('app-navigation-sidebar')).toBeNull()
  expect(view.getByTestId('app-navigation-open')).toBeTruthy()
  expect(view.getByTestId('workspace-draft').props.value).toBe('Keep this draft')
  expect(mounted).toHaveBeenCalledTimes(1)
  expect(unmounted).not.toHaveBeenCalled()
})
