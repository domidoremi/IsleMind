import { act, fireEvent, render } from '@testing-library/react-native'
import { Platform, Pressable, StyleSheet, Text, type ModalProps } from 'react-native'
import { useState } from 'react'

import { getColors } from '@/theme/colors'
import { IsleDialogProvider, useIsleDialog } from '../isle/Dialog'
import { IsleThemeProvider } from '../isle/IsleThemeProvider'
import { useSettingsLifetime } from '@/components/settings/SettingsEditBoundary'
import { ApkAutomaticDownloadConsent } from '@/components/updates/ApkAutomaticDownloadConsent'

let mockMotion = 'none'
let mockTheme = 'minimal'

jest.mock('expo-router', () => ({ useNavigation: () => ({ dispatch: jest.fn() }) }))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => {
    const colors = require('@/theme/colors').getColors('light', mockTheme)
    return { colors, design: colors.design, canonicalThemeId: mockTheme, isLiquidGlass: mockTheme === 'liquid-glass' }
  },
}))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => mockMotion }))
jest.mock('@/hooks/useTransparencyPreference', () => ({ useTransparencyPreference: () => false }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('react-native/Libraries/Modal/Modal', () => {
  const { Platform, View } = require('react-native')
  const NativeModal = jest.requireActual('react-native/Libraries/Modal/Modal').default
  return { __esModule: true, default: (props: ModalProps) => Platform.OS === 'web'
    ? <View accessible role="dialog" aria-modal accessibilityLabel={props.accessibilityLabel}>{props.children}</View>
    : <NativeModal {...props} /> }
})

beforeEach(() => { mockMotion = 'none'; mockTheme = 'minimal' })

function Trigger() {
  const dialog = useIsleDialog()
  return <Pressable accessibilityRole="button" accessibilityLabel="Report export failure" onPress={() => dialog.toast({ title: 'Export failed', message: 'Clipboard unavailable', tone: 'amber' })}><Text>Report</Text></Pressable>
}

it('keeps the minimal toast’s actual panel surface opaque over underlying Chat content', async () => {
  const view = await render(<IsleDialogProvider><Trigger /></IsleDialogProvider>)
  await fireEvent.press(view.getByRole('button', { name: 'Report export failure' }))
  const panel = view.getByTestId('theme-toast-minimal').parent
  expect(StyleSheet.flatten(panel?.props.style).backgroundColor).toBe(getColors('light', 'minimal').ui.semantic.surface.base)
  await view.unmount()
})

it('dismisses only the cancelled pending confirmation and settles it false', async () => {
  const controller = new AbortController()
  let outcome: Promise<boolean> | undefined
  function ConfirmTrigger() {
    const dialog = useIsleDialog()
    return <Pressable accessibilityRole="button" accessibilityLabel="Ask fallback" onPress={() => {
      outcome = dialog.confirm({ title: 'Use another provider?', signal: controller.signal })
    }}><Text>Ask</Text></Pressable>
  }
  const view = await render(<IsleDialogProvider><ConfirmTrigger /></IsleDialogProvider>)
  await fireEvent.press(view.getByRole('button', { name: 'Ask fallback' }))
  expect(view.getByText('Use another provider?')).toBeTruthy()
  await act(async () => controller.abort())
  expect(await outcome).toBe(false)
  expect(view.queryByText('Use another provider?')).toBeNull()
  await view.unmount()
})

it.each([
  ['minimal', 'ios'],
  ['monet', 'ios'],
  ['material', 'ios'],
  ['liquid-glass', 'ios'],
  ['animal-island-ui', 'ios'],
  ['animal-island-ui', 'web'],
] as const)('%s %s ignores a queued activation from a cancelled confirmation', async (theme, os) => {
  mockTheme = theme
  const platform = jest.replaceProperty(Platform, 'OS', os)
  const controller = new AbortController()
  const confirmFirst = jest.fn()
  const confirmNext = jest.fn()
  const settledNext = jest.fn()
  let api!: ReturnType<typeof useIsleDialog>
  let first!: Promise<boolean>
  let next!: Promise<boolean>
  function Capture() { api = useIsleDialog(); return null }
  const view = await render(<IsleThemeProvider><IsleDialogProvider><Capture /></IsleDialogProvider></IsleThemeProvider>)
  try {
    await act(() => {
      first = api.confirm({ title: 'Use the first connection?', confirmLabel: 'Use first', signal: controller.signal, onConfirm: confirmFirst })
      next = api.confirm({ title: 'Use the next connection?', confirmLabel: 'Use next', onConfirm: confirmNext })
      void next.then(settledNext)
    })
    const activateFirst = view.getByRole('button', { name: 'Use first' }).props.onClick
    await act(() => {
      controller.abort()
      // The abort changed the queue but React has not yet replaced the button.
      activateFirst({ nativeEvent: {} })
    })
    expect(await first).toBe(false)
    expect(confirmFirst).not.toHaveBeenCalled()
    expect(confirmNext).not.toHaveBeenCalled()
    expect(settledNext).not.toHaveBeenCalled()
    expect(view.getByText('Use the next connection?')).toBeTruthy()

    await fireEvent.press(view.getByText('Use next'))
    expect(await next).toBe(true)
    expect(confirmNext).toHaveBeenCalledTimes(1)
    expect(settledNext).toHaveBeenCalledTimes(1)
  } finally {
    await view.unmount()
    platform.restore()
  }
})

it('keeps changes made to the dialog queue by the synchronous confirmation receipt', async () => {
  const retired = new AbortController()
  let api!: ReturnType<typeof useIsleDialog>
  let first!: Promise<boolean>
  let next!: Promise<boolean>
  const receipt = jest.fn(() => {
    retired.abort()
    api.notice({ title: 'Confirmation recorded' })
  })
  function Capture() { api = useIsleDialog(); return null }
  const view = await render(<IsleDialogProvider><Capture /></IsleDialogProvider>)
  try {
    await act(() => {
      first = api.confirm({ title: 'Apply change?', onConfirm: receipt })
      next = api.confirm({ title: 'Retired follow-up?', signal: retired.signal })
    })
    await fireEvent.press(view.getByText('common.confirm'))
    expect(await first).toBe(true)
    expect(await next).toBe(false)
    expect(receipt).toHaveBeenCalledTimes(1)
    expect(view.queryByText('Retired follow-up?')).toBeNull()
    expect(view.getByText('Confirmation recorded')).toBeTruthy()
  } finally {
    await view.unmount()
  }
})

it.each(['minimal', 'monet', 'material', 'liquid-glass', 'animal-island-ui'])('%s retires only a completed operation notice and preserves the next dialog', async theme => {
  mockTheme = theme
  const controller = new AbortController(); let api!: ReturnType<typeof useIsleDialog>
  function Capture() { api = useIsleDialog(); return null }
  const view = await render(<IsleThemeProvider><IsleDialogProvider><Capture /></IsleDialogProvider></IsleThemeProvider>)
  await act(() => {
    api.notice({ title: 'Starting task', signal: controller.signal })
    api.notice({ title: 'Unrelated result' })
  })
  expect(view.getByText('Starting task')).toBeTruthy()
  await act(() => controller.abort())
  expect(view.queryByText('Starting task')).toBeNull()
  expect(view.getByText('Unrelated result')).toBeTruthy()
  await view.unmount()
})

it('never shows an already retired notice or lets a closed notice cancel a later result', async () => {
  const retired = new AbortController(), closed = new AbortController(); retired.abort()
  let api!: ReturnType<typeof useIsleDialog>
  function Capture() { api = useIsleDialog(); return null }
  const view = await render(<IsleDialogProvider><Capture /></IsleDialogProvider>)
  await act(() => api.notice({ title: 'Already ended', signal: retired.signal }))
  expect(view.queryByText('Already ended')).toBeNull()
  await act(() => api.notice({ title: 'Dismiss this notice', actionLabel: 'Keep waiting', signal: closed.signal }))
  await fireEvent.press(view.getByText('Keep waiting'))
  await act(() => api.notice({ title: 'Later result' }))
  await act(() => closed.abort())
  expect(view.getByText('Later result')).toBeTruthy()
  await view.unmount()
})

it('keeps the Animal Island dialog title in the app theme font and cancellation usable', async () => {
  mockTheme = 'animal-island-ui'
  let outcome: Promise<boolean> | undefined
  function ConfirmTrigger() {
    const dialog = useIsleDialog()
    return <Pressable accessibilityLabel="Ask" onPress={() => {
      outcome = dialog.confirm({ title: 'Island confirmation' })
    }} />
  }
  const screen = await render(<IsleThemeProvider><IsleDialogProvider><ConfirmTrigger /></IsleDialogProvider></IsleThemeProvider>)
  await fireEvent.press(screen.getByLabelText('Ask'))
  expect(screen.getByText('Island confirmation')).toHaveStyle({ fontFamily: 'LXGWWenKai' })
  await fireEvent.press(screen.getByText('common.cancel'))
  expect(await outcome).toBe(false)
  expect(screen.queryByText('Island confirmation')).toBeNull()
})

it('names only the web confirmation modal host and keeps its pointer mask out of focus navigation', async () => {
  mockTheme = 'animal-island-ui'
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const onConfirm = jest.fn()
  let outcome: Promise<boolean> | undefined
  function ConfirmTrigger() {
    const dialog = useIsleDialog()
    return <Pressable accessibilityRole="button" accessibilityLabel="Open confirmation" onPress={() => {
      outcome = dialog.confirm({ title: 'Island confirmation', onConfirm })
    }} />
  }
  try {
    const screen = await render(<IsleThemeProvider><IsleDialogProvider><ConfirmTrigger /></IsleDialogProvider></IsleThemeProvider>)
    await fireEvent.press(screen.getByRole('button', { name: 'Open confirmation' }))
    const dialog = screen.getByRole('dialog', { name: 'Island confirmation' })
    const panel = screen.getByTestId('animal-island-dialog-panel')
    const mask = screen.getByTestId('animal-island-dialog-mask-hit', { includeHiddenElements: true })
    expect(dialog.props['aria-modal']).toBe(true)
    expect(panel.props.role).toBeUndefined()
    expect(panel.props['aria-modal']).toBeUndefined()
    expect(mask.props['aria-hidden']).toBe(true)
    expect(mask.props.tabIndex).toBeUndefined()
    expect(mask.props.onPress).toBeUndefined()
    await fireEvent(mask, 'click')
    expect(await outcome).toBe(false)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    await screen.unmount()
  } finally { platform.restore() }
})

it('does not let a repeated Web backdrop callback dismiss the next confirmation', async () => {
  mockTheme = 'animal-island-ui'
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  let api!: ReturnType<typeof useIsleDialog>
  let first!: Promise<boolean>
  let next!: Promise<boolean>
  function Capture() { api = useIsleDialog(); return null }
  try {
    const view = await render(<IsleThemeProvider><IsleDialogProvider><Capture /></IsleDialogProvider></IsleThemeProvider>)
    await act(() => {
      first = api.confirm({ title: 'First confirmation' })
      next = api.confirm({ title: 'Next confirmation' })
    })
    const mask = view.getByTestId('animal-island-dialog-mask-hit', { includeHiddenElements: true })
    const dismissFirst = mask.props.onClick
    await fireEvent(mask, 'click')
    expect(await first).toBe(false)
    await act(() => dismissFirst())
    expect(view.getByRole('dialog', { name: 'Next confirmation' })).toBeTruthy()
    await fireEvent.press(view.getByText('common.confirm'))
    expect(await next).toBe(true)
    await view.unmount()
  } finally { platform.restore() }
})

it.each([false, true])('constrains the Animal Island action row for narrow-screen wrapping and settles %s', async confirmed => {
  mockTheme = 'animal-island-ui'
  const dimensions = jest.spyOn(require('react-native'), 'useWindowDimensions').mockReturnValue({ width: 360, height: 640, scale: 1, fontScale: 1.6 })
  let outcome: Promise<boolean> | undefined
  function ConfirmTrigger() {
    const dialog = useIsleDialog()
    return <Pressable accessibilityLabel="Ask narrow" onPress={() => {
      outcome = dialog.confirm({
        title: 'Discard unsaved changes?',
        message: 'Leaving clears the input in this editing session.',
        cancelLabel: 'Keep editing',
        confirmLabel: 'Discard changes',
      })
    }} />
  }
  try {
    const screen = await render(<IsleThemeProvider><IsleDialogProvider><ConfirmTrigger /></IsleDialogProvider></IsleThemeProvider>)
    await fireEvent.press(screen.getByLabelText('Ask narrow'))
    expect(screen.getByTestId('animal-island-dialog-panel')).toHaveStyle({ width: 332 })
    const actionRow = screen.getByTestId('animal-island-dialog-footer').props.children
    expect(StyleSheet.flatten(actionRow.props.style)).toMatchObject({
      width: '100%',
      flexWrap: 'wrap',
      justifyContent: 'flex-end',
    })
    await fireEvent.press(screen.getByText(confirmed ? 'Discard changes' : 'Keep editing'))
    expect(await outcome).toBe(confirmed)
    expect(screen.queryByText('Discard unsaved changes?')).toBeNull()
    await screen.unmount()
  } finally {
    dimensions.mockRestore()
  }
})

it.each(['minimal', 'monet', 'material', 'liquid-glass'])('%s confirmation remains readable and settles without waiting for its animation', async (theme) => {
  mockTheme = theme
  mockMotion = 'full'
  let outcome: Promise<boolean> | undefined
  function TriggerConfirm() {
    const dialog = useIsleDialog()
    return <Pressable accessibilityLabel="Ask" onPress={() => { outcome = dialog.confirm({ title: 'Continue?' }) }} />
  }
  const screen = await render(<IsleDialogProvider><TriggerConfirm /></IsleDialogProvider>)
  // Hidden Web Modal portals otherwise precede, and sit behind, later editor sheets.
  expect(screen.container.queryAll(node => node.props.animationType === 'none' && node.props.transparent === true)).toHaveLength(0)
  await fireEvent.press(screen.getByLabelText('Ask'))
  expect(screen.getByText('Continue?')).toBeTruthy()
  const entrance = screen.container.queryAll(node => node.props.from?.opacity === 0.65 && node.props.transition?.duration > 1)
  expect(entrance.length).toBeGreaterThan(0)
  await fireEvent.press(screen.getByText('common.confirm'))
  expect(await outcome).toBe(true)
  expect(screen.queryByText('Continue?')).toBeNull()
  expect(screen.container.queryAll(node => node.props.animationType === 'none' && node.props.transparent === true)).toHaveLength(0)
})

it.each(['confirm', 'cancel', 'close'])('uses a unified Material consent surface and settles only through %s', async action => {
  mockTheme = 'material'
  const dimensions = jest.spyOn(require('react-native'), 'useWindowDimensions').mockReturnValue({
    width: 360, height: 640, scale: 1, fontScale: 1.6,
  })
  const onConfirm = jest.fn()
  let outcome: Promise<boolean> | undefined
  function ConsentTrigger() {
    const dialog = useIsleDialog()
    return <Pressable accessibilityLabel="Ask automatic downloads" onPress={() => {
      outcome = dialog.confirm({
        title: 'Enable automatic downloads?',
        message: 'Prepare downloads, not installation.',
        cancelLabel: 'Not now', confirmLabel: 'Enable auto-download', onConfirm,
        renderBody: () => <ApkAutomaticDownloadConsent />,
      })
    }} />
  }
  try {
    const screen = await render(<IsleDialogProvider><ConsentTrigger /></IsleDialogProvider>)
    await fireEvent.press(screen.getByLabelText('Ask automatic downloads'))
    const colors = getColors('light', 'material')
    const surface = colors.ui.semantic.surface.muted
    expect(screen.getByTestId('dialog-experience-material')).toHaveStyle({ backgroundColor: surface })
    expect(screen.getByTestId('dialog-actions')).toHaveStyle({
      backgroundColor: surface, justifyContent: 'flex-end', flexWrap: 'wrap',
    })
    expect(screen.getByRole('header', { name: 'Enable automatic downloads?' })).toHaveStyle({ fontSize: 20, lineHeight: 28 })
    for (const testID of ['dialog-cancel-action', 'dialog-confirm-action']) {
      expect(screen.getByTestId(testID)).toHaveStyle({
        flexBasis: 'auto', flexGrow: 0, flexShrink: 1, minWidth: 0, maxWidth: '100%',
      })
    }
    expect(screen.getByTestId('dialog-cancel-action')).toHaveStyle({ backgroundColor: 'transparent', borderWidth: 0 })
    expect(screen.getByText('Not now')).toHaveStyle({ color: colors.primary })
    expect(screen.getByRole('button', { name: 'dialog.close' })).toHaveStyle({
      width: 44, minHeight: 44, flexShrink: 0, backgroundColor: 'transparent',
    })
    await fireEvent.press(screen.getByRole('button', { name: 'updates.autoDownloadDetails' }))
    expect(screen.getByText('updates.autoDownloadNetworkDetail')).toBeTruthy()
    expect(screen.getByText('Enable automatic downloads?')).toBeTruthy()
    expect(onConfirm).not.toHaveBeenCalled()
    await fireEvent.press(screen.getByTestId(`dialog-${action}-action`))
    expect(await outcome).toBe(action === 'confirm')
    expect(onConfirm).toHaveBeenCalledTimes(action === 'confirm' ? 1 : 0)
    expect(screen.queryByText('Enable automatic downloads?')).toBeNull()
    await screen.unmount()
  } finally {
    dimensions.mockRestore()
  }
})

it.each(['animal-island-ui', 'minimal', 'monet', 'material', 'liquid-glass'])('%s removes only the editor-owned prompt on editor unmount', async theme => {
  mockTheme = theme
  let editorOutcome: Promise<boolean> | undefined
  let unrelatedOutcome: Promise<boolean> | undefined
  function Editor() {
    const lifetime = useSettingsLifetime()
    const dialog = useIsleDialog()
    return <Pressable accessibilityLabel="Editor prompt" onPress={() => {
      editorOutcome = dialog.confirm({ title: 'Discard editor?', signal: lifetime.current?.signal })
    }} />
  }
  function Surface() {
    const [open, setOpen] = useState(true)
    const dialog = useIsleDialog()
    return <>
      {open ? <Editor /> : null}
      <Pressable accessibilityLabel="Other prompt" onPress={() => {
        unrelatedOutcome = dialog.confirm({ title: 'Unrelated action?' })
      }} />
      <Pressable accessibilityLabel="Unmount editor" onPress={() => setOpen(false)} />
    </>
  }
  const screen = await render(<IsleThemeProvider><IsleDialogProvider><Surface /></IsleDialogProvider></IsleThemeProvider>)
  await fireEvent.press(screen.getByLabelText('Editor prompt'))
  await fireEvent.press(screen.getByLabelText('Other prompt'))
  await fireEvent.press(screen.getByLabelText('Unmount editor'))
  expect(await editorOutcome).toBe(false)
  expect(screen.queryByText('Discard editor?')).toBeNull()
  expect(screen.getByText('Unrelated action?')).toBeTruthy()
  await fireEvent.press(screen.getByText('common.cancel'))
  expect(await unrelatedOutcome).toBe(false)
  await screen.unmount()
})

it.each(['animal-island-ui', 'minimal', 'monet', 'material', 'liquid-glass'].flatMap(theme =>
  [false, true].map(confirmed => [theme, confirmed] as const),
))('keeps full %s dialog actions at narrow large fonts and settles %s', async (theme, confirmed) => {
  mockTheme = theme
  const dimensions = jest.spyOn(require('react-native'), 'useWindowDimensions').mockReturnValue({
    width: 360, height: 640, scale: 1, fontScale: 1.6,
  })
  let outcome: Promise<boolean> | undefined
  function ConfirmTrigger() {
    const dialog = useIsleDialog()
    return <Pressable accessibilityLabel="Ask long actions" onPress={() => {
      outcome = dialog.confirm({
        title: 'Review pending memories?',
        cancelLabel: 'Keep editing this configuration',
        confirmLabel: 'Confirm 123 filtered pending memories',
        message: 'Review the complete action before confirming.',
      })
    }} />
  }
  try {
    const screen = await render(<IsleThemeProvider><IsleDialogProvider><ConfirmTrigger /></IsleDialogProvider></IsleThemeProvider>)
    await fireEvent.press(screen.getByLabelText('Ask long actions'))
    expect(screen.getByTestId('dialog-actions')).toHaveStyle({ flexWrap: 'wrap' })
    for (const label of ['Keep editing this configuration', 'Confirm 123 filtered pending memories']) {
      const text = screen.getByText(label)
      expect(text.props.numberOfLines ?? 0).toBe(0)
      expect(text).toHaveStyle({ minWidth: 0, flexShrink: 1, textAlign: 'center' })
    }
    await fireEvent.press(screen.getByText(confirmed ? 'Confirm 123 filtered pending memories' : 'Keep editing this configuration'))
    expect(await outcome).toBe(confirmed)
    expect(screen.queryByText('Review pending memories?')).toBeNull()
    await screen.unmount()
  } finally {
    dimensions.mockRestore()
  }
})

it.each(['animal-island-ui', 'minimal', 'monet', 'material', 'liquid-glass'])('%s keeps a long notice action complete and dismissible', async theme => {
  mockTheme = theme
  function NoticeTrigger() {
    const dialog = useIsleDialog()
    return <Pressable accessibilityLabel="Explain local refusal" onPress={() => {
      dialog.notice({ title: 'Import stopped locally', actionLabel: 'Return to the knowledge import editor' })
    }} />
  }
  const screen = await render(<IsleThemeProvider><IsleDialogProvider><NoticeTrigger /></IsleDialogProvider></IsleThemeProvider>)
  await fireEvent.press(screen.getByLabelText('Explain local refusal'))
  expect(screen.getByText('Return to the knowledge import editor').props.numberOfLines ?? 0).toBe(0)
  await fireEvent.press(screen.getByText('Return to the knowledge import editor'))
  expect(screen.queryByText('Import stopped locally')).toBeNull()
  await screen.unmount()
})
