import { useState, type ComponentProps } from 'react'
import { act, fireEvent, render } from '@testing-library/react-native'
import { Platform, StyleSheet } from 'react-native'
import { getColors } from '@/theme/colors'
import { useAppTheme } from '@/hooks/useAppTheme'
import { ComposerReasoningBar } from './ComposerReasoningBar'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: jest.fn() }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'reduced' }))
jest.mock('@/components/ui/isle', () => ({ ISLE_MIN_TOUCH_TARGET: 44 }))
jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn(() => Promise.resolve()) }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: () => false }))

type Props = ComponentProps<typeof ComposerReasoningBar>
const originalPlatform = Platform.OS
const defaults: Props = { modelKey: 'p:m', options: ['low', 'medium', 'high', 'max'], value: 'low', compact: false, onExpand: jest.fn(), onChange: jest.fn() }
const key = (value: string, extra = {}) => ({ key: value, preventDefault: jest.fn(), stopPropagation: jest.fn(), nativeEvent: {}, ...extra })
const touch = (x: number) => ({ nativeEvent: { pageX: x + 100, locationX: x } })
const semantics = (control: { props: Record<string, unknown> }) => Object.fromEntries(
  ['aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext', 'aria-disabled', 'aria-orientation', 'tabIndex'].map(name => [name, control.props[name]]),
)
function Controlled(props: Props) {
  const [value, setValue] = useState(props.value)
  return <ComposerReasoningBar {...props} value={value} onChange={next => { props.onChange(next); setValue(next) }} />
}
beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(useAppTheme).mockReturnValue({ colors: getColors('light', 'minimal'), isDark: false } as ReturnType<typeof useAppTheme>)
  Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true })
})
afterEach(() => Object.defineProperty(Platform, 'OS', { value: originalPlatform, configurable: true }))

it('exposes the selected level and disables unavailable Web controls', async () => {
  const view = await render(<ComposerReasoningBar {...defaults} />)
  const control = view.getByTestId('chat-reasoning-bar')
  expect(semantics(control)).toMatchObject({ 'aria-valuemin': 0, 'aria-valuemax': 4, 'aria-valuenow': 1,
    'aria-valuetext': 'chat.reasoningEffort.low', 'aria-disabled': false, 'aria-orientation': 'horizontal', tabIndex: 0 })
  await view.rerender(<ComposerReasoningBar {...defaults} value="max" disabled />)
  expect(semantics(control)).toMatchObject({ 'aria-valuenow': 4, 'aria-disabled': true, tabIndex: -1 })
  await act(() => control.props.onKeyDown(key('Home')))
  await view.rerender(<ComposerReasoningBar {...defaults} modelKey="p:fixed" options={[]} />)
  expect(semantics(control)).toMatchObject({ 'aria-valuenow': 0, 'aria-valuemax': 0,
    'aria-valuetext': 'chat.reasoningBar.fixed', 'aria-disabled': true, tabIndex: -1 })
  await act(() => control.props.onKeyDown(key('Enter')))
  expect(defaults.onChange).not.toHaveBeenCalled()
  expect(defaults.onExpand).not.toHaveBeenCalled()
})

it('adjusts with arrows, Home, End and page keys while clamping at both boundaries', async () => {
  const view = await render(<Controlled {...defaults} />)
  const control = view.getByTestId('chat-reasoning-bar')
  for (const [name, now] of [['ArrowRight', 2], ['ArrowUp', 3], ['ArrowLeft', 2], ['ArrowDown', 1],
    ['Home', 0], ['ArrowLeft', 0], ['PageUp', 2], ['End', 4], ['ArrowUp', 4], ['PageDown', 2]] as const) {
    const event = key(name)
    await fireEvent(control, 'keyDown', event)
    expect(control.props['aria-valuenow']).toBe(now)
    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(event.stopPropagation).toHaveBeenCalledTimes(1)
  }
  expect(jest.mocked(defaults.onChange).mock.calls.map(([value]) => value)).toEqual(['medium', 'high', 'medium', 'low', undefined, 'medium', 'max', 'medium'])
})

it('expands compact controls with Enter or Space once per key press and keeps the same node', async () => {
  const view = await render(<ComposerReasoningBar {...defaults} compact />)
  const control = view.getByTestId('chat-reasoning-bar')
  for (const name of ['Enter', ' ']) {
    await fireEvent(control, 'keyDown', key(name))
    await fireEvent(control, 'keyDown', key(name, { repeat: true }))
  }
  expect(defaults.onExpand).toHaveBeenCalledTimes(2)
  expect(defaults.onChange).not.toHaveBeenCalled()
  await view.rerender(<ComposerReasoningBar {...defaults} />)
  expect(view.getByTestId('chat-reasoning-bar')).toBe(control)
  await fireEvent(control, 'keyDown', key('Enter'))
  expect(defaults.onChange).toHaveBeenLastCalledWith('medium')
})

it('preserves shortcuts, composition and unrelated keys', async () => {
  const view = await render(<ComposerReasoningBar {...defaults} />)
  const control = view.getByTestId('chat-reasoning-bar')
  for (const extra of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true },
    { defaultPrevented: true }, { nativeEvent: { isComposing: true } }]) {
    const event = key('ArrowRight', extra)
    await fireEvent(control, 'keyDown', event)
    expect(event.preventDefault).not.toHaveBeenCalled()
  }
  for (const name of ['Tab', 'a', 'Escape']) {
    const event = key(name)
    await fireEvent(control, 'keyDown', event)
    expect(event.preventDefault).not.toHaveBeenCalled()
  }
  expect(defaults.onChange).not.toHaveBeenCalled()
})

it.each(['Escape', 'blur'])('cancels an uncommitted pointer preview on %s', async action => {
  const view = await render(<ComposerReasoningBar {...defaults} />)
  const control = view.getByTestId('chat-reasoning-bar')
  await fireEvent(control, 'layout', { nativeEvent: { layout: { width: 220 } } })
  await fireEvent(control, 'responderGrant', touch(208))
  expect(control.props['aria-valuenow']).toBe(4)
  if (action === 'Escape') await fireEvent(control, 'keyDown', key('Escape'))
  else await fireEvent(control, 'blur')
  expect(control.props['aria-valuenow']).toBe(1)
  await fireEvent(control, 'responderRelease', touch(208))
  expect(defaults.onChange).not.toHaveBeenCalled()
  if (action === 'blur') expect(view.queryByTestId('chat-reasoning-feedback', { includeHiddenElements: true })).toBeNull()
  else expect(view.getByTestId('chat-reasoning-feedback-label', { includeHiddenElements: true }).props.children).toBe('chat.reasoningEffort.low')
})

it('adjusts from the saved level when a keyboard action interrupts a drag', async () => {
  const view = await render(<Controlled {...defaults} />)
  const control = view.getByTestId('chat-reasoning-bar')
  await fireEvent(control, 'layout', { nativeEvent: { layout: { width: 220 } } })
  await fireEvent(control, 'responderGrant', touch(208))
  await fireEvent(control, 'keyDown', key('ArrowRight'))
  expect(control.props['aria-valuenow']).toBe(2)
  await fireEvent(control, 'responderRelease', touch(208))
  expect(defaults.onChange).toHaveBeenCalledTimes(1)
  expect(defaults.onChange).toHaveBeenLastCalledWith('medium')
})

it('uses the current model capabilities after a capability refresh', async () => {
  const view = await render(<ComposerReasoningBar {...defaults} />)
  const control = view.getByTestId('chat-reasoning-bar')
  const handler = control.props.onKeyDown
  await view.rerender(<ComposerReasoningBar {...defaults} modelKey="p:other" options={['none', 'high']} value="none" />)
  await act(() => handler(key('End')))
  expect(defaults.onChange).toHaveBeenLastCalledWith('high')
  expect(semantics(control)).toMatchObject({ 'aria-valuemax': 2, 'aria-valuenow': 1 })
})

it('shows an inset focus outline for keyboard use and clears it on blur', async () => {
  const view = await render(<ComposerReasoningBar {...defaults} />)
  const control = view.getByTestId('chat-reasoning-bar')
  await fireEvent(control, 'focus', { currentTarget: { matches: () => true } })
  expect(StyleSheet.flatten(control.props.style)).toMatchObject({ outlineWidth: 2, outlineOffset: -2 })
  expect(view.getByTestId('chat-reasoning-feedback-label', { includeHiddenElements: true }).props.children).toBe('chat.reasoningEffort.low')
  expect(view.getByTestId('chat-reasoning-track', { includeHiddenElements: true }).props['aria-hidden']).toBe(true)
  await fireEvent(control, 'blur')
  expect(StyleSheet.flatten(control.props.style).outlineWidth).toBe(0)
  await fireEvent(control, 'focus', { currentTarget: { matches: () => false } })
  expect(StyleSheet.flatten(control.props.style).outlineWidth).toBe(0)
  await fireEvent(control, 'keyDown', key('ArrowRight'))
  expect(StyleSheet.flatten(control.props.style).outlineWidth).toBe(2)
})

it('keeps compact level text on its own row when the available width is narrow', async () => {
  const view = await render(<ComposerReasoningBar {...defaults} compact value="medium" />)
  const control = view.getByTestId('chat-reasoning-bar')
  await fireEvent(control, 'layout', { nativeEvent: { layout: { width: 96 } } })
  const surface = view.getByTestId('chat-reasoning-compact', { includeHiddenElements: true })
  expect(StyleSheet.flatten(surface.props.style)).toMatchObject({ flexDirection: 'column', paddingHorizontal: 6, gap: 2 })
  await fireEvent(control, 'layout', { nativeEvent: { layout: { width: 180 } } })
  expect(StyleSheet.flatten(surface.props.style).flexDirection).toBe('row')
})

it('places readable keyboard feedback on an opaque Web surface', async () => {
  const view = await render(<ComposerReasoningBar {...defaults} />)
  await fireEvent(view.getByTestId('chat-reasoning-bar'), 'focus', { currentTarget: { matches: () => true } })
  const feedback = view.getByTestId('chat-reasoning-feedback', { includeHiddenElements: true })
  expect(StyleSheet.flatten(feedback.props.style).backgroundColor).toBe(getColors('light', 'minimal').surface)
})

it('leaves the native adjustable actions available without Web event handlers', async () => {
  Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true })
  const view = await render(<ComposerReasoningBar {...defaults} />)
  const control = view.getByRole('adjustable')
  expect(control.props.onKeyDown).toBeUndefined()
  expect(control.props['aria-valuenow']).toBeUndefined()
  await fireEvent(control, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } })
  expect(defaults.onChange).toHaveBeenLastCalledWith('medium')
})
