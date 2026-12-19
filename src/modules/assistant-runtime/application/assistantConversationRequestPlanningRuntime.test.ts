import { createAssistantConversationRequestPlanningRuntime } from './assistantConversationRequestPlanningRuntime'

test.each([false, true])('passes the reply signal to the compact-state lookup (aborted=%s)', async aborted => {
  const controller = new AbortController()
  if (aborted) controller.abort()
  const lookupStopped = new Error('stop after observing the lookup input')
  const resolvePreviousCompactState = jest.fn(async (_input: { readonly signal?: AbortSignal }) => { throw lookupStopped })
  const unexpected = (): never => { throw new Error('planning must stop at the lookup') }
  const runtime = createAssistantConversationRequestPlanningRuntime({
    assembleContext: () => ({
      retrievalSources: [], contextSources: [],
      counts: { memory: 0, knowledge: 0, web: 0, tools: 0 }, trace: {},
    }),
    admitNativeSearch: () => ({
      kind: 'skipped' as const, webSearchMode: 'off', requestedMode: 'off',
      nativeSearchSupported: false, displayState: 'disabled' as const,
    }),
    buildSystemPrompt: () => 'system',
    resolvePreviousCompactState,
    planContext: unexpected,
    recordCompactUsage: unexpected,
    emitRuntimeEvent: async () => undefined,
    traceId: () => 'native-search',
    now: () => 100,
    translate: key => key,
    buildTrace: trace => trace,
    completeTrace: trace => trace,
    recordTrace: () => undefined,
    projectTerminalFailure: unexpected,
  })

  await expect(runtime.plan({
    conversationId: 'conversation', assistantMessageId: 'assistant',
    retrievedContext: undefined, webSources: [], mcpPrompt: '', mcpToolCount: 0,
    provider: { id: 'provider', type: 'openai' }, modelConfig: { contextWindow: 4096 },
    requestedSearchMode: 'off', sendableAttachments: [],
    runtimeConversation: { model: 'model', systemPrompt: '', maxTokens: 100 },
    settings: { language: 'en' }, sourceMessages: [],
    providerToolCount: 0, upstreamModel: 'model', signal: controller.signal,
  })).rejects.toBe(lookupStopped)

  expect(resolvePreviousCompactState).toHaveBeenCalledTimes(1)
  expect(resolvePreviousCompactState).toHaveBeenCalledWith(expect.objectContaining({
    conversationId: 'conversation', providerId: 'provider', model: 'model',
  }))
  expect(resolvePreviousCompactState.mock.calls[0]?.[0].signal).toBe(controller.signal)
})
