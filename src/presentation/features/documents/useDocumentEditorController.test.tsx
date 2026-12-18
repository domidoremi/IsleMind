import { act, renderHook } from '@testing-library/react-native'
import { usePreventRemove } from 'expo-router/react-navigation'
import { DocumentRecoveryCursor, SAVED_DOCUMENT_SCHEMA, type DocumentRecoveryContent, type DocumentRepository } from '@/modules/documents/document'
import { documentRecoveryKey } from '@/modules/documents/documentRecovery'
import { useDocumentEditorController } from './useDocumentEditorController'

const mockConfirm = jest.fn(async () => true)
const mockDispatch = jest.fn()
const mockStack = { key: 'documents', index: 0, routes: [{ name: 'documents/edit' }] }
const mockNavigation = {
  dispatch: mockDispatch, getState: () => mockStack, isFocused: () => true,
  setParams: jest.fn(), canGoBack: () => false, addListener: () => () => undefined,
}

jest.mock('expo-router', () => ({
  router: {},
  useLocalSearchParams: () => ({ id: 'saved' }),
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

function fixture() {
  const saved = { schema: SAVED_DOCUMENT_SCHEMA, id: 'saved', revision: 'r1',
    title: 'Report', body: 'Saved body', createdAt: 1, updatedAt: 1 }
  let retained: DocumentRecoveryContent | null = null
  const cursor = new DocumentRecoveryCursor(documentRecoveryKey({ id: saved.id }), 'test-generation', null)
  const write = jest.fn(async (_cursor: DocumentRecoveryCursor, content: DocumentRecoveryContent | null) => { retained = content })
  const unexpectedWrite = jest.fn(async (): Promise<never> => { throw new Error('Unexpected document write') })
  const repository: DocumentRepository = {
    draftRecovery: { load: async () => ({ cursor, content: retained }), write },
    get: async () => saved, list: async () => [saved], loadSnapshot: async () => [saved],
    create: unexpectedWrite, save: unexpectedWrite, remove: unexpectedWrite, replaceSnapshot: unexpectedWrite, clear: unexpectedWrite,
  }
  return { repository, write, unexpectedWrite, retained: () => retained }
}

beforeEach(() => { jest.clearAllMocks() })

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
