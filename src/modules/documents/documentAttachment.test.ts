import { readSavedDocumentAttachment } from './documentAttachment'
import type { SavedDocument } from './document'

const document: SavedDocument = {
  schema: 'islemind.saved-document.v2', id: 'document-1', revision: 'revision-1',
  title: 'Saved title', body: 'Saved body', createdAt: 1, updatedAt: 2,
}

it('reads a saved document with a native signal that has no throwIfAborted method', async () => {
  const signal = { aborted: false } as AbortSignal
  const get = jest.fn(async () => document)

  await expect(readSavedDocumentAttachment({ get }, document.id, { signal })).resolves.toEqual({
    schema: 'islemind.document-attachment.v1', documentId: document.id, revision: document.revision,
    title: document.title, text: document.body, updatedAt: document.updatedAt,
  })
  expect(get).toHaveBeenCalledWith(document.id, { signal })
})

it('does not read the document if the native signal is already aborted', async () => {
  const signal = { aborted: true } as AbortSignal
  const get = jest.fn(async () => document)

  await expect(readSavedDocumentAttachment({ get }, document.id, { signal })).rejects.toMatchObject({ name: 'AbortError' })
  expect(get).not.toHaveBeenCalled()
})

it('honors the cancellation reason even if the repository resolves after an abort', async () => {
  const signal = { aborted: false, reason: undefined as unknown }
  const reason = new Error('Selection changed')
  const get = jest.fn(async () => {
    signal.aborted = true
    signal.reason = reason
    return document
  })

  await expect(readSavedDocumentAttachment({ get }, document.id, { signal: signal as AbortSignal })).rejects.toBe(reason)
  expect(get).toHaveBeenCalledTimes(1)
})
