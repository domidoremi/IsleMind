import { useState } from 'react'
import { act, fireEvent, render } from '@testing-library/react-native'
import { Platform, StyleSheet, Text, View } from 'react-native'
import { Collapse, Image, Modal, Tag, useTheme } from 'animal-island-ui-rn'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { getColors } from '@/theme/colors'
import { THEME_MOTION_DURATIONS } from '@/theme/themeTokens'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import { IsleButton, IsleCard, IsleCollapse, IsleInput, IsleModal, IsleSelect, IsleSwitch } from './IsleKit'
import { IsleImage } from './Image'
import { IsleTag } from './Tag'
import { IsleThemeProvider } from './IsleThemeProvider'
import { IsleSearchField } from './SearchField'
import { IsleButton as AppButton, IsleChip as AppChip } from './Controls'
import { IsleIconButton, IsleToggle } from './Primitives'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'

let mockWebInputHost: { style: { height: string; minHeight: string; flex: string }; readonly scrollHeight: number } | undefined
let mockNativeSelectChange: (value: string) => void
function webSelectFocus() {
  const body = {}, outside = {}
  const ownerDocument = { body, activeElement: body, URL: 'https://example.test/scenes' }
  const option = { ownerDocument, isConnected: true }
  const trigger = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = trigger }) }
  return { body, outside, ownerDocument, option, trigger }
}
let mockWebSelectFocus: ReturnType<typeof webSelectFocus> | undefined
jest.mock('@/components/ui/PressableScale', () => {
  const actual = jest.requireActual<typeof import('@/components/ui/PressableScale')>('@/components/ui/PressableScale')
  return { ...actual, PressableScale: ({ ref, ...props }: React.ComponentProps<typeof actual.PressableScale>) => {
    const React = require('react') as typeof import('react')
    const focus = mockWebSelectFocus
    const trigger = focus?.trigger
    const option = props.accessibilityLabel === 'Alpha' ? focus?.option : undefined
    React.useImperativeHandle(focus ? ref : undefined, () => trigger as unknown as View, [trigger])
    React.useLayoutEffect(() => () => {
      if (!option) return
      option.isConnected = false
      if (option.ownerDocument.activeElement === option) option.ownerDocument.activeElement = option.ownerDocument.body
    }, [option])
    return <actual.PressableScale {...props} ref={focus ? undefined : ref} />
  } }
})
jest.mock('animal-island-ui-rn', () => {
  const actual = jest.requireActual('animal-island-ui-rn')
  return { ...actual, Input: (props: any) => {
    const React = require('react')
    React.useImperativeHandle(mockWebInputHost ? props.inputRef : undefined, () => mockWebInputHost, [mockWebInputHost])
    return React.createElement(actual.Input, mockWebInputHost ? { ...props, inputRef: undefined } : props)
  }, Select: (props: any) => {
    mockNativeSelectChange = props.onChange
    return require('react').createElement(actual.Select, props)
  } }
})
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: jest.fn() }))
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}))
jest.mock('./IsleNativeSelect', () => {
  const actual = jest.requireActual('./IsleNativeSelect')
  return { IsleNativeSelect: (props: any) => {
    mockNativeSelectChange = props.onChange
    return require('react').createElement(actual.IsleNativeSelect, props)
  } }
})
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: jest.fn(() => 'none') }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: { fine: 1.5, regular: 1.75, strong: 2 } }))
jest.mock('@/components/ui/HighFrameSpinner', () => ({ HighFrameSpinner: () => null }))

function setTheme(id: CanonicalThemeId = 'animal-island-ui', mode: 'light' | 'dark' = 'light', accent?: string) {
  const colors = getColors(mode, id, undefined, accent)
  jest.mocked(useAppTheme).mockReturnValue({
    colors, design: colors.design!, canonicalThemeId: id, mode, themeMode: mode, themeAccent: accent,
    isDark: mode === 'dark', isMinimal: id === 'minimal', isMonet: id === 'monet',
    isMaterial: id === 'material', isLiquidGlass: id === 'liquid-glass', isAnimalIsland: id === 'animal-island-ui',
  } as ReturnType<typeof useAppTheme>)
}

beforeEach(() => {
  setTheme()
  jest.mocked(useMotionPreference).mockReturnValue('none')
})

it.each(CANONICAL_THEME_IDS.flatMap(family => (['light', 'dark'] as const).map(mode => ({ family, mode }))))(
  'keeps the $family $mode switch icon readable as its state changes without activating disabled actions',
  async ({ family, mode }) => {
    setTheme(family, mode)
    const colors = getColors(mode, family)
    const press = jest.fn()
    const tree = (active: boolean, disabled = false) => <IsleThemeProvider>
      <IsleToggle title="Automatic checks" active={active} disabled={disabled} onPress={press}
        icon={foreground => <Text testID="switch-icon" style={{ color: foreground }}>↻</Text>} />
    </IsleThemeProvider>
    const screen = await render(tree(false))
    expect(screen.getByTestId('switch-icon')).toHaveStyle({ color: colors.ui.icon.accentForeground })
    await fireEvent.press(screen.getByRole('switch', { name: 'Automatic checks' }))
    expect(press).toHaveBeenCalledTimes(1)
    await screen.rerender(tree(true))
    expect(screen.getByTestId('switch-icon')).toHaveStyle({ color: colors.ui.control.primaryForeground })
    expect(screen.getByRole('switch', { name: 'Automatic checks' }).props.accessibilityState.checked).toBe(true)
    await screen.rerender(tree(true, true))
    await fireEvent.press(screen.getByRole('switch', { name: 'Automatic checks' }))
    expect(press).toHaveBeenCalledTimes(1)
    await screen.unmount()
  },
)

it.each(CANONICAL_THEME_IDS)('keeps the action label and icon slot stable through pending and success in %s', async family => {
  setTheme(family)
  const press = jest.fn()
  const view = await render(<IsleThemeProvider><AppButton testID="save" label="Save" feedbackPhase="idle" feedbackLabel="Saved" onPress={press} /></IsleThemeProvider>)
  const slot = view.getByTestId('save-status', { includeHiddenElements: true })
  const label = view.getByText('Save')
  await view.rerender(<IsleThemeProvider><AppButton testID="save" label="Save" feedbackPhase="pending" feedbackLabel="Saved" onPress={press} /></IsleThemeProvider>)
  expect(view.getByTestId('save-status', { includeHiddenElements: true })).toBe(slot)
  expect(slot).toHaveStyle({ width: 18, height: 18 })
  expect(view.getByText('Save')).toBe(label)
  expect(view.getByRole('button', { name: 'Save' })).toBeDisabled()
  expect(view.getByRole('button', { name: 'Save' }).props.accessibilityState.busy).toBe(true)
  await fireEvent.press(view.getByRole('button', { name: 'Save' }))
  expect(press).not.toHaveBeenCalled()
  await view.rerender(<IsleThemeProvider><AppButton testID="save" label="Save" feedbackPhase="success" feedbackLabel="Saved" onPress={press} /></IsleThemeProvider>)
  expect(view.getByTestId('save-status', { includeHiddenElements: true })).toBe(slot)
  expect(view.getByText('Save')).toBe(label)
  expect(view.getByRole('button', { name: 'Save. Saved' })).not.toBeDisabled()
  expect(view.queryByTestId('save-announcement')).toBeNull()
})

it.each(['animal-island-ui', 'minimal'] as const)('preserves checkbox states through pending feedback in the %s app button', async family => {
  setTheme(family)
  const onPress = jest.fn()
  const tree = (checked: boolean, pending = false) => <IsleThemeProvider>
    <AppButton label="Extra" accessibilityRole="checkbox" accessibilityState={{ checked, busy: false }}
      feedbackPhase={pending ? 'pending' : 'idle'} onPress={onPress} />
  </IsleThemeProvider>
  const screen = await render(tree(false))
  try {
    expect(screen.getByRole('checkbox', { name: 'Extra', checked: false, busy: false })).toBeEnabled()
    await fireEvent.press(screen.getByRole('checkbox', { name: 'Extra' }))
    expect(onPress).toHaveBeenCalledTimes(1)
    await screen.rerender(tree(true, true))
    expect(screen.getByRole('checkbox', { name: 'Extra', checked: true, busy: true })).toBeDisabled()
    await fireEvent.press(screen.getByRole('checkbox', { name: 'Extra' }))
    expect(onPress).toHaveBeenCalledTimes(1)
    await screen.rerender(tree(true))
    expect(screen.getByRole('checkbox', { name: 'Extra', checked: true, busy: false })).toBeEnabled()
    await fireEvent.press(screen.getByRole('checkbox', { name: 'Extra' }))
    expect(onPress).toHaveBeenCalledTimes(2)
  } finally { await screen.unmount() }
})

it('projects Animal Island native input focus without changing its callbacks or value', async () => {
  const focus = jest.fn(), blur = jest.fn()
  const screen = await render(<IsleThemeProvider>
    <IsleInput testID="idle-focus" value="Kept draft" onFocus={focus} onBlur={blur} />
  </IsleThemeProvider>)
  const field = screen.getByTestId('idle-focus')
  await fireEvent(field, 'focus', { nativeEvent: {} })
  expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
  expect(focus).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('idle-focus').props.value).toBe('Kept draft')
  await fireEvent(screen.getByTestId('idle-focus'), 'blur', { nativeEvent: {} })
  expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
  expect(blur).toHaveBeenCalledTimes(1)
})

it.each(['light', 'dark'] as const)('keeps the native search text shrinkable without dropping %s pending state or events', async mode => {
  setTheme('animal-island-ui', mode)
  const onChange = jest.fn()
  const onChangeText = jest.fn()
  const onClear = jest.fn()
  const screen = await render(<IsleThemeProvider>
    <IsleSearchField testID="shrink-search" defaultValue="  temperature  " pending
      selection={{ start: 2, end: 2 }} inputStyle={{ fontSize: 24, lineHeight: 26 }}
      clearAccessibilityLabel="Clear search" onChange={onChange} onChangeText={onChangeText} onClear={onClear} />
  </IsleThemeProvider>)
  const field = screen.getByTestId('shrink-search-input')
  expect(field).toHaveStyle({ flex: 1, minWidth: 0, fontSize: 24, lineHeight: 26 })
  expect(field.props.accessibilityState).toMatchObject({ disabled: false, busy: true })
  expect(field.props.selection).toEqual({ start: 2, end: 2 })
  const event = { nativeEvent: { text: 'native', target: 7, eventCount: 1 } }
  await fireEvent(field, 'change', event)
  expect(onChange).toHaveBeenCalledWith(event)
  await fireEvent.press(screen.getByRole('button', { name: 'Clear search' }))
  expect(onClear).toHaveBeenCalledTimes(1)
  expect(onChangeText).toHaveBeenLastCalledWith('')
  expect(screen.getByTestId('shrink-search-input').props.value).toBe('')
})

it.each(['light', 'dark'] as const)('inherits the common shrink policy through the %s public input adapter', async mode => {
  setTheme('animal-island-ui', mode)
  const onChangeText = jest.fn()
  const screen = await render(<IsleThemeProvider>
    <IsleInput testID="shrink-public" defaultValue="draft" allowClear
      prefix={<Text>prefix</Text>} suffix={<Text>suffix</Text>}
      inputStyle={{ fontSize: 24, lineHeight: 26 }} onChangeText={onChangeText} />
  </IsleThemeProvider>)
  expect(screen.getByTestId('shrink-public')).toHaveStyle({ flex: 1, minWidth: 0, fontSize: 24, lineHeight: 26 })
  await fireEvent.press(screen.getByRole('button', { name: 'common.clear' }))
  expect(screen.getByTestId('shrink-public').props.value).toBe('')
  expect(onChangeText).toHaveBeenLastCalledWith('')
})

it.each(['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'] as const)(
  'preserves %s typography through public buttons and editable fields', async family => {
    setTheme(family)
    const type = getColors('light', family).design!.semantic.typography
    const screen = await render(<>
      <AppButton label="Theme action" />
      <AppButton label="Explicit typography" textStyle={{ fontSize: 19 }} />
      <AppChip>Theme chip</AppChip>
      <IsleInput accessibilityLabel="Theme input" value="draft" onChangeText={jest.fn()} />
    </>)
    expect(screen.getByText('Theme action')).toHaveStyle(type.label)
    expect(screen.getByText('Explicit typography')).toHaveStyle({ fontSize: 19 })
    expect(screen.getByText('Theme chip')).toHaveStyle(type.label)
    expect(screen.getByLabelText('Theme input')).toHaveStyle(type.body)
    expect(screen.getByLabelText('Theme input').props.value).toBe('draft')
  },
)

it.each(['disable', 'remove', 'value', 'unmount'])('retires captured native selection callbacks on %s', async change => {
  const onChange = jest.fn()
  const options = [{ value: 'candidate', label: 'Candidate' }]
  const tree = (disabled = false, value = '', choices = options) => <IsleThemeProvider>
    <IsleSelect placeholder="Choose" options={choices} value={value} disabled={disabled} onChange={onChange} />
  </IsleThemeProvider>
  const screen = await render(tree())
  await fireEvent.press(screen.getByText('Choose'))
  const oldSelect = mockNativeSelectChange
  if (change === 'disable') { await screen.rerender(tree(true)); await screen.rerender(tree(false)) }
  else if (change === 'remove') await screen.rerender(tree(false, '', []))
  else if (change === 'value') await screen.rerender(tree(false, 'new value'))
  else await screen.unmount()
  await act(() => oldSelect('candidate'))
  expect(onChange).not.toHaveBeenCalled()
})

it('re-exports the actual fork implementations rather than duplicate ports', () => {
  expect(IsleCollapse).toBe(Collapse)
  expect(IsleModal).toBe(Modal)
  expect(IsleImage).toBe(Image)
  expect(IsleTag).toBe(Tag)
})

it('bridges resolved mode, accent and motion into the fork provider', async () => {
  function Probe() {
    const { mode, reducedMotion, theme } = useTheme()
    return <Text>{`${mode}:${reducedMotion}:${theme.colors.primary}`}</Text>
  }
  setTheme('animal-island-ui', 'dark', '#4455B7')
  const screen = await render(<IsleThemeProvider><Probe /></IsleThemeProvider>)
  expect(screen.getByText('dark:true:#4455B7')).toBeTruthy()
  jest.mocked(useMotionPreference).mockReturnValueOnce('full')
  setTheme('animal-island-ui', 'light')
  await screen.rerender(<IsleThemeProvider><Probe /></IsleThemeProvider>)
  expect(screen.getByText(/^light:false:/)).toBeTruthy()
})

it.each(['light', 'dark'] as const)('renders the fork button and preserves busy/disabled semantics in %s', async (mode) => {
  setTheme('animal-island-ui', mode)
  const onPress = jest.fn()
  const screen = await render(<IsleThemeProvider><IsleButton label="Save" loading accessibilityState={{ expanded: true }} onPress={onPress} testID="save" /></IsleThemeProvider>)
  expect(screen.getByTestId('save')).toHaveStyle({ minHeight: 44, borderRadius: 50 })
  expect(screen.getByRole('button', { name: 'Save', disabled: true, busy: true, expanded: true })).toBeTruthy()
  await fireEvent.press(screen.getByTestId('save'))
  expect(onPress).not.toHaveBeenCalled()
})

it.each(['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'] as const)(
  'keeps centered %s actions bounded and their labels centered while loading', async family => {
    setTheme(family)
    const label = 'A longer centered action'
    const tree = (loading: boolean) => <IsleThemeProvider>
      <View style={{ width: 224, alignItems: 'center' }}>
        <IsleButton label={label} loading={loading} style={{ alignSelf: 'center' }} testID="bounded-action" />
      </View>
    </IsleThemeProvider>
    const screen = await render(tree(false))
    expect(screen.getByTestId('bounded-action')).toHaveStyle({ alignSelf: 'center', minWidth: 0, maxWidth: '100%', flexShrink: 1, minHeight: 44 })
    expect(screen.getByText(label)).toHaveStyle({ textAlign: 'center' })
    await screen.rerender(tree(true))
    expect(screen.getByTestId('bounded-action')).toHaveStyle({ alignSelf: 'center', minWidth: 0, maxWidth: '100%', flexShrink: 1, minHeight: 44 })
    expect(screen.getByText(label)).toHaveStyle({ textAlign: 'center' })
    expect(screen.getByRole('button', { name: label })).toBeDisabled()
    await screen.unmount()
  },
)

it.each(['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'] as const)(
  'explicitly clears a finished %s button busy state without dropping caller states', async family => {
    setTheme(family)
    const onPress = jest.fn()
    const tree = (loading: boolean) => <IsleThemeProvider>
      <IsleButton label="Save" loading={loading} accessibilityState={{ expanded: true }} onPress={onPress} />
    </IsleThemeProvider>
    const screen = await render(tree(true))
    expect(screen.getByRole('button', { name: 'Save' }).props.accessibilityState).toMatchObject({ busy: true, expanded: true })
    await fireEvent.press(screen.getByRole('button', { name: 'Save' }))
    expect(onPress).not.toHaveBeenCalled()

    await screen.rerender(tree(false))
    const finished = screen.getByRole('button', { name: 'Save' })
    expect(finished.props.accessibilityState).toMatchObject({ busy: false, expanded: true })
    expect(finished).toBeEnabled()
    await fireEvent.press(finished)
    expect(onPress).toHaveBeenCalledTimes(1)

    await screen.unmount()
  },
)

// The fork button owns busy through loading; the local controls also accept caller busy state.
it.each(['minimal', 'monet', 'material', 'liquid-glass'] as const)(
  'preserves an explicit caller busy state for the %s button', async family => {
    setTheme(family)
    const screen = await render(<IsleButton label="Save" accessibilityState={{ busy: true, expanded: true }} />)
    expect(screen.getByRole('button', { name: 'Save' }).props.accessibilityState).toMatchObject({ busy: true, expanded: true })
    await screen.unmount()
  },
)

it.each(['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'] as const)(
  'explicitly restores %s input accessibility when it becomes editable again', async family => {
    setTheme(family)
    const onChangeText = jest.fn()
    const tree = (editable: boolean) => <IsleThemeProvider>
      <IsleInput accessibilityLabel="Draft" value="draft" editable={editable} accessibilityState={{ busy: true }} onChangeText={onChangeText} />
    </IsleThemeProvider>
    const screen = await render(tree(false))
    expect(screen.getByLabelText('Draft')).toBeDisabled()
    expect(screen.getByLabelText('Draft').props.accessibilityState).toMatchObject({ disabled: true, busy: true })
    await screen.rerender(tree(true))
    const resumed = screen.getByLabelText('Draft')
    expect(resumed.props.accessibilityState).toMatchObject({ disabled: false, busy: true })
    expect(resumed).toBeEnabled()
    expect(resumed.props.value).toBe('draft')
    await fireEvent.changeText(resumed, 'resumed')
    expect(onChangeText).toHaveBeenCalledWith('resumed')
    await screen.unmount()
  },
)

it('keeps uncontrolled input and switch values when changing themes in a mounted tree', async () => {
  const onChangeText = jest.fn()
  const tree = () => <IsleThemeProvider>
    <IsleInput defaultValue="first" allowClear testID="field" onChangeText={onChangeText} />
    <IsleSwitch defaultChecked />
  </IsleThemeProvider>
  const screen = await render(tree())
  const nativeField = screen.getByTestId('field')
  await fireEvent.changeText(screen.getByTestId('field'), 'draft')
  await fireEvent.press(screen.getByRole('switch'))
  for (const id of ['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'] as const) {
    for (const mode of ['light', 'dark'] as const) {
      setTheme(id, mode)
      await screen.rerender(tree())
      expect(screen.getByTestId('field')).toBe(nativeField)
      expect(screen.getByTestId('field').props.value).toBe('draft')
      expect(screen.getByRole('switch', { checked: false })).toBeTruthy()
    }
  }
  await fireEvent.press(screen.getByRole('button', { name: 'common.clear' }))
  expect(screen.getByTestId('field').props.value).toBe('')
  expect(onChangeText).toHaveBeenLastCalledWith('')
})

it.each([
  { source: 'style', minHeight: 160, maxHeight: 280 },
  { source: 'inputStyle', minHeight: 96, maxHeight: 180 },
  { source: 'style', minHeight: 48, maxHeight: 88 },
])('keeps the $source $minHeight–$maxHeight input inside its caller-sized frame', async ({ source, minHeight, maxHeight }) => {
  const size = { minHeight, maxHeight }
  const screen = await render(<IsleThemeProvider>
    <IsleInput testID="sized-input" multiline {...(source === 'style' ? { style: size } : { inputStyle: size })} />
  </IsleThemeProvider>)
  const assertContained = () => {
    const field = screen.getByTestId('sized-input')
    const frame = StyleSheet.flatten(field.parent!.props.style)
    const input = StyleSheet.flatten(field.props.style)
    expect(frame.height).toBeGreaterThanOrEqual(minHeight)
    expect(frame.height).toBeLessThanOrEqual(maxHeight)
    const inputHeight = typeof input.height === 'number' ? input.height : frame.height
    expect(Math.max(input.minHeight ?? 0, inputHeight)).toBeLessThanOrEqual(frame.height)
  }
  assertContained()
  await fireEvent(screen.getByTestId('sized-input'), 'contentSizeChange',
    { nativeEvent: { contentSize: { width: 160, height: 200 } } })
  assertContained()
  await fireEvent(screen.getByTestId('sized-input'), 'contentSizeChange',
    { nativeEvent: { contentSize: { width: 160, height: 800 } } })
  assertContained()
  expect(StyleSheet.flatten(screen.getByTestId('sized-input').parent!.props.style).height).toBe(maxHeight)
})

it('keeps web multiline frames stable, grows for text and shrinks after a controlled edit', async () => {
  const original = Platform.OS
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' })
  let naturalHeight = 40
  const host = {
    style: { height: '160px', minHeight: '160px', flex: '1 1 0%' },
    get scrollHeight() {
      return Math.max(naturalHeight, parseFloat(this.style.height) || 0, parseFloat(this.style.minHeight) || 0)
    },
  }
  const originalStyle = { ...host.style }
  const onContentSizeChange = jest.fn()
  const tree = (value: string) => <IsleThemeProvider>
    <IsleInput testID="web-sized-input" value={value} multiline style={{ minHeight: 160, maxHeight: 280 }}
      onContentSizeChange={onContentSizeChange} />
  </IsleThemeProvider>
  try {
    mockWebInputHost = host
    const screen = await render(tree(''))
    const field = () => screen.getByTestId('web-sized-input')
    const event = { nativeEvent: { contentSize: { width: 160, height: 160 } } }
    await fireEvent(field(), 'contentSizeChange', event)
    expect(field().parent).toHaveStyle({ height: 160 })
    expect(onContentSizeChange).toHaveBeenCalledWith(event)
    expect(host.style).toEqual(originalStyle)
    naturalHeight = 500
    await screen.rerender(tree('long draft'))
    await fireEvent(field(), 'contentSizeChange', { nativeEvent: { contentSize: { width: 160, height: 500 } } })
    expect(field().parent).toHaveStyle({ height: 280 })
    expect(field().props.value).toBe('long draft')
    naturalHeight = 40
    await screen.rerender(tree('short draft'))
    expect(field().parent).toHaveStyle({ height: 160 })
    expect(field().props.value).toBe('short draft')
    expect(host.style).toEqual(originalStyle)
  } finally {
    mockWebInputHost = undefined
    Object.defineProperty(Platform, 'OS', { configurable: true, value: original })
  }
})

it('preserves native input events, selection, multiline growth and read-only state', async () => {
  const onChange = jest.fn()
  const onContentSizeChange = jest.fn()
  const screen = await render(<IsleThemeProvider>
    <IsleInput testID="native-input" multiline selection={{ start: 1, end: 1 }} onChange={onChange} onContentSizeChange={onContentSizeChange} />
  </IsleThemeProvider>)
  const field = screen.getByTestId('native-input')
  const event = { nativeEvent: { text: 'native', target: 7, eventCount: 1 } }
  await fireEvent(field, 'change', event)
  await fireEvent(field, 'contentSizeChange', { nativeEvent: { contentSize: { width: 160, height: 100 } } })
  expect(onChange).toHaveBeenCalledWith(event)
  expect(onContentSizeChange).toHaveBeenCalledTimes(1)
  expect(field.props.selection).toEqual({ start: 1, end: 1 })
  expect(field.props.multiline).toBe(true)
  expect(field.parent).toHaveStyle({ height: 118 })
  await screen.rerender(<IsleThemeProvider><IsleInput testID="native-input" value="locked" allowClear editable={false} /></IsleThemeProvider>)
  expect(screen.getByTestId('native-input').props.editable).toBe(false)
  expect(screen.queryByRole('button', { name: 'common.clear' })).toBeNull()
})

it('maps app option values to the fork and cannot select disabled choices', async () => {
  const onChange = jest.fn()
  const screen = await render(<IsleThemeProvider><IsleSelect placeholder="Choose" options={[
    { label: 'Unavailable', value: 'off', disabled: true }, { label: 'Available', value: 'on' },
  ]} onChange={onChange} /></IsleThemeProvider>)
  await fireEvent.press(screen.getByText('Choose'))
  await fireEvent.press(screen.getByText('Unavailable'))
  expect(onChange).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByText('Available'))
  expect(onChange).toHaveBeenCalledWith('on')
})

it.each([
  { action: 'keyboard choice', expected: 'trigger' },
  { action: 'unfocused pointer choice', expected: 'body' },
  { action: 'choice that moves focus', expected: 'outside' },
  { action: 'choice that navigates', expected: 'body' },
  { action: 'choice that unmounts the selector', expected: 'body' },
  { action: 'disable without a choice', expected: 'body' },
] as const)('preserves Web select focus for $action', async ({ action, expected }) => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  setTheme('monet', 'dark')
  const focus = mockWebSelectFocus = webSelectFocus()
  const { ownerDocument, option, trigger, body, outside } = focus
  const onChange = jest.fn()
  function Form({ disabled = false }: { disabled?: boolean }) {
    const [value, setValue] = useState('beta')
    if (value === 'alpha' && action === 'choice that unmounts the selector') return null
    return <IsleThemeProvider><IsleSelect value={value} disabled={disabled} options={[
      { label: 'Alpha', value: 'alpha' }, { label: 'Beta', value: 'beta' },
    ]} onChange={next => {
      onChange(next)
      setValue(next)
      if (action === 'choice that moves focus') ownerDocument.activeElement = outside
      if (action === 'choice that navigates') ownerDocument.URL = 'https://example.test/another-page'
    }} /></IsleThemeProvider>
  }
  try {
    const screen = await render(<Form />)
    await fireEvent.press(screen.getByRole('button', { name: 'Beta' }))
    const pointer = action === 'unfocused pointer choice'
    ownerDocument.activeElement = pointer ? body : option
    if (action === 'disable without a choice') {
      await screen.rerender(<Form disabled />)
      expect(onChange).not.toHaveBeenCalled()
    } else {
      await fireEvent(screen.getByRole('button', { name: 'Alpha' }), 'press', pointer
        ? { target: option, currentTarget: option }
        : { target: option, currentTarget: ownerDocument, key: 'Enter' })
      expect(onChange).toHaveBeenCalledWith('alpha')
    }
    expect(screen.queryByTestId('theme-dropdown-monet')).toBeNull()
    expect(ownerDocument.activeElement).toBe(focus[expected])
    expect(trigger.focus).toHaveBeenCalledTimes(expected === 'trigger' ? 1 : 0)
  } finally {
    mockWebSelectFocus = undefined
    platform.restore()
  }
})

it('keeps the unselected native scene target accessible through the built fork', async () => {
  const original = Platform.OS
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' })
  try {
    const onChange = jest.fn()
    const screen = await render(<IsleThemeProvider><IsleSelect testID="scene-target" value="existing"
      options={[{ label: 'New draft', value: 'new' }, { label: 'Existing', value: 'existing' },
        { label: 'Unavailable', value: 'off', disabled: true }]} onChange={onChange} /></IsleThemeProvider>)
    await fireEvent.press(screen.getByText('Existing'))
    const target = screen.getByTestId('scene-target-option-new')
    expect(target.props.focusable).toBe(true)
    expect(target.props.tabIndex).toBeUndefined()
    expect(screen.getByTestId('scene-target-option-off').props.focusable).toBe(false)
    await fireEvent.press(screen.getByTestId('scene-target-option-off'))
    expect(onChange).not.toHaveBeenCalled()
    await fireEvent.press(target)
    expect(onChange).toHaveBeenCalledWith('new')
    expect(screen.queryByTestId('scene-target-option-new')).toBeNull()
  } finally {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: original })
  }
})

it.each(['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'] as const)(
  '%s closes an open selector when its parent becomes disabled and does not reopen on resume', async theme => {
    setTheme(theme)
    const onChange = jest.fn()
    const tree = (disabled: boolean) => <IsleThemeProvider><IsleSelect placeholder="Choose" disabled={disabled}
      options={[{ label: 'Candidate', value: 'candidate' }]} onChange={onChange} /></IsleThemeProvider>
    const screen = await render(tree(false))
    await fireEvent.press(screen.getByText('Choose'))
    expect(screen.getByText('Candidate')).toBeTruthy()
    await screen.rerender(tree(true))
    const candidate = screen.queryByText('Candidate')
    if (candidate) await fireEvent.press(candidate)
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.queryByText('Candidate')).toBeNull()
    await screen.rerender(tree(false))
    expect(screen.queryByText('Candidate')).toBeNull()
    await fireEvent.press(screen.getByText('Choose'))
    await fireEvent.press(screen.getByText('Candidate'))
    expect(onChange).toHaveBeenCalledWith('candidate')
  },
)

it.each(['minimal', 'monet', 'material', 'liquid-glass'] as const)('%s focus decorates without remounting the input or dropping its draft', async (theme) => {
  setTheme(theme)
  jest.mocked(useMotionPreference).mockReturnValue('full')
  const screen = await render(<IsleInput testID="draft" defaultValue="first" />)
  const input = screen.getByTestId('draft')
  await fireEvent.changeText(input, 'keep this draft')
  await fireEvent(input, 'focus', { nativeEvent: {} })
  expect(screen.getByTestId('draft')).toBe(input)
  expect(input.props.value).toBe('keep this draft')
  const decoration = screen.getByTestId(`theme-input-focus-${theme}`, { includeHiddenElements: true })
  if (theme === 'liquid-glass') {
    // Glass focus belongs to the interactive outer shell, not a decorative
    // content-sized plane. It must not block its native input's events.
    expect(decoration.props.pointerEvents).toBeUndefined()
    expect(decoration).toHaveStyle({ borderWidth: 1, elevation: 0, shadowOpacity: 0 })
    expect(decoration.props.animate.borderColor).toBe(getColors('light', theme).ui.input.focus)
  } else {
    expect(decoration.props.pointerEvents).toBe('none')
  }
  expect(decoration.props.transition.duration).toBeGreaterThan(1)
  jest.mocked(useMotionPreference).mockReturnValue('reduced')
  await screen.rerender(<IsleInput testID="draft" defaultValue="first" />)
  const reduced = screen.getByTestId(`theme-input-focus-${theme}`, { includeHiddenElements: true }).props
  expect(reduced.animate.scale ?? 1).toBe(1)
  expect(reduced.animate.scaleX ?? 1).toBe(1)
  expect(reduced.transition.duration).toBe(120)
  expect(screen.getByTestId('draft')).toBe(input)
  expect(input.props.value).toBe('keep this draft')
})

it.each(['minimal', 'monet', 'material', 'liquid-glass'] as const)('%s dropdown settles at full size, selects immediately and removes closed actions', async (theme) => {
  setTheme(theme)
  jest.mocked(useMotionPreference).mockReturnValue('full')
  const onChange = jest.fn()
  const options = [{ label: 'Unavailable', value: 'off', disabled: true }, { label: 'Available', value: 'on' }]
  const tree = (disabled = false) => <IsleSelect placeholder="Choose" options={options} onChange={onChange} disabled={disabled} />
  const screen = await render(tree())
  await fireEvent.press(screen.getByText('Choose'))
  const menu = screen.getByTestId(`theme-dropdown-${theme}`)
  expect(menu.props.from.opacity).toBeGreaterThanOrEqual(0.65)
  expect(menu.props.animate).toEqual({ opacity: 1, translateX: 0, translateY: 0, scale: 1 })
  await fireEvent.press(screen.getByText('Unavailable'))
  expect(onChange).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByText('Available'))
  expect(onChange).toHaveBeenCalledWith('on')
  expect(screen.queryByText('Available')).toBeNull()
  await fireEvent.press(screen.getByText('Choose'))
  await screen.rerender(tree(true))
  expect(screen.queryByText('Available')).toBeNull()
  await screen.rerender(tree())
  expect(screen.queryByText('Available')).toBeNull()
})

it('animates search focus colors without moving or replacing the editable field', async () => {
  setTheme('monet')
  jest.mocked(useMotionPreference).mockReturnValue('full')
  const screen = await render(<IsleSearchField value="draft" clearAccessibilityLabel="Clear" />)
  const input = screen.getByDisplayValue('draft')
  await fireEvent(input, 'focus', { nativeEvent: {} })
  expect(screen.getByDisplayValue('draft')).toBe(input)
  const frame = screen.getByTestId('theme-search-monet')
  expect(frame.props.transition.duration).toBe(THEME_MOTION_DURATIONS.monet.emphasis)
  expect(frame.props.animate.scale).toBeUndefined()
  expect(frame.props.animate.translateY).toBeUndefined()
})

it.each(['light', 'dark'] as const)('keeps %s glass icon content above its decorative material and preserves activation', async (mode) => {
  setTheme('liquid-glass', mode)
  const onPress = jest.fn()
  const screen = await render(<IsleIconButton label="Close" onPress={onPress}><Text>×</Text></IsleIconButton>)
  expect(screen.getByTestId('glass-icon-content')).toHaveStyle({ position: 'relative', zIndex: 1 })
  expect(screen.getByText('×')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'Close' }))
  expect(onPress).toHaveBeenCalledTimes(1)
})

it.each(['light', 'dark'] as const)('keeps %s glass controls on one rounded shell without native content shadows', async (mode) => {
  setTheme('liquid-glass', mode)
  const onPress = jest.fn()
  const screen = await render(<>
    <IsleButton testID="button" label="Save" onPress={onPress} style={{ elevation: 4, shadowOpacity: 0.2 }} />
    <IsleCard onPress={onPress} accessibilityLabel="Card" style={{ borderRadius: 28 }} contentStyle={{ elevation: 4 }}>
      <Text>Card content</Text>
    </IsleCard>
    <IsleInput testID="input" multiline defaultValue="draft" shadow />
    <IsleSearchField value="query" clearAccessibilityLabel="Clear" />
  </>)
  for (const node of [screen.getByTestId('button'), screen.getByRole('button', { name: 'Card' })]) {
    expect(node).toHaveStyle({ elevation: 0, shadowOpacity: 0 })
    expect(StyleSheet.flatten(node.props.style).boxShadow).toMatch(/^0 \d+px \d+px rgba\(/)
  }
  expect(screen.queryByTestId('theme-card-layer-liquid-glass', { includeHiddenElements: true })).toBeNull()
  const body = screen.getByTestId('theme-button-body-liquid-glass')
  expect(body.children.filter(node => typeof node !== 'string' && (StyleSheet.flatten(node.props.style)?.borderWidth ?? 0) > 0)).toHaveLength(0)
  const field = screen.getByTestId('input')
  const search = screen.getByDisplayValue('query')
  for (const input of [field, search]) {
    expect(input).toHaveStyle({ backgroundColor: 'transparent', borderWidth: 0, elevation: 0 })
    expect(input.props.underlineColorAndroid).toBe('transparent')
  }
  await fireEvent(field, 'contentSizeChange', { nativeEvent: { contentSize: { width: 280, height: 120 } } })
  await fireEvent(field, 'focus', { nativeEvent: {} })
  expect(screen.getByTestId('input')).toBe(field)
  expect(screen.getByTestId('theme-input-focus-liquid-glass')).toHaveStyle({ height: 138, borderRadius: getColors(mode, 'liquid-glass').ui.radius.controlLarge })
  expect(screen.getByTestId('theme-search-liquid-glass')).toHaveStyle({ elevation: 0, shadowOpacity: 0 })
  await fireEvent.press(screen.getByTestId('button'))
  await fireEvent.press(screen.getByRole('button', { name: 'Card' }))
  expect(onPress).toHaveBeenCalledTimes(2)
})
