import type { ReactNode } from 'react'
import { act, fireEvent, render } from '@testing-library/react-native'
import { ContextAssetCard, ContextAssetList } from './ContextAssetCard'
import type { ConfirmOptions } from '@/components/ui/isle/isleDialogTypes'

const mockConfirm = jest.fn<Promise<boolean>, [ConfirmOptions]>()
const mockToast = jest.fn()
const mockDialog = { confirm: mockConfirm, toast: mockToast }
const mockTranslate = (key: string) => key
let mockFocused = true
let mockPresses: Record<string, () => void> = {}

jest.mock('expo-router', () => ({
  useNavigation: () => ({ dispatch: jest.fn() }),
  useFocusEffect: (callback: () => void | (() => void)) => {
    const React = jest.requireActual<typeof import('react')>('react')
    const focused = mockFocused
    React.useEffect(() => focused ? callback() : undefined, [callback, focused])
  },
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: () => undefined }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({
  colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal',
}) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/presentation/layout/WorkspaceSurface', () => ({ WorkspaceSurface: ({ children }: { children: ReactNode }) => {
  const { View } = jest.requireActual<typeof import('react-native')>('react-native')
  return <View>{children}</View>
} }))
jest.mock('@/components/ui/isle', () => ({
  ISLE_MIN_TOUCH_TARGET: 44,
  useIsleDialog: () => mockDialog,
  IslePressable: (props: import('react-native').PressableProps & { accessibilityLabel: string; onPress: () => void }) => {
    const { Pressable } = jest.requireActual<typeof import('react-native')>('react-native')
    mockPresses[props.accessibilityLabel] = props.onPress
    return <Pressable {...props} />
  },
}))

beforeEach(() => {
  mockFocused = true
  mockPresses = {}
  mockConfirm.mockReset().mockResolvedValue(false)
  mockToast.mockClear()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(accept => { resolve = accept })
  return { promise, resolve }
}

async function asset(kind: 'delete' | 'clear', action: () => Promise<void>) {
  const element = () => kind === 'delete'
    ? <ContextAssetCard title="Saved document" description="Stored content" onDelete={action} />
    : <ContextAssetList title="Documents" empty="Empty" onClear={action}>{null}</ContextAssetList>
  const screen = await render(element())
  if (kind === 'delete') await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
  const label = kind === 'delete' ? 'common.delete' : 'contextPanel.clearTitle'
  return {
    screen, label,
    focus: async (focused: boolean) => { mockFocused = focused; await screen.rerender(element()) },
    press: () => fireEvent.press(screen.getByLabelText(label)),
  }
}

it('gives an empty collection one descriptive heading and restores list controls when populated', async () => {
  const element = (empty: boolean) => <ContextAssetList title="Document count" empty="No documents"
    emptyDetail="Import a file to get started" emptyVisible={empty} onClear={jest.fn()}>
    <ContextAssetCard title="Notes" description="Stored content" onDelete={jest.fn()} />
  </ContextAssetList>
  const screen = await render(element(true))
  expect(screen.getByRole('header', { name: 'No documents' })).toBeTruthy()
  expect(screen.getByText('Import a file to get started')).toBeTruthy()
  expect(screen.queryByText('Document count')).toBeNull()
  expect(screen.queryByText('Notes')).toBeNull()
  expect(screen.queryByLabelText('contextPanel.clearTitle')).toBeNull()

  await screen.rerender(element(false))
  expect(screen.getByRole('header', { name: 'Document count' })).toBeTruthy()
  expect(screen.queryByText('No documents')).toBeNull()
  expect(screen.getByText('Notes')).toBeTruthy()
  expect(screen.getByLabelText('contextPanel.clearTitle')).toBeEnabled()
})

it('keeps disabled asset actions unavailable while reading remains available', async () => {
  const remove = jest.fn(async () => undefined)
  const toggle = jest.fn(async () => undefined)
  const open = jest.fn()
  const element = (disabled: boolean) => <ContextAssetCard title="Saved document" description="Stored content"
    disabled={disabled} trailing="Toggle memory" onToggle={toggle} onOpen={open} onDelete={remove} />
  const screen = await render(element(true))
  await fireEvent.press(screen.getByLabelText('capabilityExperience.moreActions'))
  expect(screen.getByLabelText('Toggle memory')).toBeDisabled()
  expect(screen.getByLabelText('common.delete')).toBeDisabled()
  await fireEvent.press(screen.getByLabelText('Toggle memory'))
  await fireEvent.press(screen.getByLabelText('common.delete'))
  expect(toggle).not.toHaveBeenCalled()
  expect(mockConfirm).not.toHaveBeenCalled()
  expect(remove).not.toHaveBeenCalled()
  expect(screen.getByLabelText('contextExperience.readDocument')).toBeEnabled()
  await fireEvent.press(screen.getByLabelText('contextExperience.readDocument'))
  expect(open).toHaveBeenCalledTimes(1)
  await screen.rerender(element(false))
  expect(screen.getByLabelText('Toggle memory')).toBeEnabled()
  expect(screen.getByLabelText('common.delete')).toBeEnabled()
  for (const action of ['contextExperience.readDocument', 'Toggle memory', 'common.delete']) {
    expect(screen.getByLabelText(action)).toHaveStyle({ minWidth: 44, minHeight: 44 })
  }
  await fireEvent.press(screen.getByLabelText('Toggle memory'))
  expect(toggle).toHaveBeenCalledTimes(1)
})

describe.each(['delete', 'clear'] as const)('%s confirmation lifetime', kind => {
  it('rejects approval after blur and requires a fresh confirmation after refocus', async () => {
    const oldApproval = deferred<boolean>()
    const freshApproval = deferred<boolean>()
    mockConfirm.mockReturnValueOnce(oldApproval.promise).mockReturnValueOnce(freshApproval.promise)
    const action = jest.fn(async () => undefined)
    const { screen, label, press, focus } = await asset(kind, action)

    await press()
    const oldSignal = mockConfirm.mock.calls[0][0].signal!
    await focus(false)
    await focus(true)
    expect(oldSignal.aborted).toBe(true)
    expect(screen.getByLabelText(label)).toBeDisabled()
    await act(() => mockPresses[label]())
    expect(mockConfirm).toHaveBeenCalledTimes(1)

    await act(() => oldApproval.resolve(true))
    expect(action).not.toHaveBeenCalled()
    expect(mockToast).not.toHaveBeenCalled()
    expect(screen.getByLabelText(label)).toBeEnabled()

    await press()
    const freshSignal = mockConfirm.mock.calls[1][0].signal!
    expect(freshSignal).not.toBe(oldSignal)
    expect(freshSignal.aborted).toBe(false)
    await act(() => freshApproval.resolve(true))
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('rejects an unresolved confirmation after unmount', async () => {
    const approval = deferred<boolean>()
    mockConfirm.mockReturnValueOnce(approval.promise)
    const action = jest.fn(async () => undefined)
    const { screen, press } = await asset(kind, action)
    await press()
    const signal = mockConfirm.mock.calls[0][0].signal!

    await screen.unmount()
    expect(signal.aborted).toBe(true)
    await act(() => approval.resolve(true))
    expect(action).not.toHaveBeenCalled()
    expect(mockToast).not.toHaveBeenCalled()
  })

  it('keeps an approved action locked through blur and refocus until its real promise settles', async () => {
    const persistence = deferred<void>()
    mockConfirm.mockResolvedValue(true)
    const action = jest.fn(() => persistence.promise)
    const { screen, label, press, focus } = await asset(kind, action)
    await press()
    expect(action).toHaveBeenCalledTimes(1)

    await focus(false)
    await focus(true)
    expect(screen.getByLabelText(label)).toBeDisabled()
    await act(() => mockPresses[label]())
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(action).toHaveBeenCalledTimes(1)

    await act(() => persistence.resolve())
    expect(screen.getByLabelText(label)).toBeEnabled()
    expect(mockToast).not.toHaveBeenCalled()
  })
})
