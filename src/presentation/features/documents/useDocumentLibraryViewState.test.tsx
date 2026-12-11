import { act, renderHook } from '@testing-library/react-native'
import type { DocumentRepository, DocumentSummary } from '@/modules/documents'
import { removeDeletedDocumentFromCatalog, useDocumentLibraryViewState } from './useDocumentLibraryViewState'

it('restores search, sorting, the opened row and scroll when a route remounts', async () => {
  const repository = {} as DocumentRepository
  const screen = await renderHook(() => useDocumentLibraryViewState(repository))
  await act(() => {
    screen.result.current.setQuery('Report')
    screen.result.current.setSort('title')
    screen.result.current.setOpenedId('report')
    screen.result.current.setScrollOffset(400)
  })
  await screen.unmount()
  const returned = await renderHook(() => useDocumentLibraryViewState(repository))
  expect(returned.result.current).toMatchObject({ query: 'Report', sort: 'title', openedId: 'report' })
  expect(returned.result.current.getScrollOffset()).toBe(400)
  await act(() => returned.result.current.setQuery('Another'))
  expect(returned.result.current.getScrollOffset()).toBe(0)
  await act(() => returned.result.current.setScrollOffset(200))
  await act(() => returned.result.current.setSort('updated'))
  expect(returned.result.current.getScrollOffset()).toBe(0)
})

it('isolates view state by repository and does not publish every scroll into React', async () => {
  const repository = {} as DocumentRepository
  const screen = await renderHook(() => useDocumentLibraryViewState(repository))
  const current = screen.result.current
  await act(() => current.setScrollOffset(240))
  expect(screen.result.current).toBe(current)
  const another = await renderHook(() => useDocumentLibraryViewState({} as DocumentRepository))
  expect(another.result.current.getScrollOffset()).toBe(0)
  await act(() => current.setScrollOffset(NaN))
  expect(current.getScrollOffset()).toBe(0)
})

it('keeps a deleted row out of the catalog when a read started before deletion finishes', async () => {
  const deleted = { id: 'deleted', title: 'Deleted', createdAt: 1, updatedAt: 1 }
  const retained = { id: 'retained', title: 'Retained', createdAt: 2, updatedAt: 2 }
  const updated = { ...retained, title: 'Updated', updatedAt: 3 }
  const staleRead = Promise.withResolvers<DocumentSummary[]>()
  const freshRead = Promise.withResolvers<DocumentSummary[]>()
  const list = jest.fn<ReturnType<DocumentRepository['list']>, Parameters<DocumentRepository['list']>>()
    .mockResolvedValueOnce([retained, deleted])
    .mockReturnValueOnce(staleRead.promise)
    .mockReturnValueOnce(freshRead.promise)
  const repository: DocumentRepository = {
    list,
    get: async () => undefined,
    create: async () => { throw new Error('Unexpected create') },
    save: async () => { throw new Error('Unexpected save') },
    remove: async () => {},
    loadSnapshot: async () => [],
    replaceSnapshot: async () => {},
    clear: async () => {},
  }
  const screen = await renderHook(() => useDocumentLibraryViewState(repository))
  const { signal } = new AbortController()
  await act(() => screen.result.current.refreshDocuments(signal))
  await act(() => screen.result.current.setOpenedId(deleted.id))

  const pendingRefresh = screen.result.current.refreshDocuments(signal)
  await act(() => removeDeletedDocumentFromCatalog(repository, deleted.id))
  expect(screen.result.current.documents).toEqual([retained])
  expect(screen.result.current.openedId).toBeUndefined()

  await act(() => staleRead.resolve([retained, deleted]))
  expect(screen.result.current.documents).toEqual([retained])
  expect(list).toHaveBeenCalledTimes(3)

  await act(async () => {
    freshRead.resolve([updated])
    await pendingRefresh
  })
  expect(screen.result.current.documents).toEqual([updated])
})
