import { act, fireEvent, render } from '@testing-library/react-native'
import { KNOWLEDGE_MEMORY_RECORD_SCHEMA, memoryCorrectionLimit, type KnowledgeMemoryRecord } from '@/modules/knowledge'
import { MemoryCorrectionSection } from './MemoryCorrectionSection'

let mockSavePress: () => void
let mockBlur: () => void
const mockToast = jest.fn()
jest.mock('expo-router', () => ({ useFocusEffect: (callback: () => () => void) => {
  require('react').useEffect(() => { const blur = callback(); mockBlur = blur; return blur }, [callback])
} }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('@/presentation/layout/WorkspaceSurface', () => ({ WorkspaceSurface: require('react-native').View }))
jest.mock('./SettingsEditBoundary', () => ({
  useSettingsLifetime: () => {
    const lifetime = require('react').useRef(new AbortController())
    require('react').useEffect(() => () => lifetime.current.abort(), [])
    return lifetime
  },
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

const memory: KnowledgeMemoryRecord = {
  schema: KNOWLEDGE_MEMORY_RECORD_SCHEMA, id: 'reviewed-memory', content: 'Old local preference.',
  status: 'pending', scope: { kind: 'user', id: 'local-user' }, sensitivity: 'normal', sourceKind: 'manual',
  sourceMessageIds: [], createdAt: 100, updatedAt: 100,
}
beforeEach(() => jest.clearAllMocks())

it('does not apply a retained save after editing, changing back, blocking, blurring, or unmounting', async () => {
  const onSave = jest.fn(async () => false)
  const element = (blocked = false) => <MemoryCorrectionSection memory={memory} currentMemory={memory} blocked={blocked} onSave={onSave} onClose={jest.fn()} />
  const screen = await render(element())
  const input = screen.getByLabelText('contextPanel.memoryCorrectionText')
  await fireEvent.changeText(input, 'A reviewed correction.')
  const oldSave = mockSavePress
  await fireEvent.changeText(input, 'An unreviewed correction.')
  await act(() => oldSave())
  await fireEvent.changeText(input, 'A reviewed correction.')
  await act(() => oldSave())
  const latestSave = mockSavePress
  await screen.rerender(element(true))
  await act(() => latestSave())
  await screen.rerender(element())
  await act(() => mockBlur())
  await act(() => mockSavePress())
  await screen.unmount()
  await act(() => latestSave())
  expect(onSave).not.toHaveBeenCalled()
})

it('locks before rendering, retains a declined save for retry, and retires callbacks after success', async () => {
  let resolve!: (saved: boolean) => void
  const pending = new Promise<boolean>(done => { resolve = done })
  const onSave = jest.fn(async () => true).mockReturnValueOnce(pending)
  const onClose = jest.fn()
  const screen = await render(<MemoryCorrectionSection memory={memory} currentMemory={memory} blocked={false} onSave={onSave} onClose={onClose} />)
  const input = screen.getByLabelText('contextPanel.memoryCorrectionText')
  await fireEvent.changeText(input, 'One explicit correction.')
  const save = mockSavePress
  await act(() => { save(); save(); input.props.onChangeText('Typing while saving') })
  expect(onSave).toHaveBeenCalledTimes(1)
  await act(() => resolve(false))
  expect(screen.getByLabelText('contextPanel.memoryCorrectionText').props.value).toBe('One explicit correction.')
  await act(() => mockSavePress())
  expect(onSave).toHaveBeenCalledTimes(2)
  expect(onClose).toHaveBeenCalledTimes(1)
  await act(() => save())
  expect(onSave).toHaveBeenCalledTimes(2)
  await screen.unmount()
})

it('keeps failed text and disables saving a deleted or changed record', async () => {
  const onSave = jest.fn(async () => { throw new Error('Storage unavailable') })
  const element = (currentMemory: KnowledgeMemoryRecord | undefined) => <MemoryCorrectionSection memory={memory} currentMemory={currentMemory} blocked={false} onSave={onSave} onClose={jest.fn()} />
  const screen = await render(element(memory))
  await fireEvent.changeText(screen.getByLabelText('contextPanel.memoryCorrectionText'), 'Keep this failed correction.')
  await act(() => mockSavePress())
  expect(screen.getByLabelText('contextPanel.memoryCorrectionText').props.value).toBe('Keep this failed correction.')
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsSubsystem.operationFailed' }))
  const oldSave = mockSavePress
  for (const current of [undefined, { ...memory, status: 'active' as const }]) {
    await screen.rerender(element(current))
    expect(screen.getByRole('button', { name: 'contextPanel.saveMemoryCorrection' })).toBeDisabled()
    expect(screen.getByText('contextPanel.memoryCorrectionChanged')).toBeTruthy()
    await act(() => oldSave())
  }
  expect(onSave).toHaveBeenCalledTimes(1)
  await screen.unmount()
})

it('limits structured input to the complete saved text and never changes its identity', async () => {
  const fact = { ...memory, subject: 'User', key: 'favorite color', value: 'Blue' }
  const onSave = jest.fn(async () => true)
  const screen = await render(<MemoryCorrectionSection memory={fact} currentMemory={fact} blocked={false} onSave={onSave} onClose={jest.fn()} />)
  const input = screen.getByLabelText('contextPanel.memoryCorrectionValue')
  const limit = memoryCorrectionLimit(fact)
  expect(input.props.maxLength).toBe(limit)
  await fireEvent.changeText(input, 'x'.repeat(limit + 1))
  expect(screen.getByRole('button', { name: 'contextPanel.saveMemoryCorrection' })).toBeDisabled()
  await act(() => mockSavePress())
  expect(onSave).not.toHaveBeenCalled()
  await fireEvent.changeText(input, 'x'.repeat(limit))
  expect(screen.getByTestId('memory-correction-preview').props.children).toHaveLength(4000)
  await act(() => mockSavePress())
  expect(onSave).toHaveBeenCalledWith(fact, 'x'.repeat(limit), expect.any(AbortSignal))
  await screen.unmount()
})
