import { useLayoutEffect } from 'react'
import { act, renderHook } from '@testing-library/react-native'
import { Platform } from 'react-native'
import type { DocumentRepository, DocumentSummary } from '@/modules/documents'
import { useDocumentCatalogController } from './useDocumentCatalogController'

jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(effect, [effect]),
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }))
jest.mock('@/modules/documents', () => jest.requireActual('@/modules/documents/document'))

it.each([
  ['ready', 'ready'], ['ready', 'error'], ['error', 'ready'], ['error', 'error'],
] as const)('starts the next library in loading after %s, then shows its own %s result', async (previousStatus, nextStatus) => {
  const previous = { list: jest.fn(async () => {
    if (previousStatus === 'error') throw new Error('Previous library unavailable')
    return []
  }) } as unknown as DocumentRepository
  const pending = Promise.withResolvers<DocumentSummary[]>()
  const next = { list: jest.fn(() => pending.promise) } as unknown as DocumentRepository
  const commits: { repository: DocumentRepository; status: string; empty: boolean }[] = []
  const view = await renderHook(({ repository }: { repository: DocumentRepository }) => {
    const catalog = useDocumentCatalogController(repository)
    useLayoutEffect(() => {
      commits.push({ repository, status: catalog.status, empty: catalog.status === 'ready' && !catalog.retainingRows })
    })
    return catalog
  }, { initialProps: { repository: previous } })
  try {
    expect(view.result.current.status).toBe(previousStatus)
    commits.length = 0

    await view.rerender({ repository: next })
    expect(commits.length).toBeGreaterThan(0)
    expect(commits.every(commit => commit.repository === next && commit.status === 'loading' && !commit.empty)).toBe(true)

    const document = { id: 'current', title: 'Current library', createdAt: 1, updatedAt: 1 }
    await act(() => {
      if (nextStatus === 'ready') pending.resolve([document])
      else pending.reject(new Error('Current library unavailable'))
    })
    expect(view.result.current.status).toBe(nextStatus)
    expect(view.result.current.documents).toEqual(nextStatus === 'ready' ? [document] : [])
  } finally { await view.unmount() }
})

it('keeps the saved catalog position while measured content grows and old scroll events arrive', async () => {
  const repository = { list: jest.fn(async () => [{ id: 'note', title: 'Note', createdAt: 1, updatedAt: 1 }]) } as unknown as DocumentRepository
  const first = await renderHook(() => useDocumentCatalogController(repository))
  await act(() => {
    first.result.current.onViewport(400)
    first.result.current.onContent(2400)
    first.result.current.onScroll(900)
  })
  await first.unmount()

  const returned = await renderHook(() => useDocumentCatalogController(repository))
  const scrollToOffset = jest.fn()
  returned.result.current.list.current = { scrollToOffset } as unknown as NonNullable<typeof returned.result.current.list.current>
  try {
    await act(() => {
      returned.result.current.onViewport(400)
      returned.result.current.onContent(650)
      returned.result.current.onScroll(250)
    })
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 250, animated: false })
    expect(returned.result.current.getScrollOffset()).toBe(900)

    await act(() => returned.result.current.onContent(1000))
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 600, animated: false })
    await act(() => returned.result.current.onContent(2000))
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 900, animated: false })
    scrollToOffset.mockClear()
    await act(() => {
      returned.result.current.onScroll(600)
      returned.result.current.onViewport(450)
      returned.result.current.onContent(2200)
    })
    expect(returned.result.current.getScrollOffset()).toBe(900)
    expect(scrollToOffset).not.toHaveBeenCalled()

    await act(() => {
      returned.result.current.onScroll(900)
      returned.result.current.onScroll(1000)
      returned.result.current.onContent(2400)
    })
    expect(returned.result.current.getScrollOffset()).toBe(1000)
    expect(scrollToOffset).not.toHaveBeenCalled()
  } finally { await returned.unmount() }
})

async function returningCatalog() {
  const repository = { list: jest.fn(async () => [{ id: 'note', title: 'Note', createdAt: 1, updatedAt: 1 }]) } as unknown as DocumentRepository
  const first = await renderHook(() => useDocumentCatalogController(repository))
  first.result.current.setScrollOffset(900)
  await first.unmount()
  const view = await renderHook(() => useDocumentCatalogController(repository))
  const scrollToOffset = jest.fn()
  view.result.current.list.current = { scrollToOffset } as unknown as NonNullable<typeof view.result.current.list.current>
  await act(() => {
    view.result.current.onViewport(400)
    view.result.current.onContent(650)
    view.result.current.onScroll(250)
  })
  return { view, scrollToOffset }
}

it.each(['drag', 'wheel', 'keyboard', 'pointer'] as const)('stops restoring when the user takes over with %s', async intent => {
  const platform = jest.replaceProperty(Platform, 'OS', intent === 'drag' ? 'android' : 'web')
  const { view, scrollToOffset } = await returningCatalog()
  try {
    await act(() => {
      const handlers = view.result.current.scrollIntentProps
      if (intent === 'drag') handlers.onScrollBeginDrag()
      if (intent === 'wheel') handlers.onWheel?.({ defaultPrevented: false, deltaY: 100 })
      if (intent === 'keyboard') handlers.onKeyDown?.({ defaultPrevented: false, key: 'PageDown', target: null })
      if (intent === 'pointer') handlers.onPointerDown?.({ nativeEvent: { isPrimary: true, button: 0 } } as Parameters<NonNullable<typeof handlers.onPointerDown>>[0])
    })
    expect(view.result.current.getScrollOffset()).toBe(250)
    scrollToOffset.mockClear()
    await act(() => {
      view.result.current.onContent(2000)
      view.result.current.onViewport(450)
      view.result.current.onScroll(300)
    })
    expect(scrollToOffset).not.toHaveBeenCalled()
    expect(view.result.current.getScrollOffset()).toBe(300)
  } finally { await view.unmount(); platform.restore() }
})

it.each(['zoom', 'horizontal wheel', 'input key', 'modified key', 'prevented key', 'secondary pointer'] as const)(
  'keeps restoring through a Web %s interaction that does not scroll the catalog', async intent => {
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    const { view, scrollToOffset } = await returningCatalog()
    try {
      await act(() => {
        const handlers = view.result.current.scrollIntentProps
        if (intent === 'zoom') handlers.onWheel?.({ defaultPrevented: false, deltaY: 100, ctrlKey: true })
        if (intent === 'horizontal wheel') handlers.onWheel?.({ defaultPrevented: false, deltaY: 100, shiftKey: true })
        if (intent === 'input key') handlers.onKeyDown?.({ defaultPrevented: false, key: 'ArrowDown', target: { closest: () => ({}) } })
        if (intent === 'modified key') handlers.onKeyDown?.({ defaultPrevented: false, key: 'Home', target: null, ctrlKey: true })
        if (intent === 'prevented key') handlers.onKeyDown?.({ defaultPrevented: true, key: 'End', target: null })
        if (intent === 'secondary pointer') handlers.onPointerDown?.({ nativeEvent: { isPrimary: true, button: 2 } } as Parameters<NonNullable<typeof handlers.onPointerDown>>[0])
        view.result.current.onContent(2000)
      })
      expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 900, animated: false })
      expect(view.result.current.getScrollOffset()).toBe(900)
    } finally { await view.unmount(); platform.restore() }
  },
)

it.each(['query', 'sort'] as const)('cancels the old restoration when the %s changes', async change => {
  const { view, scrollToOffset } = await returningCatalog()
  try {
    await act(() => {
      if (change === 'query') view.result.current.changeQuery('note')
      else view.result.current.changeSort('title')
    })
    expect(view.result.current.getScrollOffset()).toBe(0)
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: false })
    scrollToOffset.mockClear()
    await act(() => view.result.current.onContent(2000))
    expect(scrollToOffset).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('continues restoring when the current sort is selected again', async () => {
  const { view, scrollToOffset } = await returningCatalog()
  try {
    await act(() => view.result.current.changeSort('updated'))
    expect(view.result.current.getScrollOffset()).toBe(900)
    await act(() => view.result.current.onContent(2000))
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 900, animated: false })
  } finally { await view.unmount() }
})

it('keeps the viewport measured before the first asynchronous catalog snapshot', async () => {
  const pending = Promise.withResolvers<DocumentSummary[]>()
  const repository = { list: jest.fn(() => pending.promise) } as unknown as DocumentRepository
  const first = await renderHook(() => useDocumentCatalogController(repository))
  first.result.current.setScrollOffset(900)
  await first.unmount()
  const view = await renderHook(() => useDocumentCatalogController(repository))
  const scrollToOffset = jest.fn()
  view.result.current.list.current = { scrollToOffset } as unknown as NonNullable<typeof view.result.current.list.current>
  try {
    await act(() => {
      view.result.current.onViewport(400)
      view.result.current.onContent(650)
    })
    expect(scrollToOffset).not.toHaveBeenCalled()
    await act(() => pending.resolve([{ id: 'note', title: 'Note', createdAt: 1, updatedAt: 1 }]))
    await act(() => view.result.current.onContent(2000))
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 900, animated: false })
  } finally { await view.unmount() }
})

it('ignores restoration cancellation from a retired visit to the same library', async () => {
  const first = { list: jest.fn(async () => [{ id: 'note', title: 'Note', createdAt: 1, updatedAt: 1 }]) } as unknown as DocumentRepository
  const second = { list: jest.fn(async () => []) } as unknown as DocumentRepository
  const view = await renderHook(({ repository }: { repository: DocumentRepository }) => useDocumentCatalogController(repository), { initialProps: { repository: first } })
  const retired = view.result.current
  retired.setScrollOffset(900)
  const scrollToOffset = jest.fn()
  try {
    await view.rerender({ repository: second })
    await view.rerender({ repository: first })
    view.result.current.list.current = { scrollToOffset } as unknown as NonNullable<typeof view.result.current.list.current>
    await act(() => {
      view.result.current.onViewport(400)
      view.result.current.onContent(650)
      retired.scrollIntentProps.onScrollBeginDrag()
      retired.onScroll(50)
      retired.onContent(500)
      view.result.current.onContent(2000)
    })
    expect(view.result.current.getScrollOffset()).toBe(900)
    expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 900, animated: false })
  } finally { await view.unmount() }
})
