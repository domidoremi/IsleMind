import { act, renderHook } from '@testing-library/react-native'
import { usePreventRemove } from 'expo-router/react-navigation'
import { DocumentRecoveryCursor, SAVED_DOCUMENT_SCHEMA, type DocumentRecoveryContent, type DocumentRepository } from '@/modules/documents/document'
import { documentRecoveryKey } from '@/modules/documents/documentRecovery'
import { useDocumentEditorController } from './useDocumentEditorController'

const mockConfirm = jest.fn(async () => true)
const mockDispatch = jest.fn()
let mockDocumentId = 'saved'
const mockStack = { key: 'documents', index: 0, routes: [{ name: 'documents/edit' }] }
const mockNavigation = {
  dispatch: mockDispatch, getState: () => mockStack, isFocused: () => true,
  setParams: jest.fn(), canGoBack: () => false, addListener: () => () => undefined,
}

jest.mock('expo-router', () => ({
  router: {},
  useLocalSearchParams: () => ({ id: mockDocumentId }),
  useNavigation: () => mockNavigation,
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(effect, [effect]),
}))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => ({ confirm: mockConfirm }) }))
jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: jest.fn() } }))
jest.mock('@/presentation/app-shell/useBrowserLeaveGuard', () => ({ useBrowserLeaveGuard: jest.fn() }))
// Exercise the editor with its document contracts without loading retrieval or model installers.
jest.mock('@/modules/documents', () => ({
  ...jest.requireActual('@/modules/documents/document'),
  ...jest.requireActual('@/modules/documents/documentRecovery'),
}))

function fixture(withRecovery = true) {
  const saved = { schema: SAVED_DOCUMENT_SCHEMA, id: 'saved', revision: 'r1',
    title: 'Report', body: 'Saved body', createdAt: 1, updatedAt: 1 }
  let retained: DocumentRecoveryContent | null = null
  const cursor = new DocumentRecoveryCursor(documentRecoveryKey({ id: saved.id }), 'test-generation', null)
  const write = jest.fn(async (_cursor: DocumentRecoveryCursor, content: DocumentRecoveryContent | null) => { retained = content })
  const unexpectedWrite = jest.fn(async (): Promise<never> => { throw new Error('Unexpected document write') })
  const repository: DocumentRepository = {
    ...(withRecovery ? { draftRecovery: { load: async () => ({ cursor, content: retained }), write } } : {}),
    get: async () => saved, list: async () => [saved], loadSnapshot: async () => [saved],
    create: unexpectedWrite, save: unexpectedWrite, remove: unexpectedWrite, replaceSnapshot: unexpectedWrite, clear: unexpectedWrite,
  }
  return { repository, saved, write, unexpectedWrite, retained: () => retained }
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  let reject: (reason: unknown) => void = () => undefined
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

beforeEach(() => { jest.clearAllMocks(); mockDocumentId = 'saved' })

it.each([false, true])('retries retaining the current draft after discard cleanup fails (retry also fails: %s)', async retryFails => {
  const f = fixture()
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  try {
    await act(() => view.result.current.editDraft({ body: 'Retained unsaved text' }))
    expect(f.retained()?.draft.body).toBe('Retained unsaved text')
    expect(f.write).toHaveBeenCalledTimes(1)

    f.write.mockRejectedValueOnce(new Error('Recovery cleanup failed'))
    await act(async () => {
      const [blocked, onRemove] = jest.mocked(usePreventRemove).mock.lastCall!
      expect(blocked).toBe(true)
      onRemove({ data: { action: { type: 'GO_BACK' } } })
    })
    expect(view.result.current.recoveryError).toBe('recoverySaveFailed')
    expect(mockDispatch).not.toHaveBeenCalled()

    if (retryFails) f.write.mockRejectedValueOnce(new Error('Recovery storage still unavailable'))
    await act(() => view.result.current.retryRecovery())
    expect(f.write).toHaveBeenCalledTimes(3)
    expect(f.write).toHaveBeenLastCalledWith(expect.any(DocumentRecoveryCursor),
      expect.objectContaining({ draft: expect.objectContaining({ body: 'Retained unsaved text' }) }))
    expect(view.result.current.recoveryError).toBe(retryFails ? 'recoverySaveFailed' : null)
    if (retryFails) await act(() => view.result.current.retryRecovery())

    expect(view.result.current.recoveryError).toBeNull()
    expect(view.result.current.draft?.body).toBe('Retained unsaved text')
    expect(view.result.current.dirty).toBe(true)
    expect(f.retained()?.draft.body).toBe('Retained unsaved text')
    expect(f.unexpectedWrite).not.toHaveBeenCalled()
    expect(mockDispatch).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('preserves the new route draft when the previous document read completes late', async () => {
  const f = fixture(false)
  const oldDocument = { ...f.saved, id: 'old', title: 'Old report', body: 'Old saved body' }
  const newDocument = { ...f.saved, id: 'new', title: 'New report', body: 'New saved body' }
  const oldRead = deferred<typeof oldDocument>()
  const get = jest.fn(async (id: string) => id === oldDocument.id ? oldRead.promise : newDocument)
  const repository: DocumentRepository = { ...f.repository, get }
  mockDocumentId = oldDocument.id
  const view = await renderHook(() => useDocumentEditorController(repository))
  try {
    expect(view.result.current.loading).toBe(true)
    expect(view.result.current.draft).toBeNull()
    expect(get).toHaveBeenNthCalledWith(1, oldDocument.id, expect.objectContaining({ signal: expect.anything() }))

    await act(async () => { mockDocumentId = newDocument.id; await view.rerender() })
    expect(get).toHaveBeenNthCalledWith(2, newDocument.id, expect.objectContaining({ signal: expect.anything() }))
    await act(() => view.result.current.editDraft({ body: 'New unsaved body' }))
    await act(async () => { oldRead.resolve(oldDocument); await oldRead.promise })

    expect(view.result.current.draft).toEqual({ ...newDocument, body: 'New unsaved body' })
    expect(view.result.current.saved).toEqual(newDocument)
    expect(view.result.current.error).toBeNull()
    expect(view.result.current.dirty).toBe(true)
    expect(view.result.current.loading).toBe(false)
    expect(view.result.current.busy).toBe(false)
    expect(f.unexpectedWrite).not.toHaveBeenCalled()
  } finally {
    await view.unmount()
    oldRead.resolve(oldDocument)
  }
})

it.each(['success', 'failure'])('keeps the new route loading when the previous read completes with %s', async outcome => {
  const f = fixture(false)
  const oldDocument = { ...f.saved, id: 'old', title: 'Old report', body: 'Old saved body' }
  const newDocument = { ...f.saved, id: 'new', title: 'New report', body: 'New saved body' }
  const oldRead = deferred<typeof oldDocument>()
  const newRead = deferred<typeof newDocument>()
  const get = jest.fn(async (id: string) => id === oldDocument.id ? oldRead.promise : newRead.promise)
  const repository: DocumentRepository = { ...f.repository, get }
  mockDocumentId = oldDocument.id
  const view = await renderHook(() => useDocumentEditorController(repository))
  try {
    expect(get).toHaveBeenNthCalledWith(1, oldDocument.id, expect.objectContaining({ signal: expect.anything() }))
    await act(async () => { mockDocumentId = newDocument.id; await view.rerender() })
    expect(get).toHaveBeenNthCalledWith(2, newDocument.id, expect.objectContaining({ signal: expect.anything() }))

    await act(async () => {
      if (outcome === 'success') oldRead.resolve(oldDocument)
      else oldRead.reject(new Error('Previous document read failed'))
      await oldRead.promise.catch(() => undefined)
    })
    expect(view.result.current).toMatchObject({
      draft: null, saved: null, error: null, loading: true, busy: false, dirty: false,
    })

    await act(async () => { newRead.resolve(newDocument); await newRead.promise })
    expect(view.result.current).toMatchObject({
      draft: newDocument, saved: newDocument, error: null, loading: false, busy: false, dirty: false,
    })
    expect(get).toHaveBeenCalledTimes(2)
    expect(f.unexpectedWrite).not.toHaveBeenCalled()
  } finally {
    await view.unmount()
    oldRead.resolve(oldDocument)
    newRead.resolve(newDocument)
  }
})

it.each(['success', 'failure'])('preserves a new document save when the previous save completes with %s', async outcome => {
  const f = fixture(false)
  const oldDocument = { ...f.saved, id: 'old', title: 'Old report', body: 'Old saved body' }
  const newDocument = { ...f.saved, id: 'new', title: 'New report', body: 'New saved body' }
  const oldResult = { ...oldDocument, revision: 'r2', body: 'Old unsaved body' }
  const newResult = { ...newDocument, revision: 'r2', body: 'New unsaved body' }
  const oldSave = deferred<typeof oldResult>()
  const newSave = deferred<typeof newResult>()
  const get = jest.fn(async (id: string) => id === oldDocument.id ? oldDocument : newDocument)
  const save = jest.fn((...args: Parameters<DocumentRepository['save']>) =>
    args[0] === oldDocument.id ? oldSave.promise : newSave.promise)
  const repository: DocumentRepository = { ...f.repository, get, save }
  mockDocumentId = oldDocument.id
  const view = await renderHook(() => useDocumentEditorController(repository))
  try {
    await act(() => {
      view.result.current.editDraft({ body: oldResult.body })
      void view.result.current.save()
    })
    expect(save).toHaveBeenNthCalledWith(1, oldDocument.id, oldDocument.revision, {
      title: oldDocument.title, body: oldResult.body, reviewContext: null,
    })

    await act(async () => { mockDocumentId = newDocument.id; await view.rerender() })
    expect(view.result.current.saved).toEqual(newDocument)
    expect(view.result.current.dirty).toBe(false)
    expect(view.result.current.busy).toBe(false)
    await act(() => {
      view.result.current.editDraft({ body: newResult.body })
      void view.result.current.save()
    })
    expect(save).toHaveBeenNthCalledWith(2, newDocument.id, newDocument.revision, {
      title: newDocument.title, body: newResult.body, reviewContext: null,
    })
    expect(view.result.current.busy).toBe(true)

    await act(async () => {
      if (outcome === 'success') oldSave.resolve(oldResult)
      else oldSave.reject(new Error('Previous document save failed'))
      await oldSave.promise.catch(() => undefined)
    })

    expect(view.result.current.draft).toEqual({ ...newDocument, body: newResult.body })
    expect(view.result.current.saved).toEqual(newDocument)
    expect(view.result.current.error).toBeNull()
    expect(view.result.current.dirty).toBe(true)
    expect(view.result.current.busy).toBe(true)
    expect(view.result.current.operation).toBe('save')

    await act(async () => { newSave.resolve(newResult); await newSave.promise })
    expect(view.result.current.draft).toEqual(newResult)
    expect(view.result.current.saved).toEqual(newResult)
    expect(view.result.current.error).toBeNull()
    expect(view.result.current.dirty).toBe(false)
    expect(view.result.current.busy).toBe(false)
    expect(save).toHaveBeenCalledTimes(2)
    expect(f.unexpectedWrite).not.toHaveBeenCalled()
  } finally {
    await view.unmount()
    oldSave.resolve(oldResult)
    newSave.resolve(newResult)
  }
})
