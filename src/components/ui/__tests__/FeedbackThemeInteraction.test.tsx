import { StrictMode, useState, type ReactElement, type ReactNode } from 'react'
import { act, fireEvent, render, within } from '@testing-library/react-native'
import { StyleSheet, Text, TextInput } from 'react-native'
import { AppStatusSurface } from '../AppStatusSurface'
import { PageFeedbackBoundary, PageFeedbackIndicator, PageFeedbackRegion } from '../PageFeedback'
import { IsleDialogProvider, useIsleDialog, type IsleDialogApi } from '../isle/Dialog'
import { IslePressable } from '../isle/Pressable'
import { IsleThemeProvider } from '../isle/IsleThemeProvider'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'

let mockFamily: CanonicalThemeId = 'minimal'
let mockMode: 'light' | 'dark' = 'light'
let mockMotion = 'full'
let api: IsleDialogApi

jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors(mockMode, mockFamily)
  return { colors, design: colors.design, canonicalThemeId: mockFamily, mode: mockMode,
    isDark: mockMode === 'dark', isLiquidGlass: mockFamily === 'liquid-glass' }
} }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => mockMotion }))
jest.mock('@/hooks/useTransparencyPreference', () => ({ useTransparencyPreference: () => true }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { createAnimatedComponent: (component: unknown) => component },
  useSharedValue: (value: number) => require('react').useRef({ value }).current,
  useAnimatedStyle: (worklet: () => unknown) => worklet(),
  withTiming: (value: number) => value,
  withSpring: (value: number) => value,
  cancelAnimation: jest.fn(),
  Easing: { out: () => undefined, inOut: () => undefined, bezier: () => undefined },
}))

function Capture() { api = useIsleDialog(); return null }
function Draft() {
  const [draft, setDraft] = useState('Unsent draft')
  return <TextInput testID="feedback-draft" value={draft} onChangeText={setDraft} selection={{ start: 3, end: 7 }} />
}
function Frame({ children }: { children: ReactNode }) {
  return <IsleThemeProvider>
    <IslePressable testID="theme-reference" accessibilityLabel="Reference"><Text>Reference</Text></IslePressable>
    <Draft />
    {children}
  </IsleThemeProvider>
}

type Screen = Awaited<ReturnType<typeof render>>
type Target = () => ReturnType<Screen['getByRole']>

async function verifyInteraction(screen: Screen, tree: () => ReactElement, target: Target) {
  const reference = () => screen.getByTestId('theme-reference')
  const compare = () => {
    const expected = StyleSheet.flatten(reference().props.style)
    expect(target()).toHaveStyle({ transform: expected.transform, opacity: expected.opacity })
  }
  for (const motion of ['full', 'reduced', 'none']) {
    mockMotion = motion
    await screen.rerender(tree())
    for (const gesture of ['hoverIn', 'focus', 'pressIn']) {
      await fireEvent(reference(), gesture)
      await fireEvent(target(), gesture)
      await screen.rerender(tree())
      compare()
    }
    const referenceStyle = StyleSheet.flatten(reference().props.style)
    if (motion === 'full') expect(referenceStyle.transform[0].scale).toBeLessThan(1)
    else expect(target()).toHaveStyle({ transform: [{ scale: 1 }] })
    if (motion === 'none') expect(target()).toHaveStyle({ opacity: 1 })
    for (const gesture of ['pressOut', 'blur', 'hoverOut']) {
      await fireEvent(reference(), gesture)
      await fireEvent(target(), gesture)
    }
    await screen.rerender(tree())
    compare()
    expect(target()).toHaveStyle({ transform: [{ scale: 1 }], opacity: 1 })
  }
}

async function retainDraft(screen: Screen, tree: () => ReactElement, check: () => void) {
  const draft = screen.getByTestId('feedback-draft')
  await fireEvent.changeText(draft, 'Keep this edited draft')
  mockMode = mockMode === 'light' ? 'dark' : 'light'
  await screen.rerender(tree())
  expect(screen.getByTestId('feedback-draft')).toBe(draft)
  expect(draft.props.value).toBe('Keep this edited draft')
  expect(draft.props.selection).toEqual({ start: 3, end: 7 })
  check()
}

beforeEach(() => { mockMotion = 'full' })
const appearances = CANONICAL_THEME_IDS.flatMap(family => (['light', 'dark'] as const).map(mode => ({ family, mode })))

it.each(appearances)('follows $family $mode interaction and motion in status actions, dismiss and navigation', async ({ family, mode }) => {
  mockFamily = family; mockMode = mode
  const action = jest.fn(), dismiss = jest.fn(), navigate = jest.fn()
  const tree = () => <Frame><AppStatusSurface title="Recovery" message="Check connection" actionLabel="Retry status"
    onAction={action} dismissLabel="Dismiss status" onDismiss={dismiss} onPress={navigate} /></Frame>
  const screen = await render(tree())
  const targets = [
    () => screen.getByRole('button', { name: 'Retry status' }),
    () => screen.getByRole('button', { name: 'Dismiss status' }),
    () => screen.getByRole('button', { name: 'Recovery. Check connection' }),
  ]
  for (const target of targets) await verifyInteraction(screen, tree, target)
  expect(action).not.toHaveBeenCalled(); expect(dismiss).not.toHaveBeenCalled(); expect(navigate).not.toHaveBeenCalled()
  await retainDraft(screen, tree, () => expect(screen.getByText('Check connection')).toBeTruthy())
  for (const target of targets) await fireEvent.press(target())
  expect(action).toHaveBeenCalledTimes(1); expect(dismiss).toHaveBeenCalledTimes(1); expect(navigate).toHaveBeenCalledTimes(1)
  await screen.unmount()
})

it.each(appearances)('follows $family $mode interaction in queued page feedback without losing its action', async ({ family, mode }) => {
  mockFamily = family; mockMode = mode
  const action = jest.fn(), dismiss = jest.fn()
  const tree = () => <Frame><IsleDialogProvider><PageFeedbackBoundary scopeKey="page"><Capture />
    <PageFeedbackRegion />
  </PageFeedbackBoundary></IsleDialogProvider></Frame>
  const screen = await render(tree())
  await act(() => {
    api.toast({ title: 'Needs retry', tone: 'error', actionLabel: 'Retry page', onAction: action, onDismiss: dismiss })
    api.toast({ title: 'Second result', tone: 'warning' })
  })
  const retry = () => screen.getByRole('button', { name: 'Retry page' })
  const close = () => screen.getByRole('button', { name: 'common.close' })
  await verifyInteraction(screen, tree, retry)
  await verifyInteraction(screen, tree, close)
  await retainDraft(screen, tree, () => expect(screen.getByText('Needs retry')).toBeTruthy())
  expect(action).not.toHaveBeenCalled(); expect(dismiss).not.toHaveBeenCalled()
  await fireEvent.press(retry())
  expect(action).toHaveBeenCalledTimes(1); expect(dismiss).toHaveBeenCalledTimes(1)
  expect(screen.getByText('Second result')).toBeTruthy()
  await fireEvent.press(close())
  expect(screen.queryByTestId('page-action-feedback')).toBeNull()
  await screen.unmount()
})

it.each(appearances)('follows $family $mode interaction in the success indicator and removes its action after dismissal', async ({ family, mode }) => {
  mockFamily = family; mockMode = mode
  const dismiss = jest.fn()
  const tree = () => <Frame><IsleDialogProvider><PageFeedbackBoundary><Capture /><PageFeedbackIndicator /></PageFeedbackBoundary></IsleDialogProvider></Frame>
  const screen = await render(tree())
  await act(() => api.toast({ title: 'Saved receipt', tone: 'success', durationMs: 0, onDismiss: dismiss }))
  const indicator = () => screen.getByRole('button', { name: 'Saved receipt' })
  await verifyInteraction(screen, tree, indicator)
  await retainDraft(screen, tree, () => expect(indicator()).not.toBeDisabled())
  await fireEvent.press(indicator())
  expect(dismiss).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('button', { name: 'Saved receipt' })).toBeNull()
  const idle = within(screen.getByTestId('page-feedback-indicator'))
  expect(idle.queryAllByRole('button', { includeHiddenElements: true })).toHaveLength(0)
  expect(idle.queryByLabelText('Saved receipt', { includeHiddenElements: true })).toBeNull()
  await screen.unmount()
})

it.each(appearances)('follows $family $mode interaction in persistent banner actions and dismisses once', async ({ family, mode }) => {
  mockFamily = family; mockMode = mode
  const action = jest.fn(), dismiss = jest.fn()
  const tree = () => <Frame><IsleDialogProvider><Capture /></IsleDialogProvider></Frame>
  const screen = await render(tree())
  await act(() => api.banner({ id: 'retry', title: 'Banner needs retry', actionLabel: 'Retry banner', onAction: action, onDismiss: dismiss }))
  const retry = () => screen.getByRole('button', { name: 'Retry banner' })
  const close = () => screen.getByRole('button', { name: 'common.close' })
  await verifyInteraction(screen, tree, retry)
  await verifyInteraction(screen, tree, close)
  await retainDraft(screen, tree, () => expect(screen.getByText('Banner needs retry')).toBeTruthy())
  expect(action).not.toHaveBeenCalled(); expect(dismiss).not.toHaveBeenCalled()
  await fireEvent.press(retry())
  expect(action).toHaveBeenCalledTimes(1); expect(dismiss).not.toHaveBeenCalled()
  expect(screen.queryByText('Banner needs retry')).toBeNull()
  await act(() => api.banner({ title: 'Another banner', onDismiss: dismiss }))
  await fireEvent.press(close())
  expect(action).toHaveBeenCalledTimes(1); expect(dismiss).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('Another banner')).toBeNull()
  await screen.unmount()
})

it.each(['Cancel download', 'common.close'])('ignores a late %s press after the update banner was replaced', async name => {
  const cancel = jest.fn(), dismiss = jest.fn(), review = jest.fn()
  const screen = await render(<Frame><IsleDialogProvider><Capture /></IsleDialogProvider></Frame>)
  await act(() => api.banner({ id: 'update', title: 'Downloading', actionLabel: 'Cancel download', onAction: cancel, onDismiss: dismiss }))
  const button = screen.getByRole('button', { name })
  await act(async () => {
    api.banner({ id: 'update', title: 'Ready', actionLabel: 'Review', onAction: review })
    await fireEvent.press(button)
  })
  expect(cancel).not.toHaveBeenCalled()
  expect(dismiss).not.toHaveBeenCalled()
  expect(review).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'Review' }))
  expect(review).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('Ready')).toBeNull()
  await screen.unmount()
})

it('keeps the new banner when an action immediately replaces the current one', async () => {
  const screen = await render(<Frame><IsleDialogProvider><Capture /></IsleDialogProvider></Frame>)
  await act(() => api.banner({ id: 'update', title: 'Download failed', actionLabel: 'Retry download',
    onAction: () => api.banner({ id: 'update', title: 'Retrying' }),
  }))
  await fireEvent.press(screen.getByRole('button', { name: 'Retry download' }))
  expect(screen.getByText('Retrying')).toBeTruthy()
  expect(screen.queryByText('Download failed')).toBeNull()
  await screen.unmount()
})

it('ignores a late global toast action after its replacement was published', async () => {
  const previous = jest.fn(), current = jest.fn(), dismiss = jest.fn()
  const screen = await render(<Frame><IsleDialogProvider><Capture /></IsleDialogProvider></Frame>)
  try {
    await act(() => api.toast({ title: 'Download failed', replaceKey: 'download', durationMs: 0,
      actionLabel: 'Retry toast', onAction: previous, onDismiss: dismiss }))
    const button = screen.getByRole('button', { name: 'Retry toast' })
    await act(async () => {
      api.toast({ title: 'Download ready', replaceKey: 'download', durationMs: 0, actionLabel: 'Review toast', onAction: current })
      await fireEvent.press(button)
    })
    expect(previous).not.toHaveBeenCalled()
    expect(current).not.toHaveBeenCalled()
    expect(dismiss).not.toHaveBeenCalled()
    expect(screen.getByText('Download ready')).toBeTruthy()
    await fireEvent.press(screen.getByRole('button', { name: 'Review toast' }))
    expect(current).toHaveBeenCalledTimes(1)
  } finally {
    await screen.unmount()
  }
})

it('runs a global toast action once on a double press and keeps the result it publishes', async () => {
  const screen = await render(<Frame><IsleDialogProvider><Capture /></IsleDialogProvider></Frame>)
  const action = jest.fn(() => api.toast({ title: 'Restored', durationMs: 0 }))
  const dismiss = jest.fn()
  try {
    await act(() => api.toast({ title: 'Deleted', durationMs: 0, actionLabel: 'Undo toast', onAction: action, onDismiss: dismiss }))
    const button = screen.getByRole('button', { name: 'Undo toast' })
    await act(async () => {
      await fireEvent.press(button)
      await fireEvent.press(button)
    })
    expect(action).toHaveBeenCalledTimes(1)
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Restored')).toBeTruthy()
    expect(screen.queryByText('Deleted')).toBeNull()
  } finally {
    await screen.unmount()
  }
})

it('settles a global toast dismissal once in Strict Mode and preserves the next receipt', async () => {
  const dismiss = jest.fn()
  const screen = await render(<StrictMode><Frame><IsleDialogProvider><Capture /></IsleDialogProvider></Frame></StrictMode>)
  try {
    await act(() => {
      api.toast({ title: 'First receipt', durationMs: 0, onDismiss: dismiss })
      api.toast({ title: 'Next receipt', durationMs: 0 })
    })
    await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Next receipt')).toBeTruthy()
    expect(screen.queryByText('First receipt')).toBeNull()
  } finally {
    await screen.unmount()
  }
})

it('keeps a new global toast published by its dismissal callback', async () => {
  const screen = await render(<Frame><IsleDialogProvider><Capture /></IsleDialogProvider></Frame>)
  const dismiss = jest.fn(() => api.toast({ title: 'New receipt', replaceKey: 'operation', durationMs: 0 }))
  try {
    await act(() => api.toast({ title: 'Old receipt', replaceKey: 'operation', durationMs: 0, onDismiss: dismiss }))
    await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(screen.getByText('New receipt')).toBeTruthy()
    expect(screen.queryByText('Old receipt')).toBeNull()
    await fireEvent.press(screen.getByRole('button', { name: 'common.close' }))
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('New receipt')).toBeNull()
  } finally {
    await screen.unmount()
  }
})
