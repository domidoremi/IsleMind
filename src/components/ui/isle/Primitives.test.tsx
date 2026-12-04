import { fireEvent, render } from '@testing-library/react-native'
import { IsleToggle } from './Primitives'

jest.mock('@/store/settingsStore', () => ({ useSettingsStore: () => false }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({
  colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal',
}) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))

it('announces a busy approval as disabled, preserves its saved state, and accepts presses only after it becomes editable', async () => {
  const onPress = jest.fn()
  const tree = (disabled: boolean) => <IsleToggle title="Read notes" active disabled={disabled} onPress={onPress} />
  const screen = await render(tree(true))
  const toggle = () => screen.getByRole('switch', { name: 'Read notes' })
  expect(toggle()).toBeDisabled()
  expect(toggle().props.accessibilityState.checked).toBe(true)
  await fireEvent.press(toggle())
  expect(onPress).not.toHaveBeenCalled()
  await screen.rerender(tree(false))
  expect(toggle()).toBeEnabled()
  await fireEvent.press(toggle())
  expect(onPress).toHaveBeenCalledTimes(1)
})
