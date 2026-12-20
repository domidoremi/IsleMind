import { captureConversationTextAttachments } from './conversationTextAttachmentCapture'
import { assertCapturedTextAttachments, conversationMessageRequestText, projectConversationTextAttachments } from '../domain/conversationTextAttachments'
import { parseConversationSnapshot } from '../domain/conversationSnapshot'
import { sanitizeAttachmentsForPersistence } from './conversationAttachmentPolicy'
import { readSavedDocumentAttachment, SAVED_DOCUMENT_SCHEMA, type SavedDocument } from '@/modules/documents'
import type { Attachment, Conversation } from '@/types/chatContracts'
import { createConversationMessageController } from '@/presentation/features/conversations/conversationMessageController'

const document = (id = 'doc', body = 'Saved 日本語 😀'): SavedDocument => ({
  schema: SAVED_DOCUMENT_SCHEMA, id, revision: 'revision-1', title: 'Same name', body, createdAt: 1, updatedAt: 2,
})
const reference = (id = 'doc'): Attachment => ({ id: 'attachment-' + id, type: 'text', name: 'Selected old name',
  uri: '', size: 0, mimeType: 'text/plain', savedDocumentId: id })
const conversation = (): Conversation => ({ id: 'chat', title: 'Chat', providerId: 'p', model: 'm', systemPrompt: '',
  temperature: 0, maxTokens: 500, createdAt: 1, updatedAt: 2, messages: [] })

it('reads exact committed identities, not the cached label or an unsaved editor, and retains send-time revisions', async () => {
  let saved = document('one')
  const get = jest.fn(async (id: string) => id === 'one' ? saved : document('two', 'Different text'))
  const capture = (items: Attachment[]) => captureConversationTextAttachments(items, (id, options) => readSavedDocumentAttachment({ get }, id, options))
  const draft = [reference('one'), reference('two')]
  saved = { ...saved, title: 'Renamed at send', revision: 'revision-2', body: 'New committed body', updatedAt: 3 }
  const captured = await capture(draft)
  expect(captured.map(item => [item.name, item.textSnapshot?.text])).toEqual([
    ['Renamed at send', 'New committed body'], ['Same name', 'Different text'],
  ])
  saved = { ...saved, title: 'Later rename', body: 'Later text' }
  expect(captured[0].textSnapshot).toMatchObject({ documentId: 'one', revision: 'revision-2', title: 'Renamed at send', text: 'New committed body' })
  expect(draft[0]).toEqual(reference('one'))
  get.mockClear()
  expect(await capture(captured)).toEqual(captured)
  expect(get).not.toHaveBeenCalled()
})

it.each(['missing', 'empty', 'too-large'] as const)('rejects %s documents without partial capture', async reason => {
  const get = jest.fn(async () => reason === 'missing' ? undefined : document('doc', reason === 'empty' ? '  ' : 'a'.repeat(48_001)))
  await expect(captureConversationTextAttachments([reference()], (id, options) => readSavedDocumentAttachment({ get }, id, options)))
    .rejects.toMatchObject({ reason })
})

it('rejects total size, too many documents and mismatched read identity', async () => {
  const read = async (id: string) => readSavedDocumentAttachment({ get: async () => document(id, 'a'.repeat(24_001)) }, id)
  await expect(captureConversationTextAttachments([reference('a'), reference('b')], read)).rejects.toThrow('invalid_document_attachments')
  const spy = jest.fn(read)
  await expect(captureConversationTextAttachments(Array.from({ length: 7 }, (_, i) => reference(String(i))), spy)).rejects.toThrow('too_many')
  expect(spy).not.toHaveBeenCalled()
  await expect(readSavedDocumentAttachment({ get: async () => document('other') }, 'doc')).rejects.toThrow('identity_mismatch')
})

it('counts restored snapshots toward the shared limit and skips reads after overflow', async () => {
  const read = jest.fn(async (id: string) => readSavedDocumentAttachment({
    get: async () => document(id, 'a'.repeat(id === 'extra' ? 1 : 24_000)),
  }, id))
  const [saved] = await captureConversationTextAttachments([reference('a')], read)
  read.mockClear()
  await expect(captureConversationTextAttachments([saved, reference('b')], read)).resolves.toHaveLength(2)
  read.mockClear()

  await expect(captureConversationTextAttachments([saved, reference('b'), reference('extra'), reference('later')], read))
    .rejects.toMatchObject({ name: 'ConversationTextAttachmentLimitError' })
  expect(read.mock.calls.map(([id]) => id)).toEqual(['b', 'extra'])
  expect(saved.textSnapshot?.text).toHaveLength(24_000)

  read.mockClear()
  const sixMore = Array.from({ length: 6 }, (_, index) => reference(String(index)))
  await expect(captureConversationTextAttachments([saved, ...sixMore], read)).rejects.toThrow('too_many')
  expect(read).not.toHaveBeenCalled()
})

it('rejects invalid document identities and overlong non-derived attachment identities before reading', async () => {
  const read = jest.fn()
  const oversizedDocumentId = 'x'.repeat(513)
  const validDocumentId = 'x'.repeat(512)
  for (const attachment of [
    reference(' '),
    { ...reference(oversizedDocumentId), id: `saved-document:${oversizedDocumentId}` },
    { ...reference(validDocumentId), id: `saved-document:${'y'.repeat(512)}` },
    { ...reference(), id: 'x'.repeat(301) },
  ]) {
    await expect(captureConversationTextAttachments([attachment], read)).rejects.toThrow('invalid_document_attachment_id')
  }
  expect(read).not.toHaveBeenCalled()
})

describe('React Native-compatible cancellation', () => {
  const createSignal = (aborted: boolean) => ({ aborted } as AbortSignal)
  const readDocument = (id: string) => readSavedDocumentAttachment({ get: async () => document(id) }, id)

  it('captures a document with a signal that has no throwIfAborted method', async () => {
    const signal = createSignal(false)
    const read = jest.fn(readDocument)
    const [attachment] = await captureConversationTextAttachments([reference()], read, { signal })
    expect(attachment.textSnapshot).toMatchObject({ documentId: 'doc', text: document().body })
    expect(read).toHaveBeenCalledWith('doc', { signal })
  })

  it('does not read when already aborted', async () => {
    const read = jest.fn(readDocument)
    await expect(captureConversationTextAttachments([reference()], read, { signal: createSignal(true) }))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(read).not.toHaveBeenCalled()
  })

  it('honors cancellation after an in-flight read and never acquires the next document', async () => {
    const state = { aborted: false }
    const read = jest.fn(async (id: string) => {
      const snapshot = await readDocument(id)
      state.aborted = true
      return snapshot
    })
    await expect(captureConversationTextAttachments([reference('a'), reference('b')], read, { signal: state as AbortSignal }))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(read).toHaveBeenCalledTimes(1)
  })
})

it.each([10, 241, 512])('projects a %i-code-unit committed revision verbatim into plain and rich requests', async length => {
  const revision = `import:${'r'.repeat(length - 10)}\u00e9:0`
  const saved = { ...document(), revision }
  const attachments = await captureConversationTextAttachments([reference()], (id, options) => readSavedDocumentAttachment({ get: async () => saved }, id, options))
  const message = { id: 'user', role: 'user' as const, status: 'done' as const, timestamp: 1, content: 'Question only', attachments }
  const record = { ...conversation(), messages: [message] }
  const persisted = JSON.parse(JSON.stringify({ ...record, messages: [{ ...message, attachments: sanitizeAttachmentsForPersistence(attachments) }] }))
  const plain = parseConversationSnapshot(persisted)!.messages[0].text
  const rich = projectConversationTextAttachments(persisted.messages)[0].content
  expect(plain).toBe(rich)
  expect(plain).toContain('Saved 日本語 😀')
  expect(plain).toContain(`"revision":${JSON.stringify(revision)}`)
  expect(attachments[0].textSnapshot?.revision).toBe(revision)
  expect(message.content).toBe('Question only')
  expect(attachments[0].savedDocumentId).toBeUndefined()
  expect(attachments[0].base64).toBeUndefined()
  expect(sanitizeAttachmentsForPersistence([{ ...reference(), savedDocumentId: undefined, uri: 'file://private', base64: 'AAAA' }])?.[0])
    .toMatchObject({ uri: '', base64: undefined })
})

it('fails closed on forged/unsupported/oversized persisted snapshots instead of reading a live document', async () => {
  const attachments = await captureConversationTextAttachments([reference()], id => readSavedDocumentAttachment({ get: async () => document() }, id))
  const value = { ...conversation(), messages: [{ id: 'u', role: 'user', status: 'done', timestamp: 1, content: '', attachments }] }
  for (const snapshot of [
    { ...attachments[0].textSnapshot, schema: 'future' },
    { ...attachments[0].textSnapshot, text: 'x'.repeat(48_001) },
    { ...attachments[0].textSnapshot, title: 'x'.repeat(241) },
    { ...attachments[0].textSnapshot, documentId: 'x'.repeat(513) },
    { ...attachments[0].textSnapshot, revision: 'x'.repeat(513) },
  ]) {
    expect(parseConversationSnapshot({ ...value, messages: [{ ...value.messages[0], attachments: [{ ...attachments[0], textSnapshot: snapshot }] }] })).toBeUndefined()
  }
  expect(() => assertCapturedTextAttachments([reference()])).toThrow('uncaptured')
  expect(() => conversationMessageRequestText({ role: 'user', content: '', attachments: [reference()] })).toThrow('uncaptured')
})

it('does not accept or dispatch a user turn when document capture fails', async () => {
  const commitUserMessage = jest.fn()
  const dispatchLegacyMessage = jest.fn()
  const controller = createConversationMessageController({ prepareAttachments: async () => { throw new Error('read failed') },
    createMessageId: () => 'u', now: () => 1, normalizeContent: text => text, estimateTextTokens: () => 1,
    buildEstimatedUsage: () => ({} as never), dispatchLegacyMessage,
    store: { commitUserMessage, getConversation: () => conversation(), getPendingHistoryRemoval: () => undefined, setError: jest.fn() } })
  await expect(controller.send({ conversation: conversation(), content: 'Keep this draft', attachments: [reference()] })).rejects.toThrow('read failed')
  expect(commitUserMessage).not.toHaveBeenCalled()
  expect(dispatchLegacyMessage).not.toHaveBeenCalled()
})
