import { act, render, renderHook } from '@testing-library/react-native'
import { Keyboard, Platform, Text, type KeyboardEvent } from 'react-native'
import { CompactKeyboardEditingContext, useCompactKeyboardEditing } from './useCompactKeyboardEditing'

it('follows the actual keyboard viewport and restores normal chrome when the keyboard hides', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(Platform, 'OS')!
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' })
  const events = new Map<string, (event: KeyboardEvent) => void>()
  const remove = jest.fn()
  jest.spyOn(Keyboard, 'metrics').mockReturnValue(undefined)
  jest.spyOn(Keyboard, 'addListener').mockImplementation((name, callback) => {
    events.set(name, callback)
    return { remove } as unknown as ReturnType<typeof Keyboard.addListener>
  })
  try {
    const hook = await renderHook(() => useCompactKeyboardEditing())
    const event = (screenY: number) => ({ endCoordinates: { screenY, height: 300, width: 800, screenX: 0 }, duration: 0, easing: 'keyboard' } as KeyboardEvent)
    expect(hook.result.current).toBe(false)
    await act(() => events.get('keyboardDidShow')!(event(550)))
    expect(hook.result.current).toBe(false)
    await act(() => events.get('keyboardDidShow')!(event(138)))
    expect(hook.result.current).toBe(true)
    await act(() => events.get('keyboardDidHide')!(event(0)))
    expect(hook.result.current).toBe(false)
    await hook.unmount()
    expect(remove).toHaveBeenCalledTimes(2)
  } finally {
    jest.restoreAllMocks()
    Object.defineProperty(Platform, 'OS', descriptor)
  }
})

it('shares the corrected workspace inset without subscribing to stale raw keyboard events', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(Platform, 'OS')!
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' })
  const subscribe = jest.spyOn(Keyboard, 'addListener')
  jest.spyOn(Keyboard, 'metrics').mockReturnValue({ height: 738, width: 393, screenX: 0, screenY: 135 })
  const Probe = () => <Text testID="editing-mode">{useCompactKeyboardEditing() ? 'compact' : 'expanded'}</Text>
  const Surface = ({ compact }: { compact: boolean }) => <CompactKeyboardEditingContext.Provider value={compact}><Probe /></CompactKeyboardEditingContext.Provider>
  try {
    const view = await render(<Surface compact />)
    expect(view.getByText('compact')).toBeTruthy()
    await view.rerender(<Surface compact={false} />)
    expect(view.getByText('expanded')).toBeTruthy()
    expect(subscribe).not.toHaveBeenCalled()
    await view.unmount()
  } finally {
    jest.restoreAllMocks()
    Object.defineProperty(Platform, 'OS', descriptor)
  }
})
