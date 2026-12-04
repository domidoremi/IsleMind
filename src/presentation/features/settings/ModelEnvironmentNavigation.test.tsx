import { fireEvent, render } from '@testing-library/react-native'
import { router } from 'expo-router'
import { ModelEnvironmentNavigation } from './ModelEnvironmentNavigation'
import { NavigationLeaveBoundary } from '@/presentation/app-shell/AppNavigationContext'

let mockState: object | undefined
jest.mock('expo-router', () => ({ router: { push: jest.fn(), dismissTo: jest.fn() },
  useNavigationContainerRef: () => ({ getRootState: () => mockState }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/presentation/layout/WorkspaceChoice', () => ({ WorkspaceChoice: ({ label, selected, onPress, testID }: any) => {
  const { Pressable, Text } = jest.requireActual('react-native')
  return <Pressable testID={testID} accessibilityRole="button" accessibilityState={{ selected }} onPress={onPress}><Text>{label}</Text></Pressable>
} }))
beforeEach(() => { jest.clearAllMocks(); mockState = undefined })

it('waits for the current editing boundary, while the current destination is a no-op', async () => {
  let approved: (() => void) | undefined
  const leave = jest.fn((action: () => void) => { approved = action })
  const view = await render(<NavigationLeaveBoundary leave={leave}><ModelEnvironmentNavigation current="routing" /></NavigationLeaveBoundary>)
  await fireEvent.press(view.getByTestId('model-environment-routing'))
  expect(leave).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('model-environment-scenes'))
  expect(router.push).not.toHaveBeenCalled()
  approved?.()
  expect(router.push).toHaveBeenCalledWith('/settings/scenes')
  expect(router.dismissTo).not.toHaveBeenCalled()
})

it('restores an existing destination and its deep-link state instead of replacing the current route', async () => {
  mockState = { routes: [{ name: '__root', state: { index: 2, routes: [{ name: 'index' },
    { name: 'settings/usage', params: { view: 'requests', provider: 'a' } }, { name: 'settings/routing' }] } }] }
  const view = await render(<ModelEnvironmentNavigation current="routing" />)
  await fireEvent.press(view.getByTestId('model-environment-usage'))
  expect(router.dismissTo).toHaveBeenCalledWith({ pathname: '/settings/usage', params: { view: 'requests', provider: 'a' } })
  expect(router.push).not.toHaveBeenCalled()
})
