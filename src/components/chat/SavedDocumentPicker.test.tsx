import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { createRequire } from 'node:module'
import { useImperativeHandle, type ReactNode } from 'react'
import { AppState, Keyboard, Platform, TextInput, type AppStateStatus, type Text, type TextProps, type View, type ViewProps } from 'react-native'
import { SavedDocumentPicker } from './SavedDocumentPicker'
import { captureConversationTextAttachments, createConversationComposerDraftPersistence } from '@/modules/conversations'
import { createSqliteDocumentRepository, parseSavedDocument, readSavedDocumentAttachment, type DocumentRepository, type SavedDocument } from '@/modules/documents'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { draftDocumentSelections, restoreDraftDocumentSelections } from '@/presentation/features/conversations/conversationDraftDocuments'
import { restoreAccessibilityFocus } from '@/platform/native/restoreAccessibilityFocus'
import type { Attachment } from '@/types/chatContracts'
import { CANONICAL_THEME_IDS } from '@/types/settingsContracts'

let mockThemeId: string = 'minimal'
let mockTopInset = 0
let mockCaptureAddDocument: ((onPress: () => void) => void) | undefined
let mockRetryFocus: { ownerDocument: { body: object; activeElement: object }; trigger: object } | undefined
jest.mock('@/bootstrap/documentLibrary', () => ({ documentLibrary: {} }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: { number: number }) =>
  key === 'documents.sameTimeNumber' ? `Document ${options?.number}` : key, i18n: { language: 'en' } }) }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: mockTopInset, bottom: 0 }) }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'off' }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: jest.requireActual('@/theme/colors').getColors('light', mockThemeId) }) }))
jest.mock('@/platform/native/restoreAccessibilityFocus', () => ({ restoreAccessibilityFocus: jest.fn(() => () => undefined) }))
jest.mock('@/presentation/layout/WorkspaceSurface', () => ({ WorkspaceSurface: jest.requireActual('react-native').View }))
jest.mock('@/components/ui/AppModal', () => {
  const { View } = jest.requireActual('react-native')
  return { Modal: ({ children, onRequestClose }: { children: ReactNode; onRequestClose: () => void }) =>
    <View testID="saved-document-modal" onRequestClose={onRequestClose}>{children}</View> }
})
jest.mock('@/components/ui/AppBackdrop', () => ({ AppBackdrop: () => null }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text } = jest.requireActual('react-native')
  const { useLayoutEffect } = jest.requireActual('react')
  return { IslePressable: Pressable, IsleButton: ({ label, busy, disabled, ...props }: any) => {
    useLayoutEffect(() => () => {
      const focus = mockRetryFocus
      if (label === 'common.retry' && focus && focus.ownerDocument.activeElement === focus.trigger) {
        focus.ownerDocument.activeElement = focus.ownerDocument.body
      }
    }, [label])
    if (props.testID === 'saved-document-attach' && !busy && !disabled) mockCaptureAddDocument?.(props.onPress)
    return <Pressable {...props} disabled={disabled || busy} accessibilityRole="button" accessibilityLabel={label}><Text>{label}</Text></Pressable>
  } }
})
const doc = (id: string): SavedDocument => ({ schema: 'islemind.saved-document.v2', id, revision: 'r1',
  title: 'Same title', body: 'Saved body for ' + id, createdAt: 1, updatedAt: 2 })
const distinction = (item: SavedDocument, number?: number) => `${new Date(item.updatedAt).toLocaleString('en')}${number ? ` · Document ${number}` : ''}`
async function setup(overrides: Partial<Pick<DocumentRepository, 'list' | 'get'>> = {}) {
  const repository = { list: jest.fn(async () => [doc('a'), doc('b')]), get: jest.fn(async (id: string) => doc(id)), ...overrides }
  const onSelect = jest.fn(), onClose = jest.fn()
  return { ...await render(<SavedDocumentPicker repository={repository} onClose={onClose} onSelect={onSelect} />), repository, onSelect, onClose }
}
it('pins a reviewed task revision without copying its body and requires fresh consent after edits', async () => {
  let note = doc('a')
  const repository = { list: async () => [note], get: async () => note }
  const select = jest.fn()
  const view = await render(<SavedDocumentPicker repository={repository} onClose={jest.fn()} onSelectRevision={select} />)
  await fireEvent.press(await view.findByTestId('saved-document-choice-a'))
  expect(await view.findByTestId('saved-document-preview')).toHaveTextContent('Saved body for a')
  note = { ...note, body: 'Updated text', revision: 'r2' }
  await fireEvent.press(view.getByTestId('saved-document-attach'))
  expect(select).not.toHaveBeenCalled()
  expect(view.getByTestId('saved-document-preview')).toHaveTextContent('Updated text')
  await fireEvent.press(view.getByTestId('saved-document-attach'))
  expect(select).toHaveBeenCalledWith({ title: 'Same title', documentId: 'a', revision: 'r2' })
})

function openDocumentLibrary() {
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite')
  const native = new DatabaseSync(':memory:')
  const parameters = (values: readonly SqliteValue[]) => values.map(value => typeof value === 'boolean' ? Number(value) : value)
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, values = []) {
      const { changes, lastInsertRowid } = native.prepare(sql).run(...parameters(values))
      return { changes: Number(changes), lastInsertRowId: Number(lastInsertRowid) }
    },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return (native.prepare(sql).get(...parameters(values)) ?? null) as Row | null
    },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return native.prepare(sql).all(...parameters(values)) as Row[]
    },
  }
  const database: SqliteDatabase = { ...executor, async transaction(work) {
    native.exec('BEGIN IMMEDIATE')
    try { const result = await work(executor); native.exec('COMMIT'); return result }
    catch (error) { native.exec('ROLLBACK'); throw error }
  } }
  let sequence = 0
  const open = () => createSqliteDocumentRepository({ databaseProvider: { get: async () => database },
    createId: () => `report-${++sequence}`, now: () => 10 })
  return { open, close: () => native.close() }
}
it.each(CANONICAL_THEME_IDS)('selects exact saved identity under %s without copying preview into draft', async theme => {
  mockThemeId = theme
  const view = await setup()
  await waitFor(() => expect(view.getByTestId('saved-document-choice-b')).toBeTruthy())
  await fireEvent.changeText(view.getByTestId('saved-document-search'), 'b')
  await fireEvent.press(view.getByTestId('saved-document-choice-b'))
  await waitFor(() => expect(view.getByTestId('saved-document-preview').props.children).toBe('Saved body for b'))
  await fireEvent.press(view.getByTestId('saved-document-attach'))
  expect(view.onSelect).toHaveBeenCalledWith(expect.objectContaining({ savedDocumentId: 'b', name: 'Same title' }))
  expect(view.onSelect.mock.calls[0][0].textSnapshot).toBeUndefined()
  expect(view.repository.get).toHaveBeenCalledWith('b', expect.objectContaining({ signal: expect.anything() }))
})

it.each([0, 8_640_000_000_000_000, Number.MAX_SAFE_INTEGER].flatMap(time =>
  (['list', 'preview'] as const).map(phase => ({ time, phase }))))('shows a usable saved-document $phase date for accepted timestamp $time and attaches its exact identity', async ({ time, phase }) => {
  const document = parseSavedDocument({ ...doc('literal%2F:boundary'), title: 'Boundary note', createdAt: 0, updatedAt: time })
  const before = JSON.stringify(document)
  const list = jest.fn(async () => [document]), get = jest.fn(async () => document)
  const view = await setup({ list, get })
  try {
    const choice = await view.findByTestId(`saved-document-choice-${document.id}`)
    const formatted = time === Number.MAX_SAFE_INTEGER ? '—' : new Date(time).toLocaleString('en')
    if (phase === 'list') expect(within(choice).queryByText(formatted)).not.toBeNull()
    await fireEvent.press(choice)
    expect(await view.findByTestId('saved-document-preview')).toHaveTextContent(document.body)
    expect(view.queryAllByText(formatted).length).toBeGreaterThan(0)
    expect(view.queryByText('Invalid Date')).toBeNull()
    await fireEvent.press(view.getByTestId('saved-document-attach'))
    expect(view.onSelect).toHaveBeenCalledTimes(1)
    expect(view.onSelect).toHaveBeenCalledWith(expect.objectContaining({ savedDocumentId: document.id, name: document.title }))
    expect(view.onSelect.mock.calls[0][0].textSnapshot).toBeUndefined()
    expect(list).toHaveBeenCalledTimes(1)
    expect(get).toHaveBeenCalledTimes(2)
    expect(get).toHaveBeenLastCalledWith(document.id, expect.objectContaining({ signal: expect.anything() }))
    expect(JSON.stringify(document)).toBe(before)
  } finally { await view.unmount() }
})

it('exposes the attached document as selected when reopening the Android picker', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  try {
    const note = { ...doc('a'), title: 'Saved note' }
    const other = { ...doc('b'), title: 'Another document' }
    const view = await setup({ list: async () => [note, other], get: async id => id === note.id ? note : other })
    await waitFor(() => expect(view.getByRole('button', { name: note.title })).toBeEnabled())
    await fireEvent.press(view.getByRole('button', { name: note.title }))
    await waitFor(() => expect(view.getByTestId('saved-document-preview')).toHaveTextContent(note.body))
    await fireEvent.press(view.getByRole('button', { name: 'chat.savedDocuments.attach' }))
    expect(view.onSelect).toHaveBeenCalledWith(expect.objectContaining({ savedDocumentId: note.id }))
    const picked: Attachment = view.onSelect.mock.calls[0][0]
    await view.unmount()

    const reopened = await render(<SavedDocumentPicker repository={view.repository} onClose={view.onClose} onSelect={view.onSelect}
      selectedIds={[picked.savedDocumentId!]} />)
    await waitFor(() => expect(reopened.getByRole('button', { name: other.title })).toBeEnabled())
    expect(reopened.getByRole('button', { name: note.title, selected: true })).toBeDisabled()
    expect(reopened.getByRole('button', { name: other.title, selected: false })).toBeEnabled()
  } finally {
    platform.restore()
  }
})
it('lets Android users distinguish and attach same-title documents by accessible name', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  try {
    const other = doc('report-previous')
    const wanted = doc('report-intended')
    const unique = { ...doc('separate'), title: 'Separate notes' }
    const list = async () => [other, wanted, unique]
    const view = await setup({ list })
    await waitFor(() => expect(view.getByRole('button', { name: unique.title })).toBeEnabled())

    const intended = `${wanted.title} · ${distinction(wanted, 1)}`
    const previous = `${other.title} · ${distinction(other, 2)}`
    expect(view.getByRole('button', { name: previous })).toBeEnabled()
    expect(view.queryByText(/· report-/)).toBeNull()
    await fireEvent.changeText(view.getByTestId('saved-document-search'), wanted.id)
    expect(view.queryByRole('button', { name: previous })).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: intended }))
    await waitFor(() => expect(view.getByTestId('saved-document-preview')).toHaveTextContent(wanted.body))
    expect(view.getByText(distinction(wanted, 1))).toBeVisible()
    expect(view.queryByText(/· report-/)).toBeNull()
    await fireEvent.press(view.getByRole('button', { name: 'chat.savedDocuments.attach' }))
    expect(view.onSelect.mock.calls).toEqual([[expect.objectContaining({
      id: 'saved-document:report-intended', savedDocumentId: wanted.id,
    })]])
  } finally {
    platform.restore()
  }
})
it('gives Web picker results distinct accessible names only when titles match', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  try {
    const first = doc('previous')
    const second = { ...doc('intended'), updatedAt: 1_002 }
    const list = async () => [first, second, { ...doc('other'), title: 'Separate notes' }]
    const view = await setup({ list })
    expect(await view.findByRole('button', { name: `${first.title} · ${distinction(first)}` })).toBeEnabled()
    expect(view.getByRole('button', { name: `${second.title} · ${distinction(second)}` })).toBeEnabled()
    expect(view.getByRole('button', { name: 'Separate notes' })).toBeEnabled()
  } finally {
    platform.restore()
  }
})
it('finds a decomposed document title with the same composed query as the library', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  try {
    const note = { ...doc('meeting-notes'), title: 'Cafe\u0301 planning' }
    const other = { ...doc('other-notes'), title: 'Other planning' }
    const view = await setup({ list: async () => [note, other] })
    await waitFor(() => expect(view.getByRole('button', { name: note.title })).toBeEnabled())

    await fireEvent.changeText(view.getByTestId('saved-document-search'), '  CAF\u00c9  ')

    expect(view.getByRole('button', { name: note.title })).toBeEnabled()
    expect(view.queryByRole('button', { name: other.title })).toBeNull()
  } finally {
    platform.restore()
  }
})
it.each(['replacement', 'removal'] as const)('does not attach an Android preview superseded by a SQLite snapshot %s', async change => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const restore = jest.mocked(restoreAccessibilityFocus).mockClear()
  const library = openDocumentLibrary()
  let view: Awaited<ReturnType<typeof setup>> | undefined
  try {
    const writer = library.open()
    const original = await writer.create({ title: 'Reviewed report', body: 'First committed body.\n'.repeat(60) })
    const updated = { ...original, revision: 'import:replacement:0', title: 'Restored report', body: 'Restored body.\n'.repeat(60) }
    const sibling = { ...original, id: 'another-report', revision: 'import:replacement:1', body: 'Different document' }
    const screen = view = await setup(library.open())
    const attach = () => screen.getByRole('button', { name: 'chat.savedDocuments.attach' })
    await fireEvent.press(await screen.findByRole('button', { name: original.title }))
    expect(await screen.findByTestId('saved-document-preview')).toHaveTextContent(/^First committed body\./)
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(1))

    await writer.replaceSnapshot(change === 'replacement' ? [updated] : [sibling], [[original]])
    await fireEvent.press(attach())
    expect(screen.onSelect).not.toHaveBeenCalled()

    if (change === 'removal') {
      expect(await screen.findByRole('alert')).toHaveTextContent('chat.savedDocuments.missingPreview')
      expect(screen.queryByTestId('saved-document-preview')).toBeNull()
      expect(attach()).toBeDisabled()
      await fireEvent.press(screen.getByRole('button', { name: 'common.back' }))
      expect(await screen.findByTestId('saved-document-choice-another-report')).toBeEnabled()
      expect(screen.queryByTestId(`saved-document-choice-${original.id}`)).toBeNull()
      return
    }
    const notice = await screen.findByRole('alert')
    expect(notice).toHaveTextContent('chat.savedDocuments.previewChanged')
    const readingPane = screen.container.queryAll(node => node.type === 'RCTScrollView')
      .find(scroller => within(scroller).queryByTestId('saved-document-preview'))
    expect(readingPane).toBeDefined()
    expect(within(readingPane!).queryByRole('alert')).toBeNull()
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(2))
    expect(restore.mock.calls[1][0]).toHaveProperty('props', expect.objectContaining({
      accessibilityRole: 'alert', children: 'chat.savedDocuments.previewChanged',
    }))
    expect(screen.getByTestId('saved-document-preview')).toHaveTextContent(/^Restored body\./)
    await fireEvent.press(attach())
    expect(screen.onSelect.mock.calls).toEqual([[{ id: `saved-document:${original.id}`, savedDocumentId: original.id,
      type: 'text', uri: '', name: updated.title, mimeType: 'text/plain', size: 0 }]])
  } finally {
    await view?.unmount()
    library.close()
    platform.restore()
  }
})
it('focuses the failed Add alert and keeps Retry reachable when the Android preview is short', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const window = jest.spyOn(require('react-native'), 'useWindowDimensions')
    .mockReturnValue({ width: 568, height: 200, scale: 2, fontScale: 2 })
  const restore = jest.mocked(restoreAccessibilityFocus).mockClear()
  const library = openDocumentLibrary()
  let view: Awaited<ReturnType<typeof setup>> | undefined
  try {
    const writer = library.open()
    const original = await writer.create({ title: 'Reviewed report', body: 'First committed body.\n'.repeat(60) })
    const screen = view = await setup(library.open())
    const attach = () => screen.getByRole('button', { name: 'chat.savedDocuments.attach' })
    await fireEvent.press(await screen.findByRole('button', { name: original.title }))
    expect(await screen.findByTestId('saved-document-preview')).toHaveTextContent(/^First committed body\./)
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(1))

    const empty = await writer.save(original.id, original.revision, { title: original.title, body: '' })
    await fireEvent.press(attach())
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('chat.savedDocuments.emptyBody')
    expect(screen.queryByRole('button', { name: 'chat.savedDocuments.attach' })).toBeNull()
    expect(screen.onSelect).not.toHaveBeenCalled()
    await waitFor(() => expect(restore).toHaveBeenLastCalledWith(expect.objectContaining({
      props: expect.objectContaining({ accessibilityRole: 'alert', children: 'chat.savedDocuments.emptyBody' }),
    })))

    const repaired = await writer.save(empty.id, empty.revision, { title: empty.title, body: 'Repaired committed body.' })
    await fireEvent.press(screen.getByRole('button', { name: 'common.retry' }))
    expect(await screen.findByTestId('saved-document-preview')).toHaveTextContent(repaired.body)
    await fireEvent.press(attach())
    expect(screen.onSelect.mock.calls).toEqual([[expect.objectContaining({ savedDocumentId: original.id })]])
  } finally {
    await view?.unmount()
    library.close()
    window.mockRestore()
    platform.restore()
  }
})
it('finds the reviewed Android document under its committed new title after returning from preview', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const database = openDocumentLibrary()
  let view: Awaited<ReturnType<typeof setup>> | undefined
  try {
    const writer = database.open()
    const title = 'Annual report'
    const original = await writer.create({ title: 'Reviewed draft', body: 'Previously committed text.' })
    const other = await writer.create({ title, body: 'Unrelated same-title report.' })
    const subscriptions = jest.mocked(AppState.addEventListener).mock.calls
    const before = subscriptions.length
    const changeState = (next: AppStateStatus) => act(() => {
      for (const [type, listener] of subscriptions.slice(before)) if (type === 'change') listener(next)
    })
    const screen = view = await setup(database.open())
    await fireEvent.press(await screen.findByRole('button', { name: original.title }))
    expect(await screen.findByTestId('saved-document-preview')).toHaveTextContent(original.body)

    await changeState('background')
    const saved = await writer.save(original.id, original.revision, { title, body: 'Newly committed text.' })
    await changeState('active')
    await fireEvent.press(screen.getByTestId('saved-document-attach'))
    expect(await screen.findByRole('alert')).toHaveTextContent('chat.savedDocuments.previewChanged')
    expect(screen.getByTestId('saved-document-preview')).toHaveTextContent(saved.body)
    expect(screen.onSelect).not.toHaveBeenCalled()

    await fireEvent.press(screen.getByRole('button', { name: 'common.back' }))
    await fireEvent.changeText(screen.getByTestId('saved-document-search'), title)
    expect(screen.getByRole('button', { name: `${title} · ${distinction(other, 2)}` })).toBeEnabled()
    await fireEvent.press(screen.getByRole('button', { name: `${title} · ${distinction(saved, 1)}` }))
    expect(await screen.findByTestId('saved-document-preview')).toHaveTextContent(saved.body)
    await fireEvent.press(screen.getByTestId('saved-document-attach'))
    expect(screen.onSelect.mock.calls).toEqual([[expect.objectContaining({ id: `saved-document:${original.id}`,
      savedDocumentId: original.id, name: title })]])
  } finally {
    await view?.unmount()
    database.close()
    platform.restore()
  }
})

it.each(['Back', 'background'] as const)('drops a pending Android attachment check after %s', async interruption => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  let onChange: ((state: AppStateStatus) => void) | undefined
  const events = jest.spyOn(AppState, 'addEventListener').mockImplementation((type, listener) => {
    if (type === 'change') onChange = listener as (state: AppStateStatus) => void
    return { remove: jest.fn() }
  })
  let signal: AbortSignal | undefined
  let finishCheck!: (document: SavedDocument) => void
  const get = jest.fn(async (id: string, _options?: { signal?: AbortSignal }) => doc(id))
    .mockImplementationOnce(async id => doc(id))
    .mockImplementationOnce((_id, options) => {
      signal = options?.signal
      return new Promise(resolve => { finishCheck = resolve })
    })
  try {
    const screen = await setup({ get })
    const attach = () => screen.getByTestId('saved-document-attach')
    await fireEvent.press(await screen.findByTestId('saved-document-choice-a'))
    await screen.findByTestId('saved-document-preview')
    await fireEvent.press(attach())
    expect(attach()).toBeDisabled()
    expect(screen.onSelect).not.toHaveBeenCalled()

    if (interruption === 'Back') {
      await fireEvent.press(screen.getByRole('button', { name: 'common.back' }))
      await fireEvent.press(screen.getByTestId('saved-document-choice-b'))
      expect(await screen.findByTestId('saved-document-preview')).toHaveTextContent(doc('b').body)
    } else {
      await act(() => { onChange?.('background') })
      await act(() => { onChange?.('active') })
      expect(attach()).toBeEnabled()
      expect(get).toHaveBeenCalledTimes(2)
    }
    expect(signal?.aborted).toBe(true)
    await act(() => finishCheck(doc('a')))
    expect(screen.onSelect).not.toHaveBeenCalled()
    expect(screen.getByTestId('saved-document-preview')).toHaveTextContent(doc(interruption === 'Back' ? 'b' : 'a').body)
  } finally {
    events.mockRestore()
    platform.restore()
  }
})
it('drops an Android attachment check when the activity window blurs while the app remains active', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const previousState = AppState.currentState
  AppState.currentState = 'active'
  const subscriptions = jest.mocked(AppState.addEventListener).mock.calls
  const initialSubscriptions = subscriptions.length
  const emitWindow = (event: 'blur' | 'focus') => act(() => {
    for (const [type, listener] of subscriptions.slice(initialSubscriptions)) if (type === event) (listener as () => void)()
  })
  let finish!: (document: SavedDocument) => void
  let signal: AbortSignal | undefined
  const get = jest.fn(async (id: string, _options?: { signal?: AbortSignal }) => doc(id))
    .mockImplementationOnce(async id => doc(id))
    .mockImplementationOnce((_id, options) => {
      signal = options?.signal
      return new Promise(resolve => { finish = resolve })
    })
  try {
    const view = await setup({ get })
    const attach = () => view.getByTestId('saved-document-attach')
    await fireEvent.press(await view.findByTestId('saved-document-choice-a'))
    expect(await view.findByTestId('saved-document-preview')).toHaveTextContent(doc('a').body)

    // A focusable RN Modal can itself take focus from the Activity.
    await emitWindow('blur')
    await fireEvent.press(attach())
    expect(attach()).toBeDisabled()
    expect(get).toHaveBeenCalledTimes(2)

    await emitWindow('blur')
    await act(() => finish(doc('a')))
    expect(view.onSelect).not.toHaveBeenCalled()
    expect(signal?.aborted).toBe(true)
    expect(view.getByTestId('saved-document-preview')).toHaveTextContent(doc('a').body)

    await emitWindow('focus')
    expect(get).toHaveBeenCalledTimes(2)
    await fireEvent.press(attach())
    expect(get).toHaveBeenCalledTimes(3)
    expect(view.onSelect.mock.calls).toEqual([[expect.objectContaining({ savedDocumentId: 'a' })]])
  } finally {
    AppState.currentState = previousState
    platform.restore()
  }
})
it('ignores an Android Add queued behind Back before the preview unmounts', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const keyboard = jest.spyOn(Keyboard, 'isVisible').mockReturnValue(false)
  const get = jest.fn(async (id: string) => doc(id))
  try {
    const screen = await setup({ get })
    await fireEvent.press(await screen.findByTestId('saved-document-choice-a'))
    expect(await screen.findByTestId('saved-document-preview')).toHaveTextContent(doc('a').body)
    const attach = screen.getByTestId('saved-document-attach')
    const requestClose = screen.getByTestId('saved-document-modal').props.onRequestClose

    await act(async () => {
      requestClose()
      await fireEvent.press(attach)
    })

    expect(screen.queryByTestId('saved-document-preview')).toBeNull()
    expect(screen.getByTestId('saved-document-choice-a')).toBeEnabled()
    expect(screen.onSelect).not.toHaveBeenCalled()
    expect(get).toHaveBeenCalledTimes(1)

    await fireEvent.press(screen.getByTestId('saved-document-choice-b'))
    expect(await screen.findByTestId('saved-document-preview')).toHaveTextContent(doc('b').body)
    await fireEvent.press(screen.getByTestId('saved-document-attach'))
    expect(screen.onSelect.mock.calls).toEqual([[expect.objectContaining({ savedDocumentId: 'b' })]])
  } finally {
    keyboard.mockRestore()
    platform.restore()
  }
})
it('cancels Android Add when Back reaches the preview before keyboardDidHide', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {})
  const visible = jest.spyOn(Keyboard, 'isVisible').mockReturnValue(true)
  const library = openDocumentLibrary()
  let view: Awaited<ReturnType<typeof setup>> | undefined
  try {
    const writer = library.open()
    const original = await writer.create({ title: 'Report', body: 'Version one.' })
    const reader = library.open()
    let finishAttach!: (document: SavedDocument) => void
    const get = jest.fn(reader.get).mockImplementationOnce(reader.get)
      .mockImplementationOnce(() => new Promise(resolve => { finishAttach = resolve }))
    const screen = view = await setup({ list: reader.list, get })
    await screen.findByRole('button', { name: original.title })
    await fireEvent.changeText(screen.getByTestId('saved-document-search'), original.title)
    await fireEvent.press(screen.getByRole('button', { name: original.title }))
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(await screen.findByTestId('saved-document-preview')).toHaveTextContent(original.body)

    const attach = () => screen.getByTestId('saved-document-attach')
    await fireEvent.press(attach())
    expect(attach()).toBeDisabled()
    const pendingSignal = get.mock.calls[1][1]?.signal
    // RN's last-known keyboard state has not caught up with the native modal Back event.
    await fireEvent(screen.getByTestId('saved-document-modal'), 'requestClose')
    await act(() => finishAttach(original))
    expect(screen.onSelect).not.toHaveBeenCalled()
    expect(pendingSignal?.aborted).toBe(true)
    expect(screen.queryByTestId('saved-document-preview')).toBeNull()
    expect(screen.getByTestId('saved-document-search')).toHaveProp('value', original.title)
    expect(screen.onClose).not.toHaveBeenCalled()

    visible.mockReturnValue(false)
    const latest = await writer.save(original.id, original.revision, { title: original.title, body: 'Version two.' })
    await fireEvent.press(screen.getByRole('button', { name: original.title }))
    expect(await screen.findByTestId('saved-document-preview')).toHaveTextContent(latest.body)
    await fireEvent.press(attach())
    expect(screen.onSelect.mock.calls).toEqual([[{ id: `saved-document:${original.id}`, savedDocumentId: original.id,
      type: 'text', uri: '', name: original.title, mimeType: 'text/plain', size: 0 }]])
    expect(get.mock.calls.map(([id]) => id)).toEqual(Array(4).fill(original.id))
  } finally {
    await view?.unmount()
    library.close()
    visible.mockRestore()
    dismiss.mockRestore()
    platform.restore()
  }
})
it.each(['a', 'b'])('ignores a retired Android Add after document %s is previewed', async next => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const get = jest.fn(async (id: string) => doc(id))
  const addHandlers: (() => void)[] = []
  mockCaptureAddDocument = handler => { addHandlers.push(handler) }
  try {
    const screen = await setup({ get })
    await fireEvent.press(await screen.findByTestId('saved-document-choice-a'))
    expect(await screen.findByTestId('saved-document-preview')).toHaveTextContent(doc('a').body)
    const retiredAdd = addHandlers.at(-1)
    if (!retiredAdd) throw new Error('Expected enabled preview Add callback')

    await fireEvent.press(screen.getByRole('button', { name: 'common.back' }))
    await fireEvent.press(screen.getByTestId(`saved-document-choice-${next}`))
    expect(await screen.findByTestId('saved-document-preview')).toHaveTextContent(doc(next).body)
    await act(async () => retiredAdd())

    expect(screen.onSelect).not.toHaveBeenCalled()
    expect(get.mock.calls.map(([id]) => id)).toEqual(['a', next])
    await fireEvent.press(screen.getByTestId('saved-document-attach'))
    expect(screen.onSelect.mock.calls).toEqual([[expect.objectContaining({ savedDocumentId: next })]])
  } finally {
    mockCaptureAddDocument = undefined
    platform.restore()
  }
})
it.each([241, 512])('finds, previews, reopens and captures the exact %i-code-unit imported document ID', async idLength => {
  const requireFromReactNative = createRequire(require.resolve('react-native/package.json'))
  const { AbortController: NativeAbortController } = requireFromReactNative('abort-controller/dist/abort-controller')
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const previousController = globalThis.AbortController
  globalThis.AbortController = NativeAbortController
  try {
    const documentId = 'I'.repeat(idLength - 3) + '\u{1F4C4} '
    let committed = parseSavedDocument({ ...doc(documentId), revision: 'import:synthetic:0' })
    const other = parseSavedDocument(doc(documentId.toLowerCase()))
    const get = jest.fn(async (id: string, _options?: { signal?: AbortSignal }) => id === committed.id ? committed : undefined)
    const view = await setup({ list: async () => [committed, other], get })
    const choice = `saved-document-choice-${documentId}`
    await waitFor(() => expect(view.getByTestId(choice)).toBeTruthy())
    await fireEvent.changeText(view.getByTestId('saved-document-search'), documentId)
    expect(view.getByTestId(choice)).toBeTruthy()
    expect(view.queryByTestId(`saved-document-choice-${other.id}`)).toBeNull()
    await fireEvent.press(view.getByTestId(choice))
    await waitFor(() => expect(view.getByTestId('saved-document-preview').props.children).toBe(committed.body))
    expect(get.mock.calls[0][1]?.signal).toBeDefined()
    expect(get.mock.calls[0][1]?.signal?.throwIfAborted).toBeUndefined()
    await fireEvent.press(view.getByTestId('saved-document-attach'))
    const reference: Attachment = view.onSelect.mock.calls[0][0]
    const attachmentId = `saved-document:${documentId}`
    expect(reference).toMatchObject({ id: attachmentId, savedDocumentId: documentId, size: 0 })
    expect(reference.textSnapshot).toBeUndefined()

    let stored: unknown = null
    const storage = {
      read: async () => stored,
      write: async (value: unknown) => { stored = value },
      remove: async () => { stored = null },
    }
    const openDrafts = () => createConversationComposerDraftPersistence({ storage })
    await openDrafts().save('chat', 'Review this document', undefined, draftDocumentSelections([reference]))
    const restored = await openDrafts().load('chat')
    expect(restoreDraftDocumentSelections(restored?.documents)).toEqual([reference])

    committed = { ...committed, revision: 'r2', body: 'Latest committed body', updatedAt: 3 }
    const [captured] = await captureConversationTextAttachments(restoreDraftDocumentSelections(restored?.documents),
      (id, options) => readSavedDocumentAttachment(view.repository, id, options))
    expect(captured).toMatchObject({ id: attachmentId, textSnapshot: { documentId, revision: 'r2', text: 'Latest committed body' } })
  } finally {
    globalThis.AbortController = previousController
    platform.restore()
  }
})
it.each((['list', 'preview'] as const).flatMap(phase => [
  { phase, name: 'keyboard success', focused: true, outcome: 'success', moveDuringRead: false, event: { type: 'keyup' } },
  { phase, name: 'assistive click failure', focused: true, outcome: 'failure', moveDuringRead: false, event: { type: 'click', detail: 0 } },
  { phase, name: 'another control focused', focused: false, outcome: 'success', moveDuringRead: false, event: { type: 'click', detail: 1 } },
  { phase, name: 'focus moved during read', focused: true, outcome: 'failure', moveDuringRead: true, event: { type: 'keyup' } },
]))('keeps Web $phase retry focus with the user: $name', async ({ phase, focused, outcome, moveDuringRead, event }) => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const restore = jest.mocked(restoreAccessibilityFocus).mockClear()
  const body = {}, otherControl = {}
  const ownerDocument = { body, activeElement: body }
  const trigger = { ownerDocument }
  mockRetryFocus = { ownerDocument, trigger }
  const title = { ownerDocument, focus: jest.fn(() => { ownerDocument.activeElement = title }) }
  const native = require('react-native') as typeof import('react-native')
  const OriginalText = native.Text
  function Heading({ ref, ...props }: TextProps & { ref?: React.Ref<Text> }) {
    useImperativeHandle(ref, () => title as unknown as Text)
    return <OriginalText {...props} />
  }
  const headingHost = jest.spyOn(native, 'Text', 'get').mockReturnValue(function FocusHost(props: TextProps & { ref?: React.Ref<Text> }) {
    return props.accessibilityRole === 'header' ? <Heading {...props} /> : <OriginalText {...props} />
  } as unknown as typeof Text)
  const back = { focus: jest.fn(() => { ownerDocument.activeElement = back }) }
  const actionContainer = { querySelector: jest.fn(() => back) }
  const OriginalView = native.View
  function HeaderAction({ ref, ...props }: ViewProps & { ref?: React.Ref<View> }) {
    useImperativeHandle(ref, () => actionContainer as unknown as View)
    return <OriginalView {...props} />
  }
  const actionHost = jest.spyOn(native, 'View', 'get').mockReturnValue(function FocusHost(props: ViewProps & { ref?: React.Ref<View> }) {
    return props.ref ? <HeaderAction {...props} /> : <OriginalView {...props} />
  } as unknown as typeof View)
  const note = { ...doc('literal%2F:focus'), title: 'Focus note' }
  const sibling = { ...doc('sibling'), title: 'Other note' }
  const original = JSON.stringify([note, sibling])
  const list = jest.fn<ReturnType<DocumentRepository['list']>, Parameters<DocumentRepository['list']>>().mockResolvedValue([note, sibling])
  const get = jest.fn<ReturnType<DocumentRepository['get']>, Parameters<DocumentRepository['get']>>().mockResolvedValue(note)
  let resolveRetry!: () => void
  let rejectRetry!: (error: Error) => void
  if (phase === 'list') list.mockRejectedValueOnce(new Error('Synthetic list failure')).mockImplementationOnce(() =>
    new Promise((resolve, reject) => { resolveRetry = () => resolve([note, sibling]); rejectRetry = reject }))
  else get.mockRejectedValueOnce(new Error('Synthetic preview failure')).mockImplementationOnce(() =>
    new Promise((resolve, reject) => { resolveRetry = () => resolve(note); rejectRetry = reject }))
  let view: Awaited<ReturnType<typeof setup>> | undefined
  try {
    const screen = view = await setup({ list, get })
    if (phase === 'preview') await screen.findByTestId(`saved-document-choice-${note.id}`)
    await fireEvent.changeText(screen.getByTestId('saved-document-search'), 'Focus')
    if (phase === 'preview') await fireEvent.press(screen.getByTestId(`saved-document-choice-${note.id}`))
    const retry = await screen.findByRole('button', { name: 'common.retry' })
    const heading = screen.getByRole('header', { name: 'chat.savedDocuments.title' })
    expect(back.focus).toHaveBeenCalledTimes(phase === 'preview' ? 1 : 0)
    ownerDocument.activeElement = focused ? trigger : otherControl

    await fireEvent(retry, 'press', { currentTarget: trigger, nativeEvent: event })

    expect(screen.queryByRole('button', { name: 'common.retry' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('progressbar', { name: 'common.loading' })).toBeTruthy()
    expect(title.focus).toHaveBeenCalledTimes(focused ? 1 : 0)
    expect(ownerDocument.activeElement).toBe(focused ? title : otherControl)
    if (focused) expect(heading).toHaveProp('tabIndex', -1)
    expect(list).toHaveBeenCalledTimes(phase === 'list' ? 2 : 1)
    expect(get).toHaveBeenCalledTimes(phase === 'preview' ? 2 : 0)
    if (phase === 'preview') {
      expect(get).toHaveBeenLastCalledWith(note.id, expect.objectContaining({ signal: expect.anything() }))
      expect(screen.getByTestId('saved-document-attach')).toBeDisabled()
    } else expect(screen.getByTestId('saved-document-search')).toHaveProp('value', 'Focus')
    if (moveDuringRead) ownerDocument.activeElement = otherControl

    await act(() => outcome === 'success' ? resolveRetry() : rejectRetry(new Error('Synthetic retry failure')))

    expect(ownerDocument.activeElement).toBe(moveDuringRead || !focused ? otherControl : title)
    expect(title.focus).toHaveBeenCalledTimes(focused ? 1 : 0)
    expect(screen.getByRole('header', { name: 'chat.savedDocuments.title' })).toBe(heading)
    expect(restore).not.toHaveBeenCalled()
    expect(screen.onSelect).not.toHaveBeenCalled()
    expect(screen.onClose).not.toHaveBeenCalled()
    if (outcome === 'failure') {
      expect(screen.getByRole('alert')).toHaveTextContent('chat.savedDocuments.readFailed')
      expect(screen.getByRole('button', { name: 'common.retry' })).toBeEnabled()
    } else if (phase === 'preview') {
      expect(screen.getByTestId('saved-document-preview')).toHaveTextContent(note.body)
      expect(screen.getByTestId('saved-document-attach')).toBeEnabled()
    } else {
      expect(screen.getByTestId(`saved-document-choice-${note.id}`)).toBeEnabled()
      expect(screen.queryByTestId(`saved-document-choice-${sibling.id}`)).toBeNull()
      expect(screen.getByTestId('saved-document-search')).toHaveProp('value', 'Focus')
    }
    expect(JSON.stringify([note, sibling])).toBe(original)
  } finally {
    await view?.unmount()
    mockRetryFocus = undefined
    headingHost.mockRestore()
    actionHost.mockRestore()
    platform.restore()
  }
})
it('returns Android accessibility focus to the picker heading when retrying a failed list', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const focusInput = jest.spyOn(TextInput.State, 'focusTextInput')
  const restore = jest.mocked(restoreAccessibilityFocus).mockClear()
  let resolveRetry!: (documents: SavedDocument[]) => void
  const list = jest.fn().mockRejectedValueOnce(Error('list unavailable'))
    .mockImplementation(() => new Promise(resolve => { resolveRetry = resolve }))
  try {
    const view = await setup({ list })
    const search = () => view.getByTestId('saved-document-search')
    const retry = { name: 'common.retry' }
    await waitFor(() => expect(view.getByRole('alert')).toHaveTextContent('chat.savedDocuments.readFailed'))
    await fireEvent.changeText(search(), 'First')
    await fireEvent.press(view.getByRole('button', retry))
    expect(view.queryByRole('button', retry)).toBeNull()
    expect(view.getByRole('progressbar', { name: 'common.loading' })).toBeTruthy()
    expect(list).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(1))
    expect(restore.mock.calls[0][0]).toHaveProperty('props', expect.objectContaining({
      accessibilityRole: 'header', children: 'chat.savedDocuments.title',
    }))

    await act(() => resolveRetry([{ ...doc('a'), title: 'First document' }, doc('b')]))
    expect(search()).toHaveProp('value', 'First')
    expect(view.getByTestId('saved-document-choice-a')).toBeTruthy()
    expect(view.queryByTestId('saved-document-choice-b')).toBeNull()
    expect(view.queryByRole('alert')).toBeNull()
    expect(restore).toHaveBeenCalledTimes(1)
    expect(focusInput).not.toHaveBeenCalled()
  } finally {
    focusInput.mockRestore()
    platform.restore()
  }
})
it('retries a failed Android preview without reloading or losing the filtered list', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const focusInput = jest.spyOn(TextInput.State, 'focusTextInput')
  const restore = jest.mocked(restoreAccessibilityFocus).mockClear()
  const first = { ...doc('a'), title: 'First document' }
  const list = jest.fn().mockResolvedValueOnce([first, doc('b')]).mockRejectedValue(Error('list unavailable'))
  let resolveRetry!: (document: SavedDocument) => void
  const get = jest.fn().mockRejectedValueOnce(Error('read')).mockImplementation(() => new Promise(resolve => { resolveRetry = resolve }))
  try {
    const view = await setup({ get, list })
    await waitFor(() => expect(view.getByTestId('saved-document-choice-a')).toBeTruthy())
    await fireEvent.changeText(view.getByTestId('saved-document-search'), 'First')
    await fireEvent.press(view.getByTestId('saved-document-choice-a'))
    await waitFor(() => expect(view.getByText('chat.savedDocuments.readFailed')).toBeTruthy())
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(1))
    expect(view.onSelect).not.toHaveBeenCalled()
    await fireEvent.press(view.getByRole('button', { name: 'common.retry' }))
    expect(view.queryByRole('button', { name: 'common.retry' })).toBeNull()
    expect(view.getByRole('progressbar', { name: 'common.loading' })).toBeTruthy()
    expect(view.getByTestId('saved-document-attach')).toBeDisabled()
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(2))
    expect(Object.is(restore.mock.calls[1][0], restore.mock.calls[0][0])).toBe(true)
    expect(focusInput).not.toHaveBeenCalled()

    await act(() => resolveRetry(first))
    expect(view.getByTestId('saved-document-preview')).toBeTruthy()
    expect(view.getByTestId('saved-document-attach')).toBeEnabled()
    await fireEvent.press(view.getByText('common.back'))
    expect(view.getByTestId('saved-document-search')).toHaveProp('value', 'First')
    expect(view.getByTestId('saved-document-choice-a')).toBeTruthy()
    expect(view.queryByTestId('saved-document-choice-b')).toBeNull()
    expect(view.queryByText('chat.savedDocuments.readFailed')).toBeNull()
    expect(list).toHaveBeenCalledTimes(1)
  } finally {
    focusInput.mockRestore()
    platform.restore()
  }
})
it('keeps list recovery, preview recovery and attachment reachable in a short Android viewport with large text', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const window = jest.spyOn(require('react-native'), 'useWindowDimensions')
    .mockReturnValue({ width: 568, height: 200, scale: 2, fontScale: 2 })
  mockTopInset = 24
  const note = { ...doc('report-intended'), body: 'Committed body.\n'.repeat(100) }
  const list = jest.fn<ReturnType<DocumentRepository['list']>, Parameters<DocumentRepository['list']>>()
    .mockRejectedValueOnce(new Error('list temporarily unavailable')).mockResolvedValue([note, doc('b')])
  const get = jest.fn<ReturnType<DocumentRepository['get']>, Parameters<DocumentRepository['get']>>()
    .mockRejectedValueOnce(new Error('preview temporarily unavailable')).mockResolvedValue(note)
  try {
    const view = await setup({ list, get })
    const results = within(view.getByTestId('saved-document-results'))
    expect(await results.findByRole('alert')).toHaveTextContent('chat.savedDocuments.readFailed')
    await fireEvent.press(results.getByRole('button', { name: 'common.retry' }))
    await results.findByTestId('saved-document-choice-b')
    await fireEvent.changeText(results.getByTestId('saved-document-search'), note.id)
    expect(results.queryByTestId('saved-document-choice-b')).toBeNull()
    await fireEvent.press(results.getByTestId(`saved-document-choice-${note.id}`))
    const alert = await view.findByRole('alert')
    expect(alert).toHaveTextContent('chat.savedDocuments.readFailed')
    const readingPane = view.container.queryAll(node => node.type === 'RCTScrollView')
      .find(scroller => within(scroller).queryByRole('alert'))
    expect(readingPane).toBeDefined()
    const reading = within(readingPane!)
    expect(view.getByRole('button', { name: 'common.back' })).toBeEnabled()
    expect(view.queryByRole('button', { name: 'chat.savedDocuments.attach' })).toBeNull()
    await fireEvent.press(reading.getByRole('button', { name: 'common.retry' }))
    expect(await reading.findByTestId('saved-document-preview')).toHaveTextContent(/^Committed body\./)
    await fireEvent.press(reading.getByRole('button', { name: 'chat.savedDocuments.attach' }))
    expect(view.onSelect).toHaveBeenCalledTimes(1)
    expect(view.onSelect).toHaveBeenCalledWith(expect.objectContaining({ savedDocumentId: note.id }))
    expect(get.mock.calls.map(([id]) => id)).toEqual([note.id, note.id, note.id])
  } finally {
    mockTopInset = 0
    window.mockRestore()
    platform.restore()
  }
})
it('dismisses the Android keyboard and exits the preview before Back closes the picker', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const visible = jest.spyOn(Keyboard, 'isVisible').mockReturnValue(true)
  const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => { visible.mockReturnValue(false) })
  try {
    const view = await setup()
    const search = () => view.getByTestId('saved-document-search')
    const back = () => fireEvent(view.getByTestId('saved-document-modal'), 'requestClose')
    await waitFor(() => expect(view.getByTestId('saved-document-choice-a')).toBeTruthy())
    await fireEvent.changeText(search(), 'a')
    await back()
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(search()).toHaveProp('value', 'a')
    expect(view.onClose).not.toHaveBeenCalled()

    await fireEvent.press(view.getByTestId('saved-document-choice-a'))
    await waitFor(() => expect(view.getByTestId('saved-document-preview')).toBeTruthy())
    await back()
    expect(search()).toHaveProp('value', 'a')
    expect(view.onClose).not.toHaveBeenCalled()

    await back()
    expect(view.onClose).toHaveBeenCalledTimes(1)
  } finally {
    jest.restoreAllMocks()
  }
})
it('returns Android accessibility focus after replacing the focused document row with its preview', async () => {
  jest.replaceProperty(Platform, 'OS', 'android')
  jest.spyOn(Keyboard, 'isVisible').mockReturnValue(false)
  const focusInput = jest.spyOn(TextInput.State, 'focusTextInput')
  const restore = jest.mocked(restoreAccessibilityFocus).mockClear()
  let resolvePreview!: (document: SavedDocument) => void
  try {
    const view = await setup({ get: () => new Promise(resolve => { resolvePreview = resolve }) })
    const row = () => view.getByTestId('saved-document-choice-a')
    await waitFor(row)
    expect(view.getByRole('header', { name: 'chat.savedDocuments.title' })).toBeTruthy()
    await fireEvent.press(row())
    expect(view.queryByTestId('saved-document-choice-a')).toBeNull()
    expect(view.getByRole('progressbar', { name: 'common.loading' })).toBeTruthy()
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(1))
    const target = (index: number) => restore.mock.calls[index]?.[0] as unknown as { props?: Record<string, unknown> }
    expect(target(0)?.props?.accessibilityRole).toBe('header')
    expect(target(0)?.props?.children).toBe('chat.savedDocuments.title')

    await act(() => resolvePreview(doc('a')))
    expect(view.getByTestId('saved-document-preview')).toBeTruthy()
    expect(restore).toHaveBeenCalledTimes(1)

    await fireEvent(view.getByTestId('saved-document-modal'), 'requestClose')
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(2))
    expect(row()).toBeTruthy()
    expect(target(1)?.props?.testID).toBe('saved-document-choice-a')
    expect(focusInput).not.toHaveBeenCalled()
    expect(view.onClose).not.toHaveBeenCalled()
  } finally {
    jest.restoreAllMocks()
  }
})
it('keeps the Android document list scroll host across preview and hides its controls until Back', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  try {
    const documents = Array.from({ length: 30 }, (_, index) => ({
      ...doc(`report-${String(index).padStart(2, '0')}`), title: `Report ${index}`,
    }))
    const view = await setup({ list: async () => documents, get: async id => documents.find(document => document.id === id) })
    const button = (name: string) => view.getByRole('button', { name })
    await waitFor(() => button('Report 8'))
    const search = () => view.getByLabelText('chat.savedDocuments.search')
    const list = () => view.getByTestId('saved-document-results')
    const initial = list()
    await fireEvent.changeText(search(), 'Report')
    await fireEvent.scroll(initial, { nativeEvent: { contentOffset: { x: 0, y: 480 }, layoutMeasurement: { width: 320, height: 320 },
      contentSize: { width: 320, height: 30 * 64 } } })
    await fireEvent.press(button('Report 8'))
    await waitFor(() => expect(view.getByTestId('saved-document-preview')).toHaveTextContent('Saved body for report-08'))
    expect(view.queryByRole('button', { name: 'Report 8' })).toBeNull()
    expect(view.queryByLabelText('chat.savedDocuments.search')).toBeNull()
    expect(view.getByTestId('saved-document-search', { includeHiddenElements: true })).toHaveProp('editable', false)
    expect(view.getByTestId('saved-document-choice-report-08', { includeHiddenElements: true })).toBeDisabled()

    await fireEvent.press(button('common.back'))
    expect(Object.is(list(), initial)).toBe(true)
    expect(search()).toHaveProp('value', 'Report')
    expect(button('Report 8')).toBeEnabled()
    expect(view.onSelect).not.toHaveBeenCalled()
    expect(view.onClose).not.toHaveBeenCalled()
  } finally {
    platform.restore()
  }
})
it.each(['old body', 'read error'] as const)('ignores an interrupted Android preview that returns a late %s', async outcome => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const removeState = jest.fn(), removeBlur = jest.fn()
  let onChange: ((state: AppStateStatus) => void) | undefined
  const events = jest.spyOn(AppState, 'addEventListener').mockImplementation((type, listener) => {
    if (type === 'change') onChange = listener as (state: AppStateStatus) => void
    return { remove: type === 'change' ? removeState : removeBlur }
  })
  const changeState = (state: AppStateStatus) => act(() => { onChange?.(state) })
  const original = { ...doc('a'), title: 'Original report' }
  const updated = { ...original, revision: 'r2', updatedAt: 3, title: 'Updated report', body: 'New committed body' }
  let committed = original
  let settleOriginal!: () => void
  const get = jest.fn(async (_id: string, _options?: { signal?: AbortSignal }) => committed)
    .mockImplementationOnce(() => new Promise((resolve, reject) => {
      const captured = committed
      settleOriginal = () => { if (outcome === 'old body') resolve(captured); else reject(new Error('interrupted read')) }
    }))
  try {
    const view = await setup({ list: async () => [original, doc('b')], get })
    const row = () => view.getByTestId('saved-document-choice-a')
    const attach = () => view.getByTestId('saved-document-attach')
    await waitFor(row)
    await fireEvent.changeText(view.getByTestId('saved-document-search'), 'Original')
    await fireEvent.press(row())
    expect(attach()).toBeDisabled()

    await changeState('background')
    committed = updated
    expect(get).toHaveBeenCalledTimes(1)
    await changeState('active')
    await act(() => settleOriginal())

    expect(view.queryByRole('alert')).toBeNull()
    expect(view.getByTestId('saved-document-preview')).toHaveTextContent(updated.body)
    expect(get.mock.calls.map(([id, options]) => [id, options?.signal?.aborted])).toEqual([['a', true], ['a', false]])
    await changeState('background')
    await changeState('active')
    expect(get).toHaveBeenCalledTimes(2)
    await fireEvent.press(attach())
    expect(view.onSelect.mock.calls).toEqual([[{ id: 'saved-document:a', savedDocumentId: 'a', type: 'text',
      uri: '', name: updated.title, mimeType: 'text/plain', size: 0 }]])
    await fireEvent.press(view.getByRole('button', { name: 'common.back' }))
    const search = view.getByTestId('saved-document-search')
    expect(search).toHaveProp('value', 'Original')
    expect(view.queryByTestId('saved-document-choice-a')).toBeNull()
    await fireEvent.changeText(search, 'Updated')
    expect(row()).toBeEnabled()
    expect(removeState).toHaveBeenCalledTimes(1)
    expect(removeBlur).toHaveBeenCalledTimes(1)
  } finally {
    events.mockRestore()
    platform.restore()
  }
})
it.each(['loading', 'empty'] as const)('allows Android Back to close while the saved document list is %s', async state => {
  jest.replaceProperty(Platform, 'OS', 'android')
  jest.spyOn(Keyboard, 'isVisible').mockReturnValue(false)
  let resolveList!: (documents: SavedDocument[]) => void
  let signal: AbortSignal | undefined
  try {
    const view = await setup({ list: options => { signal = options?.signal; return new Promise(resolve => { resolveList = resolve }) } })
    expect(view.getByRole('progressbar', { name: 'common.loading' })).toBeTruthy()
    expect(view.queryByText('chat.savedDocuments.empty')).toBeNull()
    if (state === 'empty') {
      await act(() => resolveList([]))
      expect(view.getByText('chat.savedDocuments.empty')).toBeTruthy()
      expect(view.queryByRole('progressbar')).toBeNull()
    }
    await fireEvent(view.getByTestId('saved-document-modal'), 'requestClose')
    expect(view.onClose).toHaveBeenCalledTimes(1)
    await view.unmount()
    expect(signal?.aborted).toBe(true)
    if (state === 'loading') await act(() => resolveList([doc('a')]))
    expect(view.onSelect).not.toHaveBeenCalled()
  } finally {
    jest.restoreAllMocks()
  }
})
it('keeps B selected when A resolves after Back and a new search in the same picker', async () => {
  let resolveA!: (document: SavedDocument) => void
  let signalA: AbortSignal | undefined
  const get: DocumentRepository['get'] = async (id, options) => {
    if (id !== 'a') return doc(id)
    signalA = options?.signal
    return new Promise(resolve => { resolveA = resolve })
  }
  const view = await setup({ get })
  await fireEvent.press(await view.findByTestId('saved-document-choice-a'))
  expect(view.getByTestId('saved-document-attach')).toBeDisabled()
  await fireEvent.press(view.getByRole('button', { name: 'common.back' }))
  expect(signalA?.aborted).toBe(true)
  expect(view.onClose).not.toHaveBeenCalled()

  await fireEvent.changeText(view.getByTestId('saved-document-search'), 'b')
  expect(view.queryByTestId('saved-document-choice-a')).toBeNull()
  await fireEvent.press(view.getByTestId('saved-document-choice-b'))
  expect(await view.findByTestId('saved-document-preview')).toHaveTextContent('Saved body for b')

  await act(() => resolveA(doc('a')))
  expect(view.getByTestId('saved-document-preview')).toHaveTextContent('Saved body for b')
  expect(view.queryByText('Saved body for a')).toBeNull()
  await fireEvent.press(view.getByTestId('saved-document-attach'))
  expect(view.onSelect.mock.calls).toEqual([[expect.objectContaining({ id: 'saved-document:b', savedDocumentId: 'b' })]])
})

it('cancels in-flight reads on close and never delivers a delayed selection', async () => {
  let resolve!: (value: SavedDocument) => void
  let signal: AbortSignal | undefined
  const view = await setup({ get: (_id, options) => { signal = options?.signal; return new Promise(done => { resolve = done }) } })
  await waitFor(() => expect(view.getByTestId('saved-document-choice-a')).toBeTruthy())
  await fireEvent.press(view.getByTestId('saved-document-choice-a'))
  await view.unmount()
  expect(signal?.aborted).toBe(true)
  await act(async () => { resolve(doc('a')) })
  expect(view.onSelect).not.toHaveBeenCalled()
})
