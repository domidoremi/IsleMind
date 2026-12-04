import { Platform } from 'react-native'
import { fireEvent, render } from '@testing-library/react-native'
import { AppBackdrop } from './AppBackdrop'

it('keeps Web pointer dismissal outside keyboard focus and respects disabled state', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const close = jest.fn()
  try {
    const screen = await render(<AppBackdrop testID="backdrop" onPress={close} />)
    const backdrop = screen.getByTestId('backdrop', { includeHiddenElements: true })
    expect(backdrop.props.tabIndex).toBeUndefined()
    expect(backdrop.props.accessibilityRole).toBeUndefined()
    expect(backdrop.props.onResponderRelease).toBeUndefined()
    await fireEvent(backdrop, 'click')
    expect(close).toHaveBeenCalledTimes(1)
    await screen.rerender(<AppBackdrop testID="backdrop" onPress={close} disabled />)
    const disabled = screen.getByTestId('backdrop', { includeHiddenElements: true })
    await fireEvent(disabled, 'click')
    expect(close).toHaveBeenCalledTimes(1)
  } finally { platform.restore() }
})

it('uses native press dismissal without exposing an extra accessible action', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const close = jest.fn()
  try {
    const screen = await render(<AppBackdrop testID="backdrop" onPress={close} />)
    const backdrop = screen.getByTestId('backdrop', { includeHiddenElements: true })
    await fireEvent.press(backdrop)
    expect(close).toHaveBeenCalledTimes(1)
    expect(backdrop.props.accessible).toBe(false)
  } finally { platform.restore() }
})
