import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { useImperativeHandle, useLayoutEffect, useState, type Ref } from 'react'
import { BackHandler, FlatList, Platform, StyleSheet, type View, type ViewProps } from 'react-native'
import type { KnowledgeLocalSource, KnowledgeLocalSourceReader } from '@/modules/knowledge'
import { getColors } from '@/theme/colors'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import KnowledgeDocumentScreen from './KnowledgeDocumentScreen'

let mockFocused = true
let mockCanGoBack = false
let mockTheme: CanonicalThemeId = 'minimal'
let mockMode: 'light' | 'dark' = 'light'
let mockLanguage = 'en'
const mockTranslate = (key: string, values?: { time?: string }) => values?.time ? `${key}: ${values.time}` : key
let mockTitleTarget: { focus: (options?: unknown) => void } | undefined
const mockBack = jest.fn()
let mockReaderBack: () => void
const mockReplace = jest.fn()
const mockNavigation = { isFocused: () => mockFocused }
jest.mock('expo-router', () => ({
  useIsFocused: () => mockFocused,
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(() => mockFocused ? effect() : undefined, [effect, mockFocused]),
  useNavigation: () => mockNavigation,
  router: { canGoBack: () => mockCanGoBack, back: () => mockBack(), replace: (route: string) => mockReplace(route) },
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate, i18n: { language: mockLanguage } }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors(mockMode, mockTheme), canonicalThemeId: mockTheme }) }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children, onBack, titleRef, actions, title }: any) => {
  const { View, Pressable, Text } = require('react-native')
  mockReaderBack = onBack
  require('react').useImperativeHandle(titleRef, () => mockTitleTarget)
  return <View><Pressable accessibilityLabel="back" onPress={onBack} /><Text>{title}</Text>{actions}{children}</View>
} }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, TextInput } = require('react-native')
  return { IsleChip: Text, IslePressable: Pressable,
    IsleIconButton: ({ label, onPress }: any) => <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress} />,
    IsleSearchField: ({ inputRef, ...props }: any) => <TextInput ref={inputRef} {...props} />,
    IsleButton: ({ label, disabled, busy, ...props }: any) =>
    <Pressable accessibilityLabel={label} disabled={disabled || busy} accessibilityState={{ busy }} {...props}><Text>{label}</Text></Pressable> }
})

type Read = KnowledgeLocalSourceReader['readLocalSource']
const document = (id = 'a'): Extract<KnowledgeLocalSource, { type: 'knowledge' }> => ({
  type: 'knowledge', document: { schema: 'islemind.knowledge-document-record.v1', id, title: `Document ${id}`,
    status: 'ready', mimeType: 'text/plain', size: 42, chunkCount: 1, createdAt: 1, updatedAt: 2 },
  chunks: [{ schema: 'islemind.knowledge-chunk-record.v1', id: `chunk-${id}`, documentId: id, title: `Document ${id}`, ordinal: 0, createdAt: 1, content: `Saved text ${id}` }],
})
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
beforeEach(() => { jest.clearAllMocks(); mockFocused = true; mockCanGoBack = false; mockTheme = 'minimal'; mockMode = 'light'; mockLanguage = 'en'; mockTitleTarget = undefined })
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
  expect(screen.getByText('contextExperience.documentReader')).toBeVisible()
  expect(screen.queryByText('contextExperience.savedTextNotice')).toBeNull()
  expect(screen.getByLabelText('source.refreshSavedSource')).toBeDisabled()
  await screen.rerender(<KnowledgeDocumentScreen documentId="b" readLocalSource={read} />)
  await screen.findByText('Saved text b')
  expect(read.mock.calls[0][1]?.signal?.aborted).toBe(true)
  await act(async () => pending.resolve(document()))
  expect(screen.queryByText('Saved text a')).toBeNull()
  expect(screen.getByText('Saved text b')).toBeTruthy()
})

it('uses the app language for document details while retaining the reader and loaded text', async () => {
  const saved = document()
  saved.document.updatedAt = new Date(2026, 4, 18, 13, 42, 18).getTime()
  const before = JSON.stringify(saved)
  const read: jest.MockedFunction<Read> = jest.fn().mockResolvedValue(saved)
  mockLanguage = 'zh-CN'
  const page = () => <KnowledgeDocumentScreen documentId="a" readLocalSource={read} />
  const screen = await render(page())
  const text = await screen.findByText('Saved text a')
  const list = screen.getByTestId('knowledge-document-reader')
  const details = screen.getByRole('button', { name: 'contextExperience.sourceDetails' })
  await fireEvent.press(details)
  for (const language of ['zh-CN', 'en', 'ja', 'zh-CN']) {
    mockLanguage = language
    await screen.rerender(page())
    expect(screen.getByText(/contextPanel.knowledgeUpdatedAt:/)).toHaveTextContent(`contextPanel.knowledgeUpdatedAt: ${new Date(saved.document.updatedAt).toLocaleString(language)}`, { exact: false })
    expect(screen.getByText('Saved text a')).toBe(text)
    expect(screen.getByTestId('knowledge-document-reader')).toBe(list)
    expect(screen.getByRole('button', { name: 'contextExperience.sourceDetails' })).toBe(details)
    expect(details.props.accessibilityState.expanded).toBe(true)
  }
  expect(read).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledWith({ type: 'knowledge', documentId: 'a' }, { signal: expect.any(AbortSignal) })
  expect(mockBack).not.toHaveBeenCalled()
  expect(mockReplace).not.toHaveBeenCalled()
  expect(JSON.stringify(saved)).toBe(before)
})

it.each([
  { name: 'zero', time: 0, expected: new Date(0).toLocaleString('en') },
  { name: 'maximum date', time: 8_640_000_000_000_000, expected: new Date(8_640_000_000_000_000).toLocaleString('en') },
  { name: 'stored invalid date', time: 8_640_000_000_000_001, expected: '-' },
])('renders $name knowledge metadata while retaining the saved text', async ({ time, expected }) => {
  const saved = document()
  saved.document.updatedAt = time
  const before = JSON.stringify(saved)
  const read: jest.MockedFunction<Read> = jest.fn().mockResolvedValue(saved)
  const screen = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  const text = await screen.findByText('Saved text a')
  const list = screen.getByTestId('knowledge-document-reader')
  const details = screen.getByRole('button', { name: 'contextExperience.sourceDetails' })
  await fireEvent.press(details)
  const meta = screen.getByText(/contextPanel.knowledgeUpdatedAt:/)
  expect(meta).toHaveTextContent(`contextPanel.knowledgeUpdatedAt: ${expected}`, { exact: false })
  expect(meta).not.toHaveTextContent('Invalid Date', { exact: false })
  expect(screen.getByText('Saved text a')).toBe(text)
  expect(screen.getByTestId('knowledge-document-reader')).toBe(list)
  expect(details.props.accessibilityState.expanded).toBe(true)
  expect(read).toHaveBeenCalledTimes(1)
  expect(read).toHaveBeenCalledWith({ type: 'knowledge', documentId: 'a' }, { signal: expect.any(AbortSignal) })
  expect(mockBack).not.toHaveBeenCalled()
  expect(mockReplace).not.toHaveBeenCalled()
  expect(JSON.stringify(saved)).toBe(before)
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
  const refresh = () => screen.getByLabelText('source.refreshSavedSource')
  expect(refresh()).toBeDisabled()
  expect(refresh().props.accessibilityState.busy).toBe(true)
  await fireEvent.press(refresh())
  expect(read).toHaveBeenCalledTimes(2)
  expect(read.mock.calls[1][1]?.signal?.aborted).toBe(false)
  await act(() => pending.resolve(document()))
  expect(screen.getByTestId('knowledge-document-reader')).toBe(list)
  expect(refresh()).toBeEnabled()
  expect(refresh().props.accessibilityState.busy).toBe(false)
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
  const retry = deferred<KnowledgeLocalSource | undefined>()
  const updated = { ...original, document: { ...original.document, updatedAt: 3 },
    chunks: original.chunks.map(chunk => ({ ...chunk, content: 'Newly saved text a' })) }
  const read: jest.MockedFunction<Read> = jest.fn().mockResolvedValueOnce(original)
    .mockRejectedValueOnce(Error('unavailable')).mockReturnValueOnce(retry.promise)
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
  expect(screen.queryByRole('alert')).toBeNull()
  expect(refresh()).toBeDisabled()
  expect(screen.getByText('Saved text a')).toBe(text)
  await act(() => retry.resolve(updated))
  expect(await screen.findByText('Newly saved text a')).toBeTruthy()
  expect(refresh()).toBeEnabled()
  expect(screen.queryByText('Saved text a')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
})

it('offers a retry after a read failure and distinguishes a missing document', async () => {
  const read: jest.MockedFunction<Read> = jest.fn().mockRejectedValueOnce(Error('unavailable')).mockResolvedValueOnce(undefined).mockResolvedValue(document())
  const screen = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  await screen.findByText('source.savedSourceReadFailed')
  expect(screen.getByText('contextExperience.documentReader')).toBeVisible()
  expect(screen.queryByText('contextExperience.savedTextNotice')).toBeNull()
  await fireEvent.press(screen.getByLabelText('source.refreshSavedSource'))
  await screen.findByText('contextExperience.documentMissing')
  expect(screen.getByText('contextExperience.documentReader')).toBeVisible()
  expect(screen.queryByText('contextExperience.savedTextNotice')).toBeNull()
  await fireEvent.press(screen.getByLabelText('source.refreshSavedSource'))
  await screen.findByText('Saved text a')
  expect(screen.getByText('Document a')).toBeVisible()
  expect(screen.getByText('contextExperience.savedTextNotice')).toBeVisible()
})

const refreshFocusCases: { initial: 'ready' | 'error' | 'missing'; result: 'updated' | 'missing' | 'failed'; os: 'web' | 'android'; focus: 'trigger' | 'other' | 'move during wait' }[] = [
  { initial: 'ready', result: 'updated', os: 'web', focus: 'trigger' },
  { initial: 'ready', result: 'missing', os: 'web', focus: 'trigger' },
  { initial: 'ready', result: 'failed', os: 'web', focus: 'trigger' },
  { initial: 'ready', result: 'updated', os: 'web', focus: 'move during wait' },
  { initial: 'ready', result: 'updated', os: 'web', focus: 'other' },
  { initial: 'ready', result: 'updated', os: 'android', focus: 'trigger' },
  { initial: 'error', result: 'updated', os: 'web', focus: 'trigger' },
  { initial: 'missing', result: 'updated', os: 'web', focus: 'trigger' },
]

it.each(refreshFocusCases)('retains refresh focus from $initial to $result on $os with $focus focus', async ({ initial, result, os, focus }) => {
  jest.replaceProperty(Platform, 'OS', os)
  const ownerDocument = { activeElement: null as unknown }
  const heading = { focus: jest.fn() }
  heading.focus.mockImplementation(() => { ownerDocument.activeElement = heading })
  mockTitleTarget = heading
  const trigger = { ownerDocument }
  const other = {}
  const original = document()
  const before = JSON.stringify(original)
  const updated = { ...original, document: { ...original.document, updatedAt: 3 },
    chunks: original.chunks.map(chunk => ({ ...chunk, content: 'Updated saved text a' })) }
  const pending = deferred<KnowledgeLocalSource | undefined>()
  const read: jest.MockedFunction<Read> = jest.fn()
  if (initial === 'ready') read.mockResolvedValueOnce(original)
  else if (initial === 'missing') read.mockResolvedValueOnce(undefined)
  else read.mockRejectedValueOnce(Error('Synthetic initial read failure'))
  let focusAtRead: unknown
  read.mockImplementationOnce(() => { focusAtRead = ownerDocument.activeElement; return pending.promise })
  const screen = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  await screen.findByText(initial === 'ready' ? 'Saved text a' : initial === 'missing' ? 'contextExperience.documentMissing' : 'source.savedSourceReadFailed')
  ownerDocument.activeElement = focus === 'other' ? other : trigger
  await fireEvent(screen.getByLabelText('source.refreshSavedSource'), 'press', { currentTarget: trigger })
  const transfer = os === 'web' && focus !== 'other'
  expect(heading.focus).toHaveBeenCalledTimes(transfer ? 1 : 0)
  if (transfer) expect(heading.focus).toHaveBeenCalledWith({ preventScroll: true })
  const parked = transfer ? heading : focus === 'other' ? other : trigger
  expect(focusAtRead).toBe(parked)
  expect(ownerDocument.activeElement).toBe(parked)
  expect(screen.getByLabelText('source.refreshSavedSource')).toBeDisabled()
  if (focus === 'move during wait') ownerDocument.activeElement = other
  const retained = ownerDocument.activeElement
  await act(async () => {
    if (result === 'failed') pending.reject(Error('Synthetic refresh failure'))
    else pending.resolve(result === 'updated' ? updated : undefined)
  })
  expect(screen.getByText(result === 'updated' ? 'Updated saved text a' : result === 'missing' ? 'contextExperience.documentMissing' : 'contextExperience.documentRefreshFailed')).toBeVisible()
  expect(ownerDocument.activeElement).toBe(retained)
  expect(heading.focus).toHaveBeenCalledTimes(transfer ? 1 : 0)
  expect(read).toHaveBeenCalledTimes(2)
  expect(read.mock.calls.map(([request]) => request)).toEqual([{ type: 'knowledge', documentId: 'a' }, { type: 'knowledge', documentId: 'a' }])
  expect(JSON.stringify(original)).toBe(before)
  expect(mockBack).not.toHaveBeenCalled()
  expect(mockReplace).not.toHaveBeenCalled()
})

it.each([
  { outcome: 'updated', focus: 'details', expected: 'heading' },
  { outcome: 'missing', focus: 'details', expected: 'heading' },
  { outcome: 'unchanged', focus: 'details', expected: 'details' },
  { outcome: 'updated', focus: 'outside', expected: 'outside' },
  { outcome: 'updated', focus: 'moves outside on removal', expected: 'outside' },
  { outcome: 'updated', focus: 'route blurs on removal', expected: 'body' },
  { outcome: 'unmount', focus: 'details', expected: 'body' },
] as const)('handles Web reader focus for $outcome with $focus', async ({ outcome, focus, expected }) => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const body = {}, details = {}, outside = {}
  const ownerDocument = { body, activeElement: body }
  const heading = { isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = heading }) }
  mockTitleTarget = heading
  const native = require('react-native') as typeof import('react-native')
  const OriginalView = native.View
  function HeaderHost({ ref, ...props }: ViewProps & { ref?: Ref<View> }) {
    const [node] = useState(() => ({ ownerDocument, isConnected: true, contains: (target: unknown) => target === details }))
    useImperativeHandle(ref, () => node as unknown as View, [node])
    useLayoutEffect(() => () => {
      node.isConnected = false
      if (!node.contains(ownerDocument.activeElement)) return
      ownerDocument.activeElement = focus === 'moves outside on removal' ? outside : body
      if (focus === 'route blurs on removal') mockFocused = false
    }, [node])
    return <OriginalView {...props} />
  }
  jest.spyOn(native, 'View', 'get').mockReturnValue(function FocusHost(props: ViewProps) {
    return props.testID === 'knowledge-document-reader-header' ? <HeaderHost {...props} /> : <OriginalView {...props} />
  } as unknown as typeof OriginalView)

  const original = document()
  const updated = { ...original, document: { ...original.document, updatedAt: 3 },
    chunks: original.chunks.map(chunk => ({ ...chunk, content: 'Updated saved text a' })) }
  const pending = deferred<KnowledgeLocalSource | undefined>()
  const read: jest.MockedFunction<Read> = jest.fn().mockResolvedValueOnce(original).mockReturnValueOnce(pending.promise)
  const screen = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  await screen.findByText('Saved text a')
  const list = screen.getByTestId('knowledge-document-reader')
  await fireEvent.press(screen.getByLabelText('source.refreshSavedSource'))
  expect(screen.getByTestId('knowledge-document-reader')).toBe(list)
  expect(screen.getByLabelText('contextExperience.sourceDetails')).toBeVisible()
  ownerDocument.activeElement = focus === 'outside' ? outside : details

  if (outcome === 'unmount') await screen.unmount()
  await act(() => pending.resolve(outcome === 'unchanged' ? original : outcome === 'missing' ? undefined : updated))

  if (outcome === 'unchanged') expect(screen.getByTestId('knowledge-document-reader')).toBe(list)
  if (outcome === 'updated' || outcome === 'missing') expect(screen.getByTestId('knowledge-document-reader')).not.toBe(list)
  if (outcome === 'missing') expect(screen.getByText('contextExperience.documentMissing')).toBeVisible()
  if (outcome === 'updated') expect(screen.getByText('Updated saved text a')).toBeVisible()
  expect(ownerDocument.activeElement).toBe({ body, details, outside, heading }[expected])
  expect(heading.focus.mock.calls).toEqual(expected === 'heading' ? [[{ preventScroll: true }]] : [])
})

it('finds sections by heading and text locally, preserving the full reader position through search and clear', async () => {
  const data = document()
  const original = { ...data, chunks: [data.chunks[0],
    { ...data.chunks[0], id: 'second', headingPath: ['Work', 'Ｃａｆé'], ordinal: 1, content: 'Two lines,\nthree words' },
    { ...data.chunks[0], id: 'third', ordinal: 2, content: 'Look up Cafe\u0301 here' }] }
  const before = JSON.stringify(original)
  const read: jest.MockedFunction<Read> = jest.fn().mockResolvedValue(original)
  const move = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => {})
  const view = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  const list = () => view.getByTestId('knowledge-document-reader')
  async function measure() {
    await fireEvent(list(), 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 320, height: 400 } } })
    await fireEvent(list(), 'contentSizeChange', 320, 2000)
  }
  try {
    await view.findByText('Saved text a')
    await measure()
    await fireEvent.scroll(list(), { nativeEvent: { contentOffset: { x: 0, y: 610 }, contentSize: { width: 320, height: 2000 },
      layoutMeasurement: { width: 320, height: 400 } } })
    await fireEvent.press(view.getByRole('button', { name: 'common.search' }))
    const input = view.getByTestId('knowledge-section-search')
    await fireEvent.changeText(input, ' café ')
    expect(await view.findByText('Ｃａｆé')).toBeVisible()
    expect(view.getByText('Cafe\u0301')).toBeVisible()
    expect(view.getByTestId('knowledge-section-third')).toHaveTextContent('source.savedSectionLook up Cafe\u0301 here')
    expect(view.queryByText('Saved text a')).toBeNull()
    expect(view.getByTestId('knowledge-section-count')).toHaveTextContent('2 / 3')
    await fireEvent.changeText(input, 'lines, three')
    expect(await view.findByTestId('knowledge-section-second')).toBeVisible()
    expect(view.queryByTestId('knowledge-section-third')).toBeNull()
    await fireEvent.changeText(input, 'absent')
    expect(await view.findByText('capabilityExperience.noResults')).toBeVisible()
    expect(view.getByTestId('knowledge-section-search')).toBe(input)
    move.mockClear()
    await fireEvent.changeText(input, '')
    await measure()
    expect(move).toHaveBeenLastCalledWith({ offset: 610, animated: false })
    expect(view.getByText('Saved text a')).toBeVisible()
    await fireEvent.press(view.getByLabelText('back'))
    expect(view.queryByTestId('knowledge-section-search')).toBeNull()
    expect(mockReplace).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(original)).toBe(before)
  } finally { move.mockRestore(); await view.unmount() }
})

it('rechecks the query against refreshed text and drops it on another document, even with the same timestamp', async () => {
  const data = document()
  const updated = { ...data, chunks: [{ ...data.chunks[0], content: 'New text' }] }
  const read: jest.MockedFunction<Read> = jest.fn().mockResolvedValueOnce(data).mockResolvedValueOnce(updated)
    .mockResolvedValueOnce(document('b')).mockResolvedValueOnce({ ...data, chunks: [] })
  const page = (id: string) => <KnowledgeDocumentScreen documentId={id} readLocalSource={read} />
  const view = await render(page('a'))
  await fireEvent.press(await view.findByRole('button', { name: 'common.search' }))
  await fireEvent.changeText(view.getByTestId('knowledge-section-search'), 'saved')
  expect(await view.findByTestId('knowledge-section-chunk-a')).toHaveTextContent('source.savedSectionSaved text a')
  await fireEvent.press(view.getByLabelText('source.refreshSavedSource'))
  expect(await view.findByText('capabilityExperience.noResults')).toBeVisible()
  expect(view.getByTestId('knowledge-section-search').props.value).toBe('saved')
  await view.rerender(page('b'))
  expect(await view.findByText('Saved text b')).toBeVisible()
  expect(view.queryByTestId('knowledge-section-search')).toBeNull()
  await view.rerender(page('a'))
  expect(await view.findByText('source.noSavedText')).toBeVisible()
  expect(view.queryByRole('button', { name: 'common.search' })).toBeNull()
  expect(read).toHaveBeenCalledTimes(4)
})

it('preserves Web input through scroll restoration and closes with Escape outside composition', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  mockTitleTarget = { focus: jest.fn() }
  const read: Read = async () => document()
  const view = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  await fireEvent.press(await view.findByRole('button', { name: 'common.search' }))
  const input = view.getByTestId('knowledge-section-search')
  const preventDefault = jest.fn()
  await fireEvent(input, 'keyPress', { nativeEvent: { key: 'Escape', isComposing: true }, preventDefault })
  expect(view.getByTestId('knowledge-section-search')).toBe(input)
  expect(preventDefault).not.toHaveBeenCalled()
  expect(view.getByTestId('knowledge-document-reader').props.keyboardDismissMode).toBe('none')
  await fireEvent(input, 'keyPress', { nativeEvent: { key: 'Escape' }, preventDefault })
  expect(preventDefault).toHaveBeenCalledTimes(1)
  expect(view.queryByTestId('knowledge-section-search')).toBeNull()
  expect(mockTitleTarget.focus).toHaveBeenCalledWith({ preventScroll: true })
})

it('keeps matches on refresh failure and drops both query and controls when the document disappears', async () => {
  const read: jest.MockedFunction<Read> = jest.fn().mockResolvedValueOnce(document()).mockRejectedValueOnce(Error('offline'))
    .mockResolvedValueOnce(undefined).mockResolvedValueOnce(document())
  const view = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  await fireEvent.press(await view.findByRole('button', { name: 'common.search' }))
  await fireEvent.changeText(view.getByTestId('knowledge-section-search'), 'saved')
  const hit = await view.findByText('Saved')
  const refresh = () => fireEvent.press(view.getByLabelText('source.refreshSavedSource'))
  await refresh()
  expect(await view.findByText('contextExperience.documentRefreshFailed')).toBeVisible()
  expect(view.getByText('Saved')).toBe(hit)
  await refresh()
  expect(await view.findByText('contextExperience.documentMissing')).toBeVisible()
  expect(view.queryByTestId('knowledge-section-search')).toBeNull()
  await refresh()
  expect(await view.findByText('Saved text a')).toBeVisible()
  expect(view.queryByTestId('knowledge-section-search')).toBeNull()
})

it('rejects a mismatched reader result and makes no request for a missing route identity', async () => {
  const read: jest.MockedFunction<Read> = jest.fn<ReturnType<Read>, Parameters<Read>>(async () => document('b'))
  const screen = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  await screen.findByText('contextExperience.documentMissing')
  expect(screen.queryByText('Saved text b')).toBeNull()
  await screen.rerender(<KnowledgeDocumentScreen documentId="" readLocalSource={read} />)
  expect(read).toHaveBeenCalledTimes(1)
})

it.each(['close', 'same batch', 'reopen', 'refocus', 'switch'] as const)(
  'ignores late search input after %s and keeps the current field usable', async change => {
    const read: Read = async reference => reference.type === 'knowledge' ? document(reference.documentId) : undefined
    const page = (id = 'a') => <KnowledgeDocumentScreen documentId={id} readLocalSource={read} />
    const view = await render(page())
    const open = async () => fireEvent.press(await view.findByRole('button', { name: 'common.search' }))
    const field = () => view.getByTestId('knowledge-section-search')
    await open()
    const late = field().props.onChangeText
    if (change === 'same batch') await act(() => { mockReaderBack(); late('old') })
    else {
      if (change === 'refocus') {
        mockFocused = false
        await view.rerender(page())
        mockFocused = true
        await view.rerender(page())
      } else {
        await fireEvent.press(view.getByLabelText('back'))
        if (change === 'switch') await view.rerender(page('b'))
        if (change !== 'close') await open()
      }
      await act(() => late('old'))
    }
    if (change === 'close' || change === 'same batch') {
      expect(view.queryByTestId('knowledge-section-search')).toBeNull()
      await open()
    }
    expect(field().props.value).toBe('')
    await fireEvent.changeText(field(), 'Saved')
    expect(field().props.value).toBe('Saved')
    expect(mockReplace).not.toHaveBeenCalled()
  },
)

it.each(['blur', 'refocus', 'document', 'unmount'] as const)(
  'does not let obsolete Back handlers leave the active route after %s', async change => {
    const add = jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove: jest.fn() })
    const read: Read = async () => document()
    const page = (id = 'a') => <KnowledgeDocumentScreen documentId={id} readLocalSource={read} />
    const view = await render(page())
    const back = mockReaderBack
    const systemBack = add.mock.calls[0][1]
    if (change === 'unmount') await view.unmount()
    else if (change === 'document') await view.rerender(page('b'))
    else {
      mockFocused = false
      if (change === 'refocus') {
        await view.rerender(page())
        mockFocused = true
        await view.rerender(page())
      }
    }
    await act(() => { back() })
    expect(mockReplace).not.toHaveBeenCalled()
    mockCanGoBack = true
    expect(systemBack({ type: 'hardwareBackPress', timeStamp: 1 })).toBe(false)
    expect(mockBack).not.toHaveBeenCalled()
    if (change === 'unmount') return
    mockFocused = true
    await fireEvent.press(view.getByLabelText('back'))
    expect(mockBack).toHaveBeenCalledTimes(1)
  },
)

it('uses the active system Back handler to close search before leaving the document', async () => {
  const add = jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove: jest.fn() })
  const read: Read = async () => document()
  const view = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  const back = () => add.mock.calls[add.mock.calls.length - 1][1]({ type: 'hardwareBackPress', timeStamp: 1 })
  await fireEvent.press(await view.findByRole('button', { name: 'common.search' }))
  await act(() => { expect(back()).toBe(true) })
  expect(view.queryByTestId('knowledge-section-search')).toBeNull()
  expect(mockReplace).not.toHaveBeenCalled()
  await act(() => { expect(back()).toBe(true) })
  expect(mockReplace).toHaveBeenCalledWith('/settings/knowledge')
})

it('ignores Escape and input after blur without moving Web focus or discarding the query', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  mockTitleTarget = { focus: jest.fn() }
  const read: Read = async () => document()
  const view = await render(<KnowledgeDocumentScreen documentId="a" readLocalSource={read} />)
  await fireEvent.press(await view.findByRole('button', { name: 'common.search' }))
  const field = view.getByTestId('knowledge-section-search')
  await fireEvent.changeText(field, 'Saved')
  mockFocused = false
  const preventDefault = jest.fn()
  await fireEvent.changeText(field, 'late')
  await fireEvent(field, 'keyPress', { nativeEvent: { key: 'Escape' }, preventDefault })
  expect(preventDefault).not.toHaveBeenCalled()
  expect(mockTitleTarget.focus).not.toHaveBeenCalled()
  expect(view.getByTestId('knowledge-section-search').props.value).toBe('Saved')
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
