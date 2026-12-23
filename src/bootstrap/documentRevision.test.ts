import { documentRevision } from './documentRevision'
import { fallbackProvidersForRequest, ProviderConfigurationConflictError, ProviderContextCapacityError, ProviderExecutionTargetObserverError } from '@/modules/providers'
import type { AIProvider } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'
import type { ProviderRuntimeChatRequest } from '@/modules/providers'
import type { Conversation } from '@/types/chatContracts'
import { documentDraftFromMessage } from '@/modules/documents'
import { readVisibleChatMessageText } from '@/services/chatInternalOutputGuard'

const mockState = {
  providers: [] as AIProvider[], settings: {} as Settings,
  hydrateProviderKey: jest.fn(),
}
const mockChat = { conversations: [] as Conversation[], ensureLoaded: jest.fn() }
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: { getState: () => mockState } }))
jest.mock('@/store/chatStore', () => ({ useChatStore: { getState: () => mockChat } }))
jest.mock('./knowledgeRepository', () => ({ knowledgeRepository: { readLocalSource: jest.fn(), listDocuments: jest.fn() } }))
jest.mock('./providerModelDeploymentFeedback', () => ({ captureProviderModelDeploymentFeedbackScope: () => () => undefined }))
jest.mock('./providerRuntime', () => ({ streamProviderChat: jest.fn() }))
const { streamProviderChat } = jest.requireMock('./providerRuntime')
const { readLocalSource, listDocuments } = jest.requireMock('./knowledgeRepository').knowledgeRepository

beforeEach(() => {
  mockChat.conversations = []
  mockChat.ensureLoaded.mockReset()
  readLocalSource.mockReset()
  listDocuments.mockReset()
  mockState.providers = [{ id: 'local', type: 'openai-compatible', name: 'Local test model', enabled: true,
    apiKey: '', baseUrl: 'http://127.0.0.1:18085/v1', models: ['revision-model'], manualModels: ['revision-model'],
    modelConfigs: [{ id: 'revision-model', name: 'Revision model', provider: 'openai-compatible', contextWindow: 32768, maxTokens: 32768,
      maxOutputTokens: 4096, defaultMaxTokens: 2048, supportsVision: false, supportsFiles: false, chatCompatible: true }],
  }]
  mockState.settings = { providerAllowlist: [], providerBlocklist: [], modelAllowlist: [], modelBlocklist: [],
    payloadPolicyMode: 'block', proxyMode: 'off', remoteCompactMode: 'required', sessionConcurrencyLimit: 1 } as unknown as Settings
  mockState.hydrateProviderKey.mockReset().mockImplementation(async () => ({ ...mockState.providers[0], apiKey: 'synthetic-test-only' }))
  streamProviderChat.mockReset().mockImplementation(async (_request: unknown, _chunk: unknown, done: (value: unknown) => void) => {
    done({ text: 'Proposed body' })
    return { controller: new AbortController(), done: Promise.resolve() }
  })
})

function request() {
  return { draft: { title: 'Report', body: 'Keep this status pending.' }, instruction: 'Make it concise.', sources: [], target: documentRevision.listTargets()[0] }
}

function retainedSourceFixture(raw: string, responseText = false) {
  const conversation: Conversation = { id: 'source-chat', title: 'Reviewed plan', providerId: 'local', model: 'revision-model',
    systemPrompt: '', temperature: 0.2, maxTokens: 512, createdAt: 1, updatedAt: 2, knowledgeSources: ['local-source'],
    messages: [{ id: 'answer', role: 'assistant', status: 'done', timestamp: 2,
      content: responseText ? 'Stale fallback' : raw, ...(responseText ? { responseText: raw } : {}),
      citations: [{ id: 'source-citation', type: 'knowledge', documentId: 'local-source', title: 'Local source' }] }] }
  const message = conversation.messages[0]
  const text = readVisibleChatMessageText(message)
  const draft = documentDraftFromMessage(conversation, { ...message, content: text, responseText: text })
  const source = { type: 'knowledge', document: { id: 'local-source', title: 'Local source', status: 'ready', updatedAt: 3 },
    chunks: [{ id: 'section', documentId: 'local-source', content: 'Current local source' }] }
  mockChat.conversations = [conversation]
  readLocalSource.mockResolvedValue(source)
  return { conversation, message, draft, source, signal: new AbortController().signal }
}

it('loads only the addressed conversation before rechecking a retained source', async () => {
  const conversation: Conversation = { id: 'archived', title: 'Archived plan', providerId: 'local', model: 'revision-model',
    systemPrompt: '', temperature: 0.2, maxTokens: 512, createdAt: 1, updatedAt: 2, knowledgeSources: ['local-source'],
    messages: [{ id: 'answer', role: 'assistant', status: 'done', timestamp: 2, content: 'Retained answer',
      citations: [{ id: 'source-citation', type: 'knowledge', documentId: 'local-source', title: 'Local source' }] }] }
  const draft = documentDraftFromMessage(conversation, conversation.messages[0])
  const { signal } = new AbortController()
  mockChat.ensureLoaded.mockImplementation(async () => { mockChat.conversations = [conversation]; return true })
  readLocalSource.mockResolvedValue({ type: 'knowledge', document: { id: 'local-source', title: 'Local source', status: 'ready', updatedAt: 3 },
    chunks: [{ id: 'section', documentId: 'local-source', content: 'Current local source' }] })

  await expect(documentRevision.readSource(draft.origin!, 'source-citation', signal)).resolves.toMatchObject({ text: expect.stringContaining('Current local source') })
  expect(mockChat.ensureLoaded).toHaveBeenCalledTimes(1)
  expect(mockChat.ensureLoaded).toHaveBeenCalledWith('archived', signal)
  expect(readLocalSource).toHaveBeenCalledWith({ type: 'knowledge', documentId: 'local-source' }, { signal })
  expect(streamProviderChat).not.toHaveBeenCalled()
})

it.each(['content', 'responseText', 'status preamble'] as const)('reuses the visible answer retained from %s when revising with its sources', async kind => {
  const visible = 'Retained answer'
  const raw = kind === 'status preamble' ? `Thinking · ...\n${visible}` : `<think>Draft notes</think>\n${visible}`
  const { message, draft, signal } = retainedSourceFixture(raw, kind === 'responseText')
  const original = { ...message }

  expect(draft.origin?.originalText).toBe(visible)
  const source = await documentRevision.readSource(draft.origin!, 'source-citation', signal)
  await expect(documentRevision.propose({ ...request(), draft, sources: [source] }, signal)).resolves.toBe('Proposed body')
  const sent: ProviderRuntimeChatRequest = streamProviderChat.mock.calls[0][0]
  expect(JSON.parse(sent.messages[0].content as string)).toMatchObject({ document: { body: visible }, sources: [{ text: source.text }] })
  expect(sent.messages[0].content).not.toContain('Draft notes')
  expect(message).toEqual(original)

  readLocalSource.mockClear()
  if (kind === 'responseText') message.responseText = `${raw} changed`
  else message.content = `${raw} changed`
  await expect(documentRevision.readSource(draft.origin!, 'source-citation', signal)).rejects.toMatchObject({ code: 'sourceUnavailable' })
  expect(readLocalSource).not.toHaveBeenCalled()
})

it('still resolves an older document that retained the exact raw answer', async () => {
  const raw = '<think>Draft notes</think>\nRetained answer'
  const { conversation, message, signal } = retainedSourceFixture(raw)
  const draft = documentDraftFromMessage(conversation, message)
  await expect(documentRevision.readSource(draft.origin!, 'source-citation', signal)).resolves.toMatchObject({ text: expect.stringContaining('Current local source') })
  expect(draft.origin?.originalText).toBe(raw)
  expect(message.content).toBe(raw)
  expect(streamProviderChat).not.toHaveBeenCalled()
})

it('only resolves the document catalog for a selected legacy title and rechecks the scene after resolution', async () => {
  const { conversation, draft, source, signal } = retainedSourceFixture('Retained answer')
  conversation.resourceScopeOverride = { schema: 'islemind.conversation-resource-scope.v1', knowledge: 'selected' }
  const chosen = await documentRevision.readSource(draft.origin!, 'source-citation', signal)
  expect(listDocuments).not.toHaveBeenCalled()
  conversation.knowledgeSources = [source.document.title]
  listDocuments.mockImplementationOnce(async () => {
    conversation.resourceScopeOverride = { schema: 'islemind.conversation-resource-scope.v1', knowledge: 'none' }
    return [source.document]
  })
  await expect(documentRevision.propose({ ...request(), draft, sources: [chosen] }, signal)).rejects.toMatchObject({ code: 'sourceUnavailable' })
  expect(listDocuments).toHaveBeenCalledWith({ signal })
  expect(readLocalSource).toHaveBeenCalledTimes(1)
  expect(mockState.hydrateProviderKey).not.toHaveBeenCalled()
  expect(streamProviderChat).not.toHaveBeenCalled()
})

function retainedMemoryFixture() {
  const fixture = retainedSourceFixture('Retained answer')
  const { conversation, message, draft } = fixture
  const citation = { id: 'memory', type: 'memory' as const, title: 'Preference' }
  message.citations = [...(message.citations ?? []), citation]
  draft.origin!.citations.push({ ...citation })
  const memory = { type: 'memory', memory: { id: 'memory', status: 'active', sensitivity: 'normal', updatedAt: 2,
    scope: { kind: 'conversation', id: conversation.id }, content: 'Keep it short.', validFrom: 9, validUntil: 10 } }
  return { ...fixture, citation, memory }
}

it('stops before model preparation if a memory expires while reviewing a second source', async () => {
  const { draft, source, signal, citation, memory } = retainedMemoryFixture()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(9)
  try {
    readLocalSource.mockResolvedValueOnce(memory)
    const first = await documentRevision.readSource(draft.origin!, citation.id, signal)
    const second = await documentRevision.readSource(draft.origin!, 'source-citation', signal)
    readLocalSource.mockResolvedValueOnce(memory).mockImplementationOnce(async () => {
      clock.mockReturnValue(10)
      return source
    })
    await expect(documentRevision.propose({ ...request(), draft, sources: [first, second] }, signal)).rejects.toMatchObject({ code: 'sourceUnavailable' })
    expect(readLocalSource).toHaveBeenCalledTimes(4)
    expect(mockState.hydrateProviderKey).not.toHaveBeenCalled()
    expect(streamProviderChat).not.toHaveBeenCalled()
  } finally { clock.mockRestore() }
})

it('rechecks the visible answer after reading a retained source', async () => {
  const { message, draft, source, signal } = retainedSourceFixture('<think>Draft notes</think>\nRetained answer', true)
  readLocalSource.mockImplementationOnce(async () => {
    message.responseText = '<think>Draft notes</think>\nChanged answer'
    return source
  })
  await expect(documentRevision.readSource(draft.origin!, 'source-citation', signal)).rejects.toMatchObject({ code: 'sourceUnavailable' })
  expect(readLocalSource).toHaveBeenCalledTimes(1)
  expect(streamProviderChat).not.toHaveBeenCalled()
})

it('uses the existing provider runtime with current access/privacy/session policy and explicit single-target, no-tool/no-search settings', async () => {
  const { signal } = new AbortController()
  expect(await documentRevision.propose(request(), signal)).toBe('Proposed body')
  expect(mockState.hydrateProviderKey).toHaveBeenCalledWith('local', { signal, providers: mockState.providers })
  const sent: ProviderRuntimeChatRequest = streamProviderChat.mock.calls[0][0]
  expect(sent).toMatchObject({ model: 'revision-model', stream: false, allowFallback: false, webSearchMode: 'off', remoteCompactEligible: false,
    settings: { payloadPolicyMode: 'block', sessionConcurrencyLimit: 1, remoteCompactMode: 'off', modelContextCompressionEnabled: false, upstreamMaxRetries: 0 } })
  expect(sent.providerToolDeclarations).toBeUndefined()
  expect(sent.attachments).toBeUndefined()
  expect(sent.conversationId).toBeUndefined()
  expect(sent.previousResponseId).toBeUndefined()
  expect(sent.fallbackProviders).toBeUndefined()
  expect(fallbackProvidersForRequest(sent)).toEqual([])
  expect(fallbackProvidersForRequest({ provider: mockState.providers[0], model: 'revision-model' })).toEqual(mockState.providers)
  expect(fallbackProvidersForRequest({ provider: mockState.providers[0], model: 'revision-model', fallbackProviders: [] })).toEqual(mockState.providers)
})

it('requires completion rather than accepting a partial chunk, a failure or a tool call as the proposed body', async () => {
  for (const outcome of ['partial', 'error', 'tool']) {
    streamProviderChat.mockImplementation(async (_request: unknown, chunk: (value: string) => void, done: (value: unknown) => void, error: (value: Error) => void) => {
      chunk('Partial text')
      if (outcome === 'error') { done({ text: 'Looks successful' }); error(new Error('transport failed')) }
      if (outcome === 'tool') done({ text: 'Use a tool', providerToolCalls: [{ id: 'call', name: 'external-effect', arguments: {} }] })
      return { controller: new AbortController(), done: Promise.resolve() }
    })
    await expect(documentRevision.propose(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'generationFailed' })
  }
})

it('rejects a source disabled during model preparation before starting the runtime', async () => {
  const { conversation, draft, signal } = retainedSourceFixture('Retained answer')
  const source = await documentRevision.readSource(draft.origin!, 'source-citation', signal)
  mockState.hydrateProviderKey.mockImplementationOnce(async () => {
    mockChat.conversations = [{ ...conversation, resourceScopeOverride: { schema: 'islemind.conversation-resource-scope.v1', knowledge: 'none' } }]
    return { ...mockState.providers[0], apiKey: 'synthetic-test-only' }
  })
  await expect(documentRevision.propose({ ...request(), draft, sources: [source] }, signal)).rejects.toMatchObject({ code: 'sourceUnavailable' })
  expect(mockState.hydrateProviderKey).toHaveBeenCalledTimes(1)
  expect(streamProviderChat).not.toHaveBeenCalled()
})

it.each([9, 10])('checks the reviewed memory validity window at dispatch time %i', async dispatchTime => {
  const { draft, signal, citation, memory } = retainedMemoryFixture()
  const clock = jest.spyOn(Date, 'now').mockReturnValue(9)
  try {
    readLocalSource.mockResolvedValue(memory)
    const source = await documentRevision.readSource(draft.origin!, citation.id, signal)
    const dispatch = jest.fn()
    streamProviderChat.mockImplementationOnce(async (sent: ProviderRuntimeChatRequest, _chunk: unknown, done: (value: unknown) => void) => {
      clock.mockReturnValue(dispatchTime)
      try { sent.readCurrentDeploymentLimits?.(sent.provider.id, sent.model) }
      catch (error) { throw new ProviderExecutionTargetObserverError(error) }
      dispatch()
      done({ text: 'Proposed body' })
      return { controller: new AbortController(), done: Promise.resolve() }
    })
    const result = documentRevision.propose({ ...request(), draft, sources: [source] }, signal)
    if (dispatchTime === 9) await expect(result).resolves.toBe('Proposed body')
    else await expect(result).rejects.toMatchObject({ code: 'sourceUnavailable' })
    expect(streamProviderChat).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledTimes(dispatchTime === 9 ? 1 : 0)
    expect(readLocalSource).toHaveBeenCalledTimes(2)
  } finally { clock.mockRestore() }
})

it('rechecks target changes during credential hydration without silently rerouting', async () => {
  mockState.hydrateProviderKey.mockImplementation(async () => {
    const original = { ...mockState.providers[0] }
    mockState.providers = [{ ...original, baseUrl: 'http://127.0.0.1:18086/v1' }]
    return original
  })
  await expect(documentRevision.propose(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'targetChanged' })
  expect(streamProviderChat).not.toHaveBeenCalled()
})

it('reports a credential hydration conflict as a changed target', async () => {
  mockState.hydrateProviderKey.mockRejectedValueOnce(new ProviderConfigurationConflictError())
  await expect(documentRevision.propose(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'targetChanged' })
  expect(streamProviderChat).not.toHaveBeenCalled()
})

it('does not tell users to shorten their draft for a provider output cap', async () => {
  const cause = new ProviderContextCapacityError('max_tokens_exceeded')
  streamProviderChat.mockImplementationOnce(async (_request: unknown, _chunk: unknown, _done: unknown, error: (value: Error) => void) => {
    error(cause)
    return { controller: new AbortController(), done: Promise.resolve() }
  })
  await expect(documentRevision.propose(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'generationFailed', cause })
})

it('preserves an unrelated execution target observer failure', async () => {
  const failure = new ProviderExecutionTargetObserverError(new Error('receipt write failed'))
  streamProviderChat.mockRejectedValueOnce(failure)
  await expect(documentRevision.propose(request(), new AbortController().signal)).rejects.toBe(failure)
})

it('shows the configured proxy and excludes denied/disabled models and credential-bearing destinations', () => {
  mockState.settings.proxyMode = 'custom-base-url'
  mockState.settings.proxyBaseUrl = 'http://127.0.0.1:19000/proxy'
  expect(documentRevision.listTargets()[0].proxy).toBe(mockState.settings.proxyBaseUrl)
  mockState.settings.providerBlocklist = ['local']
  expect(documentRevision.listTargets()).toEqual([])
  mockState.settings.providerBlocklist = []
  mockState.providers[0].enabled = false
  expect(documentRevision.listTargets()).toEqual([])
  mockState.providers[0].enabled = true
  mockState.providers[0].baseUrl = 'https://example.test/v1?token=synthetic-private-marker'
  expect(documentRevision.listTargets()).toEqual([])
})

it('reports the runtime context overflow without changing the draft', async () => {
  const reviewed = request()
  Object.freeze(reviewed.draft)
  streamProviderChat.mockRejectedValueOnce(new ProviderContextCapacityError('context_capacity'))
  await expect(documentRevision.propose(reviewed, new AbortController().signal)).rejects.toMatchObject({ code: 'inputTooLong' })
  expect(reviewed.draft.body).toBe('Keep this status pending.')
})

it('propagates cancellation to the runtime and does not accept a late terminal callback', async () => {
  const controller = new AbortController()
  streamProviderChat.mockImplementation(async (sent: ProviderRuntimeChatRequest, _chunk: unknown, done: (value: unknown) => void) => {
    controller.abort()
    expect(sent.signal?.aborted).toBe(true)
    done({ text: 'Late text' })
    return { controller: new AbortController(), done: Promise.resolve() }
  })
  await expect(documentRevision.propose(request(), controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
})
