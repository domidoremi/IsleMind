// Regression: real Harness + Rich composition, isolated persistence/fake transport; no device or live model evidence.
import assert from 'node:assert/strict';
import { mock, spyOn } from 'bun:test';
import { createAssistantRuntime } from '../src/modules/assistant-runtime/runtime.ts';
import { createInMemoryRunStore } from '../src/modules/assistant-runtime/testing/inMemoryRunStore.ts';
import { createAssistantConversationDurableExecutionRuntime } from '../src/modules/assistant-runtime/application/assistantConversationDurableExecutionRuntime.ts';
import { createAssistantConversationProviderStreamingRuntime } from '../src/modules/assistant-runtime/application/assistantConversationProviderStreamingRuntime.ts';
import { getActiveStream, setActiveStream, clearActiveStream } from '../src/services/chatStreamLifecycle.ts';
const persistence = createInMemoryRunStore();
const projectedConversations = [];
const recovered = [];
const errors = [];
let currentId = 'conv';
const confirmationEvents = [];
let ownsReply = true;
const coreRuntime = createAssistantRuntime({ clock: { now: () => 1 }, ids: { next: x => x + '-id' }, persistence, providerGateway: { describe: () => undefined, async *stream() {} } });
mock.module('../src/bootstrap/applicationAssistantRuntime.ts', () => ({ applicationAssistantRuntime: coreRuntime, assistantRunPersistence: persistence }));
const continuationDisconnect = new Error('tool continuation disconnected');
let continuationScenario;
let textAtFirstTurnStop;
mock.module('../src/bootstrap/providerRuntime.ts', () => ({
  createProviderRuntimeAdapter() {
    let turns = 0;
    return { async *stream() {
      if (++turns === 1 && continuationScenario === 'native') {
        yield { type: 'text-delta', text: 'Looking up' };
        yield { type: 'tool-call', toolCallId: 'second', toolName: 'lookup', arguments: {} };
        yield { type: 'text-delta', text: ' more' };
        return;
      }
      if (turns === 1 && continuationScenario.startsWith('tagged')) {
        yield { type: 'text-delta', text: '<islemind_to' };
        yield { type: 'text-delta', text: 'ol_call>{}</islemind_tool_call>' };
        if (continuationScenario === 'tagged-disconnect') throw continuationDisconnect;
        return;
      }
      yield { type: 'text-delta', text: 'NEW' };
      throw continuationDisconnect;
    } };
  },
  async streamProviderChat(_request, onChunk, onDone, onError) {
    if (continuationScenario?.startsWith('first-')) {
      onChunk('OLD <islemind_to');
      await Promise.resolve();
      onChunk('ol_call>');
      onChunk('{}');
      getActiveStream('conv').flush();
      textAtFirstTurnStop = useChatStreamingStore.getState().getStreamingText('conv', 'answer');
      onError(continuationDisconnect);
      return { controller: new AbortController(), done: Promise.resolve() };
    }
    onChunk('OLD');
    onDone({ text: 'OLD', providerToolCalls: [{ callId: 'call', name: 'lookup', arguments: {} }] });
    return { controller: new AbortController(), done: Promise.resolve() };
  },
  toRuntimeChatRequest: () => ({}),
}));
mock.module('../src/bootstrap/conversationAssistantProviderDispatchRuntime.ts', () => ({ conversationAssistantProviderDispatchRuntime: {} }));
mock.module('../src/bootstrap/conversationContextSummaryRuntime.ts', () => ({ prepareConversationContextSummary: async () => undefined }));
mock.module('../src/bootstrap/assistantRunGovernance.ts', () => ({ assistantRunBudgetStore: {} }));
mock.module('../src/bootstrap/providerRichContinuationBinding.ts', () => ({ captureProviderRichContinuationBinding() { throw new Error('Unexpected provider route'); } }));
mock.module('../src/modules/tasks', () => ({ finishConversationTaskActivityForMessage() {} }));
mock.module('../src/i18n/service.ts', () => ({ st: x => x }));
mock.module('../src/store/chatStore.ts', () => ({ useChatStore: { getState: () => ({
  conversations: projectedConversations, currentId, setError: message => errors.push(message),
  updateMessage(conversationId, messageId, patch) {
    const conversation = projectedConversations.find(item => item.id === conversationId);
    Object.assign(conversation.messages.find(message => message.id === messageId), patch);
  },
  commitStreamingContent(conversationId, messageId, content) {
    this.updateMessage(conversationId, messageId, { content, responseText: content });
  },
  commitStreamingTraceSnapshot() {},
  upsertMessageTrace() { confirmationEvents.push('trace'); },
  transitionMessageLifecycle() { confirmationEvents.push('lifecycle'); },
}) } }));
mock.module('../src/presentation/features/conversations/plainChatProjection.ts', () => ({
  async projectPendingModelOperation(state, pending) {
    confirmationEvents.push('project');
    if (pending.runId.endsWith('-during-write')) ownsReply = false;
    confirmationEvents.push(state.isCurrent?.());
  },
  async recoverChatProjection(run, isCurrent) {
    const observation = [run.id, run.status, isCurrent()];
    recovered.push(observation);
    if (run.id.endsWith('-retry')) {
      setActiveStream('conv', { controller: new AbortController(), messageId: 'answer' });
      observation.push(isCurrent());
    }
    if (run.id.endsWith('-other-chat')) currentId = 'other';
    if (run.id.endsWith('-flush-error') || currentId === 'other') throw new Error('Message flush failed');
  },
}));
const { createConversationAssistantDurableExecutionRuntime } = await import('../src/bootstrap/conversationAssistantDurableExecutionRuntime.ts');
const { useChatStreamingStore } = await import('../src/store/chatStreamingStore.ts');
const clearStreaming = spyOn(useChatStreamingStore.getState(), 'clearStreaming').mockImplementation(() => confirmationEvents.push('clear'));
const results = [];
for (const [operation, pending] of [['pause'], ['pause', 'retry'], ['cancel'], ['external'], ['ui-stop'],
  ['pause', 'flush-error'], ['pause', 'other-chat'],
  ['pause', 'failure'], ['pause', 'success'], ['external', 'failure'], ['ui-stop', 'success'], ['none', 'failure'],
  ['none', 'disconnect'], ['none', 'silent'], ['none', 'replaced'], ['none', 'retry-after-flush'],
  ['none', 'retry-after-error'], ['startup', 'before-stream'], ['startup', 'throw'],
  ['startup', 'after-error'], ['startup', 'after-success']]) {
  currentId = 'conv';
  const caller = new AbortController();
  let resolveDone;
  let rejectDone;
  const providerDone = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  const disconnect = new Error('connection closed');
  let reportProviderError;
  let transportSignal;
  let providerRequest;
  const events = [];
  const id = 'rich-'+operation+'-proof' + (pending ? '-' + pending : '');
  let lifecycle;
  const projections = [];
  const unsubscribe = coreRuntime.subscribe(({run, journalEntry}) => { if (run.id === id) events.push(journalEntry?.type+':'+run.status); });
  const provider = { id: 'fixture', type: 'openai', name: 'Fixture', enabled: true, apiKey: '', models: ['gpt-4o'] };
  const context = { schema: 'islemind.context-snapshot.v1', id: 'snapshot', createdAt: 1, conversationMessageIds: [], memoryIds: [], knowledgeSourceIds: [], attachmentIds: [], approvedToolContextIds: [] };
  const bridge = createConversationAssistantDurableExecutionRuntime({
    durableExecutionRuntime: createAssistantConversationDurableExecutionRuntime({ ids: { next: x => x + '-id' }, activityRuntime: coreRuntime }),
    providerDispatchRuntime: {
      prepare(input) { return { request: { provider, conversationId: 'conv', model: 'gpt-4o', systemPrompt: 'system', contextPrompt: 'retrieved context', messages: [{ role: 'user', content: 'hello' }], attachments: [], maxTokens: 100, generationParameterSources: {}, webSearchMode: 'off' } }; },
      async dispatchPrepared(input, prepared) {
        if (pending === 'before-stream') throw disconnect;
        assert.equal(prepared.request.generationParameterSources.maxTokens, 'internal-policy');
        assert.equal(prepared.request.maxTokens, 100);
        providerRequest = prepared.request;
        lifecycle = input.buildStreamLifecycle({});
        transportSignal = prepared.request.signal;
        if (transportSignal !== input.requestController.signal) throw new Error('Mismatched dispatch signals');
        transportSignal.addEventListener('abort', () => resolveDone());
        if (operation === 'none' || operation === 'startup') {
          const streaming = createAssistantConversationProviderStreamingRuntime({
            createProjection: () => ({ flush() {} }),
            async dispatch(_request, _chunk, onDone, onError) {
              if (operation === 'startup') {
                if (pending === 'after-error') onError(new Error('provider failure'));
                if (pending === 'after-success') onDone({ text: 'answer' });
                throw disconnect;
              }
              reportProviderError = onError;
              return { controller: input.requestController, done: providerDone };
            },
            getActiveStream, setActiveStream, clearActiveStream, isMessageCancelled: () => false,
          });
          return { kind: 'dispatched', streamingOutcome: await streaming.start({ ...input, ...lifecycle, request: prepared.request }) };
        }
        return { kind: 'dispatched', streamingOutcome: { kind: 'started', handle: { controller: input.requestController, done: providerDone } } };
      }
    },
    createContextSnapshot: async () => ({ ok: true, value: { snapshot: context } }),
    projectStartFailure() { projections.push('generic failure'); },
  });
  const modelOperationSession = operation === 'pause' ? {
    prepareRequest(request) { return { ...request, systemPrompt: request.systemPrompt + '\n\nMODEL_OPERATION_CATALOG_JSON=fixture' }; },
    evaluateTurn() { throw new Error('Cancelled fixture must not evaluate a model turn'); },
  } : undefined;
  const dispatched = await bridge.dispatch({ runId: id, conversationId: 'conv', assistantMessageId: 'answer', provider, upstreamModel: 'gpt-4o', requestController: caller, sourceMessages: [{ id: 'user', role: 'user', content: 'hello' }], attachments: [], retrievalSources: [], approvedToolContextIds: [], contextPrompt: '', requestText: 'hello', settings: {}, modelOperationSession, fallbackProviders: [], webSearchMode: 'off',
    buildStreamLifecycle: () => ({
      async complete() { projections.push('success'); return { kind: 'completed', output: 'answer' }; },
      providerFailed() { projections.push('failure'); },
      completionFailed() {},
      async startFailed(error) {
        await new Promise(resolve => setTimeout(resolve, 0));
        projections.push(error);
      },
    }),
  });
  if (operation === 'startup') {
    const expected = { 'before-stream': 'generic failure', throw: disconnect, 'after-error': 'failure', 'after-success': 'success' };
    if (pending.startsWith('after-')) {
      assert.equal(dispatched.kind, 'dispatched', id);
      await dispatched.completion;
    } else {
      assert.equal(dispatched.kind, 'terminal', id);
      assert.equal(dispatched.outcome.kind, 'failed', id);
    }
    assert.deepEqual(projections, [expected[pending]], id);
    assert.equal((await coreRuntime.getRun(id))?.status, pending === 'after-success' ? 'succeeded' : 'failed', id);
    assert.equal(getActiveStream('conv'), undefined, id);
    unsubscribe();
    continue;
  }
  if (dispatched.kind !== 'dispatched') throw new Error('not started');
  assert.equal(providerRequest.systemPrompt, operation === 'pause' ? 'system\n\nretrieved context\n\nMODEL_OPERATION_CATALOG_JSON=fixture' : 'system');
  assert.equal(providerRequest.contextPrompt, operation === 'pause' ? undefined : 'retrieved context', 'Canonical context must not be sent twice');
  // Interrupt after the terminal callback starts but before its checkpoint continuation runs.
  if (pending === 'failure' || pending === 'retry-after-error') {
    (reportProviderError ?? lifecycle.providerFailed)(new Error('late failure'));
  }
  const finalizing = pending === 'success' ? lifecycle.complete({ text: 'answer' }, {}) : undefined;
  if (operation === 'external') caller.abort();
  else if (operation === 'ui-stop') {
    projectedConversations.push({ id: 'conv', messages: [{ id: 'answer', status: 'cancelled' }] });
    dispatched.providerDispatchOutcome.streamingOutcome.handle.controller.abort();
  }
  else if (pending === 'disconnect') rejectDone(disconnect);
  else if (operation === 'none') {
    if (pending === 'replaced' || pending === 'retry-after-error') {
      setActiveStream('conv', { controller: new AbortController(), messageId: 'answer' });
    }
    resolveDone();
    if (pending === 'retry-after-flush') {
      await providerDone;
      assert.equal(getActiveStream('conv'), undefined);
      setActiveStream('conv', { controller: new AbortController(), messageId: 'answer' });
    }
  }
  else await coreRuntime[operation](id, 'budget_exhausted');
  const completion = await dispatched.completion;
  await finalizing;
  const expectedRecovery = pending === 'retry' ? [id, 'paused', true, false] : [id, 'paused', true];
  assert.deepEqual(recovered.splice(0), operation === 'pause' ? [expectedRecovery] : [], id);
  assert.deepEqual(errors.splice(0), pending === 'flush-error' ? ['messageBubble.pausedResponse'] : [], id);
  if (['retry', 'replaced', 'retry-after-flush', 'retry-after-error'].includes(pending)) {
    assert.equal(getActiveStream('conv')?.controller.signal.aborted, false);
    clearActiveStream('conv');
  }
  if (pending === 'disconnect') {
    assert.equal(projections.length, 1, id);
    assert.equal(projections[0], disconnect);
  } else if (pending === 'silent') {
    assert.equal(projections.length, 1, id);
    assert.match(projections[0].message, /without a terminal lifecycle callback/);
  } else assert.deepEqual(projections, operation === 'none' && pending === 'failure' ? ['failure'] : [], id);
  if (operation === 'none') {
    assert.equal((await coreRuntime.getRun(id))?.status, 'failed');
    unsubscribe();
    continue;
  }
  await new Promise(r => setTimeout(r, 0));
  results.push({ operation, callerAborted: caller.signal.aborted, transportAborted: transportSignal.aborted, completion: completion.ok ? completion.value.status : completion.error.code, savedStatus: (await coreRuntime.getRun(id))?.status, events });
  unsubscribe();
  projectedConversations.length = 0;
}

for (const item of results) { const expected = item.operation === 'pause' ? 'paused' : 'cancelled'; assert.equal(item.savedStatus, expected); assert.equal(item.completion, expected); assert.equal(item.transportAborted, true); assert.equal(item.callerAborted, item.operation === 'external' || item.operation === 'ui-stop'); }

// Tagged proposals have no provider-native tool-call event. They must still
// enter the same Harness evaluator; ordinary prose must not start a tool turn.
for (const scenario of ['plain', 'tagged', 'confirm', 'during-evaluation', 'during-write']) {
  const tagged = scenario !== 'plain';
  const confirmation = tagged && scenario !== 'tagged';
  ownsReply = true;
  let evaluated = 0;
  let finishProvider;
  const done = new Promise(resolve => { finishProvider = resolve; });
  const text = tagged ? '<islemind_tool_call>{}</islemind_tool_call>' : 'ordinary answer';
  const provider = { id: 'fixture', type: 'openai', name: 'Fixture', enabled: true, models: ['gpt-4o'] };
  const bridge = createConversationAssistantDurableExecutionRuntime({
    durableExecutionRuntime: createAssistantConversationDurableExecutionRuntime({ ids: { next: x => x + '-id' }, activityRuntime: coreRuntime }),
    providerDispatchRuntime: {
      prepare(input) { return { request: { provider, settings: input.settings, conversationId: 'conv', model: 'gpt-4o', messages: [{ role: 'user', content: 'hello' }], attachments: [], maxTokens: 100, generationParameterSources: {}, webSearchMode: 'off' } }; },
      async dispatchPrepared(input) {
        const lifecycle = input.buildStreamLifecycle({});
        Promise.resolve().then(() => lifecycle.complete({ text }, {
          flush() { confirmationEvents.push('flush'); }, isCurrent: () => ownsReply,
        })).then(finishProvider, finishProvider);
        return { kind: 'dispatched', streamingOutcome: { kind: 'started', handle: { controller: input.requestController, done } } };
      },
    },
    createContextSnapshot: async () => ({ ok: true, value: { snapshot: { schema: 'islemind.context-snapshot.v1', id: 'snapshot', createdAt: 1, conversationMessageIds: [], memoryIds: [], knowledgeSourceIds: [], attachmentIds: [], approvedToolContextIds: [] } } }),
    projectStartFailure() { throw new Error('Unexpected tagged bridge failure'); },
  });
  const dispatched = await bridge.dispatch({ runId: 'rich-tagged-' + scenario, conversationId: 'conv', assistantMessageId: 'answer', provider, upstreamModel: 'gpt-4o', requestController: new AbortController(), sourceMessages: [{ id: 'user', role: 'user', content: 'hello' }], attachments: [], retrievalSources: [], approvedToolContextIds: [], contextPrompt: '', requestText: 'hello', settings: {}, fallbackProviders: [], webSearchMode: 'off',
    modelOperationSession: { prepareRequest: request => request, async evaluateTurn(input) {
      evaluated++;
      assert.equal(input.outputText, text);
      assert.equal(input.calls.length, 0);
      if (!confirmation) return { kind: 'no-operation' };
      if (scenario === 'during-evaluation') ownsReply = false;
      return { kind: 'awaiting-confirmation', receipt: {
        schema: 'islemind.model-operation-receipt.v1', stepIndex: 0, callId: 'call', operationId: 'operation',
        status: 'pending_confirmation', output: '',
      }, pending: {
        schema: 'islemind.pending-model-operation.v1', runId: input.run.id, callId: 'call', operationId: 'operation',
        catalogRevision: 'catalog', argumentDigest: 'arguments', idempotencyKey: 'effect', continuationToken: 'token',
        continuationDigest: 'digest', stepIndex: 0, maxSteps: 4, requestedAt: 1, continuationRequest: input.request,
        continuationMode: 'structured', continuationOutputText: '', continuationState: {},
      } };
    } },
    buildStreamLifecycle: () => ({ complete: async result => ({ kind: 'completed', output: result.text }), completionFailed() {}, providerFailed() {}, startFailed() {} }),
  });
  assert.equal(dispatched.kind, 'dispatched');
  const completion = await dispatched.completion;
  assert.equal(completion.ok, true);
  assert.equal(completion.value.status, confirmation ? 'awaiting-confirmation' : 'succeeded', scenario);
  assert.deepEqual(confirmationEvents.splice(0), scenario === 'confirm' ? ['trace', 'lifecycle', 'flush', 'project', true]
    : scenario === 'during-write' ? ['trace', 'lifecycle', 'flush', 'project', false] : [], scenario);
  assert.equal(evaluated, tagged ? 1 : 0, 'Tagged output must reach the Harness without a native tool-call event');
}

// Compare the real Rich failure projection against the durable checkpoint.
// The first request narrates a native tool call. Only its continuation can answer.
const { conversationProviderStreamingRuntime } = await import('../src/bootstrap/conversationProviderStreamingRuntime.ts');
const { conversationAssistantStreamFailureRuntime } = await import('../src/bootstrap/conversationAssistantStreamFailureRuntime.ts');
clearStreaming.mockRestore();
const { toUserFacingError } = await import('../src/services/chatErrorUtils.ts');
const evaluationError = new Error('tool evaluation failed');
const toolFailures = [];
for (const scenario of ['evaluation', 'continuation', 'native', 'tagged', 'tagged-disconnect', 'first-tagged', 'first-no-session', 'replaced']) {
  continuationScenario = scenario;
  const message = { id: 'answer', role: 'assistant', status: 'streaming', content: '', startedAt: 1 };
  projectedConversations.splice(0, projectedConversations.length, { id: 'conv', messages: [message] });
  useChatStreamingStore.getState().setStreaming('conv', message.id);
  const runId = 'rich-tool-failure-' + scenario;
  const provider = { id: 'fixture', type: 'openai', name: 'Fixture', enabled: true, models: ['gpt-4o'] };
  const projected = Promise.withResolvers();
  const bridge = createConversationAssistantDurableExecutionRuntime({
    durableExecutionRuntime: createAssistantConversationDurableExecutionRuntime({ ids: { next: x => x + '-id' }, activityRuntime: coreRuntime }),
    providerDispatchRuntime: {
      prepare(input) { return { request: { provider, settings: input.settings, conversationId: 'conv', model: 'gpt-4o', messages: [{ role: 'user', content: 'hello' }], attachments: [], maxTokens: 100, generationParameterSources: {}, webSearchMode: 'off' } }; },
      async dispatchPrepared(input, prepared) {
        const streamingOutcome = await conversationProviderStreamingRuntime.start({
          ...input, ...input.buildStreamLifecycle({}), request: prepared.request,
        });
        return { kind: 'dispatched', streamingOutcome };
      },
    },
    createContextSnapshot: async () => ({ ok: true, value: { snapshot: { schema: 'islemind.context-snapshot.v1', id: 'snapshot', createdAt: 1, conversationMessageIds: [], memoryIds: [], knowledgeSourceIds: [], attachmentIds: [], approvedToolContextIds: [] } } }),
    projectStartFailure() { throw new Error('Unexpected startup failure'); },
  });
  const dispatched = await bridge.dispatch({
    runId, conversationId: 'conv', assistantMessageId: message.id, provider, upstreamModel: 'gpt-4o', requestController: new AbortController(),
    sourceMessages: [{ id: 'user', role: 'user', content: 'hello' }], attachments: [], retrievalSources: [], approvedToolContextIds: [],
    contextPrompt: '', requestText: 'hello', settings: {}, fallbackProviders: [], webSearchMode: 'off',
    modelOperationSession: scenario === 'first-no-session' ? undefined : { prepareRequest: request => request, async evaluateTurn(input) {
      if (input.stepIndex === 0) {
        assert.equal(input.calls[0].callId, 'call');
        assert.equal(input.outputText, 'OLD');
      } else {
        assert.equal(input.outputText, scenario === 'native' ? 'Looking up more' : '<islemind_tool_call>{}</islemind_tool_call>');
      }
      if (scenario === 'evaluation') throw evaluationError;
      if (scenario === 'replaced') {
        setActiveStream('conv', { controller: new AbortController(), messageId: message.id });
        useChatStreamingStore.getState().resetContent('conv', message.id, 'Replacement');
      }
      return { kind: 'continue', request: input.request, receipt: {
        schema: 'islemind.model-operation-receipt.v1', stepIndex: 0, callId: 'call', operationId: 'lookup', status: 'succeeded', output: 'ok',
      } };
    } },
    buildStreamLifecycle: () => ({
      providerFailed(error) {
        projected.resolve(error);
      },
      completionFailed(error) {
        conversationAssistantStreamFailureRuntime.projectCompletionFailure({ conversationId: 'conv', assistantMessageId: message.id, providerId: provider.id, error });
        projected.resolve(error);
      },
    }),
  });
  assert.equal(dispatched.kind, 'dispatched');
  assert.equal((await dispatched.completion).ok, false);
  if (scenario === 'replaced') {
    assert.equal(useChatStreamingStore.getState().getStreamingText('conv', message.id), 'Replacement');
    assert.equal(message.status, 'streaming');
    clearActiveStream('conv');
    useChatStreamingStore.getState().clearStreaming('conv', message.id);
    continue;
  }
  assert.equal(await projected.promise, scenario === 'evaluation' ? evaluationError : continuationDisconnect);
  const run = await coreRuntime.getRun(runId);
  assert.equal(run.status, 'failed');
  if (scenario.startsWith('first-')) {
    const expected = scenario === 'first-tagged' ? '' : 'OLD <islemind_tool_call>{}';
    assert.equal(textAtFirstTurnStop, expected, scenario);
    assert.equal(run.checkpoint.outputText, expected, scenario);
    assert.equal(useChatStreamingStore.getState().getStreamingText('conv', message.id), expected, scenario);
    useChatStreamingStore.getState().clearStreaming('conv', message.id);
    continue;
  }
  assert.equal(message.status, 'error');
  assert.equal(message.responseText, message.content);
  toolFailures.push([scenario, run.checkpoint.outputText, message.content, message.errorHasPartialResponse]);
}
assert.deepEqual(toolFailures, [
  ['evaluation', '', toUserFacingError(evaluationError.message), false],
  ['continuation', 'NEW', 'NEW', true],
  ['native', 'NEW', 'NEW', true],
  ['tagged', 'NEW', 'NEW', true],
  ['tagged-disconnect', '', toUserFacingError(continuationDisconnect.message), false],
]);

console.log("Rich canonical prompt and pause/cancel directionality regressions passed (host bridge; no native/live provider).");
