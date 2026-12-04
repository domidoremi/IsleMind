import { previewDraftContextCapacity, readDraftContextTextAttachments } from './contextCapacityDraftRuntime'
import { previewContextCompactionThreshold, projectContextCapacity, ASSISTANT_CONTEXT_PLAN_RECEIPT_SCHEMA } from '@/modules/assistant-runtime'
import { useSettingsStore } from '@/store/settingsStore'
import { getModelConfig } from '@/types/modelCatalog'
import { emitRuntimeEvent } from '@/services/runtimeEvents'
import { decideRemoteCompact } from './providerRemoteCompact'
import { resolveGenerationParameterSources } from '@/core'
import { resolveProviderModelParametersForDispatch } from './providerModelParameterRuntime'
import { providerRequestSerializer } from './providerRequestBinding'
import type { Attachment, Conversation } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'

jest.mock('@/services/runtimeEvents', () => ({ emitRuntimeEvent: jest.fn() }))
const mockGetDocument = jest.fn()
jest.mock('./documentLibrary', () => ({ documentLibrary: { get: (...args: unknown[]) => mockGetDocument(...args) } }))
jest.mock('./providerRemoteCompact', () => {
  const actual = jest.requireActual('./providerRemoteCompact')
  return { ...actual, decideRemoteCompact: jest.fn(actual.decideRemoteCompact) }
})

const provider: AIProvider = {
  id: 'current-connection', name: 'Current connection', type: 'openai-compatible', wireProtocol: 'openai-compatible',
  presetId: 'custom-endpoint', baseUrl: 'https://context-fixture.invalid/v1', apiKey: '', enabled: true,
  models: ['small', 'large'], manualModels: ['small', 'large'],
  modelAliases: [{ alias: 'daily', model: 'small' }],
  modelConfigs: ['small', 'large'].map(id => ({
    ...getModelConfig(id, 'openai-compatible'), id, source: 'remote', contextWindow: id === 'small' ? 4096 : 32768,
    maxOutputTokens: 1024, defaultMaxTokens: 512, supportsTools: false,
  })),
}
const conversation: Conversation = {
  id: 'chat-context', title: 'Context fixture', providerId: provider.id, model: 'daily',
  systemPrompt: 'A private system instruction.', temperature: 1, maxTokens: 512, createdAt: 1, updatedAt: 1,
  messages: [
    { id: 'question', role: 'user', content: 'Earlier question.', timestamp: 1, status: 'done' },
    { id: 'answer', role: 'assistant', content: 'Earlier answer.', responseText: 'Visible answer.', timestamp: 2, status: 'done' },
  ],
}
const settings = { ...useSettingsStore.getState().settings, language: 'en' as const, remoteCompactMode: 'off' as const }
const draft = { ready: true, text: 'Current private draft.', attachmentCount: 0 }

function preview(overrides: Partial<Parameters<typeof previewDraftContextCapacity>[0]> = {}) {
  return previewDraftContextCapacity({ conversation, provider, settings, draft, capturedAt: 100, ...overrides })
}

beforeEach(() => jest.clearAllMocks())

it('uses the current requested alias, upstream model, budget and committed draft without changing the recorded plan', () => {
  const historical = projectContextCapacity({
    runId: 'historical-run', capturedAt: 10,
    receipt: {
      schema: ASSISTANT_CONTEXT_PLAN_RECEIPT_SCHEMA, providerId: 'historical-provider', model: 'historical-model',
      budget: { modelContextWindow: 128000, requestBudgetTokens: 80000, contextPromptTokens: 0, estimatedInputTokens: 20, fixedTokens: 10, messageTokens: 20, includedFragmentTokens: 30, originalFragmentTokens: 30, totalTokenCap: 80000, activeContextTokens: 30, tokensUntilCompaction: 79970 },
      compression: { triggered: false, strategy: 'none', triggerReason: 'disabled_or_unneeded', sourceMessageCount: 0, keptMessageCount: 0, sourceTokens: 0, compressedTokens: 0, estimatedSavedTokens: 0, compressionRatio: 0, summaryTokens: 0, summarySectionCount: 0 },
      sourceManifest: [], failureCodes: [],
    },
  })
  const frozenHistory = JSON.stringify(historical)
  const before = JSON.stringify({ conversation, provider, settings, draft })
  const first = preview()
  expect(first.kind).toBe('ready')
  if (first.kind !== 'ready') throw new Error('Expected a preview')
  expect(first.requestedModel).toBe('daily')
  expect(first.view).toMatchObject({ providerId: provider.id, model: 'small', contextWindowTokens: 4096, capturedAt: 100, measurement: 'estimated' })
  const changed = preview({ conversation: { ...conversation, model: 'large' }, draft: { ...draft, text: 'More draft text. '.repeat(100) } })
  if (changed.kind !== 'ready') throw new Error('Expected a preview')
  expect(changed.view.contextWindowTokens).toBe(32768)
  expect(changed.view.usedTokens).toBeGreaterThan(first.view.usedTokens)
  expect(JSON.stringify(historical)).toBe(frozenHistory)
  expect(JSON.stringify({ conversation, provider, settings, draft })).toBe(before)
  expect(emitRuntimeEvent).not.toHaveBeenCalled()
})

it('reserves the selected alias output override that dispatch sends, unless the chat explicitly overrides it', () => {
  const selectedProvider: AIProvider = {
    ...provider,
    modelConfigs: provider.modelConfigs!.map(config => ({ ...config, supportedParameters: ['max_tokens'] })),
    modelParameterOverrides: { schema: 'islemind.provider-model-parameters.v1', models: { daily: { maxTokens: 2048 } } },
  }
  const inherited = { ...conversation, generationParameterOverrides: {} }
  const explicit = { ...conversation, generationParameterOverrides: { maxTokens: true } }
  const effective = resolveProviderModelParametersForDispatch({
    provider: selectedProvider, model: 'small', requestedModel: 'daily',
    messages: [{ role: 'user' as const, content: draft.text }], maxTokens: inherited.maxTokens,
    generationParameterSources: resolveGenerationParameterSources({ values: inherited, overrides: inherited.generationParameterOverrides }),
  })
  const outputLimit = providerRequestSerializer.serialize(effective).body.max_tokens
  expect(outputLimit).toBe(1024)

  const inheritedView = preview({ provider: selectedProvider, conversation: inherited })
  const explicitView = preview({ provider: selectedProvider, conversation: explicit })
  if (inheritedView.kind !== 'ready' || explicitView.kind !== 'ready') throw new Error('Expected draft estimates')
  expect(inheritedView.view).toMatchObject({ providerId: selectedProvider.id, model: 'small' })
  expect(inheritedView.requestedModel).toBe('daily')
  expect(explicitView.view.inputBudgetTokens - inheritedView.view.inputBudgetTokens).toBe(Number(outputLimit) - explicit.maxTokens)
})

it('uses the configured credential’s saved window and output cap without assuming which key rotation will choose', () => {
  const connection: AIProvider = {
    ...provider,
    modelConfigs: provider.modelConfigs!.map(config => ({ ...config, contextWindow: 32768, supportedParameters: ['max_tokens'] })),
    modelParameterOverrides: { schema: 'islemind.provider-model-parameters.v1', models: { daily: { maxTokens: 512 } } },
    credentialGroups: ['small-window', 'large-window'].map(id => ({ id, label: id, enabled: true, availableModels: ['small'] })),
    modelDeploymentObservations: { schema: 'islemind.provider-model-observations.v2', models: { small: [
      { credentialGroupId: 'small-window', contextWindow: 1000, maxOutputTokens: 128, observedAt: 1 },
      { credentialGroupId: 'large-window', contextWindow: 6000, observedAt: 1 },
    ] } },
  }
  function estimate(credentialSelection?: AIProvider['credentialSelection'], overrides: Partial<AIProvider> = {}) {
    const result = preview({ provider: { ...connection, credentialSelection, ...overrides } })
    if (result.kind !== 'ready') throw new Error('Expected a draft estimate')
    return result.view
  }
  expect(estimate({ strategy: 'balanced', preferredGroupId: 'small-window' }))
    .toMatchObject({ status: 'measured', contextWindowTokens: 1000, inputBudgetTokens: 572 })
  expect(estimate({ strategy: 'balanced', preferredGroupId: 'large-window' }))
    .toMatchObject({ status: 'measured', contextWindowTokens: 6000, inputBudgetTokens: 3688 })
  expect(estimate({ strategy: 'least-recently-used' })).toMatchObject({ status: 'unmeasured', contextWindowTokens: 0 })
  expect(estimate({ strategy: 'balanced', preferredGroupId: 'new-key' }, {
    credentialGroups: [connection.credentialGroups![0]!, { id: 'new-key', label: 'New key', enabled: true, availableModels: ['small'] }],
  })).toMatchObject({ status: 'unmeasured', contextWindowTokens: 0 })
  expect(estimate(undefined, { credentialGroups: [connection.credentialGroups![0]!] }))
    .toMatchObject({ status: 'measured', contextWindowTokens: 1000 })
  expect(emitRuntimeEvent).not.toHaveBeenCalled()
})

it('does not treat the stored connection’s window as the budget of a rotating connection group', () => {
  const primary = { providerId: provider.id, model: 'daily' }
  const result = preview({ conversation: { ...conversation, routingPlan: {
    schema: 'islemind.model-routing-plan.v1', id: 'group-plan', name: 'Same model', mode: 'group', crossProvider: 'allow', primary,
    group: { model: 'small', strategy: 'round-robin', members: [primary, { providerId: 'another-connection', model: 'small' }] },
  } } })
  if (result.kind !== 'ready') throw new Error('Expected a draft estimate')
  expect(result.view).toMatchObject({ status: 'unmeasured', contextWindowTokens: 0 })
  expect(result.view.usedTokens).toBeGreaterThan(0)
})

it('preserves an unknown model window instead of filling in the last request window', () => {
  const unknown = { ...provider, modelConfigs: provider.modelConfigs!.map(config => ({ ...config, contextWindow: 0 })) }
  const result = preview({ provider: unknown })
  expect(result.kind).toBe('ready')
  if (result.kind !== 'ready') throw new Error('Expected a preview')
  expect(result.view.status).toBe('unmeasured')
  expect(result.view.contextWindowTokens).toBe(0)
  expect(result.view.failureCodes).not.toContain('context_budget_overrun')
})

it('does not present an inferred provider-family default as a confirmed model window', () => {
  const result = preview({ provider: { ...provider, modelConfigs: [] } })
  if (result.kind !== 'ready') throw new Error('Expected a preview')
  expect(result.view.status).toBe('unmeasured')
  expect(result.view.contextWindowTokens).toBe(0)
  expect(result.view.usedRatio).toBe(0)
  expect(result.view.failureCodes).not.toContain('context_budget_overrun')
})

it.each(['openai', 'openai-compatible'] as const)('plans the selected %s Responses protocol without executing remote compaction', type => {
  const responsesProvider: AIProvider = {
    ...provider, type,
    capabilities: {
      chat: true, streaming: true, modelList: true, vision: false, files: false,
      audioInput: false, audioTranscription: false, speech: false, nativeSearch: false,
      reasoningEffort: false, topP: true, responsesApi: true,
    },
    modelConfigs: provider.modelConfigs!.map(config => ({ ...config, preferredEndpoint: 'responses' })),
  }
  expect(preview({ provider: responsesProvider }).kind).toBe('ready')
  expect(decideRemoteCompact).toHaveBeenCalledWith(expect.objectContaining({ usesOpenAIResponses: true }))
  expect(emitRuntimeEvent).not.toHaveBeenCalled()
})

it.each([true, false])('keeps the draft estimate local with saved required compaction (native support: %s)', nativeSupported => {
  const responsesProvider: AIProvider = {
    ...provider,
    type: nativeSupported ? 'openai' : 'openai-compatible',
    wireProtocol: nativeSupported ? undefined : 'openai-compatible',
    presetId: nativeSupported ? 'openai' : 'custom-endpoint',
    capabilities: {
      chat: true, streaming: true, modelList: true, vision: false, files: false,
      audioInput: false, audioTranscription: false, speech: false, nativeSearch: false,
      reasoningEffort: false, topP: true, responsesApi: true, remoteCompact: true,
    },
    modelConfigs: provider.modelConfigs!.map(config => ({ ...config, preferredEndpoint: 'responses' })),
  }
  const saved = Object.freeze({ ...settings, remoteCompactMode: 'required' as const, remoteCompactThreshold: 0.9, modelContextCompressionEnabled: true })
  const decide = jest.requireActual<typeof import('./providerRemoteCompact')>('./providerRemoteCompact').decideRemoteCompact
  // Verify the fixture itself would admit or block an actual required decision.
  expect(decide({ provider: responsesProvider, model: 'small', messages: [], usesOpenAIResponses: true, settings: saved }))
    .toMatchObject({ required: true, supported: nativeSupported, nativeServerCompact: nativeSupported,
      strategy: nativeSupported ? 'native-openai-responses' : 'none' })

  const longConversation: Conversation = {
    ...conversation,
    messages: Array.from({ length: 14 }, (_, index) => ({
      id: `history-${index}`, role: index % 2 === 0 ? 'user' : 'assistant', status: 'done', timestamp: index,
      content: `Archive entry ${index}. `.repeat(60),
    })),
  }
  const result = preview({ conversation: longConversation, provider: responsesProvider, settings: saved })
  const local = preview({ conversation: longConversation, provider: responsesProvider, settings: { ...saved, remoteCompactMode: 'off' } })
  if (result.kind !== 'ready' || local.kind !== 'ready') throw new Error('Expected local estimates')
  expect(result).toEqual(local)
  expect(result.view).toMatchObject({
    contextWindowTokens: 4096, measurement: 'estimated',
    contextPolicy: { mode: 'off', enabled: false, strategy: 'local-structured-v2', threshold: 0.9, source: 'global', modelSummaryEnabled: true },
    compression: { triggered: true, strategy: 'structured-v2' },
    failureCodes: [],
  })
  const trial = previewContextCompactionThreshold(result.view, saved.remoteCompactThreshold)
  expect(trial).toMatchObject({ reached: true })
  expect(result.view.estimatedMessageTokens).toBeLessThan(trial!.estimatedMessageTokens)
  expect(result.view.segments.some(segment => segment.type === 'remote_compact_state')).toBe(false)
  expect(saved.remoteCompactMode).toBe('required')
  expect(emitRuntimeEvent).not.toHaveBeenCalled()
})

it('keeps attachment cost unmeasured and returns no draft, message, system or attachment bodies', () => {
  const result = preview({ draft: { ...draft, attachmentCount: 2 } })
  if (result.kind !== 'ready') throw new Error('Expected a preview')
  expect(result.view.segments.find(segment => segment.type === 'attachments')).toMatchObject({ tokens: 0, unmeasuredSourceCount: 2 })
  const encoded = JSON.stringify(result)
  for (const secret of [conversation.systemPrompt, draft.text, 'Earlier question.', 'Visible answer.']) {
    expect(encoded).not.toContain(secret)
  }
  expect(emitRuntimeEvent).not.toHaveBeenCalled()
})

it('honors the conversation threshold while leaving global settings and historical sources untouched', () => {
  const result = preview({ conversation: { ...conversation, contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: 0.65 } } })
  if (result.kind !== 'ready') throw new Error('Expected a preview')
  expect(result.view.contextPolicy).toMatchObject({ threshold: 0.65, source: 'conversation' })
  expect(settings.remoteCompactThreshold).not.toBe(0.65)
})

it('previews the saved threshold against the same long history that triggered local compression', () => {
  const threshold = 1.1
  const result = preview({
    conversation: {
      ...conversation,
      contextPolicyOverride: { schema: 'islemind.conversation-context-policy.v1', remoteCompactThreshold: threshold },
      messages: Array.from({ length: 14 }, (_, index) => ({
        id: `history-${index}`, role: index % 2 === 0 ? 'user' : 'assistant', status: 'done', timestamp: index,
        content: `Archive entry ${index}. `.repeat(60),
      })),
    },
    settings: { ...settings, remoteCompactMode: 'auto' },
  })
  if (result.kind !== 'ready') throw new Error('Expected a preview')
  expect(result.view.compression.triggered).toBe(true)
  const decisionInput = jest.mocked(decideRemoteCompact).mock.calls.at(-1)![0]
  const outcome = previewContextCompactionThreshold(result.view, threshold)
  expect(outcome?.estimatedMessageTokens).toBe(decisionInput.estimatedInputTokens)
  expect(outcome?.reached).toBe(true)
  expect(result.view.estimatedMessageTokens).toBeLessThan(outcome!.thresholdTokens)
})

it.each(['streaming', 'sending'] as const)('declines to estimate during an active %s response', status => {
  expect(preview({ conversation: { ...conversation, messages: [...conversation.messages, { id: 'active', role: 'assistant', content: 'In progress', status, timestamp: 3 }] } })).toEqual({ kind: 'draft-busy' })
})

it('requires a loaded draft and the exact current connection', () => {
  expect(preview({ draft: undefined })).toEqual({ kind: 'draft-unavailable' })
  expect(preview({ draft: { ...draft, ready: false } })).toEqual({ kind: 'draft-unavailable' })
  expect(preview({ provider: undefined })).toEqual({ kind: 'draft-unbound' })
  expect(preview({ provider: { ...provider, id: 'another-connection' } })).toEqual({ kind: 'draft-unbound' })
})

const textAttachment: Attachment = { id: 'saved-doc', type: 'text', uri: '', name: 'Saved document', size: 0, mimeType: 'text/plain',
  textSnapshot: { schema: 'islemind.document-attachment.v1', documentId: 'doc', revision: 'r1', title: 'Saved document',
    text: '私有正文 😀 '.repeat(80), updatedAt: 2 } }

it('declines incomplete document input without reading it or presenting a partial estimate', () => {
  const selected = { ...textAttachment, textSnapshot: undefined, savedDocumentId: 'doc' }
  expect(preview({ draft: { ...draft, attachmentCount: 1, textAttachments: [selected] } })).toEqual({ kind: 'draft-documents-failed' })
  expect(preview({ draft: { ...draft, attachmentCount: 1, textAttachments: [{ ...selected, savedDocumentId: undefined }] } })).toEqual({ kind: 'draft-documents-failed' })
  expect(mockGetDocument).not.toHaveBeenCalled()
})

it('counts captured document bodies inside message estimates once and keeps binary costs unmeasured', () => {
  const result = preview({ draft: { ...draft, attachmentCount: 2, textAttachments: [textAttachment] } })
  const without = preview()
  const history = preview({ conversation: { ...conversation, messages: conversation.messages.map(message => message.role === 'user'
    ? { ...message, attachments: [textAttachment] } : message) } })
  if (result.kind !== 'ready' || without.kind !== 'ready' || history.kind !== 'ready') throw Error('Expected preview')
  expect(result.view.usedTokens).toBeGreaterThan(without.view.usedTokens)
  expect(history.view.usedTokens).toBeGreaterThan(without.view.usedTokens)
  expect(history.historyTextDocumentCount).toBe(1)
  expect(result.textDocuments).toEqual([expect.objectContaining({ documentId: 'doc', characters: Array.from(textAttachment.textSnapshot!.text).length,
    estimatedTokens: expect.any(Number) })])
  expect(result.view.segments.find(segment => segment.type === 'attachments')).toMatchObject({ tokens: 0, unmeasuredSourceCount: 1 })
  expect(history.view.segments.find(segment => segment.type === 'attachments')).toBeUndefined()
  expect(JSON.stringify(result)).not.toContain('私有正文')
  expect(JSON.stringify(history)).not.toContain('私有正文')
  expect(mockGetDocument).not.toHaveBeenCalled()
  expect(emitRuntimeEvent).not.toHaveBeenCalled()
})

function createNativeStyleAbortController() {
  const signal = { aborted: false }
  return { signal: signal as AbortSignal, abort: () => { signal.aborted = true } }
}

it.each([
  ['standard', () => new AbortController()],
  ['native-style', createNativeStyleAbortController],
] as const)('reads committed documents only on explicit preparation with a %s signal, keeping selections unchanged', async (_, createController) => {
  const selected = { ...textAttachment, textSnapshot: undefined, savedDocumentId: 'doc', name: 'Old label' }
  const value = { schema: 'islemind.saved-document.v2', id: 'doc', revision: 'r2', title: 'Current saved title',
    body: 'Current committed body', createdAt: 1, updatedAt: 4 }
  mockGetDocument.mockResolvedValue(value)
  const controller = createController()
  expect(await readDraftContextTextAttachments([], { signal: controller.signal })).toEqual([])
  expect(mockGetDocument).not.toHaveBeenCalled()
  const prepared = await readDraftContextTextAttachments([selected], { signal: controller.signal })
  expect(prepared[0].textSnapshot).toMatchObject({ revision: 'r2', title: value.title, text: value.body })
  expect(mockGetDocument).toHaveBeenCalledWith('doc', { signal: controller.signal })
  expect(selected).toMatchObject({ name: 'Old label', savedDocumentId: 'doc', textSnapshot: undefined })
  mockGetDocument.mockClear()
  expect(await readDraftContextTextAttachments(prepared, { signal: controller.signal })).toEqual(prepared)
  expect(mockGetDocument).not.toHaveBeenCalled()
  controller.abort()
  await expect(readDraftContextTextAttachments([selected], { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  expect(mockGetDocument).not.toHaveBeenCalled()
})
