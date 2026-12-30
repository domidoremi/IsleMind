import { act, fireEvent, render } from '@testing-library/react-native'
import { useImperativeHandle } from 'react'
import { Dimensions, Platform, StyleSheet, type TextInput, type TextInputProps, type View, type ViewProps } from 'react-native'
import { ProviderFormModal, ProviderImportModal } from '../ProviderSettingsContent'
import { parseProviderImportText } from '@/bootstrap/providerRegistry'
import { useSettingsStore } from '@/store/settingsStore'
import { IsleThemeProvider } from '@/components/ui/isle/IsleThemeProvider'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'

let mockTheme: CanonicalThemeId = 'minimal'
const mockConfirm = jest.fn()
const mockNotice = jest.fn()
const mockToast = jest.fn()
const mockClipboardHasText = jest.fn()
const mockClipboard = jest.fn()
const mockPicker = jest.fn()
const mockReadFile = jest.fn()
const mockDeleteCopy = jest.fn()
let mockOnExpandButtonUnmount: (() => void) | undefined
jest.mock('expo-router', () => ({
  useNavigation: jest.fn(),
  useFocusEffect: (callback: () => void | (() => void)) => require('react').useEffect(callback, [callback]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', mockTheme), canonicalThemeId: mockTheme, mode: 'light', isDark: false }) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('expo-clipboard', () => ({ hasStringAsync: () => mockClipboardHasText(), getStringAsync: () => mockClipboard() }))
jest.mock('expo-document-picker', () => ({ getDocumentAsync: (...args: unknown[]) => mockPicker(...args) }))
jest.mock('@/platform/native/boundedImportFile', () => ({
  MAX_IMPORT_TEXT_FILE_BYTES: 20 * 1024 * 1024,
  isFileTooLargeError: (error: unknown) => error instanceof Error && error.message === 'error.fileTooLarge',
  readUtf8ImportFile: (...args: unknown[]) => mockReadFile(...args), deleteTemporaryImportCopy: (...args: unknown[]) => mockDeleteCopy(...args),
}))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/components/settings/SettingsHelp', () => ({ SettingsHelpButton: () => null }))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, TextInput, View } = require('react-native')
  const { useLayoutEffect } = require('react')
  const Button = ({ label, ...props }: any) => {
    useLayoutEffect(() => label === 'providerSettings.importShowMore' ? mockOnExpandButtonUnmount : undefined, [label])
    return <Pressable accessibilityRole="button" accessibilityLabel={label} {...props}><Text>{label}</Text></Pressable>
  }
  return { IsleButton: Button, IsleIconButton: Button, IslePressable: Pressable, IsleOverlayPressable: Pressable, IsleProgress: jest.requireActual('@/components/ui/isle/IsleKit').IsleProgress,
    IsleField: ({ label, inputProps }: any) => <TextInput accessibilityLabel={label} {...inputProps} />,
    useIsleDialog: () => ({ confirm: mockConfirm, notice: mockNotice, toast: mockToast }) }
})
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((settle, fail) => { resolve = settle; reject = fail })
  return { promise, resolve, reject }
}
beforeEach(() => {
  jest.clearAllMocks(); mockTheme = 'minimal'; mockConfirm.mockResolvedValue(true)
  mockClipboardHasText.mockReset().mockResolvedValue(true)
  mockClipboard.mockReset()
})

it('exposes one checked duplicate policy and keeps it locked until the pending import settles', async () => {
  const input = JSON.stringify({ name: 'Duplicate fixture', baseUrl: 'https://choice.invalid/v1', apiKey: 'fixture-only' })
  const original = useSettingsStore.getState().providers
  const pending = deferred<boolean>()
  const submit = jest.fn(() => pending.promise)
  useSettingsStore.setState({ providers: parseProviderImportText(input).providers })
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
  try {
    await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), input)
    await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
    const group = screen.getByTestId('provider-import-duplicates')
    expect(group).toHaveProp('accessibilityRole', 'radiogroup')
    expect(group).toHaveProp('accessibilityLabel', 'providerSettings.importConflicts')
    const radio = (name: string, checked: boolean) => screen.getByRole('radio', { name: `providerSettings.${name}`, checked })
    expect(radio('importSkipExisting', true)).toBeEnabled()
    expect(screen.getByRole('button', { name: 'providerSettings.import' })).toBeDisabled()
    await fireEvent.press(radio('importKeepBoth', false))
    expect(radio('importSkipExisting', false)).toBeEnabled()
    expect(radio('importKeepBoth', true)).toBeEnabled()
    await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.import' }))
    expect(submit).toHaveBeenCalledWith(input, false)
    expect(radio('importSkipExisting', false)).toBeDisabled()
    expect(radio('importKeepBoth', true)).toBeDisabled()
    await act(async () => { pending.resolve(false); await pending.promise })
    await fireEvent.press(radio('importSkipExisting', false))
    expect(radio('importKeepBoth', false)).toBeEnabled()
    expect(screen.getByRole('button', { name: 'providerSettings.import' })).toBeDisabled()
  } finally {
    await screen.unmount()
    useSettingsStore.setState({ providers: original })
  }
})

it.each(['focused trigger', 'focus moved before the update'] as const)('handles Web focus after the final connection batch with %s', async focusCase => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const body = {}, outside = {}
  const ownerDocument = Object.assign(new EventTarget(), { body, activeElement: body })
  const trigger = { ownerDocument }
  const target = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = target }) }
  mockOnExpandButtonUnmount = () => {
    if (ownerDocument.activeElement === trigger) ownerDocument.activeElement = focusCase === 'focused trigger' ? body : outside
  }
  const native = require('react-native') as typeof import('react-native')
  const OriginalView = native.View
  function ConnectionFocusHost({ ref, ...props }: ViewProps & { ref?: React.Ref<View> }) {
    useImperativeHandle(ref, () => target as unknown as View)
    return <OriginalView {...props} />
  }
  const viewMock = jest.spyOn(native, 'View', 'get').mockReturnValue(function FocusHost(props: ViewProps & { ref?: React.Ref<View> }) {
    return props.testID === 'provider-import-connection-review' && props.accessibilityLabel === 'Reviewed connection 16'
      ? <ConnectionFocusHost {...props} /> : <OriginalView {...props} />
  } as unknown as typeof View)
  const providers = Array.from({ length: 18 }, (_, index) => ({
    name: `Reviewed connection ${index}`, baseUrl: `https://review-${index}.invalid/v1`, apiKey: `review-fixture-${index}`,
  }))
  const input = JSON.stringify({ providers })
  const original = useSettingsStore.getState().providers
  useSettingsStore.setState({ providers: parseProviderImportText(JSON.stringify(providers[0])).providers })
  const submit = jest.fn()
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
  try {
    await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), input)
    await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
    const cards = () => screen.getAllByTestId('provider-import-connection-review')
    const more = () => screen.getByRole('button', { name: 'providerSettings.importShowMore' })
    expect(cards()).toHaveLength(8)
    await fireEvent.press(screen.getByRole('radio', { name: 'providerSettings.importKeepBoth', checked: false }))
    ownerDocument.activeElement = trigger
    await fireEvent(more(), 'press', { target: trigger, currentTarget: ownerDocument, key: ' ' })
    expect(cards()).toHaveLength(16)
    expect(ownerDocument.activeElement).toBe(trigger)
    await fireEvent(more(), 'press', { target: trigger, currentTarget: ownerDocument, key: ' ' })
    expect(cards()).toHaveLength(18)
    expect(screen.queryByRole('button', { name: 'providerSettings.importShowMore' })).toBeNull()
    expect(screen.getByRole('radio', { name: 'providerSettings.importKeepBoth', checked: true })).toBeEnabled()
    expect(submit).not.toHaveBeenCalled()
    expect(cards()[16].props).toMatchObject({ role: 'group', accessibilityLabel: 'Reviewed connection 16', tabIndex: -1 })
    expect(ownerDocument.activeElement).toBe(focusCase === 'focused trigger' ? target : outside)
    expect(target.focus).toHaveBeenCalledTimes(focusCase === 'focused trigger' ? 1 : 0)
  } finally {
    await screen.unmount()
    useSettingsStore.setState({ providers: original })
    mockOnExpandButtonUnmount = undefined
    viewMock.mockRestore()
    platform.restore()
  }
})

it('moves Web focus into review and back to the preserved import input', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const body = {}
  const ownerDocument = Object.assign(new EventTarget(), { body, activeElement: body })
  const reviewButton = { ownerDocument }
  const editButton = { ownerDocument }
  const heading = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = heading }) }
  const inputHost = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = inputHost }) }
  const native = require('react-native') as typeof import('react-native')
  const OriginalView = native.View
  const OriginalInput = native.TextInput
  function HeadingHost({ ref, ...props }: ViewProps & { ref?: React.Ref<View> }) {
    useImperativeHandle(ref, () => heading as unknown as View)
    return <OriginalView {...props} />
  }
  function InputHost({ ref, ...props }: TextInputProps & { ref?: React.Ref<TextInput> }) {
    useImperativeHandle(ref, () => inputHost as unknown as TextInput)
    return <OriginalInput {...props} />
  }
  const viewMock = jest.spyOn(native, 'View', 'get').mockImplementation(() => function FocusHost(props: ViewProps & { ref?: React.Ref<View> }) {
    return props.testID === 'provider-import-review-heading' ? <HeadingHost {...props} /> : <OriginalView {...props} />
  } as unknown as typeof View)
  const inputMock = jest.spyOn(native, 'TextInput', 'get').mockReturnValue(function FocusHost(props: TextInputProps & { ref?: React.Ref<TextInput> }) {
    return props.accessibilityLabel === 'providerSettings.importContent' ? <InputHost {...props} /> : <OriginalInput {...props} />
  } as unknown as typeof TextInput)
  const submit = jest.fn()
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
  try {
    const config = JSON.stringify({ name: 'Reviewed fixture', baseUrl: 'https://review.invalid/v1', apiKey: 'review-fixture' })
    await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), config)
    ownerDocument.activeElement = reviewButton
    await fireEvent(screen.getByRole('button', { name: 'providerSettings.reviewImport' }), 'press', { target: reviewButton, currentTarget: ownerDocument, key: 'Enter' })
    expect(screen.getByRole('button', { name: 'providerSettings.import' })).toBeEnabled()
    expect(ownerDocument.activeElement).toBe(heading)
    expect(heading.focus).toHaveBeenCalledTimes(1)
    ownerDocument.activeElement = editButton
    await fireEvent(screen.getByRole('button', { name: 'common.edit' }), 'press', { target: editButton, currentTarget: ownerDocument, key: 'Enter' })
    expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', config)
    expect(ownerDocument.activeElement).toBe(inputHost)
    expect(inputHost.focus).toHaveBeenCalledTimes(1)
    expect(submit).not.toHaveBeenCalled()
  } finally {
    await screen.unmount()
    viewMock.mockRestore()
    inputMock.mockRestore()
    platform.restore()
  }
})

it('guides local gateway setup and warns only when the address points to this device', async () => {
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={jest.fn()} />)
  await fireEvent.press(screen.getByRole('button', { name: 'gateway.addLocal' }))
  expect(screen.getByTestId('provider-lan-setup-hint')).toHaveTextContent('gateway.setupHint')
  expect(screen.getByLabelText('providerSettings.baseUrl').props.placeholder).toBe('http://192.168.1.100:3425/v1')
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'http://127.0.0.1:3425/v1')
  expect(screen.getByText('gateway.loopbackHint')).toBeTruthy()
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'http://192.168.1.100:3425/v1')
  expect(screen.queryByText('gateway.loopbackHint')).toBeNull()
  await screen.unmount()
})

it.each(CANONICAL_THEME_IDS)('names actual %s import progress and replaces unknown/stale values through each stage', async family => {
  mockTheme = family
  const close = jest.fn()
  const submit = jest.fn()
  type Progress = NonNullable<Parameters<typeof ProviderImportModal>[0]['importProgress']>
  const tree = (progress: Progress) => <IsleThemeProvider>
    <ProviderImportModal visible importProgress={progress} onClose={close} onSubmit={submit} />
  </IsleThemeProvider>
  const screen = await render(tree({ stage: 'parsing', completed: 0, total: 0 }))
  const currentValue = () => {
    const bar = screen.getByRole('progressbar')
    return bar.props['aria-valuenow'] ?? bar.props.accessibilityValue?.now
  }
  expect(screen.getByRole('progressbar', { name: 'providerSettings.importProgress.parsing' })).toBeTruthy()
  expect(currentValue()).toBeUndefined()
  await screen.rerender(tree({ stage: 'saving', completed: 1, total: 4, currentProviderName: 'Reviewed fixture' }))
  expect(screen.getByRole('progressbar', { name: 'providerSettings.importProgress.saving \u00b7 Reviewed fixture' })).toBeTruthy()
  expect(currentValue()).toBe(25)
  expect(screen.queryByRole('progressbar', { name: 'providerSettings.importProgress.parsing' })).toBeNull()
  await screen.rerender(tree({ stage: 'finishing', completed: 4, total: 4 }))
  expect(screen.getByRole('progressbar', { name: 'providerSettings.importProgress.finishing' })).toBeTruthy()
  expect(currentValue()).toBe(100)
  expect(submit).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
  await screen.unmount()
})

it.each(['form', 'import'])('keeps a changed provider %s draft after stale cancel approval', async kind => {
  const pending = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(pending.promise)
  const close = jest.fn()
  const submit = jest.fn()
  const screen = await render(kind === 'form'
    ? <ProviderFormModal visible onClose={close} onSubmit={submit} />
    : <ProviderImportModal visible importProgress={null} onClose={close} onSubmit={submit} />)
  const label = kind === 'form' ? 'providerSettings.baseUrl' : 'providerSettings.importContent'
  await fireEvent.changeText(screen.getByLabelText(label), 'https://reviewed.invalid/v1')
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
  await fireEvent.changeText(screen.getByLabelText(label), 'https://changed.invalid/v1')
  await act(async () => { pending.resolve(true); await pending.promise })
  expect(close).not.toHaveBeenCalled()
  expect(submit).not.toHaveBeenCalled()
  expect(screen.getByLabelText(label).props.value).toBe('https://changed.invalid/v1')
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
  expect(close).toHaveBeenCalledTimes(1)
})

it.each(['changed', 'changed and restored'] as const)('keeps an import draft %s before rendering after stale cancel approval', async edit => {
  const pending = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(pending.promise)
  const close = jest.fn()
  const submit = jest.fn()
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={close} onSubmit={submit} />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), 'Reviewed draft')
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
  await act(async () => {
    const change = screen.getByLabelText('providerSettings.importContent').props.onChangeText
    change('Latest draft')
    if (edit === 'changed and restored') change('Reviewed draft')
    pending.resolve(true)
    await pending.promise
  })
  expect(close).not.toHaveBeenCalled()
  expect(submit).not.toHaveBeenCalled()
  expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', edit === 'changed' ? 'Latest draft' : 'Reviewed draft')
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
  expect(close).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', '')
})

const firstImport = JSON.stringify({ name: 'First connection', baseUrl: 'https://first.invalid/v1', apiKey: 'fixture-only' })
const nextImport = JSON.stringify({ name: 'Next connection', baseUrl: 'https://next.invalid/v1', apiKey: 'fixture-only' })

it.each([['replacement', nextImport], ['cleared', '  ']])('reviews the live draft after a same-frame edit: %s', async (_, latest) => {
  const submit = jest.fn().mockResolvedValue(true)
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
  const input = () => screen.getByLabelText('providerSettings.importContent')
  await fireEvent.changeText(input(), firstImport)
  const preview = importButtonHandler(screen, 'providerSettings.reviewImport')
  await act(() => { input().props.onChangeText(latest); preview() })
  expect(submit).not.toHaveBeenCalled()
  expect(screen.queryByText('First connection')).toBeNull()
  if (!latest.trim()) {
    expect(input()).toHaveProp('value', latest)
    expect(screen.queryByTestId('provider-import-review')).toBeNull()
    return
  }
  expect(screen.getByText('Next connection')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.import' }))
  expect(submit.mock.calls).toEqual([[nextImport, true]])
})

it('retires the previous import confirmation when duplicate handling changes', async () => {
  const original = useSettingsStore.getState().providers
  const submit = jest.fn().mockResolvedValue(false)
  useSettingsStore.setState({ providers: parseProviderImportText(firstImport).providers })
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
  try {
    await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), firstImport)
    await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
    const radio = (name: string) => screen.getByRole('radio', { name })
    await fireEvent.press(radio('providerSettings.importKeepBoth'))
    const keepBoth = importButtonHandler(screen, 'providerSettings.import')
    await fireEvent.press(radio('providerSettings.importSkipExisting'))
    expect(screen.getByRole('button', { name: 'providerSettings.import' })).toBeDisabled()
    await act(() => keepBoth())
    expect(submit).not.toHaveBeenCalled()
    await fireEvent.press(radio('providerSettings.importKeepBoth'))
    await fireEvent.press(screen.getByRole('button', { name: 'common.edit' }))
    await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
    expect(radio('providerSettings.importSkipExisting')).toBeChecked()
    expect(screen.getByRole('button', { name: 'providerSettings.import' })).toBeDisabled()
  } finally {
    await screen.unmount()
    useSettingsStore.setState({ providers: original })
  }
})

it('rejects a retired import confirmation while editing and after opening a new preview', async () => {
  const submit = jest.fn().mockResolvedValue(false)
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
  const preview = async (text: string) => {
    await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), text)
    await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
  }
  await preview(firstImport)
  const oldConfirm = importButtonHandler(screen, 'providerSettings.import')
  const edit = importButtonHandler(screen, 'common.edit')
  await act(() => { edit(); oldConfirm() })
  expect(submit).not.toHaveBeenCalled()
  await preview(firstImport)
  await act(() => oldConfirm())
  expect(submit).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'common.edit' }))
  await preview(nextImport)
  await act(() => oldConfirm())
  expect(submit).not.toHaveBeenCalled()
  expect(screen.getByText('Next connection')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.import' }))
  expect(submit.mock.calls).toEqual([[nextImport, true]])
  const confirm = importButtonHandler(screen, 'providerSettings.import')
  await screen.unmount()
  await act(() => confirm())
  expect(submit).toHaveBeenCalledTimes(1)
})

it.each([false, true])('reviews the first import input before rendering before discarding (approved: %s)', async approved => {
  mockConfirm.mockResolvedValueOnce(approved)
  const close = jest.fn()
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={close} onSubmit={jest.fn()} />)
  const cancel = importButtonHandler(screen, 'common.cancel')
  await act(async () => {
    screen.getByLabelText('providerSettings.importContent').props.onChangeText('First draft')
    cancel()
    await Promise.resolve()
  })
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  expect(close).toHaveBeenCalledTimes(approved ? 1 : 0)
  expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', approved ? '' : 'First draft')
})

it.each([false, true])('allows an unchanged import draft to be discarded (same-text event: %s)', async sameTextEvent => {
  const pending = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(pending.promise)
  const close = jest.fn()
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={close} onSubmit={jest.fn()} />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), 'Reviewed draft')
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
  await act(async () => {
    if (sameTextEvent) screen.getByLabelText('providerSettings.importContent').props.onChangeText('Reviewed draft')
    pending.resolve(true)
    await pending.promise
  })
  expect(close).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', '')
})

it('allows an import draft restored to empty before rendering to close without confirmation', async () => {
  const close = jest.fn()
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={close} onSubmit={jest.fn()} />)
  const cancel = importButtonHandler(screen, 'common.cancel')
  await act(async () => {
    const change = screen.getByLabelText('providerSettings.importContent').props.onChangeText
    change('Temporary input')
    change('')
    cancel()
    await Promise.resolve()
  })
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', '')
})

it.each(['synthetic-local-only', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmaXh0dXJlLW9ubHkifQ.signature'])('saves a manually entered opaque token without guessing its vendor format', async apiKey => {
  const submit = jest.fn().mockResolvedValue(undefined)
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={submit} />)
  expect(screen.getByLabelText('providerSettings.baseUrl').props.keyboardType).toBe('url')
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'https://manual-fixture.invalid/v1')
  await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), apiKey)
  await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.nextModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.saveChooseModel' }))
  expect(submit).toHaveBeenCalledTimes(1)
  expect(submit.mock.calls[0][0].credentialGroups.map((group: { apiKey: string }) => group.apiKey)).toEqual([apiKey])
  expect(submit.mock.calls[0][0].enabled).toBe(false)
})

it('keeps the empty address hint without announcing an error before manual entry', async () => {
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={jest.fn()} />)
  const address = screen.getByLabelText('providerSettings.baseUrl')
  const next = screen.getByRole('button', { name: 'settingsUx.nextModels' })
  expect(address.props.accessibilityHint).toBe('providerIssue.missingBaseUrl')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(next).toBeDisabled()

  await fireEvent.changeText(address, 'not a URL')
  expect(screen.getByRole('alert')).toHaveProp('accessibilityLiveRegion', 'polite')
  expect(next).toBeDisabled()
  await fireEvent.changeText(address, '')
  expect(screen.getByRole('alert')).toHaveTextContent('providerIssue.missingBaseUrl')
  expect(next).toBeDisabled()
  await fireEvent.changeText(address, 'https://manual-fixture.invalid/v1')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(next).toBeEnabled()
})

it('explains the missing address when a credential is entered first', async () => {
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={jest.fn()} />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), 'local')
  expect(screen.getByRole('alert')).toHaveTextContent('providerIssue.missingBaseUrl')
  expect(screen.getByRole('button', { name: 'settingsUx.nextModels' })).toBeDisabled()
})

it('keeps an unreadable token draft visible rather than saving a connection without it', async () => {
  const submit = jest.fn()
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={submit} />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.baseUrl'), 'https://manual-fixture.invalid/v1')
  await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), 'paste your key here')
  expect(screen.getByRole('alert')).toHaveTextContent('apiKeyPanel.invalidTokenInput')
  expect(screen.getByRole('button', { name: 'settingsUx.nextModels' })).toBeDisabled()
  expect(screen.getByDisplayValue('paste your key here')).toBeTruthy()
  expect(submit).not.toHaveBeenCalled()
  await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), 'local')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('button', { name: 'settingsUx.nextModels' })).toBeEnabled()
})

it('pastes into a local review without exposing the manual fields or saving automatically', async () => {
  const submit = jest.fn()
  mockClipboard.mockResolvedValue(JSON.stringify({ name: 'Local fixture', baseUrl: 'https://example.test/v1', apiKey: 'sk-fixture-only', models: ['fixture-model'] }))
  const screen = await render(<ProviderImportModal visible importProgress={null} onManual={jest.fn()} onClose={jest.fn()} onSubmit={submit} />)
  expect(mockClipboard).not.toHaveBeenCalled()
  expect(screen.getByTestId('provider-manual-entry')).toBeTruthy()
  expect(screen.queryByLabelText('providerSettings.baseUrl')).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.pasteConfig' }))
  expect(screen.getByTestId('provider-import-review')).toBeTruthy()
  expect(screen.queryByLabelText('providerSettings.importContent')).toBeNull()
  expect(screen.queryByText(/sk-fixture-only/)).toBeNull()
  expect(submit).not.toHaveBeenCalled()
})

it.each(['paste button', 'document body', 'another control', 'another control then document body'] as const)('handles Web focus after async clipboard review from %s', async focusOwner => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferred<string>()
  mockClipboard.mockReturnValueOnce(pending.promise)
  const body = {}, outside = {}
  const listeners = new Set<(event: { target: object }) => void>()
  const ownerDocument = { body, activeElement: body,
    addEventListener: (_name: string, listener: (event: { target: object }) => void) => listeners.add(listener),
    removeEventListener: (_name: string, listener: (event: { target: object }) => void) => listeners.delete(listener),
  }
  const pasteButton = { ownerDocument }
  const heading = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = heading }) }
  const native = require('react-native') as typeof import('react-native')
  const OriginalView = native.View
  function HeadingHost({ ref, ...props }: ViewProps & { ref?: React.Ref<View> }) {
    useImperativeHandle(ref, () => heading as unknown as View)
    return <OriginalView {...props} />
  }
  const viewMock = jest.spyOn(native, 'View', 'get').mockReturnValue(function FocusHost(props: ViewProps & { ref?: React.Ref<View> }) {
    return props.testID === 'provider-import-review-heading' ? <HeadingHost {...props} /> : <OriginalView {...props} />
  } as unknown as typeof View)
  const submit = jest.fn()
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
  try {
    ownerDocument.activeElement = pasteButton
    await fireEvent(screen.getByRole('button', { name: 'settingsUx.pasteConfig' }), 'press', { target: pasteButton, currentTarget: ownerDocument, key: 'Enter' })
    expect(screen.getByRole('button', { name: 'providerSettings.clipboardChecking' })).toBeDisabled()
    if (focusOwner.startsWith('another control')) {
      ownerDocument.activeElement = outside
      for (const listener of listeners) listener({ target: outside })
    }
    if (focusOwner === 'document body' || focusOwner === 'another control then document body') ownerDocument.activeElement = body
    const handoff = focusOwner === 'paste button' || focusOwner === 'document body'
    const active = ownerDocument.activeElement
    await act(async () => {
      pending.resolve(JSON.stringify({ name: 'Reviewed clipboard fixture', baseUrl: 'https://clipboard.invalid/v1', apiKey: 'clipboard-fixture' }))
      await pending.promise
    })
    expect(screen.getByTestId('provider-import-review-heading')).toBeTruthy()
    expect(ownerDocument.activeElement).toBe(handoff ? heading : active)
    expect(heading.focus).toHaveBeenCalledTimes(handoff ? 1 : 0)
    expect(listeners.size).toBe(0)
    expect(submit).not.toHaveBeenCalled()
  } finally {
    await screen.unmount()
    viewMock.mockRestore()
    platform.restore()
  }
})

it.each(['read failure', 'no configuration', 'hidden modal', 'discarded draft', 'unmounted modal'] as const)('releases Web focus tracking after clipboard %s', async outcome => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferred<string>()
  mockClipboard.mockReturnValueOnce(pending.promise)
  const body = {}
  const listeners = new Set<(event: { target: object }) => void>()
  const ownerDocument = { body, activeElement: body,
    addEventListener: (_name: string, listener: (event: { target: object }) => void) => listeners.add(listener),
    removeEventListener: (_name: string, listener: (event: { target: object }) => void) => listeners.delete(listener),
  }
  const trigger = { ownerDocument }
  ownerDocument.activeElement = trigger
  const props = { importProgress: null, onClose: jest.fn(), onSubmit: jest.fn() }
  const screen = await render(<ProviderImportModal visible {...props} />)
  let unmounted = false
  try {
    await fireEvent(screen.getByRole('button', { name: 'settingsUx.pasteConfig' }), 'press', { target: trigger, currentTarget: ownerDocument })
    expect(listeners.size).toBe(1)
    if (outcome === 'hidden modal') await screen.rerender(<ProviderImportModal visible={false} {...props} />)
    if (outcome === 'discarded draft') await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
    if (outcome === 'unmounted modal') { await screen.unmount(); unmounted = true }
    if (outcome.endsWith('modal') || outcome === 'discarded draft') expect(listeners.size).toBe(0)
    await act(async () => {
      if (outcome === 'read failure') pending.reject(new Error('clipboard unavailable'))
      else pending.resolve(outcome === 'no configuration' ? '{"providers":[]}'
        : JSON.stringify({ name: 'Late fixture', baseUrl: 'https://late.invalid/v1', apiKey: 'late-fixture' }))
      await pending.promise.catch(() => undefined)
    })
    expect(listeners.size).toBe(0)
    if (!unmounted) expect(screen.queryByTestId('provider-import-review')).toBeNull()
    expect(props.onSubmit).not.toHaveBeenCalled()
    if (outcome === 'read failure') expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.clipboardReadFailed' }))
  } finally {
    if (!unmounted) await screen.unmount()
    platform.restore()
  }
})

it('reviews structured key names, status, ownership and preference without displaying credentials', async () => {
  const input = JSON.stringify({ name: 'Structured review', baseUrl: 'https://example.test/v1', models: ['Model', 'model'], enabledModels: ['model'],
    credentialGroups: [
      { id: 'paused', label: 'Paused key', apiKey: 'synthetic-paused', enabled: false, availableModels: ['Model'], modelCatalogKnown: true },
      { id: 'backup', label: 'Backup key', apiKey: 'synthetic-backup', availableModels: [], modelCatalogKnown: true },
      { id: 'unknown', label: 'Unknown key', apiKey: 'synthetic-unknown' },
    ], credentialSelection: { strategy: 'least-recently-used', preferredGroupId: 'backup' } })
  mockClipboard.mockResolvedValue(input)
  const submit = jest.fn()
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
  await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.pasteConfig' }))
  expect(screen.getAllByTestId('provider-import-key-review')).toHaveLength(3)
  for (const label of ['Paused key', 'Backup key', 'Unknown key', 'apiKeyPanel.disabledState', 'apiKeyPanel.preferredCredential', 'providerSettings.importCatalogUnknown']) expect(screen.getByText(label)).toBeTruthy()
  expect(screen.queryByText(/synthetic-(paused|backup|unknown)/)).toBeNull()
  expect(submit).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.import' }))
  expect(submit).toHaveBeenCalledWith(input, true)
})

it('preserves structured key metadata through a manual paste and removes a deleted preferred key', async () => {
  const input = JSON.stringify({ name: 'Structured manual', baseUrl: 'https://example.test/v1', models: ['Model'], enabledModels: [],
    credentialGroups: [
      { id: 'paused', label: 'Paused', apiKey: 'synthetic-paused', enabled: false, availableModels: ['Model'], modelCatalogKnown: true },
      { id: 'preferred', label: 'Preferred', apiKey: 'synthetic-preferred', availableModels: [], modelCatalogKnown: true },
    ], credentialSelection: { strategy: 'least-recently-used', preferredGroupId: 'preferred' } })
  const submit = jest.fn().mockResolvedValue(undefined)
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={submit} />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), input)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.tokens'), 'synthetic-paused')
  await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.nextModels' }))
  await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.saveChooseModel' }))
  expect(submit).toHaveBeenCalledTimes(1)
  expect(submit.mock.calls[0][0]).toMatchObject({ enabledModels: [], credentialGroups: [
    { label: 'Paused', apiKey: 'synthetic-paused', enabled: false, availableModels: ['Model'], modelCatalogKnown: true },
  ], credentialSelection: { strategy: 'least-recently-used', preferredGroupId: undefined } })
})

it('shows a failed JSON review without allowing import and preserves the input for correction', async () => {
  const submit = jest.fn()
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
  const invalid = '{ invalid local QA fixture'
  await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), invalid)
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
  expect(screen.getByRole('alert')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'providerSettings.import' })).toBeDisabled()
  expect(submit).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'common.edit' }))
  expect(screen.getByLabelText('providerSettings.importContent').props.value).toBe(invalid)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), JSON.stringify({ name: 'Corrected fixture', baseUrl: 'http://127.0.0.1:18741/v1', apiKey: 'synthetic-local-only' }))
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('button', { name: 'providerSettings.import' })).toBeEnabled()
})

it('keeps manual connection and model entry on different steps and providers in a vertical search', async () => {
  const screen = await render(<ProviderFormModal visible onClose={jest.fn()} onSubmit={jest.fn()} />)
  expect(screen.getByLabelText('providerSettings.baseUrl')).toBeTruthy()
  expect(screen.queryByLabelText('settings.models')).toBeNull()
  await fireEvent.press(screen.getByTestId('provider-preset-picker'))
  expect(screen.getByLabelText('settingsUx.findProvider')).toBeTruthy()
  expect(screen.queryByLabelText('providerSettings.baseUrl')).toBeNull()
  expect(screen.getByTestId('provider-preset-list')).toHaveStyle({ flexDirection: 'column' })
})

it('reflows source and footer actions for dynamic font scale without resetting the draft', async () => {
  const previous = Dimensions.get('window')
  const dimensions = { ...previous, width: 390, height: 844, fontScale: 1 }
  try {
    await act(() => { Dimensions.set({ window: dimensions }) })
    const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={jest.fn()} />)
    await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), 'retained large-font draft')
    const actions = ['settingsUx.pasteConfig', 'settings.chooseFile', 'common.cancel', 'providerSettings.reviewImport']
    for (const name of actions) expect(StyleSheet.flatten(screen.getByRole('button', { name }).props.style).flex).toBe(1)
    await act(() => { Dimensions.set({ window: { ...dimensions, fontScale: 2 } }) })
    for (const name of actions) {
      const style = StyleSheet.flatten(screen.getByRole('button', { name }).props.style)
      expect(style.alignSelf).toBe('stretch')
      expect(style.flex).toBeUndefined()
    }
    expect(screen.getByLabelText('providerSettings.importContent').props.value).toBe('retained large-font draft')
    await act(() => { Dimensions.set({ window: { ...dimensions, width: 844, height: 390, fontScale: 2 } }) })
    for (const name of actions) expect(StyleSheet.flatten(screen.getByRole('button', { name }).props.style).flex).toBe(1)
    expect(screen.getByLabelText('providerSettings.importContent').props.value).toBe('retained large-font draft')
  } finally { await act(() => { Dimensions.set({ window: previous }) }) }
})

it('keeps editing on cancel rejection, then clears discarded input even if still mounted', async () => {
  const close = jest.fn()
  const submit = jest.fn()
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={close} onSubmit={submit} />)
  await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), 'local draft')
  mockConfirm.mockResolvedValueOnce(false)
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
  expect(close).not.toHaveBeenCalled()
  expect(screen.getByLabelText('providerSettings.importContent').props.value).toBe('local draft')
  await fireEvent.press(screen.getByRole('button', { name: 'dialog.close' }))
  expect(close).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText('providerSettings.importContent').props.value).toBe('')
  expect(submit).not.toHaveBeenCalled()
})

function pasteHandler(screen: Awaited<ReturnType<typeof render>>): () => void {
  return importButtonHandler(screen, 'settingsUx.pasteConfig')
}

function importButtonHandler(screen: Awaited<ReturnType<typeof render>>, name: string): () => void {
  let fiber = screen.getByRole('button', { name }).unstable_fiber
  while (fiber) {
    const onPress = fiber.memoizedProps?.onPress
    if (typeof onPress === 'function') return onPress
    fiber = fiber.return
  }
  throw new Error(`Missing import button handler: ${name}`)
}

function fileImportHandler(screen: Awaited<ReturnType<typeof render>>): () => void {
  let fiber = screen.getByRole('button', { name: 'settings.chooseFile' }).unstable_fiber
  while (fiber) {
    const onPress = fiber.memoizedProps?.onPress
    if (typeof onPress === 'function') return onPress
    fiber = fiber.return
  }
  throw new Error('Missing import file handler')
}

it.each(['picker', 'reading'] as const)('starts only one provider file operation while %s is pending', async stage => {
  const pick = deferred<unknown>(), read = deferred<string>()
  const input = JSON.stringify({ name: 'File operation fixture', baseUrl: 'https://file-operation.invalid/v1', apiKey: 'fixture-only' })
  const selected = { canceled: false, assets: [{ name: 'fixture.json', uri: 'file:///file-operation.json' }] }
  mockPicker.mockReset().mockReturnValue(pick.promise)
  mockReadFile.mockReset().mockReturnValue(read.promise)
  const submit = jest.fn()
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
  try {
    const choose = fileImportHandler(screen)
    if (stage === 'picker') await act(() => { choose(); choose() })
    else {
      await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
      await act(async () => { pick.resolve(selected); await pick.promise })
      expect(mockReadFile).toHaveBeenCalledTimes(1)
      await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
    }
    expect(mockPicker).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toHaveProp('busy', true)
    await act(async () => { pick.resolve(selected); await pick.promise })
    expect(mockReadFile).toHaveBeenCalledTimes(1)
    await act(async () => { read.resolve(input); await read.promise })
    expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', input)
    expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toHaveProp('busy', false)
    await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
    expect(screen.getAllByTestId('provider-import-connection-review')).toHaveLength(1)
    expect(screen.getByText('File operation fixture')).toBeTruthy()
    expect(mockNotice).not.toHaveBeenCalled()
    expect(submit).not.toHaveBeenCalled()
  } finally {
    await act(async () => { pick.resolve(selected); read.resolve(input); await read.promise })
    await screen.unmount()
    mockPicker.mockReset(); mockReadFile.mockReset()
  }
})

it('holds a file operation through copy cleanup and then permits another intentional selection', async () => {
  const cleanup = deferred<void>()
  const uri = 'file:///selected-source.txt'
  mockPicker.mockReset().mockResolvedValue({ canceled: false, assets: [{ name: 'source.txt', uri }] })
  mockReadFile.mockReset().mockResolvedValue('File source')
  mockDeleteCopy.mockReset().mockReturnValueOnce(cleanup.promise).mockResolvedValue(undefined)
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={jest.fn()} />)
  try {
    const choose = fileImportHandler(screen)
    await act(() => choose())
    expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', 'File source')
    expect(mockDeleteCopy).toHaveBeenCalledWith(uri, { assumeTemporaryCopy: true })
    expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toHaveProp('busy', true)
    await act(() => choose())
    expect(mockPicker).toHaveBeenCalledTimes(1)
    expect(mockReadFile).toHaveBeenCalledTimes(1)
    await act(async () => { cleanup.resolve(); await cleanup.promise })
    expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toHaveProp('busy', false)
    await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
    expect(mockPicker).toHaveBeenCalledTimes(2)
    expect(mockReadFile).toHaveBeenCalledTimes(2)
    expect(mockDeleteCopy).toHaveBeenCalledTimes(2)
    expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', 'File source\n\nFile source')
    expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toBeEnabled()
  } finally {
    await act(async () => { cleanup.resolve(); await cleanup.promise })
    await screen.unmount()
    mockPicker.mockReset(); mockReadFile.mockReset(); mockDeleteCopy.mockReset()
  }
})

it.each(['canceled', 'missing asset', 'picker failure', 'empty content', 'read failure'] as const)(
  'permits a fresh file selection after %s', async outcome => {
    const selected = { canceled: false, assets: [{ name: 'source.txt', uri: 'file:///source.txt' }] }
    mockPicker.mockReset().mockResolvedValue(selected)
    mockReadFile.mockReset().mockResolvedValue('Fresh file source')
    mockDeleteCopy.mockReset().mockResolvedValue(undefined)
    if (outcome === 'canceled') mockPicker.mockResolvedValueOnce({ canceled: true, assets: null })
    if (outcome === 'missing asset') mockPicker.mockResolvedValueOnce({ canceled: false, assets: [] })
    if (outcome === 'picker failure') mockPicker.mockRejectedValueOnce(new Error('picker unavailable'))
    if (outcome === 'empty content') mockReadFile.mockResolvedValueOnce(' \n\t ')
    if (outcome === 'read failure') mockReadFile.mockRejectedValueOnce(new Error('file unavailable'))
    const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={jest.fn()} />)
    try {
      await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
      expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', '')
      expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.fileRead' }))
      expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toBeEnabled()
      expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toHaveProp('busy', false)
      await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
      expect(mockPicker).toHaveBeenCalledTimes(2)
      expect(mockReadFile).toHaveBeenCalledTimes(outcome === 'empty content' || outcome === 'read failure' ? 2 : 1)
      expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', 'Fresh file source')
      expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toBeEnabled()
      expect(mockToast).toHaveBeenCalledWith({ title: 'providerSettings.fileRead', message: 'source.txt', tone: 'mint' })
    } finally {
      await screen.unmount()
      mockPicker.mockReset(); mockReadFile.mockReset(); mockDeleteCopy.mockReset()
    }
  },
)

it('does not release a reopened file operation when a retired copy cleanup settles', async () => {
  const oldCleanup = deferred<void>(), currentRead = deferred<string>()
  mockPicker.mockReset().mockResolvedValueOnce({ canceled: false, assets: [{ name: 'old.txt', uri: 'file:///old-draft.txt' }] })
    .mockResolvedValue({ canceled: false, assets: [{ name: 'current.txt', uri: 'file:///current-draft.txt' }] })
  mockReadFile.mockReset().mockResolvedValueOnce('Old draft').mockReturnValue(currentRead.promise)
  mockDeleteCopy.mockReset().mockReturnValueOnce(oldCleanup.promise).mockResolvedValue(undefined)
  const props = { importProgress: null, onClose: jest.fn(), onSubmit: jest.fn() }
  const screen = await render(<ProviderImportModal visible {...props} />)
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
    expect(mockDeleteCopy).toHaveBeenCalledTimes(1)
    await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
    await screen.rerender(<ProviderImportModal visible={false} {...props} />)
    await screen.rerender(<ProviderImportModal visible {...props} />)
    const choose = fileImportHandler(screen)
    await act(() => choose())
    expect(mockReadFile).toHaveBeenCalledTimes(2)
    await act(async () => { oldCleanup.resolve(); await oldCleanup.promise })
    await act(() => choose())
    expect(mockPicker).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toBeDisabled()
    expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', '')
    await act(async () => { currentRead.resolve('Current draft'); await currentRead.promise })
    expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', 'Current draft')
    expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toBeEnabled()
  } finally {
    await act(async () => { oldCleanup.resolve(); currentRead.resolve('Current draft'); await currentRead.promise })
    await screen.unmount()
    mockPicker.mockReset(); mockReadFile.mockReset(); mockDeleteCopy.mockReset()
  }
})

it.each(['checking', 'reading'] as const)('appends a quick repeated clipboard paste only once while %s before the button rerenders', async stage => {
  const hasText = deferred<boolean>()
  const read = deferred<string>()
  const text = '{"providers":[]}'
  if (stage === 'checking') mockClipboardHasText.mockReturnValue(hasText.promise)
  mockClipboard.mockReturnValue(read.promise)
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={jest.fn()} />)
  try {
    const paste = pasteHandler(screen)
    await act(() => { paste(); paste() })
    expect(screen.getByRole('button', { name: 'providerSettings.clipboardChecking' })).toBeDisabled()
    if (stage === 'checking') {
      expect(mockClipboard).not.toHaveBeenCalled()
      await act(async () => { hasText.resolve(true); await hasText.promise })
    }
    await act(async () => { read.resolve(text); await read.promise })
    expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', text)
    expect(mockClipboardHasText).toHaveBeenCalledTimes(1)
    expect(mockClipboard).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'settingsUx.pasteConfig' })).toBeEnabled()
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.pasteConfig' }))
    expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', `${text}\n\n${text}`)
    expect(mockClipboard).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => { hasText.resolve(true); read.resolve(text); await read.promise })
    await screen.unmount()
  }
})

it('keeps a reopened clipboard read locked when an older discarded read settles', async () => {
  const oldRead = deferred<string>(), currentRead = deferred<string>()
  const text = '{"providers":[]}'
  mockClipboard.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(currentRead.promise)
  const props = { importProgress: null, onClose: jest.fn(), onSubmit: jest.fn() }
  const screen = await render(<ProviderImportModal visible {...props} />)
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.pasteConfig' }))
    await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
    await screen.rerender(<ProviderImportModal visible={false} {...props} />)
    await screen.rerender(<ProviderImportModal visible {...props} />)
    const paste = pasteHandler(screen)
    await act(() => { paste() })
    expect(mockClipboard).toHaveBeenCalledTimes(2)
    await act(async () => { oldRead.resolve('Discarded note'); await oldRead.promise })
    expect(screen.getByRole('button', { name: 'providerSettings.clipboardChecking' })).toBeDisabled()
    await act(() => { paste() })
    expect(mockClipboard).toHaveBeenCalledTimes(2)
    await act(async () => { currentRead.resolve(text); await currentRead.promise })
    expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', text)
    expect(screen.getByRole('button', { name: 'settingsUx.pasteConfig' })).toBeEnabled()
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'providerSettings.clipboardReadFailed' }))
  } finally {
    await act(async () => { oldRead.resolve('Discarded note'); currentRead.resolve(text) })
    await screen.unmount()
  }
})

it.each(['missing text', 'empty text', 'check failed', 'read failed'] as const)('allows a fresh clipboard paste after %s', async outcome => {
  const text = '{"providers":[]}'
  if (outcome === 'missing text') mockClipboardHasText.mockResolvedValueOnce(false)
  if (outcome === 'check failed') mockClipboardHasText.mockRejectedValueOnce(new Error('clipboard unavailable'))
  if (outcome === 'empty text') mockClipboard.mockResolvedValueOnce(' \n ')
  if (outcome === 'read failed') mockClipboard.mockRejectedValueOnce(new Error('clipboard unavailable'))
  mockClipboard.mockResolvedValue(text)
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={jest.fn()} />)
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.pasteConfig' }))
    expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', '')
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      title: outcome.endsWith('failed') ? 'providerSettings.clipboardReadFailed' : 'providerSettings.clipboardEmpty',
    }))
    expect(screen.getByRole('button', { name: 'settingsUx.pasteConfig' })).toBeEnabled()
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.pasteConfig' }))
    expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', text)
    expect(mockClipboardHasText).toHaveBeenCalledTimes(2)
    expect(mockClipboard).toHaveBeenCalledTimes(outcome === 'empty text' || outcome === 'read failed' ? 2 : 1)
    expect(screen.getByRole('button', { name: 'settingsUx.pasteConfig' })).toBeEnabled()
  } finally { await screen.unmount() }
})

it('ignores clipboard data that arrives after the draft is discarded and reopened', async () => {
  const read = deferred<string>()
  mockClipboard.mockReturnValue(read.promise)
  const props = { importProgress: null, onClose: jest.fn(), onSubmit: jest.fn() }
  const screen = await render(<ProviderImportModal visible {...props} />)
  await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.pasteConfig' }))
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
  await screen.rerender(<ProviderImportModal visible={false} {...props} />)
  await screen.rerender(<ProviderImportModal visible {...props} />)
  await act(async () => { read.resolve('late fixture credential'); await read.promise })
  expect(screen.getByLabelText('providerSettings.importContent').props.value).toBe('')
  expect(mockToast).not.toHaveBeenCalled()
})

it('cleans a late temporary file without reading it into a discarded session', async () => {
  const pick = deferred<unknown>()
  mockPicker.mockReturnValue(pick.promise)
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={jest.fn()} />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
  await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
  await act(async () => { pick.resolve({ canceled: false, assets: [{ name: 'fixture.txt', uri: 'file:///fixture.txt' }] }); await pick.promise })
  expect(mockReadFile).not.toHaveBeenCalled()
  expect(mockDeleteCopy).toHaveBeenCalledWith('file:///fixture.txt', { assumeTemporaryCopy: true })
})

it.each(['closed', 'hidden', 'reopened', 'unmounted', 'reviewed', 'clipboard-reviewed', 'submitted'] as const)(
  'does not decode a pending file after its draft is %s and cleans its copy once', async outcome => {
    const { readUtf8ImportFile } = jest.requireActual('@/platform/native/boundedImportFile')
    const body = deferred<ArrayBuffer>()
    const arrayBuffer = jest.fn(() => body.promise)
    const uri = 'blob:pending-provider-import'
    mockPicker.mockResolvedValueOnce({ canceled: false, assets: [{ name: 'fixture.json', uri, size: 9, file: { size: 9, arrayBuffer } }] })
    mockReadFile.mockImplementationOnce(readUtf8ImportFile)
    const submit = jest.fn(async () => false)
    const props = { importProgress: null, onClose: jest.fn(), onSubmit: submit }
    const config = JSON.stringify({ name: 'Reviewed fixture', baseUrl: 'http://127.0.0.1:8097/v1', models: ['fixture-model'] })
    const screen = await render(<ProviderImportModal visible {...props} />)
    let unmounted = false
    let decode: jest.SpyInstance | undefined
    try {
      await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
      expect(arrayBuffer).toHaveBeenCalledTimes(1)
      const reading = (mockReadFile.mock.results[0].value as Promise<string>).then(value => value, error => error)
      if (outcome === 'closed') await fireEvent.press(screen.getByRole('button', { name: 'dialog.close' }))
      if (outcome === 'hidden' || outcome === 'reopened') await screen.rerender(<ProviderImportModal visible={false} {...props} />)
      if (outcome === 'reopened') {
        await screen.rerender(<ProviderImportModal visible {...props} />)
        await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), 'Reopened draft')
      }
      if (outcome === 'unmounted') { await screen.unmount(); unmounted = true }
      if (outcome === 'reviewed' || outcome === 'submitted') {
        await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), config)
        if (outcome === 'reviewed') await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
        else {
          await screen.rerender(<ProviderImportModal visible persistencePending {...props} />)
          await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
        }
      }
      if (outcome === 'clipboard-reviewed') {
        mockClipboard.mockResolvedValueOnce(config)
        await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.pasteConfig' }))
      }
      decode = jest.spyOn(TextDecoder.prototype, 'decode')
      await act(async () => { body.resolve(new TextEncoder().encode('late body').buffer); await reading })
      expect(decode).not.toHaveBeenCalled()
      await expect(reading).resolves.toMatchObject({ name: 'AbortError' })
      expect(mockDeleteCopy).toHaveBeenCalledTimes(1)
      expect(mockDeleteCopy).toHaveBeenCalledWith(uri, { assumeTemporaryCopy: true })
      expect(mockToast).not.toHaveBeenCalled()
      expect(submit).toHaveBeenCalledTimes(outcome === 'submitted' ? 1 : 0)
      if (outcome === 'submitted') expect(submit).toHaveBeenCalledWith(config, true)
      if (outcome === 'reviewed' || outcome === 'clipboard-reviewed') expect(screen.getByText('Reviewed fixture')).toBeTruthy()
      if (outcome === 'closed') expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', '')
      if (outcome === 'reopened') expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', 'Reopened draft')
    } finally {
      decode?.mockRestore()
      if (!unmounted) await screen.unmount()
    }
  },
)

it.each(['discarded', 'hidden'] as const)('accepts a fresh file read after the previous draft is %s', async outcome => {
  const { readUtf8ImportFile } = jest.requireActual('@/platform/native/boundedImportFile')
  const firstBody = deferred<ArrayBuffer>()
  const latest = 'Fresh draft source'
  mockPicker.mockResolvedValueOnce({ canceled: false, assets: [{ name: 'first.txt', uri: 'blob:first-draft', size: 4, file: { size: 4, arrayBuffer: () => firstBody.promise } }] })
    .mockResolvedValueOnce({ canceled: false, assets: [{ name: 'fresh.txt', uri: 'blob:fresh-draft', size: latest.length, file: { size: latest.length, arrayBuffer: async () => new TextEncoder().encode(latest).buffer } }] })
  mockReadFile.mockImplementationOnce(readUtf8ImportFile).mockImplementationOnce(readUtf8ImportFile)
  const props = { importProgress: null, onClose: jest.fn(), onSubmit: jest.fn() }
  const screen = await render(<ProviderImportModal visible {...props} />)
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
    const oldReading = (mockReadFile.mock.results[0].value as Promise<string>).then(value => value, error => error)
    if (outcome === 'discarded') await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
    else {
      await screen.rerender(<ProviderImportModal visible={false} {...props} />)
      await screen.rerender(<ProviderImportModal visible {...props} />)
    }
    await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
    const oldSignal = mockReadFile.mock.calls[0][1].signal as AbortSignal
    const newSignal = mockReadFile.mock.calls[1][1].signal as AbortSignal
    expect(oldSignal.aborted).toBe(true)
    expect(newSignal.aborted).toBe(false)
    expect(newSignal).not.toBe(oldSignal)
    await act(async () => { firstBody.resolve(new TextEncoder().encode('late').buffer); await oldReading })
    expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', latest)
    expect(mockDeleteCopy.mock.calls).toEqual([
      ['blob:fresh-draft', { assumeTemporaryCopy: true }],
      ['blob:first-draft', { assumeTemporaryCopy: true }],
    ])
    expect(mockToast).toHaveBeenCalledTimes(1)
    expect(mockToast).toHaveBeenCalledWith({ title: 'providerSettings.fileRead', message: 'fresh.txt', tone: 'mint' })
  } finally { await screen.unmount() }
})

it.each(['manual edit', 'cancel declined'] as const)('keeps the active file read after %s', async action => {
  const { readUtf8ImportFile } = jest.requireActual('@/platform/native/boundedImportFile')
  const body = deferred<ArrayBuffer>()
  mockPicker.mockResolvedValueOnce({ canceled: false, assets: [{ name: 'fixture.txt', uri: 'blob:active-draft', size: 11, file: { size: 11, arrayBuffer: () => body.promise } }] })
  mockReadFile.mockImplementationOnce(readUtf8ImportFile)
  const close = jest.fn()
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={close} onSubmit={jest.fn()} />)
  try {
    await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), 'Original draft')
    await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
    if (action === 'manual edit') await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), 'Edited draft')
    else {
      mockConfirm.mockResolvedValueOnce(false)
      await fireEvent.press(screen.getByRole('button', { name: 'common.cancel' }))
    }
    const reading = mockReadFile.mock.results[0].value as Promise<string>
    await act(async () => { body.resolve(new TextEncoder().encode('File source').buffer); await reading })
    expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', `${action === 'manual edit' ? 'Edited draft' : 'Original draft'}\n\nFile source`)
    expect(close).not.toHaveBeenCalled()
    expect(mockDeleteCopy).toHaveBeenCalledTimes(1)
    expect(mockToast).toHaveBeenCalledWith({ title: 'providerSettings.fileRead', message: 'fixture.txt', tone: 'mint' })
  } finally { await screen.unmount() }
})

it('appends a completed clipboard read without replacing the active draft editor after manual input', async () => {
  const read = deferred<string>()
  const manual = '\n  https://manual-review.invalid/v1\nmanual-fixture  \n'
  const pasted = JSON.stringify({ name: 'Pasted fixture', baseUrl: 'https://pasted-review.invalid/v1', apiKey: 'pasted-fixture' })
  const expected = `${manual}\n\n${pasted}`
  expect(parseProviderImportText(expected).providers.map(provider => provider.baseUrl)).toEqual([
    'https://manual-review.invalid/v1', 'https://pasted-review.invalid/v1',
  ])
  mockClipboard.mockReturnValueOnce(read.promise)
  const submit = jest.fn()
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
  try {
    const input = screen.getByLabelText('providerSettings.importContent')
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.pasteConfig' }))
    expect(mockClipboard).toHaveBeenCalledTimes(1)
    await fireEvent.changeText(input, manual)
    await act(async () => { read.resolve(pasted); await read.promise })
    expect(screen.queryByTestId('provider-import-review')).toBeNull()
    expect(screen.getByLabelText('providerSettings.importContent')).toBe(input)
    expect(input).toHaveProp('value', expected)
    expect(submit).not.toHaveBeenCalled()
    await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
    expect(screen.getAllByTestId('provider-import-connection-review')).toHaveLength(2)
    expect(screen.getByText('Pasted fixture')).toBeVisible()
    expect(submit).not.toHaveBeenCalled()
  } finally { await screen.unmount() }
})

it.each([
  { pending: 'clipboard', review: 'button' },
  { pending: 'file', review: 'button' },
  { pending: 'file', review: 'clipboard' },
] as const)('keeps the $review review stable after a pending $pending read completes', async ({ pending, review }) => {
  const reviewedName = 'Reviewed connection fixture'
  const lateName = 'Late connection fixture'
  const reviewed = JSON.stringify({ name: reviewedName, baseUrl: 'https://reviewed.invalid/v1', apiKey: 'reviewed-fixture' })
  const late = JSON.stringify({ name: lateName, baseUrl: 'https://late.invalid/v1', apiKey: 'late-fixture' })
  const read = deferred<string>()
  const uri = 'file:///pending-provider.json'
  if (pending === 'clipboard') mockClipboard.mockReturnValueOnce(read.promise)
  else {
    mockPicker.mockResolvedValueOnce({ canceled: false, assets: [{ name: 'pending-provider.json', uri }] })
    mockReadFile.mockReturnValueOnce(read.promise)
  }
  const submit = jest.fn(async () => true)
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
  await fireEvent.press(screen.getByRole('button', { name: pending === 'clipboard' ? 'settingsUx.pasteConfig' : 'settings.chooseFile' }))
  expect(pending === 'clipboard' ? mockClipboard : mockReadFile).toHaveBeenCalledTimes(1)

  if (review === 'clipboard') {
    mockClipboard.mockResolvedValueOnce(reviewed)
    await fireEvent.press(screen.getByRole('button', { name: 'settingsUx.pasteConfig' }))
  } else {
    await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), reviewed)
    await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
  }
  expect(screen.getByText(reviewedName)).toBeTruthy()
  expect(submit).not.toHaveBeenCalled()

  await act(async () => { read.resolve(late); await read.promise })
  if (pending === 'file') expect(mockDeleteCopy).toHaveBeenCalledWith(uri, { assumeTemporaryCopy: true })
  expect(screen.getByText(reviewedName)).toBeTruthy()
  expect(screen.queryByText(lateName)).toBeNull()
  expect(mockToast).not.toHaveBeenCalled()

  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.import' }))
  expect(submit).toHaveBeenCalledTimes(1)
  expect(submit).toHaveBeenCalledWith(reviewed, true)
})

describe('Web provider file selection', () => {
  const { readUtf8ImportFile, MAX_IMPORT_TEXT_FILE_BYTES } = jest.requireActual<typeof import('@/platform/native/boundedImportFile')>('@/platform/native/boundedImportFile')
  const makeInput = () => Object.assign(new EventTarget(), { files: [] as File[], showPicker: jest.fn(), remove: jest.fn() })
  let inputs: ReturnType<typeof makeInput>[]
  let attached: Set<ReturnType<typeof makeInput>>
  let restorePlatform: () => void
  let restoreDocument: () => void
  let createUrl: jest.SpyInstance
  let revokeUrl: jest.SpyInstance

  beforeEach(() => {
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    restorePlatform = () => platform.restore()
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
    restoreDocument = () => {
      if (descriptor) Object.defineProperty(globalThis, 'document', descriptor)
      else Reflect.deleteProperty(globalThis, 'document')
    }
    inputs = []; attached = new Set()
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
      createElement: () => {
        const input = makeInput()
        input.remove.mockImplementation(() => attached.delete(input))
        inputs.push(input)
        return input
      },
      body: { appendChild: (input: ReturnType<typeof makeInput>) => attached.add(input) },
    } })
    createUrl = jest.spyOn(URL, 'createObjectURL')
    revokeUrl = jest.spyOn(URL, 'revokeObjectURL')
    mockPicker.mockReset().mockResolvedValue({ canceled: true, assets: null })
    mockReadFile.mockReset().mockImplementation(readUtf8ImportFile)
    mockDeleteCopy.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    restoreDocument(); restorePlatform()
    createUrl.mockRestore(); revokeUrl.mockRestore()
    mockPicker.mockReset(); mockReadFile.mockReset(); mockDeleteCopy.mockReset()
  })

  async function selectFile(input: ReturnType<typeof makeInput>, file: File) {
    await act(async () => {
      input.files = [file]
      input.dispatchEvent(new Event('change'))
      await Promise.resolve()
      const read = mockReadFile.mock.results.at(-1)
      if (read?.type === 'return') await Promise.resolve(read.value).catch(() => undefined)
    })
  }

  it('opens synchronously, removes the selected input, and reads one File directly before review', async () => {
    const input = JSON.stringify({ name: 'Browser fixture', baseUrl: 'https://browser-file.invalid/v1', apiKey: 'fixture-only' })
    const file = new File([input], 'fixture.json', { type: 'application/json' })
    const arrayBuffer = jest.spyOn(file, 'arrayBuffer')
    const submit = jest.fn()
    const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
    try {
      const choose = fileImportHandler(screen)
      await act(() => {
        choose()
        expect(inputs).toHaveLength(1)
        expect(inputs[0].showPicker).toHaveBeenCalledTimes(1)
      })
      expect(inputs[0]).toMatchObject({ type: 'file', hidden: true })
      expect(Reflect.get(inputs[0], 'accept').split(',')).toEqual(expect.arrayContaining([
        '.txt', '.csv', '.json', 'text/plain', 'text/csv', 'application/csv', 'application/json', 'text/json', '*/*',
      ]))
      expect(attached.size).toBe(1)
      await act(() => choose())
      expect(inputs).toHaveLength(1)
      await selectFile(inputs[0], file)
      expect(inputs[0].remove).toHaveBeenCalledTimes(1)
      expect(attached.size).toBe(0)
      expect(mockReadFile).toHaveBeenCalledTimes(1)
      expect(mockReadFile).toHaveBeenCalledWith('', expect.objectContaining({ file, size: file.size, limitBytes: MAX_IMPORT_TEXT_FILE_BYTES }))
      expect(arrayBuffer).toHaveBeenCalledTimes(1)
      expect(mockPicker).not.toHaveBeenCalled()
      expect(createUrl).not.toHaveBeenCalled()
      expect(revokeUrl).not.toHaveBeenCalled()
      expect(mockDeleteCopy).not.toHaveBeenCalled()
      expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', input)
      expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toBeEnabled()
      await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
      expect(screen.getAllByTestId('provider-import-connection-review')).toHaveLength(1)
      expect(screen.getByText('Browser fixture')).toBeTruthy()
      expect(mockNotice).not.toHaveBeenCalled()
      expect(submit).not.toHaveBeenCalled()
    } finally { await screen.unmount() }
  })

  it('removes a canceled input and permits a fresh selection without reading the canceled picker', async () => {
    const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={jest.fn()} />)
    try {
      await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
      expect(inputs).toHaveLength(1)
      await act(() => inputs[0].dispatchEvent(new Event('cancel')))
      expect(inputs[0].remove).toHaveBeenCalledTimes(1)
      expect(attached.size).toBe(0)
      expect(mockReadFile).not.toHaveBeenCalled()
      expect(mockToast).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toBeEnabled()
      await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
      expect(inputs).toHaveLength(2)
      await selectFile(inputs[1], new File(['Fresh source'], 'fresh.txt', { type: 'text/plain' }))
      expect(attached.size).toBe(0)
      expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', 'Fresh source')
      expect(mockReadFile).toHaveBeenCalledTimes(1)
      expect(mockPicker).not.toHaveBeenCalled()
      expect(mockDeleteCopy).not.toHaveBeenCalled()
    } finally { await screen.unmount() }
  })

  it.each(['closed', 'hidden', 'reviewed'] as const)('aborts an unanswered picker when its draft is %s and keeps a fresh picker locked against old events', async outcome => {
    const reviewed = JSON.stringify({ name: 'Reviewed fixture', baseUrl: 'https://reviewed-file.invalid/v1', apiKey: 'fixture-only' })
    const stale = new File(['Stale source'], 'stale.txt', { type: 'text/plain' })
    const staleText = jest.spyOn(stale, 'arrayBuffer')
    const props = { importProgress: null, onClose: jest.fn(), onSubmit: jest.fn() }
    const screen = await render(<ProviderImportModal visible {...props} />)
    try {
      await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
      expect(inputs).toHaveLength(1)
      const retired = inputs[0]
      if (outcome === 'closed') await fireEvent.press(screen.getByRole('button', { name: 'dialog.close' }))
      if (outcome === 'hidden') await screen.rerender(<ProviderImportModal visible={false} {...props} />)
      if (outcome === 'reviewed') {
        await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), reviewed)
        await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
        expect(screen.getByText('Reviewed fixture')).toBeTruthy()
      }
      expect(retired.remove).toHaveBeenCalledTimes(1)
      expect(attached.size).toBe(0)
      expect(mockReadFile).not.toHaveBeenCalled()
      if (outcome === 'hidden') await screen.rerender(<ProviderImportModal visible {...props} />)
      if (outcome === 'reviewed') await fireEvent.press(screen.getByRole('button', { name: 'common.edit' }))
      const choose = fileImportHandler(screen)
      await act(() => choose())
      expect(inputs).toHaveLength(2)
      await act(() => {
        retired.files = [stale]
        retired.dispatchEvent(new Event('change'))
        retired.dispatchEvent(new Event('cancel'))
        choose()
      })
      expect(inputs).toHaveLength(2)
      expect(attached.size).toBe(1)
      expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toBeDisabled()
      expect(mockReadFile).not.toHaveBeenCalled()
      expect(staleText).not.toHaveBeenCalled()
      await selectFile(inputs[1], new File(['Fresh source'], 'fresh.txt', { type: 'text/plain' }))
      expect(attached.size).toBe(0)
      expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', outcome === 'reviewed' ? `${reviewed}\n\nFresh source` : 'Fresh source')
      expect(mockReadFile).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toBeEnabled()
      expect(mockPicker).not.toHaveBeenCalled()
      expect(mockDeleteCopy).not.toHaveBeenCalled()
      expect(props.onSubmit).not.toHaveBeenCalled()
    } finally { await screen.unmount() }
  })

  it('keeps an existing draft untouched when a chosen config contains malformed UTF-8', async () => {
    const submit = jest.fn()
    const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
    try {
      await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), 'Original')
      await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
      await selectFile(inputs[0], new File(['{"name":"', new Uint8Array([0xff]), '"}'], 'config.json'))
      expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', 'Original')
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'providerSettings.fileUnsupportedMessage' }))
      expect(submit).not.toHaveBeenCalled()
      expect(attached.size).toBe(0)
    } finally { await screen.unmount() }
  })

  it('rejects an oversized File before reading it and accepts the next valid file', async () => {
    const input = JSON.stringify({ name: 'File fixture', baseUrl: 'https://file-fixture.invalid/v1', apiKey: 'fixture-only' })
    const large = new File([new Uint8Array(MAX_IMPORT_TEXT_FILE_BYTES + 1)], 'oversized.json', { type: 'application/json' })
    const small = new File([input], 'valid.json', { type: 'application/json' })
    const readLarge = jest.spyOn(large, 'arrayBuffer'), readSmall = jest.spyOn(small, 'arrayBuffer')
    const sliceLarge = jest.spyOn(large, 'slice')
    const submit = jest.fn()
    const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
    try {
      await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
      expect(inputs).toHaveLength(1)
      await selectFile(inputs[0], large)
      expect(readLarge).not.toHaveBeenCalled()
      expect(sliceLarge).not.toHaveBeenCalled()
      expect(attached.size).toBe(0)
      expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', '')
      expect(mockToast).toHaveBeenCalledWith({ title: 'error.fileTooLarge', message: 'chat.fileTooLarge20', tone: 'amber' })
      expect(screen.getByRole('button', { name: 'settings.chooseFile' })).toBeEnabled()
      await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
      expect(inputs).toHaveLength(2)
      await selectFile(inputs[1], small)
      expect(readSmall).toHaveBeenCalledTimes(1)
      expect(attached.size).toBe(0)
      expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', input)
      expect(screen.getByRole('button', { name: 'providerSettings.reviewImport' })).toBeEnabled()
      expect(mockPicker).not.toHaveBeenCalled()
      expect(createUrl).not.toHaveBeenCalled()
      expect(revokeUrl).not.toHaveBeenCalled()
      expect(mockDeleteCopy).not.toHaveBeenCalled()
      expect(submit).not.toHaveBeenCalled()
    } finally { await screen.unmount() }
  })
})

it.each(['empty', 'combined size over the limit'] as const)('does not report file import success for %s content', async content => {
  const draft = 'existing draft'
  const text = content === 'empty' ? ' \n\t ' : 'x'.repeat(20 * 1024 * 1024)
  const uri = 'file:///provider-draft.txt'
  mockPicker.mockResolvedValueOnce({ canceled: false, assets: [{ name: 'provider-draft.txt', uri }] })
  mockReadFile.mockResolvedValueOnce(text)
  const submit = jest.fn()
  const screen = await render(<ProviderImportModal visible importProgress={null} onClose={jest.fn()} onSubmit={submit} />)
  try {
    await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), draft)
    await fireEvent.press(screen.getByRole('button', { name: 'settings.chooseFile' }))
    expect(screen.getByLabelText('providerSettings.importContent')).toHaveProp('value', draft)
    expect(mockToast).toHaveBeenCalledTimes(content === 'empty' ? 0 : 1)
    if (content !== 'empty') expect(mockToast).toHaveBeenCalledWith({ title: 'error.fileTooLarge', message: 'chat.fileTooLarge20', tone: 'amber' })
    expect(mockDeleteCopy).toHaveBeenCalledWith(uri, { assumeTemporaryCopy: true })
    expect(submit).not.toHaveBeenCalled()
  } finally { await screen.unmount() }
})

it('locks duplicate submission, keeps failed input, and makes persistence retry read-only', async () => {
  const pending = deferred<boolean>()
  const submit = jest.fn(() => pending.promise)
  const props = { importProgress: null, onClose: jest.fn(), onSubmit: submit }
  const screen = await render(<ProviderImportModal visible {...props} />)
  const input = JSON.stringify({ name: 'Review fixture', baseUrl: 'https://example.test/v1', apiKey: 'sk-fixture-only', models: ['fixture-model'] })
  await fireEvent.changeText(screen.getByLabelText('providerSettings.importContent'), input)
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.reviewImport' }))
  expect(submit).not.toHaveBeenCalled()
  expect(screen.getByTestId('provider-import-review')).toBeTruthy()
  expect(screen.queryByLabelText('providerSettings.importContent')).toBeNull()
  expect(screen.queryByText(/sk-fixture-only/)).toBeNull()
  expect(screen.queryByDisplayValue(/sk-fixture-only/)).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.import' }))
  await fireEvent.press(screen.getByRole('button', { name: 'providerSettings.importProgressWorking' }))
  expect(submit).toHaveBeenCalledTimes(1)
  await act(async () => { pending.resolve(false); await pending.promise })
  await fireEvent.press(screen.getByRole('button', { name: 'common.edit' }))
  expect(screen.getByLabelText('providerSettings.importContent').props.value).toBe(input)
  await screen.rerender(<ProviderImportModal visible persistencePending {...props} />)
  expect(screen.getByLabelText('providerSettings.importContent').props.editable).toBe(false)
  expect(screen.getByText('providerSettings.importSavePending')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'common.retry' })).toBeEnabled()
})
