import { act, renderHook } from '@testing-library/react-native'
import { DocumentTextImportError, type DocumentDraft, type DocumentRepository, type SavedDocument } from '@/modules/documents'
import { useDocumentLibraryViewState } from './useDocumentLibraryViewState'
import { useDocumentTextImport, type DocumentTextFilePicker } from './useDocumentTextImport'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'

let mockFocusEvents: { focus: () => void; blur: () => void } | undefined
jest.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(() => {
    let cleanup = effect()
    const blur = () => { cleanup?.(); cleanup = undefined }
    const events = { focus: () => { cleanup = effect() }, blur }
    mockFocusEvents = events
    return () => { blur(); if (mockFocusEvents === events) mockFocusEvents = undefined }
  }, [effect]),
}))

const draft: DocumentDraft = { title: 'Imported plan', body: '  # Plan\r\n\n尾部  \n' }
const saved: SavedDocument = { ...draft, schema: 'islemind.saved-document.v2', id: 'file%2F:/?#', revision: 'revision', createdAt: 1, updatedAt: 1 }
function repository(create = jest.fn().mockResolvedValue(saved)) { return { create } as unknown as DocumentRepository }
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
function mockPicker() { return jest.fn<ReturnType<DocumentTextFilePicker>, Parameters<DocumentTextFilePicker>>() }
afterEach(() => { expect(appUpdateActivity.getSnapshot().blocked).toBe(false) })

it('starts the picker in the gesture, saves the exact draft once, captures the catalog and opens the returned identity', async () => {
  const repo = repository(), picker = mockPicker().mockResolvedValue(draft), opened = jest.fn()
  const view = await renderHook(() => ({ importer: useDocumentTextImport(repo, picker, 'Untitled', opened), catalog: useDocumentLibraryViewState(repo) }))
  await act(async () => {
    const pending = view.result.current.importer.start()
    expect(picker).toHaveBeenCalledWith({ signal: expect.any(AbortSignal), untitledTitle: 'Untitled' })
    await pending
  })
  expect(repo.create).toHaveBeenCalledTimes(1)
  expect(repo.create).toHaveBeenCalledWith(draft)
  expect(view.result.current.catalog.documents).toEqual([{ id: saved.id, title: draft.title, createdAt: 1, updatedAt: 1 }])
  expect(opened).toHaveBeenCalledWith(saved.id)
  expect(view.result.current.importer.phase).toBe('idle')
})

it('keeps picker reads and durable saves single-flight even before React renders the busy state', async () => {
  const file = deferred<DocumentDraft | undefined>(), write = deferred<SavedDocument>()
  const repo = repository(jest.fn().mockReturnValue(write.promise)), picker = mockPicker().mockReturnValue(file.promise)
  const opened = jest.fn(), view = await renderHook(() => useDocumentTextImport(repo, picker, 'Untitled', opened))
  let pending!: Promise<void>
  await act(async () => { pending = view.result.current.start(); await view.result.current.start() })
  expect(picker).toHaveBeenCalledTimes(1)
  expect(view.result.current.phase).toBe('reading')
  await act(async () => { file.resolve(draft); await Promise.resolve() })
  expect(view.result.current.phase).toBe('saving')
  await act(async () => { view.result.current.cancel(); await view.result.current.start() })
  expect(picker.mock.calls[0][0].signal.aborted).toBe(false)
  expect(repo.create).toHaveBeenCalledTimes(1)
  await act(async () => { write.resolve(saved); await pending })
  expect(opened).toHaveBeenCalledTimes(1)
})

it('treats chooser cancellation as a no-op and permits an explicit retry', async () => {
  const repo = repository(), picker = mockPicker().mockResolvedValueOnce(undefined).mockResolvedValueOnce(draft)
  const view = await renderHook(() => useDocumentTextImport(repo, picker, 'Untitled', jest.fn()))
  await act(() => view.result.current.start())
  expect(repo.create).not.toHaveBeenCalled()
  expect(view.result.current.error).toBeUndefined()
  await act(() => view.result.current.start())
  expect(repo.create).toHaveBeenCalledTimes(1)
})

it.each(['unsupported-type', 'too-large', 'read-failed'] as const)('surfaces %s without creating anything and permits a fresh import', async reason => {
  const repo = repository(), picker = mockPicker().mockRejectedValueOnce(new DocumentTextImportError(reason)).mockResolvedValueOnce(draft)
  const view = await renderHook(() => useDocumentTextImport(repo, picker, 'Untitled', jest.fn()))
  await act(() => view.result.current.start())
  expect(view.result.current.error).toBe(reason)
  expect(repo.create).not.toHaveBeenCalled()
  await act(() => view.result.current.start())
  expect(view.result.current.error).toBeUndefined()
  expect(repo.create).toHaveBeenCalledTimes(1)
})

it('reports an unconfirmed write without replaying it or claiming the file was not saved', async () => {
  const repo = repository(jest.fn().mockRejectedValue(new Error('Synthetic storage failure')))
  const picker = mockPicker().mockResolvedValue(draft), opened = jest.fn()
  const view = await renderHook(() => useDocumentTextImport(repo, picker, 'Untitled', opened))
  await act(() => view.result.current.start())
  expect(view.result.current.error).toBe('save-failed')
  expect(repo.create).toHaveBeenCalledTimes(1)
  expect(opened).not.toHaveBeenCalled()
})

it.each(['cancel', 'blur', 'unmount', 'repository', 'picker'] as const)('ignores a late file after %s and never starts a durable create', async lifecycle => {
  const selected = deferred<DocumentDraft | undefined>(), repo = repository(), nextRepo = repository()
  const picker = mockPicker().mockReturnValueOnce(selected.promise).mockResolvedValue(draft), nextPicker = mockPicker().mockResolvedValue(draft)
  const opened = jest.fn()
  const view = await renderHook(({ currentRepo, currentPicker }: { currentRepo: DocumentRepository; currentPicker: DocumentTextFilePicker }) => useDocumentTextImport(currentRepo, currentPicker, 'Untitled', opened),
    { initialProps: { currentRepo: repo, currentPicker: picker } })
  let pending!: Promise<void>
  await act(() => { pending = view.result.current.start() })
  try {
    if (lifecycle === 'cancel') await act(() => view.result.current.cancel())
    if (lifecycle === 'blur') await act(() => { mockFocusEvents!.blur(); mockFocusEvents!.focus() })
    if (lifecycle === 'unmount') await view.unmount()
    if (lifecycle === 'repository') await view.rerender({ currentRepo: nextRepo, currentPicker: picker })
    if (lifecycle === 'picker') await view.rerender({ currentRepo: repo, currentPicker: nextPicker })
    expect(picker.mock.calls[0][0].signal.aborted).toBe(true)
    expect(repo.create).not.toHaveBeenCalled()
    expect(nextRepo.create).not.toHaveBeenCalled()
    expect(opened).not.toHaveBeenCalled()
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
    if (lifecycle !== 'unmount') {
      expect(view.result.current.phase).toBe('idle')
      await act(() => view.result.current.start())
      expect(lifecycle === 'repository' ? nextRepo.create : repo.create).toHaveBeenCalledTimes(1)
    }
    await act(async () => { selected.resolve(draft); await pending })
    expect(repo.create).toHaveBeenCalledTimes(lifecycle === 'unmount' || lifecycle === 'repository' ? 0 : 1)
    expect(nextRepo.create).toHaveBeenCalledTimes(lifecycle === 'repository' ? 1 : 0)
    expect(opened).toHaveBeenCalledTimes(lifecycle === 'unmount' ? 0 : 1)
  } finally {
    await act(async () => { selected.resolve(draft); await pending })
  }
})

it.each([false, true])('releases a cancelled read before it settles and protects a fresh attempt from its late result and cancel event (failed: %s)', async failed => {
  const old = deferred<DocumentDraft | undefined>(), retry = deferred<DocumentDraft | undefined>()
  const repo = repository(), opened = jest.fn(), settled = jest.fn()
  const picker = mockPicker().mockReturnValueOnce(old.promise).mockReturnValueOnce(retry.promise)
  const view = await renderHook(() => useDocumentTextImport(repo, picker, 'Untitled', opened))
  let pending!: Promise<void>, retryPending: Promise<void> | undefined
  try {
    await act(() => { pending = view.result.current.start(); void pending.then(settled) })
    const cancelOldRead = view.result.current.cancel
    await act(cancelOldRead)
    expect(settled).toHaveBeenCalledTimes(1)
    expect(view.result.current.phase).toBe('idle')
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)

    await act(() => { retryPending = view.result.current.start() })
    expect(picker).toHaveBeenCalledTimes(2)
    await act(cancelOldRead)
    expect(picker.mock.calls[1][0].signal.aborted).toBe(false)
    await act(async () => {
      if (failed) old.reject(new Error('The old picker failed after cancellation'))
      else old.resolve({ ...draft, title: 'Old file' })
      await pending
    })
    expect(view.result.current.phase).toBe('reading')
    expect(view.result.current.error).toBeUndefined()
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    expect(repo.create).not.toHaveBeenCalled()
    expect(opened).not.toHaveBeenCalled()
    expect(settled).toHaveBeenCalledTimes(1)

    await act(async () => { retry.resolve(draft); await retryPending })
    expect(repo.create).toHaveBeenCalledTimes(1)
    expect(repo.create).toHaveBeenCalledWith(draft)
    expect(opened).toHaveBeenCalledTimes(1)
    expect(view.result.current.phase).toBe('idle')
  } finally {
    await act(async () => { old.resolve(undefined); retry.resolve(undefined); await pending; await retryPending })
  }
})

it.each(['blur', 'unmount', 'repository'] as const)('lets an already-started durable save settle after %s without navigating or contaminating a new repository', async lifecycle => {
  const write = deferred<SavedDocument>(), repo = repository(jest.fn().mockReturnValue(write.promise)), nextRepo = repository()
  const picker = mockPicker().mockResolvedValue(draft), opened = jest.fn()
  const view = await renderHook(({ currentRepo }: { currentRepo: DocumentRepository }) => ({ importer: useDocumentTextImport(currentRepo, picker, 'Untitled', opened),
    catalog: useDocumentLibraryViewState(currentRepo) }), { initialProps: { currentRepo: repo } })
  let pending!: Promise<void>
  await act(async () => { pending = view.result.current.importer.start(); await Promise.resolve() })
  expect(repo.create).toHaveBeenCalledTimes(1)
  if (lifecycle === 'blur') await act(() => { mockFocusEvents!.blur(); mockFocusEvents!.focus() })
  if (lifecycle === 'unmount') await view.unmount()
  if (lifecycle === 'repository') await view.rerender({ currentRepo: nextRepo })
  expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
  await act(async () => { write.resolve(saved); await pending })
  expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
  expect(opened).not.toHaveBeenCalled()
  expect(nextRepo.create).not.toHaveBeenCalled()
  const catalog = await renderHook(() => useDocumentLibraryViewState(repo))
  expect(catalog.result.current.documents.map(({ id }) => id)).toEqual([saved.id])
  if (lifecycle === 'repository') expect(view.result.current.catalog.documents).toEqual([])
})
