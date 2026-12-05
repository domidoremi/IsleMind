import { act, render } from '@testing-library/react-native'
import { BackHandler, Platform, Text } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { ExpoRoot, router, Stack } from 'expo-router'
import { fireEvent, getMockContext, renderRouter, waitFor } from 'expo-router/testing-library'
import { createInstance } from 'i18next'
import { copyConversationLinkToClipboard } from '@/components/chat/chatMessageSelectionActions'
import { redirectSystemPath } from '../../../app/+native-intent'
import ScenePlansRoute from '../../../app/settings/scenes'
import ConversationDeepLinkScreen from '../../../app/chat/[id]'
import { resolveConversationReturnAction, resolveRouteReturnIntent } from './routeReturnPolicy'

const mockSceneMounted = jest.fn()
const mockSceneUnmounted = jest.fn()
const mockSelectConversation = () => undefined
const mockEnsureConversationLoaded = async () => false
const mockConversationIds = ['owned-chat', 'legacy/import?part=2#note%2F', '..', 'legacy/import?part=2#note/']
let mockAppliedConversationId = 'owned-chat'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/bootstrap/scenePlanRuntime', () => ({ scenePlanRuntime: {} }))
jest.mock('@/components/settings/SettingsPageShell', () => ({ SettingsPageShell: ({ children }: any) => children }))
jest.mock('@/utils/lazyLoad', () => ({ createLazyComponent: (load: () => Promise<any>) => {
  const React = jest.requireActual<typeof import('react')>('react')
  const Component = React.lazy(load)
  return (props: any) => <React.Suspense fallback={null}><Component {...props} /></React.Suspense>
} }))
jest.mock('@/presentation/features/settings/ScenePlansScreen', () => ({ ScenePlansScreen: (props: any) => {
  const React = jest.requireActual<typeof import('react')>('react')
  const Native = jest.requireActual<typeof import('react-native')>('react-native')
  const [text, setText] = React.useState('Saved scene')
  React.useEffect(() => { mockSceneMounted(); return () => { mockSceneUnmounted() } }, [])
  return <>
    <Native.Text testID="selected-scene">{props.planId ?? 'Scene list'}</Native.Text>
    <Native.TextInput testID="retained-scene-input" value={text} onChangeText={setText} />
    <Native.Pressable testID="open-applied-conversation" onPress={() => props.onOpenConversation(mockAppliedConversationId)}>
      <Native.Text>Open applied conversation</Native.Text>
    </Native.Pressable>
  </>
} }))
jest.mock('@/store/chatStore', () => ({ useChatStore: (selector: (state: any) => unknown) => selector({
  conversations: mockConversationIds.map(id => ({ id, title: 'Applied scene', providerId: 'provider', model: 'model',
    systemPrompt: '', temperature: 0.6, maxTokens: 1000, messages: [], createdAt: 1, updatedAt: 1 })),
  select: mockSelectConversation, ensureLoaded: mockEnsureConversationLoaded,
}) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: { ui: { family: 'minimal' } } }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children }: any) => children }))
jest.mock('@/components/ui/isle', () => ({ IsleButton: () => null, IsleEmptyState: ({ title }: { title: string }) => {
  const Native = jest.requireActual<typeof import('react-native')>('react-native')
  return <Native.Text>{title}</Native.Text>
} }))
jest.mock('@/components/chat/ChatWorkspace', () => ({ ChatWorkspace: ({ active = true, conversation, onHistory }: any) => {
  const Native = jest.requireActual<typeof import('react-native')>('react-native')
  return <>
    <Native.Text testID="opened-conversation">{conversation.id}</Native.Text>
    <Native.Text testID="opened-conversation-active">{String(active)}</Native.Text>
    <Native.Pressable testID="return-from-conversation" onPress={onHistory}><Native.Text>Back</Native.Text></Native.Pressable>
  </>
} }))

const routes = {
  _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
  index: () => <Text>Home</Text>,
  '+not-found': () => <Text>Unknown route</Text>,
  conversations: () => <Text>History</Text>,
  'settings/scenes': ScenePlansRoute,
  'chat/[id]': ConversationDeepLinkScreen,
}

beforeEach(() => { mockSceneMounted.mockClear(); mockSceneUnmounted.mockClear(); mockAppliedConversationId = 'owned-chat' })
afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers() })

it('lets Android Back return from the foreground page before recovering a missing conversation', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const listeners = new Set<Parameters<typeof BackHandler.addEventListener>[1]>()
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_name, handler) => {
    listeners.add(handler)
    return { remove: () => { listeners.delete(handler) } }
  })
  // React Native gives the newest listener the first chance to handle Back.
  const back = () => [...listeners].reverse().some(handler => handler({ type: 'hardwareBackPress', timeStamp: 1 }))
  const view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
  await act(() => router.push('/chat/missing-chat'))
  expect(await view.findByText('conversation.notFound')).toBeVisible()
  await act(() => router.push('/settings/scenes'))
  expect(await view.findByTestId('selected-scene')).toBeVisible()

  await act(() => { expect(back()).toBe(true) })
  expect(await view.findByText('conversation.notFound')).toBeVisible()
  expect(view.queryByText('History')).toBeNull()

  await act(() => { expect(back()).toBe(true) })
  expect(await view.findByText('History')).toBeVisible()
})

it('deactivates the runtime repair chat while another route has focus on Android', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const view = await render(<ExpoRoot context={getMockContext(routes)} location="/chat/owned-chat?source=runtime-repair" />)
  expect(await view.findByTestId('opened-conversation-active')).toHaveTextContent(/^true$/)
  await act(() => router.push('/settings/scenes'))
  expect(await view.findByTestId('selected-scene')).toBeVisible()
  expect(view.getByTestId('opened-conversation-active', { includeHiddenElements: true })).toHaveTextContent(/^false$/)

  await act(() => router.back())
  expect(await view.findByTestId('opened-conversation-active')).toHaveTextContent(/^true$/)
})

it('returns to the same scene and retains its local state after opening the applied conversation', async () => {
  const view = await renderRouter(routes, { initialUrl: '/settings/scenes?planId=owned-plan' })
  await waitFor(() => expect(view.getByTestId('selected-scene')).toHaveTextContent('owned-plan'))
  await fireEvent.changeText(view.getByTestId('retained-scene-input'), 'Local scene review')
  await fireEvent.press(view.getByTestId('open-applied-conversation'))
  await waitFor(() => expect(view.getByTestId('opened-conversation')).toHaveTextContent('owned-chat'))
  await fireEvent.press(view.getByTestId('return-from-conversation'))
  await waitFor(() => expect(view.getByTestId('selected-scene')).toHaveTextContent('owned-plan'))
  expect(view.getByTestId('retained-scene-input')).toHaveProp('value', 'Local scene review')
  expect(mockSceneMounted).toHaveBeenCalledTimes(1)
  expect(mockSceneUnmounted).not.toHaveBeenCalled()
})

it('returns a direct conversation link with a scene origin to the scene list', async () => {
  const view = await renderRouter(routes, { initialUrl: '/chat/owned-chat?returnTo=scenes' })
  await waitFor(() => expect(view.getByTestId('opened-conversation')).toHaveTextContent('owned-chat'))
  await fireEvent.press(view.getByTestId('return-from-conversation'))
  await waitFor(() => expect(view.getByTestId('selected-scene')).toHaveTextContent('Scene list'))
  expect(view.queryByText('History')).toBeNull()
})

it('keeps an imported ID distinct from its decoded spelling across scene navigation and reload', async () => {
  mockAppliedConversationId = mockConversationIds[1]
  const view = await renderRouter(routes, { initialUrl: '/settings/scenes?planId=owned-plan' })
  await fireEvent.press(view.getByTestId('open-applied-conversation'))
  expect(view.getByTestId('opened-conversation')).toHaveTextContent(mockAppliedConversationId)

  const { store } = jest.requireActual('expo-router/build/global-state/store')
  const reloadUrl: string = store.linking.getPathFromState(store.navigationRef.getRootState())
  await fireEvent.press(view.getByTestId('return-from-conversation'))
  expect(view.getByTestId('selected-scene')).toHaveTextContent('owned-plan')
  await view.unmount()

  const reloaded = await renderRouter(routes, { initialUrl: reloadUrl })
  expect(reloaded.getByTestId('opened-conversation')).toHaveTextContent(mockAppliedConversationId)
  await fireEvent.press(reloaded.getByTestId('return-from-conversation'))
  await waitFor(() => expect(reloaded.getByTestId('selected-scene')).toHaveTextContent('Scene list'))
})

it.each([
  ['native', mockConversationIds[1]], ['web', mockConversationIds[1]], ['web', mockConversationIds[2]],
] as const)('opens the exact saved conversation from a copied %s link for %s', async (platform, conversationId) => {
  const t = await createInstance().init({ lng: 'en', resources: { en: { translation: {} } } })
  const linkingBuild = require.resolve('expo-linking/package.json').replace(/package\.json$/, 'build/')
  const linking = jest.requireMock<typeof import('expo-linking')>('expo-linking')
  const actual = jest.requireActual<typeof linking>(`${linkingBuild}createURL${platform === 'web' ? '.web' : ''}.js`)
  const schemes = require(`${linkingBuild}Schemes.js`)
  const resolveScheme = jest.spyOn(schemes, 'resolveScheme').mockReturnValue('islemind')
  const hasCustomScheme = jest.spyOn(schemes, 'hasCustomScheme').mockReturnValue(true)
  const createURL = jest.spyOn(linking, 'createURL').mockImplementation(actual.createURL)
  const windowBefore = Object.getOwnPropertyDescriptor(globalThis, 'window')
  if (platform === 'web') Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { origin: 'http://localhost' } } })
  const clipboard = jest.mocked(Clipboard.setStringAsync)
  try {
    expect(await copyConversationLinkToClipboard({ conversationId, dialog: { toast: jest.fn(), confirm: jest.fn() }, t })).toBe(true)
  } finally {
    if (platform === 'web') {
      if (windowBefore) Object.defineProperty(globalThis, 'window', windowBefore)
      else Reflect.deleteProperty(globalThis, 'window')
    }
    createURL.mockRestore()
    resolveScheme.mockRestore()
    hasCustomScheme.mockRestore()
  }
  const path = clipboard.mock.lastCall![0]
  const initialUrl = platform === 'web' ? new URL(path).pathname : redirectSystemPath({ path, initial: true })
  const view = await renderRouter(routes, { initialUrl })
  expect(view.getByTestId('opened-conversation')).toHaveTextContent(conversationId)
})

it('recognizes a scene origin from route parameters and retains the safe fallback', () => {
  expect(resolveRouteReturnIntent(['scenes', '/untrusted'])).toBe('scenes')
  expect(resolveConversationReturnAction('scenes', true)).toEqual({ kind: 'back' })
  expect(resolveConversationReturnAction('scenes', false)).toEqual({ kind: 'replace', pathname: '/settings/scenes' })
  expect(resolveConversationReturnAction('/settings/scenes', true)).toEqual({ kind: 'replace', pathname: '/conversations' })
})
