import { act, renderHook } from '@testing-library/react-native'
import type { DocumentRepository, DocumentSummary } from '@/modules/documents'
import { captureDocumentCatalogSave, removeDeletedDocumentFromCatalog, useDocumentLibraryViewState } from './useDocumentLibraryViewState'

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

it('keeps the committed summary across a stale catalog read without copying a document body into either library', async () => {
  const original = { id: 'report', title: 'Old report', createdAt: 1, updatedAt: 1 }
  const summary = { ...original, title: 'New report', updatedAt: 3 }
  const saved = { ...summary, body: 'Private text', revision: 'new', reviewContext: { body: 'Reviewed text' } }
  const stale = Promise.withResolvers<DocumentSummary[]>()
  const list = jest.fn<ReturnType<DocumentRepository['list']>, Parameters<DocumentRepository['list']>>()
    .mockResolvedValueOnce([original]).mockReturnValueOnce(stale.promise).mockRejectedValueOnce(new Error('Read failed'))
  const repository = { list } as unknown as DocumentRepository
  const view = await renderHook(() => useDocumentLibraryViewState(repository))
  const other = await renderHook(() => useDocumentLibraryViewState({} as DocumentRepository))
  const { signal } = new AbortController()
  await act(() => view.result.current.refreshDocuments(signal))
  await act(() => {
    view.result.current.setQuery('report')
    view.result.current.setSort('title')
    view.result.current.setOpenedId(original.id)
    view.result.current.setScrollOffset(120)
  })
  const refresh = view.result.current.refreshDocuments(signal)
  const commit = captureDocumentCatalogSave(repository, original.id)
  await act(() => commit(saved))
  expect(view.result.current.documents).toEqual([summary])
  expect(view.result.current).toMatchObject({ openedId: original.id, sort: 'title', query: 'report' })
  expect(view.result.current.getScrollOffset()).toBe(120)
  expect(other.result.current.documents).toEqual([])
  await act(async () => {
    stale.resolve([original])
    await expect(refresh).rejects.toThrow('Read failed')
  })
  expect(view.result.current.documents).toEqual([summary])
})

it('ignores older save results after an intervening save or deletion of the same document', async () => {
  const repository = {} as DocumentRepository
  const view = await renderHook(() => useDocumentLibraryViewState(repository))
  const original = { id: 'report', title: 'Original', createdAt: 1, updatedAt: Number.MAX_SAFE_INTEGER }
  await act(() => captureDocumentCatalogSave(repository)(original))
  const stale = captureDocumentCatalogSave(repository, original.id)
  const newer = { ...original, title: 'Newer' }
  await act(() => captureDocumentCatalogSave(repository, original.id)(newer))
  await act(() => stale({ ...original, title: 'Late' }))
  expect(view.result.current.documents).toEqual([newer])

  const pending = captureDocumentCatalogSave(repository, original.id)
  await act(() => removeDeletedDocumentFromCatalog(repository, original.id))
  await act(() => pending({ ...original, title: 'Late' }))
  expect(view.result.current.documents).toEqual([])
})

it.each(['another document changes', 'the catalog order changes'] as const)(
  'keeps a pending save valid when %s without changing its document', async change => {
    const original = { id: 'report', title: 'Original', createdAt: 1, updatedAt: 1 }
    const other = { id: 'other', title: 'Other document', createdAt: 2, updatedAt: 2 }
    const refreshed = change === 'another document changes'
      ? [{ ...other, title: 'Updated other document', updatedAt: 3 }, { ...original }]
      : [{ ...other }, { ...original }]
    const list = jest.fn<ReturnType<DocumentRepository['list']>, Parameters<DocumentRepository['list']>>()
      .mockResolvedValueOnce([original, other]).mockResolvedValueOnce(refreshed)
    const repository = { list } as unknown as DocumentRepository
    const view = await renderHook(() => useDocumentLibraryViewState(repository))
    const { signal } = new AbortController()
    await act(() => view.result.current.refreshDocuments(signal))
    const commit = captureDocumentCatalogSave(repository, original.id)

    await act(() => view.result.current.refreshDocuments(signal))
    const saved = { ...original, title: 'Saved report', updatedAt: 4 }
    await act(() => commit(saved))

    expect(view.result.current.documents).toEqual([saved, refreshed[0]])
  },
)

it.each(['changed', 'removed'] as const)('rejects a pending save after its own document is %s by a refresh', async change => {
  const original = { id: 'report', title: 'Original', createdAt: 1, updatedAt: 1 }
  const refreshed = change === 'changed' ? [{ ...original, title: 'Newer report', updatedAt: 3 }] : []
  const list = jest.fn<ReturnType<DocumentRepository['list']>, Parameters<DocumentRepository['list']>>()
    .mockResolvedValueOnce([original]).mockResolvedValueOnce(refreshed)
  const repository = { list } as unknown as DocumentRepository
  const view = await renderHook(() => useDocumentLibraryViewState(repository))
  const { signal } = new AbortController()
  await act(() => view.result.current.refreshDocuments(signal))
  const commit = captureDocumentCatalogSave(repository, original.id)

  await act(() => view.result.current.refreshDocuments(signal))
  await act(() => commit({ ...original, title: 'Late save', updatedAt: 2 }))

  expect(view.result.current.documents).toEqual(refreshed)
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
