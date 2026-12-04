import type { ModelRoutingPlan } from '@/core'
import { loadProviderAdmissionStoreFixture, prepareStoreExecution } from './testing/providerAdmissionStoreFixture'

it('records measured fallback usage as cancelled when text delivery stops the logical request', async () => {
  const fixture = await loadProviderAdmissionStoreFixture({ persistUsage: true })
  try {
    const { req, wire, fallbackWire, controller } = await prepareStoreExecution(fixture, 'group')
    const model = req.model
    const backupId = 'fixture-backup'
    const state = () => fixture.useSettingsStore.getState()
    await state().addProvider({ id: backupId, name: 'Backup', type: 'openai', enabled: true,
      baseUrl: 'https://backup.invalid/v1', apiKey: '', models: [model], lastModelSyncStatus: 'ok' })
    await state().setProviderApiKey(backupId, 'synthetic-backup-key')
    const plan: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'offline-fallback', name: 'Offline fallback', mode: 'fallback',
      primary: { providerId: req.provider.id, model }, backup: { providerId: backupId, model }, crossProvider: 'allow' }
    const settings = { ...req.settings, upstreamMaxRetries: 0 }
    const admitted = await fixture.resolution.resolvePreferred({ preferred: plan.primary, routingPlan: plan, settings,
      signal: controller.signal, providers: state().providers, allowFallback: true })
    if (admitted.kind !== 'ready') throw new Error(`Fixture admission failed: ${admitted.kind}`)

    wire.mockResolvedValueOnce(new Response('Primary temporarily unavailable', { status: 503 }))
    const tokens = { inputTokens: 13, outputTokens: 5, totalTokens: 18 }
    const reportedExecution = { model: 'gpt-4o-2024-11-20', source: 'response.model' }
    fallbackWire.mockResolvedValueOnce(new Response(JSON.stringify({ model: reportedExecution.model,
      choices: [{ message: { content: 'Backup answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: tokens.inputTokens, completion_tokens: tokens.outputTokens, total_tokens: tokens.totalTokens },
    }), { headers: { 'Content-Type': 'application/json' } }))

    const onChunk = jest.fn(() => controller.abort(new Error('Stop during fallback text delivery')))
    const onDone = jest.fn()
    const onError = jest.fn()
    const handle = await fixture.streamRuntime.streamProviderChat({
      ...req, provider: admitted.selection.provider, executionConstraint: admitted.selection.constraint,
      allowFallback: true, stream: true, settings, targetCredentialGroupId: undefined,
    }, onChunk, onDone, onError)
    await handle.done

    expect(wire).toHaveBeenCalledTimes(1)
    expect(fallbackWire).toHaveBeenCalledTimes(1)
    expect(onChunk).toHaveBeenCalledWith('Backup answer')
    expect(onDone).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    const usage = require('./usageStatisticsRuntime') as typeof import('./usageStatisticsRuntime')
    const { requests } = await usage.loadUsageStatistics()
    expect(requests.total).toBe(1)
    const detail = await usage.loadUsageExecutionDetail(requests.requests[0].reference)
    expect(detail?.attempts).toMatchObject([
      { providerId: req.provider.id, status: 'failed', errorCode: 'http_503' },
      { providerId: backupId, attemptReason: 'fallback', status: 'cancelled', errorCode: 'cancelled', tokens, reportedExecution,
        firstTokenMs: expect.any(Number) },
    ])
    expect(detail?.requests).toMatchObject([{ status: 'cancelled', firstVisibleTextMs: expect.any(Number) }])
  } finally {
    await fixture.close()
  }
})
