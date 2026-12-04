import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { BackHandler, StyleSheet } from 'react-native'
import type { KnowledgeLocalSource, KnowledgeLocalSourceReader } from '@/modules/knowledge'
import { getColors } from '@/theme/colors'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import KnowledgeDocumentScreen from './KnowledgeDocumentScreen'

let mockFocused = true
let mockCanGoBack = false
let mockTheme: CanonicalThemeId = 'minimal'
let mockMode: 'light' | 'dark' = 'light'
const mockBack = jest.fn()
const mockReplace = jest.fn()
jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(() => mockFocused ? effect() : undefined, [effect, mockFocused]),
  router: { canGoBack: () => mockCanGoBack, back: () => mockBack(), replace: (route: string) => mockReplace(route) },
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors(mockMode, mockTheme), canonicalThemeId: mockTheme }) }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children, onBack }: any) => {
  const { View, Pressable } = require('react-native')
  return <View><Pressable accessibilityLabel="back" onPress={onBack} />{children}</View>
} }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text } = require('react-native')
  return { IsleChip: Text, IslePressable: Pressable, IsleButton: ({ label, disabled, busy, ...props }: any) =>
    <Pressable accessibilityLabel={label} disabled={disabled || busy} accessibilityState={{ busy }} {...props}><Text>{label}</Text></Pressable> }
})

type Read = KnowledgeLocalSourceReader['readLocalSource']
const document = (id = 'a'): Extract<KnowledgeLocalSource, { type: 'knowledge' }> => ({
  type: 'knowledge', document: { schema: 'islemind.knowledge-document-record.v1', id, title: `Document ${id}`,
    status: 'ready', mimeType: 'text/plain', size: 42, chunkCount: 1, createdAt: 1, updatedAt: 2 },
  chunks: [{ schema: 'islemind.knowledge-chunk-record.v1', id: `chunk-${id}`, documentId: id, title: `Document ${id}`, ordinal: 0, createdAt: 1, content: `Saved text ${id}` }],
})
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
beforeEach(() => { jest.clearAllMocks(); mockFocused = true; mockCanGoBack = false; mockTheme = 'minimal'; mockMode = 'light' })
afterEach(() => jest.restoreAllMocks())

it('reads only the requested local identity and retains semantically styled text through all theme modes', async () => {
  const read: jest.MockedFunction<Read> = jest.fn<ReturnType<Read>, Parameters<Read>>(async () => document())
  const screen = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  const text = await screen.findByText('Saved text a')
  expect(read).toHaveBeenCalledWith({ type: 'knowledge', documentId: 'a' }, { signal: expect.any(AbortSignal) })
  for (const mode of ['light', 'dark'] as const) for (const theme of CANONICAL_THEME_IDS) {
    mockMode = mode
    mockTheme = theme
    await screen.rerender(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
    expect(screen.getByText('Saved text a')).toBe(text)
    const colors = getColors(mode, theme)
    expect(StyleSheet.flatten(text.props.style)).toMatchObject({ ...colors.design!.semantic.typography.body, color: colors.text })
  }
  expect(read).toHaveBeenCalledTimes(1)
})

it('aborts old reads and prevents a late result from replacing the new document', async () => {
  const pending = deferred<KnowledgeLocalSource | undefined>()
  const read: jest.MockedFunction<Read> = jest.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(document('b'))
  const screen = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  await screen.rerender(<KnowledgeDocumentScreen documentId="b" readLocalSource={read} />)
  await screen.findByText('Saved text b')
  expect(read.mock.calls[0][1]?.signal?.aborted).toBe(true)
  await act(async () => pending.resolve(document()))
  expect(screen.queryByText('Saved text a')).toBeNull()
  expect(screen.getByText('Saved text b')).toBeTruthy()
})

it('retains the loaded list and metadata while revalidating after a guide visit', async () => {
  const pending = deferred<KnowledgeLocalSource | undefined>()
  const read: jest.MockedFunction<Read> = jest.fn().mockResolvedValueOnce(document()).mockReturnValueOnce(pending.promise)
  const screen = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  const text = await screen.findByText('Saved text a')
  const list = screen.getByTestId('knowledge-document-reader')
  await fireEvent.press(screen.getByLabelText('contextExperience.sourceDetails'))
  mockFocused = false
  await screen.rerender(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  mockFocused = true
  await screen.rerender(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  expect(read).toHaveBeenCalledTimes(2)
  expect(screen.getByTestId('knowledge-document-reader')).toBe(list)
  expect(screen.getByText('Saved text a')).toBe(text)
  expect(screen.queryByLabelText('source.loadingSavedSource')).toBeNull()
  expect(screen.getByLabelText('contextExperience.sourceDetails').props.accessibilityState.expanded).toBe(true)
  await act(() => pending.resolve(document()))
  expect(screen.getByTestId('knowledge-document-reader')).toBe(list)
})

it('keeps the same document list mounted during an explicit refresh and removes it after a missing result', async () => {
  const pending = deferred<KnowledgeLocalSource | undefined>()
  const read: jest.MockedFunction<Read> = jest.fn().mockResolvedValueOnce(document())
    .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(undefined)
  const screen = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  const text = await screen.findByText('Saved text a')
  const list = screen.getByTestId('knowledge-document-reader')
  const refresh = () => screen.getByLabelText('source.refreshSavedSource')

  await fireEvent.press(refresh())
  expect(read).toHaveBeenCalledTimes(2)
  expect(screen.getByText('Saved text a')).toBe(text)
  expect(screen.getByTestId('knowledge-document-reader')).toBe(list)
  expect(refresh()).toBeDisabled()
  expect(refresh().props.accessibilityState.busy).toBe(true)

  await act(() => pending.resolve(document()))
  expect(screen.getByTestId('knowledge-document-reader')).toBe(list)
  expect(refresh()).not.toBeDisabled()

  await fireEvent.press(refresh())
  await screen.findByText('contextExperience.documentMissing')
  expect(screen.queryByText('Saved text a')).toBeNull()
})

it('keeps the open text and details after a refresh error and replaces them after a successful retry', async () => {
  const original = document()
  const updated = { ...original, document: { ...original.document, updatedAt: 3 },
    chunks: original.chunks.map(chunk => ({ ...chunk, content: 'Newly saved text a' })) }
  const read: jest.MockedFunction<Read> = jest.fn().mockResolvedValueOnce(original)
    .mockRejectedValueOnce(Error('unavailable')).mockResolvedValueOnce(updated)
  const screen = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  const text = await screen.findByText('Saved text a')
  const list = screen.getByTestId('knowledge-document-reader')
  const refresh = () => screen.getByLabelText('source.refreshSavedSource')
  const details = () => screen.getByLabelText('contextExperience.sourceDetails')
  await fireEvent.press(details())

  await fireEvent.press(refresh())
  expect(screen.queryByText('Saved text a')).toBe(text)
  expect(screen.getByTestId('knowledge-document-reader')).toBe(list)
  expect(details().props.accessibilityState.expanded).toBe(true)
  expect(screen.getByRole('alert')).toHaveTextContent('contextExperience.documentRefreshFailed')
  expect(refresh()).not.toBeDisabled()

  await fireEvent.press(refresh())
  expect(await screen.findByText('Newly saved text a')).toBeTruthy()
  expect(screen.queryByText('Saved text a')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('offers a retry after a read failure and distinguishes a missing document', async () => {
  const read: jest.MockedFunction<Read> = jest.fn().mockRejectedValueOnce(Error('unavailable')).mockResolvedValueOnce(undefined).mockResolvedValue(document())
  const screen = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  await screen.findByText('source.savedSourceReadFailed')
  await fireEvent.press(screen.getByLabelText('source.refreshSavedSource'))
  await screen.findByText('contextExperience.documentMissing')
  await fireEvent.press(screen.getByLabelText('source.refreshSavedSource'))
  await screen.findByText('Saved text a')
})

it('rejects a mismatched reader result and makes no request for a missing route identity', async () => {
  const read: jest.MockedFunction<Read> = jest.fn<ReturnType<Read>, Parameters<Read>>(async () => document('b'))
  const screen = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  await screen.findByText('contextExperience.documentMissing')
  expect(screen.queryByText('Saved text b')).toBeNull()
  await screen.rerender(<KnowledgeDocumentScreen documentId="" readLocalSource={read} />)
  expect(read).toHaveBeenCalledTimes(1)
})

it('returns to the retained list or uses the collection fallback for a direct link', async () => {
  const read: Read = async () => document()
  const screen = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  await fireEvent.press(screen.getByLabelText('back'))
  expect(mockReplace).toHaveBeenCalledWith('/settings/knowledge')
  mockCanGoBack = true
  await fireEvent.press(screen.getByLabelText('back'))
  expect(mockBack).toHaveBeenCalledTimes(1)
})

it('releases the system back handler and cancels reading while another route is focused', async () => {
  const remove = jest.fn()
  const add = jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove })
  const pending = deferred<KnowledgeLocalSource | undefined>()
  const read: jest.MockedFunction<Read> = jest.fn().mockReturnValue(pending.promise)
  const screen = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  expect(add).toHaveBeenCalledTimes(1)
  mockFocused = false
  await screen.rerender(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  expect(remove).toHaveBeenCalledTimes(1)
  expect(read.mock.calls[0][1]?.signal?.aborted).toBe(true)
  await act(async () => pending.resolve(document()))
  expect(screen.queryByText('Saved text a')).toBeNull()
  mockFocused = true
  await screen.rerender(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
})
