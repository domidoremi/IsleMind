import { fireEvent, render } from '@testing-library/react-native'
import { router } from 'expo-router'
import NotFoundScreen from '../../../app/+not-found'
import { UnavailableRouteScreen, routeRecoveryDestination } from './UnavailableRouteScreen'

let mockPath = '/settings/old-panel'
let mockCanGoBack = false
let mockStack: { routes: { name: string; params?: object }[]; index?: number } = { routes: [{ name: '+not-found' }] }
jest.mock('expo-router', () => ({
  usePathname: () => mockPath,
  useNavigationContainerRef: () => ({ getRootState: () => ({ routes: [{ name: '__root', state: mockStack }] }) }),
  router: { canGoBack: () => mockCanGoBack, back: jest.fn(), replace: jest.fn(), dismissTo: jest.fn() },
  Redirect: jest.fn(() => null),
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { destination?: string }) => values?.destination ? key + ':' + values.destination : key }) }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ onBack, children }: any) => {
  const { Pressable, Text } = require('react-native')
  return <><Pressable accessibilityRole="button" accessibilityLabel="back" onPress={onBack}><Text>back</Text></Pressable>{children}</>
} }))
jest.mock('@/components/ui/isle', () => ({ IsleEmptyState: ({ title, description, actionLabel, onAction }: any) => {
  const { Pressable, Text } = require('react-native')
  return <><Text>{title}</Text><Text>{description}</Text><Pressable accessibilityRole="button" accessibilityLabel={actionLabel} onPress={onAction}><Text>{actionLabel}</Text></Pressable></>
} }))

beforeEach(() => { jest.clearAllMocks(); mockPath = '/settings/old-panel'; mockCanGoBack = false; mockStack = { routes: [{ name: '+not-found' }] } })

it.each([
  ['/settings/old', 'settings'], ['/documents/old', 'documents'], ['/help/old/path', 'help'],
  ['/agent/run/old/path', 'tasks'], ['/chat/old/path', 'history'], ['/conversations/old', 'history'],
  ['/settings-like/old', 'chat'], ['/unknown', 'chat'],
])('offers the owning workspace for %s', (pathname, destination) => {
  expect(routeRecoveryDestination(pathname)).toBe(destination)
})

it('explains an invalid link and replaces a cold dead route with its workspace', async () => {
  const screen = await render(<NotFoundScreen />)
  expect(screen.getByText('routeUnavailable.heading')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'routeUnavailable.open:appNavigation.destinations.settings' }))
  expect(router.replace).toHaveBeenCalledWith('/settings')
  expect(router.dismissTo).not.toHaveBeenCalled()
})

it('returns to an existing workspace rather than duplicating it', async () => {
  mockStack = { routes: [{ name: 'settings/index' }, { name: '+not-found' }] }
  const screen = await render(<UnavailableRouteScreen destination="settings" />)
  await fireEvent.press(screen.getByRole('button', { name: 'routeUnavailable.open:appNavigation.destinations.settings' }))
  expect(router.dismissTo).toHaveBeenCalledWith('/settings')
  expect(router.replace).not.toHaveBeenCalled()
})

it('Back retains the actual caller; a cold Back uses the nearest workspace', async () => {
  mockCanGoBack = true
  const screen = await render(<UnavailableRouteScreen destination="documents" />)
  await fireEvent.press(screen.getByRole('button', { name: 'back' }))
  expect(router.back).toHaveBeenCalledTimes(1)
  mockCanGoBack = false
  await fireEvent.press(screen.getByRole('button', { name: 'back' }))
  expect(router.replace).toHaveBeenCalledWith('/documents')
})

it.each(['/home', '/companion', '/tavern', '/home/'])('preserves the named legacy redirect %s', async pathname => {
  mockPath = pathname
  const screen = await render(<NotFoundScreen />)
  expect(screen.queryByText('routeUnavailable.heading')).toBeNull()
  const { Redirect } = require('expo-router')
  expect(jest.mocked(Redirect).mock.calls.at(-1)?.[0]).toMatchObject({ href: '/' })
})
