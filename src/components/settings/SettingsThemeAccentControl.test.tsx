import { act, fireEvent, render } from '@testing-library/react-native'
import { useAppTheme } from '@/hooks/useAppTheme'
import { getColors } from '@/theme/colors'
import type { CanonicalThemeId } from '@/types/settingsContracts'
import { IsleThemeProvider } from '@/components/ui/isle/IsleThemeProvider'
import { SettingsThemeAccentControl, type ThemeAccentDraft } from './SettingsThemeAccentControl'
import { useSettingsDraft } from './SettingsEditBoundary'

jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: jest.fn() }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/ui/HighFrameSpinner', () => ({ HighFrameSpinner: () => null }))
jest.mock('./SettingsEditBoundary', () => ({ useSettingsDraft: jest.fn() }))

function setTheme(id: CanonicalThemeId = 'minimal', mode: 'light' | 'dark' = 'light', accent?: string) {
  const colors = getColors(mode, id, undefined, accent)
  jest.mocked(useAppTheme).mockReturnValue({
    colors, design: colors.design!, canonicalThemeId: id, mode, themeMode: mode, themeAccent: accent,
    isDark: mode === 'dark', isMinimal: id === 'minimal', isMonet: id === 'monet',
    isMaterial: id === 'material', isLiquidGlass: id === 'liquid-glass', isAnimalIsland: id === 'animal-island-ui',
  } as ReturnType<typeof useAppTheme>)
}

beforeEach(() => setTheme())

function setup() {
  const draftRef = { current: {} as ThemeAccentDraft }
  const onChange = jest.fn()
  const tree = (value?: string) => <IsleThemeProvider>
    <SettingsThemeAccentControl value={value} draftRef={draftRef} onChange={onChange} />
  </IsleThemeProvider>
  return { draftRef, onChange, tree }
}

it('registers unfinished raw color input as a draft and never claims it is saved in preview mode', async () => {
  const draftRef = { current: {} as ThemeAccentDraft }
  const onChange = jest.fn()
  const view = await render(<IsleThemeProvider><SettingsThemeAccentControl previewOnly draftRef={draftRef} onChange={onChange} /></IsleThemeProvider>)
  await fireEvent.changeText(view.getByTestId('settings-theme-accent-input'), '#abcd')
  expect(jest.mocked(useSettingsDraft)).toHaveBeenLastCalledWith(true, false, expect.any(Function), '#abcd',
    expect.any(Function), expect.any(Function))
  expect(onChange).not.toHaveBeenCalled()
  await fireEvent.changeText(view.getByTestId('settings-theme-accent-input'), '#abc')
  await fireEvent.press(view.getByTestId('settings-theme-accent-apply'))
  expect(onChange).toHaveBeenCalledWith('#AABBCC')
  expect(view.getByText('settings.previewAccent')).toBeTruthy()
})

it('preserves the labelled group and individually accessible radio choices', async () => {
  const { tree } = setup()
  const screen = await render(tree())
  const group = screen.getByTestId('settings-theme-accent-group')
  expect(group.props.role).toBe('radiogroup')
  expect(group.props.accessibilityLabel).toBe('settings.themeAccent')
  expect(group.props.accessible).toBe(false)
  expect(screen.getAllByRole('radio')).toHaveLength(6)
})

it('previews locally without committing or interrupting partial input, and associates validation with the field', async () => {
  const { tree, onChange } = setup()
  const screen = await render(tree())
  const field = () => screen.getByTestId('settings-theme-accent-input')
  await fireEvent.changeText(field(), '#1')
  expect(field().props['aria-invalid']).toBeFalsy()
  await fireEvent(field(), 'blur', {})
  expect(field().props['aria-invalid']).toBe(true)
  expect(screen.getByTestId('settings-theme-accent-hint')).toHaveTextContent('settings.themeAccentInvalid')
  expect(field().props['aria-describedby']).toBe(screen.getByTestId('settings-theme-accent-hint').props.nativeID)
  await fireEvent(field(), 'focus', {})
  expect(field().props['aria-invalid']).toBeFalsy()
  await fireEvent.changeText(field(), '#aBc')
  expect(screen.getByTestId('settings-theme-accent-preview', { includeHiddenElements: true })).toHaveStyle({ backgroundColor: getColors('light', 'minimal', undefined, '#AABBCC').ui.control.primaryBackground })
  expect(screen.getByTestId('settings-theme-accent-hint')).toHaveTextContent('settings.themeAccentPreviewHint')
  expect(screen.getByRole('radio', { checked: true }).props.testID).toBe('settings-theme-accent-default')
  expect(onChange).not.toHaveBeenCalled()
})

it.each(['#abc', '#1'])('waits to validate new input after Enter on %s without a focus change', async submitted => {
  const { tree, onChange } = setup()
  const screen = await render(tree())
  const field = () => screen.getByTestId('settings-theme-accent-input')
  await fireEvent.changeText(field(), submitted)
  await fireEvent(field(), 'submitEditing', {})
  expect(onChange).toHaveBeenCalledTimes(submitted === '#abc' ? 1 : 0)

  await fireEvent.changeText(field(), '#12')
  expect(field().props['aria-invalid']).toBeFalsy()
  expect(screen.getByTestId('settings-theme-accent-hint')).toHaveTextContent('settings.themeAccentCustomHint')
  await fireEvent(field(), 'blur', {})
  expect(field().props['aria-invalid']).toBe(true)
})

it.each([
  { initial: '', text: '#1', invalid: true },
  { initial: '#1', text: '', invalid: false },
])('validates the latest text on blur in the same batch as a change to "$text"', async ({ initial, text, invalid }) => {
  const { tree } = setup()
  const screen = await render(tree())
  const field = screen.getByTestId('settings-theme-accent-input')
  await fireEvent.changeText(field, initial)
  await act(() => {
    field.props.onChangeText(text)
    field.props.onBlur({})
  })
  expect(Boolean(field.props['aria-invalid'])).toBe(invalid)
})

it('normalizes Enter submission, waits for actual application and prevents redundant application', async () => {
  const { tree, onChange } = setup()
  const screen = await render(tree())
  await fireEvent.changeText(screen.getByTestId('settings-theme-accent-input'), ' aBc ')
  await fireEvent(screen.getByTestId('settings-theme-accent-input'), 'submitEditing', {})
  expect(onChange).toHaveBeenCalledWith('#AABBCC')
  expect(screen.getByTestId('settings-theme-accent-input').props.value).toBe('#AABBCC')
  // No optimistic success: a failed or delayed host update must remain retryable.
  expect(screen.getByRole('button', { name: 'settings.themeAccentApply', disabled: false })).toBeTruthy()
  await screen.rerender(tree('#AABBCC'))
  expect(screen.getByRole('button', { name: 'settings.themeAccentApplied', disabled: true })).toBeTruthy()
  await fireEvent(screen.getByTestId('settings-theme-accent-input'), 'submitEditing', {})
  expect(onChange).toHaveBeenCalledTimes(1)
})

it('submits the first valid input in the same batch without waiting for a render', async () => {
  const { tree, onChange, draftRef } = setup()
  const screen = await render(tree())
  await act(() => {
    const field = screen.getByTestId('settings-theme-accent-input')
    field.props.onChangeText(' aBc ')
    field.props.onSubmitEditing({ nativeEvent: { text: ' aBc ' } })
  })

  expect(onChange).toHaveBeenCalledTimes(1)
  expect(onChange).toHaveBeenCalledWith('#AABBCC')
  expect(draftRef.current.text).toBe('#AABBCC')
  expect(screen.getByTestId('settings-theme-accent-input')).toHaveProp('value', '#AABBCC')
  expect(screen.getByTestId('settings-theme-accent-hint')).toHaveTextContent('settings.themeAccentPreviewHint')
})

it.each(['#1', ''])('does not submit the rendered valid color after same-batch replacement with %j', async text => {
  const { tree, onChange, draftRef } = setup()
  const screen = await render(tree())
  await fireEvent.changeText(screen.getByTestId('settings-theme-accent-input'), '#abc')
  await act(() => {
    const field = screen.getByTestId('settings-theme-accent-input')
    field.props.onChangeText(text)
    field.props.onSubmitEditing({ nativeEvent: { text } })
  })

  expect(onChange).not.toHaveBeenCalled()
  expect(draftRef.current.text).toBe(text)
  expect(screen.getByTestId('settings-theme-accent-input')).toHaveProp('value', text)
  expect(screen.getByTestId('settings-theme-accent-input').props['aria-invalid']).toBe(true)
  expect(screen.getByTestId('settings-theme-accent-hint')).toHaveTextContent('settings.themeAccentInvalid')
})

it.each([
  { rendered: '#112233', text: ' aBc ', submitted: '#AABBCC' },
  { rendered: '#abc', text: ' 123 ', submitted: undefined },
])('compares the latest input to the applied color when changing $rendered to $text in one batch', async ({ rendered, text, submitted }) => {
  const { tree, onChange, draftRef } = setup()
  const screen = await render(tree('#112233'))
  await fireEvent.changeText(screen.getByTestId('settings-theme-accent-input'), rendered)
  await act(() => {
    const field = screen.getByTestId('settings-theme-accent-input')
    field.props.onChangeText(text)
    field.props.onSubmitEditing({ nativeEvent: { text } })
  })

  expect(onChange).toHaveBeenCalledTimes(submitted ? 1 : 0)
  if (submitted) expect(onChange).toHaveBeenCalledWith(submitted)
  expect(draftRef.current.text).toBe(submitted ?? text)
  expect(screen.getByTestId('settings-theme-accent-input')).toHaveProp('value', submitted ?? text)
  expect(screen.getByTestId('settings-theme-accent-input').props['aria-invalid']).toBeFalsy()
  expect(screen.getByTestId('settings-theme-accent-hint')).toHaveTextContent(
    submitted ? 'settings.themeAccentPreviewHint' : 'settings.themeAccentAppliedHint')
})

it('keeps disabled input and submission callbacks from changing the color', async () => {
  const draftRef = { current: { text: '#abc' } as ThemeAccentDraft }
  const onChange = jest.fn()
  const screen = await render(<IsleThemeProvider>
    <SettingsThemeAccentControl disabled draftRef={draftRef} onChange={onChange} />
  </IsleThemeProvider>)
  await act(() => {
    const field = screen.getByTestId('settings-theme-accent-input')
    field.props.onChangeText('#456')
    field.props.onSubmitEditing({ nativeEvent: { text: '#456' } })
  })

  expect(onChange).not.toHaveBeenCalled()
  expect(draftRef.current.text).toBe('#abc')
  expect(screen.getByTestId('settings-theme-accent-input')).toHaveProp('value', '#abc')
})

it('never applies an invalid or empty draft', async () => {
  const { tree, onChange } = setup()
  const screen = await render(tree())
  for (const value of ['', '#12', '#GGFFFF', '#11223344']) {
    await fireEvent.changeText(screen.getByTestId('settings-theme-accent-input'), value)
    await fireEvent(screen.getByTestId('settings-theme-accent-input'), 'submitEditing', {})
    expect(screen.getByTestId('settings-theme-accent-input').props['aria-invalid']).toBe(true)
    expect(screen.getByRole('button', { name: 'settings.themeAccentApply', disabled: true })).toBeTruthy()
  }
  expect(onChange).not.toHaveBeenCalled()
})

it('restores the displayed custom color, not the draft, after selecting a preset', async () => {
  const { tree, onChange } = setup()
  const screen = await render(tree('#112233'))
  await fireEvent.changeText(screen.getByTestId('settings-theme-accent-input'), '#778899')
  await fireEvent.press(screen.getByTestId('settings-theme-accent-indigo'))
  await screen.rerender(tree('#4F46A5'))
  expect(screen.getByTestId('settings-theme-accent-input').props.value).toBe('#778899')
  expect(screen.getByTestId('settings-theme-accent-custom').props.accessibilityLabel).toContain('#112233')
  await fireEvent.press(screen.getByTestId('settings-theme-accent-custom'))
  expect(onChange.mock.calls.at(-1)?.[0]).toBe('#112233')
  await screen.rerender(tree('#112233'))
  expect(screen.getAllByRole('radio', { checked: true })).toHaveLength(1)
  expect(screen.getByRole('radio', { checked: true }).props.testID).toBe('settings-theme-accent-custom')
  expect(screen.getByTestId('settings-theme-accent-input').props.value).toBe('#778899')
})

it('preserves the page-session draft and custom recall across closing and reopening the foldout', async () => {
  const { tree } = setup()
  const screen = await render(tree('#112233'))
  await fireEvent.changeText(screen.getByTestId('settings-theme-accent-input'), '#77')
  await screen.rerender(tree('#4F46A5'))
  await screen.rerender(<></>)
  await screen.rerender(tree('#4F46A5'))
  expect(screen.getByTestId('settings-theme-accent-input').props.value).toBe('#77')
  expect(screen.getByTestId('settings-theme-accent-custom').props.accessibilityLabel).toContain('#112233')
  expect(screen.getByTestId('settings-theme-accent-input').props['aria-invalid']).toBeFalsy()
})

it('follows external custom changes only while the editor is pristine', async () => {
  const { tree } = setup()
  const screen = await render(tree())
  await screen.rerender(tree('#112233'))
  expect(screen.getByTestId('settings-theme-accent-input').props.value).toBe('#112233')
  await fireEvent.changeText(screen.getByTestId('settings-theme-accent-input'), '')
  await screen.rerender(tree('#445566'))
  expect(screen.getByTestId('settings-theme-accent-input').props.value).toBe('')
})

it('previews the theme default independently of the currently applied custom accent', async () => {
  const { tree } = setup()
  setTheme('minimal', 'light', '#FF0055')
  const screen = await render(tree('#FF0055'))
  expect(screen.getByTestId('settings-theme-accent-default-color', { includeHiddenElements: true })).toHaveStyle({
    backgroundColor: getColors('light', 'minimal').ui.control.primaryBackground,
  })
})

it('keeps typing updates local instead of rerendering the settings page', async () => {
  const { tree } = setup()
  const hostRender = jest.fn()
  function Host() { hostRender(); return tree() }
  const screen = await render(<Host />)
  const before = hostRender.mock.calls.length
  await fireEvent.changeText(screen.getByTestId('settings-theme-accent-input'), '#1')
  await fireEvent.changeText(screen.getByTestId('settings-theme-accent-input'), '#12')
  expect(hostRender).toHaveBeenCalledTimes(before)
})

it.each(['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'] as const)('preserves the draft and input semantics in the %s family', async (id) => {
  const { tree } = setup()
  const screen = await render(tree())
  await fireEvent.changeText(screen.getByTestId('settings-theme-accent-input'), '#1122')
  for (const mode of ['light', 'dark'] as const) {
    setTheme(id, mode)
    await screen.rerender(tree())
    expect(screen.getByTestId('settings-theme-accent-input').props.value).toBe('#1122')
    await fireEvent(screen.getByTestId('settings-theme-accent-input'), 'submitEditing', {})
    expect(screen.getByTestId('settings-theme-accent-input').props['aria-invalid']).toBe(true)
    expect(screen.getByTestId('settings-theme-accent-input').props.submitBehavior).toBe('submit')
    expect(screen.getByTestId('settings-theme-accent-input').props.blurOnSubmit).toBe(false)
    expect(screen.getAllByRole('radio', { checked: true })).toHaveLength(1)
  }
})

const hostIdentityFamilies = ['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'] as const

// Keep each matrix case bounded without reducing the transitions or relaxing the
// timeout. Start at the preceding family's final state to cover family changes
// with the same mounted input, radio hosts and unfinished draft.
it.each(hostIdentityFamilies)('retains the actual accent input and radio hosts entering %s and through every mode, accent and disabled transition', async (family) => {
  const previousFamily = hostIdentityFamilies[(hostIdentityFamilies.indexOf(family) + hostIdentityFamilies.length - 1) % hostIdentityFamilies.length]
  setTheme(previousFamily, 'dark', '#FFFFFF')
  const draftRef = { current: {} as ThemeAccentDraft }
  const onChange = jest.fn()
  const tree = (value?: string, disabled = false) => <IsleThemeProvider>
    <SettingsThemeAccentControl value={value} disabled={disabled} draftRef={draftRef} onChange={onChange} />
  </IsleThemeProvider>
  const screen = await render(tree('#FFFFFF'))
  const field = screen.getByTestId('settings-theme-accent-input')
  const swatches = screen.getAllByRole('radio')
  const radioMarks = () => screen.getByTestId('settings-theme-accent-group').queryAll(node => node.props.pointerEvents === 'none' && node.props.importantForAccessibility === 'no-hide-descendants')
  const marks = radioMarks()
  expect(marks).toHaveLength(6)
  await fireEvent.changeText(field, '#12 unfinished 草稿 下書き')
  try {
    for (const mode of ['light', 'dark'] as const) {
      for (const accent of [undefined, '#0F766E', '#4F46A5', '#B94B3F', '#A96A12', '#000000', '#FFFFFF']) {
        setTheme(family, mode, accent)
        for (const disabled of [true, false]) {
          await screen.rerender(tree(accent, disabled))
          expect(screen.getByTestId('settings-theme-accent-input')).toBe(field)
          expect(field.props.value).toBe('#12 unfinished 草稿 下書き')
          expect(field.props.editable).toBe(!disabled)
          expect(field.props.submitBehavior).toBe('submit')
          expect(field.props.blurOnSubmit).toBe(false)
          screen.getAllByRole('radio').forEach((swatch, index) => expect(swatch).toBe(swatches[index]))
          const currentMarks = radioMarks()
          expect(currentMarks).toHaveLength(6)
          currentMarks.forEach((mark, index) => expect(mark).toBe(marks[index]))
          expect(screen.getAllByRole('radio', { checked: true })).toHaveLength(1)
        }
      }
    }
    expect(onChange).not.toHaveBeenCalled()
  } finally {
    await screen.unmount()
  }
})
