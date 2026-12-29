import { act, fireEvent, render, renderHook, within } from '@testing-library/react-native'
import { router } from 'expo-router'
import { useImperativeHandle, useLayoutEffect, type Ref } from 'react'
import type { DocumentRepository, DocumentSummary } from '@/modules/documents'
import { DocumentTextImportError, parseSavedDocument } from '@/modules/documents'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import { AppState, FlatList, Platform, type AppStateStatus, type TextInput, type View, type ViewProps } from 'react-native'
import DocumentLibraryScreen from './DocumentLibraryScreen'
import { useDocumentCatalogController } from './useDocumentCatalogController'
import * as presentation from './documentLibraryPresentation'

let mockFamily: CanonicalThemeId = 'minimal'
let mockFocused = true
let mockFocusEvents: { focus: () => void; blur: () => void } | undefined
let mockLanguage = 'zh-CN'
let mockSortTrigger: View | undefined
let mockSearchInput: TextInput | undefined
let mockPageTitle: View | undefined
let mockUseActualSearch = false
let mockRetryFocus: { ownerDocument: { body: object; activeElement: object }; trigger: object } | undefined
const mockInitialAppState = AppState.currentState
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), canGoBack: () => false, replace: jest.fn() },
  useNavigation: () => ({ isFocused: () => mockFocused }),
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
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: { number?: number; time?: string }) =>
  key === 'documents.sameTimeNumber' ? `第 ${options?.number} 份`
    : key === 'documents.updated' ? `${key}: ${options?.time}` : key, i18n: { language: mockLanguage } }) }))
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
        const { IsleSearchField } = mockActualSearch
        return <IsleSearchField {...props} />
      }
      return <TextInput {...props} />
    },
    IsleButton: ({ label, ...props }: any) => {
      require('react').useLayoutEffect(() => () => {
        const focus = mockRetryFocus
        if (label === 'common.retry' && focus && focus.ownerDocument.activeElement === focus.trigger) focus.ownerDocument.activeElement = focus.ownerDocument.body
      }, [])
      return <Pressable accessibilityRole="button" accessibilityLabel={label} {...props}><Text>{label}</Text></Pressable>
    },
  }
})

// Load the real dependency graph before each timed test.
const mockActualSearch = jest.requireActual('@/components/ui/isle/SearchField') as typeof import('@/components/ui/isle/SearchField')

function repository(list: jest.Mock) { return { list } as unknown as DocumentRepository }
function catalogScroll(offset: number, contentHeight = 600, viewportHeight = 360) {
  return { nativeEvent: {
    contentOffset: { x: 0, y: offset },
    contentSize: { width: 390, height: contentHeight },
    layoutMeasurement: { width: 390, height: viewportHeight },
  } }
}
function summaries(): DocumentSummary[] {
  return [{ id: 'first', title: 'First idea', updatedAt: 10 }, { id: 'second', title: 'Second idea', updatedAt: 20 }] as DocumentSummary[]
}
type LibraryRender = Awaited<ReturnType<typeof render>>
function retainedSortEvent(element: ReturnType<LibraryRender['getByTestId']>, event: 'onPress' | 'onKeyDown'): (...args: unknown[]) => void {
  let fiber = element.unstable_fiber
  while (fiber !== null) {
    const props: unknown = fiber.memoizedProps
    const handler = props && typeof props === 'object' ? (props as Record<string, unknown>)[event] : undefined
    if (typeof handler === 'function') return (...args) => { handler(...args) }
    if (fiber.return === null || typeof fiber.return.type === 'string') break
    fiber = fiber.return
  }
  throw new Error(`Sort control has no ${event} handler`)
}
function watchAppActivity(initial: AppStateStatus = 'active') {
  AppState.currentState = initial
  const listeners = new Set<(state: AppStateStatus) => void>()
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
    listeners.add(listener)
    return { remove: () => { listeners.delete(listener) } }
  })
  return {
    listeners,
    change: (state: AppStateStatus) => {
      AppState.currentState = state
      listeners.forEach(listener => listener(state))
    },
  }
}
beforeEach(() => {
  jest.clearAllMocks(); mockFamily = 'minimal'; mockFocused = true; mockLanguage = 'zh-CN'
  mockSortTrigger = undefined; mockSearchInput = undefined; mockPageTitle = undefined; mockUseActualSearch = false
  mockRetryFocus = undefined
})
afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); AppState.currentState = mockInitialAppState })

it('fills the empty catalog canvas and centers its primary action', async () => {
  const view = await render(<DocumentLibraryScreen repository={repository(jest.fn().mockResolvedValue([]))} />)
  expect(view.getByTestId('document-library-empty')).toHaveStyle({ flex: 1 })
  expect(view.getByTestId('document-library-create')).toHaveStyle({ alignSelf: 'center' })
})

it.each([
  { testID: 'document-row-first', empty: false },
  { testID: 'document-new', empty: false },
  { testID: 'document-library-create', empty: true },
].flatMap(entry => ['before cleanup', 'after cleanup'].map(timing => ({ ...entry, timing }))))(
  'ignores retained $testID navigation after focus is lost $timing and allows a fresh request on return',
  async ({ testID, empty, timing }) => {
    const repo = repository(jest.fn().mockResolvedValue(empty ? [] : summaries()))
    const view = await render(<DocumentLibraryScreen repository={repo} />)
    try {
      const retained = retainedSortEvent(view.getByTestId(testID), 'onPress')
      if (!empty) expect(view.getByTestId('document-row-first').props.accessibilityState?.selected).toBe(false)
      mockFocused = false
      if (timing === 'after cleanup') await act(() => mockFocusEvents!.blur())
      await act(() => retained())
      expect(router.push).not.toHaveBeenCalled()
      if (!empty) expect(view.getByTestId('document-row-first').props.accessibilityState?.selected).toBe(false)

      await act(async () => {
        // End the previous visit even when focus was lost before its cleanup ran.
        mockFocusEvents!.blur()
        mockFocused = true
        mockFocusEvents!.focus()
      })
      await fireEvent.press(view.getByTestId(testID))
      expect(router.push).toHaveBeenCalledTimes(1)
      expect(router.push).toHaveBeenLastCalledWith(testID === 'document-row-first'
        ? { pathname: '/documents/edit', params: { id: 'first' } }
        : '/documents/edit')
    } finally { await view.unmount() }
  },
)

it.each([
  { contentHeight: 2400, viewportHeight: 0 },
  { contentHeight: 0, viewportHeight: 400 },
])('keeps the catalog position after a hidden scroll with content $contentHeight and viewport $viewportHeight', async ({ contentHeight, viewportHeight }) => {
  const repo = repository(jest.fn().mockResolvedValue(summaries()))
  const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined)
  let view: LibraryRender | undefined = await render(<DocumentLibraryScreen repository={repo} />)
  const close = async () => { const current = view; view = undefined; await current?.unmount() }
  try {
    await fireEvent.scroll(view.getByTestId('document-library-list'), catalogScroll(900, 2400, 400))
    await fireEvent.scroll(view.getByTestId('document-library-list'), catalogScroll(0, contentHeight, viewportHeight))
    await close()

    view = await render(<DocumentLibraryScreen repository={repo} />)
    let list = view.getByTestId('document-library-list')
    scroll.mockClear()
    await fireEvent(list, 'layout', { nativeEvent: { layout: { height: 400 } } })
    await fireEvent(list, 'contentSizeChange', 390, 2400)
    expect(scroll).toHaveBeenLastCalledWith({ offset: 900, animated: false })

    // A measured list can acknowledge restoration and save a real return to the top.
    await fireEvent.scroll(list, catalogScroll(900, 2400, 400))
    await fireEvent.scroll(list, catalogScroll(0, 2400, 400))
    await close()
    view = await render(<DocumentLibraryScreen repository={repo} />)
    list = view.getByTestId('document-library-list')
    scroll.mockClear()
    await fireEvent(list, 'layout', { nativeEvent: { layout: { height: 400 } } })
    await fireEvent(list, 'contentSizeChange', 390, 2400)
    expect(scroll).toHaveBeenLastCalledWith({ offset: 0, animated: false })
  } finally { await close() }
})

it.each([false, true])('offers local text import in the library when existing documents are %s', async existing => {
  const saved = parseSavedDocument({ schema: 'islemind.saved-document.v2', id: 'import%2F:/?#', revision: 'rev',
    title: 'Local note', body: ' # note\r\n\nend  \n', createdAt: 1, updatedAt: 1 })
  const draft = { title: saved.title, body: saved.body }
  const create = jest.fn().mockResolvedValue(saved)
  const repo = { list: jest.fn().mockResolvedValue(existing ? summaries() : []), create } as unknown as DocumentRepository
  const picker = jest.fn().mockResolvedValue(draft)
  const view = await render(<DocumentLibraryScreen repository={repo} pickTextFile={picker} />)
  expect(view.getAllByTestId('document-import')).toHaveLength(1)
  await fireEvent.press(view.getByTestId('document-import'))
  expect(picker).toHaveBeenCalledWith({ signal: expect.any(AbortSignal), untitledTitle: 'documents.untitled' })
  expect(create).toHaveBeenCalledTimes(1)
  expect(create).toHaveBeenCalledWith(draft)
  expect(router.push).toHaveBeenCalledWith({ pathname: '/documents/edit', params: { id: encodeURIComponent(saved.id) } })
})

it('makes a cancelled import retryable before the old read settles and never creates its late document', async () => {
  let finish!: (value: { title: string; body: string }) => void
  const saved = parseSavedDocument({ schema: 'islemind.saved-document.v2', id: 'retry-import', revision: 'rev',
    title: 'New note', body: 'The explicitly retried file', createdAt: 1, updatedAt: 1 })
  const draft = { title: saved.title, body: saved.body }
  const picker = jest.fn().mockImplementationOnce(() => new Promise<{ title: string; body: string }>(resolve => { finish = resolve }))
    .mockResolvedValue(draft)
  const create = jest.fn().mockResolvedValue(saved), repo = { list: jest.fn().mockResolvedValue([]), create } as unknown as DocumentRepository
  const view = await render(<DocumentLibraryScreen repository={repo} pickTextFile={picker} />)
  try {
    await fireEvent.press(view.getByTestId('document-import'))
    expect(view.getByTestId('document-import')).toBeDisabled()
    await fireEvent.press(view.getByTestId('document-import-cancel'))
    expect(picker.mock.calls[0][0].signal.aborted).toBe(true)
    expect(view.queryByTestId('document-import-cancel')).toBeNull()
    expect(view.getByTestId('document-import')).toBeEnabled()
    expect(create).not.toHaveBeenCalled()
    expect(router.push).not.toHaveBeenCalled()

    await fireEvent.press(view.getByTestId('document-import'))
    expect(picker).toHaveBeenCalledTimes(2)
    expect(create).toHaveBeenCalledWith(draft)
    expect(router.push).toHaveBeenCalledWith({ pathname: '/documents/edit', params: { id: saved.id } })
    await act(async () => { finish({ title: 'Late note', body: 'Unchanged' }); await Promise.resolve() })
    expect(create).toHaveBeenCalledTimes(1)
    expect(router.push).toHaveBeenCalledTimes(1)
    expect(view.queryByTestId('document-import-cancel')).toBeNull()
    expect(view.getByTestId('document-import')).toBeEnabled()
  } finally {
    await act(async () => { finish({ title: 'Late note', body: 'Unchanged' }); await Promise.resolve() })
  }
})

it.each(['unsupported-type', 'too-large', 'read-failed', 'save-failed'] as const)('shows an actionable %s import failure', async reason => {
  const create = jest.fn().mockRejectedValue(new Error('Synthetic storage failure'))
  const picker = reason === 'save-failed' ? jest.fn().mockResolvedValue({ title: 'Note', body: 'Text' })
    : jest.fn().mockRejectedValue(new DocumentTextImportError(reason))
  const repo = { list: jest.fn().mockResolvedValue([]), create } as unknown as DocumentRepository
  const view = await render(<DocumentLibraryScreen repository={repo} pickTextFile={picker} />)
  await fireEvent.press(view.getByTestId('document-import'))
  const key = { 'unsupported-type': 'documents.importUnsupported', 'too-large': 'documents.importTooLarge',
    'read-failed': 'documents.importReadFailed', 'save-failed': 'documents.importSaveFailed' }[reason]
  expect(view.getByRole('alert')).toHaveTextContent(key)
  expect(view.getByTestId('document-import')).toBeEnabled()
  expect(create).toHaveBeenCalledTimes(reason === 'save-failed' ? 1 : 0)
  expect(router.push).not.toHaveBeenCalled()
  if (reason === 'save-failed') {
    await fireEvent.press(view.getByTestId('document-import-refresh'))
    expect(repo.list).toHaveBeenCalledTimes(2)
    expect(create).toHaveBeenCalledTimes(1)
    expect(picker).toHaveBeenCalledTimes(1)
  }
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

it.each([0, 8_640_000_000_000_000, Number.MAX_SAFE_INTEGER].flatMap(time =>
  [false, true].map(sameTitle => ({ time, sameTitle }))))('shows a usable stored document date at $time with same-title peers $sameTitle', async ({ time, sameTitle }) => {
  const values: DocumentSummary[] = [{ id: 'dated-a', title: 'Boundary note', createdAt: 0, updatedAt: time },
    { id: 'dated-b', title: sameTitle ? 'Boundary note' : 'Another note', createdAt: 0, updatedAt: time }]
  const before = JSON.stringify(values)
  const list = jest.fn().mockResolvedValue(values)
  const repo = repository(list)
  const tree = () => <DocumentLibraryScreen repository={repo} />
  const view = await render(tree())
  try {
    const row = await view.findByTestId('document-row-dated-a')
    const search = view.getByLabelText('documents.search')
    await fireEvent.press(view.getByTestId('document-sort-toggle'))
    await fireEvent.press(view.getByTestId('document-sort-title'))
    await fireEvent.changeText(search, 'Boundary')
    for (const language of ['zh-CN', 'en', 'ja', 'zh-CN']) {
      mockLanguage = language
      await view.rerender(tree())
      const full = time === Number.MAX_SAFE_INTEGER ? '—' : new Date(time).toLocaleString(language)
      const date = time === Number.MAX_SAFE_INTEGER ? '—' : new Date(time).toLocaleDateString(language)
      const description = sameTitle ? `${full} · 第 1 份` : date
      expect(within(row).queryByText(description)).not.toBeNull()
      expect(row).toHaveProp('accessibilityLabel', sameTitle ? `Boundary note · ${description}` : 'Boundary note')
      if (sameTitle) expect(view.getByTestId('document-row-dated-b')).toHaveProp('accessibilityLabel', `Boundary note · ${full} · 第 2 份`)
      else expect(row).toHaveProp('accessibilityValue', { text: `documents.updated: ${date}` })
      expect(view.queryByText('Invalid Date')).toBeNull()
      expect(view.getByTestId('document-row-dated-a')).toBe(row)
      expect(view.getByLabelText('documents.search')).toBe(search)
      expect(search).toHaveProp('value', 'Boundary')
      expect(view.getByTestId('document-sort-toggle')).toHaveProp('accessibilityValue', { text: 'documents.sortTitle' })
    }
    await fireEvent.press(row)
    expect(router.push).toHaveBeenCalledTimes(1)
    expect(router.push).toHaveBeenCalledWith({ pathname: '/documents/edit', params: { id: 'dated-a' } })
    expect(list).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(values)).toBe(before)
  } finally { await view.unmount() }
})

it('keeps accepted dates with no calendar representation out of Today while preserving catalog actions', async () => {
  const now = new Date(2026, 11, 8, 12).getTime()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
  const values = [Number.MAX_SAFE_INTEGER, 8_640_000_000_000_001, 8_640_000_000_000_000, 0].map((updatedAt, index) => parseSavedDocument({
    schema: 'islemind.saved-document.v2', id: `boundary%2F:${index}`, revision: 'stored-revision',
    title: `Note ${index}`, body: `Unchanged document ${index}`, createdAt: 0, updatedAt,
  }))
  const original = JSON.stringify(values)
  const list = jest.fn().mockResolvedValue(values)
  const repo = repository(list)
  const tree = () => <DocumentLibraryScreen repository={repo} />
  const view = await render(tree())
  try {
    const row = await view.findByTestId(`document-row-${values[0].id}`)
    const search = view.getByLabelText('documents.search')
    const items = () => view.getByTestId('document-library-list').props.data as presentation.DocumentCatalogRow[]
    const headings = () => items().filter(item => item.kind === 'heading').map(item => item.labelKey)
    for (const language of ['zh-CN', 'en', 'ja', 'zh-CN']) {
      mockLanguage = language
      await view.rerender(tree())
      expect(view.queryByRole('header', { name: 'taskWorkspace.catalog.unknownTime' })).not.toBeNull()
      expect(headings()).toEqual(['taskWorkspace.catalog.unknownTime', 'taskWorkspace.catalog.today', 'taskWorkspace.catalog.earlier'])
      expect(items().filter(item => item.kind === 'document').map(item => item.document.id)).toEqual(values.map(item => item.id))
      expect(within(row).getByText('—')).toBeVisible()
      expect(view.getByTestId(`document-row-${values[0].id}`)).toBe(row)
      expect(view.getByLabelText('documents.search')).toBe(search)
    }
    await fireEvent.changeText(search, values[0].title)
    expect(headings()).toEqual(['taskWorkspace.catalog.unknownTime'])
    expect(view.queryByText('taskWorkspace.catalog.today')).toBeNull()
    expect(view.queryByText('taskWorkspace.catalog.earlier')).toBeNull()
    expect(view.getByTestId(`document-row-${values[0].id}`)).toBe(row)
    await fireEvent.press(view.getByTestId('document-sort-toggle'))
    await fireEvent.press(view.getByTestId('document-sort-title'))
    expect(items().filter(item => item.kind === 'heading').map(item => item.label)).toEqual(['N'])
    expect(view.queryByText('taskWorkspace.catalog.unknownTime')).toBeNull()
    await fireEvent.press(row)
    expect(router.push).toHaveBeenCalledTimes(1)
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/documents/edit', params: { id: encodeURIComponent(values[0].id) } })
    expect(list).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(values)).toBe(original)
  } finally { await view.unmount(); clock.mockRestore() }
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

it.each(['search', 'another control'] as const)('keeps Web focus when a delayed refresh empties the catalog while %s is focused', async focus => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const body = {}, other = {}
  const ownerDocument = { body, activeElement: body }
  const input = { ownerDocument, isConnected: true }
  const title = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = title }) }
  const commands = { ownerDocument, isConnected: true, contains: (node: unknown) => node === input }
  mockSearchInput = input as unknown as TextInput
  mockPageTitle = title as unknown as View
  const native = require('react-native') as typeof import('react-native')
  const OriginalView = native.View
  function CommandHost({ ref, ...props }: ViewProps & { ref?: Ref<View> }) {
    useImperativeHandle(ref, () => commands as unknown as View, [])
    useLayoutEffect(() => () => {
      // Model the host removing the input after detaching the command View's ref.
      commands.isConnected = false
      input.isConnected = false
      if (commands.contains(ownerDocument.activeElement)) ownerDocument.activeElement = body
    }, [])
    return <OriginalView {...props} />
  }
  const viewHost = jest.spyOn(native, 'View', 'get').mockReturnValue(function FocusHost(props: ViewProps) {
    return props.testID === 'document-library-commands' ? <CommandHost {...props} /> : <OriginalView {...props} />
  } as unknown as typeof OriginalView)
  let finish!: (rows: DocumentSummary[]) => void
  const list = jest.fn().mockResolvedValueOnce([summaries()[0]])
    .mockImplementationOnce(() => new Promise<DocumentSummary[]>(resolve => { finish = resolve }))
  const repo = repository(list)
  try {
    const view = await render(<DocumentLibraryScreen repository={repo} />)
    await act(async () => { mockFocusEvents!.blur(); mockFocusEvents!.focus() })
    expect(view.getByTestId('document-row-first')).toBeVisible()
    expect(view.getByTestId('document-library-status').props.phase).toBe('pending')
    expect(view.getByLabelText('documents.search')).toBeVisible()
    ownerDocument.activeElement = input
    if (focus === 'another control') ownerDocument.activeElement = other

    await act(() => finish([]))

    expect(view.queryByTestId('document-library-commands')).toBeNull()
    expect(view.getByTestId('document-library-create')).toBeEnabled()
    expect(ownerDocument.activeElement).toBe(focus === 'search' ? title : other)
    expect(list).toHaveBeenCalledTimes(2)
  } finally { viewHost.mockRestore(); platform.restore() }
})

it.each([
  { name: 'initial read success', retained: false, platform: 'web', focused: true, outcome: 'success' },
  { name: 'initial read failure', retained: false, platform: 'web', focused: true, outcome: 'failure' },
  { name: 'catalog refresh success', retained: true, platform: 'web', focused: true, outcome: 'success' },
  { name: 'catalog refresh failure', retained: true, platform: 'web', focused: true, outcome: 'failure' },
  { name: 'other control focused', retained: true, platform: 'web', focused: false, outcome: 'success' },
  { name: 'native retry', retained: false, platform: 'android', focused: true, outcome: 'success' },
] as const)('keeps document-library retry focus through $name', async ({ retained, platform, focused, outcome }) => {
  const originalPlatform = jest.replaceProperty(Platform, 'OS', platform)
  const body = {}, other = {}
  const ownerDocument = { body, activeElement: body }
  const trigger = { ownerDocument }
  const title = { focus: jest.fn(() => { ownerDocument.activeElement = title }) }
  mockPageTitle = title as unknown as View
  mockRetryFocus = { ownerDocument, trigger }
  let finish!: (rows: DocumentSummary[]) => void
  let fail!: (reason: Error) => void
  const list = jest.fn()
  if (retained) list.mockResolvedValueOnce(summaries())
  list.mockRejectedValueOnce(new Error('Synthetic read failure'))
    .mockImplementationOnce(() => new Promise<DocumentSummary[]>((resolve, reject) => { finish = resolve; fail = reject }))
  const repo = repository(list)
  try {
    const view = await render(<DocumentLibraryScreen repository={repo} />)
    if (retained) await act(async () => { mockFocusEvents!.blur(); mockFocusEvents!.focus() })
    const retry = await view.findByRole('button', { name: 'common.retry' })
    ownerDocument.activeElement = focused ? trigger : other
    await fireEvent(retry, 'press', { currentTarget: trigger })
    expect(view.queryByRole('button', { name: 'common.retry' })).toBeNull()
    const transfer = platform === 'web' && focused
    expect(title.focus).toHaveBeenCalledTimes(transfer ? 1 : 0)
    expect(ownerDocument.activeElement).toBe(transfer ? title : focused ? body : other)
    if (retained) expect(view.getByTestId('document-row-first')).toBeTruthy()
    ownerDocument.activeElement = other
    await act(() => outcome === 'success' ? finish(summaries()) : fail(new Error('Synthetic retry failure')))
    if (outcome === 'failure') expect(view.getByRole('button', { name: 'common.retry' })).toBeTruthy()
    else expect(view.queryByRole('alert')).toBeNull()
    expect(title.focus).toHaveBeenCalledTimes(transfer ? 1 : 0)
    expect(ownerDocument.activeElement).toBe(other)
    expect(list).toHaveBeenCalledTimes(retained ? 3 : 2)
  } finally {
    originalPlatform.restore()
  }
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

it.each(['web', 'android'] as const)('updates catalog recency at midnight while the %s route remains focused', async platform => {
  const now = new Date(2026, 11, 6, 23, 59, 59, 500).getTime()
  jest.useFakeTimers({ now })
  jest.replaceProperty(Platform, 'OS', platform)
  watchAppActivity()
  const document = { id: 'plan', title: 'Plan', createdAt: now, updatedAt: now }
  const original = JSON.stringify(document)
  const list = jest.fn().mockResolvedValue([document])
  const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined)
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  const search = view.getByLabelText('documents.search')
  await fireEvent.changeText(search, 'Plan')
  await fireEvent.scroll(view.getByTestId('document-library-list'), catalogScroll(240))
  const row = view.getByTestId('document-row-plan')
  scroll.mockClear()
  expect(view.getByText('taskWorkspace.catalog.today')).toBeTruthy()

  await act(async () => { await jest.advanceTimersByTimeAsync(499) })
  expect(view.getByText('taskWorkspace.catalog.today')).toBeTruthy()
  await act(async () => { await jest.advanceTimersByTimeAsync(1) })
  expect(view.queryByText('taskWorkspace.catalog.today')).toBeNull()
  expect(view.getByText('taskWorkspace.catalog.week')).toBeTruthy()
  expect(view.getByTestId('document-row-plan')).toBe(row)
  expect(view.getByLabelText('documents.search')).toBe(search)
  expect(search.props.value).toBe('Plan')
  expect(scroll).not.toHaveBeenCalled()
  expect(list).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(document)).toBe(original)
  await view.unmount()
})

it.each(['web', 'android'] as const)('updates catalog recency when the %s app resumes across days without route focus', async platform => {
  const now = new Date(2026, 11, 6, 12).getTime()
  jest.useFakeTimers({ now })
  jest.replaceProperty(Platform, 'OS', platform)
  const activity = watchAppActivity()
  const buildRows = jest.spyOn(presentation, 'buildDocumentCatalogRows')
  const document = { id: 'plan', title: 'Plan', createdAt: now, updatedAt: now }
  const list = jest.fn().mockResolvedValue([document])
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  const row = view.getByTestId('document-row-plan')
  const initialBuilds = buildRows.mock.calls.length
  await act(() => activity.change('active'))
  expect(buildRows).toHaveBeenCalledTimes(initialBuilds)
  await act(() => activity.change('background'))
  jest.setSystemTime(new Date(2026, 11, 14, 9))
  await act(async () => { await jest.advanceTimersByTimeAsync(24 * 60 * 60 * 1000) })
  expect(buildRows).toHaveBeenCalledTimes(initialBuilds)
  expect(view.getByText('taskWorkspace.catalog.today')).toBeTruthy()

  await act(() => activity.change('active'))
  expect(view.queryByText('taskWorkspace.catalog.today')).toBeNull()
  expect(view.getByText('taskWorkspace.catalog.earlier')).toBeTruthy()
  expect(view.getByTestId('document-row-plan')).toBe(row)
  expect(list).toHaveBeenCalledTimes(1)
  const resumedBuilds = buildRows.mock.calls.length
  // A backwards system-clock change is also reconciled on foreground.
  await act(() => activity.change('inactive'))
  jest.setSystemTime(now)
  await act(() => activity.change('active'))
  expect(view.getByText('taskWorkspace.catalog.today')).toBeTruthy()
  expect(buildRows).toHaveBeenCalledTimes(resumedBuilds + 1)
  await view.unmount()
  expect(activity.listeners.size).toBe(0)
})

it('updates catalog recency at the next local midnight after a skipped-midnight day', async () => {
  // America/Santiago skips 00:00 on this date; the following day starts at 00:00.
  const now = new Date(2026, 8, 6, 12).getTime()
  jest.useFakeTimers({ now })
  watchAppActivity()
  const list = jest.fn().mockResolvedValue([{ id: 'plan', title: 'Plan', createdAt: now, updatedAt: now }])
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  const untilMidnight = new Date(2026, 8, 7, 0).getTime() - now
  await act(async () => { await jest.advanceTimersByTimeAsync(untilMidnight - 1) })
  expect(view.getByText('taskWorkspace.catalog.today')).toBeTruthy()
  await act(async () => { await jest.advanceTimersByTimeAsync(1) })
  expect(view.queryByText('taskWorkspace.catalog.today')).toBeNull()
  expect(view.getByText('taskWorkspace.catalog.week')).toBeTruthy()
  expect(list).toHaveBeenCalledTimes(1)
  await view.unmount()
})

it('keeps catalog calendar changes from rebuilding title groups or rereading documents', async () => {
  const now = new Date(2026, 11, 6, 23, 59, 59, 500).getTime()
  jest.useFakeTimers({ now })
  const activity = watchAppActivity()
  const buildRows = jest.spyOn(presentation, 'buildDocumentCatalogRows')
  const list = jest.fn().mockResolvedValue([{ id: 'plan', title: 'Plan', createdAt: now, updatedAt: now }])
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  await fireEvent.press(view.getByTestId('document-sort-toggle'))
  await fireEvent.press(view.getByTestId('document-sort-title'))
  const row = view.getByTestId('document-row-plan')
  const initialBuilds = buildRows.mock.calls.length
  await act(async () => { await jest.advanceTimersByTimeAsync(500) })
  await act(() => activity.change('background'))
  jest.setSystemTime(new Date(2026, 11, 14, 9))
  await act(() => activity.change('active'))
  expect(view.getByText('P')).toBeTruthy()
  expect(view.getByTestId('document-row-plan')).toBe(row)
  expect(buildRows).toHaveBeenCalledTimes(initialBuilds)
  expect(list).toHaveBeenCalledTimes(1)
  await view.unmount()
  expect(activity.listeners.size).toBe(0)
})

it('suspends catalog calendar work on route blur and releases it on unmount', async () => {
  const now = new Date(2026, 11, 6, 23, 59, 59, 500).getTime()
  jest.useFakeTimers({ now })
  const activity = watchAppActivity()
  const buildRows = jest.spyOn(presentation, 'buildDocumentCatalogRows')
  const list = jest.fn().mockResolvedValue([{ id: 'plan', title: 'Plan', createdAt: now, updatedAt: now }])
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  const initialBuilds = buildRows.mock.calls.length
  await act(() => mockFocusEvents!.blur())
  await act(async () => { await jest.advanceTimersByTimeAsync(500) })
  await act(() => activity.change('active'))
  expect(view.getByText('taskWorkspace.catalog.today')).toBeTruthy()
  expect(buildRows).toHaveBeenCalledTimes(initialBuilds)
  expect(activity.listeners.size).toBe(0)
  await act(async () => { mockFocusEvents!.focus(); await Promise.resolve() })
  expect(view.getByText('taskWorkspace.catalog.week')).toBeTruthy()
  expect(list).toHaveBeenCalledTimes(2)
  await view.unmount()
  const finalBuilds = buildRows.mock.calls.length
  await act(async () => { await jest.advanceTimersByTimeAsync(24 * 60 * 60 * 1000) })
  await act(() => activity.change('active'))
  expect(buildRows).toHaveBeenCalledTimes(finalBuilds)
  expect(activity.listeners.size).toBe(0)
})

it.each(['unmounted', 'blurred', 'replaced'] as const)('does not rearm a retired catalog visit from a queued app-state callback (%s)', async lifecycle => {
  const now = new Date(2026, 11, 6, 12).getTime()
  jest.useFakeTimers({ now })
  const timeouts = jest.spyOn(globalThis, 'setTimeout')
  const scheduledMidnights = () => timeouts.mock.calls.filter(([, delay]) => delay === 12 * 60 * 60 * 1000).length
  const activity = watchAppActivity()
  const list = jest.fn().mockResolvedValue([])
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  let closed = false
  try {
    const queued = [...activity.listeners]
    expect(queued).toHaveLength(1)
    expect(list).toHaveBeenCalledTimes(1)
    if (lifecycle === 'unmounted') { await view.unmount(); closed = true }
    else if (lifecycle === 'blurred') {
      const events = mockFocusEvents
      if (!events) throw new Error('The catalog focus effect did not register')
      await act(() => events.blur())
    } else {
      const nextList = jest.fn().mockResolvedValue([])
      await view.rerender(<DocumentLibraryScreen repository={repository(nextList)} />)
      expect(nextList).toHaveBeenCalledTimes(1)
    }
    expect(activity.listeners.size).toBe(lifecycle === 'replaced' ? 1 : 0)
    const scheduled = scheduledMidnights()
    await act(() => { queued.forEach(listener => listener('active')) })
    expect(scheduledMidnights()).toBe(scheduled)
    expect(list).toHaveBeenCalledTimes(1)
  } finally {
    if (!closed) await view.unmount()
    jest.clearAllTimers()
  }
})

it('waits for foreground before starting catalog calendar work and schedules the following midnight', async () => {
  const now = new Date(2026, 11, 6, 23, 59, 59, 500).getTime()
  jest.useFakeTimers({ now })
  const activity = watchAppActivity('background')
  const buildRows = jest.spyOn(presentation, 'buildDocumentCatalogRows')
  const list = jest.fn().mockResolvedValue([{ id: 'plan', title: 'Plan', createdAt: now, updatedAt: now }])
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  const initialBuilds = buildRows.mock.calls.length
  await act(async () => { await jest.advanceTimersByTimeAsync(500) })
  expect(view.getByText('taskWorkspace.catalog.today')).toBeTruthy()
  expect(buildRows).toHaveBeenCalledTimes(initialBuilds)
  await act(() => activity.change('active'))
  expect(view.getByText('taskWorkspace.catalog.week')).toBeTruthy()
  const resumedBuilds = buildRows.mock.calls.length
  await act(async () => { await jest.advanceTimersByTimeAsync(24 * 60 * 60 * 1000) })
  expect(buildRows).toHaveBeenCalledTimes(resumedBuilds + 1)
  expect(view.getByText('taskWorkspace.catalog.week')).toBeTruthy()
  expect(list).toHaveBeenCalledTimes(1)
  await view.unmount()
  expect(activity.listeners.size).toBe(0)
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

it('updates the accessible title range after a search and opens the original document', async () => {
  const list = jest.fn().mockResolvedValue(['预算方案', '计划书', '财务方案', 'ＡＰＩ'].map((title, index) => ({
    id: String(index), title, createdAt: 1, updatedAt: index + 1,
  })))
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  try {
    await fireEvent.press(view.getByTestId('document-sort-toggle'))
    await fireEvent.press(view.getByTestId('document-sort-title'))
    expect(view.getByRole('header', { name: '财 … 预' })).toBeVisible()
    expect(view.getByRole('header', { name: 'A' })).toBeVisible()
    await fireEvent.changeText(view.getByLabelText('documents.search'), '预算')
    expect(view.queryByRole('header', { name: '财 … 预' })).toBeNull()
    expect(view.getByRole('header', { name: '预' })).toBeVisible()
    await fireEvent.press(view.getByRole('button', { name: '预算方案' }))
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/documents/edit', params: { id: '0' } })
    expect(list).toHaveBeenCalledTimes(1)
  } finally { await view.unmount() }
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

it.each(['updated', 'title'] as const)('uses the latest catalog sort when returning to %s before rendering', async initial => {
  const list = jest.fn().mockResolvedValue(summaries())
  const repo = repository(list)
  const view = await renderHook(() => useDocumentCatalogController(repo))
  try {
    if (initial === 'title') await act(() => view.result.current.changeSort(initial))
    const chooseSort = view.result.current.changeSort
    await act(() => { chooseSort(initial === 'updated' ? 'title' : 'updated'); chooseSort(initial) })
    expect(view.result.current.sort).toBe(initial)
    expect(view.result.current.visible.map(document => document.id)).toEqual(initial === 'updated' ? ['second', 'first'] : ['first', 'second'])
    expect(list).toHaveBeenCalledTimes(1)
    expect(router.push).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['updated', 'title'] as const)('keeps catalog scroll when the current %s sort is selected again', async initial => {
  const list = jest.fn().mockResolvedValue(summaries())
  const repo = repository(list)
  const view = await renderHook(() => useDocumentCatalogController(repo))
  try {
    if (initial === 'title') await act(() => view.result.current.changeSort(initial))
    view.result.current.setScrollOffset(240)
    await act(() => view.result.current.changeSort(initial))
    expect(view.result.current.sort).toBe(initial)
    expect(view.result.current.getScrollOffset()).toBe(240)
    expect(list).toHaveBeenCalledTimes(1)
    expect(router.push).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['cancelled', 'reopened', 'cancelled before rendering'] as const)('ignores a retained sort choice after its menu is %s', async lifecycle => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined)
  const list = jest.fn().mockResolvedValue(summaries())
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  try {
    await fireEvent.press(view.getByTestId('document-sort-toggle'))
    const toggle = view.getByTestId('document-sort-toggle')
    const earlier = retainedSortEvent(view.getByTestId('document-sort-title'), 'onPress')
    const escape = { key: 'Escape', preventDefault: jest.fn(), stopPropagation: jest.fn() }
    scroll.mockClear()
    if (lifecycle === 'cancelled before rendering') {
      const cancel = retainedSortEvent(toggle, 'onKeyDown')
      await act(() => { cancel(escape); earlier() })
    } else {
      await fireEvent(toggle, 'keyDown', escape)
      expect(view.queryByTestId('document-sort-title')).toBeNull()
      if (lifecycle === 'reopened') await fireEvent.press(view.getByTestId('document-sort-toggle'))
      await act(() => earlier())
    }
    expect(view.getAllByTestId(/^document-row-/).map(row => row.props.testID)).toEqual(['document-row-second', 'document-row-first'])
    expect(view.getByTestId('document-sort-toggle')).toHaveProp('accessibilityValue', { text: 'documents.sortUpdated' })
    expect(scroll).not.toHaveBeenCalled()
    if (lifecycle === 'reopened') expect(view.getByTestId('document-sort-title')).toBeTruthy()
    else {
      expect(view.queryByTestId('document-sort-title')).toBeNull()
      await fireEvent.press(view.getByTestId('document-sort-toggle'))
    }
    await fireEvent.press(view.getByTestId('document-sort-title'))
    expect(view.getAllByTestId(/^document-row-/).map(row => row.props.testID)).toEqual(['document-row-first', 'document-row-second'])
    expect(view.queryByTestId('document-sort-title')).toBeNull()
    expect(scroll).toHaveBeenLastCalledWith({ offset: 0, animated: false })
    expect(list).toHaveBeenCalledTimes(1)
    expect(router.push).not.toHaveBeenCalled()
  } finally { await view.unmount(); scroll.mockRestore(); platform.restore() }
})

it('does not close a reopened sort menu from an earlier Escape callback', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const list = jest.fn().mockResolvedValue(summaries())
  const view = await render(<DocumentLibraryScreen repository={repository(list)} />)
  try {
    await fireEvent.press(view.getByTestId('document-sort-toggle'))
    const earlierEscape = retainedSortEvent(view.getByTestId('document-sort-toggle'), 'onKeyDown')
    await fireEvent.press(view.getByTestId('document-sort-toggle'))
    expect(view.queryByTestId('document-sort-title')).toBeNull()
    await fireEvent.press(view.getByTestId('document-sort-toggle'))
    const escape = { key: 'Escape', preventDefault: jest.fn(), stopPropagation: jest.fn() }
    await act(() => earlierEscape(escape))
    expect(view.getByTestId('document-sort-title')).toBeTruthy()
    expect(escape.preventDefault).not.toHaveBeenCalled()
    expect(escape.stopPropagation).not.toHaveBeenCalled()
    await fireEvent(view.getByTestId('document-sort-toggle'), 'keyDown', escape)
    expect(view.queryByTestId('document-sort-title')).toBeNull()
    expect(escape.preventDefault).toHaveBeenCalledTimes(1)
    expect(escape.stopPropagation).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledTimes(1)
  } finally { await view.unmount(); platform.restore() }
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
  await fireEvent.scroll(view.getByTestId('document-library-list'), catalogScroll(400, 1000, 100))
  await fireEvent.press(view.getByTestId('document-sort-toggle'))
  await fireEvent.press(view.getByTestId('document-sort-title'))
  expect(view.getByTestId('document-library-commands')).toBe(commands)
  expect(view.getByLabelText('documents.search')).toBe(search)
  expect(repo.get).not.toHaveBeenCalled()
  expect(repo.save).not.toHaveBeenCalled()
  expect(repo.create).not.toHaveBeenCalled()
  expect(list).toHaveBeenCalledTimes(1)
})

it.each(['viewport-first', 'content-first'] as const)('restores repository scroll only after its own %s measurements arrive', async order => {
  const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined)
  const nextRows = Array.from({ length: 6 }, (_, index) => ({ ...summaries()[0], id: `next-${index}`, title: `Next note ${index}`, createdAt: index + 1, updatedAt: index + 1 }))
  const next = repository(jest.fn().mockResolvedValue(nextRows))
  const cached = await render(<DocumentLibraryScreen repository={next} />)
  try {
    const list = cached.getByTestId('document-library-list')
    await fireEvent(list, 'layout', { nativeEvent: { layout: { width: 390, height: 100, x: 0, y: 0 } } })
    await fireEvent(list, 'contentSizeChange', 390, 600)
    await fireEvent.scroll(list, catalogScroll(240, 600, 100))
  } finally { await cached.unmount() }
  const previousRows = Array.from({ length: order === 'viewport-first' ? 1 : 8 }, (_, index) => ({ ...summaries()[0], id: `previous-${index}`, title: `Previous note ${index}`, createdAt: index + 1, updatedAt: index + 1 }))
  const previous = repository(jest.fn().mockResolvedValue(previousRows))
  const view = await render(<DocumentLibraryScreen repository={previous} />)
  try {
    const list = view.getByTestId('document-library-list')
    await fireEvent(list, 'layout', { nativeEvent: { layout: { width: 390, height: order === 'viewport-first' ? 100 : 700, x: 0, y: 0 } } })
    await fireEvent(list, 'contentSizeChange', 390, order === 'viewport-first' ? 180 : 900)
    await fireEvent.scroll(list, catalogScroll(20, order === 'viewport-first' ? 180 : 900, order === 'viewport-first' ? 100 : 700))
    await view.rerender(<DocumentLibraryScreen repository={next} />)
    const restored = view.getByTestId('document-library-list')
    expect(restored).not.toBe(list)
    scroll.mockClear()
    if (order === 'content-first') {
      await fireEvent(restored, 'contentSizeChange', 390, 600)
      expect(scroll).not.toHaveBeenCalled()
      await fireEvent(restored, 'layout', { nativeEvent: { layout: { width: 390, height: 100, x: 0, y: 0 } } })
    } else {
      await fireEvent(restored, 'layout', { nativeEvent: { layout: { width: 390, height: 100, x: 0, y: 0 } } })
      expect(scroll).not.toHaveBeenCalled()
      await fireEvent(restored, 'contentSizeChange', 390, 600)
    }
    expect(scroll).toHaveBeenLastCalledWith({ offset: 240, animated: false })
    expect(view.queryByTestId('document-row-previous-0')).toBeNull()
    expect(view.getAllByTestId(/^document-row-/)).toHaveLength(6)
  } finally { await view.unmount(); scroll.mockRestore() }
})

it('ignores a retired catalog visit after returning to the same repository', async () => {
  const first = repository(jest.fn().mockResolvedValue(summaries()))
  const second = repository(jest.fn().mockResolvedValue(summaries()))
  const view = await renderHook(({ repo }: { repo: DocumentRepository }) => useDocumentCatalogController(repo), { initialProps: { repo: first } })
  try {
    const retired = view.result.current
    await act(() => { retired.onViewport(100); retired.onContent(600); retired.onScroll(120) })
    await view.rerender({ repo: second })
    await view.rerender({ repo: first })
    await act(() => {
      view.result.current.changeQuery('idea')
      view.result.current.changeSort('title')
      view.result.current.onScroll(200)
    })
    await act(() => {
      retired.onViewport(20)
      retired.onContent(30)
      retired.onScroll(10)
      retired.changeQuery('Old query')
      retired.changeSort('updated')
    })
    expect(view.result.current).toMatchObject({ query: 'idea', sort: 'title' })
    expect(view.result.current.getScrollOffset()).toBe(200)
  } finally { await view.unmount() }
})

it.each(['search', 'sort'] as const)('keeps the same repository list mounted when its %s changes', async change => {
  const repo = repository(jest.fn().mockResolvedValue(summaries()))
  const view = await render(<DocumentLibraryScreen repository={repo} />)
  try {
    const list = view.getByTestId('document-library-list')
    if (change === 'search') await fireEvent.changeText(view.getByLabelText('documents.search'), 'second')
    else {
      await fireEvent.press(view.getByTestId('document-sort-toggle'))
      await fireEvent.press(view.getByTestId('document-sort-title'))
    }
    expect(view.getByTestId('document-library-list')).toBe(list)
  } finally { await view.unmount() }
})

it.each(['viewport-first', 'content-first'] as const)('restores cached scroll with %s measurement and resets it on a new query', async (order) => {
  const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined)
  try {
    const repo = repository(jest.fn().mockResolvedValue(summaries()))
    const view = await render(<DocumentLibraryScreen repository={repo} />)
    const list = view.getByTestId('document-library-list')
    await fireEvent(list, 'layout', { nativeEvent: { layout: { width: 390, height: 100, x: 0, y: 0 } } })
    await fireEvent(list, 'contentSizeChange', 390, 600)
    await fireEvent.scroll(list, catalogScroll(240, 600, 100))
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

it.each(['drag', 'wheel', 'keyboard'] as const)('lets %s take over while the library list is still restoring', async intent => {
  const platform = jest.replaceProperty(Platform, 'OS', intent === 'drag' ? 'android' : 'web')
  const scroll = jest.spyOn(FlatList.prototype, 'scrollToOffset').mockImplementation(() => undefined)
  const repo = repository(jest.fn().mockResolvedValue(summaries()))
  let view: LibraryRender | undefined
  try {
    view = await render(<DocumentLibraryScreen repository={repo} />)
    const first = view.getByTestId('document-library-list')
    await fireEvent(first, 'layout', { nativeEvent: { layout: { width: 390, height: 400, x: 0, y: 0 } } })
    await fireEvent(first, 'contentSizeChange', 390, 2400)
    await fireEvent.scroll(first, catalogScroll(900, 2400, 400))
    await view.unmount()

    view = await render(<DocumentLibraryScreen repository={repo} />)
    const list = view.getByTestId('document-library-list')
    await fireEvent(list, 'layout', { nativeEvent: { layout: { width: 390, height: 400, x: 0, y: 0 } } })
    await fireEvent(list, 'contentSizeChange', 390, 650)
    expect(scroll).toHaveBeenLastCalledWith({ offset: 250, animated: false })
    await fireEvent.scroll(list, catalogScroll(250, 650, 400))
    if (intent === 'drag') await fireEvent(list, 'scrollBeginDrag', { nativeEvent: { contentOffset: { x: 0, y: 250 } } })
    if (intent === 'wheel') await fireEvent(list, 'wheel', { defaultPrevented: false, deltaY: 100 })
    if (intent === 'keyboard') await fireEvent(list, 'keyDown', { defaultPrevented: false, key: 'PageDown', target: null })
    scroll.mockClear()
    await fireEvent(list, 'contentSizeChange', 390, 2400)
    expect(scroll).not.toHaveBeenCalled()
    await fireEvent.scroll(list, catalogScroll(300, 2400, 400))
    await view.unmount()

    view = await render(<DocumentLibraryScreen repository={repo} />)
    const returned = view.getByTestId('document-library-list')
    await fireEvent(returned, 'layout', { nativeEvent: { layout: { width: 390, height: 400, x: 0, y: 0 } } })
    await fireEvent(returned, 'contentSizeChange', 390, 2400)
    expect(scroll).toHaveBeenLastCalledWith({ offset: 300, animated: false })
  } finally { await view?.unmount(); scroll.mockRestore(); platform.restore() }
})
