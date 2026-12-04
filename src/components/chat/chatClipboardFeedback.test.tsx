import { act, fireEvent, render } from '@testing-library/react-native'
import { Dimensions, Platform, Pressable, StyleSheet, View } from 'react-native'
import { WorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import * as Clipboard from 'expo-clipboard'
import { useIsleDialog } from '@/components/ui/isle'
import { Composer } from './Composer'
import { MessageContent } from './MessageContent'

let mockMode: 'light' | 'dark' = 'light'
let mockFamily = 'minimal'

it('keeps the Web model button mounted as editor focus changes the 640px layout', async () => {
  const viewport = { width: 640, height: 800, scale: 1, fontScale: 1 }
  const dimensions = jest.spyOn(Dimensions, 'get').mockReturnValue(viewport)
  const platform = Platform.OS
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { value: new EventTarget(), configurable: true })
  Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true })
  let screen: Awaited<ReturnType<typeof render>> | undefined
  try {
    screen = await render(<Composer
      leadingAccessory={<Pressable accessibilityRole="button" accessibilityLabel="Models" />}
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0}
      keyboardLift={0} motion="none" onSend={jest.fn()} />)
    const button = screen.getByRole('button', { name: 'Models' })
    const input = screen.getByLabelText('chat.inputAccessibility')
    await fireEvent(input, 'focus')
    expect(screen.getByRole('button', { name: 'Models' }) === button).toBe(true)
    await fireEvent(input, 'blur')
    expect(screen.getByRole('button', { name: 'Models' }) === button).toBe(true)
    expect(screen.getByLabelText('chat.inputAccessibility') === input).toBe(true)
  } finally {
    await screen?.unmount()
    dimensions.mockRestore()
    Object.defineProperty(Platform, 'OS', { value: platform, configurable: true })
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

it('uses the available page width and retains the input when the canvas rotates', async () => {
  const onSend = jest.fn()
  const tree = (width: number, height: number) => <WorkspaceViewport value={{ width, height, scale: 1, fontScale: 1 }}>
    <Composer leadingAccessory={<View />} middleAccessory={<View />}
      viewportHeight={height} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0}
      motion="none" onSend={onSend} />
  </WorkspaceViewport>
  const view = await render(tree(390, 844))
  const input = view.getByLabelText('chat.inputAccessibility')
  await fireEvent.changeText(input, 'Keep this draft during rotation')
  await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 5, end: 9 } } })
  expect(view.getByTestId('composer-input-dock')).toHaveStyle({ flexDirection: 'column' })
  await view.rerender(tree(844, 390))
  expect(view.getByTestId('composer-input-dock')).toHaveStyle({ flexDirection: 'row' })
  // At the start of the expansion the native surface is still 306dp wide.
  // The controls must leave text space at that width as well as at the target.
  const controls = StyleSheet.flatten(view.getByTestId('composer-control-row').props.style)
  for (const actualWidth of [306, 400, 490]) {
    const controlWidth = Math.min(controls.maxWidth ?? Infinity,
      typeof controls.width === 'string' ? actualWidth * parseFloat(controls.width) / 100 : controls.width)
    expect(actualWidth - 64 - 16 - controlWidth).toBeGreaterThanOrEqual(96)
  }
  await view.rerender(tree(390, 844))
  expect(view.getByTestId('composer-input-dock')).toHaveStyle({ flexDirection: 'column' })
  expect(view.getByLabelText('chat.inputAccessibility')).toBe(input)
  expect(input.props.value).toBe('Keep this draft during rotation')
  expect(input.props.selection).toEqual({ start: 5, end: 9 })
  expect(onSend).not.toHaveBeenCalled()
})

it('retains the live draft and caret when the keyboard switches to the compact editing layout', async () => {
  const onSend = jest.fn()
  const tree = (compactEditing: boolean) => <Composer compactEditing={compactEditing}
    viewportHeight={393} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={255}
    motion="none" onSend={onSend} />
  const view = await render(tree(false))
  const input = view.getByLabelText('chat.inputAccessibility')
  const draft = '保留这段草稿和插入位置。\nSecond line.'
  await fireEvent.changeText(input, draft)
  await fireEvent(input, 'selectionChange', { nativeEvent: { selection: { start: 4, end: 4 } } })
  for (const compact of [true, false]) {
    await view.rerender(tree(compact))
    expect(view.getByLabelText('chat.inputAccessibility')).toBe(input)
    expect(input.props.value).toBe(draft)
    expect(input.props.selection).toEqual({ start: 4, end: 4 })
  }
  expect(onSend).not.toHaveBeenCalled()
})

it.each(['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'])('keeps %s reply typography consistent when streaming finishes', async family => {
  mockFamily = family
  const typography = jest.requireActual('@/theme/colors').getColors('light', family).design.semantic.typography
  const content = '# Heading\n\n## Section\n\nReadable reply'
  const view = await render(<MessageContent content={content} isStreaming />)
  expect(view.getByText(content)).toHaveStyle(typography.body)
  await view.rerender(<MessageContent content={content} />)
  expect(view.getByText('Readable reply')).toHaveStyle(typography.body)
  expect(view.getByText('Heading')).toHaveStyle(typography.headline)
  expect(view.getByText('Section')).toHaveStyle(typography.title)
})

it.each(['monet', 'animal-island-ui'])('uses %s body typography in the editable composer but keeps source code monospace', async family => {
  mockFamily = family
  const typography = jest.requireActual('@/theme/colors').getColors('light', family).design.semantic.typography
  const view = await render(<Composer initialDraft="Typography draft" initialDraftKey="font-test"
    viewportHeight={844} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" onSend={jest.fn()} />)
  expect(view.getByLabelText('chat.inputAccessibility')).toHaveStyle(typography.body)
  await view.unmount()
  const reply = await render(<MessageContent content={'```ts\nconst value = 2\n```'} />)
  expect(reply.getByText('const value = 2')).toHaveStyle({ fontFamily: 'monospace' })
})

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({ colors: jest.requireActual('@/theme/colors').getColors(mockMode, mockFamily), canonicalThemeId: mockFamily }),
}))
jest.mock('@/components/ui/isle', () => ({
  IslePressable: require('react-native').Pressable,
  IsleButton: ({ label, ...props }: any) => {
    const { Pressable: MockPressable, Text } = require('react-native')
    return <MockPressable accessibilityRole="button" accessibilityLabel={label} {...props}><Text>{label}</Text></MockPressable>
  },
  ISLE_MIN_TOUCH_TARGET: 44,
  useIsleDialog: jest.fn(),
}))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/ProviderBrandIcon', () => ({ ProviderBrandIcon: () => null }))
jest.mock('@/components/ui/HighFrameSpinner', () => ({ HighFrameSpinner: () => null }))
jest.mock('@/components/ui/isle/ThemeExpressionSurface', () => ({ ThemeExpressionSurface: require('react-native').View }))
jest.mock('./theme-surfaces/ChatThemeSurfaces', () => ({
  MessageContentThemeSurface: require('react-native').View,
  ChatComposerThemeSurface: require('react-native').View,
}))
jest.mock('@/services/attachment', () => ({ pickDocument: jest.fn(), pickImage: jest.fn(), takePhoto: jest.fn() }))
jest.mock('./useComposerVoiceInput', () => ({ useComposerVoiceInput: () => ({ state: { phase: 'idle' } }) }))
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }))
const mockQueryFiles = jest.fn(async (..._args: unknown[]) => ({ files: [{ relativePath: 'workspace/example.ts', revision: 'fixture-revision', byteLength: 12, mimeType: 'text/plain' }] }))
jest.mock('@/bootstrap/builtInWorkspaceFileRuntime', () => ({ builtInWritableWorkspaceFilePort: { queryFiles: (...args: unknown[]) => mockQueryFiles(...args) } }))

const toast = jest.fn()
const cases = ['success', 'false', 'rejection', 'throw'] as const

it.each(['image', 'saved'] as const)('explains the refresh boundary for %s attachments', async kind => {
  const attachment = kind === 'image'
    ? { id: 'photo', type: 'image' as const, uri: 'blob:photo', name: 'Photo', mimeType: 'image/png', size: 1 }
    : { id: 'doc', type: 'text' as const, savedDocumentId: 'doc', uri: '', name: 'Document', mimeType: 'text/plain', size: 0 }
  const view = await render(<Composer initialAttachments={[attachment]} initialDraftKey={kind} onSend={jest.fn()}
    viewportHeight={844} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
  expect(!!view.queryByTestId('composer-temporary-attachments')).toBe(kind === 'image')
})

it('reports only draft presence to the entry workspace, not private text or every keystroke', async () => {
  const presence = jest.fn()
  const onSend = jest.fn()
  const view = await render(<Composer onDraftPresenceChange={presence} onSend={onSend}
    viewportHeight={844} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
  const input = view.getByLabelText('chat.inputAccessibility')
  expect(presence).toHaveBeenLastCalledWith('empty')
  await fireEvent.changeText(input, 'Private unsent text')
  expect(presence).toHaveBeenLastCalledWith('draft')
  const calls = presence.mock.calls.length
  await fireEvent.changeText(input, 'Private unsent text with an additional thought')
  expect(presence).toHaveBeenCalledTimes(calls)
  await fireEvent.changeText(input, '')
  expect(presence).toHaveBeenLastCalledWith('empty')
  expect(presence.mock.calls.every(args => args.length === 1 && ['loading', 'empty', 'draft'].includes(args[0]))).toBe(true)
  expect(onSend).not.toHaveBeenCalled()
})

it('opens code files only on demand and adds a path without losing the draft or sending', async () => {
  const onSend = jest.fn()
  const view = await render(<Composer initialDraft="Please review this carefully." initialDraftKey="workspace-test"
    utilitiesOpen onSend={onSend} viewportHeight={844} horizontalPadding={12}
    safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
  expect(mockQueryFiles).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'chat.codeWorkspace' }))
  expect(mockQueryFiles).toHaveBeenCalledWith({ directory: 'workspace', limit: 20, afterPath: undefined }, expect.anything())
  await fireEvent.press(view.getByRole('button', { name: 'workspace/example.ts' }))
  expect(view.getByLabelText('chat.inputAccessibility').props.value).toBe('Please review this carefully.\nworkspace/example.ts')
  expect(onSend).not.toHaveBeenCalled()
  expect(view.queryByRole('button', { name: 'workspace/example.ts' })).toBeNull()
})
function clipboardOutcome(outcome: typeof cases[number]) {
  const write = jest.mocked(Clipboard.setStringAsync)
  if (outcome === 'throw') write.mockImplementationOnce(() => { throw new Error('Clipboard unavailable') })
  else if (outcome === 'rejection') write.mockRejectedValueOnce(new Error('Clipboard unavailable'))
  else write.mockResolvedValueOnce(outcome === 'success')
}

beforeEach(() => {
  mockMode = 'light'
  mockFamily = 'minimal'
  jest.clearAllMocks()
  jest.mocked(Clipboard.setStringAsync).mockReset()
  jest.useFakeTimers()
  jest.mocked(useIsleDialog).mockReturnValue({ toast } as unknown as ReturnType<typeof useIsleDialog>)
})

it.each(['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'])('uses code-surface foregrounds for %s code labels and actions', async family => {
  for (const mode of ['light', 'dark'] as const) {
    mockMode = mode
    mockFamily = family
    const colors = jest.requireActual('@/theme/colors').getColors(mode, family)
    const view = await render(<MessageContent content={'```ts\nconst first = 1\nconst second = 2\n```'} />)
    for (const text of ['messageContent.codeBlockTitle', 'common.copy', '1', '2', 'const first = 1', 'const second = 2']) {
      expect(StyleSheet.flatten(view.getByText(text).props.style).color).toBe(colors.ui.code.text)
    }
    await view.unmount()
  }
})
afterEach(async () => {
  await act(async () => jest.runOnlyPendingTimers())
  jest.useRealTimers()
})

it.each(cases)('rich code copy reports %s instead of assuming a resolved promise means success', async (outcome) => {
  clipboardOutcome(outcome)
  const view = await render(<MessageContent content={'```js\nconst answer = 42\n```'} />)
  const originalLabel = view.getByText('common.copy')
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  const label = outcome === 'success' ? 'common.copy. common.copied' : 'common.copyFailed'
  expect(view.getByRole('button', { name: label })).toBeTruthy()
  if (outcome === 'success') expect(view.getByText('common.copy')).toBe(originalLabel)
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith('const answer = 42\n')
  await act(async () => jest.advanceTimersByTime(1300))
  expect(view.getByRole('button', { name: 'common.copy' })).toBeTruthy()
})

it('keeps a failed rich-block action available for an immediate successful retry', async () => {
  jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const view = await render(<MessageContent content={'```js\nconst answer = 42\n```'} />)
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  await fireEvent.press(view.getByRole('button', { name: 'common.copyFailed' }))
  expect(view.getByRole('button', { name: 'common.copy. common.copied' })).toBeTruthy()
  expect(view.getByText('common.copy')).toBeTruthy()
  expect(jest.mocked(Clipboard.setStringAsync).mock.calls).toEqual([['const answer = 42\n'], ['const answer = 42\n']])
})

it.each(cases)('draft copy reports %s and preserves the full editable draft', async (outcome) => {
  clipboardOutcome(outcome)
  const draft = Array.from({ length: 10 }, (_, index) => `line ${index}`).join('\n')
  const view = await render(<Composer initialDraft={draft} initialDraftKey="clipboard-test"
    viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0}
    keyboardLift={0} motion="none" onSend={jest.fn()} />)
  await fireEvent(view.getByLabelText('chat.inputAccessibility'), 'contentSizeChange', {
    nativeEvent: { contentSize: { width: 320, height: 240 } },
  })
  await fireEvent.press(view.getByRole('button', { name: 'chat.composerExpandDraft' }))
  await fireEvent.press(view.getByRole('button', { name: 'chat.composerMoreTools' }))
  await fireEvent.press(view.getByRole('button', { name: 'chat.composerCopyAll' }))
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({
    title: outcome === 'success' ? 'common.copied' : 'common.copyFailed',
    tone: outcome === 'success' ? 'mint' : 'danger',
  }))
  expect(toast).toHaveBeenCalledTimes(1)
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith(draft)
  expect(view.getByLabelText('chat.inputAccessibility').props.value).toBe(draft)
})
