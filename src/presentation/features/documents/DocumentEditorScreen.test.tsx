import { useImperativeHandle, useState, type ReactNode, type Ref } from 'react'
import { AccessibilityInfo, AppState, Dimensions, Platform, type AppStateStatus } from 'react-native'
import { act, fireEvent, render, renderHook, within } from '@testing-library/react-native'
import { DocumentConflictError, DocumentRecoveryConflictError, DocumentRecoveryCursor, SAVED_DOCUMENT_SCHEMA, documentRecoveryKey, encodeDocumentRecoveryContent, parseDocumentRecoveryContent, parseSavedDocument, type DocumentDraft, type DocumentRecoveryContent, type DocumentRepository, type DocumentRevisionPort, type DocumentRevisionSource, type SavedDocument } from '@/modules/documents'
import DocumentEditorScreen from './DocumentEditorScreen'
import { DocumentEditorToolbar } from './DocumentEditorTools'
import { DocumentTextFindBar } from './DocumentTextFindBar'
import * as Clipboard from 'expo-clipboard'
import type { IsleButtonProps } from '@/components/ui/isle/Controls'
import type { Conversation, Message } from '@/types/chatContracts'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import { router } from 'expo-router'
import { usePreventRemove } from 'expo-router/react-navigation'
import { registerBrowserLeaveGuard } from '@/presentation/app-shell/browserLeaveGuards'
import { installNavigationApiBrowserHistory } from '@/presentation/app-shell/navigationApiBrowserHistory'
import { useDocumentEditorController } from './useDocumentEditorController'
import { DocumentSourceContext } from './DocumentSourceContext'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'

let mockFamily: CanonicalThemeId = 'minimal'
let mockDocumentLanguage: string | undefined
let mockEditorTitle: { focus(): void } | undefined
let mockRetryFocus: { ownerDocument: { body: object; activeElement: object }; trigger: object } | undefined

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))

const mockRoute: { id?: string; conversationId?: string; messageId?: string } = { id: 'saved' }
let mockEditorFocused = true
const mockSetEditorParams = jest.fn()
const mockDocumentStack = { key: 'document-stack', index: 0, routes: [{ name: 'documents/edit' }] }
let mockNavigationStack = mockDocumentStack
const mockEditorNavigation = {
  dispatch: jest.fn(), getState: () => mockNavigationStack, isFocused: () => mockEditorFocused, setParams: mockSetEditorParams,
  addListener: () => () => {}, canGoBack: () => false,
}
const mockConfirm = jest.fn<Promise<boolean>, [unknown]>()
const mockToast = jest.fn()
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockRoute,
  useRoute: () => ({ key: 'document-editor' }),
  useNavigation: () => mockEditorNavigation,
  useNavigationContainerRef: () => ({ getRootState: () => undefined }),
  useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(() => mockEditorFocused ? effect() : undefined, [effect, mockEditorFocused]),
  router: { setParams: jest.fn(), replace: jest.fn(), push: jest.fn(), canGoBack: jest.fn(() => false), back: jest.fn() },
}))
jest.mock('@/presentation/app-shell/useBrowserLeaveGuard', () => jest.requireActual('@/presentation/app-shell/useBrowserLeaveGuard.web'))
jest.mock('expo-router/react-navigation', () => ({ usePreventRemove: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values?: { time?: string; current?: number; count?: number }) => key === 'documents.findCount'
    ? `${values?.current} / ${values?.count}` : mockDocumentLanguage && values?.time ? `${key}: ${values.time}` : key,
  i18n: { language: mockDocumentLanguage ?? 'en' },
}) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({
  colors: jest.requireActual('@/theme/colors').getColors('light', mockFamily), canonicalThemeId: mockFamily,
}) }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children, actions, onBack, titleRef }: { children: ReactNode; actions: ReactNode; onBack: () => void; titleRef?: React.Ref<import('react-native').View> }) => {
  const Pressable = require('react-native').Pressable
  require('react').useImperativeHandle(titleRef, () => mockEditorTitle ?? null)
  return <><Pressable testID="document-back" onPress={onBack} />{actions}{children}</>
} }))
jest.mock('react-native-markdown-display', () => ({ children }: { children: ReactNode }) => {
  const Text = require('react-native').Text
  return <Text>{children}</Text>
})
let mockConversations: Pick<Conversation, 'id' | 'title' | 'messages'>[] = []
jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => ({ conversations: mockConversations, ensureLoaded: async () => false }) } }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, TextInput, View } = jest.requireActual('react-native')
  const { FeedbackAnnouncement, FeedbackGlyph } = jest.requireActual('@/components/ui/FeedbackGlyph')
  const Button = ({ label, accessibilityLabel, onPress, disabled, busy, feedbackPhase, feedbackLabel, testID }: IsleButtonProps) => {
    require('react').useLayoutEffect(() => () => {
      const focus = mockRetryFocus
      if (label === 'common.retry' && focus && focus.ownerDocument.activeElement === focus.trigger) focus.ownerDocument.activeElement = focus.ownerDocument.body
    }, [])
    return <Pressable testID={testID} accessibilityRole="button"
    accessibilityLabel={feedbackPhase === 'success' && feedbackLabel ? `${accessibilityLabel ?? label}. ${feedbackLabel}` : accessibilityLabel ?? label}
    disabled={disabled || busy || feedbackPhase === 'pending'} onPress={onPress}>
    <Text>{label}</Text>{feedbackPhase !== undefined ? <FeedbackGlyph phase={feedbackPhase} announce={false} testID={testID ? `${testID}-status` : undefined} /> : null}
    {feedbackPhase !== undefined ? <FeedbackAnnouncement message={feedbackPhase === 'success' ? feedbackLabel : undefined} testID={testID ? `${testID}-announcement` : undefined} /> : null}
    </Pressable>
  }
  return {
    IsleButton: Button,
    IslePressable: Pressable,
    IsleInput: ({ label, inputStyle: _style, ...props }: { label: string; inputStyle: unknown }) => <View><Text>{label}</Text><TextInput {...props} /></View>,
    IsleSelect: ({ options, onChange, disabled }: { options: { label: string; value: string }[]; onChange: (value: string) => void; disabled: boolean }) => <View>{options.map((item) => <Button key={item.value} label={item.label} disabled={disabled} onPress={() => onChange(item.value)} />)}</View>,
    IsleCheckbox: ({ options, onChange, disabled, value }: { options: { label: string; value: string }[]; value: string[]; onChange: (value: string[]) => void; disabled: boolean }) => <View>{options.map((item) => <Button key={item.value} label={item.label} disabled={disabled} onPress={() => onChange(value.includes(item.value) ? value.filter((id) => id !== item.value) : [...value, item.value])} />)}</View>,
    useIsleDialog: () => ({ confirm: mockConfirm, toast: mockToast }),
  }
})

function fixture() {
  let durable: SavedDocument = {
    schema: SAVED_DOCUMENT_SCHEMA, id: 'saved', revision: 'r1', createdAt: 10, updatedAt: 10,
    title: 'Report', body: 'Before body', origin: { conversationId: 'chat', conversationTitle: 'Chat', messageId: 'answer', messageStatus: 'cancelled',
      messageTimestamp: 5, originalText: 'Original interrupted answer', citations: [{ id: 'cite', type: 'knowledge', title: 'Local source', documentId: 'source', excerpt: 'Captured excerpt' }] },
  }
  const get = jest.fn(async (_id: string, _options?: { signal?: AbortSignal }) => durable)
  const save = jest.fn(async (_id, _revision, edit) => {
    durable = parseSavedDocument({ ...durable, ...edit, reviewContext: edit.reviewContext === null ? undefined : edit.reviewContext ?? durable.reviewContext, revision: 'r2' })
    return durable
  })
  const create = jest.fn(async (_draft: DocumentDraft) => durable)
  const remove = jest.fn(async (_id: string, _revision: string): Promise<void> => {})
  const repository = { get, save, create, remove } as unknown as DocumentRepository
  const source: DocumentRevisionSource = { citationId: 'cite', type: 'knowledge', documentId: 'source', title: 'Local source', updatedAt: 20, text: 'Current full source text.' }
  const port: DocumentRevisionPort = {
    listTargets: jest.fn(() => [{ providerId: 'p', providerName: 'Provider', model: 'model', upstreamModel: 'model', destination: 'http://127.0.0.1:18085/v1' }]),
    readSource: jest.fn(async () => source),
    propose: jest.fn(async () => 'Proposed body'),
  }
  return { repository, port, get, save, create, remove, source, durable: () => durable, replace: () => { durable = { ...durable, body: 'Newer durable body', revision: 'r2' } } }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
function enableRecovery(f: ReturnType<typeof fixture>, unreadableKey?: string) {
  let sequence = 0
  const records = new Map<string, { revision: string; payload: string | null }>()
  const load = jest.fn(async (key: string) => {
    if (key === unreadableKey) throw Error('Unreadable recovery')
    const row = records.get(key)
    return { cursor: new DocumentRecoveryCursor(key, 'generation', row?.revision ?? null),
      content: row?.payload ? parseDocumentRecoveryContent(JSON.parse(row.payload), key) : null }
  })
  const write = jest.fn(async (cursor: DocumentRecoveryCursor, content: DocumentRecoveryContent | null) => {
    if ((records.get(cursor.key)?.revision ?? null) !== cursor.revision) throw new DocumentRecoveryConflictError()
    const payload = content === null ? null : encodeDocumentRecoveryContent(content, cursor.key)
    const revision = `recovery-${++sequence}`
    records.set(cursor.key, { revision, payload })
    cursor.revision = revision
  })
  const stagePageExit = jest.fn<void, [DocumentRecoveryCursor, DocumentRecoveryContent | null]>()
  Object.assign(f.repository, { draftRecovery: { load, write, stagePageExit } })
  const key = () => documentRecoveryKey(mockRoute)
  const read = () => load(key())
  return { load, write, stagePageExit, read, key }
}
function installTestBrowser(navigation?: EventTarget) {
  const browser = Object.assign(new EventTarget(), { navigation })
  const originals = [Object.getOwnPropertyDescriptor(globalThis, 'window'), Object.getOwnPropertyDescriptor(globalThis, 'document')]
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() })
  return { browser, restore() {
    for (const [index, key] of ['window', 'document'].entries()) {
      const original = originals[index]
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
  } }
}
function mockIosAnnouncements() {
  jest.replaceProperty(Platform, 'OS', 'ios')
  return jest.spyOn(AccessibilityInfo, 'announceForAccessibilityWithOptions').mockImplementation(() => undefined)
}
type View = Awaited<ReturnType<typeof render>>
function retainedPress(element: ReturnType<View['getByRole']>): () => void {
  let fiber = element.unstable_fiber
  while (fiber !== null) {
    const props: unknown = fiber.memoizedProps
    if (props && typeof props === 'object' && 'onPress' in props && typeof props.onPress === 'function') {
      const handler = props.onPress
      return () => { handler() }
    }
    if (fiber.return === null || typeof fiber.return.type === 'string') break
    fiber = fiber.return
  }
  throw new Error('Button has no press handler')
}
const revisionInstruction = 'Add the permitted alternative.'
async function openRevision(view: View) {
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.open' }))
  await fireEvent.press(view.getByRole('button', { name: 'Provider · model' }))
  await fireEvent.changeText(view.getByTestId('document-revision-instruction'), revisionInstruction)
}
beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(router.canGoBack).mockReturnValue(false)
  mockConfirm.mockReset().mockResolvedValue(true)
  mockEditorFocused = true
  mockNavigationStack = mockDocumentStack
  mockFamily = 'minimal'
  mockDocumentLanguage = undefined
  mockEditorTitle = undefined
  mockRetryFocus = undefined
  mockConversations = []
  mockRoute.id = 'saved'
  delete mockRoute.conversationId
  delete mockRoute.messageId
})
afterEach(() => jest.restoreAllMocks())

const privateAnswerText = '<THINK>Internal outer <think>Internal inner</THINK> Internal tail</think>'
function routeFromAnswer(responseText: string, title = 'Source chat'): Message {
  const message: Message = { id: 'answer', role: 'assistant', status: 'done', timestamp: 5, content: 'Stale fallback', responseText }
  delete mockRoute.id
  Object.assign(mockRoute, { conversationId: 'chat', messageId: message.id })
  mockConversations = [{ id: 'chat', title, messages: [message] }]
  return message
}

it.each(['new', 'saved', 'source'] as const)('restores an unsaved %s document after a cold editor remount', async kind => {
  const f = fixture(), recovery = enableRecovery(f)
  if (kind === 'new') delete mockRoute.id
  if (kind === 'source') routeFromAnswer('Original source answer.\n')
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const first = await render(element())
  await fireEvent.changeText(first.getByTestId('document-title'), '未保存の文書 · 恢复')
  await fireEvent.changeText(first.getByTestId('document-body'), '保留中文、かな、emoji 🏝️\n\nExact whitespace.  \n')
  await first.unmount()
  mockConversations = []
  const reopened = await render(element())
  expect(reopened.getByTestId('document-title')).toHaveProp('value', '未保存の文書 · 恢复')
  expect(reopened.getByTestId('document-body')).toHaveProp('value', '保留中文、かな、emoji 🏝️\n\nExact whitespace.  \n')
  expect(reopened.getByTestId('document-save-status')).toHaveTextContent('documents.unsaved')
  expect((await recovery.read()).content?.draft.origin?.originalText).toBe(kind === 'source' ? 'Original source answer.\n' : kind === 'saved' ? f.durable().origin?.originalText : undefined)
  expect(f.create).not.toHaveBeenCalled()
  expect(f.save).not.toHaveBeenCalled()
  await reopened.unmount()
})

it('restores a temporarily blank saved-document title without enabling Save', async () => {
  const f = fixture(); enableRecovery(f)
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const first = await render(element())
  await fireEvent.changeText(first.getByTestId('document-title'), '')
  await first.unmount()
  const reopened = await render(element())
  expect(reopened.getByTestId('document-title')).toHaveProp('value', '')
  expect(reopened.getByTestId('document-body')).toHaveProp('value', f.durable().body)
  expect(reopened.getByTestId('document-save-action')).toBeDisabled()
  await reopened.unmount()
})

it('retains the original saved revision when a recovered draft conflicts with a newer document', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const first = await render(element())
  await fireEvent.changeText(first.getByTestId('document-body'), 'Recovered old-baseline edit')
  await first.unmount()
  f.replace()
  f.save.mockRejectedValueOnce(new DocumentConflictError())
  const reopened = await render(element())
  expect(reopened.getByRole('alert')).toHaveTextContent('documents.conflict')
  expect(reopened.getByTestId('document-body')).toHaveProp('value', 'Recovered old-baseline edit')
  await fireEvent.press(reopened.getByTestId('document-save-action'))
  expect(f.save).toHaveBeenCalledWith('saved', 'r1', expect.objectContaining({ body: 'Recovered old-baseline edit' }), expect.any(DocumentRecoveryCursor))
  expect((await recovery.read()).content?.saved?.revision).toBe('r1')
  expect(f.durable().body).toBe('Newer durable body')
  await reopened.unmount()
})

it('blocks blind editing when recovery cannot be read and retries before loading the document', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  recovery.load.mockRejectedValueOnce(Error('private recovery read failure'))
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(view.getByRole('alert')).toHaveTextContent('documents.recoveryLoadFailed')
  expect(view.queryByRole('button', { name: 'documents.createBlank' })).toBeNull()
  expect(view.queryByTestId('document-body')).toBeNull()
  expect(f.get).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(view.getByTestId('document-body')).toHaveProp('value', f.durable().body)
  expect(view.queryByRole('alert')).toBeNull()
  expect(recovery.write).not.toHaveBeenCalled()
  await view.unmount()
})

it('offers a read-only saved version on demand without replacing an unreadable recovery', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  const saved = f.durable(), { cursor } = await recovery.read()
  const draft = { ...saved, body: 'Newer unsaved text' }
  await recovery.write(cursor, { saved, draft, initialDraft: saved })
  recovery.write.mockClear()
  recovery.load.mockRejectedValueOnce(Error('private recovery read failure'))
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(f.get).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'documents.viewSaved' }))
  expect(f.get).toHaveBeenCalledWith(saved.id, expect.objectContaining({ signal: expect.anything() }))
  expect(view.getByText(saved.title)).toBeTruthy()
  expect(view.getByText('documents.savedPreview')).toBeTruthy()
  expect(view.getByTestId('document-saved-body')).toHaveProp('readOnly', true)
  expect(view.getByTestId('document-saved-body')).toHaveProp('value', saved.body)
  expect(view.queryByTestId('document-workspace')).toBeNull()
  expect(view.queryByTestId('document-save-action')).toBeNull()
  expect(view.queryByRole('button', { name: 'documents.saveCopy' })).toBeNull()
  const copy = view.getByRole('button', { name: 'documents.copyText' })
  const oldCopy = retainedPress(copy)
  jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
  await fireEvent.press(copy)
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith(saved.body)
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(view.queryByTestId('document-saved-body')).toBeNull()
  expect(view.getByTestId('document-body')).toHaveProp('value', draft.body)
  await act(() => oldCopy())
  expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
  expect(recovery.write).not.toHaveBeenCalled()
  expect(f.create).not.toHaveBeenCalled()
  expect(f.save).not.toHaveBeenCalled()
  expect(f.remove).not.toHaveBeenCalled()
  await view.unmount()
})

it('allows a saved preview to be retried after read failure or a missing original without dropping recovery', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  recovery.load.mockRejectedValue(Error('Unreadable recovery'))
  f.get.mockRejectedValueOnce(Error('private storage error')).mockResolvedValueOnce(null as never)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const preview = () => fireEvent.press(view.getByRole('button', { name: 'documents.viewSaved' }))
  for (const reason of ['documents.loadFailed', 'documents.notFound']) {
    await preview()
    expect(view.getByText(reason)).toBeTruthy()
    expect(view.getByText('documents.recoveryLoadFailed')).toBeTruthy()
    expect(view.queryByTestId('document-saved-body')).toBeNull()
    expect(view.queryByTestId('document-body')).toBeNull()
  }
  await preview()
  expect(view.getByTestId('document-saved-body')).toHaveProp('value', f.durable().body)
  expect(view.queryByText('documents.notFound')).toBeNull()
  expect(recovery.load).toHaveBeenCalledTimes(1)
  expect(recovery.write).not.toHaveBeenCalled()
  await view.unmount()
})

it('deduplicates a saved preview read and aborts it when another document opens', async () => {
  const f = fixture(), recovery = enableRecovery(f), pending = deferred<SavedDocument>()
  recovery.load.mockRejectedValueOnce(Error('Unreadable recovery'))
  f.get.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ ...f.durable(), id: 'other', body: 'Other body' })
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const open = retainedPress(view.getByRole('button', { name: 'documents.viewSaved' }))
  await act(() => { open(); open() })
  expect(f.get).toHaveBeenCalledTimes(1)
  const signal = f.get.mock.calls[0][1]?.signal
  expect(signal?.aborted).toBe(false)
  mockRoute.id = 'other'
  await view.rerender(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(signal?.aborted).toBe(true)
  await act(() => pending.resolve(f.durable()))
  expect(view.getByTestId('document-body')).toHaveProp('value', 'Other body')
  expect(view.queryByTestId('document-saved-body')).toBeNull()
  expect(recovery.write).not.toHaveBeenCalled()
  await view.unmount()
})

it('starts a separate document once and recovers its edits without writing the unreadable new draft', async () => {
  delete mockRoute.id
  const f = fixture(), recovery = enableRecovery(f, documentRecoveryKey({})), pending = deferred<SavedDocument>()
  const blank = { title: 'documents.untitled', body: '' }
  const created = parseSavedDocument({ ...f.durable(), ...blank, id: 'separate', origin: undefined })
  f.create.mockReturnValueOnce(pending.promise)
  f.get.mockResolvedValue(created)
  const screen = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(screen())
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(view.getByText('documents.recoveryLoadFailed')).toBeTruthy()
  expect(view.queryByRole('button', { name: 'documents.viewSaved' })).toBeNull()
  expect(f.get).not.toHaveBeenCalled()
  expect(f.create).not.toHaveBeenCalled()
  const create = retainedPress(view.getByRole('button', { name: 'documents.createBlank' }))
  const retry = retainedPress(view.getByRole('button', { name: 'common.retry' }))
  await act(() => { create(); create(); retry() })
  expect(f.create.mock.calls).toEqual([[blank]])
  expect(view.getByRole('button', { name: 'documents.createBlank' })).toBeDisabled()
  expect(view.getByRole('button', { name: 'common.retry' })).toBeDisabled()
  expect(recovery.load).toHaveBeenCalledTimes(2)
  await act(() => pending.resolve(created))
  expect(mockSetEditorParams).toHaveBeenCalledWith({ id: created.id })
  await act(() => { create(); retry() })
  expect(f.create).toHaveBeenCalledTimes(1)
  expect(recovery.write).not.toHaveBeenCalled()
  expect(view.queryByTestId('document-body')).toBeNull()
  mockRoute.id = created.id
  await view.rerender(screen())
  expect(view.getByTestId('document-body')).toHaveProp('value', '')
  await fireEvent.changeText(view.getByTestId('document-title'), 'Separate report')
  await fireEvent.changeText(view.getByTestId('document-body'), 'Unfinished text')
  expect(recovery.write.mock.calls.map(([cursor]) => cursor.key)).toEqual([recovery.key(), recovery.key()])
  await view.unmount()
  const reopened = await render(screen())
  expect(reopened.getByTestId('document-title')).toHaveProp('value', 'Separate report')
  expect(reopened.getByTestId('document-body')).toHaveProp('value', 'Unfinished text')
  expect(f.save).not.toHaveBeenCalled()
  await reopened.unmount()
})

it('retries a failed blank creation but only retries opening the new ID after the save succeeds', async () => {
  delete mockRoute.id
  const f = fixture(), recovery = enableRecovery(f, documentRecoveryKey({}))
  f.create.mockRejectedValueOnce(Error('private storage failure'))
  const screen = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(screen())
  const create = () => fireEvent.press(view.getByRole('button', { name: 'documents.createBlank' }))
  await create()
  expect(view.getByText('documents.createBlankFailed')).toBeTruthy()
  expect(view.queryByText('private storage failure')).toBeNull()
  expect(mockSetEditorParams).not.toHaveBeenCalled()
  await create()
  expect(mockSetEditorParams).toHaveBeenCalledWith({ id: f.durable().id })
  mockRoute.id = f.durable().id
  recovery.load.mockRejectedValueOnce(Error('Storage unavailable'))
  await view.rerender(screen())
  expect(view.queryByText('documents.createBlank')).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(view.getByTestId('document-body')).toHaveProp('value', f.durable().body)
  expect(f.create).toHaveBeenCalledTimes(2)
  expect(recovery.write).not.toHaveBeenCalled()
  await view.unmount()
})

it.each(['covered', 'replaced'])('does not redirect a %s editor when a blank document finishes saving', async transition => {
  delete mockRoute.id
  const f = fixture(), pending = deferred<SavedDocument>()
  enableRecovery(f, documentRecoveryKey({}))
  f.create.mockReturnValueOnce(pending.promise)
  const screen = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(screen())
  const create = retainedPress(view.getByRole('button', { name: 'documents.createBlank' }))
  await act(() => create())
  if (transition === 'covered') mockEditorFocused = false
  else mockRoute.id = f.durable().id
  await view.rerender(screen())
  await act(() => pending.resolve({ ...f.durable(), id: 'created', body: '', origin: undefined }))
  expect(mockSetEditorParams).not.toHaveBeenCalled()
  mockEditorFocused = true
  await view.rerender(screen())
  await act(() => create())
  expect(f.create).toHaveBeenCalledTimes(1)
  if (transition === 'covered') expect(mockSetEditorParams).toHaveBeenCalledWith({ id: 'created' })
  else {
    expect(mockSetEditorParams).not.toHaveBeenCalled()
    expect(view.getByTestId('document-body')).toHaveProp('value', f.durable().body)
  }
  await view.unmount()
})

it.each(['chat', 'partial', 'invalid'])('does not offer an unrelated blank document for a %s route', async route => {
  delete mockRoute.id
  if (route === 'chat') routeFromAnswer('Source')
  if (route === 'partial') mockRoute.messageId = 'answer'
  if (route === 'invalid') mockRoute.id = ''
  const f = fixture()
  enableRecovery(f).load.mockRejectedValue(Error('Unreadable recovery'))
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(view.getByRole('alert')).toHaveTextContent(route === 'invalid' ? 'documents.invalidLink' : 'documents.recoveryLoadFailed')
  expect(view.queryByRole('button', { name: 'documents.createBlank' })).toBeNull()
  expect(f.create).not.toHaveBeenCalled()
  await view.unmount()
})

it('does not clear recovered text if checking the saved baseline fails', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  const saved = f.durable()
  const initial = await recovery.read()
  await recovery.write(initial.cursor, { draft: { ...saved, body: 'Durable unsaved text' }, saved, initialDraft: saved })
  recovery.write.mockClear()
  f.get.mockRejectedValueOnce(Error('baseline temporarily unavailable'))
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(view.getByRole('alert')).toHaveTextContent('documents.loadFailed')
  expect(recovery.write).not.toHaveBeenCalled()
  expect((await recovery.read()).content?.draft.body).toBe('Durable unsaved text')
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(view.getByTestId('document-body')).toHaveProp('value', 'Durable unsaved text')
  await view.unmount()
})

it('offers a read-only recovery preview and a retryable copy when the saved document stays unreadable', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  const saved = f.durable(), { cursor } = await recovery.read()
  const draft = { ...saved, title: 'Recovered report', body: 'Durable unsaved text' }
  await recovery.write(cursor, { draft, saved, initialDraft: saved })
  recovery.write.mockClear()
  f.get.mockRejectedValue(Error('Unreadable document'))
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(view.getByText(draft.title)).toBeTruthy()
  expect(view.getByTestId('document-recovery-body')).toHaveProp('value', draft.body)
  expect(view.getByTestId('document-recovery-body')).toHaveProp('readOnly', true)
  expect(view.queryByTestId('document-workspace')).toBeNull()
  expect(view.queryByTestId('document-save-action')).toBeNull()
  jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(true)
  await fireEvent.press(view.getByRole('button', { name: 'documents.copyText' }))
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith(draft.body)
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(f.get).toHaveBeenCalledTimes(2)
  recovery.load.mockRejectedValueOnce(Error('Recovery storage temporarily unavailable'))
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(view.queryByRole('button', { name: 'documents.viewSaved' })).toBeNull()
  expect(view.getByTestId('document-recovery-body')).toHaveProp('value', draft.body)
  f.create.mockRejectedValueOnce(Error('Storage full'))
  const saveCopy = () => view.getByRole('button', { name: 'documents.saveCopy' })
  await fireEvent.press(saveCopy())
  expect(view.getByRole('alert')).toHaveTextContent('documents.saveFailed')
  expect(view.getByRole('button', { name: 'documents.retryOriginal' })).toBeEnabled()
  expect(view.getByTestId('document-recovery-body')).toHaveProp('value', draft.body)
  expect((await recovery.read()).content?.draft.body).toBe(draft.body)
  expect(recovery.write).not.toHaveBeenCalled()
  f.create.mockImplementationOnce(async data => parseSavedDocument({ ...saved, ...data, id: 'copy' }))
  await fireEvent.press(saveCopy())
  expect(f.create).toHaveBeenLastCalledWith(expect.objectContaining({ title: draft.title, body: draft.body, origin: saved.origin }), cursor)
  expect(mockSetEditorParams).toHaveBeenCalledWith({ id: 'copy' })
  expect(view.getByTestId('document-body')).toHaveProp('value', draft.body)
  expect(view.queryByTestId('document-recovery-body')).toBeNull()
  await fireEvent.changeText(view.getByTestId('document-body'), 'Editing the saved copy')
  expect((await recovery.load(documentRecoveryKey({ id: 'copy' }))).content).toMatchObject({
    saved: { id: 'copy' }, draft: { body: 'Editing the saved copy' },
  })
  expect(f.save).not.toHaveBeenCalled()
  expect(f.remove).not.toHaveBeenCalled()
  await view.unmount()
})

it('creates one rescue copy and does not reopen it over another document', async () => {
  const f = fixture(), recovery = enableRecovery(f), pending = deferred<SavedDocument>()
  const saved = f.durable(), { cursor } = await recovery.read()
  const draft = { ...saved, body: 'Only for the unreadable document' }
  await recovery.write(cursor, { draft, saved, initialDraft: saved })
  f.get.mockRejectedValueOnce(Error('Unreadable document')).mockResolvedValueOnce({ ...saved, id: 'other' })
  f.create.mockReturnValueOnce(pending.promise)
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  const save = retainedPress(view.getByRole('button', { name: 'documents.saveCopy' }))
  await act(async () => { save(); save() })
  expect(f.create).toHaveBeenCalledTimes(1)
  expect(view.getByRole('button', { name: 'common.retry' })).toBeDisabled()
  mockRoute.id = 'other'
  await view.rerender(element())
  expect(view.queryByTestId('document-recovery-body')).toBeNull()
  await fireEvent.changeText(view.getByTestId('document-body'), 'New document edit')
  await act(() => pending.resolve({ ...draft, id: 'copy' }))
  expect(view.getByTestId('document-body')).toHaveProp('value', 'New document edit')
  expect((await recovery.read()).content?.draft.body).toBe('New document edit')
  expect(mockSetEditorParams).not.toHaveBeenCalled()
  await view.unmount()
})

it('saves an untitled recovery preview separately without clearing a newer session', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  const saved = f.durable(), { cursor } = await recovery.read()
  const draft = { ...saved, title: '', body: 'Draft with a temporarily empty title' }
  await recovery.write(cursor, { draft, saved, initialDraft: saved })
  f.get.mockRejectedValue(Error('Unreadable document'))
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await recovery.write(cursor, { draft: { ...saved, body: 'Newer edit' }, saved, initialDraft: saved })
  f.create.mockRejectedValueOnce(new DocumentRecoveryConflictError())
  await fireEvent.press(view.getByRole('button', { name: 'documents.saveCopy' }))
  expect(view.getByRole('alert')).toHaveTextContent('documents.recoveryConflict')
  f.create.mockImplementationOnce(async data => parseSavedDocument({ ...saved, ...data, id: 'copy' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.saveCopy' }))
  expect(f.create).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'documents.untitled', body: draft.body }))
  expect((await recovery.read()).content?.draft.body).toBe('Newer edit')
  expect(mockSetEditorParams).toHaveBeenCalledWith({ id: 'copy' })
  await view.unmount()
})

it('keeps current input after recovery write failure and retries the latest edit explicitly', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  recovery.write.mockRejectedValueOnce(Error('storage full'))
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await fireEvent.changeText(view.getByTestId('document-body'), 'Latest unsaved writing')
  expect(view.getByRole('alert')).toHaveTextContent('documents.recoverySaveFailed')
  expect(view.getByTestId('document-body')).toHaveProp('value', 'Latest unsaved writing')
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(view.queryByRole('alert')).toBeNull()
  expect((await recovery.read()).content?.draft.body).toBe('Latest unsaved writing')
  expect(f.save).not.toHaveBeenCalled()
  await view.unmount()
})

it.each(['second press', 'save', 'later edit'] as const)('keeps a single recovery retry in flight through a %s', async action => {
  const f = fixture(), recovery = enableRecovery(f), gate = deferred<void>()
  const write = recovery.write.getMockImplementation()!
  recovery.write.mockRejectedValueOnce(Error('storage full'))
    .mockImplementationOnce(async (cursor, content) => { await gate.promise; await write(cursor, content) })
  if (action !== 'later edit') recovery.write.mockRejectedValueOnce(Error('unexpected duplicate write'))
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await fireEvent.changeText(view.getByTestId('document-body'), 'Unsaved text')
    const retry = view.getByRole('button', { name: 'common.retry' })
    const queuedPress = retainedPress(retry)
    await fireEvent.press(retry)
    expect(recovery.write).toHaveBeenCalledTimes(2)
    if (action === 'second press') await act(queuedPress)
    if (action === 'save') await fireEvent.press(view.getByTestId('document-save-action'))
    if (action === 'later edit') {
      expect(view.getByRole('button', { name: 'common.retry' })).toBeDisabled()
      await fireEvent.changeText(view.getByTestId('document-body'), 'Newer text')
    }
    expect(f.save).not.toHaveBeenCalled()
    await act(() => gate.resolve())
    expect(recovery.write).toHaveBeenCalledTimes(action === 'later edit' ? 3 : 2)
    expect(view.queryByRole('alert')).toBeNull()
    if (action === 'save') {
      expect(f.save).toHaveBeenCalledTimes(1)
      expect(f.durable().body).toBe('Unsaved text')
    } else {
      const retained = await recovery.read()
      expect(retained.content?.draft.body).toBe(action === 'later edit' ? 'Newer text' : 'Unsaved text')
      await act(queuedPress)
      expect(await recovery.read()).toEqual(retained)
      expect(view.queryByRole('alert')).toBeNull()
      expect(f.save).not.toHaveBeenCalled()
    }
  } finally { gate.resolve(); await view.unmount() }
})

it('retains an edit delivered as the recovery retry settles', async () => {
  const f = fixture(), recovery = enableRecovery(f), gate = deferred<void>()
  const write = recovery.write.getMockImplementation()!
  const editor = await renderHook(() => useDocumentEditorController(f.repository))
  try {
    recovery.write.mockRejectedValueOnce(Error('storage full'))
    await act(() => editor.result.current.editDraft({ body: 'Unsaved text' }))
    recovery.write.mockImplementationOnce((cursor, content) => gate.promise.then(() => write(cursor, content)))
    await act(() => editor.result.current.retryRecovery())
    expect(recovery.write).toHaveBeenCalledTimes(2)
    const retry: Promise<void> = recovery.write.mock.results[1].value
    await act(async () => {
      const edit = retry.then(() => editor.result.current.editDraft({ body: 'Edit at settlement' }))
      gate.resolve()
      await edit
    })
    expect(editor.result.current.draft?.body).toBe('Edit at settlement')
    expect((await recovery.read()).content?.draft.body).toBe('Edit at settlement')
    expect(editor.result.current.recoveryError).toBeNull()
  } finally { gate.resolve(); await editor.unmount() }
})

it('ignores a recovery retry while another screen covers the editor', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  recovery.write.mockRejectedValueOnce(Error('storage full'))
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await fireEvent.changeText(view.getByTestId('document-body'), 'Unsaved text')
    const retry = view.getByRole('button', { name: 'common.retry' })
    mockEditorFocused = false
    await fireEvent.press(retry)
    expect(recovery.write).toHaveBeenCalledTimes(1)
    expect(view.getByRole('alert')).toHaveTextContent('documents.recoverySaveFailed')
    mockEditorFocused = true
    await fireEvent.press(retry)
    expect((await recovery.read()).content?.draft.body).toBe('Unsaved text')
    expect(view.queryByRole('alert')).toBeNull()
  } finally { await view.unmount() }
})

it.each(['latest edit', 'reverted to saved'] as const)('stages the %s only on actual Web page exit while SQLite is behind', async ending => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const { browser, restore } = installTestBrowser()
  const f = fixture(), recovery = enableRecovery(f), gate = deferred<void>()
  const write = recovery.write.getMockImplementation()!
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  try {
    await act(() => view.result.current.editDraft({ body: 'First committed edit' }))
    browser.dispatchEvent(new Event('pagehide'))
    expect(recovery.stagePageExit).not.toHaveBeenCalled()

    recovery.write.mockImplementationOnce(async (cursor, content) => { await gate.promise; await write(cursor, content) })
    await act(() => view.result.current.editDraft({ body: 'Write not yet committed' }))
    const cancelledExit = new Event('beforeunload', { cancelable: true })
    Object.defineProperty(cancelledExit, 'returnValue', { writable: true })
    browser.dispatchEvent(cancelledExit)
    expect(cancelledExit.defaultPrevented).toBe(true)
    expect(recovery.stagePageExit).not.toHaveBeenCalled()

    const final = ending === 'latest edit' ? 'Latest multiline\nedit' : f.durable().body
    await act(() => view.result.current.editDraft({ body: final }))
    browser.dispatchEvent(new Event('pagehide'))
    expect(recovery.stagePageExit).toHaveBeenCalledTimes(1)
    expect(recovery.stagePageExit).toHaveBeenCalledWith(expect.objectContaining({ key: recovery.key() }),
      ending === 'latest edit' ? expect.objectContaining({ draft: expect.objectContaining({ body: final }) }) : null)
    await act(() => gate.resolve())
    expect((await recovery.read()).content?.draft.body).toBe(ending === 'latest edit' ? final : undefined)
  } finally { await view.unmount(); restore() }
})

it('offers a deliberate exit after a failed undo cleanup without discarding another edit', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const action = { type: 'GO_BACK' }
  const leave = () => act(async () => {
    const [blocked, onRemove] = jest.mocked(usePreventRemove).mock.lastCall!
    expect(blocked).toBe(true)
    onRemove({ data: { action } })
  })
  try {
    const edit = (body: string) => fireEvent.changeText(view.getByTestId('document-body'), body)
    await edit('Unsaved text')
    recovery.write.mockRejectedValueOnce(new Error('Cannot clear recovery'))
    await edit(f.durable().body)
    expect(view.getByRole('alert')).toHaveTextContent('documents.recoveryClearFailed')
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    const confirmation = deferred<boolean>()
    mockConfirm.mockResolvedValueOnce(false).mockReturnValueOnce(confirmation.promise)
    await leave()
    expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({
      message: 'documents.recoveryClearFailed', confirmLabel: 'documents.leaveAnyway',
    }))
    expect(mockEditorNavigation.dispatch).not.toHaveBeenCalled()
    await leave()
    await edit('A newer edit')
    await act(() => confirmation.resolve(true))
    expect(mockEditorNavigation.dispatch).not.toHaveBeenCalled()
    expect((await recovery.read()).content?.draft.body).toBe('A newer edit')
    recovery.write.mockRejectedValueOnce(new Error('Cannot clear recovery'))
    await edit(f.durable().body)
    await leave()
    expect(mockEditorNavigation.dispatch).toHaveBeenCalledTimes(1)
    expect(mockEditorNavigation.dispatch).toHaveBeenCalledWith(action)
    expect((await recovery.read()).content?.draft.body).toBe('A newer edit')
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['success', 'failure'] as const)('joins a retried undo cleanup on back and respects its %s', async outcome => {
  const f = fixture(), recovery = enableRecovery(f), gate = deferred<void>()
  const write = recovery.write.getMockImplementation()!
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await fireEvent.changeText(view.getByTestId('document-body'), 'Old edit')
    recovery.write.mockRejectedValueOnce(Error('Cannot clear recovery'))
      .mockImplementationOnce(async (cursor, content) => { await gate.promise; await write(cursor, content) })
    await fireEvent.changeText(view.getByTestId('document-body'), f.durable().body)
    await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
    expect(view.getByRole('button', { name: 'common.retry' })).toBeDisabled()
    const [blocked, onRemove] = jest.mocked(usePreventRemove).mock.lastCall!
    expect(blocked).toBe(true)
    await act(() => { onRemove({ data: { action: { type: 'GO_BACK' } } }) })
    expect(mockEditorNavigation.dispatch).not.toHaveBeenCalled()
    expect(mockConfirm).not.toHaveBeenCalled()
    await act(() => { if (outcome === 'success') gate.resolve(); else gate.reject(Error('Still unavailable')) })
    expect(recovery.write).toHaveBeenCalledTimes(3)
    expect(recovery.write).toHaveBeenLastCalledWith(expect.any(DocumentRecoveryCursor), null)
    if (outcome === 'success') {
      expect(mockEditorNavigation.dispatch).toHaveBeenCalledTimes(1)
      expect((await recovery.read()).content).toBeNull()
      expect(view.queryByRole('alert')).toBeNull()
    } else {
      expect(mockEditorNavigation.dispatch).not.toHaveBeenCalled()
      expect((await recovery.read()).content?.draft.body).toBe('Old edit')
      expect(view.getByRole('alert')).toHaveTextContent('documents.recoveryClearFailed')
      expect(view.getByRole('button', { name: 'common.retry' })).toBeEnabled()
    }
  } finally { await act(() => gate.resolve()); await view.unmount() }
})

it('does not repeat an in-flight undo cleanup when the app goes into the background', async () => {
  const f = fixture(), recovery = enableRecovery(f), gate = deferred<void>()
  let change!: (state: AppStateStatus) => void
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => { change = listener; return { remove: jest.fn() } })
  const write = recovery.write.getMockImplementation()!
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  try {
    await act(() => view.result.current.editDraft({ body: 'Local edit' }))
    recovery.write.mockImplementationOnce(async (cursor, content) => { await gate.promise; await write(cursor, content) })
    await act(() => view.result.current.editDraft({ body: f.durable().body }))
    await act(() => change('background'))
    await act(() => gate.resolve())
    expect((await recovery.read()).content).toBeNull()
    expect(recovery.write).toHaveBeenCalledTimes(2)
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
  } finally { await view.unmount() }
})

it('lets the user leave a reverted draft without clearing a different editor’s recovery', async () => {
  const f = fixture(), recovery = enableRecovery(f), gate = deferred<void>()
  const write = recovery.write.getMockImplementation()!
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  try {
    const saved = f.durable()
    await act(() => view.result.current.editDraft({ body: 'Local edit' }))
    recovery.write.mockImplementationOnce(async (cursor, content) => { await gate.promise; await write(cursor, content) })
    await act(() => view.result.current.editDraft({ body: saved.body }))
    const action = { type: 'GO_BACK' }
    await act(async () => jest.mocked(usePreventRemove).mock.lastCall![1]({ data: { action } }))
    expect(mockEditorNavigation.dispatch).not.toHaveBeenCalled()
    const other = await recovery.read()
    await recovery.write(other.cursor, { draft: { ...saved, body: 'Other editor' }, saved, initialDraft: saved })
    await act(() => gate.resolve())
    expect(mockEditorNavigation.dispatch).toHaveBeenCalledWith(action)
    expect(mockConfirm).not.toHaveBeenCalled()
    expect((await recovery.read()).content?.draft.body).toBe('Other editor')
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
  } finally { await view.unmount() }
})

it('guards browser traversal while an earlier edit and its undo are queued in order', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const f = fixture(), recovery = enableRecovery(f), gate = deferred<void>()
  const write = recovery.write.getMockImplementation()!
  const navigation = Object.assign(new EventTarget(), {
    currentEntry: { key: 'editor-entry' },
    traverseTo: jest.fn(() => ({ committed: Promise.resolve({ key: 'library-entry' }) })),
  })
  const dispose = installNavigationApiBrowserHistory(navigation as unknown as Navigation, () => ({ routes: [{ key: 'document-editor' }] }))
  const { browser, restore } = installTestBrowser(navigation)
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  try {
    recovery.write.mockImplementationOnce(async (cursor, content) => { await gate.promise; await write(cursor, content) })
    await act(() => view.result.current.editDraft({ body: 'Queued text' }))
    const back = Object.assign(new Event('navigate', { cancelable: true }), {
      navigationType: 'traverse', destination: { sameDocument: true, key: 'library-entry' },
    })
    await act(() => {
      view.result.current.editDraft({ body: f.durable().body })
      navigation.dispatchEvent(back)
    })
    expect(back.defaultPrevented).toBe(true)
    expect(navigation.traverseTo).not.toHaveBeenCalled()
    expect(mockConfirm).not.toHaveBeenCalled()
    await act(() => gate.resolve())
    expect(navigation.traverseTo).toHaveBeenCalledTimes(1)
    expect((await recovery.read()).content).toBeNull()
    expect(recovery.write).toHaveBeenCalledTimes(2)
    const clean = new Event('beforeunload', { cancelable: true })
    browser.dispatchEvent(clean)
    expect(clean.defaultPrevented).toBe(false)
  } finally { await view.unmount(); dispose(); restore() }
})

it('does not navigate away until an explicitly discarded recovery record is cleared', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await fireEvent.changeText(view.getByTestId('document-body'), 'Draft to discard')
  recovery.write.mockRejectedValueOnce(Error('clear failed'))
  const action = { type: 'GO_BACK' }
  const leave = () => act(async () => jest.mocked(usePreventRemove).mock.lastCall![1]({ data: { action } }))
  await leave()
  expect(mockEditorNavigation.dispatch).not.toHaveBeenCalled()
  expect(view.getByRole('alert')).toHaveTextContent('documents.recoverySaveFailed')
  expect((await recovery.read()).content?.draft.body).toBe('Draft to discard')
  await leave()
  expect(mockEditorNavigation.dispatch).toHaveBeenCalledWith(action)
  expect((await recovery.read()).content).toBeNull()
  await view.unmount()
})

it('keeps an approved discard cleared until a new edit and respects another writer after dismissal is blocked', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  let change!: (state: AppStateStatus) => void
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => { change = listener; return { remove: jest.fn() } })
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  try {
    await act(() => view.result.current.editDraft({ body: 'Reviewed edit' }))
    const action = { type: 'GO_BACK' }
    await act(async () => jest.mocked(usePreventRemove).mock.lastCall![1]({ data: { action } }))
    expect(mockEditorNavigation.dispatch).toHaveBeenCalledWith(action)
    await act(() => view.result.current.editDraft({ body: 'Reviewed edit' }))
    await act(() => change('background'))
    const other = await recovery.read()
    expect(other.content).toBeNull()
    const saved = f.durable()
    await recovery.write(other.cursor, { saved, initialDraft: saved, draft: { ...saved, body: 'Other editor text' } })
    await act(() => view.result.current.editDraft({ title: 'New local title' }))
    expect(view.result.current.recoveryError).toBe('recoveryConflict')
    expect(view.result.current.draft?.title).toBe('New local title')
    expect((await recovery.read()).content?.draft.body).toBe('Other editor text')
  } finally { await view.unmount() }
})

it.each(['before confirmation', 'during confirmation'] as const)('leaves after discard when another editor took the recovery slot %s', async timing => {
  const f = fixture(), recovery = enableRecovery(f), confirmed = deferred<boolean>()
  mockConfirm.mockResolvedValueOnce(false).mockReturnValueOnce(confirmed.promise)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const saved = f.durable()
  const otherDraft = { ...saved, body: 'Other editor draft' }
  const writeOtherDraft = async () => {
    const other = await recovery.read()
    await recovery.write(other.cursor, { draft: otherDraft, saved, initialDraft: saved })
  }
  const action = { type: 'GO_BACK' }
  const leave = () => act(async () => {
    const [blocked, callback] = jest.mocked(usePreventRemove).mock.lastCall!
    expect(blocked).toBe(true)
    callback({ data: { action } })
  })

  if (timing === 'before confirmation') await writeOtherDraft()
  await fireEvent.changeText(view.getByTestId('document-body'), 'Local draft to discard')
  if (timing === 'before confirmation') expect(view.getByRole('alert')).toHaveTextContent('documents.recoveryConflict')

  await leave()
  expect(mockEditorNavigation.dispatch).not.toHaveBeenCalled()
  expect(view.getByTestId('document-body')).toHaveProp('value', 'Local draft to discard')
  await leave()
  if (timing === 'during confirmation') await writeOtherDraft()
  const otherRecovery = await recovery.read()
  expect(otherRecovery.content?.draft.body).toBe(otherDraft.body)
  await act(async () => { confirmed.resolve(true) })

  expect(await recovery.read()).toEqual(otherRecovery)
  expect(mockEditorNavigation.dispatch).toHaveBeenCalledTimes(1)
  expect(mockEditorNavigation.dispatch).toHaveBeenCalledWith(action)
  await view.unmount()
})

it('keeps a later document isolated from an earlier document recovery write', async () => {
  const f = fixture(), recovery = enableRecovery(f), gate = deferred<void>()
  const write = recovery.write.getMockImplementation()!
  recovery.write.mockImplementationOnce(async (cursor, content) => { await gate.promise; await write(cursor, content) })
  f.get.mockImplementation(async id => ({ ...f.durable(), id }))
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  await fireEvent.changeText(view.getByTestId('document-body'), 'Document A pending text')
  mockRoute.id = 'other'
  await view.rerender(element())
  await fireEvent.changeText(view.getByTestId('document-body'), 'Document B current text')
  await act(() => gate.resolve())
  expect(view.getByTestId('document-body')).toHaveProp('value', 'Document B current text')
  expect((await recovery.read()).content?.draft.body).toBe('Document B current text')
  expect((await recovery.load(documentRecoveryKey({ id: 'saved' }))).content?.draft.body).toBe('Document A pending text')
  await view.unmount()
})

it('continues retaining edits under a new saved ID after atomically clearing the new-draft record', async () => {
  delete mockRoute.id
  const f = fixture(), recovery = enableRecovery(f)
  const newDraftKey = recovery.key()
  f.create.mockImplementationOnce(async (draft, cursor?: DocumentRecoveryCursor) => {
    await recovery.write(cursor!, null)
    return parseSavedDocument({ ...f.durable(), ...draft, id: 'created', origin: draft.origin })
  })
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  await fireEvent.changeText(view.getByTestId('document-body'), 'First save')
  await fireEvent.press(view.getByTestId('document-save-action'))
  expect(f.create).toHaveBeenCalledWith(expect.objectContaining({ body: 'First save' }), expect.any(DocumentRecoveryCursor))
  expect((await recovery.load(newDraftKey)).content).toBeNull()
  mockRoute.id = 'created'
  await view.rerender(element())
  await fireEvent.changeText(view.getByTestId('document-body'), 'Edit after first save')
  expect((await recovery.read()).content).toMatchObject({ saved: { id: 'created' }, draft: { body: 'Edit after first save' } })
  expect(f.get).not.toHaveBeenCalled()
  await view.unmount()
})

async function saveBeforeRoutePromotion(kind: 'first save' | 'save copy') {
  if (kind === 'first save') delete mockRoute.id
  const f = fixture(), recovery = enableRecovery(f)
  const originalKey = recovery.key()
  let created: SavedDocument | undefined
  f.get.mockImplementation(async id => created && id === created.id ? created : f.durable())
  f.create.mockImplementationOnce(async (draft, cursor?: DocumentRecoveryCursor) => {
    if (cursor) await recovery.write(cursor, null)
    created = parseSavedDocument({ ...f.durable(), ...draft, id: 'promoted', revision: 'promoted-r1', origin: draft.origin })
    return created
  })
  const editor = await renderHook(() => useDocumentEditorController(f.repository))
  await act(() => editor.result.current.editDraft({ body: 'First saved body' }))
  if (kind === 'save copy') {
    f.save.mockRejectedValueOnce(new DocumentConflictError())
    await act(() => editor.result.current.save())
    expect(editor.result.current.error).toBe('conflict')
  }
  await act(() => editor.result.current.save(kind === 'save copy'))
  expect(editor.result.current.busy).toBe(false)
  expect(mockSetEditorParams).toHaveBeenCalledWith({ id: 'promoted' })
  expect(mockRoute.id).toBe(kind === 'first save' ? undefined : 'saved')
  return { f, recovery, originalKey, editor }
}

it.each([
  { kind: 'first save', outcome: 'success' },
  { kind: 'first save', outcome: 'conflict' },
  { kind: 'save copy', outcome: 'success' },
  { kind: 'save copy', outcome: 'conflict' },
] as const)('keeps an in-flight save through adoption of its $kind ID ($outcome)', async ({ kind, outcome }) => {
  const { f, editor } = await saveBeforeRoutePromotion(kind)
  const gate = deferred<void>()
  const saved = editor.result.current.saved!
  const body = 'Second save started before route adoption.'
  f.save.mockClear()
  f.save.mockImplementationOnce(async (_id, _revision, edit) => {
    await gate.promise
    if (outcome === 'conflict') throw new DocumentConflictError()
    const result = parseSavedDocument({ ...saved, ...edit, reviewContext: edit.reviewContext ?? undefined, revision: 'promoted-r2' })
    f.get.mockResolvedValue(result)
    return result
  })
  let saving: Promise<void> | undefined
  try {
    await act(() => editor.result.current.editDraft({ body }))
    await act(() => { saving = editor.result.current.save() })
    expect(f.save).toHaveBeenCalledTimes(1)
    expect(editor.result.current.busy).toBe(true)

    mockRoute.id = 'promoted'
    await editor.rerender(undefined)
    expect(editor.result.current.busy).toBe(true)
    await act(() => editor.result.current.editDraft({ body: 'An edit while the save is pending.' }))
    expect(editor.result.current.draft?.body).toBe(body)

    await act(async () => { gate.resolve(); await saving })
    expect(editor.result.current.busy).toBe(false)
    expect(editor.result.current.error).toBe(outcome === 'conflict' ? 'conflict' : null)
    expect(editor.result.current.saved?.revision).toBe(outcome === 'conflict' ? saved.revision : 'promoted-r2')
    expect(editor.result.current.draft?.body).toBe(body)
    await act(() => editor.result.current.editDraft({ body: 'Latest edit after route adoption.' }))
  } finally {
    await act(async () => { gate.resolve(); await saving })
    await editor.unmount()
  }

  const reopened = await renderHook(() => useDocumentEditorController(f.repository))
  try {
    expect(reopened.result.current.draft?.body).toBe('Latest edit after route adoption.')
    expect(reopened.result.current.dirty).toBe(true)
  } finally { await reopened.unmount() }
})

it.each(['first save', 'save copy'] as const)('cold-restores an edit made before the route adopts its %s ID', async kind => {
  const { f, recovery, originalKey, editor } = await saveBeforeRoutePromotion(kind)
  const latest = 'Unsaved edit after save acknowledgement, before route adoption.\n'
  await act(() => editor.result.current.editDraft({ body: latest }))
  mockRoute.id = 'promoted'
  await editor.rerender(undefined)
  expect(editor.result.current.draft?.body).toBe(latest)
  await editor.unmount()

  const reopened = await renderHook(() => useDocumentEditorController(f.repository))
  try {
    expect(reopened.result.current.draft?.body).toBe(latest)
    expect(reopened.result.current.dirty).toBe(true)
    expect((await recovery.load(originalKey)).content).toBeNull()
  } finally { await reopened.unmount() }
})

it.each(['first save', 'save copy'] as const)('stages a pending edit on page exit before the route adopts its %s ID', async kind => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const { browser, restore } = installTestBrowser()
  const { recovery, editor } = await saveBeforeRoutePromotion(kind)
  const gate = deferred<void>(), write = recovery.write.getMockImplementation()!
  recovery.write.mockImplementationOnce(async (cursor, content) => { await gate.promise; await write(cursor, content) })
  const latest = 'Latest page-exit edit before the new route ID arrives.\n'
  try {
    await act(() => editor.result.current.editDraft({ body: latest }))
    browser.dispatchEvent(new Event('pagehide'))
    expect(recovery.stagePageExit).toHaveBeenCalledWith(
      expect.objectContaining({ key: documentRecoveryKey({ id: 'promoted' }) }),
      expect.objectContaining({ saved: expect.objectContaining({ id: 'promoted' }), draft: expect.objectContaining({ body: latest }) }),
    )
  } finally {
    await act(() => gate.resolve())
    await editor.unmount()
    restore()
  }
})

it('reports and retries a recovery write that fails after the route adopts the saved ID', async () => {
  const { recovery, editor } = await saveBeforeRoutePromotion('first save')
  const gate = deferred<void>(), latest = 'Draft pending while the route adopts its saved ID.'
  recovery.write.mockImplementationOnce(async () => { await gate.promise; throw Error('Recovery write failed after promotion') })
  try {
    await act(() => editor.result.current.editDraft({ body: latest }))
    mockRoute.id = 'promoted'
    await editor.rerender(undefined)
    await act(() => gate.resolve())
    expect(editor.result.current.recoveryError).toBe('recoverySaveFailed')
    expect(editor.result.current.draft?.body).toBe(latest)
    await act(() => editor.result.current.retryRecovery())
    expect(editor.result.current.recoveryError).toBeNull()
    expect((await recovery.read()).content?.draft.body).toBe(latest)

    await act(() => editor.result.current.editDraft({ body: 'A later edit using the same recovery cursor.' }))
    expect(editor.result.current.recoveryError).toBeNull()
    expect((await recovery.read()).content?.draft.body).toBe('A later edit using the same recovery cursor.')
  } finally {
    await act(() => gate.resolve())
    await editor.unmount()
  }
})

it('offers a safe copy after a concurrent recovery write without clearing the other session', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const other = await recovery.read(), saved = f.durable()
  await recovery.write(other.cursor, { draft: { ...saved, body: 'Other session edit' }, saved, initialDraft: saved })
  await fireEvent.changeText(view.getByTestId('document-body'), 'This session edit')
  expect(view.getByRole('alert')).toHaveTextContent('documents.recoveryConflict')
  expect(view.getByTestId('document-save-action')).toBeDisabled()
  const saveCopy = () => view.getByRole('button', { name: 'documents.saveCopy' })
  f.create.mockRejectedValueOnce(Error('Storage full'))
  await fireEvent.press(saveCopy())
  expect(f.create).toHaveBeenCalledTimes(1)
  expect(view.getByText('documents.saveFailed')).toHaveProp('accessibilityRole', 'alert')
  expect(view.getByText('documents.recoveryConflict')).toHaveProp('accessibilityRole', 'alert')
  expect(view.getByTestId('document-body')).toHaveProp('value', 'This session edit')
  expect(view.getByTestId('document-save-action')).toBeDisabled()
  expect(saveCopy()).toBeEnabled()
  expect(mockSetEditorParams).not.toHaveBeenCalled()
  expect((await recovery.read()).content?.draft.body).toBe('Other session edit')

  f.create.mockImplementationOnce(async draft => parseSavedDocument({ ...saved, ...draft, id: 'copy' }))
  await fireEvent.press(saveCopy())
  expect(f.create).toHaveBeenCalledTimes(2)
  expect(f.create).toHaveBeenLastCalledWith(expect.objectContaining({ body: 'This session edit' }))
  expect(view.queryByRole('alert')).toBeNull()
  expect((await recovery.read()).content?.draft.body).toBe('Other session edit')
  expect(mockSetEditorParams).toHaveBeenCalledWith({ id: 'copy' })
  await view.unmount()
})

it('offers a copy when recovery changes between the last draft write and the atomic document save', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await fireEvent.changeText(view.getByTestId('document-body'), 'Edit to preserve after save conflict')
  f.save.mockRejectedValueOnce(new DocumentRecoveryConflictError())
  await fireEvent.press(view.getByTestId('document-save-action'))
  expect(view.getByRole('alert')).toHaveTextContent('documents.recoveryConflict')
  expect(view.getByTestId('document-save-action')).toBeDisabled()
  f.create.mockImplementationOnce(async draft => parseSavedDocument({ ...f.durable(), ...draft, id: 'copy' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.saveCopy' }))
  expect(f.create).toHaveBeenCalledWith(expect.objectContaining({ body: 'Edit to preserve after save conflict' }))
  expect((await recovery.read()).content?.draft.body).toBe('Edit to preserve after save conflict')
  expect(mockSetEditorParams).toHaveBeenCalledWith({ id: 'copy' })
  await view.unmount()
})

it('imports and saves only the visible answer as document body and source text', async () => {
  const f = fixture()
  f.create.mockImplementationOnce(async draft => parseSavedDocument({ ...f.durable(), ...draft, id: 'created' }))
  const visible = 'Visible answer.'
  const message = routeFromAnswer(`${privateAnswerText}\n${visible}`)
  const original = { ...message }
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(view.getByTestId('document-title')).toHaveProp('value', 'Source chat')
  expect(view.getByTestId('document-body')).toHaveProp('value', visible)
  await fireEvent.press(view.getByTestId('document-origin-toggle'))
  expect(view.getByTestId('document-origin')).toHaveTextContent(/Visible answer\.$/)
  expect(view.getByTestId('document-origin')).not.toHaveTextContent(/Internal|think|Stale fallback/)
  expect(f.create).not.toHaveBeenCalled()

  await fireEvent.press(view.getByTestId('document-save-action'))
  expect(f.create).toHaveBeenCalledTimes(1)
  expect(f.create).toHaveBeenCalledWith(expect.objectContaining({ body: visible, origin: expect.objectContaining({ originalText: visible }) }))
  expect(await f.create.mock.results[0].value).toMatchObject({ body: visible, origin: { originalText: visible, conversationId: 'chat', messageId: message.id } })
  expect(f.save).not.toHaveBeenCalled()
  expect(message).toEqual(original)
})

it.each([
  { scenario: 'an untitled chat and leading blank lines', chatTitle: '', prefix: '\r\n \t\r\n' },
  { scenario: 'a whitespace-only chat title and deep indentation', chatTitle: ' \t ', prefix: ' '.repeat(240) },
])('saves a document with an answer-derived title for $scenario', async ({ chatTitle, prefix }) => {
  const f = fixture()
  f.create.mockImplementationOnce(async draft => parseSavedDocument({ ...f.durable(), ...draft, id: 'created' }))
  const title = 'Reviewed plan'
  const body = `${prefix}${title}\n\nKeep the source formatting.\n`
  routeFromAnswer(body, chatTitle)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(view.getByTestId('document-title')).toHaveProp('value', title)
  expect(view.getByTestId('document-body')).toHaveProp('value', body)

  await fireEvent.press(view.getByTestId('document-save-action'))
  expect(f.create).toHaveBeenCalledTimes(1)
  expect(await f.create.mock.results[0].value).toMatchObject({ title, body, origin: { conversationTitle: chatTitle, originalText: body } })
})

it('shows source unavailable and offers no draft to save when the answer is entirely private', async () => {
  const message = routeFromAnswer(privateAnswerText)
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(view.getByRole('alert')).toHaveTextContent('documents.sourceUnavailable')
  expect(view.queryByTestId('document-body')).toBeNull()
  expect(view.queryByTestId('document-save-action')).toBeNull()
  expect(f.create).not.toHaveBeenCalled()
  expect(f.save).not.toHaveBeenCalled()
  expect(message.responseText).toBe(privateAnswerText)
})

it('distinguishes a missing document from failed storage and offers its library', async () => {
  const f = fixture()
  f.get.mockResolvedValueOnce(null as never)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(view.getByText('documents.notFound')).toBeTruthy()
  expect(view.queryByText('documents.loadFailed')).toBeNull()
  expect(view.queryByTestId('document-save-action')).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'documents.openLibrary' }))
  expect(router.replace).toHaveBeenCalledWith('/documents')
  expect(f.create).not.toHaveBeenCalled()
})

it('retries an initial read in place and clears the error after the exact document loads', async () => {
  const f = fixture()
  f.get.mockRejectedValueOnce(Error('private storage failure'))
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(view.getByText('documents.loadFailed')).toBeTruthy()
  expect(view.queryByText('private storage failure')).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  expect(f.get).toHaveBeenCalledTimes(2)
  expect(f.get.mock.calls.every(([id]) => id === 'saved')).toBe(true)
  expect(view.queryByText('documents.loadFailed')).toBeNull()
  expect(view.getByTestId('document-body').props.value).toBe('Before body')
  expect(f.save).not.toHaveBeenCalled()
})

it.each([
  { name: 'read success', recovery: false, platform: 'web', focused: true, outcome: 'success' },
  { name: 'read failure', recovery: false, platform: 'web', focused: true, outcome: 'failure' },
  { name: 'recovery success', recovery: true, platform: 'web', focused: true, outcome: 'success' },
  { name: 'recovery failure', recovery: true, platform: 'web', focused: true, outcome: 'failure' },
  { name: 'other focus during read', recovery: false, platform: 'web', focused: false, outcome: 'success' },
  { name: 'other focus during recovery', recovery: true, platform: 'web', focused: false, outcome: 'success' },
  { name: 'native read', recovery: false, platform: 'android', focused: true, outcome: 'success' },
  { name: 'native recovery', recovery: true, platform: 'android', focused: true, outcome: 'success' },
] as const)('keeps editor retry focus and document bytes through $name', async ({ recovery, platform, focused, outcome }) => {
  const originalPlatform = jest.replaceProperty(Platform, 'OS', platform)
  const browser = platform === 'web' ? installTestBrowser() : undefined
  const body = {}, other = {}
  const ownerDocument = { body, activeElement: body }
  const trigger = { ownerDocument }
  const title = { focus: jest.fn(() => { ownerDocument.activeElement = title }) }
  mockEditorTitle = title
  mockRetryFocus = { ownerDocument, trigger }
  const f = fixture()
  const gate = deferred<void>()
  const pendingRead = deferred<SavedDocument>()
  const store = recovery ? enableRecovery(f) : undefined
  let view: View | undefined
  try {
    if (!recovery) f.get.mockRejectedValueOnce(new Error('Synthetic read failure')).mockReturnValueOnce(pendingRead.promise)
    view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
    if (store) {
      store.write.mockRejectedValueOnce(new Error('Synthetic recovery failure'))
      await fireEvent.changeText(view.getByTestId('document-body'), 'Latest unsaved document bytes')
      const writeRecovery = store.write.getMockImplementation()!
      store.write.mockImplementationOnce(async (cursor, content) => { await gate.promise; await writeRecovery(cursor, content) })
    }
    const retry = view.getByRole('button', { name: 'common.retry' })
    ownerDocument.activeElement = focused ? trigger : other
    await fireEvent(retry, 'press', { currentTarget: trigger })
    const transfer = platform === 'web' && focused
    if (transfer && recovery) expect([trigger, title]).toContain(ownerDocument.activeElement)
    else expect(ownerDocument.activeElement).toBe(transfer ? title : focused && !recovery ? body : focused ? trigger : other)
    const focusCalls = title.focus.mock.calls.length
    if (recovery) expect(view.getByTestId('document-body').props.value).toBe('Latest unsaved document bytes')
    else expect(view.queryByTestId('document-body')).toBeNull()
    if (outcome === 'failure') ownerDocument.activeElement = other
    await act(() => {
      if (outcome === 'failure') (recovery ? gate : pendingRead).reject(new Error('Synthetic retry failure'))
      else if (recovery) gate.resolve()
      else pendingRead.resolve(f.durable())
    })
    if (outcome === 'failure') {
      expect(title.focus).toHaveBeenCalledTimes(focusCalls)
      expect(ownerDocument.activeElement).toBe(other)
    } else {
      expect(title.focus).toHaveBeenCalledTimes(transfer ? 1 : 0)
      expect(ownerDocument.activeElement).toBe(transfer ? title : focused ? body : other)
    }
    if (outcome === 'failure') expect(view.getByRole('button', { name: 'common.retry' })).toBeEnabled()
    else expect(view.queryByRole('alert')).toBeNull()
    if (recovery || outcome === 'success') expect(view.getByTestId('document-body').props.value).toBe(recovery ? 'Latest unsaved document bytes' : 'Before body')
    if (store && outcome === 'success') expect((await store.read()).content?.draft.body).toBe('Latest unsaved document bytes')
    expect(f.durable().body).toBe('Before body')
    expect(f.save).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    await act(() => { gate.resolve(); pendingRead.resolve(f.durable()) })
    browser?.restore()
    originalPlatform.restore()
  }
})

it('aborts a retried initial read when the route identity changes and ignores its late result', async () => {
  const f = fixture(), pending = deferred<SavedDocument>()
  f.get.mockRejectedValueOnce(Error('temporary storage failure')).mockReturnValueOnce(pending.promise)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
  const signal = (f.get.mock.calls[1] as unknown as [string, { signal: AbortSignal }])[1].signal
  delete mockRoute.id
  await view.rerender(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(signal.aborted).toBe(true)
  await fireEvent.changeText(view.getByTestId('document-body'), 'New unsaved draft')
  await act(() => pending.resolve(f.durable()))
  expect(view.getByTestId('document-body').props.value).toBe('New unsaved draft')
  expect(f.save).not.toHaveBeenCalled()
})

it('saves both field changes from one render and retains the origin on reopen', async () => {
  const f = fixture()
  const origin = f.durable().origin
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  await act(async () => {
    await fireEvent.changeText(view.getByTestId('document-title'), 'Updated title')
    await fireEvent.changeText(view.getByTestId('document-body'), 'Updated body')
  })
  await fireEvent.press(view.getByTestId('document-save-action'))
  await view.unmount()

  const reopened = await render(element())
  expect(f.durable()).toMatchObject({ title: 'Updated title', body: 'Updated body', origin })
  expect(reopened.getByTestId('document-title')).toHaveProp('value', 'Updated title')
  expect(reopened.getByTestId('document-body')).toHaveProp('value', 'Updated body')
})

it('persists the latest title and body if their events precede Save in the same render batch', async () => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const body = view.getByTestId('document-body')
  await fireEvent.changeText(body, 'First edit')
  const save = view.getByTestId('document-save-action')
  expect(save).toBeEnabled()

  await act(async () => {
    view.getByTestId('document-title').props.onChangeText('Final title')
    body.props.onChangeText('Final body')
    await fireEvent.press(save)
    expect(body.props.value).toBe('First edit')
  })

  expect(f.save.mock.calls).toEqual([['saved', 'r1', { title: 'Final title', body: 'Final body', reviewContext: null }]])
  expect(f.durable()).toMatchObject({ title: 'Final title', body: 'Final body', revision: 'r2' })
  expect(body).toHaveProp('value', 'Final body')
  expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
})

it.each(['succeeds', 'fails'] as const)('keeps editing document B when document A’s pending save later %s', async outcome => {
  const announce = mockIosAnnouncements()
  const f = fixture()
  const first = f.durable()
  const second = { ...first, id: 'other-document', revision: 'b1', title: 'Second document', body: 'Saved body for B' }
  const pending = deferred<SavedDocument>()
  f.get.mockImplementation(async id => id === second.id ? second : first)
  f.save.mockReturnValueOnce(pending.promise)
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  const body = () => view.getByTestId('document-body')
  const status = () => view.getByTestId('document-save-status').props.children

  await fireEvent.changeText(body(), 'Edits to A')
  await fireEvent.press(view.getByTestId('document-save-action'))
  expect(f.save).toHaveBeenCalledWith(first.id, first.revision, { title: first.title, body: 'Edits to A', reviewContext: null })
  expect(status()).toBe('documents.saving')

  mockRoute.id = second.id
  await view.rerender(element())
  expect(body()).toHaveProp('value', second.body)
  const statusBeforeEditing = status()
  await fireEvent.changeText(body(), 'Keep my new B draft')

  await act(async () => {
    if (outcome === 'succeeds') pending.resolve({ ...first, revision: 'r2', body: 'Edits to A' })
    else pending.reject(new Error('Synthetic write failure for A'))
  })
  expect({
    statusBeforeEditing,
    title: view.getByTestId('document-title').props.value,
    body: body().props.value,
    status: status(),
    alert: view.queryByRole('alert')?.props.children,
    routeUpdates: jest.mocked(router.setParams).mock.calls,
  }).toEqual({
    statusBeforeEditing: 'documents.saved',
    title: second.title,
    body: 'Keep my new B draft',
    status: 'documents.unsaved',
    alert: undefined,
    routeUpdates: [],
  })
  expect(body()).toHaveProp('editable', true)
  expect(view.getByTestId('document-save-action')).toBeEnabled()
  expect(mockSetEditorParams).not.toHaveBeenCalled()
  expect(f.save).toHaveBeenCalledTimes(1)
  expect(announce).not.toHaveBeenCalled()
  await view.unmount()
})

it('keeps document B busy while its own save is pending when the earlier save of A finishes', async () => {
  const f = fixture()
  const first = f.durable()
  const second = { ...first, id: 'other-document', revision: 'b1', title: 'Second document', body: 'Saved body for B' }
  const saveA = deferred<SavedDocument>(), saveB = deferred<SavedDocument>()
  f.get.mockImplementation(async id => id === second.id ? second : first)
  f.save.mockReturnValueOnce(saveA.promise).mockReturnValueOnce(saveB.promise)
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  const body = () => view.getByTestId('document-body')
  const save = () => view.getByTestId('document-save-action')
  await fireEvent.changeText(body(), 'Edits to A')
  await fireEvent.press(save())
  mockRoute.id = second.id
  await view.rerender(element())
  await fireEvent.changeText(body(), 'Edits to B')
  await fireEvent.press(save())
  expect(f.save).toHaveBeenNthCalledWith(2, second.id, second.revision, { title: second.title, body: 'Edits to B', reviewContext: null })

  await act(async () => saveA.resolve({ ...first, revision: 'r2', body: 'Edits to A' }))
  expect(body()).toHaveProp('value', 'Edits to B')
  expect(body()).toHaveProp('editable', false)
  expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saving')
  expect(save()).toBeDisabled()
  expect(view.queryByRole('alert')).toBeNull()

  await act(async () => saveB.resolve({ ...second, revision: 'b2', body: 'Edits to B' }))
  expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
  expect(body()).toHaveProp('editable', true)
  expect(router.setParams).not.toHaveBeenCalled()
  expect(mockSetEditorParams).not.toHaveBeenCalled()
  await view.unmount()
})

it('ignores delete confirmation after the editor switches to another document', async () => {
  const f = fixture()
  const first = f.durable()
  const second = { ...first, id: 'other-document', revision: 'b1', title: 'Second document', body: 'Saved body for B' }
  const confirmed = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(confirmed.promise)
  f.get.mockImplementation(async id => id === second.id ? second : first)
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  await fireEvent.press(view.getByTestId('document-storage-toggle'))
  await fireEvent.press(view.getByRole('button', { name: 'common.delete' }))
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'documents.deleteTitle' }))
  expect(f.remove).not.toHaveBeenCalled()

  mockRoute.id = second.id
  await view.rerender(element())
  await fireEvent.changeText(view.getByTestId('document-body'), 'Draft for B')
  await act(async () => confirmed.resolve(true))
  expect(view.getByTestId('document-title')).toHaveProp('value', second.title)
  expect(view.getByTestId('document-body')).toHaveProp('value', 'Draft for B')
  expect(view.getByTestId('document-save-action')).toBeEnabled()
  expect(f.remove).not.toHaveBeenCalled()
  expect(router.replace).not.toHaveBeenCalled()
  expect(mockEditorNavigation.dispatch).not.toHaveBeenCalled()
  await view.unmount()
})

it.each(['focused', 'covered'] as const)('finishes confirmed deletion without changing an unrelated route when the editor is %s', async visibility => {
  const f = fixture()
  const pending = deferred<void>()
  f.remove.mockReturnValueOnce(pending.promise)
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  const document = f.durable()
  await fireEvent.press(view.getByTestId('document-storage-toggle'))
  await fireEvent.press(view.getByRole('button', { name: 'common.delete' }))
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'documents.deleteTitle' }))
  expect(f.remove.mock.calls).toEqual([[document.id, document.revision]])
  expect(mockEditorNavigation.dispatch).not.toHaveBeenCalled()
  expect(view.getByTestId('document-body')).toHaveProp('value', document.body)

  if (visibility === 'covered') {
    await fireEvent.press(view.getByTestId('document-origin-toggle'))
    await fireEvent.press(view.getByRole('button', { name: 'documents.openChat' }))
    expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'chat', messageId: 'answer', returnTo: 'documents' } })
    mockEditorFocused = false
    await view.rerender(element())
  }
  await act(async () => pending.resolve(undefined))

  if (visibility === 'focused') {
    expect(mockEditorNavigation.dispatch).toHaveBeenCalledTimes(1)
    expect(mockEditorNavigation.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'REPLACE', target: 'document-stack', payload: expect.objectContaining({ name: 'documents/index' }),
    }))
  } else {
    expect(mockEditorNavigation.dispatch).not.toHaveBeenCalled()
    expect(router.push).toHaveBeenCalledTimes(1)
    mockEditorFocused = true
    await view.rerender(element())
    expect(view.getByRole('alert')).toHaveTextContent('documents.notFound')
    expect(view.getByRole('button', { name: 'documents.openLibrary' })).toBeEnabled()
    expect(view.queryByTestId('document-body')).toBeNull()
    expect(view.queryByRole('button', { name: 'common.delete' })).toBeNull()
    expect(mockEditorNavigation.dispatch).not.toHaveBeenCalled()
  }
  expect(router.replace).not.toHaveBeenCalled()
  expect(router.back).not.toHaveBeenCalled()
  expect(router.setParams).not.toHaveBeenCalled()
  expect(mockSetEditorParams).not.toHaveBeenCalled()
  expect(f.remove.mock.calls).toEqual([[document.id, document.revision]])
  expect(mockConfirm).toHaveBeenCalledTimes(1)
  await view.unmount()
})

it('lets an untouched empty new draft leave without reporting lost modifications', async () => {
  delete mockRoute.id
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(view.getByTestId('document-body').props.value).toBe('')
  expect(jest.mocked(usePreventRemove).mock.lastCall?.[0]).toBe(false)
  expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.newDraft')
  expect(view.getByTestId('document-save-action')).toBeDisabled()
  expect(view.getByTestId('document-copy')).toBeDisabled()
  expect(f.create).not.toHaveBeenCalled()
})

it('promotes a new draft with screen-scoped params and saves later edits without rereading it', async () => {
  delete mockRoute.id
  const announce = mockIosAnnouncements()
  const f = fixture()
  const created = { ...f.durable(), id: 'created-document', revision: 'new-r1', origin: undefined, title: 'Created draft', body: 'First draft text' }
  f.create.mockResolvedValueOnce(created)
  f.save.mockResolvedValueOnce({ ...created, revision: 'new-r2', body: 'Second draft text' })
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  const body = () => view.getByTestId('document-body')
  const save = () => view.getByTestId('document-save-action')
  await fireEvent.changeText(view.getByTestId('document-title'), created.title)
  await fireEvent.changeText(body(), created.body)
  await fireEvent.press(save())
  expect(f.create).toHaveBeenCalledTimes(1)
  expect(f.create).toHaveBeenCalledWith(expect.objectContaining({ title: created.title, body: created.body }))
  expect(mockSetEditorParams).toHaveBeenCalledTimes(1)
  expect(mockSetEditorParams).toHaveBeenCalledWith({ id: created.id })
  expect(router.setParams).not.toHaveBeenCalled()

  mockRoute.id = created.id
  await view.rerender(element())
  expect(body()).toHaveProp('value', created.body)
  expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
  expect(announce.mock.calls).toEqual([['documents.saved', { queue: true }]])
  await fireEvent.changeText(body(), 'Second draft text')
  await fireEvent.press(save())
  expect(f.save).toHaveBeenCalledWith(created.id, created.revision, { title: created.title, body: 'Second draft text', reviewContext: null })
  expect(body()).toHaveProp('value', 'Second draft text')
  expect(f.get).not.toHaveBeenCalled()
  expect(mockSetEditorParams).toHaveBeenCalledTimes(1)
  expect(router.setParams).not.toHaveBeenCalled()
  expect(announce).toHaveBeenCalledTimes(2)
  await view.unmount()
})

it('protects actual new-draft edits and becomes pristine again when they are undone', async () => {
  delete mockRoute.id
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const body = view.getByTestId('document-body')
  await fireEvent.changeText(body, 'Keep this unsaved writing.')
  expect(jest.mocked(usePreventRemove).mock.lastCall?.[0]).toBe(true)
  expect(view.getByTestId('document-save-action')).toBeEnabled()
  await fireEvent.changeText(body, '')
  expect(jest.mocked(usePreventRemove).mock.lastCall?.[0]).toBe(false)
  expect(view.getByTestId('document-body')).toBe(body)
  await fireEvent.changeText(view.getByTestId('document-title'), 'A title I intentionally changed')
  expect(jest.mocked(usePreventRemove).mock.lastCall?.[0]).toBe(true)
  expect(f.create).not.toHaveBeenCalled()
})

it('requires fresh discard consent after the reviewed draft changes', async () => {
  const f = fixture()
  const confirmed = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(confirmed.promise)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const body = view.getByTestId('document-body')
  const action = { type: 'GO_BACK' }
  const leave = async () => act(async () => {
    const [blocked, callback] = jest.mocked(usePreventRemove).mock.lastCall!
    expect(blocked).toBe(true)
    callback({ data: { action } })
  })

  await fireEvent.changeText(body, 'Draft shown before confirmation')
  await leave()
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'documents.discardTitle' }))
  await fireEvent.changeText(body, 'Further edits to protect')
  await act(async () => confirmed.resolve(true))
  expect(body).toHaveProp('value', 'Further edits to protect')
  expect(mockEditorNavigation.dispatch).not.toHaveBeenCalled()

  await leave()
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(mockEditorNavigation.dispatch).toHaveBeenCalledTimes(1)
  expect(mockEditorNavigation.dispatch).toHaveBeenCalledWith(action)
  expect(f.save).not.toHaveBeenCalled()
  await view.unmount()
})

it.each(['saved', 'new'] as const)('protects the first %s edit from browser unload before rendering and releases a synchronous undo', async kind => {
  jest.replaceProperty(Platform, 'OS', 'web')
  if (kind === 'new') delete mockRoute.id
  const { browser, restore } = installTestBrowser()
  const f = fixture()
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  const unload = () => new Event('beforeunload', { cancelable: true })
  try {
    const baseline = view.result.current.draft!.body
    expect(view.result.current.loading).toBe(false)
    expect(view.result.current.dirty).toBe(false)
    const clean = unload()
    browser.dispatchEvent(clean)
    expect(clean.defaultPrevented).toBe(false)

    const firstInput = unload()
    await act(() => {
      view.result.current.editDraft({ body: 'First input before the dirty render' })
      expect(view.result.current.dirty).toBe(false)
      browser.dispatchEvent(firstInput)
    })
    expect(firstInput.defaultPrevented).toBe(true)
    expect(view.result.current.dirty).toBe(true)

    const reverted = unload()
    await act(() => {
      view.result.current.editDraft({ body: baseline })
      expect(view.result.current.dirty).toBe(true)
      browser.dispatchEvent(reverted)
    })
    expect(reverted.defaultPrevented).toBe(false)
    expect(view.result.current.dirty).toBe(false)
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(f.save).not.toHaveBeenCalled()
    expect(f.create).not.toHaveBeenCalled()

    await act(() => view.result.current.editDraft({ body: 'Dirty when the editor unmounts' }))
  } finally {
    await view.unmount()
    const afterUnmount = unload()
    browser.dispatchEvent(afterUnmount)
    restore()
    expect(afterUnmount.defaultPrevented).toBe(false)
  }
})

it.each([
  ['saved', false], ['saved', true], ['new', false], ['new', true],
] as const)('protects the first %s edit from browser traversal before rendering when discard is %s', async (kind, discard) => {
  jest.replaceProperty(Platform, 'OS', 'web')
  if (kind === 'new') delete mockRoute.id
  const back = () => Object.assign(new Event('navigate', { cancelable: true }), {
    navigationType: 'traverse', destination: { sameDocument: true, key: 'library-entry' },
  })
  const replayed: Event[] = []
  const committed = deferred<{ key: string }>()
  const navigation = Object.assign(new EventTarget(), {
    currentEntry: { key: 'editor-entry' },
    traverseTo: jest.fn(() => {
      const event = back()
      replayed.push(event)
      navigation.dispatchEvent(event)
      return { committed: committed.promise, finished: committed.promise }
    }),
  })
  const dispose = installNavigationApiBrowserHistory(navigation as unknown as Navigation, () => ({ routes: [{ key: 'document-editor' }] }))
  const { browser, restore } = installTestBrowser(navigation)
  const f = fixture()
  const confirmed = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(confirmed.promise)
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  try {
    const baseline = view.result.current.draft!.body
    expect(view.result.current.loading).toBe(false)
    expect(view.result.current.dirty).toBe(false)
    const clean = back()
    navigation.dispatchEvent(clean)
    expect(clean.defaultPrevented).toBe(false)
    expect(mockConfirm).not.toHaveBeenCalled()

    const firstInput = back()
    await act(() => {
      view.result.current.editDraft({ body: 'First input reviewed for discard' })
      expect(view.result.current.dirty).toBe(false)
      navigation.dispatchEvent(firstInput)
    })
    expect(firstInput.defaultPrevented).toBe(true)
    expect(view.result.current.dirty).toBe(true)
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'documents.discardTitle' }))
    expect(navigation.traverseTo).not.toHaveBeenCalled()

    await act(() => confirmed.resolve(discard))
    expect(view.result.current.draft?.body).toBe('First input reviewed for discard')
    if (discard) {
      expect(navigation.traverseTo).toHaveBeenCalledTimes(1)
      expect(navigation.traverseTo).toHaveBeenCalledWith('library-entry')
      expect(replayed[0].defaultPrevented).toBe(false)
      await act(() => committed.resolve({ key: 'library-entry' }))
    } else {
      expect(navigation.traverseTo).not.toHaveBeenCalled()
      const reverted = back()
      await act(() => {
        view.result.current.editDraft({ body: baseline })
        expect(view.result.current.dirty).toBe(true)
        navigation.dispatchEvent(reverted)
      })
      expect(reverted.defaultPrevented).toBe(false)
      expect(view.result.current.dirty).toBe(false)
      expect(mockConfirm).toHaveBeenCalledTimes(1)
    }
    expect(f.save).not.toHaveBeenCalled()
    expect(f.create).not.toHaveBeenCalled()
    await act(() => view.result.current.editDraft({ body: 'Dirty when the editor unmounts' }))
  } finally {
    await view.unmount()
    const afterUnmount = back()
    const unload = new Event('beforeunload', { cancelable: true })
    navigation.dispatchEvent(afterUnmount)
    browser.dispatchEvent(unload)
    dispose()
    restore()
    expect(afterUnmount.defaultPrevented).toBe(false)
    expect(unload.defaultPrevented).toBe(false)
  }
})

it('keeps browser unload available while saved-document recovery is still loading without a draft', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const { browser, restore } = installTestBrowser()
  const f = fixture(), recovery = enableRecovery(f)
  const loaded = deferred<Awaited<ReturnType<typeof recovery.load>>>()
  recovery.load.mockReturnValueOnce(loaded.promise)
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  try {
    expect(view.result.current.loading).toBe(true)
    expect(view.result.current.draft).toBeNull()
    const unload = new Event('beforeunload', { cancelable: true })
    browser.dispatchEvent(unload)
    expect(unload.defaultPrevented).toBe(false)
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(f.get).not.toHaveBeenCalled()
    await act(() => loaded.resolve({ cursor: new DocumentRecoveryCursor(recovery.key(), 'generation', null), content: null }))
    expect(view.result.current.loading).toBe(false)
    expect(view.result.current.dirty).toBe(false)
    expect(view.result.current.draft?.body).toBe(f.durable().body)
  } finally {
    await view.unmount()
    restore()
  }
})

it('protects the exact unsaved draft on same-document browser Back and replays only after discard', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  delete mockRoute.id
  const back = () => Object.assign(new Event('navigate', { cancelable: true }), {
    navigationType: 'traverse', destination: { sameDocument: true, key: 'library-entry' },
  })
  const replayed: Event[] = []
  const committed = deferred<{ key: string }>()
  const navigation = Object.assign(new EventTarget(), {
    currentEntry: { key: 'editor-entry' },
    traverseTo: jest.fn(() => {
      const event = back()
      replayed.push(event)
      navigation.dispatchEvent(event)
      return { committed: committed.promise, finished: committed.promise }
    }),
  })
  const dispose = installNavigationApiBrowserHistory(navigation as unknown as Navigation, () => ({ routes: [{ key: 'document-editor' }, { key: 'settings' }] }))
  const cancelOther = registerBrowserLeaveGuard('settings', async () => {})
  const { restore } = installTestBrowser(navigation)
  const f = fixture(), recovery = enableRecovery(f)
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  try {
    const change = async (body: string) => act(() => view.result.current.editDraft({ body }))
    const navigate = async () => {
      const event = back()
      await act(async () => { navigation.dispatchEvent(event) })
      expect(event.defaultPrevented).toBe(true)
    }
    const confirmStale = deferred<boolean>()
    mockConfirm.mockResolvedValueOnce(false).mockReturnValueOnce(confirmStale.promise)
    await change('Draft to keep')
    await navigate()
    expect(view.result.current.draft?.body).toBe('Draft to keep')
    expect(navigation.traverseTo).not.toHaveBeenCalled()

    await navigate()
    await change('Newer unsaved draft')
    await act(async () => { confirmStale.resolve(true) })
    expect(navigation.traverseTo).not.toHaveBeenCalled()

    await navigate()
    expect(navigation.traverseTo).not.toHaveBeenCalled()
    expect((await recovery.read()).content?.draft.body).toBe('Newer unsaved draft')
    cancelOther()
    await change('Still protected after the other guard cancels')
    await navigate()
    expect(mockConfirm.mock.calls.map(([options]) => (options as { title: string }).title)).toEqual(Array(4).fill('documents.discardTitle'))
    expect(navigation.traverseTo).toHaveBeenCalledTimes(1)
    expect(navigation.traverseTo).toHaveBeenCalledWith('library-entry')
    expect(replayed[0].defaultPrevented).toBe(false)
    expect((await recovery.read()).content?.draft.body).toBe('Still protected after the other guard cancels')
    await act(() => committed.resolve({ key: 'library-entry' }))
    expect((await recovery.read()).content).toBeNull()
  } finally {
    cancelOther()
    dispose()
    await view.unmount()
    restore()
  }
})

it('does not replay a confirmed discard when the editor has lost focus', async () => {
  const f = fixture()
  const confirmed = deferred<boolean>()
  mockConfirm.mockReturnValueOnce(confirmed.promise)
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  const body = view.getByTestId('document-body')
  await fireEvent.changeText(body, 'Reviewed draft to keep')
  await act(async () => {
    const [blocked, callback] = jest.mocked(usePreventRemove).mock.lastCall!
    expect(blocked).toBe(true)
    callback({ data: { action: { type: 'GO_BACK' } } })
  })
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'documents.discardTitle' }))

  mockEditorFocused = false
  mockNavigationStack = { ...mockDocumentStack }
  await view.rerender(element())
  await act(async () => confirmed.resolve(true))
  expect(body).toHaveProp('value', 'Reviewed draft to keep')
  expect(mockEditorNavigation.dispatch).not.toHaveBeenCalled()
  expect(router.back).not.toHaveBeenCalled()
  expect(f.save).not.toHaveBeenCalled()
  await view.unmount()
})

it('exposes writing modes and source expansion without saving, generating, or losing the current body', async () => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const body = view.getByTestId('document-body')
  await fireEvent.changeText(body, 'A human draft, not a generated proposal.')
  expect(view.getByTestId('document-mode-edit').props.accessibilityState.selected).toBe(true)
  expect(view.getByTestId('document-origin-toggle').props.accessibilityState.expanded).toBe(false)
  await fireEvent.press(view.getByTestId('document-origin-toggle'))
  expect(view.getByTestId('document-origin-toggle').props.accessibilityState.expanded).toBe(true)
  expect(view.getByTestId('document-body')).toBe(body)
  expect(view.getByTestId('document-origin')).toBeTruthy()
  await fireEvent.press(view.getByTestId('document-origin-toggle'))
  expect(view.queryByTestId('document-origin')).toBeNull()
  await fireEvent.press(view.getByTestId('document-mode-preview'))
  expect(view.getByTestId('document-mode-preview').props.accessibilityState.selected).toBe(true)
  expect(view.getByTestId('document-preview')).toHaveTextContent(/A human draft, not a generated proposal./)
  await fireEvent.press(view.getByTestId('document-mode-edit'))
  expect(view.getByTestId('document-body').props.value).toBe('A human draft, not a generated proposal.')
  expect(f.save).not.toHaveBeenCalled()
  expect(f.create).not.toHaveBeenCalled()
  expect(f.port.propose).not.toHaveBeenCalled()
})

it('finds literal Unicode text locally without editing, saving, or requesting a revision', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  const body = '🏝️ 文書 [A] · 文書 [a] · 文書 [A]'
  f.get.mockResolvedValueOnce({ ...f.durable(), body })
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const writes = recovery.write.mock.calls.length
  await fireEvent.press(view.getByTestId('document-find-toggle'))
  const query = view.getByTestId('document-find-query')
  expect(view.getByTestId('document-find-next')).toBeDisabled()
  await fireEvent.changeText(query, '[a]')
  expect(view.getByTestId('document-find-count')).toHaveTextContent('0 / 3')
  await fireEvent.press(view.getByTestId('document-find-next'))
  expect(view.getByTestId('document-find-count')).toHaveTextContent('1 / 3')
  await fireEvent.press(view.getByTestId('document-find-next'))
  expect(view.getByTestId('document-find-count')).toHaveTextContent('2 / 3')
  await fireEvent.press(view.getByTestId('document-find-previous'))
  expect(view.getByTestId('document-find-count')).toHaveTextContent('1 / 3')
  await fireEvent.press(view.getByTestId('document-find-previous'))
  expect(view.getByTestId('document-find-count')).toHaveTextContent('3 / 3')
  await fireEvent.press(view.getByTestId('document-find-next'))
  expect(view.getByTestId('document-find-count')).toHaveTextContent('1 / 3')
  await fireEvent.changeText(query, 'missing')
  expect(view.getByTestId('document-find-count')).toHaveTextContent('documents.findNoMatches')
  expect(view.getByTestId('document-find-next')).toBeDisabled()
  expect(view.getByTestId('document-body')).toHaveProp('value', body)
  expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
  expect(recovery.write).toHaveBeenCalledTimes(writes)
  expect(f.save).not.toHaveBeenCalled()
  expect(f.create).not.toHaveBeenCalled()
  expect(f.port.readSource).not.toHaveBeenCalled()
  expect(f.port.propose).not.toHaveBeenCalled()
  await view.unmount()
})

it('resets find results after a body edit and isolates the query when the document changes', async () => {
  const f = fixture()
  const page = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(page())
  await fireEvent.press(view.getByTestId('document-find-toggle'))
  await fireEvent.changeText(view.getByTestId('document-find-query'), 'body')
  await fireEvent.press(view.getByTestId('document-find-next'))
  expect(view.getByTestId('document-find-count')).toHaveTextContent('1 / 1')
  await fireEvent.changeText(view.getByTestId('document-body'), 'body body')
  expect(view.getByTestId('document-find-count')).toHaveTextContent('0 / 2')
  mockRoute.id = 'other'
  f.get.mockResolvedValueOnce({ ...f.durable(), id: 'other', body: 'Other text' })
  await view.rerender(page())
  expect(view.queryByTestId('document-find-query')).toBeNull()
  await fireEvent.press(view.getByTestId('document-find-toggle'))
  expect(view.getByTestId('document-find-query')).toHaveProp('value', '')
  expect(view.getByTestId('document-find-next')).toBeDisabled()
  expect(view.getByTestId('document-body')).toHaveProp('value', 'Other text')
  await view.unmount()
})

it('disables find navigation during a save while allowing the search bar to close', async () => {
  const f = fixture(), saving = deferred<SavedDocument>()
  f.save.mockReturnValueOnce(saving.promise)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await fireEvent.changeText(view.getByTestId('document-title'), 'Changed title')
  await fireEvent.press(view.getByTestId('document-find-toggle'))
  await fireEvent.changeText(view.getByTestId('document-find-query'), 'body')
  await fireEvent.press(view.getByTestId('document-save-action'))
  expect(view.getByTestId('document-find-query')).toHaveProp('editable', false)
  expect(view.getByTestId('document-find-next')).toBeDisabled()
  expect(view.getByTestId('document-find-previous')).toBeDisabled()
  expect(view.getByTestId('document-find-toggle')).toBeDisabled()
  await fireEvent.press(view.getByTestId('document-find-close'))
  expect(view.queryByTestId('document-find-query')).toBeNull()
  await act(async () => saving.resolve({ ...f.durable(), title: 'Changed title', revision: 'r2' }))
  await view.unmount()
})

it('handles Web find shortcuts without swallowing composition keys', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const onSelect = jest.fn(() => true)
  function FindFixture() {
    const [open, setOpen] = useState(true)
    return open ? <DocumentTextFindBar body="Before body" disabled={false} onSelect={onSelect} onClose={() => setOpen(false)} /> : null
  }
  const view = await render(<FindFixture />)
  await fireEvent.changeText(view.getByTestId('document-find-query'), 'body')
  const bar = view.getByTestId('document-find-bar')
  const sendKey = (key: string, isComposing = false, shiftKey = false) => {
    const event = { key, nativeEvent: { isComposing }, shiftKey, target: { tagName: 'INPUT' }, preventDefault: jest.fn(), stopPropagation: jest.fn() }
    return { event, send: () => fireEvent(bar, 'keyDownCapture', event) }
  }
  const composing = sendKey('Enter', true)
  await composing.send()
  expect(composing.event.preventDefault).not.toHaveBeenCalled()
  expect(view.getByTestId('document-find-count')).toHaveTextContent('0 / 1')
  const next = sendKey('Enter')
  await next.send()
  expect(next.event.preventDefault).toHaveBeenCalledTimes(1)
  expect(view.getByTestId('document-find-count')).toHaveTextContent('1 / 1')
  await sendKey('Enter', false, true).send()
  expect(view.getByTestId('document-find-count')).toHaveTextContent('1 / 1')
  await sendKey('Escape', true).send()
  expect(view.getByTestId('document-find-query')).toBeTruthy()
  await sendKey('Escape').send()
  expect(view.queryByTestId('document-find-query')).toBeNull()
  await view.unmount()
})

it('uses Web textarea offsets for mixed Windows and legacy line endings without changing the original body', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const body = 'First\r\n🏝️ match\rmatch'
  const normalized = body.replace(/\r\n?/g, '\n')
  const onSelect = jest.fn(() => true)
  const view = await render(<DocumentTextFindBar body={body} disabled={false} onSelect={onSelect} onClose={jest.fn()} />)
  await fireEvent.changeText(view.getByTestId('document-find-query'), 'match')
  await fireEvent.press(view.getByTestId('document-find-next'))
  expect(onSelect).toHaveBeenLastCalledWith({ start: normalized.indexOf('match'), end: normalized.indexOf('match') + 5 })
  await fireEvent.press(view.getByTestId('document-find-next'))
  expect(onSelect).toHaveBeenLastCalledWith({ start: normalized.lastIndexOf('match'), end: normalized.lastIndexOf('match') + 5 })
  expect(body).toBe('First\r\n🏝️ match\rmatch')
  await view.unmount()
})

it.each(['web', 'android'] as const)('selects a find result from preview on %s without changing the draft', async platform => {
  jest.replaceProperty(Platform, 'OS', platform)
  const { restore } = installTestBrowser()
  const request = jest.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(73)
  const f = fixture(), recovery = enableRecovery(f)
  const editor = await renderHook(() => useDocumentEditorController(f.repository))
  const input = { focus: jest.fn(), blur: jest.fn(), scrollTop: 0, selectionStart: 0, selectionEnd: 0, selectionDirection: 'none',
    setSelectionRange: jest.fn(), setSelection: jest.fn() }
  editor.result.current.bodyInput.current = input as unknown as typeof editor.result.current.bodyInput.current
  const writes = recovery.write.mock.calls.length
  await act(async () => editor.result.current.changePreview(true))
  await act(async () => expect(editor.result.current.selectBodyText({ start: 7, end: 11 })).toBe(true))
  expect(editor.result.current.preview).toBe(false)
  await act(async () => request.mock.lastCall![0](0))
  expect(input.focus).toHaveBeenCalledTimes(1)
  if (platform === 'web') expect(input.setSelectionRange).toHaveBeenCalledWith(7, 11, 'forward')
  else expect(input.setSelection).toHaveBeenCalledWith(7, 11)
  expect(editor.result.current.draft?.body).toBe('Before body')
  expect(recovery.write).toHaveBeenCalledTimes(writes)
  expect(f.save).not.toHaveBeenCalled()
  expect(f.port.propose).not.toHaveBeenCalled()
  await editor.unmount()
  restore()
})

it('rejects a retained find action after editing, losing focus, starting a save, or changing documents', async () => {
  const f = fixture(), saving = deferred<SavedDocument>()
  f.save.mockReturnValueOnce(saving.promise)
  const editor = await renderHook(() => useDocumentEditorController(f.repository))
  const input = { focus: jest.fn(), blur: jest.fn(), setSelection: jest.fn() }
  editor.result.current.bodyInput.current = input as unknown as typeof editor.result.current.bodyInput.current
  const match = { start: 0, end: 6 }
  const beforeEdit = editor.result.current.selectBodyText
  await act(async () => editor.result.current.editDraft({ body: 'Changed body' }))
  expect(beforeEdit(match)).toBe(false)
  mockEditorFocused = false
  expect(editor.result.current.selectBodyText(match)).toBe(false)
  mockEditorFocused = true
  const beforeSave = editor.result.current.selectBodyText
  let save!: Promise<void>
  await act(async () => { save = editor.result.current.save() })
  expect(beforeSave(match)).toBe(false)
  await act(async () => { saving.resolve({ ...f.durable(), body: 'Changed body', revision: 'r2' }); await save })
  const beforeRouteChange = editor.result.current.selectBodyText
  mockRoute.id = 'other'
  await editor.rerender({})
  expect(beforeRouteChange(match)).toBe(false)
  expect(input.focus).not.toHaveBeenCalled()
  expect(input.setSelection).not.toHaveBeenCalled()
  await editor.unmount()
})

it('moves the Web tab stop and focus together when the editing mode changes from the keyboard', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const onPreviewChange = jest.fn()
  function ToolbarFixture() {
    const [preview, setPreview] = useState(false)
    return <DocumentEditorToolbar preview={preview} copyPhase="idle" onCopy={jest.fn()}
      onPreviewChange={(next, focusBody) => { onPreviewChange(next, focusBody); setPreview(next) }} />
  }
  const view = await render(<ToolbarFixture />)
  const tabs = view.getByTestId('document-mode-tabs')
  const edit = view.getByTestId('document-mode-edit')
  const preview = view.getByTestId('document-mode-preview')
  const editNode = { focus: jest.fn() }
  const previewNode = { focus: jest.fn() }
  const sendKey = (key: string, target: typeof editNode) => fireEvent(tabs, 'keyDownCapture', {
    key, target, nativeEvent: {}, currentTarget: { querySelectorAll: () => [editNode, previewNode] },
    preventDefault: jest.fn(), stopPropagation: jest.fn(),
  })

  expect(edit).toHaveProp('tabIndex', 0)
  expect(preview).toHaveProp('tabIndex', -1)
  await sendKey('ArrowRight', editNode)
  expect(preview).toHaveProp('tabIndex', 0)
  expect(edit).toHaveProp('tabIndex', -1)
  expect(preview.props.accessibilityState.selected).toBe(true)
  expect(previewNode.focus).toHaveBeenCalledTimes(1)
  await sendKey('ArrowLeft', previewNode)
  expect(edit).toHaveProp('tabIndex', 0)
  expect(edit.props.accessibilityState.selected).toBe(true)
  expect(editNode.focus).toHaveBeenCalledTimes(1)
  expect(onPreviewChange.mock.calls).toEqual([[true, false], [false, false]])
})

it('keeps body, title, toolbar, and save-state identity while changing theme presentation', async () => {
  const f = fixture()
  const page = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(page())
  const body = view.getByTestId('document-body')
  const title = view.getByTestId('document-title')
  const status = view.getByTestId('document-save-status')
  const toolbar = view.getByTestId('document-editor-toolbar')
  await fireEvent.changeText(body, 'A draft that survives appearance changes.')
  for (const family of CANONICAL_THEME_IDS) {
    mockFamily = family
    await view.rerender(page())
    expect(view.getByTestId('document-body')).toBe(body)
    expect(view.getByTestId('document-title')).toBe(title)
    expect(view.getByTestId('document-save-status')).toBe(status)
    expect(view.getByTestId('document-editor-toolbar')).toBe(toolbar)
    expect(body.props.value).toBe('A draft that survives appearance changes.')
  }
  expect(f.save).not.toHaveBeenCalled()
  expect(f.port.propose).not.toHaveBeenCalled()
})

it('keeps the editor mounted across preview and restores focus only when explicitly returning to writing', async () => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const body = view.getByTestId('document-body')
  await fireEvent.changeText(body, 'A draft with a retained caret.')
  await fireEvent(body, 'selectionChange', { nativeEvent: { selection: { start: 7, end: 12 } } })
  await fireEvent.press(view.getByTestId('document-mode-preview'))
  expect(view.getByTestId('document-body', { includeHiddenElements: true })).toBe(body)
  expect(view.queryByTestId('document-body')).toBeNull()
  expect(view.getByTestId('document-preview')).toHaveTextContent(/A draft with a retained caret\./)
  await fireEvent.press(view.getByTestId('document-mode-edit'))
  expect(view.getByTestId('document-body')).toBe(body)
  expect(body.props.value).toBe('A draft with a retained caret.')
  expect(f.save).not.toHaveBeenCalled()
  expect(f.port.propose).not.toHaveBeenCalled()
})

it('restores a backward web body selection when returning from preview', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const { restore } = installTestBrowser()
  const request = jest.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(73)
  const { repository } = fixture()
  const editor = await renderHook(() => useDocumentEditorController(repository))
  try {
    const input = {
      focus: jest.fn(), blur: jest.fn(), scrollTop: 42,
      selectionStart: 2, selectionEnd: 6, selectionDirection: 'backward', setSelectionRange: jest.fn(),
    }
    editor.result.current.bodyInput.current = input as unknown as typeof editor.result.current.bodyInput.current

    await act(async () => editor.result.current.changePreview(true))
    input.selectionDirection = 'forward'
    input.scrollTop = 0
    await act(async () => editor.result.current.changePreview(false))
    await act(async () => request.mock.lastCall![0](0))

    expect(input.focus).toHaveBeenCalledTimes(1)
    expect(input.setSelectionRange).toHaveBeenCalledWith(2, 6, 'backward')
    expect(input.scrollTop).toBe(42)
  } finally {
    await editor.unmount()
    restore()
  }
})

it('restores Android writing focus and the same selection after a pending save unlocks the body', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const request = jest.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(73)
  const f = fixture()
  const pending = deferred<SavedDocument>()
  f.save.mockReturnValueOnce(pending.promise)
  const editor = await renderHook(() => useDocumentEditorController(f.repository))
  const input = { focus: jest.fn(), blur: jest.fn(), setSelection: jest.fn() }
  editor.result.current.bodyInput.current = input as unknown as typeof editor.result.current.bodyInput.current
  const body = 'Long draft text. '.repeat(35)
  const selection = { start: 181, end: 260 }

  await act(async () => { editor.result.current.editDraft({ body }) })
  editor.result.current.bodySelection.current = selection
  await act(async () => { editor.result.current.changePreview(true) })
  await act(async () => { void editor.result.current.save() })
  expect(editor.result.current.operation).toBe('save')
  await act(async () => { editor.result.current.changePreview(false) })

  expect(editor.result.current.preview).toBe(false)
  expect(request).not.toHaveBeenCalled()
  expect(input.focus).not.toHaveBeenCalled()
  expect(input.setSelection).not.toHaveBeenCalled()

  await act(async () => pending.resolve({ ...f.durable(), body, revision: 'r2' }))
  expect(editor.result.current.busy).toBe(false)
  expect(editor.result.current.draft?.body).toBe(body)
  expect(request).toHaveBeenCalledTimes(1)
  await act(async () => request.mock.lastCall![0](0))
  expect(input.focus).toHaveBeenCalledTimes(1)
  expect(input.setSelection).toHaveBeenCalledWith(selection.start, selection.end)
})

it.each(['route', 'unmount'] as const)('cancels pending writing focus on %s before the next frame', async (change) => {
  const request = jest.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(73)
  const cancel = jest.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {})
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await fireEvent.press(view.getByTestId('document-mode-preview'))
  await fireEvent.press(view.getByTestId('document-mode-edit'))
  expect(request).toHaveBeenCalledTimes(1)
  if (change === 'route') {
    delete mockRoute.id
    await view.rerender(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
    expect(view.getByTestId('document-body').props.value).toBe('')
  } else await view.unmount()
  expect(cancel).toHaveBeenCalledWith(73)
  expect(f.save).not.toHaveBeenCalled()
  expect(f.port.propose).not.toHaveBeenCalled()
})

it('does not restore the editor keyboard or selection when a source route covers it before the next frame', async () => {
  const request = jest.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(73)
  const { repository } = fixture()
  const editor = await renderHook(() => useDocumentEditorController(repository))
  const input = { focus: jest.fn(), blur: jest.fn(), setSelection: jest.fn() }
  editor.result.current.bodyInput.current = input as unknown as typeof editor.result.current.bodyInput.current
  editor.result.current.bodySelection.current = { start: 2, end: 6 }

  const returnToWriting = async () => {
    await act(async () => editor.result.current.changePreview(true))
    await act(async () => editor.result.current.changePreview(false))
  }
  await returnToWriting()
  expect(request).toHaveBeenCalledTimes(1)
  mockEditorFocused = false
  await act(async () => request.mock.lastCall![0](0))
  expect(input.focus).not.toHaveBeenCalled()
  expect(input.setSelection).not.toHaveBeenCalled()

  mockEditorFocused = true
  await returnToWriting()
  expect(request).toHaveBeenCalledTimes(2)
  await act(async () => request.mock.lastCall![0](0))
  expect(input.focus).toHaveBeenCalledTimes(1)
  expect(input.setSelection).toHaveBeenCalledWith(2, 6)
})

it('marks writing focus without changing the writing surface geometry', async () => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const frame = view.getByTestId('document-writing-frame')
  const { StyleSheet } = require('react-native')
  const idle = StyleSheet.flatten(frame.props.style)
  await fireEvent(view.getByTestId('document-body'), 'focus')
  const focused = StyleSheet.flatten(frame.props.style)
  expect(focused.borderColor).not.toBe(idle.borderColor)
  expect(focused.borderWidth).toBe(idle.borderWidth)
  expect(focused.padding).toBe(idle.padding)
  await fireEvent(view.getByTestId('document-body'), 'blur')
  expect(view.getByTestId('document-writing-frame')).toHaveStyle({ borderColor: idle.borderColor })
})

it('keeps the writing tree while switching between wide and large-text layouts', async () => {
  const dimensions = jest.spyOn(Dimensions, 'get')
  dimensions.mockReturnValue({ width: 1280, height: 900, fontScale: 1, scale: 1 })
  const f = fixture()
  const page = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(page())
  const body = view.getByTestId('document-body')
  const title = view.getByTestId('document-title')
  const toolbar = view.getByTestId('document-editor-toolbar')
  await fireEvent.changeText(body, 'A wide draft.')
  expect(view.getByTestId('document-workspace')).toHaveStyle({ flexDirection: 'column' })
  await fireEvent.press(view.getByTestId('document-origin-toggle'))
  expect(view.getByTestId('document-workspace')).toHaveStyle({ flexDirection: 'row' })
  expect(view.getByTestId('document-body')).toBe(body)
  dimensions.mockReturnValue({ width: 1280, height: 900, fontScale: 1.6, scale: 1 })
  await view.rerender(page())
  expect(view.getByTestId('document-workspace')).toHaveStyle({ flexDirection: 'column' })
  expect(view.getByTestId('document-body')).toBe(body)
  expect(view.getByTestId('document-title')).toBe(title)
  expect(view.getByTestId('document-editor-toolbar')).toBe(toolbar)
  expect(body.props.value).toBe('A wide draft.')
  expect(f.save).not.toHaveBeenCalled()
})

it('keeps storage explanations behind an explicit disclosure rather than the writing flow', async () => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const body = view.getByTestId('document-body')
  expect(view.queryByText('documents.retentionNotice')).toBeNull()
  await fireEvent.press(view.getByTestId('document-storage-toggle'))
  expect(view.getByText('documents.retentionNotice')).toBeTruthy()
  expect(view.getByTestId('document-body')).toBe(body)
  expect(f.save).not.toHaveBeenCalled()
})

it('returns to the existing caller rather than replacing its route with a new library', async () => {
  jest.mocked(router.canGoBack).mockReturnValue(true)
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await fireEvent.press(view.getByTestId('document-back'))
  expect(router.back).toHaveBeenCalledTimes(1)
  expect(router.replace).not.toHaveBeenCalled()
  expect(f.save).not.toHaveBeenCalled()
})

it('uses the explicit source conversation when a document opened from an answer has no back stack', async () => {
  mockRoute.conversationId = 'origin-chat'; mockRoute.messageId = 'answer'
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await fireEvent.press(view.getByTestId('document-back'))
  expect(router.replace).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'origin-chat', messageId: 'answer' } })
  expect(f.save).not.toHaveBeenCalled()
})

it('opens the exact captured answer from a saved document without changing the draft or its origin', async () => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await fireEvent.press(view.getByTestId('document-origin-toggle'))
  await fireEvent.press(view.getByRole('button', { name: 'documents.openChat' }))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'chat', messageId: 'answer', returnTo: 'documents' } })
  expect(f.save).not.toHaveBeenCalled()
  expect(f.durable().origin?.messageStatus).toBe('cancelled')
})

it('announces an iOS save once after it succeeds, without announcing document load or a failed attempt', async () => {
  const announce = mockIosAnnouncements()
  const f = fixture()
  const pending = deferred<SavedDocument>()
  f.save.mockRejectedValueOnce(new Error('Synthetic write failure')).mockReturnValueOnce(pending.promise)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
  expect(announce).not.toHaveBeenCalled()

  await fireEvent.changeText(view.getByTestId('document-body'), 'New saved body')
  await fireEvent.press(view.getByTestId('document-save-action'))
  expect(view.getByText('documents.saveFailed')).toBeTruthy()
  expect(announce).not.toHaveBeenCalled()

  await fireEvent.press(view.getByTestId('document-save-action'))
  expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saving')
  expect(announce).not.toHaveBeenCalled()
  await act(async () => pending.resolve({ ...f.durable(), revision: 'r2', body: 'New saved body' }))
  expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
  expect(announce.mock.calls).toEqual([['documents.saved', { queue: true }]])
})

it('finishes an existing save in the covered editor without changing the source chat route', async () => {
  const announce = mockIosAnnouncements()
  const f = fixture()
  const pending = deferred<SavedDocument>()
  f.save.mockReturnValueOnce(pending.promise)
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  await fireEvent.changeText(view.getByTestId('document-body'), 'Keep this while visiting the source')
  await fireEvent.press(view.getByTestId('document-save-action'))
  expect(f.save).toHaveBeenCalledWith('saved', 'r1', expect.objectContaining({ body: 'Keep this while visiting the source' }))
  await fireEvent.press(view.getByTestId('document-origin-toggle'))
  await fireEvent.press(view.getByRole('button', { name: 'documents.openChat' }))
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: { id: 'chat', messageId: 'answer', returnTo: 'documents' } })
  mockEditorFocused = false
  await view.rerender(element())

  await act(async () => pending.resolve({ ...f.durable(), revision: 'r2', body: 'Keep this while visiting the source' }))
  expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
  expect(view.getByTestId('document-body')).toHaveProp('value', 'Keep this while visiting the source')
  expect(view.queryByRole('alert')).toBeNull()
  expect(router.setParams).not.toHaveBeenCalled()
  expect(mockSetEditorParams).not.toHaveBeenCalled()
  expect(router.replace).not.toHaveBeenCalled()
  expect(router.push).toHaveBeenCalledTimes(1)
  expect(announce).not.toHaveBeenCalled()

  mockEditorFocused = true
  await view.rerender(element())
  expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
  expect(announce).not.toHaveBeenCalled()
  await view.unmount()
})

it.each((['save existing', 'save new', 'save copy', 'reload'] as const).flatMap(command =>
  (['before focus cleanup', 'after focus cleanup'] as const).map(timing => [command, timing] as const),
))('ignores a retained %s document command while the editor is covered %s', async (command, timing) => {
  if (command === 'save new') delete mockRoute.id
  const f = fixture(), recovery = enableRecovery(f)
  f.create.mockImplementation(async draft => parseSavedDocument({ ...f.durable(), ...draft, id: 'created' }))
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  try {
    const body = view.getByTestId('document-body')
    await fireEvent.changeText(body, 'Writing to retain while visiting another page')
    if (command === 'save copy' || command === 'reload') {
      f.save.mockRejectedValueOnce(new Error('Synthetic save failure'))
      await fireEvent.press(view.getByTestId('document-save-action'))
      expect(view.getByRole('alert')).toHaveTextContent('documents.saveFailed')
    }
    if (command === 'reload') {
      await fireEvent.changeText(body, f.durable().body)
      f.replace()
    }
    const button = () => command === 'save copy' ? view.getByRole('button', { name: 'documents.saveCopy' })
      : command === 'reload' ? view.getByRole('button', { name: 'documents.reload' })
        : view.getByTestId('document-save-action')
    const earlier = retainedPress(button())
    const before = { reads: f.get.mock.calls.length, saves: f.save.mock.calls.length, creates: f.create.mock.calls.length, writes: recovery.write.mock.calls.length }
    const retainedBody = body.props.value
    const retainedRecovery = (await recovery.read()).content

    mockEditorFocused = false
    if (timing === 'after focus cleanup') await view.rerender(element())
    await act(async () => earlier())
    expect({ reads: f.get.mock.calls.length, saves: f.save.mock.calls.length, creates: f.create.mock.calls.length, writes: recovery.write.mock.calls.length }).toEqual(before)
    expect(body).toHaveProp('value', retainedBody)
    expect((await recovery.read()).content).toEqual(retainedRecovery)
    expect(mockSetEditorParams).not.toHaveBeenCalled()
    expect(mockConfirm).not.toHaveBeenCalled()

    mockEditorFocused = true
    await view.rerender(element())
    await fireEvent.press(button())
    if (command === 'save existing') expect(f.save).toHaveBeenCalledTimes(before.saves + 1)
    else if (command === 'reload') {
      expect(f.get).toHaveBeenCalledTimes(before.reads + 1)
      expect(body).toHaveProp('value', 'Newer durable body')
    } else expect(f.create).toHaveBeenCalledTimes(before.creates + 1)
    expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
  } finally { await view.unmount() }
})

it.each(['succeeds', 'fails'] as const)('finishes an already-started reload that %s after the editor is covered', async outcome => {
  const f = fixture(), recovery = enableRecovery(f)
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  const pending = deferred<SavedDocument>()
  let reloading: Promise<void> | undefined
  try {
    await act(() => view.result.current.editDraft({ body: 'Writing reviewed before reloading' }))
    f.get.mockReturnValueOnce(pending.promise)
    await act(() => { reloading = view.result.current.reload() })
    expect(view.result.current.operation).toBe('reload')
    mockEditorFocused = false
    await view.rerender({})
    await act(async () => {
      if (outcome === 'succeeds') pending.resolve({ ...f.durable(), revision: 'r2', body: 'Reloaded document' })
      else pending.reject(new Error('Synthetic reload failure'))
      await reloading
    })
    expect(view.result.current.operation).toBeNull()
    if (outcome === 'succeeds') {
      expect(view.result.current.draft?.body).toBe('Reloaded document')
      expect(view.result.current.dirty).toBe(false)
      expect((await recovery.read()).content).toBeNull()
    } else {
      expect(view.result.current.draft?.body).toBe('Writing reviewed before reloading')
      expect(view.result.current.error).toBe('loadFailed')
      expect((await recovery.read()).content?.draft.body).toBe('Writing reviewed before reloading')
    }
    expect(router.replace).not.toHaveBeenCalled()
    expect(mockEditorNavigation.dispatch).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('downloads only the visible Web draft as Markdown after clipboard denial and allows a failed dispatch to be retried', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const { restore } = installTestBrowser()
  const f = fixture()
  f.durable().reviewContext = { title: 'Earlier title', body: 'Earlier body', acceptedAt: 1, sources: [f.source] }
  const download = jest.fn().mockImplementationOnce(() => { throw new Error('No download support') })
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} downloadMarkdown={download} />)
  try {
    const button = view.getByTestId('document-download')
    const body = '  # 修訂案\n\n**résumé**  \n後記\n'
    await fireEvent.changeText(view.getByTestId('document-body'), '')
    expect(button).toBeDisabled()
    await fireEvent.changeText(view.getByTestId('document-title'), ' 新稿 / 共有.MD ')
    await fireEvent.changeText(view.getByTestId('document-body'), body)
    jest.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error('Clipboard unavailable'))
    await fireEvent.press(view.getByTestId('document-copy'))
    expect(view.getByText('chat.clipboardUnavailable')).toBeTruthy()
    await fireEvent.press(view.getByTestId('document-mode-preview'))
    expect(download).not.toHaveBeenCalled()
    await fireEvent.press(button)
    expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'messageBubble.multiSelectExportFailed' }))
    expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.unsaved')
    await fireEvent.press(button)
    expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'messageBubble.multiSelectExportDownloadPrepared' }))
    expect(download.mock.calls).toEqual([[body, '新稿-共有.md'], [body, '新稿-共有.md']])
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
    expect(view.getByTestId('document-body', { includeHiddenElements: true })).toHaveProp('value', body)
    expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.unsaved')
    expect(f.save).not.toHaveBeenCalled()
    expect(f.create).not.toHaveBeenCalled()
    expect(f.port.readSource).not.toHaveBeenCalled()
    expect(f.port.propose).not.toHaveBeenCalled()
  } finally { await view.unmount(); restore() }
})

it('downloads the latest Markdown synchronously during a pending copy and rejects empty, covered or replaced drafts', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const { restore } = installTestBrowser()
  const f = fixture(), download = jest.fn(), pending = deferred<boolean>()
  jest.mocked(Clipboard.setStringAsync).mockReset().mockReturnValueOnce(pending.promise)
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  const original = view.result.current
  let copy: Promise<void> | undefined
  try {
    await act(() => { copy = original.copyText() })
    expect(view.result.current.copyFeedback.phase).toBe('pending')
    await act(() => {
      original.editDraft({ title: 'Draft.md', body: '  final  \r\n' })
      original.downloadText(download)
      expect(download.mock.calls).toEqual([['  final  \r\n', 'Draft.md']])
      original.editDraft({ body: '' })
      original.downloadText(download)
    })
    await act(() => original.editDraft({ body: 'Not for export' }))
    mockEditorFocused = false
    original.downloadText(download)
    mockEditorFocused = true
    mockRoute.id = 'second'
    f.get.mockResolvedValueOnce({ ...f.durable(), id: 'second', body: 'Other document' })
    await view.rerender(undefined)
    expect(view.result.current.draft?.body).toBe('Other document')
    original.downloadText(download)
    expect(download).toHaveBeenCalledTimes(1)
    expect(mockToast).toHaveBeenCalledTimes(1)
    expect(f.save).not.toHaveBeenCalled()
  } finally {
    await act(async () => { pending.resolve(true); await copy })
    await view.unmount()
    restore()
  }
})

it('does not offer a browser Markdown download on Android', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} downloadMarkdown={jest.fn()} />)
  expect(view.getByTestId('document-copy')).toBeEnabled()
  expect(view.queryByTestId('document-download')).toBeNull()
})

it.each(['android', 'ios'] as const)('shares only the requested %s draft as Markdown and permits retry without claiming a save', async platform => {
  jest.replaceProperty(Platform, 'OS', platform)
  const f = fixture(), pending = deferred<void>()
  f.durable().reviewContext = { title: 'Earlier title', body: 'Earlier body', acceptedAt: 1, sources: [f.source] }
  const share = jest.fn().mockRejectedValueOnce(new Error('Sharing unavailable')).mockReturnValueOnce(pending.promise)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} shareMarkdown={share} />)
  try {
    const button = view.getByTestId('document-share')
    expect(view.queryByTestId('document-download')).toBeNull()
    await fireEvent.changeText(view.getByTestId('document-body'), '')
    expect(button).toBeDisabled()
    const body = '  # 修訂案\r\n\r\n**résumé** 🏝️  \r\n後記\n'
    await fireEvent.changeText(view.getByTestId('document-title'), ' 新稿 / 共有.MD ')
    await fireEvent.changeText(view.getByTestId('document-body'), body)
    await fireEvent.press(button)
    expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'messageBubble.multiSelectExportFailed' }))
    expect(button).toBeEnabled()
    const press = retainedPress(button)
    await act(() => { press(); press() })
    expect(share).toHaveBeenCalledTimes(2)
    expect(share.mock.calls.map(([text, filename]) => [text, filename])).toEqual([[body, '新稿-共有.md'], [body, '新稿-共有.md']])
    expect(share.mock.lastCall?.[2].signal.aborted).toBe(false)
    expect(button).toBeDisabled()
    await fireEvent.changeText(view.getByTestId('document-body'), 'Further unsaved writing')
    await act(async () => { pending.resolve(); await pending.promise })
    expect(button).toBeEnabled()
    expect(mockToast).toHaveBeenCalledTimes(1)
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Further unsaved writing')
    expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.unsaved')
    expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
    expect(f.save).not.toHaveBeenCalled()
    expect(f.create).not.toHaveBeenCalled()
    expect(f.port.readSource).not.toHaveBeenCalled()
    expect(f.port.propose).not.toHaveBeenCalled()
  } finally { pending.resolve(); await view.unmount() }
})

it.each(['blur', 'route', 'background', 'unmount'] as const)('cancels pending Markdown preparation on %s and ignores its late failure', async exit => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const f = fixture(), pending = deferred<void>()
  let change!: (state: AppStateStatus) => void
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => { change = listener; return { remove: jest.fn() } })
  const share = jest.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined)
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  const original = view.result.current
  let request: Promise<void> | undefined
  try {
    await act(() => { request = original.shareText(share) })
    const signal = share.mock.calls[0][2].signal as AbortSignal
    expect(signal.aborted).toBe(false)
    expect(view.result.current.sharing).toBe(true)
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    if (exit === 'unmount') await view.unmount()
    else if (exit === 'background') await act(() => change('background'))
    else {
      if (exit === 'blur') mockEditorFocused = false
      else {
        mockRoute.id = 'other'
        f.get.mockResolvedValueOnce({ ...f.durable(), id: 'other', title: 'Another document', body: 'Other body' })
      }
      await view.rerender(undefined)
    }
    expect(signal.aborted).toBe(true)
    if (exit !== 'unmount') {
      await act(() => view.result.current.shareText(share))
      expect(share).toHaveBeenCalledTimes(1)
    }
    await act(async () => { pending.reject(new Error('Late preparation failure')); await request })
    expect(mockToast).not.toHaveBeenCalled()
    if (exit !== 'unmount') {
      if (exit === 'blur') { mockEditorFocused = true; await view.rerender(undefined) }
      expect(view.result.current.sharing).toBe(false)
      expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
      await act(() => view.result.current.shareText(share))
      expect(share).toHaveBeenCalledTimes(2)
      expect(share.mock.lastCall?.slice(0, 2)).toEqual(exit === 'route' ? ['Other body', 'Another-document.md'] : ['Before body', 'Report.md'])
      expect(share.mock.lastCall?.[2].signal.aborted).toBe(false)
      if (exit === 'route') {
        await act(() => original.shareText(share))
        expect(share).toHaveBeenCalledTimes(2)
      }
    }
    expect(f.save).not.toHaveBeenCalled()
    expect(f.create).not.toHaveBeenCalled()
  } finally {
    pending.resolve()
    await request
    if (exit !== 'unmount') await view.unmount()
  }
})

it.each(['success', 'false', 'reject'] as const)('confirms only a real document-copy outcome: %s', async outcome => {
  if (outcome === 'reject') jest.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error('Clipboard unavailable'))
  else jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(outcome === 'success')
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await fireEvent.changeText(view.getByTestId('document-body'), 'Draft to copy, not save.')
  await fireEvent.press(view.getByRole('button', { name: 'documents.copyText' }))
  expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith('Draft to copy, not save.')
  expect(view.getByTestId('document-body').props.value).toBe('Draft to copy, not save.')
  expect(f.save).not.toHaveBeenCalled()
  if (outcome === 'success') {
    expect(view.queryByTestId('document-copy-announcement')).toBeNull()
    expect(view.getByRole('button', { name: 'documents.copyText. common.copied' })).toBeTruthy()
    expect(view.queryByTestId('document-copy-feedback')).toBeNull()
  }
  else {
    expect(view.getByTestId('document-copy-status').props.accessibilityLabel).toBeUndefined()
    expect(view.getByText('chat.clipboardUnavailable')).toBeTruthy()
  }
})

it.each([
  ['android', 'Most recent body.\n'], ['android', ''],
  ['web', 'Most recent body.\n'], ['web', ''],
] as const)('copies only the latest %s draft when Copy runs before the edit renders (%p)', async (platform, body) => {
  jest.replaceProperty(Platform, 'OS', platform)
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  if (platform === 'web') Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() })
  const pending = deferred<boolean>()
  const write = jest.mocked(Clipboard.setStringAsync).mockImplementation(() => pending.promise)
  const f = fixture()
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  try {
    const editor = view.result.current
    expect(editor.draft?.body).toBe('Before body')
    let copy: Promise<void> | undefined
    await act(() => {
      editor.editDraft({ body })
      copy = editor.copyText()
    })
    const phaseBeforeResult = view.result.current.copyFeedback.phase
    await act(async () => { pending.resolve(true); await copy })

    expect(write.mock.calls).toEqual(body ? [[body]] : [])
    expect(phaseBeforeResult).toBe(body ? 'pending' : 'idle')
    expect(view.result.current.copyFeedback.phase).toBe(body ? 'success' : 'idle')
    expect(view.result.current.draft?.body).toBe(body)
    expect(f.save).not.toHaveBeenCalled()
    expect(f.durable().body).toBe('Before body')
  } finally {
    pending.resolve(true)
    await view.unmount()
    write.mockReset()
    if (platform === 'web') {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
      else Reflect.deleteProperty(globalThis, 'window')
    }
  }
})

it.each((['android', 'ios'] as const).flatMap(platform =>
  (['success', 'failure'] as const).flatMap(outcome =>
    (['covered', 'returned'] as const).map(visibility => [platform, outcome, visibility] as const)
  )
))('native document copy on %s discards late %s feedback after %s navigation', async (platform, outcome, visibility) => {
  jest.replaceProperty(Platform, 'OS', platform)
  const pending = deferred<void>()
  const write = jest.mocked(Clipboard.setStringAsync).mockReset()
    .mockImplementationOnce(async () => { await pending.promise; return true })
    .mockResolvedValueOnce(true)
  const f = fixture()
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  const current = () => view.result.current
  let first: Promise<void> | undefined
  try {
    await act(() => { first = current().copyText() })
    expect(write.mock.calls).toEqual([['Before body']])
    mockEditorFocused = false
    await view.rerender(undefined)
    if (visibility === 'returned') {
      mockEditorFocused = true
      await view.rerender(undefined)
      await act(async () => current().copyText())
      expect(write.mock.calls).toEqual([['Before body']])
    }
    await act(async () => {
      if (outcome === 'failure') pending.reject(new Error('Synthetic clipboard failure'))
      else pending.resolve()
      await first
    })
    if (visibility === 'covered') {
      mockEditorFocused = true
      await view.rerender(undefined)
    }
    expect(current().copyFeedback.phase).toBe('idle')
    await act(async () => current().copyText())
    expect(write.mock.calls).toEqual([['Before body'], ['Before body']])
    expect(current().copyFeedback.phase).toBe('success')
    expect(f.save).not.toHaveBeenCalled()
  } finally {
    await act(async () => { pending.resolve(); await first })
    await view.unmount()
    write.mockReset()
  }
})

it.each(['edit', 'same-text route change', 'remount', 'retained navigation'] as const)('prevents a pending Web copy from overlapping another copy after %s', async change => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() })
  const pending = deferred<void>()
  let clipboard = ''
  const write = jest.mocked(Clipboard.setStringAsync)
    .mockImplementationOnce(async text => { await pending.promise; clipboard = text; return true })
    .mockImplementationOnce(async text => { clipboard = text; return true })
  const f = fixture()
  const renderEditor = () => renderHook(() => useDocumentEditorController(f.repository))
  let view = await renderEditor()
  const current = () => view.result.current
  let first: Promise<void> | undefined
  try {
    await act(() => { first = current().copyText() })
    expect(write.mock.calls).toEqual([['Before body']])

    if (change === 'retained navigation') {
      mockEditorFocused = false
      await view.rerender(undefined)
      mockEditorFocused = true
      await view.rerender(undefined)
    } else if (change !== 'edit') {
      const next = { ...f.durable(), id: 'second-document' }
      mockRoute.id = next.id
      f.get.mockResolvedValueOnce(next)
      if (change === 'remount') {
        await view.unmount()
        view = await renderEditor()
      } else await view.rerender(undefined)
      expect(current().saved).toMatchObject({ id: next.id, body: next.body })
    }
    const edit = () => act(() => current().editDraft({ body: 'After body' }))
    if (change === 'edit' || change === 'remount') await edit()

    const phaseWhilePending = current().copyFeedback.phase
    let second: Promise<void> | undefined
    await act(() => { second = current().copyText() })
    const clipboardBeforeSettling = clipboard
    const rejected = change === 'retained navigation'
    await act(async () => {
      if (rejected) pending.reject(new Error('Synthetic clipboard denial'))
      else pending.resolve()
      await Promise.all([first, second])
    })

    expect({ phaseWhilePending, calls: write.mock.calls, clipboardBeforeSettling, clipboard, phase: current().copyFeedback.phase }).toEqual({
      phaseWhilePending: 'pending', calls: [['Before body']], clipboardBeforeSettling: '', clipboard: rejected ? '' : 'Before body', phase: 'idle',
    })
    if (change !== 'edit' && change !== 'remount') await edit()
    await act(async () => current().copyText())
    expect(write.mock.calls).toEqual([['Before body'], ['After body']])
    expect(clipboard).toBe('After body')
    expect(current().copyFeedback.phase).toBe('success')
    expect(f.save).not.toHaveBeenCalled()
  } finally {
    await act(async () => { pending.resolve(); await first })
    await view.unmount()
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

it('compares the saved title and body with the current draft on demand and advances the baseline only after save', async () => {
  mockDocumentLanguage = 'zh-CN'
  const f = fixture()
  const body = '预算：10 万\n---\n日期：周三'
  const draft = '预算：15 万\n---\n日期：周五'
  f.get.mockResolvedValueOnce({ ...f.durable(), origin: undefined, title: '报告 A', body })
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const press = (id: string) => fireEvent.press(view.getByTestId(id))
  const change = () => ['before', 'proposed'].map(side => view.getByTestId('document-change-' + side).props.children)
  try {
    await press('document-storage-toggle')
    expect(view.queryByTestId('document-compare')).toBeNull()
    await fireEvent.changeText(view.getByTestId('document-title'), '报告 B')
    const toggle = view.getByRole('button', { name: 'common.saved → documents.unsaved' })
    expect(toggle.props.accessibilityState.expanded).toBe(false)
    await fireEvent.press(toggle)
    expect(change()).toEqual(['A', 'B'])
    expect(view.getByText('− common.saved · documents.documentTitle')).toBeVisible()
    expect(view.getByText('+ documents.unsaved · documents.documentTitle')).toBeVisible()
    expect(view.getByText('documents.updated: ' + new Date(10).toLocaleString('zh-CN'))).toBeVisible()
    await fireEvent.changeText(view.getByTestId('document-body'), draft)
    expect(view.queryByTestId('document-changes')).toBeNull()
    await press('document-compare')
    expect(view.getByText('1 / 3')).toBeVisible()
    await fireEvent.press(view.getByRole('button', { name: 'routing.next' }))
    expect(change()).toEqual(['0', '5'])
    expect(view.getByText('− common.saved · documents.body')).toBeVisible()
    expect(view.getByText('+ documents.unsaved · documents.body')).toBeVisible()
    await fireEvent.press(view.getByRole('button', { name: 'routing.next' }))
    expect(change()).toEqual(['三', '五'])
    await press('document-context-close')
    expect(view.queryByTestId('document-compare', { includeHiddenElements: true })).toBeNull()
    await press('document-storage-toggle')
    expect(view.queryByTestId('document-changes')).toBeNull()
    expect(f.get).toHaveBeenCalledTimes(1)
    expect(f.port.readSource).not.toHaveBeenCalled()
    expect(f.port.propose).not.toHaveBeenCalled()
    expect(f.save).not.toHaveBeenCalled()
    await press('document-save-action')
    expect(f.durable()).toMatchObject({ title: '报告 B', body: draft })
    expect(view.queryByTestId('document-compare')).toBeNull()
    await fireEvent.changeText(view.getByTestId('document-title'), '报告 C')
    await press('document-compare')
    expect(change()).toEqual(['B', 'C'])
  } finally { await view.unmount() }
})

it.each(['conflict', 'failure'])('keeps the saved comparison tied to the loaded document after a save %s', async kind => {
  const f = fixture()
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  try {
    await fireEvent.changeText(view.getByTestId('document-body'), 'After body')
    f.replace()
    f.save.mockRejectedValueOnce(kind === 'conflict' ? new DocumentConflictError() : Error('Write failed'))
    await fireEvent.press(view.getByTestId('document-save-action'))
    expect(view.getByRole('alert')).toHaveTextContent(kind === 'conflict' ? 'documents.conflict' : 'documents.saveFailed')
    await fireEvent.press(view.getByTestId('document-storage-toggle'))
    await fireEvent.press(view.getByTestId('document-compare'))
    expect(view.getByTestId('document-change-before').props.children).toBe('Before')
    expect(view.getByTestId('document-change-proposed').props.children).toBe('After')
    expect(f.get).toHaveBeenCalledTimes(1)
    expect(f.save).toHaveBeenCalledTimes(1)
    expect(f.durable().body).toBe('Newer durable body')
    delete mockRoute.id
    await view.rerender(element())
    await fireEvent.changeText(view.getByTestId('document-body'), 'New draft')
    await fireEvent.press(view.getByTestId('document-storage-toggle'))
    expect(view.getByTestId('document-storage-toggle').props.accessibilityState.expanded).toBe(true)
    expect(view.queryByTestId('document-compare', { includeHiddenElements: true })).toBeNull()
    expect(view.queryByTestId('document-changes', { includeHiddenElements: true })).toBeNull()
    expect(f.create).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('compares a captured answer and a retained review independently without fetching, sending or saving', async () => {
  const f = fixture()
  const originalText = 'Cost: 10\n---\nDay: Sunday'
  const reviewed = 'Cost: 12\n---\nDay: Monday'
  const body = 'Cost: 14\n---\nDay: Friday'
  const reviewContext = { title: 'Report A', body: reviewed, acceptedAt: 10, sources: [f.source] }
  const record = { ...f.durable(), title: 'Report B', body, origin: { ...f.durable().origin!, originalText }, reviewContext }
  f.get.mockResolvedValueOnce(record)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const press = (id: string) => fireEvent.press(view.getByTestId(id))
  const next = () => fireEvent.press(view.getByRole('button', { name: 'routing.next' }))
  const change = () => ['before', 'proposed'].map(side => view.getByTestId('document-change-' + side).props.children)
  try {
    expect(view.queryByTestId('document-origin', { includeHiddenElements: true })).toBeNull()
    await press('document-origin-toggle')
    expect(view.queryByTestId('document-changes')).toBeNull()
    await press('document-compare')
    expect(view.getByText('1 / 2')).toBeVisible()
    expect(change()).toEqual(['0', '4'])
    expect(view.getByText('− documents.originTitle')).toBeVisible()
    expect(view.getByText('+ documents.body')).toBeVisible()
    await next()
    expect(change()).toEqual(['Sun', 'Fri'])
    await press('document-review-toggle')
    expect(view.getByTestId('document-compare').props.accessibilityState.expanded).toBe(false)
    await press('document-compare')
    expect(view.getByText('1 / 3')).toBeVisible()
    expect(change()).toEqual(['A', 'B'])
    expect(view.getByText('+ documents.documentTitle')).toBeVisible()
    await next()
    expect(change()).toEqual(['2', '4'])
    expect(view.getByText('− documents.review.title')).toBeVisible()
    expect(view.getByTestId('document-review-body').props.children).toBe(reviewed)
    expect(view.getByTestId('document-review-source-0').props.children).toBe(f.source.text)
    await press('document-context-close')
    await press('document-review-toggle')
    expect(view.queryByTestId('document-changes')).toBeNull()
    expect(view.getByTestId('document-body')).toHaveProp('value', body)
    expect(f.port.readSource).not.toHaveBeenCalled()
    expect(f.port.propose).not.toHaveBeenCalled()
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('restores the retained review into an unsaved draft, preserves evidence and allows undo before saving', async () => {
  const f = fixture()
  const review = { acceptedAt: 10, title: 'Report A', body: '改訂 A 📝  \n\n末尾\n',
    sources: [{ ...f.source, citationId: 'second', documentId: 'other', text: 'Second citation, selected first' }, f.source] }
  f.durable().reviewContext = review
  const original = JSON.parse(JSON.stringify(f.durable()))
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  try {
    const title = view.getByTestId('document-title'), body = view.getByTestId('document-body')
    const manual = 'Unpublished B  \n'
    await fireEvent.changeText(title, 'Report B')
    await fireEvent.changeText(body, manual)
    await fireEvent.press(view.getByTestId('document-origin-toggle'))
    expect(view.queryByRole('button', { name: 'messageFocus.useVersion' })).toBeNull()
    await fireEvent.press(view.getByTestId('document-review-toggle'))
    await fireEvent.press(view.getByTestId('document-compare'))
    const useReview = () => view.getByRole('button', { name: 'messageFocus.useVersion' })
    const oldAction = retainedPress(useReview())
    await fireEvent.press(useReview())
    expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'documents.revision.accept',
      message: expect.stringMatching(/documents[.]documentTitle.*documents[.]body/), cancelLabel: 'common.cancel' }))
    expect(title).toHaveProp('value', review.title)
    expect(body).toHaveProp('value', review.body)
    expect(view.queryByTestId('document-compare')).toBeNull()
    expect(view.queryByRole('button', { name: 'messageFocus.useVersion' })).toBeNull()
    expect(view.getByText('documents.review.matches')).toBeVisible()
    expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.unsaved')
    await fireEvent.press(view.getByTestId('document-undo-revision'))
    expect(title).toHaveProp('value', 'Report B')
    expect(body).toHaveProp('value', manual)
    await act(async () => oldAction())
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    await fireEvent.press(useReview())
    expect(f.durable()).toEqual(original)
    expect(f.get).toHaveBeenCalledTimes(1)
    expect(f.port.propose).not.toHaveBeenCalled()
    expect(f.port.readSource).not.toHaveBeenCalled()
    expect(f.save).not.toHaveBeenCalled()
    expect(f.create).not.toHaveBeenCalled()
    await fireEvent.press(view.getByTestId('document-save-action'))
    expect(f.save).toHaveBeenCalledTimes(1)
    expect(f.durable()).toMatchObject({ title: review.title, body: review.body, origin: original.origin, reviewContext: original.reviewContext })
    expect(view.queryByTestId('document-undo-revision')).toBeNull()
  } finally { await view.unmount() }
  const reopened = await render(element())
  try {
    expect(reopened.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
    expect(reopened.getByTestId('document-title')).toHaveProp('value', review.title)
    expect(reopened.getByTestId('document-body')).toHaveProp('value', review.body)
    await fireEvent.press(reopened.getByTestId('document-review-toggle'))
    expect(reopened.queryByRole('button', { name: 'messageFocus.useVersion' })).toBeNull()
    expect(reopened.getByTestId('document-review-source-0').props.children).toBe(review.sources[0].text)
    expect(reopened.getByTestId('document-review-source-1').props.children).toBe(review.sources[1].text)
  } finally { await reopened.unmount() }
})

it.each(['cancel', 'edit', 'blur', 'switch', 'reopen'] as const)('ignores stale or cancelled retained review confirmation: %s', async scenario => {
  const f = fixture(), confirmed = deferred<boolean>()
  const first = f.durable()
  first.reviewContext = { acceptedAt: 20, title: 'Historical', body: 'Historical body', sources: [f.source] }
  const second = { ...first, id: 'other-document', title: 'Other document', body: 'Other body' }
  f.get.mockImplementation(async id => id === second.id ? second : first)
  mockConfirm.mockReturnValueOnce(confirmed.promise)
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  try {
    await fireEvent.press(view.getByTestId('document-review-toggle'))
    const apply = view.getByRole('button', { name: 'messageFocus.useVersion' })
    await fireEvent.press(apply)
    await fireEvent.press(apply)
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    if (scenario === 'edit') await fireEvent.changeText(view.getByTestId('document-body'), 'Newer input')
    if (scenario === 'blur') {
      mockEditorFocused = false
      await view.rerender(element())
      mockEditorFocused = true
      await view.rerender(element())
    }
    if (scenario === 'reopen') {
      await fireEvent.press(view.getByTestId('document-review-toggle'))
      await fireEvent.press(view.getByTestId('document-review-toggle'))
    }
    if (scenario === 'switch') {
      mockRoute.id = second.id
      await view.rerender(element())
    }
    await act(async () => confirmed.resolve(scenario !== 'cancel'))
    const current = scenario === 'switch' ? second : first
    expect(view.getByTestId('document-title')).toHaveProp('value', current.title)
    expect(view.getByTestId('document-body')).toHaveProp('value', scenario === 'edit' ? 'Newer input' : current.body)
    expect(view.queryByTestId('document-undo-revision')).toBeNull()
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['keyboard', 'assistive click', 'moved focus', 'pointer', 'cancel', 'native'] as const)(
  'hands off retained review confirmation focus only after keyboard restoration: %s', async mode => {
    const native = require('react-native') as typeof import('react-native')
    const platform = jest.replaceProperty(Platform, 'OS', mode === 'native' ? 'android' : 'web')
    const browser = mode === 'native' ? undefined : installTestBrowser()
    const body = {}, dialog = {}, other = {}
    const ownerDocument = { body, activeElement: body }
    const trigger = { ownerDocument, isConnected: true }
    const status = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = status }) }
    const OriginalText = native.Text
    type TextProps = import('react-native').TextProps & { ref?: Ref<import('react-native').Text> }
    function StatusHost({ ref, ...props }: TextProps) {
      useImperativeHandle(ref, () => status as unknown as import('react-native').Text, [])
      return <OriginalText {...props} />
    }
    const host = jest.spyOn(native, 'Text', 'get').mockReturnValue(function FocusHost(props: TextProps) {
      return props.children === 'documents.review.matches' ? <StatusHost {...props} /> : <OriginalText {...props} />
    } as unknown as typeof OriginalText)
    const f = fixture(), confirmed = deferred<boolean>()
    f.durable().reviewContext = { title: 'Earlier title', body: 'Earlier body', acceptedAt: 1, sources: [f.source] }
    mockConfirm.mockImplementationOnce(() => { ownerDocument.activeElement = dialog; return confirmed.promise })
    let view: View | undefined
    try {
      view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
      await fireEvent.press(view.getByTestId('document-review-toggle'))
      ownerDocument.activeElement = trigger
      const nativeEvent = mode === 'pointer' ? { type: 'click', pointerType: 'mouse', detail: 1 }
        : mode === 'assistive click' ? { type: 'click', detail: 0 } : { type: 'keyup' }
      await fireEvent(view.getByRole('button', { name: 'messageFocus.useVersion' }), 'press', { target: trigger, nativeEvent })
      expect(ownerDocument.activeElement).toBe(dialog)
      trigger.isConnected = mode === 'cancel'
      const current = mode === 'moved focus' ? other : mode === 'cancel' ? trigger : body
      ownerDocument.activeElement = current
      await act(async () => confirmed.resolve(mode !== 'cancel'))
      const handoff = mode === 'keyboard' || mode === 'assistive click'
      expect(ownerDocument.activeElement).toBe(handoff ? status : current)
      expect(status.focus).toHaveBeenCalledTimes(handoff ? 1 : 0)
      if (mode === 'cancel') expect(view.getByText('documents.review.changed')).toBeVisible()
      else {
        const result = view.getByText('documents.review.matches')
        expect(result).toHaveProp('accessibilityLiveRegion', 'polite')
        if (mode !== 'native') expect(result).toHaveProp('tabIndex', -1)
      }
    } finally { await view?.unmount(); host.mockRestore(); browser?.restore(); platform.restore() }
  },
)

it('keeps a body-only retained review restoration disabled during save and lets undo return to the saved version', async () => {
  const f = fixture(), saved = deferred<SavedDocument>()
  const review = { title: f.durable().title, body: 'Earlier body', sources: [f.source], acceptedAt: 20 }
  f.durable().reviewContext = review
  f.save.mockReturnValueOnce(saved.promise)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    const body = view.getByTestId('document-body')
    await fireEvent.changeText(body, 'Later body')
    await fireEvent.press(view.getByTestId('document-review-toggle'))
    const useReview = () => view.getByRole('button', { name: 'messageFocus.useVersion' })
    const earlier = retainedPress(useReview())
    await fireEvent.press(view.getByTestId('document-save-action'))
    expect(useReview()).toBeDisabled()
    await act(async () => earlier())
    expect(mockConfirm).not.toHaveBeenCalled()
    await act(async () => saved.resolve({ ...f.durable(), revision: 'r2', body: 'Later body' }))
    expect(useReview()).toBeEnabled()
    await fireEvent.press(useReview())
    expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('documents.body') }))
    expect(mockConfirm).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('documents.documentTitle') }))
    expect(body).toHaveProp('value', review.body)
    await fireEvent.press(view.getByTestId('document-undo-revision'))
    expect(body).toHaveProp('value', 'Later body')
    expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
    expect(f.save).toHaveBeenCalledTimes(1)
  } finally { await view.unmount() }
})

it('keeps a title-only retained review restoration available as a copy on save conflict', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  const review = { title: 'Earlier title', body: f.durable().body, sources: [f.source], acceptedAt: 20 }
  f.durable().reviewContext = review
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await fireEvent.press(view.getByTestId('document-review-toggle'))
    await fireEvent.press(view.getByRole('button', { name: 'messageFocus.useVersion' }))
    expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('documents.documentTitle') }))
    expect(mockConfirm).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('documents.body') }))
    expect(view.getByTestId('document-title')).toHaveProp('value', review.title)
    expect(f.save).not.toHaveBeenCalled()
    expect((await recovery.read()).content?.draft).toMatchObject({ title: review.title, body: review.body, reviewContext: review })
    f.replace()
    f.save.mockRejectedValueOnce(new DocumentConflictError())
    await fireEvent.press(view.getByTestId('document-save-action'))
    expect(f.save).toHaveBeenCalledWith('saved', 'r1', { title: review.title, body: review.body, reviewContext: review }, expect.any(DocumentRecoveryCursor))
    expect(view.getByRole('alert')).toHaveTextContent('documents.conflict')
    expect(f.durable().body).toBe('Newer durable body')
    expect(view.getByTestId('document-body')).toHaveProp('value', review.body)
    expect(view.getByTestId('document-title')).toHaveProp('value', review.title)
    expect(view.getByRole('button', { name: 'documents.saveCopy' })).toBeEnabled()
    expect(f.create).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('closes a snapshot comparison on edit, supports just a renamed title and hides the action for identical versions', async () => {
  const f = fixture()
  const { title, body } = f.durable()
  f.get.mockResolvedValueOnce({ ...f.durable(), reviewContext: { title, body, acceptedAt: 10, sources: [f.source] } })
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await fireEvent.press(view.getByTestId('document-review-toggle'))
    expect(view.queryByTestId('document-compare')).toBeNull()
    const input = view.getByTestId('document-title')
    await fireEvent.changeText(input, title + ' 2')
    await fireEvent.press(view.getByTestId('document-compare'))
    expect(view.getByTestId('document-change-proposed').props.children).toBe(' 2')
    expect(view.queryByTestId('document-change-before')).toBeNull()
    await fireEvent.changeText(input, title + ' 3')
    expect(view.queryByTestId('document-changes')).toBeNull()
    await fireEvent.changeText(input, title + ' 2')
    expect(view.getByTestId('document-compare').props.accessibilityState.expanded).toBe(false)
    await fireEvent.changeText(input, title)
    expect(view.queryByTestId('document-compare')).toBeNull()
    expect(view.getByText('documents.review.matches')).toBeVisible()
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('steps through local revision changes without rewriting, saving or resending either full text', async () => {
  const f = fixture()
  const before = '# 预算\r\n金额：100 元\r\n## 日期\r\n发货：周三\r\n保留的尾注'
  const proposed = before.replace('100', '180').replace('周三', '周五')
  f.get.mockResolvedValueOnce({ ...f.durable(), body: before })
  jest.mocked(f.port.propose).mockResolvedValueOnce(proposed)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    const toggle = view.getByRole('button', { name: 'documents.revision.before → documents.revision.proposed' })
    expect(toggle.props.accessibilityState.expanded).toBe(false)
    await fireEvent.press(toggle)
    expect(toggle.props.accessibilityState.expanded).toBe(true)
    expect(view.getByText('1 / 2')).toBeVisible()
    expect(view.getByRole('button', { name: 'routing.previous' })).toBeDisabled()
    expect(view.getByTestId('document-change-before').props.children).toBe('0')
    expect(view.getByTestId('document-change-proposed').props.children).toBe('8')
    await fireEvent.press(view.getByRole('button', { name: 'routing.next' }))
    expect(view.getByText('2 / 2')).toBeVisible()
    expect(view.getByTestId('document-change-before').props.children).toBe('三')
    expect(view.getByTestId('document-change-proposed').props.children).toBe('五')
    expect(view.getByRole('button', { name: 'routing.next' })).toBeDisabled()
    expect(view.getByTestId('document-revision-before').props.children).toBe(before)
    expect(view.getByTestId('document-revision-proposed').props.children).toBe(proposed)
    expect(view.getByTestId('document-body')).toHaveProp('value', before)
    await fireEvent.press(view.getByRole('button', { name: 'routing.previous' }))
    expect(view.getByText('1 / 2')).toBeVisible()
    await fireEvent.press(toggle)
    expect(view.queryByTestId('document-change-before')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.accept' }))
    expect(view.getByTestId('document-body')).toHaveProp('value', proposed)
    expect(f.port.propose).toHaveBeenCalledTimes(1)
    expect(f.port.readSource).not.toHaveBeenCalled()
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('shows whitespace insertions and deletions, and resets the comparison for each new proposal', async () => {
  const f = fixture()
  const before = 'A \nB\nC'
  const proposed = 'A\nB\nC\u3000'
  f.get.mockResolvedValueOnce({ ...f.durable(), body: before })
  jest.mocked(f.port.propose).mockResolvedValueOnce(proposed).mockResolvedValueOnce('A!\nB\nC?').mockResolvedValueOnce(before)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    const generate = () => fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    await generate()
    await fireEvent.press(view.getByTestId('document-compare'))
    expect(view.getByTestId('document-change-before').props.children).toBe('·')
    expect(view.queryByTestId('document-change-proposed')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'routing.next' }))
    expect(view.getByTestId('document-change-proposed').props.children).toBe('U+3000')
    expect(view.queryByTestId('document-change-before')).toBeNull()
    expect(view.getByTestId('document-revision-proposed').props.children).toBe(proposed)
    await generate()
    expect(view.getByTestId('document-compare').props.accessibilityState.expanded).toBe(false)
    await fireEvent.press(view.getByTestId('document-compare'))
    expect(view.getByText('1 / 2')).toBeVisible()
    expect(view.getByTestId('document-change-proposed').props.children).toBe('!')
    await generate()
    expect(view.queryByTestId('document-compare')).toBeNull()
    expect(view.getByText('chat.workspaceReviewUnitCount')).toBeVisible()
    expect(view.getByTestId('document-body')).toHaveProp('value', before)
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('undoes an accepted revision with its sources and recovers the previous unsaved draft on reopen', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  const previous = { acceptedAt: 30, title: 'Report', body: 'Earlier proposal', sources: [{ ...f.source, text: 'Earlier evidence' }] }
  f.durable().reviewContext = previous
  const manual = 'Unpublished 📝\nHuman edits.  \n'
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  try {
    await fireEvent.changeText(view.getByTestId('document-body'), manual)
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    expect(view.queryByTestId('document-undo-revision')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.acceptWithSources' }))
    expect(view.getByTestId('document-review-source-0').props.children).toBe(f.source.text)
    expect((await recovery.read()).content?.draft.body).toBe('Proposed body')
    await fireEvent.press(view.getByRole('button', { name: 'chat.composerUndo · taskWorkspace.revision' }))
    expect(view.queryByTestId('document-undo-revision')).toBeNull()
    expect(view.getByTestId('document-body')).toHaveProp('value', manual)
    expect(view.getByTestId('document-review-source-0').props.children).toBe('Earlier evidence')
    expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.unsaved')
    expect((await recovery.read()).content?.draft).toMatchObject({ body: manual, reviewContext: previous, origin: f.durable().origin })
    expect(f.port.propose).toHaveBeenCalledTimes(1)
    expect(f.port.readSource).toHaveBeenCalledTimes(1)
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
  const reopened = await render(element())
  try {
    expect(reopened.getByTestId('document-body')).toHaveProp('value', manual)
    expect(reopened.queryByTestId('document-undo-revision')).toBeNull()
  } finally { await reopened.unmount() }
})

it('undoes only the latest accepted revision and rejects stale commands before React renders a new edit', async () => {
  const f = fixture()
  const view = await renderHook(() => useDocumentEditorController(f.repository))
  const accept = async (body: string) => {
    const { draft, saved, acceptRevision } = view.result.current
    if (!draft) throw new Error('Missing draft')
    await act(async () => { expect(await acceptRevision({ draft, saved }, body)).toBe(true) })
  }
  try {
    await accept('First')
    const first = view.result.current.undoRevision
    expect(first).toBeDefined()
    await accept('Second')
    const second = view.result.current.undoRevision
    await act(() => { expect(first?.run()).toBe(false) })
    expect(view.result.current.draft?.body).toBe('Second')
    mockEditorFocused = false
    await act(() => { expect(second?.run()).toBe(false) })
    mockEditorFocused = true
    await act(() => { expect(second?.run()).toBe(true) })
    expect(view.result.current.draft?.body).toBe('First')
    expect(view.result.current.undoRevision).toBeUndefined()
    await accept('Third')
    const third = view.result.current.undoRevision
    await act(() => {
      view.result.current.editDraft({ body: 'New human edit' })
      expect(third?.run()).toBe(false)
    })
    expect(view.result.current.draft?.body).toBe('New human edit')
    expect(view.result.current.undoRevision).toBeUndefined()
  } finally { await view.unmount() }
})

it('keeps undo through repeated input and a failed Save, but blocks it during a write', async () => {
  const f = fixture(), pending = deferred<SavedDocument>()
  f.save.mockReturnValueOnce(pending.promise)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.accept' }))
    const undo = retainedPress(view.getByTestId('document-undo-revision'))
    await fireEvent.changeText(view.getByTestId('document-body'), 'Proposed body')
    await fireEvent.press(view.getByTestId('document-save-action'))
    expect(view.getByTestId('document-undo-revision')).toBeDisabled()
    await act(undo)
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Proposed body')
    await act(async () => pending.reject(new Error('Synthetic write failure')))
    expect(view.getByText('documents.saveFailed')).toBeTruthy()
    await fireEvent.press(view.getByTestId('document-undo-revision'))
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Before body')
    expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
    expect(view.queryByText('documents.saveFailed')).toBeNull()
  } finally { await view.unmount() }
})

it('returns to the clean baseline on undo and never revives an accepted edit after Save', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    const accept = async () => {
      await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
      await fireEvent.press(view.getByRole('button', { name: 'documents.revision.accept' }))
    }
    await accept()
    await fireEvent.press(view.getByTestId('document-undo-revision'))
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Before body')
    expect(view.getByTestId('document-save-action')).toBeDisabled()
    expect((await recovery.read()).content).toBeNull()
    await accept()
    const undo = retainedPress(view.getByTestId('document-undo-revision'))
    await fireEvent.press(view.getByTestId('document-save-action'))
    expect(view.queryByTestId('document-undo-revision')).toBeNull()
    await act(undo)
    expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Proposed body')
    expect(f.save).toHaveBeenCalledTimes(1)
  } finally { await view.unmount() }
})

it('requires explicit generation, review, acceptance and then a separate revision-fenced Save; immutable origin stays cancelled', async () => {
  const f = fixture()
  const originalOrigin = f.durable().origin
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await openRevision(view)
  expect(f.port.propose).not.toHaveBeenCalled()
  expect(f.port.readSource).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  expect(view.getByTestId('document-revision-before').props.children).toBe('Before body')
  expect(view.getByTestId('document-revision-proposed').props.children).toBe('Proposed body')
  expect(view.getByTestId('document-body').props.value).toBe('Before body')
  expect(f.save).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.accept' }))
  expect(view.getByTestId('document-body').props.value).toBe('Proposed body')
  expect(view.getByTestId('document-save-status').props.children).toBe('documents.unsaved')
  expect(f.save).not.toHaveBeenCalled()
  expect(f.durable().body).toBe('Before body')
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  expect(f.save).toHaveBeenCalledWith('saved', 'r1', expect.objectContaining({ body: 'Proposed body' }))
  expect(f.durable().origin).toEqual(originalOrigin)
  expect(f.durable().origin?.messageStatus).toBe('cancelled')
})

it('refreshes revision models on return and keeps the exact selection after reordering', async () => {
  const f = fixture()
  const [selected] = f.port.listTargets()
  const previous = { ...selected, providerId: 'previous', providerName: 'Previous' }
  const replacement = { ...selected, providerId: 'replacement', providerName: 'Replacement' }
  jest.mocked(f.port.listTargets).mockReturnValue([selected, previous])
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  await openRevision(view)

  mockEditorFocused = false
  await view.rerender(element())
  jest.mocked(f.port.listTargets).mockReturnValue([replacement, { ...selected }])
  mockEditorFocused = true
  await view.rerender(element())

  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  expect({
    hasReplacement: !!view.queryByRole('button', { name: 'Replacement · model' }),
    hasPrevious: !!view.queryByRole('button', { name: 'Previous · model' }),
    requests: jest.mocked(f.port.propose).mock.calls.map(([request]) => [request.target, request.instruction]),
  }).toEqual({ hasReplacement: true, hasPrevious: false, requests: [[selected, revisionInstruction]] })
})

it.each(['removed', 'reconfigured'] as const)('requires a new revision model selection when the old target is %s while away', async change => {
  const f = fixture()
  const [selected] = f.port.listTargets()
  const next = { ...selected, destination: 'http://127.0.0.1:18086/v1',
    ...(change === 'removed' ? { providerId: 'replacement', providerName: 'Replacement' } : {}) }
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  await openRevision(view)

  mockEditorFocused = false
  await view.rerender(element())
  jest.mocked(f.port.listTargets).mockReturnValue([next])
  mockEditorFocused = true
  await view.rerender(element())

  const generate = () => view.getByRole('button', { name: 'documents.revision.generate' })
  await fireEvent.press(generate())
  expect(jest.mocked(f.port.propose).mock.calls.map(([request]) => request.target)).toEqual([])
  expect(generate()).toBeDisabled()
  expect(view.getByTestId('document-revision-instruction')).toHaveProp('value', revisionInstruction)

  await fireEvent.press(view.getByRole('button', { name: `${next.providerName} · ${next.model}` }))
  await fireEvent.press(generate())
  expect(f.port.propose).toHaveBeenCalledTimes(1)
  expect(f.port.propose).toHaveBeenCalledWith(expect.objectContaining({ target: next, instruction: revisionInstruction }), expect.any(AbortSignal))
})

it.each(['latest text', 'cleared text'] as const)('uses the current revision instruction when Generate follows %s before rendering', async change => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    const input = view.getByTestId('document-revision-instruction')
    const generate = view.getByRole('button', { name: 'documents.revision.generate' })
    const instruction = change === 'latest text' ? 'Use the latest revision instruction.' : ''
    await act(async () => { input.props.onChangeText(instruction); await fireEvent.press(generate) })
    expect(view.getByTestId('document-revision-instruction')).toHaveProp('value', instruction)
    if (change === 'cleared text') expect(f.port.propose).not.toHaveBeenCalled()
    else expect(f.port.propose).toHaveBeenCalledWith(expect.objectContaining({ instruction }), expect.any(AbortSignal))
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['include', 'exclude'] as const)('uses the current source selection when Generate follows %s before rendering', async change => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    if (change === 'exclude') await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    const toggle = view.getByRole('button', { name: `documents.revision.${change === 'include' ? 'includeSource' : 'excludeSource'}` })
    const generate = view.getByRole('button', { name: 'documents.revision.generate' })
    await act(async () => { await fireEvent.press(toggle); await fireEvent.press(generate) })
    expect(f.port.propose).toHaveBeenCalledWith(expect.objectContaining({ sources: change === 'include' ? [f.source] : [] }), expect.any(AbortSignal))
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('uses the current model selection when Generate follows a model change before rendering', async () => {
  const f = fixture()
  const first = f.port.listTargets()[0]
  const second = { ...first, providerId: 'second', providerName: 'Second', model: 'second-model', upstreamModel: 'second-model' }
  jest.mocked(f.port.listTargets).mockReturnValue([first, second])
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    const select = view.getByRole('button', { name: 'Second · second-model' })
    const generate = view.getByRole('button', { name: 'documents.revision.generate' })
    await act(async () => { await fireEvent.press(select); await fireEvent.press(generate) })
    expect(f.port.propose).toHaveBeenCalledWith(expect.objectContaining({ target: second }), expect.any(AbortSignal))
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['reordered', 'reconfigured'] as const)('does not remap an earlier revision model callback after targets are %s', async change => {
  const f = fixture()
  const first = f.port.listTargets()[0]
  const second = { ...first, providerId: 'second', providerName: 'Second', model: 'second-model', upstreamModel: 'second-model' }
  jest.mocked(f.port.listTargets).mockReturnValue([first, second])
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  try {
    await openRevision(view)
    const chooseSecond = retainedPress(view.getByRole('button', { name: 'Second · second-model' }))
    mockEditorFocused = false
    await view.rerender(element())
    jest.mocked(f.port.listTargets).mockReturnValue([
      { ...second, ...(change === 'reconfigured' ? { destination: 'http://127.0.0.1:18086/v1' } : {}) }, first,
    ])
    mockEditorFocused = true
    await view.rerender(element())
    await act(() => chooseSecond())
    const generate = view.getByRole('button', { name: 'documents.revision.generate' })
    await fireEvent.press(generate)
    if (change === 'reconfigured') {
      expect(generate).toBeDisabled()
      expect(f.port.propose).not.toHaveBeenCalled()
    } else expect(f.port.propose).toHaveBeenCalledWith(expect.objectContaining({ target: second }), expect.any(AbortSignal))
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('ignores an earlier source-inclusion callback after the reviewed source is refreshed', async () => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    const include = retainedPress(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    const updated = { ...f.source, updatedAt: 21, text: 'Updated source not reviewed by the old inclusion action.' }
    jest.mocked(f.port.readSource).mockResolvedValueOnce(updated)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.refreshSource' }))
    await act(() => include())
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    expect(f.port.propose).toHaveBeenCalledWith(expect.objectContaining({ sources: [] }), expect.any(AbortSignal))
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['documents.revision.accept', 'documents.revision.acceptWithSources'])('ignores a retained %s action after a newer proposal replaces it', async acceptAction => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    const earlier = retainedPress(view.getByRole('button', { name: acceptAction }))
    jest.mocked(f.port.propose).mockResolvedValueOnce('Newer explicitly requested proposal.')
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    const reads = f.get.mock.calls.length
    await act(() => earlier())
    expect({
      reads: f.get.mock.calls.length,
      body: view.getByTestId('document-body').props.value,
      proposal: view.queryByTestId('document-revision-proposed')?.props.children ?? null,
    }).toEqual({ reads, body: 'Before body', proposal: 'Newer explicitly requested proposal.' })
    expect(view.queryByTestId('document-review-context')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: acceptAction }))
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Newer explicitly requested proposal.')
    expect(f.get).toHaveBeenCalledTimes(reads + 1)
    if (acceptAction === 'documents.revision.acceptWithSources') {
      expect(view.getByTestId('document-review-body')).toHaveTextContent('Newer explicitly requested proposal.')
      expect(view.getByTestId('document-review-source-0')).toHaveTextContent(f.source.text)
    }
    expect(f.save).not.toHaveBeenCalled()
    expect(f.durable().body).toBe('Before body')
  } finally { await view.unmount() }
})

it.each(['regeneration', 'reopening'] as const)('keeps a new proposal when an old Reject action arrives after %s', async change => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    const earlierReject = retainedPress(view.getByRole('button', { name: 'documents.revision.reject' }))
    if (change === 'reopening') {
      await fireEvent.press(view.getByTestId('document-origin-toggle'))
      await fireEvent.press(view.getByTestId('document-revision-toggle'))
      await fireEvent.press(view.getByRole('button', { name: 'Provider · model' }))
    }
    jest.mocked(f.port.propose).mockResolvedValueOnce('New proposal to review.')
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    expect(view.getByTestId('document-revision-proposed')).toHaveTextContent('New proposal to review.')
    const reads = f.get.mock.calls.length
    await act(() => earlierReject())
    expect(view.queryByTestId('document-revision-proposed')?.props.children ?? null).toBe('New proposal to review.')
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Before body')
    expect(f.get).toHaveBeenCalledTimes(reads)
    expect(f.port.propose).toHaveBeenCalledTimes(2)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.accept' }))
    expect(view.getByTestId('document-body')).toHaveProp('value', 'New proposal to review.')
    expect(f.get).toHaveBeenCalledTimes(reads + 1)
    expect(f.save).not.toHaveBeenCalled()
    expect(f.durable().body).toBe('Before body')
  } finally { await view.unmount() }
})

it.each(['documents.revision.accept', 'documents.revision.acceptWithSources'])('ignores a retained %s action after its proposal is rejected', async acceptAction => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    const earlier = retainedPress(view.getByRole('button', { name: acceptAction }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.reject' }))
    const reads = f.get.mock.calls.length
    await act(() => earlier())
    expect(f.get).toHaveBeenCalledTimes(reads)
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Before body')
    expect(view.queryByTestId('document-revision-proposal')).toBeNull()
    expect(view.queryByTestId('document-review-context')).toBeNull()
    expect(f.save).not.toHaveBeenCalled()
    expect(f.durable().body).toBe('Before body')
  } finally { await view.unmount() }
})

it.each(['documents.revision.accept', 'documents.revision.acceptWithSources'].flatMap(acceptAction =>
  (['rejected', 'regenerated'] as const).map(change => [acceptAction, change] as const),
))('ignores a retained %s action %s before React commits', async (acceptAction, change) => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    const earlier = retainedPress(view.getByRole('button', { name: acceptAction }))
    const invalidate = retainedPress(view.getByRole('button', { name: change === 'rejected' ? 'documents.revision.reject' : 'documents.revision.generate' }))
    jest.mocked(f.port.propose).mockResolvedValueOnce('Newer explicitly requested proposal.')
    const reads = f.get.mock.calls.length
    await act(() => { invalidate(); earlier() })
    expect({
      reads: f.get.mock.calls.length,
      body: view.getByTestId('document-body').props.value,
      proposal: view.queryByTestId('document-revision-proposed')?.props.children ?? null,
    }).toEqual({ reads, body: 'Before body', proposal: change === 'rejected' ? null : 'Newer explicitly requested proposal.' })
    expect(view.queryByTestId('document-review-context')).toBeNull()
    expect(f.save).not.toHaveBeenCalled()
    expect(f.durable().body).toBe('Before body')
  } finally { await view.unmount() }
})

it.each(['documents.revision.accept', 'documents.revision.acceptWithSources'])('finishes an already-started %s action after its revision context closes', async acceptAction => {
  const f = fixture()
  const pending = deferred<SavedDocument>()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    f.get.mockReturnValueOnce(pending.promise)
    await fireEvent.press(view.getByRole('button', { name: acceptAction }))
    await fireEvent.press(view.getByTestId('document-origin-toggle'))
    expect(view.queryByTestId('document-revision-proposal')).toBeNull()
    await act(() => pending.resolve(f.durable()))
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Proposed body')
    expect(view.queryByText('documents.revision.staleProposal')).toBeNull()
    expect(f.get).toHaveBeenCalledTimes(2)
    if (acceptAction === 'documents.revision.acceptWithSources') {
      expect(view.getByTestId('document-review-body')).toHaveTextContent('Proposed body')
      expect(view.getByTestId('document-review-source-0')).toHaveTextContent(f.source.text)
    }
    expect(f.save).not.toHaveBeenCalled()
    expect(f.durable().body).toBe('Before body')
  } finally {
    await act(() => pending.resolve(f.durable()))
    await view.unmount()
  }
})

it.each(['documents.revision.accept', 'documents.revision.acceptWithSources'].flatMap(acceptAction =>
  ['documents.revision.generate', 'documents.revision.refreshSource'].map(requestAction => [requestAction, acceptAction] as const),
))('does not start %s in the same batch as an admitted %s action', async (requestAction, acceptAction) => {
  const f = fixture()
  const pending = deferred<SavedDocument>()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    const accept = retainedPress(view.getByRole('button', { name: acceptAction }))
    const request = retainedPress(view.getByRole('button', { name: requestAction }))
    const reads = f.get.mock.calls.length
    f.get.mockReturnValueOnce(pending.promise)
    await act(() => {
      accept()
      expect(f.get).toHaveBeenCalledTimes(reads + 1)
      request()
      expect(f.port.propose).toHaveBeenCalledTimes(1)
      expect(f.port.readSource).toHaveBeenCalledTimes(1)
    })
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Before body')
    await act(() => pending.resolve(f.durable()))
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Proposed body')
    expect(view.queryByText('documents.revision.staleProposal')).toBeNull()
    expect(f.port.propose).toHaveBeenCalledTimes(1)
    expect(f.port.readSource).toHaveBeenCalledTimes(1)
    if (acceptAction === 'documents.revision.acceptWithSources') {
      expect(view.getByTestId('document-review-body')).toHaveTextContent('Proposed body')
      expect(view.getByTestId('document-review-source-0')).toHaveTextContent(f.source.text)
    }
    expect(f.get).toHaveBeenCalledTimes(reads + 1)
    await fireEvent.press(view.getByTestId('document-origin-toggle'))
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: requestAction }))
    expect(f.port.propose).toHaveBeenCalledTimes(requestAction === 'documents.revision.generate' ? 2 : 1)
    expect(f.port.readSource).toHaveBeenCalledTimes(requestAction === 'documents.revision.refreshSource' ? 2 : 1)
    expect(f.save).not.toHaveBeenCalled()
    expect(f.durable().body).toBe('Before body')
  } finally {
    await act(() => pending.resolve(f.durable()))
    await view.unmount()
  }
})

it('does not mark a proposal stale when two accept presses arrive before the editor renders', async () => {
  const f = fixture()
  const pending = deferred<SavedDocument>()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await openRevision(view)
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  f.get.mockReturnValueOnce(pending.promise)
  const accept = view.getByRole('button', { name: 'documents.revision.accept' })
  await act(async () => {
    await Promise.all([fireEvent.press(accept), fireEvent.press(accept)])
  })
  const staleWhilePending = view.queryByText('documents.revision.staleProposal') !== null
  await act(() => pending.resolve(f.durable()))

  expect(f.get).toHaveBeenCalledTimes(2)
  expect(staleWhilePending).toBe(false)
  expect(view.queryByText('documents.revision.staleProposal')).toBeNull()
  expect(view.getByTestId('document-body')).toHaveProp('value', 'Proposed body')
  expect(f.save).not.toHaveBeenCalled()
})

it.each(['read failure', 'changed revision'] as const)('does not restore discarded acceptance feedback after reopening the revision context on %s', async outcome => {
  const f = fixture()
  const pending = deferred<SavedDocument>()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    f.get.mockReturnValueOnce(pending.promise)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.accept' }))
    await fireEvent.press(view.getByTestId('document-origin-toggle'))
    await fireEvent.press(view.getByTestId('document-revision-toggle'))
    expect(view.queryByTestId('document-revision-proposal')).toBeNull()
    expect(view.queryByText('documents.revision.staleProposal')).toBeNull()
    await act(() => outcome === 'read failure'
      ? pending.reject(new Error('Synthetic baseline read failure'))
      : pending.resolve({ ...f.durable(), revision: 'r2' }))
    expect(view.getByText(outcome === 'read failure' ? 'documents.loadFailed' : 'documents.conflict')).toBeTruthy()
    expect(view.queryByText('documents.revision.staleProposal')).toBeNull()
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Before body')
    expect(view.getByTestId('document-revision-instruction')).toHaveProp('value', revisionInstruction)
    expect(f.port.propose).toHaveBeenCalledTimes(1)
    expect(f.save).not.toHaveBeenCalled()
  } finally {
    await act(() => pending.resolve(f.durable()))
    await view.unmount()
  }
})

it.each(['documents.revision.accept', 'documents.revision.acceptWithSources', 'documents.revision.reject'].flatMap(action =>
  (['before focus cleanup', 'after focus cleanup'] as const).map(timing => [action, timing] as const),
))('ignores a retained %s proposal action while the editor is covered %s', async (action, timing) => {
  const f = fixture()
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    const earlier = retainedPress(view.getByRole('button', { name: action }))
    const reads = f.get.mock.calls.length
    mockEditorFocused = false
    if (timing === 'after focus cleanup') await view.rerender(element())
    await act(() => earlier())
    expect({
      reads: f.get.mock.calls.length,
      body: view.getByTestId('document-body').props.value,
      proposal: view.queryByTestId('document-revision-proposed')?.props.children ?? null,
    }).toEqual({ reads, body: 'Before body', proposal: 'Proposed body' })
    expect(view.queryByTestId('document-review-context')).toBeNull()
    mockEditorFocused = true
    await view.rerender(element())
    await fireEvent.press(view.getByRole('button', { name: action }))
    expect(view.queryByTestId('document-revision-proposal')).toBeNull()
    if (action === 'documents.revision.reject') {
      expect(view.getByTestId('document-body')).toHaveProp('value', 'Before body')
      expect(f.get).toHaveBeenCalledTimes(reads)
    } else {
      expect(view.getByTestId('document-body')).toHaveProp('value', 'Proposed body')
      expect(f.get).toHaveBeenCalledTimes(reads + 1)
      if (action === 'documents.revision.acceptWithSources') expect(view.getByTestId('document-review-body')).toHaveTextContent('Proposed body')
    }
    expect(f.port.propose).toHaveBeenCalledTimes(1)
    expect(f.save).not.toHaveBeenCalled()
    expect(f.durable().body).toBe('Before body')
  } finally { await view.unmount() }
})

it.each(['documents.revision.accept', 'documents.revision.acceptWithSources'])('finishes an already-started %s action after the editor is covered', async action => {
  const f = fixture()
  const pending = deferred<SavedDocument>()
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    f.get.mockReturnValueOnce(pending.promise)
    await fireEvent.press(view.getByRole('button', { name: action }))
    expect(f.get).toHaveBeenCalledTimes(2)
    mockEditorFocused = false
    await view.rerender(element())
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Before body')
    await act(() => pending.resolve(f.durable()))
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Proposed body')
    expect(view.queryByText('documents.revision.staleProposal')).toBeNull()
    if (action === 'documents.revision.acceptWithSources') expect(view.getByTestId('document-review-source-0')).toHaveTextContent(f.source.text)
    expect(f.save).not.toHaveBeenCalled()
    expect(f.durable().body).toBe('Before body')
  } finally {
    await act(() => pending.resolve(f.durable()))
    await view.unmount()
  }
})

it.each(['source read', 'generation'] as const)('ignores earlier %s revision actions while the editor is covered', async action => {
  const f = fixture()
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  try {
    await openRevision(view)
    const command = action === 'source read' ? 'documents.revision.readSource' : 'documents.revision.generate'
    const earlier = retainedPress(view.getByRole('button', { name: command }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    jest.mocked(f.port.propose).mockResolvedValueOnce('Next explicitly requested proposal.')
    mockEditorFocused = false
    await view.rerender(element())
    expect(view.getByTestId('document-revision-proposed')).toHaveTextContent('Proposed body')
    await act(() => earlier())
    expect({
      reads: jest.mocked(f.port.readSource).mock.calls.length,
      generations: jest.mocked(f.port.propose).mock.calls.length,
      proposal: view.queryByTestId('document-revision-proposed')?.props.children ?? null,
    }).toEqual({ reads: 0, generations: 1, proposal: 'Proposed body' })
    mockEditorFocused = true
    await view.rerender(element())
    expect(view.getByTestId('document-revision-instruction')).toHaveProp('value', revisionInstruction)
    await fireEvent.press(view.getByRole('button', { name: command }))
    if (action === 'source read') {
      expect(f.port.readSource).toHaveBeenCalledTimes(1)
      expect(view.getByTestId('document-revision-source-cite')).toHaveTextContent(f.source.text)
      expect(view.queryByTestId('document-revision-proposal')).toBeNull()
    } else {
      expect(f.port.propose).toHaveBeenCalledTimes(2)
      expect(view.getByTestId('document-revision-proposed')).toHaveTextContent('Next explicitly requested proposal.')
    }
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Before body')
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it.each(['closed', 'reopened', 'unmounted'] as const)('rejects a generation press from a %s revision visit', async state => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  let mounted = true
  try {
    await openRevision(view)
    const generate = retainedPress(view.getByRole('button', { name: 'documents.revision.generate' }))
    if (state === 'unmounted') { await view.unmount(); mounted = false }
    else {
      await fireEvent.press(view.getByTestId('document-context-close'))
      if (state === 'reopened') await openRevision(view)
    }
    await act(() => generate())
    expect(f.port.propose).not.toHaveBeenCalled()
    if (mounted) {
      if (state === 'closed') await openRevision(view)
      expect(view.queryByTestId('document-revision-proposal')).toBeNull()
      expect(view.getByTestId('document-revision-instruction')).toHaveProp('value', revisionInstruction)
      await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
      expect(f.port.propose).toHaveBeenCalledTimes(1)
      expect(view.getByTestId('document-revision-proposed')).toHaveTextContent('Proposed body')
      expect(f.save).not.toHaveBeenCalled()
    }
  } finally { if (mounted) await view.unmount() }
})

it.each(['closed', 'reopened', 'unmounted'] as const)('rejects a source-read press from a %s revision visit', async state => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  let mounted = true
  try {
    await openRevision(view)
    const read = retainedPress(view.getByRole('button', { name: 'documents.revision.readSource' }))
    if (state === 'unmounted') { await view.unmount(); mounted = false }
    else {
      await fireEvent.press(view.getByTestId('document-context-close'))
      if (state === 'reopened') await openRevision(view)
    }
    await act(() => read())
    expect(f.port.readSource).not.toHaveBeenCalled()
    if (mounted) {
      if (state === 'closed') await openRevision(view)
      expect(view.queryByTestId('document-revision-source-cite')).toBeNull()
      expect(view.queryByText('documents.revision.sourceUnavailable')).toBeNull()
      expect(view.getByTestId('document-revision-instruction')).toHaveProp('value', revisionInstruction)
      await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
      expect(f.port.readSource).toHaveBeenCalledTimes(1)
      expect(view.getByTestId('document-revision-source-cite')).toHaveTextContent(f.source.text)
      expect(f.save).not.toHaveBeenCalled()
    }
  } finally { if (mounted) await view.unmount() }
})

it.each(['succeeds', 'fails'] as const)('keeps the current source read when a retired request later %s', async outcome => {
  const f = fixture()
  const retired = deferred<DocumentRevisionSource>()
  const current = deferred<DocumentRevisionSource>()
  jest.mocked(f.port.readSource).mockReturnValueOnce(retired.promise).mockReturnValueOnce(current.promise)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    const retiredSignal = jest.mocked(f.port.readSource).mock.calls[0][2]
    await fireEvent.press(view.getByTestId('document-context-close'))
    expect(retiredSignal).toMatchObject({ aborted: true })
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    const currentSignal = jest.mocked(f.port.readSource).mock.calls[1][2]
    await act(() => outcome === 'succeeds'
      ? retired.resolve({ ...f.source, text: 'Retired source text.' })
      : retired.reject(new Error('Synthetic retired read failure')))
    expect(f.port.readSource).toHaveBeenCalledTimes(2)
    expect(currentSignal).toMatchObject({ aborted: false })
    expect(view.queryByTestId('document-revision-source-cite')).toBeNull()
    expect(view.queryByText('documents.revision.sourceUnavailable')).toBeNull()
    expect(view.getByRole('button', { name: 'documents.revision.readSource' })).toBeDisabled()
    if (outcome === 'succeeds') {
      await act(() => current.reject(new Error('Synthetic current read failure')))
      expect(view.getByText('documents.revision.sourceUnavailable')).toBeTruthy()
      expect(view.queryByTestId('document-revision-source-cite')).toBeNull()
      expect(view.getByRole('button', { name: 'documents.revision.readSource' })).toBeEnabled()
    } else {
      const source = { ...f.source, text: 'Current visit source text.' }
      await act(() => current.resolve(source))
      expect(view.getByTestId('document-revision-source-cite')).toHaveTextContent(source.text)
      expect(view.queryByText('documents.revision.sourceUnavailable')).toBeNull()
      expect(view.getByRole('button', { name: 'documents.revision.refreshSource' })).toBeEnabled()
    }
    expect(f.save).not.toHaveBeenCalled()
  } finally {
    await act(() => { retired.resolve(f.source); current.resolve(f.source) })
    await view.unmount()
  }
})

it('keeps reading a revision source while editing instructions and refreshing or changing models', async () => {
  const f = fixture()
  const first = f.port.listTargets()[0]
  const second = { ...first, providerId: 'second', providerName: 'Second', model: 'other', upstreamModel: 'other' }
  jest.mocked(f.port.listTargets).mockReturnValue([first, second])
  const pending = deferred<DocumentRevisionSource>()
  jest.mocked(f.port.readSource).mockReturnValueOnce(pending.promise)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    const generate = retainedPress(view.getByRole('button', { name: 'documents.revision.generate' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    const signal = jest.mocked(f.port.readSource).mock.calls[0][2]
    const instruction = 'Compare the latest figures.'
    await fireEvent.changeText(view.getByTestId('document-revision-instruction'), instruction)
    expect(signal.aborted).toBe(false)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.refreshModels' }))
    await fireEvent.press(view.getByRole('button', { name: 'Second · other' }))
    expect(signal.aborted).toBe(false)
    expect(view.getByRole('button', { name: 'documents.revision.generate' })).toBeDisabled()
    await act(() => generate())
    expect(f.port.propose).not.toHaveBeenCalled()
    await act(() => pending.resolve(f.source))
    expect(view.getByTestId('document-revision-source-cite')).toHaveTextContent(f.source.text)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    expect(f.port.propose).toHaveBeenCalledWith(expect.objectContaining({ instruction, target: second, sources: [f.source] }), expect.any(AbortSignal))
    expect(f.port.readSource).toHaveBeenCalledTimes(1)
  } finally { await act(() => pending.resolve(f.source)); await view.unmount() }
})

it('keeps reading a second revision source when including the first, without auto-including the second', async () => {
  const f = fixture()
  const second = { ...f.source, citationId: 'second', documentId: 'source-2', title: 'Other', text: 'Preview only' }
  f.durable().origin?.citations.push({ id: 'second', type: 'knowledge', title: second.title, documentId: second.documentId })
  const pending = deferred<DocumentRevisionSource>()
  jest.mocked(f.port.readSource).mockResolvedValueOnce(f.source).mockReturnValueOnce(pending.promise)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getAllByRole('button', { name: 'documents.revision.readSource' })[0])
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    expect(jest.mocked(f.port.readSource).mock.calls[1][2].aborted).toBe(false)
    expect(view.getByRole('button', { name: 'documents.revision.generate' })).toBeDisabled()
    await act(() => pending.resolve(second))
    expect(view.getByTestId('document-revision-source-second')).toHaveTextContent(second.text)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    expect(f.port.propose).toHaveBeenCalledWith(expect.objectContaining({ sources: [f.source] }), expect.any(AbortSignal))
  } finally { await act(() => pending.resolve(second)); await view.unmount() }
})

it('reads only on demand and sends a source only after an explicit include selection', async () => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await openRevision(view)
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
  expect(view.getByTestId('document-revision-source-cite').props.children).toBe(f.source.text)
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  expect((f.port.propose as jest.Mock).mock.calls[0][0].sources).toEqual([])
  expect(within(view.getByTestId('document-revision-proposal')).queryByRole('button', { name: /^\[S\d+\]/ })).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
  expect(view.queryByTestId('document-revision-proposal')).toBeNull()
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  expect((f.port.propose as jest.Mock).mock.calls[1][0].sources).toEqual([f.source])
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.reject' }))
  expect(view.getByTestId('document-body').props.value).toBe('Before body')
  expect(f.save).not.toHaveBeenCalled()
})

it.each(['🙂', '𠮷'])('keeps %s complete at the revision source preview boundary', async character => {
  const f = fixture()
  const prefix = 'x'.repeat(23_999)
  const original = prefix + character + ' end'
  f.source.text = original
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    expect(view.getByTestId('document-revision-source-cite').props.children === prefix).toBe(true)
    expect(view.getByText('documents.revision.inputTooLong')).toBeTruthy()
    expect(view.queryByRole('button', { name: 'documents.revision.includeSource' })).toBeNull()
    expect(f.source.text === original).toBe(true)

    f.source.text = 'x'.repeat(23_998) + character
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.refreshSource' }))
    expect(view.getByTestId('document-revision-source-cite').props.children === f.source.text).toBe(true)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    // The source itself fits the preview; the complete request cannot fit.
    expect(view.getByText('documents.revision.inputTooLong')).toBeTruthy()
    expect(view.getByRole('button', { name: 'documents.revision.generate' })).toBeDisabled()
    expect(f.port.propose).not.toHaveBeenCalled()

    f.source.text = 'x'.repeat(21_998) + character
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.refreshSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    expect(view.queryByText('documents.revision.inputTooLong')).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    expect(jest.mocked(f.port.propose).mock.calls[0][0].sources).toEqual([f.source])
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('requires a nonblank title before preview or generation, without discarding the instruction', async () => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    const generate = () => view.getByRole('button', { name: 'documents.revision.generate' })
    await fireEvent.changeText(view.getByTestId('document-title'), '   ')
    expect(generate()).toBeDisabled()
    expect(view.queryByTestId('document-revision-request-toggle')).toBeNull()
    expect(view.getByText('documents.documentTitle · scenes.required')).toBeTruthy()
    await act(retainedPress(generate()))
    expect(f.port.propose).not.toHaveBeenCalled()
    await fireEvent.changeText(view.getByTestId('document-title'), '  Updated report  ')
    await fireEvent.press(view.getByTestId('document-revision-request-toggle'))
    const request = within(view.getByTestId('document-revision-request'))
    expect(request.getByText('Updated report').props.children).toBe('  Updated report  ')
    await fireEvent.press(generate())
    expect(f.port.propose).toHaveBeenCalledWith(expect.objectContaining({ instruction: revisionInstruction,
      draft: expect.objectContaining({ title: '  Updated report  ' }) }), expect.any(AbortSignal))
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('reviews only the chosen inputs in send order and lets users undo an over-budget selection before sending', async () => {
  const f = fixture()
  const memory: DocumentRevisionSource = { citationId: 'note', type: 'memory', title: f.source.title, updatedAt: 35,
    text: '  First source.\r\nSecond line.\n' }
  f.durable().origin!.citations.push({ id: memory.citationId, type: memory.type, title: memory.title })
  jest.mocked(f.port.readSource).mockImplementation(async (_origin, id) => id === memory.citationId ? memory : f.source)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    const button = (name: string) => view.getByRole('button', { name: 'documents.revision.' + name })
    await fireEvent.changeText(view.getByTestId('document-revision-instruction'), '  Keep facts.  ')
    await fireEvent.press(view.getAllByRole('button', { name: 'documents.revision.readSource' })[1])
    await fireEvent.press(button('includeSource'))
    await fireEvent.press(button('readSource'))
    const preview = () => within(view.getByTestId('document-revision-request'))
    expect(view.queryByTestId('document-revision-request')).toBeNull()
    await fireEvent.press(view.getByTestId('document-revision-request-toggle'))
    expect(preview().getByText('Keep facts.').props.children).toBe('Keep facts.')
    expect(preview().getByText('Report')).toBeTruthy()
    expect(preview().getByText('Before body')).toBeTruthy()
    expect(preview().queryByText('Original interrupted answer')).toBeNull()
    expect(preview().queryByText('Captured excerpt')).toBeNull()
    expect(preview().queryByText(f.source.text)).toBeNull()
    expect(preview().queryByRole('button', { name: /source.knowledge/ })).toBeNull()
    await fireEvent.press(button('includeSource'))
    await fireEvent.press(preview().getByRole('button', { name: '[S1] Local source · source.memory' }))
    expect(preview().getByText(/First source/).props.children).toBe(memory.text)
    expect(preview().getByRole('button', { name: '[S2] Local source · source.knowledge' })).toBeTruthy()
    expect(f.port.readSource).toHaveBeenCalledTimes(2)
    expect(f.port.propose).not.toHaveBeenCalled()

    // Escaping the text together with the rest of the request exceeds the cap.
    f.source.text = '\\'.repeat(11_400)
    await fireEvent.press(view.getAllByRole('button', { name: 'documents.revision.refreshSource' })[0])
    await fireEvent.changeText(view.getByTestId('document-revision-instruction'), 'a'.repeat(700))
    const generate = retainedPress(button('generate'))
    const include = retainedPress(button('includeSource'))
    await act(() => { include(); generate() })
    expect(view.getByText('documents.revision.inputTooLong')).toBeTruthy()
    expect(button('generate')).toBeDisabled()
    expect(f.port.propose).not.toHaveBeenCalled()
    expect(f.port.readSource).toHaveBeenCalledTimes(3)
    await fireEvent.press(view.getAllByRole('button', { name: 'documents.revision.excludeSource' })[0])
    expect(view.queryByText('documents.revision.inputTooLong')).toBeNull()
    await fireEvent.press(button('generate'))
    expect(f.port.propose).toHaveBeenCalledTimes(1)
    expect(f.port.propose).toHaveBeenCalledWith(expect.objectContaining({ sources: [memory] }), expect.any(AbortSignal))
    expect(view.queryByTestId('document-revision-request')).toBeNull()
    expect(f.save).not.toHaveBeenCalled()
    expect(f.create).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('checks same-title proposal snapshots in send order without rereading, accepting or carrying them into the next review', async () => {
  const f = fixture()
  const memory: DocumentRevisionSource = { citationId: 'note', type: 'memory', title: f.source.title, updatedAt: 1_700_000_000_000, text: '  A note.\r\nSecond line.\n' }
  f.durable().origin!.citations.push({ id: memory.citationId, type: memory.type, title: memory.title })
  jest.mocked(f.port.readSource).mockImplementation(async (_origin, id) => id === memory.citationId ? memory : f.source)
  mockDocumentLanguage = 'ja'
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getAllByRole('button', { name: 'documents.revision.readSource' })[1])
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    const sent = { ...memory }
    expect(jest.mocked(f.port.propose).mock.calls[0][0].sources).toEqual([sent, f.source])
    memory.text = 'Changed after the request.'
    memory.updatedAt += 60_000
    const review = within(view.getByTestId('document-revision-proposal'))
    const first = '[S1] Local source · source.memory'
    const second = '[S2] Local source · source.knowledge'
    expect(review.getByRole('button', { name: first }).props.accessibilityState.expanded).toBe(false)
    expect(review.queryByText(/A note/)).toBeNull()
    await fireEvent.press(review.getByRole('button', { name: first }))
    expect(review.getByRole('button', { name: first }).props.accessibilityState.expanded).toBe(true)
    const text = review.getByText(/A note/)
    expect(text.props.children).toBe(sent.text)
    expect(text).toHaveProp('selectable', true)
    expect(review.getByText('documents.updated: ' + new Date(sent.updatedAt).toLocaleString('ja'))).toBeVisible()
    expect(review.queryByText(f.source.text)).toBeNull()
    await fireEvent.press(review.getByRole('button', { name: first }))
    expect(review.queryByText(/A note/)).toBeNull()
    await fireEvent.press(review.getByRole('button', { name: second }))
    expect(review.getByText(f.source.text)).toBeVisible()
    expect(f.port.readSource).toHaveBeenCalledTimes(2)
    expect(f.port.propose).toHaveBeenCalledTimes(1)
    expect(view.getByTestId('document-body')).toHaveProp('value', 'Before body')
    expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
    expect(f.save).not.toHaveBeenCalled()

    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    const next = within(view.getByTestId('document-revision-proposal'))
    expect(next.getByRole('button', { name: second }).props.accessibilityState.expanded).toBe(false)
    expect(next.queryByText(f.source.text)).toBeNull()
    await fireEvent.press(next.getByRole('button', { name: first }))
    expect(next.queryByText(/A note/)).toBeNull()
    expect(next.getByText(memory.text)).toBeVisible()
  } finally { await view.unmount() }
})

it('ordinary acceptance saves only the body, so reviewed text and its labels are unavailable after reopening', async () => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await openRevision(view)
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  expect(view.getByTestId('document-revision-source-cite').props.children).toBe(f.source.text)
  expect(view.getByTestId('document-revision-proposal')).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.accept' }))
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  expect(JSON.stringify(f.durable())).not.toContain(f.source.text)
  await view.unmount()
  const reopened = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect(reopened.getByTestId('document-body').props.value).toBe('Proposed body')
  expect(reopened.queryByText(f.source.text)).toBeNull()
  expect(reopened.queryByTestId('document-review-context')).toBeNull()
  expect(f.port.readSource).toHaveBeenCalledTimes(1)
})

it('explicitly retains exact selection order with the accepted proposal through Save and reopen without rereading sources', async () => {
  const f = fixture()
  const second: DocumentRevisionSource = { citationId: 'second', type: 'knowledge', documentId: 'source-2', title: 'Second source', updatedAt: 30, text: 'Second source — exact retained text.\n' }
  f.durable().origin!.citations.push({ id: 'second', type: 'knowledge', title: second.title, documentId: second.documentId })
  ;(f.port.readSource as jest.Mock).mockImplementation(async (_origin, id) => id === 'second' ? second : f.source)
  const origin = JSON.parse(JSON.stringify(f.durable().origin))
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await openRevision(view)
  await fireEvent.press(view.getAllByRole('button', { name: 'documents.revision.readSource' })[1])
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.acceptWithSources' }))
  expect(f.save).not.toHaveBeenCalled()
  expect(view.getByTestId('document-review-source-0').props.children).toBe(second.text)
  expect(view.getByTestId('document-review-source-1').props.children).toBe(f.source.text)
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  const retained = JSON.parse(JSON.stringify(f.durable().reviewContext))
  expect(retained).toMatchObject({ title: 'Report', body: 'Proposed body', sources: [second, f.source] })
  expect(f.durable().origin).toEqual(origin)
  second.text = 'The live source has changed.'
  await view.unmount()
  const reopened = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await fireEvent.press(reopened.getByRole('button', { name: 'documents.review.show' }))
  expect(reopened.getByTestId('document-review-source-0').props.children).toBe(retained.sources[0].text)
  expect(reopened.getByTestId('document-review-source-1').props.children).toBe(retained.sources[1].text)
  expect(f.port.readSource).toHaveBeenCalledTimes(2)
  expect(f.port.propose).toHaveBeenCalledTimes(1)
  await fireEvent.changeText(reopened.getByTestId('document-body'), 'Later human edit')
  expect(reopened.getByText('documents.review.changed')).toBeTruthy()
  expect(reopened.getByTestId('document-review-body').props.children).toBe('Proposed body')
  await fireEvent.press(reopened.getByRole('button', { name: 'common.save' }))
  expect(f.durable().reviewContext).toEqual(retained)
  await fireEvent.press(reopened.getByRole('button', { name: 'documents.review.remove' }))
  expect(reopened.queryByTestId('document-review-context')).toBeNull()
  expect(reopened.getByTestId('document-save-status').props.children).toBe('documents.unsaved')
  expect(f.durable().reviewContext).toEqual(retained)
  await fireEvent.press(reopened.getByRole('button', { name: 'common.save' }))
  expect(f.durable().reviewContext).toBeUndefined()
  expect(f.durable().body).toBe('Later human edit')
})

it.each([
  { name: 'remove with origin', origin: true, confirmed: true },
  { name: 'remove without origin', origin: false, confirmed: true },
  { name: 'cancel with origin', origin: true, confirmed: false },
  { name: 'cancel without origin', origin: false, confirmed: false },
])('keeps the review context available only while its draft exists: $name', async ({ origin, confirmed }) => {
  const f = fixture()
  if (!origin) delete f.durable().origin
  f.durable().reviewContext = { acceptedAt: 20, title: 'Report', body: 'Before body', sources: [f.source] }
  const durableBefore = JSON.stringify(f.durable())
  mockConfirm.mockResolvedValueOnce(confirmed)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const body = view.getByTestId('document-body')
  await fireEvent.press(view.getByTestId('document-review-toggle'))
  expect(view.getByTestId('document-review-context')).toBeVisible()
  await fireEvent.press(view.getByRole('button', { name: 'documents.review.remove' }))
  expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'documents.review.remove' }))
  if (confirmed) {
    expect(view.queryByTestId('document-review-toggle')).toBeNull()
    expect(view.getByTestId('document-context-panel', { includeHiddenElements: true })).toHaveStyle({ display: 'none' })
    expect(view.queryByTestId('document-origin')).toBeNull()
    expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.unsaved')
  } else {
    expect(view.getByTestId('document-review-context')).toBeVisible()
    expect(view.getByTestId('document-review-toggle').props.accessibilityState.expanded).toBe(true)
    expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
  }
  expect(view.getByTestId('document-body')).toBe(body)
  expect(body.props.value).toBe('Before body')
  expect(JSON.stringify(f.durable())).toBe(durableBefore)
  expect(f.save).not.toHaveBeenCalled()
  expect(f.port.readSource).not.toHaveBeenCalled()
  expect(f.port.propose).not.toHaveBeenCalled()
})

it.each([
  { name: 'review', trigger: 'document-review-toggle' },
  { name: 'origin', trigger: 'document-origin-toggle' },
  { name: 'revision', trigger: 'document-revision-toggle' },
  { name: 'details', trigger: 'document-storage-toggle' },
])('reconciles only the unavailable review context after reload while $name is open', async ({ name, trigger }) => {
  const f = fixture()
  f.durable().reviewContext = { acceptedAt: 20, title: 'Report', body: 'Before body', sources: [f.source] }
  const originBefore = JSON.stringify(f.durable().origin)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await fireEvent.press(view.getByTestId(trigger))
  await fireEvent.changeText(view.getByTestId('document-body'), 'Unsaved writing before reload')
  f.replace()
  delete f.durable().reviewContext
  f.save.mockRejectedValueOnce(new DocumentConflictError())
  await fireEvent.press(view.getByTestId('document-save-action'))
  expect(view.getByRole('alert')).toHaveTextContent('documents.conflict')
  await fireEvent.press(view.getByRole('button', { name: 'documents.reload' }))
  expect(view.getByTestId('document-body').props.value).toBe('Newer durable body')
  expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
  expect(view.queryByTestId('document-review-toggle')).toBeNull()
  expect(appUpdateActivity.getSnapshot().blocked).toBe(name !== 'review')
  if (name === 'review') {
    expect(view.getByTestId('document-context-panel', { includeHiddenElements: true })).toHaveStyle({ display: 'none' })
    expect(view.queryByTestId('document-origin')).toBeNull()
  } else {
    expect(view.getByTestId('document-context-panel')).toBeVisible()
    expect(view.getByTestId(trigger).props.accessibilityState.expanded).toBe(true)
  }
  expect(f.get).toHaveBeenCalledTimes(2)
  expect(f.save).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(f.durable().origin)).toBe(originBefore)
  expect(f.port.readSource).not.toHaveBeenCalled()
  expect(f.port.propose).not.toHaveBeenCalled()
})

it.each(['origin', 'review'] as const)('shows only the requested %s source context when no retained review exists', async tab => {
  const f = fixture()
  const view = await render(<DocumentSourceContext draft={f.durable()} tab={tab} busy={false} onRemoveReview={jest.fn()} />)
  if (tab === 'origin') expect(view.getByTestId('document-origin')).toBeVisible()
  else expect(view.queryByTestId('document-origin')).toBeNull()
  expect(view.queryByTestId('document-review-context')).toBeNull()
  expect(f.port.readSource).not.toHaveBeenCalled()
})

it.each(['origin', 'accepted review', 'review source', 'current source'] as const)('formats the %s timestamp in the selected app language without changing document bytes', async kind => {
  const f = fixture()
  const origin = f.durable().origin!
  origin.messageTimestamp = 1_700_000_000_000
  f.source.updatedAt = origin.messageTimestamp + 7_200_000
  const review = { acceptedAt: origin.messageTimestamp + 86_400_000, title: f.durable().title, body: f.durable().body, sources: [{ ...f.source }] }
  f.durable().reviewContext = review
  const before = JSON.stringify(f.durable())
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  mockDocumentLanguage = 'zh-CN'
  const view = await render(element())
  if (kind === 'origin') await fireEvent.press(view.getByTestId('document-origin-toggle'))
  else if (kind === 'current source') {
    await openRevision(view)
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
  } else await fireEvent.press(view.getByTestId('document-review-toggle'))
  const title = view.getByTestId('document-title'), body = view.getByTestId('document-body')
  const timestamp = kind === 'origin' ? origin.messageTimestamp : kind === 'accepted review' ? review.acceptedAt : f.source.updatedAt
  for (const language of ['zh-CN', 'en', 'ja', 'zh-CN']) {
    mockDocumentLanguage = language
    await view.rerender(element())
    const formatted = new Date(timestamp).toLocaleString(language)
    const expected = kind === 'origin' ? `${origin.conversationTitle} · ${formatted}`
      : `${kind === 'accepted review' ? 'documents.review.acceptedAt' : kind === 'review source' ? 'documents.review.sourceVersion' : 'documents.revision.currentSource'}: ${formatted}`
    expect(view.queryByText(expected)).not.toBeNull()
    expect(view.getByTestId('document-title')).toBe(title)
    expect(view.getByTestId('document-body')).toBe(body)
    expect(body).toHaveProp('value', 'Before body')
    expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
  }
  expect(JSON.stringify(f.durable())).toBe(before)
  expect(f.save).not.toHaveBeenCalled()
  expect(f.port.propose).not.toHaveBeenCalled()
  expect(f.port.readSource).toHaveBeenCalledTimes(kind === 'current source' ? 1 : 0)
})

it.each((['origin', 'accepted review', 'review source', 'current source'] as const).flatMap(kind =>
  [0, 8_640_000_000_000_000, Number.MAX_SAFE_INTEGER].map(time => ({ kind, time }))))('shows a usable $kind date for accepted timestamp $time without changing the document', async ({ kind, time }) => {
  const f = fixture()
  f.durable().origin!.messageTimestamp = time
  f.source.updatedAt = time
  f.durable().reviewContext = { acceptedAt: time, title: f.durable().title, body: f.durable().body, sources: [{ ...f.source }] }
  expect(parseSavedDocument(f.durable())).toEqual(f.durable())
  const before = JSON.stringify({ document: f.durable(), source: f.source })
  mockDocumentLanguage = 'en'
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    const title = view.getByTestId('document-title'), body = view.getByTestId('document-body')
    if (kind === 'origin') await fireEvent.press(view.getByTestId('document-origin-toggle'))
    else if (kind === 'current source') {
      await openRevision(view)
      await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    } else await fireEvent.press(view.getByTestId('document-review-toggle'))
    const formatted = time === Number.MAX_SAFE_INTEGER ? '—' : new Date(time).toLocaleString('en')
    const expected = kind === 'origin' ? `Chat · ${formatted}`
      : `${kind === 'accepted review' ? 'documents.review.acceptedAt' : kind === 'review source' ? 'documents.review.sourceVersion' : 'documents.revision.currentSource'}: ${formatted}`
    expect(view.queryByText(expected)).not.toBeNull()
    expect(view.queryByText(/Invalid Date/)).toBeNull()
    expect(view.getByTestId('document-title')).toBe(title)
    expect(view.getByTestId('document-body')).toBe(body)
    expect(title).toHaveProp('value', 'Report')
    expect(body).toHaveProp('value', 'Before body')
    expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
    expect(f.get).toHaveBeenCalledTimes(1)
    expect(f.save).not.toHaveBeenCalled()
    expect(f.remove).not.toHaveBeenCalled()
    expect(f.port.propose).not.toHaveBeenCalled()
    expect(f.port.readSource).toHaveBeenCalledTimes(kind === 'current source' ? 1 : 0)
    expect(JSON.stringify({ document: f.durable(), source: f.source })).toBe(before)
  } finally { await view.unmount() }
})

it('keeps an opted-in review only in the draft when Save fails, then retries without losing the reviewed bytes', async () => {
  const f = fixture()
  f.save.mockRejectedValueOnce(new Error('write failed'))
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await openRevision(view)
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.acceptWithSources' }))
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  expect(view.getByText('documents.saveFailed')).toBeTruthy()
  expect(view.getByTestId('document-save-status').props.children).toBe('documents.unsaved')
  expect(view.getByTestId('document-review-source-0').props.children).toBe(f.source.text)
  expect(f.durable().reviewContext).toBeUndefined()
  expect(f.durable().body).toBe('Before body')
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  expect(f.durable().reviewContext?.sources).toEqual([f.source])
  // Ordinary later acceptance does not silently discard or relabel that review.
  const retained = f.durable().reviewContext
  ;(f.port.propose as jest.Mock).mockResolvedValueOnce('Later proposal without retained sources')
  await fireEvent.press(view.getByTestId('document-revision-toggle'))
  await fireEvent.press(view.getByRole('button', { name: 'Provider · model' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.accept' }))
  await fireEvent.press(view.getByTestId('document-review-toggle'))
  expect(view.getByText('documents.review.changed')).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  expect(f.durable().reviewContext).toEqual(retained)
})

it('cancels an old request without accepting late results or letting it overwrite a newer proposal', async () => {
  const f = fixture()
  const gate = deferred<string>()
  ;(f.port.propose as jest.Mock).mockReturnValueOnce(gate.promise).mockResolvedValueOnce('New proposal')
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await openRevision(view)
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  await fireEvent.press(view.getByRole('button', { name: 'common.cancel' }))
  expect((f.port.propose as jest.Mock).mock.calls[0][1].aborted).toBe(true)
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  await act(async () => gate.resolve('Late old proposal'))
  expect(view.getByTestId('document-revision-proposed').props.children).toBe('New proposal')
  expect(view.getByTestId('document-body').props.value).toBe('Before body')
  expect(f.save).not.toHaveBeenCalled()
})

it('keeps one contextual task open and preserves the revision instruction when changing context', async () => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const title = view.getByTestId('document-title')
  const body = view.getByTestId('document-body')
  await openRevision(view)
  const instruction = view.getByTestId('document-revision-instruction')
  const text = instruction.props.value
  await fireEvent.press(view.getByTestId('document-origin-toggle'))
  expect(view.getByTestId('document-origin')).toBeTruthy()
  expect(view.queryByRole('button', { name: 'documents.revision.generate' })).toBeNull()
  expect(view.getByTestId('document-revision-toggle').props.accessibilityState.expanded).toBe(false)
  await fireEvent.press(view.getByTestId('document-storage-toggle'))
  expect(view.queryByTestId('document-origin')).toBeNull()
  expect(view.getByText('documents.retentionNotice')).toBeTruthy()
  await fireEvent.press(view.getByTestId('document-revision-toggle'))
  expect(view.getByTestId('document-revision-instruction')).toBe(instruction)
  expect(instruction.props.value).toBe(text)
  expect(view.queryByTestId('document-revision-destination')).toBeNull()
  expect(view.getByTestId('document-title')).toBe(title)
  expect(view.getByTestId('document-body')).toBe(body)
  expect(f.save).not.toHaveBeenCalled()
  expect(f.port.readSource).not.toHaveBeenCalled()
  expect(f.port.propose).not.toHaveBeenCalled()
})

it('cancels a revision when leaving its context and rejects its late result', async () => {
  const f = fixture()
  const gate = deferred<string>()
  ;(f.port.propose as jest.Mock).mockReturnValueOnce(gate.promise)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await openRevision(view)
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  const signal = (f.port.propose as jest.Mock).mock.calls[0][1] as AbortSignal
  await fireEvent.press(view.getByTestId('document-storage-toggle'))
  expect(signal.aborted).toBe(true)
  await act(() => gate.resolve('A late response must not become a proposal'))
  await fireEvent.press(view.getByTestId('document-revision-toggle'))
  expect(view.queryByTestId('document-revision-proposal')).toBeNull()
  expect(view.getByTestId('document-body').props.value).toBe('Before body')
  expect(f.save).not.toHaveBeenCalled()
})

it.each(['body', 'title'] as const)('does not send the old preview when a %s edit and Generate arrive before rendering', async field => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    await fireEvent.press(view.getByTestId('document-revision-request-toggle'))
    const generate = () => view.getByRole('button', { name: 'documents.revision.generate' })
    const oldGenerate = retainedPress(generate())
    const edit = view.getByTestId('document-' + field).props.onChangeText
    await act(() => { edit('Updated for sending'); oldGenerate() })
    expect(f.port.propose).not.toHaveBeenCalled()
    expect(within(view.getByTestId('document-revision-request')).getByText('Updated for sending')).toBeTruthy()
    await fireEvent.press(generate())
    expect(f.port.propose).toHaveBeenCalledTimes(1)
    expect(f.port.propose).toHaveBeenCalledWith(expect.objectContaining({
      draft: expect.objectContaining({ [field]: 'Updated for sending' }),
    }), expect.any(AbortSignal))
  } finally { await view.unmount() }
})

it.each(['body', 'title'] as const)('ignores a generation press from a retired document draft after its %s changes', async field => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  try {
    await openRevision(view)
    const earlier = retainedPress(view.getByRole('button', { name: 'documents.revision.generate' }))
    const value = field === 'body' ? 'Latest document body.' : 'Latest document title'
    await fireEvent.changeText(view.getByTestId(`document-${field}`), value)

    await act(() => earlier())
    expect(f.port.propose).not.toHaveBeenCalled()
    expect(view.queryByTestId('document-revision-proposal')).toBeNull()
    expect(view.queryByText('documents.revision.generating')).toBeNull()
    expect(view.queryByRole('alert')).toBeNull()
    expect(view.getByTestId(`document-${field}`)).toHaveProp('value', value)

    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
    expect(f.port.propose).toHaveBeenCalledTimes(1)
    expect(f.port.propose).toHaveBeenCalledWith(expect.objectContaining({
      draft: expect.objectContaining({ [field]: value }), instruction: revisionInstruction,
    }), expect.any(AbortSignal))
    expect(view.getByTestId('document-revision-proposed')).toHaveTextContent('Proposed body')
    expect(f.save).not.toHaveBeenCalled()
  } finally { await view.unmount() }
})

it('invalidates in-flight proposals when the user edits, even if the old text is later restored', async () => {
  const f = fixture()
  const gate = deferred<string>()
  ;(f.port.propose as jest.Mock).mockReturnValue(gate.promise)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await openRevision(view)
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  await fireEvent.changeText(view.getByTestId('document-body'), 'New edit')
  await fireEvent.changeText(view.getByTestId('document-body'), 'Before body')
  expect((f.port.propose as jest.Mock).mock.calls[0][1].aborted).toBe(true)
  await act(async () => gate.resolve('Stale proposal'))
  expect(view.queryByTestId('document-revision-proposal')).toBeNull()
  expect(f.save).not.toHaveBeenCalled()
})

it.each(['documents.revision.accept', 'documents.revision.acceptWithSources'])('does not apply %s over a concurrently changed durable revision', async (acceptAction) => {
  const f = fixture()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await openRevision(view)
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  f.replace()
  await fireEvent.press(view.getByRole('button', { name: acceptAction }))
  expect(view.getByTestId('document-body').props.value).toBe('Before body')
  expect(view.getByText('documents.conflict')).toBeTruthy()
  expect(view.getByText('documents.revision.staleProposal')).toBeTruthy()
  expect(f.save).not.toHaveBeenCalled()
  expect(f.durable().body).toBe('Newer durable body')
  expect(f.durable().reviewContext).toBeUndefined()
  await fireEvent.press(view.getByRole('button', { name: 'documents.reload' }))
  expect(view.getByTestId('document-body').props.value).toBe('Newer durable body')
  expect(view.queryByTestId('document-revision-proposal')).toBeNull()
})

it('retains the unsaved status and recovery choices while a conflicted document reload fails', async () => {
  const f = fixture()
  const pendingRead = deferred<SavedDocument>()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const body = view.getByTestId('document-body')
  const status = view.getByTestId('document-save-status')
  await fireEvent.changeText(body, 'Unsaved on this device')
  f.replace()
  f.save.mockRejectedValueOnce(new DocumentConflictError())
  await fireEvent.press(view.getByTestId('document-save-action'))
  expect(view.getByRole('alert')).toHaveTextContent('documents.conflict')

  f.get.mockReturnValueOnce(pendingRead.promise)
  await fireEvent.press(view.getByRole('button', { name: 'documents.reload' }))
  expect(f.get).toHaveBeenNthCalledWith(2, 'saved', { signal: expect.any(AbortSignal) })
  expect(view.getByTestId('document-save-action')).toBeDisabled()
  expect(view.getByTestId('document-save-action-status')).not.toHaveProp('accessibilityState', expect.objectContaining({ busy: true }))
  expect(status).toHaveTextContent('documents.unsaved')
  expect(body).toHaveProp('value', 'Unsaved on this device')

  await act(() => pendingRead.reject(new Error('Synthetic read failure')))
  expect(view.getByRole('alert')).toHaveTextContent('documents.loadFailed')
  expect(body).toHaveProp('value', 'Unsaved on this device')
  expect(view.getByRole('button', { name: 'documents.saveCopy' })).toBeEnabled()
  await fireEvent.press(view.getByRole('button', { name: 'documents.reload' }))
  expect(body).toHaveProp('value', 'Newer durable body')
  expect(status).toHaveTextContent('documents.saved')
  expect(f.save).toHaveBeenCalledTimes(1)
})

it('keeps the draft and recovery choices when reload cannot clear the recovery record', async () => {
  const f = fixture(), recovery = enableRecovery(f)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  const body = view.getByTestId('document-body')
  const edit = 'Retained unsaved version'
  await fireEvent.changeText(body, edit)
  f.replace()
  f.save.mockRejectedValueOnce(new DocumentConflictError())
  await fireEvent.press(view.getByTestId('document-save-action'))
  expect(view.getByRole('alert')).toHaveTextContent('documents.conflict')

  recovery.write.mockRejectedValueOnce(new Error('Synthetic recovery clear failure'))
  await fireEvent.press(view.getByRole('button', { name: 'documents.reload' }))
  expect(recovery.write).toHaveBeenLastCalledWith(expect.any(DocumentRecoveryCursor), null)
  expect(view.getByRole('alert')).toHaveTextContent('documents.reloadFailed')
  expect(body).toHaveProp('value', edit)
  expect((await recovery.read()).content?.draft.body).toBe(edit)
  expect(view.getByRole('button', { name: 'documents.saveCopy' })).toBeEnabled()

  await fireEvent.press(view.getByRole('button', { name: 'documents.reload' }))
  expect(mockConfirm).toHaveBeenCalledTimes(2)
  expect(body).toHaveProp('value', 'Newer durable body')
  expect((await recovery.read()).content).toBeNull()
  expect(view.queryByRole('alert')).toBeNull()
  await view.unmount()
})

it.each(['first save', 'save copy'] as const)('keeps only the unsent revision instruction while adopting a %s ID', async kind => {
  if (kind === 'first save') delete mockRoute.id
  const f = fixture()
  const element = () => <DocumentEditorScreen repository={f.repository} revision={f.port} />
  const view = await render(element())
  await fireEvent.changeText(view.getByTestId('document-title'), 'Edited report')
  await fireEvent.changeText(view.getByTestId('document-body'), 'Edited body')
  await openRevision(view)
  expect(view.getByTestId('document-revision-destination')).toBeTruthy()
  if (kind === 'save copy') {
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.readSource' }))
    await fireEvent.press(view.getByRole('button', { name: 'documents.revision.includeSource' }))
    f.save.mockRejectedValueOnce(new DocumentConflictError())
    await fireEvent.press(view.getByTestId('document-save-action'))
  }
  const oldChange = view.getByTestId('document-revision-instruction').props.onChangeText
  f.create.mockImplementationOnce(async draft => ({ ...f.durable(), ...draft, origin: draft.origin, id: 'promoted', revision: 'copy-r1' }))
  await fireEvent.press(kind === 'first save' ? view.getByTestId('document-save-action') : view.getByRole('button', { name: 'documents.saveCopy' }))
  expect(mockSetEditorParams).toHaveBeenCalledWith({ id: 'promoted' })
  mockRoute.id = 'promoted'
  await view.rerender(element())
  await act(() => oldChange('Late input for the old ID'))
  expect(view.getByTestId('document-revision-instruction')).toHaveProp('value', revisionInstruction)
  expect(view.queryByTestId('document-revision-destination')).toBeNull()
  expect(view.getByRole('button', { name: 'documents.revision.generate' })).toBeDisabled()
  expect(f.port.propose).not.toHaveBeenCalled()
  await fireEvent.press(view.getByRole('button', { name: 'Provider · model' }))
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  expect(f.port.propose).toHaveBeenCalledWith(expect.objectContaining({
    draft: expect.objectContaining({ title: 'Edited report', body: 'Edited body' }), instruction: revisionInstruction, sources: [],
  }), expect.any(AbortSignal))

  mockRoute.id = 'saved'
  await view.rerender(element())
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.open' }))
  expect(view.getByTestId('document-revision-instruction')).toHaveProp('value', '')
})

it('keeps the recovery controls present until saving a copy completes', async () => {
  const f = fixture()
  const pendingCopy = deferred<SavedDocument>()
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await fireEvent.changeText(view.getByTestId('document-body'), 'Exact unsaved body.\n')
  f.replace()
  f.save.mockRejectedValueOnce(new DocumentConflictError())
  await fireEvent.press(view.getByTestId('document-save-action'))
  const original = f.durable()
  const copy = view.getByRole('button', { name: 'documents.saveCopy' })
  const title = view.getByTestId('document-title')
  for (const blank of ['', '   ']) {
    await fireEvent.changeText(title, blank)
    expect(copy).toBeDisabled()
    expect(view.getByRole('button', { name: 'documents.reload' })).toBeEnabled()
    await fireEvent.press(copy)
    expect(f.create).not.toHaveBeenCalled()
  }
  await fireEvent.changeText(title, 'Recovered report')
  expect(copy).toBeEnabled()
  f.create.mockReturnValueOnce(pendingCopy.promise)
  await fireEvent.press(copy)

  expect(view.getByRole('button', { name: 'documents.saveCopy' })).toBe(copy)
  expect(copy).toBeDisabled()
  expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saving')
  expect(mockSetEditorParams).not.toHaveBeenCalled()
  expect(f.create.mock.calls).toEqual([[expect.objectContaining({ title: 'Recovered report', body: 'Exact unsaved body.\n', origin: original.origin })]])
  expect(f.durable()).toBe(original)

  await act(() => pendingCopy.resolve({ ...original, id: 'copy', revision: 'copy-r1', title: 'Recovered report', body: 'Exact unsaved body.\n' }))
  expect(mockSetEditorParams.mock.calls).toEqual([[{ id: 'copy' }]])
  expect(view.queryByRole('alert')).toBeNull()
  expect(view.getByTestId('document-save-status')).toHaveTextContent('documents.saved')
  expect(f.save).toHaveBeenCalledTimes(1)
  expect(f.durable()).toBe(original)
})

it('cancels on backgrounding and unmount without persisting an interrupted proposal', async () => {
  const f = fixture()
  const gate = deferred<string>()
  ;(f.port.propose as jest.Mock).mockReturnValue(gate.promise)
  let change!: (state: AppStateStatus) => void
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => { change = listener; return { remove: jest.fn() } })
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await openRevision(view)
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  await act(async () => change('background'))
  expect((f.port.propose as jest.Mock).mock.calls[0][1].aborted).toBe(true)
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  await view.unmount()
  expect((f.port.propose as jest.Mock).mock.calls[1][1].aborted).toBe(true)
  await act(async () => gate.resolve('Late text'))
  expect(f.save).not.toHaveBeenCalled()
})

it('clears the previous saved identity on a blank-document route change and cancels its proposal', async () => {
  const f = fixture()
  const gate = deferred<string>()
  ;(f.port.propose as jest.Mock).mockReturnValue(gate.promise)
  const view = await render(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  await openRevision(view)
  await fireEvent.press(view.getByRole('button', { name: 'documents.revision.generate' }))
  delete mockRoute.id
  await view.rerender(<DocumentEditorScreen repository={f.repository} revision={f.port} />)
  expect((f.port.propose as jest.Mock).mock.calls[0][1].aborted).toBe(true)
  await act(async () => gate.resolve('Stale route proposal'))
  expect(view.getByTestId('document-body').props.value).toBe('')
  expect(view.getByTestId('document-save-action')).toBeDisabled()
  expect(f.create).not.toHaveBeenCalled()
  await fireEvent.changeText(view.getByTestId('document-body'), 'A new document from this route.')
  await fireEvent.press(view.getByRole('button', { name: 'common.save' }))
  expect(f.create).toHaveBeenCalled()
  expect(f.save).not.toHaveBeenCalled()
})
