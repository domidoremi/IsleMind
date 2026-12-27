import { useEffect } from 'react'
import { BackHandler, Platform, Pressable, Text, TextInput } from 'react-native'
import { router, Stack, useLocalSearchParams, useNavigation, usePathname } from 'expo-router'
import { act, fireEvent, renderRouter, waitFor } from 'expo-router/testing-library'
import { DocumentConflictError, DocumentRecoveryCursor, documentRecoveryKey, parseSavedDocuments, SAVED_DOCUMENT_SCHEMA, type DocumentRecoveryContent, type DocumentRepository, type DocumentRevisionPort, type SavedDocument } from '@/modules/documents'
import DocumentEditorScreen from './DocumentEditorScreen'
import DocumentLibraryScreen from './DocumentLibraryScreen'
import { DocumentSourceContext } from './DocumentSourceContext'
import { useDocumentEditorController } from './useDocumentEditorController'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
const mockConfirm = jest.fn<Promise<boolean>, [{ title: string; signal?: AbortSignal }]>()
jest.mock('@/components/ui/isle', () => {
  const { Pressable, TextInput, View } = require('react-native')
  return { useIsleDialog: () => ({ confirm: mockConfirm }),
    IsleButton: ({ label, ...props }: { label: string }) => <Pressable accessibilityRole="button" accessibilityLabel={label} {...props} />,
    IslePressable: Pressable,
    IsleMotionFrame: View, IsleSearchField: TextInput, ISLE_MIN_TOUCH_TARGET: 44 }
})
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('@/hooks/useThemeMotion', () => ({ useThemeMotion: () => ({ transition: {} }) }))
jest.mock('@/components/ui/FeedbackGlyph', () => ({ FeedbackGlyph: require('react-native').View }))
jest.mock('./DocumentRevisionPanel', () => ({ DocumentRevisionPanel: () => null }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({
  ThemeDetailFrame: ({ children, actions }: { children: React.ReactNode; actions?: React.ReactNode }) => <>{actions}{children}</>,
}))
jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => ({
  conversations: [{ id: 'source-chat', title: 'Synthetic conversation', messages: [
    { id: 'source-answer', role: 'assistant', status: 'done', timestamp: 1, content: 'Synthetic answer' },
  ] }],
}) } }))

beforeEach(() => { mockConfirm.mockReset().mockResolvedValue(false) })
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks() })

it('opens the exact library document when its ID contains a literal percent escape', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const base = { schema: SAVED_DOCUMENT_SCHEMA, revision: 'stored-revision', createdAt: 1, updatedAt: 1 }
  const selected = { ...base, id: 'legacy-note%2F', title: 'Imported note', body: 'Selected document text' }
  const documents = parseSavedDocuments([selected,
    { ...base, id: 'legacy-note/', title: 'Other note', body: 'Different document text' },
  ])
  const get = jest.fn(async (id: string) => documents.find(document => document.id === id))
  const repository: DocumentRepository = {
    get, list: async () => documents, loadSnapshot: async () => documents,
    replaceSnapshot: async () => {}, clear: async () => {},
    create: async () => { throw new Error('Unexpected create') },
    save: async () => { throw new Error('Unexpected save') },
    remove: async () => { throw new Error('Unexpected delete') },
  }
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'documents/index': () => <DocumentLibraryScreen repository={repository} />,
    'documents/edit': () => {
      const editor = useDocumentEditorController(repository)
      return editor.draft ? <TextInput testID="selected-document-body" value={editor.draft.body} /> : null
    },
  }, { initialUrl: '/documents' })

  await fireEvent.press(await view.findByRole('button', { name: selected.title }))
  const body = await view.findByTestId('selected-document-body')
  expect(get.mock.calls.map(([id]) => id)).toEqual([selected.id])
  expect(body).toHaveProp('value', selected.body)
})

it.each([
  ['id=note-b', true],
  ['id=note-a&id=note-b', false],
  ['id=', false],
  ['conversationId=source-chat&conversationId=other-chat&messageId=source-answer', false],
  ['conversationId=source-chat&messageId=source-answer&messageId=other-answer', false],
] as const)('preserves document write ownership for /documents/edit?%s', async (query, valid) => {
  const base = { schema: SAVED_DOCUMENT_SCHEMA, revision: 'stored-revision', createdAt: 1, updatedAt: 1 }
  const documents = parseSavedDocuments([
    { ...base, id: 'note-a', title: 'Note A', body: 'Text A' },
    { ...base, id: 'note-b', title: 'Note B', body: 'Text B' },
  ])
  const get = jest.fn(async (id: string) => documents.find(document => document.id === id))
  const save = jest.fn<ReturnType<DocumentRepository['save']>, Parameters<DocumentRepository['save']>>(async (id, _revision, edit) => {
    const index = documents.findIndex(document => document.id === id)
    if (index === -1) throw new Error('Unknown document')
    return documents[index] = { ...documents[index], title: edit.title, body: edit.body, revision: 'updated-revision' }
  })
  const create = jest.fn(async () => { throw new Error('Unexpected create') })
  const remove = jest.fn(async () => { throw new Error('Unexpected delete') })
  const repository: DocumentRepository = {
    get, save, create, remove, list: async () => documents, loadSnapshot: async () => documents,
    replaceSnapshot: async () => {}, clear: async () => {},
  }
  const revision: DocumentRevisionPort = {
    listTargets: () => [], readSource: async () => { throw new Error('Unexpected revision read') },
    propose: async () => { throw new Error('Unexpected revision proposal') },
  }
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'documents/edit': () => <DocumentEditorScreen repository={repository} revision={revision} />,
    'documents/index': () => <Text>Library reached</Text>,
  }, { initialUrl: `/documents/edit?${query}` })

  // Try saving if the URL exposed an editor, then inspect the resulting repository state.
  const body = view.queryByTestId('document-body')
  if (body) {
    if (valid) expect(body).toHaveProp('value', 'Text B')
    await fireEvent.changeText(body, 'Edited text')
    await fireEvent.press(view.getByTestId('document-save-action'))
  }
  expect({ reads: get.mock.calls.map(([id]) => id), writes: save.mock.calls.map(([id]) => id), bodies: documents.map(document => document.body) })
    .toEqual(valid ? { reads: ['note-b'], writes: ['note-b'], bodies: ['Text A', 'Edited text'] }
      : { reads: [], writes: [], bodies: ['Text A', 'Text B'] })
  expect(create).not.toHaveBeenCalled()
  expect(remove).not.toHaveBeenCalled()
  if (!valid) {
    expect(body).toBeNull()
    expect(view.queryByTestId('document-save-action')).toBeNull()
    expect(view.getByRole('alert')).toHaveTextContent('documents.invalidLink')
    await fireEvent.press(view.getByRole('button', { name: 'documents.openLibrary' }))
    expect(await view.findByText('Library reached')).toBeVisible()
  }
})

it('opens the exact captured conversation and answer from a document without changing the draft', async () => {
  const conversationId = 'legacy-chat%2F'
  const messageId = 'legacy-answer%2F'
  const saved: SavedDocument = {
    schema: SAVED_DOCUMENT_SCHEMA, id: 'saved-with-origin', revision: 'stored-revision', createdAt: 1, updatedAt: 1,
    title: 'Imported note', body: 'Saved body', origin: { conversationId, messageId, conversationTitle: 'Imported chat',
      messageStatus: 'done', messageTimestamp: 1, originalText: 'Captured answer', citations: [] },
  }
  const rejectsWrites = () => { throw Error('Opening an origin must not write the document') }
  const repository: DocumentRepository = {
    get: async id => id === saved.id ? saved : undefined,
    list: async () => [saved], loadSnapshot: async () => [saved],
    create: rejectsWrites, save: rejectsWrites, remove: rejectsWrites, replaceSnapshot: rejectsWrites, clear: rejectsWrites,
  }
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'documents/edit': () => {
      const editor = useDocumentEditorController(repository)
      return editor.draft ? <>
        <TextInput testID="origin-document-body" value={editor.draft.body} onChangeText={body => editor.editDraft({ body })} />
        <DocumentSourceContext draft={editor.draft} tab="origin" busy={editor.busy} onRemoveReview={rejectsWrites} />
      </> : null
    },
    'chat/[id]': () => {
      const params = useLocalSearchParams<{ id: string; messageId: string; returnTo: string }>()
      return <>
        <Text testID="opened-origin">{JSON.stringify([params.id, params.messageId, params.returnTo])}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Return to note" onPress={() => router.back()} />
      </>
    },
  }, { initialUrl: `/documents/edit?id=${saved.id}` })

  await fireEvent.changeText(await view.findByTestId('origin-document-body'), 'Unsaved changes')
  await fireEvent.press(view.getByRole('button', { name: 'documents.openChat' }))
  expect(await view.findByTestId('opened-origin')).toHaveTextContent(JSON.stringify([conversationId, messageId, 'documents']))

  await fireEvent.press(view.getByRole('button', { name: 'Return to note' }))
  expect(await view.findByTestId('origin-document-body')).toHaveProp('value', 'Unsaved changes')
  expect(saved.body).toBe('Saved body')
})

it('promotes the retained editor after creating a document without changing its foreground source chat', async () => {
  const get = jest.fn<ReturnType<DocumentRepository['get']>, Parameters<DocumentRepository['get']>>(async () => undefined)
  let resolveWrite!: (record: SavedDocument) => void
  const pending = new Promise<SavedDocument>(resolve => { resolveWrite = resolve })
  const create = jest.fn((_draft: Parameters<DocumentRepository['create']>[0]) => pending)
  const repository: DocumentRepository = {
    get, create,
    list: async () => [], loadSnapshot: async () => [], replaceSnapshot: async () => {}, clear: async () => {},
    save: async () => { throw new Error('Expected first save to create the document') },
    remove: async () => { throw new Error('Unexpected delete') },
  }
  const mount = jest.fn()
  function Editor() {
    const editor = useDocumentEditorController(repository)
    const origin = editor.draft?.origin
    useEffect(() => { mount() }, [])
    return <>
      <Text testID="editor-id">{editor.id ?? 'unsaved'}</Text>
      <Text testID="editor-revision">{editor.saved?.revision ?? 'unsaved'}</Text>
      <Text testID="editor-source">{editor.conversationId}/{editor.messageId}</Text>
      <Pressable testID="save-document" disabled={!editor.canSave || editor.busy} onPress={() => void editor.save()} />
      {origin ? <Pressable testID="open-source" onPress={() => router.push({
        pathname: '/chat/[id]', params: { id: origin.conversationId, messageId: origin.messageId, returnTo: 'documents' },
      })} /> : null}
    </>
  }
  function Chat() {
    const params = useLocalSearchParams<{ id: string; messageId: string; returnTo: string }>()
    return <>
      <Text testID="chat-id">{params.id}</Text>
      <Text testID="chat-route">{usePathname()}?messageId={params.messageId}&amp;returnTo={params.returnTo}</Text>
      <Pressable testID="back-from-chat" onPress={() => router.back()} />
    </>
  }

  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'documents/edit': Editor,
    'chat/[id]': Chat,
  }, { initialUrl: '/documents/edit?conversationId=source-chat&messageId=source-answer' })
  await waitFor(() => expect(view.getByTestId('save-document')).toBeEnabled())
  await fireEvent.press(view.getByTestId('save-document'))
  expect(create).toHaveBeenCalledTimes(1)
  const draft = create.mock.calls[0][0]
  expect(draft.origin).toMatchObject({ conversationId: 'source-chat', messageId: 'source-answer' })
  await fireEvent.press(view.getByTestId('open-source'))
  const assertExactChat = () => {
    expect(view.getByTestId('chat-id')).toHaveTextContent(/^source-chat$/)
    expect(view.getByTestId('chat-route')).toHaveTextContent('/chat/source-chat?messageId=source-answer&returnTo=documents')
  }
  await waitFor(assertExactChat)

  await act(async () => resolveWrite({ ...draft, schema: SAVED_DOCUMENT_SCHEMA,
    id: 'created-document', revision: 'created-revision', createdAt: 2, updatedAt: 2 }))

  await waitFor(() => expect(view.getByTestId('editor-id', { includeHiddenElements: true })).toHaveTextContent(/^created-document$/))
  assertExactChat()

  await fireEvent.press(view.getByTestId('back-from-chat'))
  await waitFor(() => expect(view.getByTestId('editor-id')).toHaveTextContent(/^created-document$/))
  expect(view.getByTestId('editor-source')).toHaveTextContent(/^source-chat\/source-answer$/)
  expect(view.getByTestId('editor-revision')).toHaveTextContent(/^created-revision$/)
  expect(mount).toHaveBeenCalledTimes(1)
  expect(get).not.toHaveBeenCalled()
})

it.each(['direct link', 'library', 'chat'] as const)('returns a dirty editor opened from %s to the library after confirmed deletion', async (entry) => {
  const document: SavedDocument = { schema: SAVED_DOCUMENT_SCHEMA, id: 'saved-document', revision: 'stored-revision',
    title: 'Synthetic document', body: 'Saved text', createdAt: 1, updatedAt: 1 }
  let resolveDelete!: () => void
  const pending = new Promise<void>(resolve => { resolveDelete = resolve })
  const remove = jest.fn<ReturnType<DocumentRepository['remove']>, Parameters<DocumentRepository['remove']>>(() => pending)
  const repository: DocumentRepository = {
    get: async id => id === document.id ? document : undefined,
    remove, list: async () => [], loadSnapshot: async () => [], replaceSnapshot: async () => {}, clear: async () => {},
    create: async () => { throw new Error('Unexpected create') },
    save: async () => { throw new Error('Unexpected save') },
  }
  mockConfirm.mockImplementation(async ({ title }) => title === 'documents.deleteTitle')

  function Editor() {
    const editor = useDocumentEditorController(repository)
    return <>
      {editor.draft ? <TextInput testID="editable-body" value={editor.draft.body} editable={!editor.busy}
        onChangeText={body => editor.editDraft({ body })} /> : null}
      <Text testID="draft-state">{editor.dirty ? 'dirty' : 'clean'}</Text>
      <Pressable testID="delete-document" disabled={!editor.saved || editor.busy} onPress={() => void editor.remove()} />
    </>
  }
  const mountLibrary = jest.fn()
  function Library() {
    useEffect(() => { mountLibrary() }, [])
    return <>
      <Text testID="document-library">{usePathname()}</Text>
      <Pressable testID="open-document" onPress={() => router.push({ pathname: '/documents/edit', params: { id: document.id } })} />
      <Pressable testID="library-back" onPress={() => router.back()} />
    </>
  }

  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    index: () => <Pressable testID="open-library" onPress={() => router.push('/documents')} />,
    'chat/[id]': () => <Pressable testID="chat-open-document" onPress={() => router.push({
      pathname: '/documents/edit', params: { id: document.id, conversationId: 'source-chat', messageId: 'source-answer' },
    })} />,
    'documents/edit': Editor,
    'documents/index': Library,
  }, { initialUrl: entry === 'library' ? '/' : entry === 'chat' ? '/chat/source-chat' : `/documents/edit?id=${document.id}` })
  if (entry === 'library') {
    await fireEvent.press(view.getByTestId('open-library'))
    await fireEvent.press(await view.findByTestId('open-document'))
  } else if (entry === 'chat') {
    await fireEvent.press(view.getByTestId('chat-open-document'))
  }
  await waitFor(() => expect(view.getByTestId('editable-body')).toHaveProp('value', 'Saved text'))
  await fireEvent.changeText(view.getByTestId('editable-body'), 'Unsaved text')
  expect(view.getByTestId('draft-state')).toHaveTextContent(/^dirty$/)
  await fireEvent.press(view.getByTestId('delete-document'))
  await waitFor(() => expect(remove.mock.calls).toEqual([['saved-document', 'stored-revision']]))
  expect(view.queryByTestId('document-library')).toBeNull()

  await act(async () => resolveDelete())

  await waitFor(() => expect(view.getByTestId('document-library')).toHaveTextContent(/^\/documents$/))
  expect(view.queryByTestId('draft-state', { includeHiddenElements: true })).toBeNull()
  expect(mockConfirm.mock.calls.map(([options]) => options.title)).toEqual(['documents.deleteTitle'])
  expect(mountLibrary).toHaveBeenCalledTimes(1)
  if (entry !== 'direct link') {
    await fireEvent.press(view.getByTestId('library-back'))
    await waitFor(() => expect(view.getByTestId(entry === 'library' ? 'open-library' : 'chat-open-document')).toBeVisible())
  } else {
    expect(router.canGoBack()).toBe(false)
  }
})

it.each(['rename', 'new', 'copy after conflict', 'failure', 'conflict'] as const)(
  'retains only committed catalog changes when returning from %s and refreshing fails', async operation => {
    const original: SavedDocument = { schema: SAVED_DOCUMENT_SCHEMA, id: 'note', title: 'Project Alpha', body: 'Text',
      revision: 'original', createdAt: 1, updatedAt: 1 }
    const created = operation === 'new' || operation === 'copy after conflict'
    const result = { ...original, id: created ? 'created-note' : original.id, title: 'Project Gamma', revision: 'saved', updatedAt: 5 }
    const list = jest.fn<ReturnType<DocumentRepository['list']>, Parameters<DocumentRepository['list']>>()
      .mockResolvedValueOnce(operation === 'new' ? [] : [original]).mockRejectedValue(new Error('Unavailable catalog'))
    const repository: DocumentRepository = {
      get: async id => id === original.id ? original : undefined,
      list, loadSnapshot: async () => [], replaceSnapshot: async () => {}, clear: async () => {},
      create: async () => result,
      save: async () => {
        if (operation === 'failure') throw new Error('Save failed')
        if (operation !== 'rename') throw new DocumentConflictError()
        return result
      },
      remove: async () => { throw new Error('Unexpected delete') },
    }
    mockConfirm.mockImplementation(async ({ title }) => title === 'documents.discardTitle')
    function Editor() {
      const editor = useDocumentEditorController(repository)
      if (!editor.draft) return null
      return <>
        <TextInput testID="edit-title" value={editor.draft.title} onChangeText={title => editor.editDraft({ title })} />
        <Pressable testID="save-document" disabled={editor.busy || !editor.canSave} onPress={() => void editor.save()} />
        {editor.error ? <Pressable testID={editor.error} onPress={() => void editor.save(true)} /> : null}
        <Pressable testID="editor-back" disabled={editor.busy} onPress={editor.returnFromEditor} />
      </>
    }
    const view = await renderRouter({
      _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
      'documents/index': () => <DocumentLibraryScreen repository={repository} />,
      'documents/edit': Editor,
    }, { initialUrl: '/documents' })

    if (operation === 'new') await fireEvent.press(await view.findByTestId('document-library-create'))
    else {
      const row = await view.findByRole('button', { name: original.title })
      await fireEvent.changeText(view.getByLabelText('documents.search'), 'project')
      await fireEvent.press(row)
    }
    await fireEvent.changeText(await view.findByTestId('edit-title'), '  Project Gamma  ')
    await fireEvent.press(view.getByTestId('save-document'))
    if (operation === 'copy after conflict') await fireEvent.press(await view.findByTestId('conflict'))
    const rejected = operation === 'conflict' || operation === 'failure'
    if (rejected) expect(await view.findByTestId(operation === 'conflict' ? 'conflict' : 'saveFailed')).toBeVisible()
    else await waitFor(() => expect(view.getByTestId('edit-title')).toHaveProp('value', result.title))
    await fireEvent.press(view.getByTestId('editor-back'))

    expect(await view.findByRole('alert')).toHaveTextContent('documents.refreshFailed')
    expect(view.getByLabelText('documents.search')).toHaveProp('value', operation === 'new' ? '' : 'project')
    if (rejected) expect(view.queryByRole('button', { name: /Gamma/ })).toBeNull()
    else expect(view.getByTestId(`document-row-${result.id}`)).toHaveProp('accessibilityLabel', result.title)
    if (operation === 'rename') expect(view.queryByRole('button', { name: original.title })).toBeNull()
    if (rejected || operation === 'copy after conflict') expect(view.getByRole('button', { name: original.title })).toBeVisible()
  },
)

it('reopens a new blank document from the retained catalog when new-draft recovery and refresh fail', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const blank = { title: 'documents.untitled', body: '' }
  const saved: SavedDocument = { ...blank, schema: SAVED_DOCUMENT_SCHEMA, id: 'fresh-note', revision: 'r1', createdAt: 1, updatedAt: 1 }
  const create = jest.fn<ReturnType<DocumentRepository['create']>, Parameters<DocumentRepository['create']>>().mockResolvedValue(saved)
  const list = jest.fn<ReturnType<DocumentRepository['list']>, Parameters<DocumentRepository['list']>>()
    .mockResolvedValueOnce([]).mockRejectedValue(new Error('Unavailable catalog'))
  const load = jest.fn(async (key: string) => {
    if (key === documentRecoveryKey({})) throw new Error('Unreadable new draft')
    return { cursor: new DocumentRecoveryCursor(key, 'generation', null), content: null }
  })
  const unexpectedWrite = jest.fn(async () => { throw new Error('Only a new document may be created') })
  const repository: DocumentRepository = {
    create, list, get: async id => id === saved.id ? saved : undefined, loadSnapshot: async () => [],
    save: unexpectedWrite, remove: unexpectedWrite, replaceSnapshot: unexpectedWrite, clear: unexpectedWrite,
    draftRecovery: { load, write: unexpectedWrite },
  }
  const revision: DocumentRevisionPort = { listTargets: () => [], readSource: unexpectedWrite, propose: unexpectedWrite }
  const route = renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'documents/index': () => <DocumentLibraryScreen repository={repository} />,
    'documents/edit': () => <DocumentEditorScreen repository={repository} revision={revision} />,
  }, { initialUrl: '/documents' })
  const view = await route

  await fireEvent.press(await view.findByTestId('document-library-create'))
  expect(await view.findByRole('alert')).toHaveTextContent('documents.recoveryLoadFailed')
  await fireEvent.press(view.getByRole('button', { name: 'documents.createBlank' }))
  await waitFor(() => expect(route.getSearchParams().id).toBe(saved.id))
  expect(await view.findByTestId('document-body')).toHaveProp('value', '')
  expect(view.getByTestId('document-body')).toBeEnabled()
  expect(create.mock.calls).toEqual([[blank]])

  await act(() => router.back())
  expect(await view.findByRole('alert')).toHaveTextContent('documents.refreshFailed')
  await fireEvent.press(view.getByRole('button', { name: saved.title }))
  expect(await view.findByTestId('document-title')).toHaveProp('value', saved.title)
  expect(route.getSearchParams().id).toBe(saved.id)
  expect(load).toHaveBeenLastCalledWith(documentRecoveryKey({ id: saved.id }))
  expect(unexpectedWrite).not.toHaveBeenCalled()
})

it('removes a deleted document from the retained catalog even when refreshing fails', async () => {
  const base = { schema: SAVED_DOCUMENT_SCHEMA, revision: 'stored-revision', createdAt: 1, updatedAt: 1 }
  const deleted = { ...base, id: 'note-a', title: 'Project Alpha', body: 'Text A' }
  const retained = { ...base, id: 'note-b', title: 'Project Beta', body: 'Text B' }
  const list = jest.fn<ReturnType<DocumentRepository['list']>, Parameters<DocumentRepository['list']>>()
    .mockResolvedValueOnce([deleted, retained]).mockRejectedValue(new Error('Unavailable catalog'))
  const remove = jest.fn<ReturnType<DocumentRepository['remove']>, Parameters<DocumentRepository['remove']>>().mockResolvedValue(undefined)
  const repository: DocumentRepository = {
    get: async id => id === deleted.id ? deleted : undefined,
    list, remove, loadSnapshot: async () => [], replaceSnapshot: async () => {}, clear: async () => {},
    create: async () => { throw new Error('Unexpected create') },
    save: async () => { throw new Error('Unexpected save') },
  }
  mockConfirm.mockImplementation(async ({ title }) => title === 'documents.deleteTitle')
  function Editor() {
    const editor = useDocumentEditorController(repository)
    return <Pressable testID="delete-document" disabled={!editor.saved || editor.busy} onPress={() => void editor.remove()} />
  }
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'documents/index': () => <DocumentLibraryScreen repository={repository} />,
    'documents/edit': Editor,
  }, { initialUrl: '/documents' })

  const row = await view.findByRole('button', { name: deleted.title })
  await fireEvent.changeText(view.getByLabelText('documents.search'), 'project')
  await fireEvent.press(row)
  await waitFor(() => expect(view.getByTestId('delete-document')).toBeEnabled())
  await fireEvent.press(view.getByTestId('delete-document'))

  expect(await view.findByRole('alert')).toHaveTextContent('documents.refreshFailed')
  expect(remove).toHaveBeenCalledWith(deleted.id, deleted.revision)
  expect(view.queryByRole('button', { name: deleted.title })).toBeNull()
  expect(view.getByRole('button', { name: retained.title })).toBeVisible()
  expect(view.getByLabelText('documents.search')).toHaveProp('value', 'project')
})

it('returns to the retained document library after a confirmed dismissal from chat', async () => {
  let resolveDiscard!: (confirmed: boolean) => void
  mockConfirm.mockReturnValue(new Promise<boolean>(resolve => { resolveDiscard = resolve }))
  const repository: DocumentRepository = {
    get: async () => undefined,
    list: async () => [], loadSnapshot: async () => [], replaceSnapshot: async () => {}, clear: async () => {},
    create: async () => { throw new Error('Unexpected create') },
    save: async () => { throw new Error('Unexpected save') },
    remove: async () => { throw new Error('Unexpected delete') },
  }
  const mountLibrary = jest.fn()
  function Library() {
    useEffect(() => { mountLibrary() }, [])
    return <Pressable testID="new-document" onPress={() => router.push('/documents/edit')} />
  }
  function Editor() {
    const editor = useDocumentEditorController(repository)
    return <>
      {editor.draft ? <TextInput testID="draft-body" value={editor.draft.body}
        onChangeText={body => editor.editDraft({ body })} /> : null}
      <Pressable testID="cover-editor" disabled={!editor.dirty} onPress={() => router.push({
        pathname: '/chat/[id]', params: { id: 'covering-chat' },
      })} />
    </>
  }
  function Chat() {
    return <Pressable testID="dismiss-to-library" onPress={() => router.dismissTo('/documents')} />
  }

  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'documents/index': Library,
    'documents/edit': Editor,
    'chat/[id]': Chat,
  }, { initialUrl: '/documents' })
  await fireEvent.press(view.getByTestId('new-document'))
  await fireEvent.changeText(await view.findByTestId('draft-body'), 'Unsaved synthetic text')
  expect(view.getByTestId('cover-editor')).toBeEnabled()
  await fireEvent.press(view.getByTestId('cover-editor'))
  await fireEvent.press(await view.findByTestId('dismiss-to-library'))
  await waitFor(() => expect(mockConfirm.mock.calls.map(([options]) => options.title)).toEqual(['documents.discardTitle']))
  expect(view.getByTestId('dismiss-to-library')).toBeVisible()

  await act(async () => resolveDiscard(true))

  await waitFor(() => expect(view.getByTestId('new-document')).toBeVisible())
  expect(view.queryByTestId('draft-body', { includeHiddenElements: true })).toBeNull()
  expect(view.queryByTestId('dismiss-to-library', { includeHiddenElements: true })).toBeNull()
  expect(mountLibrary).toHaveBeenCalledTimes(1)
  expect(mockConfirm).toHaveBeenCalledTimes(1)
})

it('recovers new edits when another editor cancels a multi-screen dismissal after discard', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const saved: SavedDocument = { schema: SAVED_DOCUMENT_SCHEMA, id: 'saved', revision: 'r1',
    title: 'Document', body: 'Saved text', createdAt: 1, updatedAt: 1 }
  const source = { conversationId: 'source-chat', messageId: 'source-answer' }
  const retained = new Map<string, DocumentRecoveryContent | null>()
  const unexpectedWrite = async () => { throw new Error('Exiting must not change the document library') }
  const repository: DocumentRepository = {
    get: async () => saved, list: async () => [saved], loadSnapshot: async () => [saved],
    create: unexpectedWrite, save: unexpectedWrite, remove: unexpectedWrite, replaceSnapshot: unexpectedWrite, clear: unexpectedWrite,
    draftRecovery: {
      load: async key => ({ cursor: new DocumentRecoveryCursor(key, 'generation', null), content: retained.get(key) ?? null }),
      write: async (cursor, content) => { retained.set(cursor.key, content) },
    },
  }
  function Editor() {
    const editor = useDocumentEditorController(repository)
    return editor.draft ? <TextInput testID="draft-body" value={editor.draft.body}
      onChangeText={body => editor.editDraft({ body })} /> : null
  }
  const routes = {
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'documents/index': () => <Text>Library</Text>,
    'documents/edit': Editor,
    'chat/[id]': () => <Text>Chat</Text>,
  }
  const view = await renderRouter(routes, { initialUrl: '/documents' })
  await act(() => router.push({ pathname: '/documents/edit', params: { id: saved.id } }))
  await fireEvent.changeText(await view.findByTestId('draft-body'), 'First edit')
  await act(() => router.push({ pathname: '/chat/[id]', params: { id: source.conversationId } }))
  await act(() => router.push({ pathname: '/documents/edit', params: source }))
  await fireEvent.changeText(await view.findByTestId('draft-body'), 'Second edit')
  await act(() => router.push({ pathname: '/chat/[id]', params: { id: source.conversationId } }))
  const first = documentRecoveryKey({ id: saved.id })
  const second = documentRecoveryKey(source)
  expect(retained.get(first)?.draft.body).toBe('First edit')
  expect(retained.get(second)?.draft.body).toBe('Second edit')
  mockConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  await act(() => router.dismissTo('/documents'))
  await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(2))
  expect(retained.get(second)).toBeNull()
  expect(retained.get(first)?.draft.body).toBe('First edit')
  await act(() => router.back())
  const input = await view.findByTestId('draft-body')
  expect(input).toHaveProp('value', 'Second edit')
  expect(retained.get(second)).toBeNull()
  await fireEvent.changeText(input, 'New edit after cancelled dismissal')
  expect(retained.get(second)?.draft.body).toBe('New edit after cancelled dismissal')
  await view.unmount()
  const reopened = await renderRouter(routes, { initialUrl: '/documents/edit?conversationId=source-chat&messageId=source-answer' })
  expect(await reopened.findByTestId('draft-body')).toHaveProp('value', 'New edit after cancelled dismissal')
  expect(retained.get(first)?.draft.body).toBe('First edit')
})

it('cancels an unapproved reload when another route covers the editor', async () => {
  const original: SavedDocument = {
    schema: SAVED_DOCUMENT_SCHEMA, id: 'saved-document', revision: 'r1', title: 'Document',
    body: 'Original saved text', createdAt: 1, updatedAt: 1,
  }
  const latest = { ...original, revision: 'r2', body: 'Newer saved text', updatedAt: 2 }
  const draft = { ...original, body: 'Recovered unsaved text' }
  let recovery: DocumentRecoveryContent | null = { draft, saved: original, initialDraft: original }
  const get = jest.fn(async (id: string) => id === original.id ? latest : undefined)
  const writeRecovery = jest.fn(async (_cursor: DocumentRecoveryCursor, content: DocumentRecoveryContent | null) => {
    recovery = content
  })
  const unexpectedWrite = async () => { throw new Error('Reload must not change the saved document') }
  const repository: DocumentRepository = {
    get, list: async () => [latest], loadSnapshot: async () => [latest],
    create: unexpectedWrite, save: unexpectedWrite, remove: unexpectedWrite, replaceSnapshot: unexpectedWrite, clear: unexpectedWrite,
    draftRecovery: {
      load: async key => ({ cursor: new DocumentRecoveryCursor(key, 'generation', 'recovery1'), content: recovery }),
      write: writeRecovery,
    },
  }
  const revision: DocumentRevisionPort = { listTargets: () => [], readSource: unexpectedWrite, propose: unexpectedWrite }
  let resolveOldConfirmation!: (confirmed: boolean) => void
  mockConfirm.mockReturnValueOnce(new Promise<boolean>(resolve => { resolveOldConfirmation = resolve }))
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'documents/edit': () => <DocumentEditorScreen repository={repository} revision={revision} />,
    'chat/[id]': () => <Text testID="covering-chat">{usePathname()}</Text>,
  }, { initialUrl: `/documents/edit?id=${original.id}` })

  expect(await view.findByTestId('document-body')).toHaveProp('value', draft.body)
  expect(view.getByRole('alert')).toHaveTextContent('documents.conflict')
  await fireEvent.press(view.getByRole('button', { name: 'documents.reload' }))
  const confirmation = mockConfirm.mock.lastCall?.[0]
  expect(confirmation).toMatchObject({ title: 'documents.reload', signal: expect.any(AbortSignal) })

  await act(() => router.push('/chat/covering-chat'))
  expect(await view.findByTestId('covering-chat')).toBeVisible()
  const abortedOnCover = confirmation?.signal?.aborted
  await act(async () => resolveOldConfirmation(true))
  expect({
    abortedOnCover,
    reads: get.mock.calls.map(([id]) => id),
    clears: writeRecovery.mock.calls.filter(([, content]) => content === null).length,
    recoveredBody: recovery?.draft.body,
    editorBody: view.getByTestId('document-body', { includeHiddenElements: true }).props.value,
  }).toEqual({
    abortedOnCover: true,
    reads: [original.id],
    clears: 0,
    recoveredBody: draft.body,
    editorBody: draft.body,
  })

  await act(() => router.back())
  expect(await view.findByTestId('document-body')).toHaveProp('value', draft.body)
  mockConfirm.mockResolvedValueOnce(true)
  await fireEvent.press(view.getByRole('button', { name: 'documents.reload' }))
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(get.mock.calls.map(([id]) => id)).toEqual([original.id, original.id])
  expect(writeRecovery).toHaveBeenCalledWith(expect.any(DocumentRecoveryCursor), null)
  expect(recovery).toBeNull()
  expect(view.getByTestId('document-body')).toHaveProp('value', latest.body)
  expect(view.queryByRole('alert')).toBeNull()
})

it.each(['success', 'retry'] as const)('waits for a reverted draft to clear before returning and reopening (%s)', async outcome => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const saved: SavedDocument = { schema: SAVED_DOCUMENT_SCHEMA, id: 'saved-document', revision: 'r1',
    title: 'Document', body: 'Saved text', createdAt: 1, updatedAt: 1 }
  let retained: DocumentRecoveryContent | null = null
  let finishClear!: () => void
  const clearing = new Promise<void>(resolve => { finishClear = resolve })
  let firstClear = true
  const write = jest.fn(async (_cursor: DocumentRecoveryCursor, content: DocumentRecoveryContent | null) => {
    if (content === null && firstClear) {
      firstClear = false
      await clearing
      if (outcome === 'retry') throw new Error('Cannot clear recovery')
    }
    retained = content
  })
  const unexpectedWrite = async () => { throw new Error('The saved document must not change') }
  const repository: DocumentRepository = {
    get: async () => saved, list: async () => [saved], loadSnapshot: async () => [saved],
    create: unexpectedWrite, save: unexpectedWrite, remove: unexpectedWrite, replaceSnapshot: unexpectedWrite, clear: unexpectedWrite,
    draftRecovery: { load: async key => ({ cursor: new DocumentRecoveryCursor(key, 'generation', null), content: retained }), write },
  }
  const revision: DocumentRevisionPort = { listTargets: () => [], readSource: unexpectedWrite, propose: unexpectedWrite }
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'documents/index': () => <DocumentLibraryScreen repository={repository} />,
    'documents/edit': () => <DocumentEditorScreen repository={repository} revision={revision} />,
  }, { initialUrl: '/documents' })
  const open = async () => {
    await fireEvent.press(await view.findByRole('button', { name: saved.title }))
    return view.findByTestId('document-body')
  }
  await fireEvent.changeText(await open(), 'Reverted text')
  expect(retained).toMatchObject({ draft: { body: 'Reverted text' } })
  await fireEvent.changeText(view.getByTestId('document-body'), saved.body)
  expect(write).toHaveBeenLastCalledWith(expect.any(DocumentRecoveryCursor), null)
  await act(() => router.back())
  const stillEditing = view.queryByTestId('document-body')?.props.value
  await act(async () => finishClear())
  expect(stillEditing).toBe(saved.body)
  if (outcome === 'retry') {
    expect(view.getByRole('alert')).toHaveTextContent('documents.recoveryClearFailed')
    expect(view.getByTestId('document-body')).toHaveProp('value', saved.body)
    await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
    expect(view.queryByRole('alert')).toBeNull()
    await act(() => router.back())
  }
  expect(await open()).toHaveProp('value', saved.body)
  expect(retained).toBeNull()
  expect(write).toHaveBeenCalledTimes(outcome === 'retry' ? 3 : 2)
  expect(mockConfirm).not.toHaveBeenCalled()
})

it('keeps the first unsaved edit when native Back is dispatched before it renders', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  let resolveDiscard!: (confirmed: boolean) => void
  const confirmation = new Promise<boolean>(resolve => { resolveDiscard = resolve })
  mockConfirm.mockReturnValue(confirmation)
  const document: SavedDocument = { schema: SAVED_DOCUMENT_SCHEMA, id: 'saved-document', revision: 'stored-revision',
    title: 'Synthetic document', body: 'Saved text', createdAt: 1, updatedAt: 1 }
  const repository: DocumentRepository = {
    get: async id => id === document.id ? document : undefined,
    list: async () => [], loadSnapshot: async () => [], replaceSnapshot: async () => {}, clear: async () => {},
    create: async () => { throw new Error('Unexpected create') },
    save: async () => { throw new Error('Unexpected save') },
    remove: async () => { throw new Error('Unexpected delete') },
  }

  let nativeBack!: () => void
  function Editor() {
    const navigation = useNavigation()
    nativeBack = navigation.goBack
    const editor = useDocumentEditorController(repository)
    return editor.draft ? <TextInput testID="draft-body" value={editor.draft.body}
      onChangeText={body => editor.editDraft({ body })} /> : null
  }

  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'documents/index': () => <Pressable testID="open-saved-document" onPress={() => router.push({
      pathname: '/documents/edit', params: { id: document.id },
    })} />,
    'documents/edit': Editor,
  }, { initialUrl: '/documents' })
  await fireEvent.press(view.getByTestId('open-saved-document'))
  const input = await view.findByTestId('draft-body')
  expect(input).toHaveProp('value', 'Saved text')

  await act(async () => {
    input.props.onChangeText('Unsaved text')
    // Android's Back handler calls navigation.goBack() without awaiting a commit.
    nativeBack()
  })

  expect(mockConfirm.mock.calls.map(([options]) => options.title)).toEqual(['documents.discardTitle'])
  await act(async () => resolveDiscard(false))
  expect(view.getByTestId('draft-body')).toHaveProp('value', 'Unsaved text')

  mockConfirm.mockResolvedValueOnce(true)
  await act(async () => nativeBack())
  await waitFor(() => expect(view.getByTestId('open-saved-document')).toBeVisible())
  expect(view.queryByTestId('draft-body', { includeHiddenElements: true })).toBeNull()
})

it.each([
  ['system', 'library'], ['system', 'source chat'], ['header', 'source chat'],
] as const)('confirms Android %s Back from a dirty direct leaf before returning to %s', async (action, destination) => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const listeners = new Set<Parameters<typeof BackHandler.addEventListener>[1]>()
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_name, handler) => {
    listeners.add(handler)
    return { remove: () => { listeners.delete(handler) } }
  })
  const back = () => [...listeners].reverse().some(handler => handler({ type: 'hardwareBackPress', timeStamp: 1 }))
  let resolveDiscard!: (confirmed: boolean) => void
  mockConfirm.mockReturnValue(new Promise<boolean>(resolve => { resolveDiscard = resolve }))
  const source = { conversationId: 'legacy/import?part=2#note%2F', messageId: 'answer%2F' }
  const document: SavedDocument = { schema: SAVED_DOCUMENT_SCHEMA, id: 'leaf-document', revision: 'stored-revision',
    title: 'Leaf document', body: 'Saved text', createdAt: 1, updatedAt: 1 }
  const repository: DocumentRepository = {
    get: async id => id === document.id ? document : undefined,
    list: async () => [], loadSnapshot: async () => [], replaceSnapshot: async () => {}, clear: async () => {},
    create: async () => { throw new Error('Unexpected create') },
    save: async () => { throw new Error('Unexpected save') },
    remove: async () => { throw new Error('Unexpected delete') },
  }

  const params = new URLSearchParams({ id: document.id })
  if (destination === 'source chat') {
    params.set('conversationId', encodeURIComponent(source.conversationId))
    params.set('messageId', encodeURIComponent(source.messageId))
  }
  const view = await renderRouter({
    _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
    'documents/edit': () => {
      const editor = useDocumentEditorController(repository)
      return <>
        {editor.draft ? <TextInput testID="leaf-draft-body" value={editor.draft.body}
          onChangeText={body => editor.editDraft({ body })} /> : null}
        <Pressable testID="leaf-header-back" onPress={editor.returnFromEditor} />
      </>
    },
    'documents/index': () => <Text testID="leaf-document-library">library</Text>,
    'chat/[id]': () => {
      const { id, messageId } = useLocalSearchParams<{ id: string; messageId: string }>()
      return <Text testID="leaf-source-chat">{JSON.stringify({ id, messageId })}</Text>
    },
  }, { initialUrl: `/documents/edit?${params}` })
  const input = await view.findByTestId('leaf-draft-body')
  expect(router.canGoBack()).toBe(false)
  expect(back()).toBe(false)
  expect(mockConfirm).not.toHaveBeenCalled()
  await act(async () => {
    input.props.onChangeText('Unsaved text')
    if (action === 'system') expect(back()).toBe(true)
  })
  if (action === 'header') await fireEvent.press(view.getByTestId('leaf-header-back'))
  expect(mockConfirm.mock.calls.map(([options]) => options.title)).toEqual(['documents.discardTitle'])

  await act(async () => resolveDiscard(false))
  expect(view.getByTestId('leaf-draft-body')).toHaveProp('value', 'Unsaved text')
  mockConfirm.mockResolvedValueOnce(true)
  if (action === 'system') await act(async () => { expect(back()).toBe(true) })
  else await fireEvent.press(view.getByTestId('leaf-header-back'))
  if (destination === 'source chat') {
    const chat = await view.findByTestId('leaf-source-chat')
    expect(chat).toHaveTextContent(JSON.stringify({ id: source.conversationId, messageId: source.messageId }))
  } else {
    await waitFor(() => expect(view.getByTestId('leaf-document-library')).toBeVisible())
  }
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(back()).toBe(false)
})
