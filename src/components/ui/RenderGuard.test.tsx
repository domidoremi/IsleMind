import { act, fireEvent, render } from '@testing-library/react-native'
import * as Clipboard from 'expo-clipboard'
import { Platform } from 'react-native'
import { isWebClipboardWritePending, writeClipboardText } from '@/platform/native/clipboard'
import { RenderGuard } from './RenderGuard'
import { getColors } from '@/theme/colors'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
let mockFamily: CanonicalThemeId = 'minimal'
let mockMode: 'light' | 'dark' = 'light'
jest.mock('@/services/runtimeHealthLog', () => ({ logRenderError: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({
  colors: require('@/theme/colors').getColors(mockMode, mockFamily), canonicalThemeId: mockFamily, mode: mockMode,
}) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: { strong: 1 } }))
jest.mock('@/components/ui/isle', () => {
  const { View: MockView, Pressable: MockPressable, Text: MockText } = require('react-native')
  return {
    IslePanel: ({ children }: any) => <MockView>{children}</MockView>,
    IsleButton: ({ label, busy = false, disabled = false, ...props }: any) => <MockPressable accessibilityRole="button" accessibilityLabel={label}
      disabled={disabled || busy} accessibilityState={{ busy, disabled: disabled || busy }} {...props}><MockText>{label}</MockText></MockPressable>,
  }
})

function BrokenContent(): never { throw new Error('fixture render failure') }
function fallback(text = 'Original source') {
  return <RenderGuard fallbackText={text}><BrokenContent /></RenderGuard>
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(Clipboard.setStringAsync).mockReset()
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
  jest.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

it.each(CANONICAL_THEME_IDS.flatMap(family => (['light', 'dark'] as const).map(mode => ({ family, mode }))))(
  'uses semantic error typography for $family/$mode', async ({ family, mode }) => {
    mockFamily = family; mockMode = mode
    const screen = await render(fallback())
    const typography = getColors(mode, family).design!.semantic.typography
    expect(screen.getByText('renderGuard.contentrenderGuard.titleSuffix')).toHaveStyle(typography.label)
    expect(screen.getByText('renderGuard.description')).toHaveStyle(typography.body)
    await screen.unmount()
  },
)

it.each(['success', 'false', 'reject'] as const)('shows only a verified fallback copy outcome: %s', async outcome => {
  if (outcome === 'reject') jest.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error('clipboard denied'))
  else jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(outcome === 'success')
  const screen = await render(fallback())
  await fireEvent.press(screen.getByTestId('render-guard-copy'))
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith('Original source')
  if (outcome === 'success') expect(screen.getByRole('button', { name: 'common.copied' })).toBeTruthy()
  else {
    expect(screen.getByText('common.copyFailed')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'common.copied' })).toBeNull()
  }
})

it('locks a pending copy and does not confirm it after the raw source changes', async () => {
  let finish!: (copied: boolean) => void
  jest.mocked(Clipboard.setStringAsync).mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve }))
  const screen = await render(fallback())
  await fireEvent.press(screen.getByTestId('render-guard-copy'))
  await fireEvent.press(screen.getByTestId('render-guard-copy'))
  expect(screen.getByTestId('render-guard-copy')).toBeDisabled()
  expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
  await screen.rerender(fallback('New original source'))
  await act(async () => { finish(true) })
  expect(screen.queryByRole('button', { name: 'common.copied' })).toBeNull()
  expect(screen.getByTestId('render-guard-copy')).not.toBeDisabled()
})

it('does not offer a copy action for a whitespace-only raw source', async () => {
  const screen = await render(fallback('   '))
  expect(screen.queryByTestId('render-guard-copy')).toBeNull()
})

function deferredClipboardWrite() {
  let resolve!: (value: boolean) => void
  const promise = new Promise<boolean>(settle => { resolve = settle })
  return { promise, resolve }
}

function copyHandler(screen: Awaited<ReturnType<typeof render>>, index = 0): () => void {
  // Retain the actual callback so a disabled Pressable cannot hide a missing guard.
  let fiber = screen.getAllByTestId('render-guard-copy')[index].unstable_fiber
  while (fiber) {
    const onPress = fiber.memoizedProps?.onPress
    if (typeof onPress === 'function') return onPress
    fiber = fiber.return
  }
  throw new Error('Missing raw-source copy handler')
}

it.each([false, true])('rejects a retained raw-source copy after content changes (return to first: %s)', async returnToFirst => {
  jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
  const screen = await render(fallback())
  const retained = copyHandler(screen)
  await screen.rerender(fallback('Replacement source'))
  if (returnToFirst) await screen.rerender(fallback())

  await act(() => retained())
  expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: 'common.copied' })).toBeNull()
  expect(screen.queryByText('common.copyFailed')).toBeNull()
  expect(screen.getByTestId('render-guard-copy')).not.toBeDisabled()

  await fireEvent.press(screen.getByTestId('render-guard-copy'))
  expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith(returnToFirst ? 'Original source' : 'Replacement source')
  expect(screen.getByRole('button', { name: 'common.copied' })).toBeTruthy()
})

it('silently waits for an external Web clipboard write and accepts a fresh copy afterward', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferredClipboardWrite()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(pending.promise).mockResolvedValue(true)
  const screen = await render(fallback())
  const oldHandler = copyHandler(screen)
  let external: Promise<boolean> | undefined
  try {
    await act(() => { external = writeClipboardText('Other source') })
    expect(screen.getByTestId('render-guard-copy')).toBeDisabled()
    expect(screen.getByTestId('render-guard-copy').props.accessibilityState.busy).toBe(true)
    await act(() => { oldHandler() })
    expect(write).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('common.copyFailed')).toBeNull()
    expect(screen.queryByRole('button', { name: 'common.copied' })).toBeNull()
    await act(async () => { pending.resolve(true); await external })
    expect(screen.getByTestId('render-guard-copy')).not.toBeDisabled()
    expect(screen.getByTestId('render-guard-copy').props.accessibilityState.busy).toBe(false)
    await fireEvent.press(screen.getByTestId('render-guard-copy'))
    expect(write.mock.calls).toEqual([['Other source'], ['Original source']])
    expect(screen.getByRole('button', { name: 'common.copied' })).toBeTruthy()
  } finally {
    await act(async () => { pending.resolve(true); await external })
    await screen.unmount()
  }
})

it('shares the Web clipboard lock between simultaneous raw-source copy handlers', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferredClipboardWrite()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(pending.promise).mockResolvedValue(true)
  const screen = await render(<>{fallback('First source')}{fallback('Second source')}</>)
  const first = copyHandler(screen), second = copyHandler(screen, 1)
  try {
    await act(() => { first(); second() })
    expect(write.mock.calls).toEqual([['First source']])
    expect(isWebClipboardWritePending()).toBe(true)
    expect(screen.getAllByTestId('render-guard-copy').every(button => button.props.accessibilityState.busy)).toBe(true)
    expect(screen.queryByText('common.copyFailed')).toBeNull()
    await act(async () => { pending.resolve(true) })
    expect(isWebClipboardWritePending()).toBe(false)
    await fireEvent.press(screen.getAllByTestId('render-guard-copy')[1])
    expect(write.mock.calls).toEqual([['First source'], ['Second source']])
  } finally {
    await act(async () => { pending.resolve(true) })
    await screen.unmount()
  }
})

it('retains the Web clipboard lock when the raw source changes before copying settles', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferredClipboardWrite()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(pending.promise).mockResolvedValue(true)
  const screen = await render(fallback())
  try {
    await fireEvent.press(screen.getByTestId('render-guard-copy'))
    await screen.rerender(fallback('Replacement source'))
    expect(screen.getByTestId('render-guard-copy')).toBeDisabled()
    expect(isWebClipboardWritePending()).toBe(true)
    await act(() => { copyHandler(screen)() })
    expect(write).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('common.copyFailed')).toBeNull()
    await act(async () => { pending.resolve(true) })
    expect(screen.queryByRole('button', { name: 'common.copied' })).toBeNull()
    expect(screen.getByTestId('render-guard-copy')).not.toBeDisabled()
    await fireEvent.press(screen.getByTestId('render-guard-copy'))
    expect(write.mock.calls).toEqual([['Original source'], ['Replacement source']])
  } finally {
    await act(async () => { pending.resolve(true) })
    await screen.unmount()
  }
})

it('retains the Web clipboard lock after the original fallback unmounts', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferredClipboardWrite()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(pending.promise).mockResolvedValue(true)
  const original = await render(fallback())
  let replacement: Awaited<ReturnType<typeof render>> | undefined
  try {
    const oldHandler = copyHandler(original)
    await fireEvent.press(original.getByTestId('render-guard-copy'))
    await original.unmount()
    replacement = await render(fallback('After navigation'))
    expect(replacement.getByTestId('render-guard-copy')).toBeDisabled()
    expect(replacement.getByTestId('render-guard-copy').props.accessibilityState.busy).toBe(true)
    await act(() => { oldHandler(); copyHandler(replacement!)() })
    expect(write).toHaveBeenCalledTimes(1)
    await act(async () => { pending.resolve(true) })
    expect(replacement.queryByRole('button', { name: 'common.copied' })).toBeNull()
    expect(replacement.getByTestId('render-guard-copy')).not.toBeDisabled()
    await fireEvent.press(replacement.getByTestId('render-guard-copy'))
    expect(write.mock.calls).toEqual([['Original source'], ['After navigation']])
  } finally {
    await act(async () => { pending.resolve(true) })
    await original.unmount()
    await replacement?.unmount()
  }
})

it.each(['false', 'reject', 'throw'] as const)('releases a failed Web raw-source copy and permits retry: %s', async outcome => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const write = jest.mocked(Clipboard.setStringAsync)
  if (outcome === 'throw') write.mockImplementationOnce(() => { throw new Error('clipboard unavailable') })
  else if (outcome === 'reject') write.mockRejectedValueOnce(new Error('clipboard unavailable'))
  else write.mockResolvedValueOnce(false)
  write.mockResolvedValueOnce(true)
  const screen = await render(fallback())
  try {
    await fireEvent.press(screen.getByTestId('render-guard-copy'))
    expect(isWebClipboardWritePending()).toBe(false)
    expect(screen.getByText('common.copyFailed')).toBeTruthy()
    expect(screen.getByTestId('render-guard-copy')).not.toBeDisabled()
    await fireEvent.press(screen.getByTestId('render-guard-copy'))
    expect(write.mock.calls).toEqual([['Original source'], ['Original source']])
    expect(screen.getByRole('button', { name: 'common.copied' })).toBeTruthy()
    expect(screen.queryByText('common.copyFailed')).toBeNull()
  } finally { await screen.unmount() }
})

it.each(['android', 'ios'] as const)('preserves independent native raw-source copying on %s', async runtime => {
  jest.replaceProperty(Platform, 'OS', runtime)
  const pending = deferredClipboardWrite()
  const write = jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(true)
  const external = writeClipboardText('Native copy elsewhere')
  const screen = await render(fallback())
  try {
    expect(isWebClipboardWritePending()).toBe(false)
    expect(screen.getByTestId('render-guard-copy')).not.toBeDisabled()
    expect(screen.getByTestId('render-guard-copy').props.accessibilityState.busy).toBe(false)
    await fireEvent.press(screen.getByTestId('render-guard-copy'))
    expect(write.mock.calls).toEqual([['Native copy elsewhere'], ['Original source']])
    expect(screen.getByRole('button', { name: 'common.copied' })).toBeTruthy()
  } finally {
    await act(async () => { pending.resolve(true); await external })
    await screen.unmount()
  }
})
