import { act, fireEvent, render } from '@testing-library/react-native'
import { useTranslation } from 'react-i18next'
import { AccessibilityInfo, Dimensions, Platform, Pressable, StyleSheet, View } from 'react-native'
import { WorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import * as Clipboard from 'expo-clipboard'
import { useIsleDialog } from '@/components/ui/isle'
import { isWebClipboardWritePending, writeClipboardText } from '@/platform/native/clipboard'
import { Composer } from './Composer'
import { MessageContent } from './MessageContent'
import { quoteChatMessageDraft } from './chatMessageDraftActions'
import { ChatWorkspaceDraftContext, useChatWorkspaceDraftSession } from './useChatWorkspaceDraftSession'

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
jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, options?: { count?: number }) => key === 'messageContent.truncatedTableRows' ? `${key}:${options?.count}` : key,
}) }))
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
const richCopyCases = [
  { kind: 'code', content: '```js\nconst answer = 42\n```', copied: 'const answer = 42\n', nextContent: '```js\nconst answer = 99\n```', nextCopied: 'const answer = 99\n' },
  { kind: 'Markdown table', content: '| Name | Value |\n| --- | --- |\n| Apples | 42 |', copied: 'Name\tValue\nApples\t42', nextContent: '| Name | Value |\n| --- | --- |\n| Pears | 99 |', nextCopied: 'Name\tValue\nPears\t99' },
  { kind: 'diagram', content: '```mermaid\ngraph TD\nA --> B\n```', copied: 'graph TD\nA --> B\n', nextContent: '```mermaid\ngraph TD\nC --> D\n```', nextCopied: 'graph TD\nC --> D\n' },
  { kind: 'JSON data', content: '```json\n{"count":42}\n```', copied: '{"count":42}\n', nextContent: '```json\n{"count":99}\n```', nextCopied: '{"count":99}\n' },
] as const

function deferredClipboardWrite() {
  let resolve!: (value: boolean) => void
  const promise = new Promise<boolean>(complete => { resolve = complete })
  return { promise, resolve }
}

function richCopyHandler(view: Awaited<ReturnType<typeof render>>): () => void {
  // Keep the old callback to exercise its guard without disabled Pressable filtering.
  let fiber = view.getByRole('button', { name: 'common.copy' }).unstable_fiber
  while (fiber) {
    const onPress = fiber.memoizedProps?.onPress
    if (typeof onPress === 'function') return onPress
    fiber = fiber.return
  }
  throw new Error('Missing rich-block copy handler')
}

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

it('keeps unsent text until the editor can insert and acknowledge the quoted reply', async () => {
  const onSend = jest.fn(), inserted = jest.fn()
  function Workspace() {
    const { t } = useTranslation()
    const session = useChatWorkspaceDraftSession('quoted-reply', inserted)
    const draft = session.quickStartDraft
    return <ChatWorkspaceDraftContext.Provider value={session}>
      <Pressable accessibilityRole="button" accessibilityLabel="Quote" onPress={() => quoteChatMessageDraft({
        message: { id: 'reply', role: 'assistant', status: 'done', timestamp: 1, content: 'Quoted reply' },
        dialog: { toast }, onApplyStarter: session.applyQuickStartDraft, t,
        setActiveActionMessageId: jest.fn(), setMultiSelectActive: jest.fn(), setSelectedMessageIds: jest.fn(),
      })} />
      <Composer initialDraft={draft?.content} initialAttachments={draft?.attachments} initialDraftKey={draft?.key}
        restoreInitialDraftIfEmpty={draft?.restoreIfEmpty} onSend={onSend} viewportHeight={844}
        horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
    </ChatWorkspaceDraftContext.Provider>
  }
  const view = await render(<Workspace />)
  const input = view.getByLabelText('chat.inputAccessibility')
  await fireEvent.changeText(input, 'Unsent text  ')
  await fireEvent.press(view.getByRole('button', { name: 'Quote' }))
  expect(input.props.value).toBe('Unsent text  ')
  expect(view.getByTestId('composer-waiting-draft')).toBeVisible()
  expect(toast).not.toHaveBeenCalled()
  expect(inserted).not.toHaveBeenCalled()
  await fireEvent.changeText(input, '')
  expect(input.props.value).toBe('messageBubble.quoteDraftHeader\n> Quoted reply\n\n')
  expect(view.queryByTestId('composer-waiting-draft')).toBeNull()
  expect(inserted.mock.calls).toEqual([['messageBubble.quoteInserted']])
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

describe.each([
  { label: 'LF', opening: '\n', separator: '\n' },
  { label: 'CRLF', opening: '\r\n', separator: '\r\n' },
  { label: 'CR', opening: '\r', separator: '\r' },
  { label: 'CR opening with CRLF body', opening: '\r', separator: '\r\n' },
  { label: 'LF opening with CR body', opening: '\n', separator: '\r' },
])('$label fenced blocks', ({ opening, separator }) => {
  it.each(['js', ''])('renders all %s code lines and copies their original separators', async language => {
    jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
    const source = ['const first = 1', 'const second = 2', ''].join(separator)
    const fence = '```'
    const view = await render(<MessageContent content={fence + language + opening + source + fence} />)
    expect(view.getByText('const first = 1')).toBeTruthy()
    expect(view.getByText('const second = 2')).toBeTruthy()
    expect(view.getByText('2')).toBeTruthy()
    expect(view.queryByText('3')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(source)
  })

  it('keeps diagram source lines, preview edges and the original copied source', async () => {
    jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
    const source = ['graph TD', 'A --> B', 'B --> C', ''].join(separator)
    const fence = '```'
    const view = await render(<MessageContent content={fence + 'mermaid' + opening + source + fence} />)
    for (const line of ['graph TD', 'A --> B', 'B --> C']) expect(view.getByText(line)).toBeTruthy()
    expect(view.getAllByText('A')).toHaveLength(2)
    expect(view.getAllByText('C')).toHaveLength(2)
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(source)
  })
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

it.each(['success', 'false'] as const)('rich-block copy honors the recommended feedback timeout after %s', async outcome => {
  const recommended = jest.spyOn(AccessibilityInfo, 'getRecommendedTimeoutMillis').mockResolvedValue(6000)
  try {
    clipboardOutcome(outcome)
    const view = await render(<MessageContent content={richCopyCases[0].content} />)
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    const label = outcome === 'success' ? 'common.copy. common.copied' : 'common.copyFailed'
    await act(async () => jest.advanceTimersByTime(1300))
    expect(view.queryByRole('button', { name: label })).not.toBeNull()
    expect(recommended).toHaveBeenCalledWith(1300)
    await act(async () => jest.advanceTimersByTime(4700))
    expect(view.getByRole('button', { name: 'common.copy' })).toBeTruthy()
  } finally {
    recommended.mockRestore()
  }
})

it('rich-block copy discards a late recommended timeout after source replacement', async () => {
  let finishTimeout!: (timeout: number) => void
  const firstTimeout = new Promise<number>(resolve => { finishTimeout = resolve })
  const recommended = jest.spyOn(AccessibilityInfo, 'getRecommendedTimeoutMillis')
    .mockReturnValueOnce(firstTimeout).mockResolvedValue(6000)
  jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
  try {
    const view = await render(<MessageContent content={richCopyCases[0].content} />)
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(recommended).toHaveBeenCalledTimes(1)
    await view.rerender(<MessageContent content={richCopyCases[0].nextContent} />)
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    await act(async () => { finishTimeout(1300); await firstTimeout })
    await act(async () => jest.advanceTimersByTime(1300))
    expect(view.queryByRole('button', { name: 'common.copy. common.copied' })).not.toBeNull()
    await act(async () => jest.advanceTimersByTime(4700))
    expect(view.getByRole('button', { name: 'common.copy' })).toBeTruthy()
  } finally {
    await act(async () => { finishTimeout(1300); await firstTimeout })
    recommended.mockRestore()
  }
})

it('rich-block copy does not schedule a late recommended timeout after unmount', async () => {
  let finishTimeout!: (timeout: number) => void
  const lookup = new Promise<number>(resolve => { finishTimeout = resolve })
  const recommended = jest.spyOn(AccessibilityInfo, 'getRecommendedTimeoutMillis').mockReturnValueOnce(lookup)
  const schedule = jest.spyOn(globalThis, 'setTimeout')
  jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
  try {
    const view = await render(<MessageContent content={richCopyCases[0].content} />)
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(recommended).toHaveBeenCalledTimes(1)
    await view.unmount()
    await act(async () => { finishTimeout(6000); await lookup })
    expect(schedule.mock.calls.filter(([, timeout]) => timeout === 6000)).toEqual([])
  } finally {
    await act(async () => { finishTimeout(6000); await lookup })
    recommended.mockRestore()
    schedule.mockRestore()
  }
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

it.each(richCopyCases)('rich-block Web $kind waits for another clipboard entry and can retry after settlement', async ({ content, copied }) => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const deferred = deferredClipboardWrite()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(deferred.promise).mockResolvedValue(true)
  let first = Promise.resolve(false)
  try {
    const view = await render(<MessageContent content={content} />)
    const copy = richCopyHandler(view)
    await act(() => { first = writeClipboardText('Another clipboard entry') })
    expect(view.getByRole('button', { name: 'common.copy' })).toBeDisabled()
    await act(() => { copy(); copy() })
    expect(write).toHaveBeenCalledTimes(1)
    expect(view.queryByRole('button', { name: 'common.copyFailed' })).toBeNull()
    expect(view.queryByRole('button', { name: 'common.copy. common.copied' })).toBeNull()
    await act(async () => { deferred.resolve(true); await first })
    expect(view.getByRole('button', { name: 'common.copy' })).not.toBeDisabled()
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(write.mock.calls).toEqual([['Another clipboard entry'], [copied]])
    expect(view.getByRole('button', { name: 'common.copy. common.copied' })).toBeTruthy()
  } finally {
    await act(async () => { deferred.resolve(true); await first })
    platform.restore()
  }
})

it.each(richCopyCases)('rich-block Web $kind holds shared ownership across repeated handlers, replacement and remount', async ({ content, copied, nextContent, nextCopied }) => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const deferred = deferredClipboardWrite()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(deferred.promise).mockResolvedValue(true)
  try {
    let view = await render(<MessageContent content={content} />)
    const copy = richCopyHandler(view)
    await act(() => { copy(); copy() })
    expect(write.mock.calls).toEqual([[copied]])
    expect(isWebClipboardWritePending()).toBe(true)
    expect(view.getByRole('button', { name: 'common.copy' })).toBeDisabled()
    expect(await writeClipboardText('A competing entry')).toBe(false)
    await view.rerender(<MessageContent content={nextContent} />)
    expect(view.getByRole('button', { name: 'common.copy' })).toBeDisabled()
    await view.unmount()
    view = await render(<MessageContent content={nextContent} />)
    expect(view.getByRole('button', { name: 'common.copy' })).toBeDisabled()
    await act(() => { copy() })
    expect(write).toHaveBeenCalledTimes(1)
    await act(async () => { deferred.resolve(true); await deferred.promise })
    expect(isWebClipboardWritePending()).toBe(false)
    expect(view.getByRole('button', { name: 'common.copy' })).not.toBeDisabled()
    expect(view.queryByRole('button', { name: 'common.copy. common.copied' })).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(write.mock.calls).toEqual([[copied], [nextCopied]])
    expect(view.getByRole('button', { name: 'common.copy. common.copied' })).toBeTruthy()
  } finally {
    await act(async () => { deferred.resolve(true); await deferred.promise })
    platform.restore()
  }
})

it.each(richCopyCases.flatMap(sample => [true, false].map(succeeded => ({ ...sample, succeeded }))))(
  'rich-block Web $kind discards a replaced source receipt (success: $succeeded)',
  async ({ content, copied, nextContent, nextCopied, succeeded }) => {
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    const deferred = deferredClipboardWrite()
    const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(deferred.promise).mockResolvedValue(true)
    try {
      const view = await render(<MessageContent content={content} />)
      const copy = richCopyHandler(view)
      await act(() => { copy() })
      await view.rerender(<MessageContent content={nextContent} />)
      await act(async () => { deferred.resolve(succeeded); await deferred.promise })
      expect(view.getByRole('button', { name: 'common.copy' })).not.toBeDisabled()
      expect(view.queryByRole('button', { name: 'common.copy. common.copied' })).toBeNull()
      expect(view.queryByRole('button', { name: 'common.copyFailed' })).toBeNull()
      await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
      expect(write.mock.calls).toEqual([[copied], [nextCopied]])
      expect(view.getByRole('button', { name: 'common.copy. common.copied' })).toBeTruthy()
    } finally {
      await act(async () => { deferred.resolve(true); await deferred.promise })
      platform.restore()
    }
  },
)

it.each([true, false])('rich-block Web settlement does not create feedback timers after unmount (success: %s)', async succeeded => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const deferred = deferredClipboardWrite()
  jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(deferred.promise)
  try {
    const view = await render(<MessageContent content={richCopyCases[0].content} />)
    const copy = richCopyHandler(view)
    await act(() => { copy() })
    await view.unmount()
    const schedule = jest.spyOn(globalThis, 'setTimeout')
    try {
      await act(async () => { deferred.resolve(succeeded); await deferred.promise })
      expect(schedule.mock.calls.filter(([, timeout]) => timeout === 1300)).toEqual([])
    } finally {
      schedule.mockRestore()
    }
  } finally {
    await act(async () => { deferred.resolve(true); await deferred.promise })
    platform.restore()
  }
})

it.each([
  { language: 'csv', original: 'name,value\r\n"Alpha, one",42\r\nBeta,99\r\n' },
  { language: 'tsv', original: 'name\tvalue\r\nAlpha\t42\r\nBeta\t99\r\n' },
])('rich-block $language copy retains the original delimited source', async ({ language, original }) => {
  jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
  const view = await render(<MessageContent content={`\`\`\`${language}\n${original}\`\`\``} />)
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith(original)
  expect(view.getByRole('button', { name: 'common.copy. common.copied' })).toBeTruthy()
})

describe.each([
  { label: 'LF', separator: '\n' },
  { label: 'CRLF', separator: '\r\n' },
  { label: 'CR', separator: '\r' },
])('$label delimited records', ({ separator }) => {
  it.each(['csv', 'tsv'])('renders every %s record and copies the original source', async language => {
    jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
    const delimiter = language === 'csv' ? ',' : '\t'
    const firstName = language === 'csv' ? '"Alpha, one"' : '"Alpha'
    const source = [['name', 'value'], [firstName, '42'], ['Beta', '99']]
      .map(row => row.join(delimiter)).join(separator) + separator
    const fence = '```'
    const view = await render(<MessageContent content={fence + language + '\n' + source + fence} />)
    for (const cell of ['name', 'value', language === 'csv' ? 'Alpha, one' : firstName, '42', 'Beta', '99']) {
      expect(view.getByText(cell, { normalizer: text => text })).toBeTruthy()
    }
    expect(view.queryByText(/^messageContent.truncatedTableRows/)).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(source)
  })

  it('keeps quoted CSV newlines, commas and escaped quotes in one cell', async () => {
    jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
    const note = `First "quoted", line${separator}${separator}Second line`
    const source = `name,note,value${separator}Alpha,"First ""quoted"", line${separator}${separator}Second line",42${separator}Beta,plain,99${separator}`
    const fence = '```'
    const view = await render(<MessageContent content={fence + 'csv\n' + source + fence} />)
    for (const cell of ['name', 'note', 'value', 'Alpha', note, '42', 'Beta', 'plain', '99']) {
      expect(view.getByText(cell, { normalizer: text => text }).props.children).toBe(cell)
    }
    expect(view.queryByText(/^messageContent.truncatedTableRows/)).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(source)
  })

  it('limits the preview by CSV records while copying every original record', async () => {
    jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
    const records = Array.from({ length: 81 }, (_, index) => `row${index},"note${index}${separator}continued"`)
    const source = ['name,note', '', ...records, ''].join(separator)
    const fence = '```'
    const view = await render(<MessageContent content={fence + 'csv\n' + source + fence} />)
    expect(view.getByText('row78')).toBeTruthy()
    expect(view.getByText(`note78${separator}continued`, { normalizer: text => text })).toBeTruthy()
    expect(view.queryByText('row79')).toBeNull()
    expect(view.queryByText('row80')).toBeNull()
    expect(view.getByText('messageContent.truncatedTableRows:2')).toBeTruthy()
    await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
    expect(Clipboard.setStringAsync).toHaveBeenCalledWith(source)
  })

  it.each([79, 80, 81])('skips empty CSV records on both sides of the %s-record boundary', async count => {
    const records = Array.from({ length: count - 1 }, (_, index) => `item-${index},value`)
    records.splice(78, 0, ',,', '"",""', '   ')
    const source = ['', ',,', '"",""', 'name,value', ...records, ',,', '"",""', ''].join(separator)
    const fence = '```'
    const view = await render(<MessageContent content={fence + 'csv\n' + source + fence} />)
    expect(view.getAllByText(/^item-\d+$/)).toHaveLength(Math.min(count, 80) - 1)
    if (count > 80) expect(view.getByText('messageContent.truncatedTableRows:1')).toBeTruthy()
    else expect(view.queryByText(/^messageContent.truncatedTableRows/)).toBeNull()
  })
})

it.each(['csv', 'tsv'])('renders mixed record separators in %s without changing empty fields or copied text', async language => {
  jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
  const delimiter = language === 'csv' ? ',' : '\t'
  const source = ['name', 'note', 'value'].join(delimiter) + '\r'
    + ['Alpha', '', '42'].join(delimiter) + '\r\n'
    + ['', 'Beta', '99'].join(delimiter) + '\n'
    + ['Gamma', 'plain', ''].join(delimiter) + '\r'
  const fence = '```'
  const view = await render(<MessageContent content={fence + language + '\n' + source + fence} />)
  for (const cell of ['name', 'note', 'value', 'Alpha', '42', 'Beta', '99', 'Gamma', 'plain']) {
    expect(view.getByText(cell)).toBeTruthy()
  }
  expect(view.getAllByText(' ', { normalizer: text => text })).toHaveLength(3)
  expect(view.queryByText(/^messageContent.truncatedTableRows/)).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith(source)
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
