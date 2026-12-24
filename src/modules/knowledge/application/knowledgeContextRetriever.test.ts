import { createKnowledgeContextRetriever } from './knowledgeContextRetriever'

const input = { conversationId: 'conversation', requestMessageId: 'request', requestText: 'Find the field notes.' }

it('preserves the ordinary context and source provenance contract', async () => {
  const controller = new AbortController()
  const retrieve = jest.fn(async () => ({
    prompt: 'Saved field notes.',
    sources: [{ id: ' source ', type: 'knowledge', title: ' Field notes ', documentId: ' document ',
      chunkId: ' chunk ', excerpt: ' Saved excerpt. ', score: 0.5 }],
  }))

  await expect(createKnowledgeContextRetriever({ port: { retrieve } }).retrieve(input, {
    signal: controller.signal,
  })).resolves.toEqual({
    providerContext: 'Saved field notes.',
    sources: [{ id: 'source', kind: 'knowledge', title: 'Field notes', score: 0.5 }],
    citations: [{ id: 'source', type: 'knowledge', title: 'Field notes', documentId: 'document',
      chunkId: 'chunk', excerpt: 'Saved excerpt.', score: 0.5 }],
  })
  expect(retrieve).toHaveBeenCalledWith(input, { signal: controller.signal })
})

it('keeps a pre-cancelled context request side-effect free', async () => {
  const controller = new AbortController()
  controller.abort()
  const retrieve = jest.fn(async () => { throw new Error('Unexpected retrieval.') })

  await expect(createKnowledgeContextRetriever({ port: { retrieve } }).retrieve(input, {
    signal: controller.signal,
  })).resolves.toEqual({ providerContext: '', sources: [] })
  expect(retrieve).not.toHaveBeenCalled()
})

it('observes a started retrieval port whose startup cancels the request', async () => {
  const controller = new AbortController()
  let rejectPort: (error: Error) => void = () => { throw new Error('Port not started.') }
  const pending = new Promise<unknown>((_resolve, reject) => { rejectPort = reject })
  const observation = jest.spyOn(pending, 'then')
  const retrieve = jest.fn(() => { controller.abort(); return pending })

  try {
    await expect(createKnowledgeContextRetriever({ port: { retrieve } }).retrieve(input, {
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' })
    expect(retrieve).toHaveBeenCalledTimes(1)
    expect(observation.mock.calls.some(([, reject]) => typeof reject === 'function')).toBe(true)
  } finally {
    // The test must settle its own port even when the production observer is missing.
    const settled = pending.catch(() => undefined)
    rejectPort(new Error('Late retrieval failure'))
    await settled
    observation.mockRestore()
  }
})
