import type { ComponentProps } from 'react'
import { act, fireEvent, render } from '@testing-library/react-native'
import { Platform } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { writeClipboardText } from '@/platform/native/clipboard'
import { WorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { MessageMultiSelectBar } from './MessageMultiSelectBar'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({
  colors: jest.requireActual('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal', isLiquidGlass: false,
}) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: () => false }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))

const saveLabel = 'messageBubble.saveSelectionDocumentLabel'
const actions = () => ({ onCopy: jest.fn(), onExport: jest.fn(), onDelete: jest.fn(), onCancel: jest.fn() })
function bar(props: Omit<ComponentProps<typeof MessageMultiSelectBar>, 'count' | 'bottomOffset'>, width = 380, fontScale = 1) {
  return <WorkspaceViewport value={{ width, height: 568, fontScale, scale: 1 }}>
    <MessageMultiSelectBar count={3} bottomOffset={12} {...props} />
  </WorkspaceViewport>
}

afterEach(() => { jest.restoreAllMocks(); jest.clearAllMocks() })

it('leaves the four original actions available without a document handler', async () => {
  const view = await render(bar(actions()))
  expect(view.getByLabelText('messageBubble.multiSelectToolbar')).toHaveStyle({ flexDirection: 'row' })
  expect(view.queryByRole('button', { name: saveLabel })).toBeNull()
  for (const name of ['common.copy', 'messageBubble.export', 'common.delete', 'common.cancel']) {
    expect(view.getByRole('button', { name })).toBeEnabled()
  }
})

it('keeps a short document caption, full accessible name and wrapping touch targets on narrow and enlarged layouts', async () => {
  const handlers = { ...actions(), onSaveDocument: jest.fn() }
  const view = await render(bar(handlers, 700))
  const save = view.getByRole('button', { name: saveLabel })
  expect(save).toHaveTextContent(/^messageBubble\.saveSelectionDocument$/)
  expect(view.getByLabelText('messageBubble.multiSelectToolbar')).toHaveStyle({ flexDirection: 'row' })
  for (const [width, fontScale] of [[320, 1], [380, 1], [700, 1.8]]) {
    await view.rerender(bar(handlers, width, fontScale))
    expect(view.getByRole('button', { name: saveLabel })).toBe(save)
    expect(view.getByLabelText('messageBubble.multiSelectToolbar')).toHaveStyle({ flexDirection: 'column' })
    expect(view.getByTestId('message-multi-select-actions')).toHaveStyle({ width: '100%', flexWrap: 'wrap' })
    const buttons = view.getAllByRole('button')
    expect(buttons).toHaveLength(5)
    for (const button of buttons) expect(button).toHaveStyle({ minWidth: 44, minHeight: 44 })
  }
  await fireEvent.press(save)
  expect(handlers.onSaveDocument).toHaveBeenCalledTimes(1)
  for (const handler of [handlers.onCopy, handlers.onExport, handlers.onDelete, handlers.onCancel]) {
    expect(handler).not.toHaveBeenCalled()
  }
})

it('guards a pending save and deletion without blocking cancellation, copy or export', async () => {
  const handlers = { ...actions(), onSaveDocument: jest.fn() }
  const view = await render(bar({ ...handlers, saveDocumentPending: true }))
  const save = view.getByRole('button', { name: saveLabel })
  const remove = view.getByRole('button', { name: 'common.delete' })
  expect(save.props.accessibilityState).toMatchObject({ disabled: true, busy: true })
  expect(remove.props.accessibilityState).toMatchObject({ disabled: true, busy: false })
  await fireEvent.press(save)
  await fireEvent.press(remove)
  expect(handlers.onSaveDocument).not.toHaveBeenCalled()
  expect(handlers.onDelete).not.toHaveBeenCalled()
  for (const name of ['common.copy', 'messageBubble.export', 'common.cancel']) {
    expect(view.getByRole('button', { name })).toBeEnabled()
  }
  await view.rerender(bar(handlers))
  expect(save).toBeEnabled()
  expect(remove).toBeEnabled()
  await fireEvent.press(save)
  expect(handlers.onSaveDocument).toHaveBeenCalledTimes(1)
})

it('keeps document saving independent from pending Web clipboard and export actions', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  let finish!: (ok: boolean) => void
  jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const handlers = { ...actions(), onSaveDocument: jest.fn() }
  const view = await render(bar(handlers))
  let writing!: Promise<boolean>
  await act(() => { writing = writeClipboardText('Another operation') })
  try {
    expect(view.getByRole('button', { name: 'common.copy' })).toBeDisabled()
    expect(view.getByRole('button', { name: 'messageBubble.export' })).toBeDisabled()
    await fireEvent.press(view.getByRole('button', { name: saveLabel }))
    expect(handlers.onSaveDocument).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => { finish(true); await writing })
  }
  await view.rerender(bar({ ...handlers, exportPending: true }))
  expect(view.getByRole('button', { name: 'common.copy' })).toBeEnabled()
  expect(view.getByRole('button', { name: 'messageBubble.export' })).toBeDisabled()
  expect(view.getByRole('button', { name: saveLabel })).toBeEnabled()
  expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
})
