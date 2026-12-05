import { act, fireEvent, render, within } from '@testing-library/react-native'
import { router } from 'expo-router'
import { useImperativeHandle, useLayoutEffect, type Ref } from 'react'
import type { DocumentRepository, DocumentSummary } from '@/modules/documents'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import { FlatList, Platform, type TextInput, type View, type ViewProps } from 'react-native'
import DocumentLibraryScreen from './DocumentLibraryScreen'
import * as presentation from './documentLibraryPresentation'

let mockFamily: CanonicalThemeId = 'minimal'
let mockFocused = true
let mockFocusEvents: { focus: () => void; blur: () => void } | undefined
let mockLanguage = 'zh-CN'
let mockSortTrigger: View | undefined
let mockSearchInput: TextInput | undefined
let mockPageTitle: View | undefined
let mockUseActualSearch = false
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), canGoBack: () => false, replace: jest.fn() },
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(() => {
    let cleanup = mockFocused ? effect() : undefined
    const blur = () => { cleanup?.(); cleanup = undefined }
    const events = { focus: () => { cleanup = effect() }, blur }
    mockFocusEvents = events
    return () => {
      blur()
      if (mockFocusEvents === events) mockFocusEvents = undefined
    }
  }, [effect, mockFocused]),
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: { number: number }) =>
  key === 'documents.sameTimeNumber' ? `第 ${options?.number} 份` : key, i18n: { language: mockLanguage } }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({
  colors: require('@/theme/colors').getColors('light', mockFamily), canonicalThemeId: mockFamily,
}) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: { fine: 1, regular: 2 } }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/hooks/useThemeMotion', () => ({ useThemeMotion: () => ({ from: { translateY: 0 }, transition: {} }) }))
jest.mock('@/components/ui/FeedbackGlyph', () => ({ FeedbackGlyph: require('react-native').View }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({
  ThemeDetailFrame: ({ titleRef, actions, children }: { titleRef?: Ref<View>; actions: React.ReactNode; children: React.ReactNode }) => {
    require('react').useImperativeHandle(titleRef, () => mockPageTitle ?? null)
    return <>{actions}{children}</>
  },
}))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, TextInput, View } = require('react-native')
  const { useImperativeHandle } = require('react') as typeof import('react')
  return {
    IslePressable: ({ ref, ...props }: React.ComponentProps<typeof import('react-native').Pressable>) => {
      useImperativeHandle(ref, () => props.testID === 'document-sort-toggle' ? mockSortTrigger! : null!)
      return <Pressable {...props} />
    },
    IsleMotionFrame: View,
    IsleSearchField: ({ inputRef, ...props }: import('@/components/ui/isle/SearchField').IsleSearchFieldProps) => {
      useImperativeHandle(inputRef, () => mockSearchInput!)
      if (mockUseActualSearch) {
        const { IsleSearchField } = jest.requireActual('@/components/ui/isle/SearchField') as typeof import('@/components/ui/isle/SearchField')
        return <IsleSearchField {...props} />
      }
      return <TextInput {...props} />
    },
    IsleButton: ({ label, ...props }: any) => <Pressable accessibilityRole="button" accessibilityLabel={label} {...props}><Text>{label}</Text></Pressable>,
  }
})

function repository(list: jest.Mock) { return { list } as unknown as DocumentRepository }
function summaries(): DocumentSummary[] {
  return [{ id: 'first', title: 'First idea', updatedAt: 10 }, { id: 'second', title: 'Second idea', updatedAt: 20 }] as DocumentSummary[]
}
beforeEach(() => {
  jest.clearAllMocks(); mockFamily = 'minimal'; mockFocused = true; mockLanguage = 'zh-CN'
  mockSortTrigger = undefined; mockSearchInput = undefined; mockPageTitle = undefined; mockUseActualSearch = false
})

it('explicitly centers the empty-catalog action across theme button implementations', async () => {
  const view = await render(<DocumentLibraryScreen repository={repository(jest.fn().mockResolvedValue([]))} />)
  expect(view.getByTestId('document-library-create')).toHaveStyle({ alignSelf: 'center' })
})

it('opens the exact same-title document by its distinct accessible name even after sorting', async () => {
  const first = { id: 'internal-first', title: '项目笔记', createdAt: 1, updatedAt: 60_010 }
  const second = { ...first, id: 'internal-second', createdAt: 2, updatedAt: 60_020 }
  const older = { ...first, id: 'internal-older', updatedAt: 0 }
  const unique = { ...first, id: 'unique', title: '便签' }
  const view = await render(<DocumentLibraryScreen repository={repository(jest.fn().mockResolvedValue([second, older, first, unique]))} />)
  const latestTime = new Date(second.updatedAt).toLocaleString('zh-CN')
  const latestName = `项目笔记 · ${latestTime} · 第 2 份`
  expect(within(await view.findByRole('button', { name: latestName })).getByText(`${latestTime} · 第 2 份`)).toBeVisible()
  expect(view.getByRole('button', { name: `项目笔记 · ${latestTime} · 第 1 份` })).toBeEnabled()
  expect(view.getByRole('button', { name: `项目笔记 · ${new Date(0).toLocaleString('zh-CN')}` })).toBeEnabled()
  expect(view.getByRole('button', { name: unique.title })).toBeEnabled()
  expect(view.queryByText(/internal-/)).toBeNull()
  await fireEvent.press(view.getByTestId('document-sort-toggle'))
  await fireEvent.press(view.getByTestId('document-sort-title'))
  await fireEvent.press(view.getByRole('button', { name: latestName }))
  expect(router.push).toHaveBeenLastCalledWith({ pathname: '/documents/edit', params: { id: 'internal-second' } })
})

it('uses a busy list placeholder on the first read instead of claiming the library is empty', async () => {
  let finish!: (rows: DocumentSummary[]) => void
  const list = jest.fn(() => new Promise<DocumentSummary[]>(resolve => { finish = resolve }))
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  expect(view.getByTestId('document-library-loading').props.accessibilityState.busy).toBe(true)
  expect(view.queryByText('documents.emptyTitle')).toBeNull()
  await act(() => finish([]))
  expect(view.queryByTestId('document-library-loading')).toBeNull()
  expect(view.getByText('documents.emptyTitle')).toBeTruthy()
})

it('retains the loaded catalog and search on refresh failure, then searches the updated titles on retry', async () => {
  let reject!: (error: Error) => void
  const [first, second] = summaries()
  const list = jest.fn().mockResolvedValueOnce([first, second])
    .mockImplementationOnce(() => new Promise<DocumentSummary[]>((_resolve, fail) => { reject = fail }))
    .mockResolvedValueOnce([{ ...first, title: 'Second outline' }, { ...second, title: 'Renamed plan' }])
  const repo = repository(list)
  const page = () => <DocumentLibraryScreen repository={repo} />
  const view = await render(page())
  const search = view.getByLabelText('documents.search')
  await fireEvent.changeText(search, 'second')
  const row = view.getByTestId('document-row-second')
  mockFocused = false; await view.rerender(page())
  mockFocused = true; await view.rerender(page())
  expect(view.getByTestId('document-row-second')).toBe(row)
  expect(view.getByTestId('document-library-status').props.phase).toBe('pending')
  expect(view.queryByTestId('document-library-loading')).toBeNull()
  expect(view.queryByText('documents.emptyTitle')).toBeNull()
  await act(() => reject(new Error('Read failed')))
  expect(view.getByRole('alert')).toHaveTextContent('documents.refreshFailed')
  expect(view.getByTestId('document-row-second')).toBe(row)
  expect(view.getByLabelText('documents.search')).toBe(search)
  expect(search.props.value).toBe('second')
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(view.queryByRole('alert')).toBeNull()
  expect(view.getByLabelText('documents.search').props.value).toBe('second')
  expect(view.getByRole('button', { name: 'Second outline' })).toBeTruthy()
  expect(view.queryByTestId('document-row-second')).toBeNull()
  expect(list).toHaveBeenCalledTimes(3)
})

it('keeps unchanged rows on same-day focus and updates recency after local midnight without a route render', async () => {
  const firstDay = new Date(2026, 11, 6, 12).getTime()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(firstDay)
  const buildRows = jest.spyOn(presentation, 'buildDocumentCatalogRows')
  try {
    const document = { id: 'document', title: 'Plan', createdAt: firstDay, updatedAt: firstDay }
    const list = jest.fn(async () => [{ ...document }])
    const repo = repository(list)
    const view = await render(<DocumentLibraryScreen repository={repo} />)
    const { focus, blur } = mockFocusEvents!
    async function refocus(at: number) {
      blur()
      clock.mockReturnValue(at)
      // The ready response can be batched with the initial loading update.
      await act(async () => { focus(); await Promise.resolve() })
    }
    const initialBuilds = buildRows.mock.calls.length
    expect(view.getByText('taskWorkspace.catalog.today')).toBeTruthy()

    await refocus(new Date(2026, 11, 6, 18).getTime())
    expect(list).toHaveBeenCalledTimes(2)
    expect(buildRows).toHaveBeenCalledTimes(initialBuilds)

    await refocus(new Date(2026, 11, 7, 9).getTime())
    expect(list).toHaveBeenCalledTimes(3)
    expect(view.queryByText('taskWorkspace.catalog.today')).toBeNull()
    expect(view.getByText('taskWorkspace.catalog.week')).toBeTruthy()
    expect(view.getByRole('button', { name: document.title })).toBeTruthy()
  } finally {
    buildRows.mockRestore()
    clock.mockRestore()
  }
})

it('restores the catalog and query after route replacement, then retains the new view through failure and retry', async () => {
  let reject!: (error: Error) => void
  const list = jest.fn().mockResolvedValueOnce(summaries())
    .mockImplementationOnce(() => new Promise<DocumentSummary[]>((_resolve, fail) => { reject = fail }))
    .mockResolvedValueOnce(summaries())
  const repo = repository(list)
  const original = await render(<DocumentLibraryScreen repository={repo} />)
  await fireEvent.changeText(original.getByLabelText('documents.search'), 'second')
  await original.unmount()
  const returned = await render(<DocumentLibraryScreen repository={repo} />)
  const search = returned.getByLabelText('documents.search')
  const row = returned.getByTestId('document-row-second')
  expect(search.props.value).toBe('second')
  expect(returned.queryByTestId('document-row-first')).toBeNull()
  expect(returned.queryByTestId('document-library-loading')).toBeNull()
  expect(returned.getByTestId('document-library-status').props.phase).toBe('pending')
  await act(() => reject(new Error('Read failed')))
  expect(returned.getByRole('alert')).toHaveTextContent('documents.refreshFailed')
  expect(returned.getByTestId('document-row-second')).toBe(row)
  expect(returned.getByLabelText('documents.search')).toBe(search)
  await fireEvent.press(returned.getByRole('button', { name: 'common.retry' }))
  expect(returned.queryByRole('alert')).toBeNull()
  expect(returned.getByTestId('document-row-second')).toBe(row)
  expect(returned.getByLabelText('documents.search').props.value).toBe('second')
  expect(list).toHaveBeenCalledTimes(3)
})

it('isolates cached catalog state by repository when the active repository changes', async () => {
  let finish!: (rows: DocumentSummary[]) => void
  const first = repository(jest.fn().mockResolvedValue(summaries()))
  const second = repository(jest.fn(() => new Promise<DocumentSummary[]>(resolve => { finish = resolve })))
  const view = await render(<DocumentLibraryScreen repository={first} />)
  await fireEvent.changeText(view.getByLabelText('documents.search'), 'second')
  await view.rerender(<DocumentLibraryScreen repository={second} />)
  expect(view.getByLabelText('documents.search').props.value).toBe('')
  expect(view.queryByTestId('document-library-catalog')).toBeNull()
  expect(view.getByTestId('document-library-loading')).toBeTruthy()
  await act(() => finish([{ ...summaries()[0], title: 'Another library' }]))
  expect(view.getByRole('button', { name: 'Another library' })).toBeTruthy()
  await view.rerender(<DocumentLibraryScreen repository={first} />)
  expect(view.getByLabelText('documents.search').props.value).toBe('second')
  expect(view.getByTestId('document-row-second')).toBeTruthy()
  expect(view.queryByRole('button', { name: 'Another library' })).toBeNull()
})

it('does not publish an abandoned read into the catalog restored by a replacement route', async () => {
  let finish!: (rows: DocumentSummary[]) => void
  const latest = [{ ...summaries()[0], title: 'Current catalog' }]
  const list = jest.fn().mockImplementationOnce(() => new Promise<DocumentSummary[]>(resolve => { finish = resolve }))
    .mockResolvedValue(latest)
  const repo = repository(list)
  const abandoned = await render(<DocumentLibraryScreen repository={repo} />)
  const signal = list.mock.calls[0][0].signal as AbortSignal
  await abandoned.unmount()
  expect(signal.aborted).toBe(true)
  const current = await render(<DocumentLibraryScreen repository={repo} />)
  await act(() => finish(summaries()))
  expect(current.getByRole('button', { name: 'Current catalog' })).toBeTruthy()
  expect(current.queryByRole('button', { name: 'Second idea' })).toBeNull()
  await current.unmount()
  const restored = await render(<DocumentLibraryScreen repository={repo} />)
  expect(restored.getByRole('button', { name: 'Current catalog' })).toBeTruthy()
  expect(restored.queryByRole('button', { name: 'Second idea' })).toBeNull()
})

it('ignores a cancelled refresh even when a newer focused read has already completed', async () => {
  let finish!: (rows: DocumentSummary[]) => void
  const latest = [{ ...summaries()[0], title: 'Latest catalog' }]
  const list = jest.fn().mockResolvedValueOnce(summaries())
    .mockImplementationOnce(() => new Promise<DocumentSummary[]>(resolve => { finish = resolve }))
    .mockResolvedValueOnce(latest)
  const repo = repository(list)
  const page = () => <DocumentLibraryScreen repository={repo} />
  const view = await render(page())
  mockFocused = false; await view.rerender(page())
  mockFocused = true; await view.rerender(page())
  const signal = list.mock.calls[1][0].signal as AbortSignal
  mockFocused = false; await view.rerender(page())
  expect(signal.aborted).toBe(true)
  mockFocused = true; await view.rerender(page())
  await act(() => finish(summaries()))
  expect(view.getByRole('button', { name: 'Latest catalog' })).toBeTruthy()
  expect(view.queryByRole('button', { name: 'Second idea' })).toBeNull()
})

it('gives an empty local library a clear creation action, without creating or sending anything automatically', async () => {
  const list = jest.fn().mockResolvedValue([])
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  expect(view.getByText('documents.emptyTitle')).toBeTruthy()
  expect(view.queryByText('documents.empty')).toBeNull()
  expect(view.queryByTestId('document-new')).toBeNull()
  expect(view.queryByLabelText('documents.search')).toBeNull()
  expect(view.queryByText('documents.libraryNotice')).toBeNull()
  await fireEvent.press(view.getByTestId('document-library-storage-toggle'))
  expect(view.getByText('documents.libraryNotice')).toBeTruthy()
  expect(view.getByTestId('document-library-storage-toggle').props.accessibilityState.expanded).toBe(true)
  expect(router.push).not.toHaveBeenCalled()
  await fireEvent.press(view.getByTestId('document-library-create'))
  expect(router.push).toHaveBeenCalledWith('/documents/edit')
})

it('preserves the search input and catalog across every family and clears only the query', async () => {
  const list = jest.fn().mockResolvedValue(summaries())
  const repo = repository(list)
  const view = await render(<DocumentLibraryScreen repository={repo} />)
  const search = view.getByLabelText('documents.search')
  expect(view.queryByTestId('document-library-count')).toBeNull()
  await fireEvent.changeText(search, 'second')
  expect(view.getByTestId('document-library-count')).toHaveTextContent('documents.searchMatches')
  for (const family of CANONICAL_THEME_IDS) {
    mockFamily = family
    await view.rerender(<DocumentLibraryScreen repository={repo} />)
    expect(view.getByLabelText('documents.search')).toBe(search)
    expect(search.props.value).toBe('second')
    expect(view.getByRole('button', { name: 'Second idea' })).toBeTruthy()
    expect(view.queryByRole('button', { name: 'First idea' })).toBeNull()
  }
  await fireEvent.changeText(search, 'not present')
  expect(view.getByText('documents.noMatches')).toBeTruthy()
  await fireEvent.press(view.getByTestId('document-library-clear'))
  expect(search.props.value).toBe('')
  expect(view.queryByTestId('document-library-count')).toBeNull()
  expect(view.getByRole('button', { name: 'First idea' })).toBeTruthy()
  expect(list).toHaveBeenCalledTimes(1)
  expect(router.push).not.toHaveBeenCalled()
})

it.each(['search', 'title', 'another control'] as const)('keeps Web keyboard focus on %s after clearing an unmatched query', async target => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const otherControl = {}
  const ownerDocument = { activeElement: otherControl }
  const button = { ownerDocument }
  const input = { focus: jest.fn(() => { ownerDocument.activeElement = input }) }
  const title = { focus: jest.fn(() => { ownerDocument.activeElement = title }) }
  mockSearchInput = input as unknown as TextInput
  mockPageTitle = title as unknown as View
  const list = jest.fn().mockResolvedValueOnce(summaries()).mockResolvedValue([])
  const repo = repository(list)
  try {
    const view = await render(<DocumentLibraryScreen repository={repo} />)
    await fireEvent.changeText(view.getByLabelText('documents.search'), 'not present')
    if (target === 'title') {
      mockFocused = false
      await view.rerender(<DocumentLibraryScreen repository={repo} />)
      mockFocused = true
      await view.rerender(<DocumentLibraryScreen repository={repo} />)
      expect(list).toHaveBeenCalledTimes(2)
      expect(view.getByLabelText('documents.search').props.value).toBe('not present')
    }
    ownerDocument.activeElement = target === 'another control' ? otherControl : button
    // Keep the actual currentTarget identity; the touch shortcut deep-merges a new object.
    await fireEvent(view.getByTestId('document-library-clear'), 'press', { currentTarget: button, nativeEvent: { detail: 0 } })
    expect(view.queryByTestId('document-library-clear')).toBeNull()
    expect(router.push).not.toHaveBeenCalled()
    expect(list).toHaveBeenCalledTimes(target === 'title' ? 2 : 1)
    if (target === 'title') {
      expect(view.queryByLabelText('documents.search')).toBeNull()
      expect(view.getByTestId('document-library-create')).toBeTruthy()
      expect(ownerDocument.activeElement).toBe(title)
    } else {
      expect(view.getByLabelText('documents.search').props.value).toBe('')
      expect(view.getByRole('button', { name: 'First idea' })).toBeTruthy()
      expect(ownerDocument.activeElement).toBe(target === 'search' ? input : otherControl)
    }
  } finally { platform.restore() }
})

it.each([
  ...CANONICAL_THEME_IDS.map(family => ({ family, target: 'search' as const })),
  { family: 'minimal', target: 'title' },
  { family: 'minimal', target: 'another control' },
] as const)('keeps Web focus on $target after the $family search icon clears the query once', async ({ family, target }) => {
  mockFamily = family
  mockUseActualSearch = true
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined)
  const ownerDocument = { activeElement: null as object | null }
  const clear = { ownerDocument, matches: () => true }
  const otherControl = { ownerDocument, matches: () => true }
  ownerDocument.activeElement = target === 'another control' ? otherControl : clear
  const input = { focus: jest.fn(() => { ownerDocument.activeElement = input }) }
  const title = { focus: jest.fn(() => { ownerDocument.activeElement = title }) }
  mockSearchInput = input as unknown as TextInput
  mockPageTitle = title as unknown as View
  const native = require('react-native') as typeof import('react-native')
  const OriginalView = native.View
  function SearchControl({ ref, ...props }: ViewProps & { ref?: Ref<View> }) {
    useImperativeHandle(ref, () => ({ ownerDocument, contains: (node: unknown) => node === clear }) as unknown as View)
    return <OriginalView {...props} />
  }
  const viewHost = jest.spyOn(native, 'View', 'get').mockReturnValue(function FocusHost(props: ViewProps) {
    return props.testID === 'document-library-search-control' ? <SearchControl {...props} /> : <OriginalView {...props} />
  } as unknown as typeof OriginalView)
  const list = jest.fn().mockResolvedValueOnce(summaries()).mockResolvedValue([])
  const repo = repository(list)
  try {
    const view = await render(<DocumentLibraryScreen repository={repo} />)
    await fireEvent.changeText(view.getByLabelText('documents.search'), 'second')
    if (target === 'title') {
      mockFocused = false
      await view.rerender(<DocumentLibraryScreen repository={repo} />)
      mockFocused = true
      await view.rerender(<DocumentLibraryScreen repository={repo} />)
    }
    scroll.mockClear()
    const control = within(view.getByTestId('document-library-commands'))
    await fireEvent.press(control.getByRole('button', { name: 'common.clearSearch' }))
    if (target === 'title') expect(view.queryByTestId('document-library-commands')).toBeNull()
    else {
      expect(control.queryByRole('button', { name: 'common.clearSearch' })).toBeNull()
      expect(view.getByLabelText('documents.search').props.value).toBe('')
    }
    expect(scroll.mock.calls).toEqual([[{ offset: 0, animated: false }]])
    expect(router.push).not.toHaveBeenCalled()
    expect(list).toHaveBeenCalledTimes(target === 'title' ? 2 : 1)
    expect(ownerDocument.activeElement).toBe(target === 'search' ? input : target === 'title' ? title : otherControl)
  } finally { viewHost.mockRestore(); scroll.mockRestore(); platform.restore() }
})

it('keeps read errors visible and retries the repository instead of substituting an empty library', async () => {
  const list = jest.fn().mockRejectedValueOnce(new Error('Read failed')).mockResolvedValueOnce(summaries())
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  expect(view.getByRole('alert')).toHaveTextContent('documents.loadFailed')
  expect(view.queryByText('documents.emptyTitle')).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(view.queryByRole('alert')).toBeNull()
  expect(view.getByRole('button', { name: 'First idea' })).toBeTruthy()
  expect(list).toHaveBeenCalledTimes(2)
})

it('aborts the owned read on exit and ignores a late result', async () => {
  let finish!: (rows: DocumentSummary[]) => void
  const list = jest.fn((_options: { signal: AbortSignal }) => new Promise<DocumentSummary[]>(resolve => { finish = resolve }))
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  const signal = list.mock.calls[0][0].signal as AbortSignal
  await view.unmount()
  expect(signal.aborted).toBe(true)
  await act(() => finish(summaries()))
  expect(router.push).not.toHaveBeenCalled()
})

it('sorts the existing catalog without re-reading it and retains the chosen sort when returning', async () => {
  const list = jest.fn().mockResolvedValue(summaries())
  const repo = repository(list)
  const view = await render(<DocumentLibraryScreen repository={repo} />)
  expect(view.getAllByTestId(/^document-row-/).map(row => row.props.testID)).toEqual(['document-row-second', 'document-row-first'])
  expect(view.queryByTestId('document-sort-title')).toBeNull()
  await fireEvent.press(view.getByTestId('document-sort-toggle'))
  await fireEvent.press(view.getByTestId('document-sort-title'))
  expect(view.getAllByTestId(/^document-row-/).map(row => row.props.testID)).toEqual(['document-row-first', 'document-row-second'])
  await fireEvent.press(view.getByTestId('document-row-second'))
  expect(list).toHaveBeenCalledTimes(1)
  await view.unmount()
  const returned = await render(<DocumentLibraryScreen repository={repo} />)
  await fireEvent.press(returned.getByTestId('document-sort-toggle'))
  expect(returned.getByTestId('document-sort-title').props.accessibilityState.checked).toBe(true)
  expect(returned.getByTestId('document-row-second').props.accessibilityState.selected).toBe(true)
  expect(router.push).toHaveBeenCalledWith({ pathname: '/documents/edit', params: { id: 'second' } })
})

it('reapplies the current language to title matches and order without re-reading the catalog', async () => {
  mockLanguage = 'en'
  const list = jest.fn().mockResolvedValue([
    { id: 'upper', title: 'I plan', updatedAt: 10, createdAt: 10 },
    { id: 'lower', title: 'i plan', updatedAt: 10, createdAt: 10 },
  ])
  const repo = repository(list)
  const page = () => <DocumentLibraryScreen repository={repo} />
  const view = await render(page())
  const search = () => view.getByLabelText('documents.search')
  const rowIds = () => view.getAllByTestId(/^document-row-/).map(row => row.props.testID)
  await fireEvent.press(view.getByTestId('document-sort-toggle'))
  await fireEvent.press(view.getByTestId('document-sort-title'))
  await fireEvent.changeText(search(), 'i')
  expect(rowIds()).toEqual(['document-row-lower', 'document-row-upper'])

  mockLanguage = 'tr'
  await view.rerender(page())
  expect(search().props.value).toBe('i')
  expect(rowIds()).toEqual(['document-row-lower'])
  await fireEvent.changeText(search(), ' I ')
  expect(rowIds()).toEqual(['document-row-upper'])
  await fireEvent.changeText(search(), '')
  expect(rowIds()).toEqual(['document-row-upper', 'document-row-lower'])
  expect(list).toHaveBeenCalledTimes(1)
})

it.each(['select option', 'select with other focus', 'cancel option', 'cancel on toggle'] as const)('keeps Web sorting focus when users %s', async action => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const body = {}, option = {}, otherControl = {}
  const host = { activeElement: body, body }
  const trigger = { focus: jest.fn(() => { host.activeElement = trigger }) }
  const choices = { ownerDocument: host, contains: (element: object | null) => element === option }
  mockSortTrigger = trigger as unknown as View
  const native = require('react-native') as typeof import('react-native')
  const OriginalView = native.View
  function SortChoices({ ref, ...props }: ViewProps & { ref?: Ref<View> }) {
    useImperativeHandle(ref, () => choices as unknown as View)
    useLayoutEffect(() => () => {
      if (choices.contains(host.activeElement)) host.activeElement = body
    }, [])
    return <OriginalView {...props} />
  }
  const viewHost = jest.spyOn(native, 'View', 'get').mockReturnValue(function FocusHost(props: ViewProps) {
    return props.accessibilityRole === 'radiogroup' ? <SortChoices {...props} /> : <OriginalView {...props} />
  } as unknown as typeof OriginalView)
  try {
    const view = await render(<DocumentLibraryScreen repository={repository(jest.fn().mockResolvedValue(summaries()))} />)
    await fireEvent.press(view.getByTestId('document-sort-toggle'))
    const toggle = view.getByTestId('document-sort-toggle')
    const title = view.getByRole('radio', { name: 'documents.sortTitle' })
    const selecting = action.startsWith('select')
    host.activeElement = action === 'select with other focus' ? otherControl : action === 'cancel on toggle' ? trigger : option
    if (selecting) {
      await fireEvent.press(title)
    } else {
      const target = action === 'cancel on toggle' ? toggle : title
      const event = { key: 'Escape', preventDefault: jest.fn(), stopPropagation: jest.fn() }
      await fireEvent(target, 'keyDown', { ...event, nativeEvent: { isComposing: true } })
      expect(view.queryByRole('radio', { name: 'documents.sortTitle' })).toBeTruthy()
      expect(event.preventDefault).not.toHaveBeenCalled()
      await fireEvent(target, 'keyDown', event)
      expect(event.preventDefault).toHaveBeenCalledTimes(1)
      expect(event.stopPropagation).toHaveBeenCalledTimes(1)
    }
    expect(view.queryByRole('radio', { name: 'documents.sortTitle' })).toBeNull()
    expect(view.getAllByTestId(/^document-row-/).map(row => row.props.testID)).toEqual(selecting
      ? ['document-row-first', 'document-row-second'] : ['document-row-second', 'document-row-first'])
    expect(host.activeElement).toBe(action === 'select with other focus' ? otherControl : trigger)
  } finally {
    viewHost.mockRestore()
    platform.restore()
  }
})

it('finds titles across Unicode forms without changing the displayed title or query', async () => {
  mockLanguage = 'ja'
  const title = 'Cafe\u0301 \uFF30\uFF4C\uFF41\uFF4E'
  const kanaTitle = '\u30AC\u30A4\u30C9'
  const list = jest.fn().mockResolvedValue([
    { id: 'plan', title, updatedAt: 20, createdAt: 1 },
    { id: 'guide', title: kanaTitle, updatedAt: 10, createdAt: 1 },
    { id: 'other', title: 'Cafe notes', updatedAt: 1, createdAt: 1 },
  ])
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  const search = view.getByLabelText('documents.search')
  const mixedQuery = '  CAF\u00C9 plan  '
  await fireEvent.changeText(search, mixedQuery)
  expect(search.props.value).toBe(mixedQuery)
  expect(view.getAllByTestId(/^document-row-/).map(row => row.props.testID)).toEqual(['document-row-plan'])
  expect(view.getByRole('button', { name: title })).toBeTruthy()

  await fireEvent.changeText(search, '\uFF76\uFF9E\uFF72\uFF84\uFF9E')
  expect(view.getAllByTestId(/^document-row-/).map(row => row.props.testID)).toEqual(['document-row-guide'])
  expect(view.getByRole('button', { name: kanaTitle })).toBeTruthy()
  expect(list).toHaveBeenCalledTimes(1)
})

it('pins catalog commands outside the virtualized reading list and adds summary-only group headings', async () => {
  const list = jest.fn().mockResolvedValue(summaries())
  const repo = { list, get: jest.fn(), save: jest.fn(), create: jest.fn() } as unknown as DocumentRepository
  const view = await render(<DocumentLibraryScreen repository={repo} />)
  const commands = view.getByTestId('document-library-commands')
  const search = view.getByLabelText('documents.search')
  const reading = within(view.getByTestId('document-library-list'))
  expect(reading.queryByLabelText('documents.search')).toBeNull()
  expect(within(commands).getByLabelText('documents.search')).toBe(search)
  expect(reading.getAllByTestId(/^document-catalog-group:/)).toHaveLength(1)
  expect(reading.getAllByTestId(/^document-row-/)).toHaveLength(2)
  await fireEvent.scroll(view.getByTestId('document-library-list'), { nativeEvent: { contentOffset: { x: 0, y: 400 } } })
  await fireEvent.press(view.getByTestId('document-sort-toggle'))
  await fireEvent.press(view.getByTestId('document-sort-title'))
  expect(view.getByTestId('document-library-commands')).toBe(commands)
  expect(view.getByLabelText('documents.search')).toBe(search)
  expect(repo.get).not.toHaveBeenCalled()
  expect(repo.save).not.toHaveBeenCalled()
  expect(repo.create).not.toHaveBeenCalled()
  expect(list).toHaveBeenCalledTimes(1)
})

it.each(['viewport-first', 'content-first'] as const)('restores cached scroll with %s measurement and resets it on a new query', async (order) => {
  const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined)
  try {
    const repo = repository(jest.fn().mockResolvedValue(summaries()))
    const view = await render(<DocumentLibraryScreen repository={repo} />)
    const list = view.getByTestId('document-library-list')
    await fireEvent(list, 'layout', { nativeEvent: { layout: { width: 390, height: 100, x: 0, y: 0 } } })
    await fireEvent(list, 'contentSizeChange', 390, 600)
    await fireEvent.scroll(list, { nativeEvent: { contentOffset: { x: 0, y: 240 } } })
    await view.unmount()
    scroll.mockClear()
    const returned = await render(<DocumentLibraryScreen repository={repo} />)
    const restored = returned.getByTestId('document-library-list')
    if (order === 'content-first') {
      await fireEvent(restored, 'contentSizeChange', 390, 600)
      expect(scroll).not.toHaveBeenCalled()
      await fireEvent(restored, 'layout', { nativeEvent: { layout: { width: 390, height: 100, x: 0, y: 0 } } })
    } else {
      await fireEvent(restored, 'layout', { nativeEvent: { layout: { width: 390, height: 100, x: 0, y: 0 } } })
      await fireEvent(restored, 'contentSizeChange', 390, 600)
    }
    expect(scroll).toHaveBeenLastCalledWith({ offset: 240, animated: false })
    await fireEvent.changeText(returned.getByLabelText('documents.search'), 'second')
    expect(scroll).toHaveBeenLastCalledWith({ offset: 0, animated: false })
  } finally { scroll.mockRestore() }
})
