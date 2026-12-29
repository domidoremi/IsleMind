import { act, fireEvent, render } from '@testing-library/react-native'
import type { ManualMemoryDraft } from '@/bootstrap/manualMemory'
import { ManualMemorySection } from './ManualMemorySection'

let mockSavePress: () => void
let mockSequence = 0
const mockToast = jest.fn()
jest.mock('@/bootstrap/manualMemory', () => ({
  createManualMemoryDraft: (content: string) => ({ id: `intent-${++mockSequence}`, content, createdAt: 100 }),
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('@/presentation/layout/WorkspaceSurface', () => ({ WorkspaceSurface: require('react-native').View }))
jest.mock('./SettingsEditBoundary', () => ({
  useSettingsLifetime: () => require('react').useRef(new AbortController()),
  useSettingsDraft: (_dirty: boolean, _busy: boolean, discard: () => void) => async (next: () => void) => { discard(); next() },
}))
jest.mock('@/components/ui/isle', () => {
  const { TextInput, Pressable, Text } = require('react-native')
  return {
    useIsleDialog: () => ({ toast: mockToast }), IslePressable: Pressable,
    IsleField: ({ label, inputProps }: any) => <TextInput accessibilityLabel={label} {...inputProps} />,
    IsleButton: ({ label, onPress, ...props }: any) => {
      mockSavePress = onPress
      return <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} {...props}><Text>{label}</Text></Pressable>
    },
  }
})

beforeEach(() => { mockSequence = 0; jest.clearAllMocks() })

it('rejects a late save callback after the draft changes, including changing back to the same text', async () => {
  const onSave = jest.fn(async () => false)
  const screen = await render(<ManualMemorySection blocked={false} onSave={onSave} />)
  await fireEvent.press(screen.getByLabelText('contextPanel.addMemory'))
  const input = screen.getByLabelText('contextPanel.manualMemoryContent')
  expect(input.props.maxLength).toBe(4000)
  await fireEvent.changeText(input, 'First reviewed draft')
  const oldSave = mockSavePress
  await fireEvent.changeText(input, 'Second unreviewed draft')
  await act(() => oldSave())
  await fireEvent.changeText(input, 'First reviewed draft')
  await act(() => oldSave())
  expect(onSave).not.toHaveBeenCalled()
  await act(() => mockSavePress())
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ content: 'First reviewed draft' }))
})

it('locks synchronously, retains the same failed intent for retry, and ignores its callback after success', async () => {
  let resolve!: (saved: boolean) => void
  const pending = new Promise<boolean>(done => { resolve = done })
  const onSave = jest.fn(async (_draft: ManualMemoryDraft) => true).mockReturnValueOnce(pending)
  const screen = await render(<ManualMemorySection blocked={false} onSave={onSave} />)
  await fireEvent.press(screen.getByLabelText('contextPanel.addMemory'))
  await fireEvent.changeText(screen.getByLabelText('contextPanel.manualMemoryContent'), 'One explicit intent')
  const save = mockSavePress
  await act(() => { save(); save() })
  await fireEvent.changeText(screen.getByLabelText('contextPanel.manualMemoryContent'), 'Typing while saving')
  expect(onSave).toHaveBeenCalledTimes(1)
  await act(() => resolve(false))
  expect(screen.getByLabelText('contextPanel.manualMemoryContent').props.value).toBe('One explicit intent')
  await act(() => mockSavePress())
  expect(onSave).toHaveBeenCalledTimes(2)
  expect(onSave.mock.calls[1][0]).toBe(onSave.mock.calls[0][0])
  expect(screen.queryByLabelText('contextPanel.manualMemoryContent')).toBeNull()
  await act(() => save())
  expect(onSave).toHaveBeenCalledTimes(2)
})
