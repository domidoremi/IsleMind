import type { ModelRoutingPlan } from '@/core'
import { loadProviderAdmissionStoreFixture, prepareStoreExecution } from './testing/providerAdmissionStoreFixture'

const scenarios = [
  { name: 'length', status: 'partial', streamStatus: 'incomplete', reason: 'length', chatErrorCode: 'max_tokens_exceeded', budgetFailed: false },
  { name: 'missing completion', status: 'failed', streamStatus: 'interrupted', reason: 'missing_protocol_completion', chatErrorCode: 'network_error', budgetFailed: false },
  { name: 'length when budget settlement fails', status: 'failed', streamStatus: 'incomplete', reason: 'length', chatErrorCode: 'max_tokens_exceeded', budgetFailed: true },
] as const

it.each(scenarios)('retains measured fallback usage after $name', async scenario => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { req, wire, fallbackWire, controller, targets, observer } = await prepareStoreExecution(fixture, 'group')
    const model = req.model
    const backupId = 'fixture-partial-backup'
    const state = () => fixture.useSettingsStore.getState()
    await state().addProvider({ id: backupId, name: 'Partial backup', type: 'openai', enabled: true,
      baseUrl: 'https://backup.invalid/v1', apiKey: '', models: [model], lastModelSyncStatus: 'ok' })
    await state().setProviderApiKey(backupId, 'synthetic-partial-backup-key')
    const plan: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'offline-partial-fallback', name: 'Offline partial fallback', mode: 'fallback',
      primary: { providerId: req.provider.id, model }, backup: { providerId: backupId, model }, crossProvider: 'allow' }
    const settings = { ...req.settings, upstreamMaxRetries: 0 }
    const admitted = await fixture.resolution.resolvePreferred({ preferred: plan.primary, routingPlan: plan, settings,
      signal: controller.signal, providers: state().providers, allowFallback: true })
    if (admitted.kind !== 'ready') throw new Error(`Fixture admission failed: ${admitted.kind}`)

    const tokens = { inputTokens: 13, outputTokens: 5, totalTokens: 18 }
    const reportedExecution = { model: 'gpt-4o-2024-11-20', source: 'response.model' }
    const receiptError = new Error('Partial fallback budget write failed')
    const attemptedReceipt = jest.fn()
    if (scenario.budgetFailed) {
      const runId = 'partial-fallback-budget-failure'
      await fixture.assistantRunBudgetStore.create(runId)
      req.onExecutionTarget = async target => {
        await observer(target)
        await fixture.assistantRunBudgetStore.reserve(runId, { runId, attemptId: target.attemptId,
          inputEstimate: target.tokenEstimate!.inputTokens, outputReservation: target.tokenEstimate!.outputTokens }, Date.now())
      }
      fixture.hooks.beforeSql = async (sql, values) => {
        if (sql !== 'UPDATE harness_run_budgets SET snapshotJson = ? WHERE rootRunId = ?' || values[1] !== runId) return
        const fallbackReceipt = JSON.parse(String(values[0])).attempts[1]
        if (!fallbackReceipt?.settled) return
        attemptedReceipt(fallbackReceipt)
        throw receiptError
      }
    }
    wire.mockResolvedValueOnce(new Response('Primary temporarily unavailable', { status: 503 }))
    const partial = {
      model: reportedExecution.model,
      choices: [{ index: 0, delta: { content: 'Partial backup answer' },
        ...(scenario.streamStatus === 'incomplete' ? { finish_reason: 'length' } : {}) }],
      usage: { prompt_tokens: tokens.inputTokens, completion_tokens: tokens.outputTokens, total_tokens: tokens.totalTokens },
    }
    const raw = `data: ${JSON.stringify(partial)}\n\n${scenario.streamStatus === 'incomplete' ? 'data: [DONE]\n\n' : ''}`
    fallbackWire.mockResolvedValueOnce(new Response(raw, {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    }))

    const onChunk = jest.fn()
    const onDone = jest.fn()
    const onError = jest.fn()
    const handle = await fixture.streamRuntime.streamProviderChat({
      ...req, provider: admitted.selection.provider, executionConstraint: admitted.selection.constraint,
      allowFallback: true, stream: true, settings, targetCredentialGroupId: undefined,
    }, onChunk, onDone, onError)
    await handle.done

    expect(wire).toHaveBeenCalledTimes(1)
    expect(fallbackWire).toHaveBeenCalledTimes(1)
    expect(targets.map(target => target.providerId)).toEqual([req.provider.id, backupId])
    expect(onChunk).not.toHaveBeenCalled()
    expect(onDone).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    if (scenario.budgetFailed) {
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ name: 'ProviderExecutionTargetObserverError', cause: receiptError }))
      expect(attemptedReceipt.mock.calls).toEqual([[expect.objectContaining({ attemptId: targets[1].attemptId,
        settled: true, complete: true, usage: { ...tokens, source: 'provider' } })]])
    } else {
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({
        name: scenario.streamStatus === 'incomplete' ? 'ProviderStreamIncompleteError' : 'ProviderStreamInterruptedError',
        chatErrorCode: scenario.chatErrorCode,
        streamOutcome: expect.objectContaining({ status: scenario.streamStatus, protocol: 'openai-chat', reason: scenario.reason }),
        partialResult: expect.objectContaining({ text: 'Partial backup answer', usage: { ...tokens, source: 'provider' }, reportedExecution }),
      }))
    }
    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const { requests } = await usage.loadUsageStatistics()
    expect(requests.total).toBe(1)
    const detail = await usage.loadUsageExecutionDetail(requests.requests[0].reference)
    expect(detail?.attempts).toHaveLength(2)
    expect(detail?.attempts).toMatchObject([
      { providerId: req.provider.id, attemptIdentity: targets[0].attemptId, status: 'failed', statusCode: 503,
        errorCode: 'http_503', measurementSource: 'unavailable' },
      { providerId: backupId, attemptIdentity: targets[1].attemptId, attemptReason: 'fallback', status: scenario.status,
        statusCode: 200, errorCode: scenario.budgetFailed ? 'budget_settlement_failed' : scenario.reason,
        measurementSource: 'provider', tokens, reportedExecution },
    ])
    expect(detail?.summary).toMatchObject({ ...tokens, tokenSampleCount: 1 })
  } finally {
    await fixture.close()
  }
})
