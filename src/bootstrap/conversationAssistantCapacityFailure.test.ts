import type { Conversation } from '@/types/chatContracts'
import { loadProviderAdmissionStoreFixture, prepareStoreExecution } from './testing/providerAdmissionStoreFixture'

it('persists a startup capacity failure without dispatching or losing the attached document', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  const { req, controller, observer, wire, fallbackWire } = await prepareStoreExecution(fixture, 'group')
  const { useChatStore } = require('@/store/chatStore') as typeof import('@/store/chatStore')
  const persistence = require('@/presentation/features/conversations/conversationStorePersistenceCommand') as
    typeof import('@/presentation/features/conversations/conversationStorePersistenceCommand')
  const { conversationStorePersistence } = require('./conversationStorePersistence') as typeof import('./conversationStorePersistence')
  const { conversationProviderStreamingRuntime } = require('./conversationProviderStreamingRuntime') as
    typeof import('./conversationProviderStreamingRuntime')
  const { conversationAssistantStreamFailureRuntime } = require('./conversationAssistantStreamFailureRuntime') as
    typeof import('./conversationAssistantStreamFailureRuntime')
  const { captureProviderModelDeploymentFeedbackScope, observeProviderModelDeploymentFailure } =
    require('./providerModelDeploymentFeedback') as typeof import('./providerModelDeploymentFeedback')
  const { setServiceLanguage } = require('@/i18n/service') as typeof import('@/i18n/service')
  const text = 'Retain this exact current project constraint. '.repeat(140)
  const attachment = {
    id: 'attachment', name: 'Reviewed source', type: 'text' as const, uri: '', mimeType: 'text/plain', size: text.length,
    textSnapshot: { schema: 'islemind.document-attachment.v1' as const, documentId: 'reviewed-source',
      title: 'Reviewed source', revision: '1', text, updatedAt: 1 },
  }
  const pending: Conversation = {
    id: 'chat-start-capacity', title: 'Capacity check', providerId: req.provider.id, model: req.model,
    systemPrompt: '', temperature: 0, maxTokens: 100, createdAt: 1, updatedAt: 1,
    messages: [
      { id: 'turn', role: 'user', content: 'Review the attached document.', status: 'done', timestamp: 1, attachments: [attachment] },
      { id: 'reply', role: 'assistant', content: '', status: 'streaming', timestamp: 2, startedAt: 2 },
    ],
  }
  persistence.bindConversationStorePersistence(conversationStorePersistence)
  try {
    await conversationStorePersistence.saveRecord(pending)
    useChatStore.setState({ conversations: [pending] })
    setServiceLanguage('en')
    await observeProviderModelDeploymentFailure(req, 400, JSON.stringify({ error: {
      message: 'The maximum context length is 1000 tokens.',
    } }), captureProviderModelDeploymentFeedbackScope())
    const complete = jest.fn(async () => undefined)
    const providerFailed = jest.fn()
    const outcome = await conversationProviderStreamingRuntime.start({
      conversationId: pending.id, assistantMessageId: 'reply', requestController: controller,
      request: { ...req, messages: [{ role: 'user', content: `${pending.messages[0].content}\n\n${text}` }] },
      complete, providerFailed, completionFailed: jest.fn(),
      startFailed(error) {
        conversationAssistantStreamFailureRuntime.projectStartFailure({
          conversationId: pending.id, assistantMessageId: 'reply', providerId: req.provider.id,
          modelTraceId: 'provider-request', error,
        })
      },
    })
    expect(outcome).toMatchObject({ kind: 'failed', error: { code: 'context_capacity' } })
    expect(complete).not.toHaveBeenCalled()
    expect(providerFailed).not.toHaveBeenCalled()
    expect(observer).not.toHaveBeenCalled()
    expect(wire).not.toHaveBeenCalled()
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(fixture.effects.usage).not.toHaveBeenCalled()
    await useChatStore.getState().flushStreamingMessage(pending.id, 'reply')
    const messages = (await conversationStorePersistence.loadRecord(pending.id))!.messages
    expect(messages[0].attachments).toEqual([attachment])
    expect(messages[1]).toMatchObject({ status: 'error', errorCode: 'context_capacity', content: 'Request exceeds model capacity' })
    expect(messages[1].usage).toBeUndefined()
    const stages = messages[1].responseLifecycle!.history.map(entry => entry.stage)
    expect(stages).not.toContain('sending')
    expect(stages).not.toContain('waiting')
  } finally {
    setServiceLanguage('zh-CN')
    persistence.releaseConversationStorePersistence(conversationStorePersistence)
    await fixture.close()
  }
})

it.each([
  ['context window', 'context_capacity'],
  ['output limit', 'max_tokens_exceeded'],
  ['receipt failure', 'unknown'],
] as const)('projects the late %s outcome to the persisted chat reply', async (scenario, errorCode) => {
  const fixture = await loadProviderAdmissionStoreFixture()
  const execution = await prepareStoreExecution(fixture, 'group')
  const { req, controller, input, wire, fallbackWire } = execution
  const runId = 'chat-capacity-budget'
  const pending: Conversation = {
    id: 'chat-capacity', title: 'Capacity check', providerId: req.provider.id, model: req.model,
    systemPrompt: '', temperature: 0, maxTokens: 100, createdAt: 1, updatedAt: 1,
    messages: [{ id: 'reply', role: 'assistant', content: '', status: 'streaming', timestamp: 2, startedAt: 2 }],
  }
  const { useChatStore } = require('@/store/chatStore') as typeof import('@/store/chatStore')
  const persistence = require('@/presentation/features/conversations/conversationStorePersistenceCommand') as
    typeof import('@/presentation/features/conversations/conversationStorePersistenceCommand')
  const { conversationStorePersistence } = require('./conversationStorePersistence') as typeof import('./conversationStorePersistence')
  const { conversationAssistantFinalizationRuntime } = require('./conversationAssistantFinalizationRuntime') as
    typeof import('./conversationAssistantFinalizationRuntime')
  const { conversationProviderStreamingRuntime } = require('./conversationProviderStreamingRuntime') as
    typeof import('./conversationProviderStreamingRuntime')
  const { captureProviderModelDeploymentFeedbackScope, observeProviderModelDeploymentFailure } =
    require('./providerModelDeploymentFeedback') as typeof import('./providerModelDeploymentFeedback')
  const { setServiceLanguage, st } = require('@/i18n/service') as typeof import('@/i18n/service')
  const { relocalizeUserFacingError } = require('@/core') as typeof import('@/core')
  persistence.bindConversationStorePersistence(conversationStorePersistence)
  try {
    await conversationStorePersistence.saveRecord(pending)
    useChatStore.setState({ conversations: [pending] })
    setServiceLanguage('en')
    await fixture.assistantRunBudgetStore.create(runId)
    req.stream = false
    req.messages = [{ role: 'user', content: 'Retain this exact current project constraint. '.repeat(140) }]
    const receiptError = new Error('Terminal receipt unavailable')
    req.onExecutionTarget = async target => {
      await fixture.assistantRunBudgetStore.reserve(runId, {
        runId, attemptId: target.attemptId, inputEstimate: target.tokenEstimate!.inputTokens,
        outputReservation: target.tokenEstimate!.outputTokens,
      }, Date.now())
      await observeProviderModelDeploymentFailure({ ...req }, 400, JSON.stringify({ error: {
        message: scenario === 'output limit' ? 'max_tokens must be at most 50.' : 'The maximum context length is 1000 tokens.',
      } }), captureProviderModelDeploymentFeedbackScope())
      if (scenario === 'receipt failure') fixture.hooks.beforeSql = async (sql, values) => {
        if (sql === 'UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?'
          && JSON.parse(String(values[0])).attempts[0]?.settled) throw receiptError
      }
    }
    const settle = jest.spyOn(fixture.assistantRunBudgetStore, 'settle')
    const startFailed = jest.fn()
    const outcome = await conversationProviderStreamingRuntime.start({
      conversationId: pending.id, assistantMessageId: 'reply', requestController: controller, request: req,
      async complete(result) { input.onDone(result) },
      providerFailed(error) {
        input.onError(error)
        conversationAssistantFinalizationRuntime.failProvider({
          conversationId: pending.id, assistantMessageId: 'reply', error, providerId: req.provider.id,
          modelTraceId: 'provider-request', nativeSearchTraceId: 'native-search', providerWebSearchMode: 'off',
        })
      },
      startFailed, completionFailed: jest.fn(),
    })
    expect(outcome.kind).toBe('started')
    if (outcome.kind === 'started') await outcome.handle.done
    fixture.hooks.beforeSql = undefined
    expect(startFailed).not.toHaveBeenCalled()
    expect(input.onError).toHaveBeenCalledTimes(1)
    expect(input.onDone).not.toHaveBeenCalled()
    expect(wire).not.toHaveBeenCalled()
    expect(fallbackWire).not.toHaveBeenCalled()
    expect(fixture.effects.usage).not.toHaveBeenCalled()
    expect(fixture.executionResources.retainedTextBytes).toBe(0)
    expect(settle).toHaveBeenCalledTimes(1)
    expect((await fixture.assistantRunBudgetStore.get(runId))?.attempts).toMatchObject([
      { settled: true, complete: false },
    ])
    if (scenario === 'receipt failure') {
      expect(input.onError).toHaveBeenCalledWith(expect.objectContaining({ cause: receiptError }))
      const db = await fixture.provider.get()
      const snapshot = await db.getFirst<{ snapshotJson: string }>(
        'SELECT snapshotJson FROM harness_run_budgets WHERE rootRunId = ?', [runId])
      const owner = await db.getFirst<{ pendingReceiptJson: string }>(
        'SELECT pendingReceiptJson FROM harness_attempt_owners WHERE rootRunId = ?', [runId])
      expect(JSON.parse(snapshot!.snapshotJson).attempts).toMatchObject([{ settled: false, complete: false }])
      expect(JSON.parse(owner!.pendingReceiptJson)).toMatchObject({ runId, settled: true, complete: false })
    }
    await useChatStore.getState().flushStreamingMessage(pending.id, 'reply')
    const message = (await conversationStorePersistence.loadRecord(pending.id))!.messages[0]
    expect(message).toMatchObject({ status: 'error', errorCode })
    expect(message.usage).toBeUndefined()
    const stages = message.responseLifecycle!.history.map(entry => entry.stage)
    expect(stages).not.toContain('sending')
    expect(stages).not.toContain('waiting')
    if (errorCode === 'context_capacity') {
      expect(message.retrievalTrace?.find(trace => trace.id === 'provider-request')).toMatchObject({ status: 'error', content: 'Request exceeds model capacity' })
      for (const [language, title] of [['en', 'Request exceeds model capacity'], ['zh-CN', '请求超出模型容量'], ['ja', 'リクエストがモデルの容量を超えました']] as const) {
        setServiceLanguage(language)
        const localized = relocalizeUserFacingError(message.content, message.errorCode, st)
        expect(localized.split('\n')).toHaveLength(2)
        expect(localized.split('\n')[0]).toBe(title)
      }
    }
  } finally {
    setServiceLanguage('zh-CN')
    persistence.releaseConversationStorePersistence(conversationStorePersistence)
    await fixture.close()
  }
})
