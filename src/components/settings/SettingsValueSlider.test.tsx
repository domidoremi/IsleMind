import { act, fireEvent, render } from '@testing-library/react-native'
import { useState, type ComponentProps } from 'react'
import { PanResponder, Platform } from 'react-native'
import { SettingsValueSlider } from './SettingsValueSlider'
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
afterEach(() => jest.restoreAllMocks())
it('previews many movements locally and commits exactly once on release', async () => {
  const capture = jest.spyOn(PanResponder, 'create')
  const commit = jest.fn()
  const screen = await render(<SettingsValueSlider label="Temperature" value={1} min={0} max={2} step={0.1} onCommit={commit} />)
  const callbacks = capture.mock.calls[0][0]
  await fireEvent(screen.getByLabelText('Temperature'), 'layout', { nativeEvent: { layout: { width: 200 } } })
  await act(() => {
    callbacks.onPanResponderGrant?.({ nativeEvent: { pageX: 100, locationX: 100 } } as any, {} as any)
    for (let pageX = 105; pageX <= 150; pageX += 5) callbacks.onPanResponderMove?.({ nativeEvent: { pageX } } as any, {} as any)
  })
  expect(commit).not.toHaveBeenCalled()
  expect(screen.getByLabelText('Temperature').props.accessibilityValue.now).toBe(1.5)
  await act(() => callbacks.onPanResponderRelease?.({} as any, {} as any))
  expect(commit).toHaveBeenCalledTimes(1)
  expect(commit).toHaveBeenCalledWith(1.5)
})
it('cancels an interrupted gesture and supports accessible adjustment', async () => {
  const capture = jest.spyOn(PanResponder, 'create')
  const commit = jest.fn()
  const screen = await render(<SettingsValueSlider label="Temperature" value={1} min={0} max={2} step={0.1} onCommit={commit} />)
  const callbacks = capture.mock.calls[0][0]
  await act(() => {
    callbacks.onPanResponderGrant?.({ nativeEvent: { pageX: 0, locationX: 0 } } as any, {} as any)
    callbacks.onPanResponderTerminate?.({} as any, {} as any)
  })
  expect(commit).not.toHaveBeenCalled()
  expect(screen.getByLabelText('Temperature').props.accessibilityValue.now).toBe(1)
  await fireEvent(screen.getByLabelText('Temperature'), 'accessibilityAction', { nativeEvent: { actionName: 'increment' } })
  expect(commit).toHaveBeenCalledWith(1.1)
})

describe('Web keyboard adjustment', () => {
  const originalPlatform = Platform.OS
  const key = (value: string, extra = {}) => ({ key: value, preventDefault: jest.fn(), stopPropagation: jest.fn(), ...extra })
  function Controlled(props: ComponentProps<typeof SettingsValueSlider>) {
    const [value, setValue] = useState(props.value)
    return <SettingsValueSlider {...props} value={value} onCommit={next => { props.onCommit(next); setValue(next) }} />
  }
  beforeEach(() => Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' }))
  afterEach(() => Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform }))

  it('exposes the range and current pointer preview to the browser', async () => {
    const capture = jest.spyOn(PanResponder, 'create')
    const commit = jest.fn()
    const screen = await render(<SettingsValueSlider label="Temperature" value={1} min={0} max={2} step={0.1} onCommit={commit} />)
    const control = screen.getByRole('adjustable', { name: 'Temperature' })
    expect(Object.fromEntries(['aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-orientation', 'tabIndex'].map(name => [name, control.props[name]])))
      .toEqual({ 'aria-valuemin': 0, 'aria-valuemax': 2, 'aria-valuenow': 1, 'aria-orientation': 'horizontal', tabIndex: 0 })
    await fireEvent(control, 'layout', { nativeEvent: { layout: { width: 200 } } })
    await act(() => capture.mock.calls[0][0].onPanResponderGrant?.({ nativeEvent: { pageX: 150, locationX: 150 } } as any, {} as any))
    expect(control.props['aria-valuenow']).toBe(1.5)
    expect(commit).not.toHaveBeenCalled()
  })

  it('adjusts with arrows, page keys and range endpoints without repeated boundary saves', async () => {
    const commit = jest.fn()
    const screen = await render(<Controlled label="Temperature" value={1} min={0} max={2} step={0.1} onCommit={commit} />)
    const control = screen.getByLabelText('Temperature')
    for (const [name, now] of [['ArrowRight', 1.1], ['ArrowUp', 1.2], ['ArrowLeft', 1.1], ['ArrowDown', 1],
      ['Home', 0], ['ArrowDown', 0], ['PageUp', 1], ['End', 2], ['ArrowRight', 2], ['PageDown', 1]] as const) {
      const event = key(name)
      await fireEvent(control, 'keyDown', event)
      expect(control.props.accessibilityValue.now).toBe(now)
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      expect(event.stopPropagation).toHaveBeenCalledTimes(1)
    }
    expect(commit.mock.calls.map(([value]) => value)).toEqual([1.1, 1.2, 1.1, 1, 0, 1, 2, 1])
  })

  it('uses numeric steps and exact endpoints for an integer logarithmic range', async () => {
    const commit = jest.fn()
    const screen = await render(<Controlled label="Output length" value={128} min={1} max={1024} step={1} logarithmic onCommit={commit} />)
    const control = screen.getByLabelText('Output length')
    for (const name of ['Home', 'End', 'PageDown', 'ArrowLeft']) await fireEvent(control, 'keyDown', key(name))
    expect(commit.mock.calls).toEqual([[1], [1024], [1014], [1013]])
    expect(control.props['aria-valuenow']).toBe(1013)
  })

  it('preserves browser shortcuts, composition and unrelated keys', async () => {
    const commit = jest.fn()
    const screen = await render(<SettingsValueSlider label="Temperature" value={1} min={0} max={2} step={0.1} onCommit={commit} />)
    const control = screen.getByLabelText('Temperature')
    for (const extra of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true },
      { defaultPrevented: true }, { nativeEvent: { isComposing: true } }]) {
      const event = key('ArrowRight', extra)
      await fireEvent(control, 'keyDown', event)
      expect(event.preventDefault).not.toHaveBeenCalled()
      expect(event.stopPropagation).not.toHaveBeenCalled()
    }
    for (const name of ['Tab', 'Escape', 'Enter', 'a']) {
      const event = key(name)
      await fireEvent(control, 'keyDown', event)
      expect(event.preventDefault).not.toHaveBeenCalled()
      expect(event.stopPropagation).not.toHaveBeenCalled()
    }
    expect(commit).not.toHaveBeenCalled()
  })

  it('adjusts from the saved value when a key interrupts an unfinished pointer gesture', async () => {
    const capture = jest.spyOn(PanResponder, 'create')
    const commit = jest.fn()
    const screen = await render(<SettingsValueSlider label="Temperature" value={1} min={0} max={2} step={0.1} onCommit={commit} />)
    const control = screen.getByLabelText('Temperature')
    const callbacks = capture.mock.calls[0][0]
    await act(() => callbacks.onPanResponderGrant?.({ nativeEvent: { pageX: 0, locationX: 0 } } as any, {} as any))
    expect(control.props.accessibilityValue.now).toBe(0)
    await fireEvent(control, 'keyDown', key('ArrowRight'))
    await act(() => callbacks.onPanResponderRelease?.({} as any, {} as any))
    expect(commit.mock.calls).toEqual([[1.1]])
    expect(control.props.accessibilityValue.now).toBe(1.1)
  })
})

it.each(['android', 'ios'])('keeps %s accessibility actions without Web keyboard props', async platform => {
  const originalPlatform = Platform.OS
  Object.defineProperty(Platform, 'OS', { configurable: true, value: platform })
  try {
    const commit = jest.fn()
    const screen = await render(<SettingsValueSlider label="Temperature" value={1} min={0} max={2} step={0.1} onCommit={commit} />)
    const control = screen.getByLabelText('Temperature')
    expect(control.props.onKeyDown).toBeUndefined()
    expect(control.props['aria-valuenow']).toBeUndefined()
    await fireEvent(control, 'accessibilityAction', { nativeEvent: { actionName: 'decrement' } })
    expect(commit).toHaveBeenCalledWith(0.9)
  } finally {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform })
  }
})
