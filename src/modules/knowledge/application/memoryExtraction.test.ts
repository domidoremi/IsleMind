import { createMemoryExtractionUseCase, parseMemoryExtractionItems, type MemoryExtractionInput } from './memoryExtraction'
import { createMemoryCandidatePersistenceUseCase } from './memoryCandidatePersistence'
import { extractDeterministicStructuredMemoryCandidates } from '../domain/memoryCandidatePolicy'
import type { MemoryCandidateMessage } from '../domain/memoryCandidatePolicy'
import type { PendingMemoryCandidate } from '../contracts'

function deferred<Value>() {
  let resolve!: (value: Value) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<Value>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const flushMemoryWork = () => new Promise<void>(resolve => setImmediate(resolve))

function failedModelFixture() {
  const failure = new Error('Synthetic model extraction failure')
  const diagnostic = deferred<void>(), started = deferred<void>()
  const controller = new AbortController()
  const persist = jest.fn(async () => ['用户偏好：逐项解释'])
  const extraction = createMemoryExtractionUseCase({ persist })
  const input: MemoryExtractionInput = {
    conversationId: 'conversation', memoryEnabled: true, signal: controller.signal,
    messages: [{ id: 'user', role: 'user', status: 'done', content: '我喜欢逐项解释。' }],
    modelExtraction: {
      generate: jest.fn(async () => { throw failure }),
      onFailure: jest.fn(() => { started.resolve(); return diagnostic.promise }),
    },
    sourceDetails: { deterministic: 'deterministic', model: 'model' },
  }
  return { extraction, input, persist, failure, diagnostic, started, controller }
}

it.each(['resolve', 'reject'] as const)('persists deterministic candidates without waiting for diagnostics to %s', async finish => {
  const f = failedModelFixture()
  const request = f.extraction.extract(f.input)
  try {
    await f.started.promise
    await flushMemoryWork()
    expect(f.persist).toHaveBeenCalledWith(expect.objectContaining({
      candidates: [expect.objectContaining({ content: '用户偏好：逐项解释', sourceKind: 'deterministic', sourceMessageIds: ['user'] })],
      cancellationSignal: f.controller.signal,
    }))
    await expect(request).resolves.toEqual(['用户偏好：逐项解释'])
    await expect(f.extraction.extract(f.input)).resolves.toEqual(['用户偏好：逐项解释'])
    expect(f.input.modelExtraction?.onFailure).toHaveBeenCalledTimes(2)
    expect(f.input.modelExtraction?.onFailure).toHaveBeenCalledWith(f.failure)
  } finally {
    if (finish === 'reject') f.diagnostic.reject(new Error('Late diagnostic failure'))
    else f.diagnostic.resolve()
    await request
    await flushMemoryWork()
  }
})

it.each(['cancelled', 'storage-failure'] as const)('reports %s without waiting for diagnostic settlement', async mode => {
  const f = failedModelFixture()
  const storageFailure = new Error('Synthetic memory storage failure')
  if (mode === 'storage-failure') f.persist.mockRejectedValueOnce(storageFailure)
  else f.input.modelExtraction!.onFailure = () => {
    f.controller.abort()
    f.started.resolve()
    return f.diagnostic.promise
  }
  let settled = false, outcome: unknown
  const request = f.extraction.extract(f.input).then(
    value => { settled = true; outcome = value },
    error => { settled = true; outcome = error },
  )
  try {
    await f.started.promise
    await flushMemoryWork()
    expect(settled).toBe(true)
    if (mode === 'cancelled') {
      expect(outcome).toMatchObject({ name: 'AbortError' })
      expect(f.persist).not.toHaveBeenCalled()
    } else {
      expect(outcome).toBe(storageFailure)
      expect(f.persist).toHaveBeenCalledTimes(1)
    }
  } finally {
    f.diagnostic.resolve()
    await request
  }
})

it.each(['model', 'persistence'] as const)('continues to await admitted %s work after cancellation', async stage => {
  const f = failedModelFixture()
  const native = deferred<void>(), started = deferred<void>()
  if (stage === 'model') f.input.modelExtraction!.generate = async () => { started.resolve(); await native.promise; return '[]' }
  else {
    f.input.modelExtraction!.generate = async () => '[]'
    f.persist.mockImplementationOnce(async () => { started.resolve(); await native.promise; return [] })
  }
  let settled = false
  const request = f.extraction.extract(f.input).then(() => { settled = true }, () => { settled = true })
  try {
    await started.promise
    f.controller.abort()
    await flushMemoryWork()
    expect(settled).toBe(false)
  } finally {
    native.resolve()
    f.diagnostic.resolve()
    await request
  }
  if (stage === 'model') expect(f.persist).not.toHaveBeenCalled()
})

function fixture(existing: string[] = []) {
  const writes: PendingMemoryCandidate[] = []
  const generate = jest.fn(async (_transcript: string) => '["用户偏好：使用项目清单"]')
  const extraction = createMemoryExtractionUseCase(createMemoryCandidatePersistenceUseCase({
    async listAll() { return existing.map(content => ({ content })) },
    async addPending(candidate) { writes.push(candidate); return { content: candidate.content } },
  }))
  const extract = (messages: MemoryCandidateMessage[]) => extraction.extract({
    conversationId: 'conversation', messages, memoryEnabled: true, modelExtraction: { generate },
    sourceDetails: { deterministic: 'deterministic', model: 'model' },
  })
  return { writes, generate, extract }
}

const preferences = ['逐项解释', '简洁回答', '清晰标题', '绿色主题', '深色模式']
const saved = preferences.map(value => `用户偏好：${value}`)
const messages = [...preferences, '表格对比'].map((value, index) => ({
  id: `user-${index}`, role: 'user', status: 'done', content: `我喜欢${value}。`,
}))

it('lets a sixth user preference and a model suggestion through after five known preferences', async () => {
  const f = fixture(saved.map(content => `${content}。`))
  expect(await f.extract(messages)).toEqual(['用户偏好：表格对比', '用户偏好：使用项目清单'])
  expect(f.writes[0]).toMatchObject({
    sourceKind: 'deterministic', sourceMessageIds: ['user-5'], value: '表格对比',
  })
  expect(f.writes[1]).toMatchObject({ sourceKind: 'model', scope: { kind: 'user', id: 'local-user' } })
})

it.each(['json', 'lines'])('limits only new distinct suggestions from %s model responses', async format => {
  const f = fixture(saved)
  const fresh = ['先给结论', '中英对照', '短段落', '无序列表', '举例说明', '表格对比'].map(value => `用户偏好：${value}`)
  const items = [...saved, '用户偏好：今天使用中文', fresh[0], ...fresh]
  f.generate.mockResolvedValue(format === 'json' ? JSON.stringify(items) : items.map(item => `- ${item}`).join('\n'))
  expect(await f.extract([{ id: 'user', role: 'user', status: 'done', content: '整理这些偏好。' }])).toEqual(fresh.slice(0, 5))
  expect(f.writes).toHaveLength(5)
})

it('merges late evidence for an admitted candidate without adding a sixth write', async () => {
  const f = fixture()
  f.generate.mockResolvedValue(JSON.stringify([...saved.slice(1), '用户偏好：条理分明', saved[0]]))
  expect(await f.extract(messages)).toEqual(saved)
  expect(f.writes[0]).toMatchObject({
    sourceKind: 'deterministic', confidence: 0.82, sourceMessageIds: messages.map(message => message.id),
  })
})

it('keeps the five-item limit for standalone extraction previews', () => {
  expect(extractDeterministicStructuredMemoryCandidates(messages).map(item => item.content)).toEqual(saved)
  expect(parseMemoryExtractionItems(JSON.stringify([...saved, '用户偏好：表格对比']))).toEqual(saved)
})

it('cancels a queued write without releasing a busy scope or blocking unrelated scopes', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const writes: PendingMemoryCandidate[] = []
  const listAll = jest.fn(async () => writes)
  const persistence = createMemoryCandidatePersistenceUseCase({
    listAll,
    async addPending(candidate) {
      if (candidate.conversationId === 'busy') await gate
      writes.push(candidate)
      return candidate
    },
  })
  const input = {
    conversationId: 'busy', scope: { kind: 'user' as const, id: 'local-user' },
    candidates: [{ content: saved[0], sourceDetail: 'rules', sourceKind: 'deterministic' as const, confidence: 0.82 }],
  }
  const busy = persistence.persist(input)
  const controller = new AbortController()
  const queued = { ...input, conversationId: 'cancelled', cancellationSignal: controller.signal }
  const cancelled = persistence.persist(queued)
  queued.cancellationSignal = new AbortController().signal
  controller.abort()
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
  const follow = persistence.persist({ ...input, conversationId: 'follow', scope: { kind: 'user', id: ' local-user ' } })
  const separate = persistence.persist({
    ...input, conversationId: 'local-user', scope: { kind: 'conversation', id: 'local-user' },
    candidates: [{ ...input.candidates[0], content: saved[1] }],
  })
  expect(await separate).toEqual([saved[1]])
  expect(listAll).toHaveBeenCalledTimes(2)
  release()
  expect(await busy).toEqual([saved[0]])
  expect(await follow).toEqual([])
  expect(writes.map(item => item.conversationId)).toEqual(['local-user', 'busy'])
})

it('rechecks the original candidate and scope after an earlier write fails', async () => {
  const writes: PendingMemoryCandidate[] = []
  const persistence = createMemoryCandidatePersistenceUseCase({
    async listAll() { return [] },
    async addPending(candidate) {
      if (candidate.conversationId === 'first') throw new Error('store unavailable')
      writes.push(candidate)
      return candidate
    },
  })
  const input = {
    conversationId: 'first', scope: { kind: 'user' as const, id: 'local-user' },
    candidates: [{ content: saved[0], sourceDetail: 'rules', sourceKind: 'deterministic' as const, confidence: 0.82 }],
  }
  const first = persistence.persist(input)
  const follow = persistence.persist({ ...input, conversationId: 'second' })
  input.scope.id = 'different-user'
  input.candidates[0].content = saved[1]
  await expect(first).rejects.toThrow('store unavailable')
  expect(await follow).toEqual([saved[0]])
  expect(writes[0]).toMatchObject({ conversationId: 'second', scope: { kind: 'user', id: 'local-user' } })
})

it('limits model memory provenance to its transcript while retaining the separate deterministic sources', async () => {
  const f = fixture()
  const recentMessages: MemoryCandidateMessage[] = Array.from({ length: 3 }, (_, index) => [
    { id: `user-${index}`, role: 'user', status: 'done', content: `Describe landscape ${index}.` },
    { id: `assistant-${index}`, role: 'assistant', status: 'done', content: `Landscape ${index} has open meadows.` },
  ]).flat()
  await f.extract([
    { id: 'older-user', role: 'user', status: 'done', content: '我喜欢逐项解释。' },
    ...recentMessages,
    { id: 'empty-user', role: 'user', status: 'done', content: '   ' },
    { id: 'incomplete-user', role: 'user', status: 'error', content: 'Unfinished request.' },
  ])
  expect(f.generate).toHaveBeenCalledWith(recentMessages.map(message => `${message.role}: ${message.content}`).join('\n'), undefined)
  expect(f.writes.find(candidate => candidate.sourceKind === 'model')).toMatchObject({
    scope: { kind: 'user', id: 'local-user' }, sourceMessageIds: ['user-0', 'user-1', 'user-2'],
  })
  expect(f.writes.find(candidate => candidate.sourceKind === 'deterministic')).toMatchObject({
    content: '用户偏好：逐项解释', sourceMessageIds: ['older-user'],
  })
})

it('keeps both kinds of candidates in the admitted conversation across model generation', async () => {
  const persist = jest.fn(async () => [])
  const extraction = createMemoryExtractionUseCase({ persist })
  const input = {
    conversationId: 'test-chat', conversationMemoryOnly: true, memoryEnabled: true,
    messages: [{ id: 'test-message', role: 'user', status: 'done', content: '我喜欢逐项解释。' }],
    modelExtraction: { generate: async () => '["用户偏好：使用项目清单"]' },
    sourceDetails: { deterministic: 'deterministic', model: 'model' },
  }
  const pending = extraction.extract(input)
  input.conversationId = 'changed-chat'
  input.conversationMemoryOnly = false
  await pending
  expect(persist).toHaveBeenCalledWith(expect.objectContaining({
    conversationId: 'test-chat', scope: { kind: 'conversation', id: 'test-chat' },
    candidates: [
      expect.objectContaining({ sourceKind: 'deterministic', sourceMessageIds: ['test-message'] }),
      expect.objectContaining({ sourceKind: 'model', sourceMessageIds: ['test-message'] }),
    ],
  }))
})

it('does not attach older user sources when only assistant turns remain in the model transcript', async () => {
  const f = fixture()
  await f.extract([
    { id: 'older-user', role: 'user', status: 'done', content: 'Describe a landscape.' },
    ...Array.from({ length: 6 }, (_, index) => ({
      id: `assistant-${index}`, role: 'assistant', status: 'done', content: `Landscape detail ${index}.`,
    })),
  ])
  expect(f.generate.mock.calls[0][0]).not.toContain('user:')
  expect(f.writes).toHaveLength(1)
  expect(f.writes[0]).toMatchObject({ sourceKind: 'model', sourceMessageIds: [] })
})
