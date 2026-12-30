import {
  createKnowledgeDocumentImportUseCase,
  KnowledgeDocumentImportCancelledError,
  KnowledgeDocumentImportDataError,
} from './knowledgeDocumentImport'

const input = { title: 'Handbook', mimeType: 'text/plain', size: 4, text: 'Text' }

it.each([{ id: 'other' }, { contentHash: 'different' }, { createdAt: -1 }, { createdAt: 3.5 }])(
  'does not bind a duplicate notice to an inconsistent source: %o', async invalid => {
    const port = { import: async () => ({
      documentId: 'saved', title: input.title, chunkCount: 1, contentHash: 'source',
      existing: { id: 'saved', createdAt: 1, contentHash: 'source', ...invalid },
    }) }
    await expect(createKnowledgeDocumentImportUseCase({ port }).import(input, {
      signal: new AbortController().signal,
    })).rejects.toBeInstanceOf(KnowledgeDocumentImportDataError)
  },
)

it('does not start an import whose lifetime is already cancelled', async () => {
  const controller = new AbortController()
  controller.abort()
  const port = { import: jest.fn() }

  await expect(createKnowledgeDocumentImportUseCase({ port }).import(input, {
    signal: controller.signal,
  })).rejects.toBeInstanceOf(KnowledgeDocumentImportCancelledError)
  expect(port.import).not.toHaveBeenCalled()
})

it('observes a started port even if its startup cancels the import lifetime', async () => {
  const controller = new AbortController()
  let rejectPort: (error: Error) => void = () => { throw new Error('Port not started.') }
  const pending = new Promise<unknown>((_resolve, reject) => { rejectPort = reject })
  const observation = jest.spyOn(pending, 'then')
  const port = {
    import: jest.fn(() => {
      controller.abort()
      return pending
    }),
  }

  try {
    await expect(createKnowledgeDocumentImportUseCase({ port }).import(input, {
      signal: controller.signal,
    })).rejects.toBeInstanceOf(KnowledgeDocumentImportCancelledError)
    expect(port.import).toHaveBeenCalledTimes(1)
    expect(observation.mock.calls.some(([, reject]) => typeof reject === 'function')).toBe(true)
  } finally {
    // Observe the test-owned port before rejecting it, even when the regression fails.
    const settled = pending.catch(() => undefined)
    rejectPort(new Error('Late import failure'))
    await settled
    observation.mockRestore()
  }
})
