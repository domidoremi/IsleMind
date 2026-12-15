import { asAssistantRunId, asContextSnapshotId, CHAT_REQUEST_SCHEMA, type ChatRequest } from '@/core'
import { ProviderHttpError, providerRuntimeError, type ProviderGateway } from '@/modules/providers'
import { createAssistantRuntime } from './runtime'
import { createInMemoryRunStore } from './testing/inMemoryRunStore'

const request: ChatRequest = {
  schema: CHAT_REQUEST_SCHEMA, conversationId: 'failure-chat', providerId: 'provider', model: 'model',
  messages: [{ id: 'user', role: 'user', text: 'Synthetic question' }], generationParameterSources: {},
}
const context = {
  schema: 'islemind.context-snapshot.v1' as const, id: asContextSnapshotId('failure-context'), createdAt: 1,
  conversationMessageIds: [], memoryIds: [], knowledgeSourceIds: [], attachmentIds: [], approvedToolContextIds: [],
}
const runId = asAssistantRunId('failure-run')
const privateBody = 'Synthetic private provider body: api_key=fixture-secret-do-not-persist'

it.each([401, 403, 429, 503])('persists HTTP %s without provider text or automatic redispatch', async status => {
  let attempts = 0
  const gateway: ProviderGateway = { describe: () => undefined, async *stream() {
    attempts++
    yield { type: 'text-delta', text: 'Keep the partial response 日本語' }
    throw new ProviderHttpError(status, privateBody)
  } }
  const persistence = createInMemoryRunStore()
  const runtime = createAssistantRuntime({ persistence, providerGateway: gateway, clock: { now: () => 1 }, ids: { next: () => 'unused' } })
  const result = await runtime.execute({ runId, request, context })
  expect(result.ok).toBe(false)
  const saved = await persistence.get(runId)
  const journal = await persistence.list(runId)
  expect(saved).toMatchObject({ status: 'failed', failure: { code: 'provider_failed', httpStatus: status },
    checkpoint: { outputText: 'Keep the partial response 日本語' } })
  expect(journal.at(-1)).toMatchObject({ type: 'run.failed', data: { httpStatus: status } })
  expect(JSON.stringify({ result, saved, journal })).not.toContain(privateBody)
  expect(attempts).toBe(1)
})

it.each(['disconnect', 'cancel', 'evaluation failure', 'continuation'] as const)(
  'keeps tool narration out of answer checkpoints during %s', async scenario => {
    const cancellation = new AbortController()
    const persistence = createInMemoryRunStore()
    const evaluated: string[] = []
    const checkpoints: string[] = []
    let turns = 0
    const gateway: ProviderGateway = { describe: () => undefined, async *stream() {
      if (++turns === 1) {
        yield { type: 'text-delta', text: 'Looking ' }
        yield { type: 'text-delta', text: 'up' }
        yield { type: 'tool-call', toolCallId: 'call', toolName: 'lookup', arguments: {} }
        yield { type: 'text-delta', text: ' data' }
        if (scenario === 'disconnect') throw new Error('Disconnected')
        if (scenario === 'cancel') cancellation.abort()
      } else {
        yield { type: 'text-delta', text: 'Actual answer' }
      }
    } }
    const runtime = createAssistantRuntime({ persistence, providerGateway: gateway, clock: { now: () => 1 }, ids: { next: () => 'unused' } })
    runtime.subscribe(({ run, journalEntry }) => {
      if (journalEntry.type === 'stream.event' && run.checkpoint) checkpoints.push(run.checkpoint.outputText)
    })
    await runtime.execute({ runId, request, context, cancellationSignal: cancellation.signal, modelOperationSession: {
      prepareRequest: value => value, validatePending: () => false,
      async resume() { throw new Error('Unexpected resume') },
      async evaluateTurn({ outputText, calls }) {
        evaluated.push(outputText)
        if (scenario === 'evaluation failure') throw new Error('Evaluation failed')
        return calls.length ? { kind: 'continue', request, receipt: {} } : { kind: 'no-operation' }
      },
    } })
    const saved = await persistence.get(runId)
    const answer = scenario === 'continuation' ? 'Actual answer' : ''
    expect(saved?.status).toBe(scenario === 'continuation' ? 'succeeded' : scenario === 'cancel' ? 'cancelled' : 'failed')
    expect(saved?.checkpoint?.outputText).toBe(answer)
    expect((await persistence.list(runId)).at(-1)?.data?.outputLength).toBe(answer.length)
    expect(checkpoints).toEqual(['Looking ', 'Looking up', '', '', ...(answer ? [answer] : [])])
    expect(evaluated).toEqual(scenario === 'evaluation failure' ? ['Looking up data'] : answer ? ['Looking up data', answer] : [])
  },
)

it.each(['cancel', 'evaluation failure', 'no session'] as const)(
  'distinguishes a split tagged proposal from ordinary text during %s', async scenario => {
    const cancellation = new AbortController()
    const persistence = createInMemoryRunStore()
    const proposal = 'Checking <islemind_tool_call>{}</islemind_tool_call>'
    const evaluated: string[] = []
    const gateway: ProviderGateway = { describe: () => undefined, async *stream() {
      yield { type: 'text-delta', text: 'Checking <islemind_' }
      yield { type: 'text-delta', text: 'tool_call>{}</islemind_tool_call>' }
      if (scenario === 'cancel') cancellation.abort()
      if (scenario === 'no session') throw new Error('Disconnected')
    } }
    const runtime = createAssistantRuntime({ persistence, providerGateway: gateway, clock: { now: () => 1 }, ids: { next: () => 'unused' } })
    await runtime.execute({ runId, request, context, cancellationSignal: cancellation.signal,
      modelOperationSession: scenario === 'no session' ? undefined : {
        prepareRequest: value => value, validatePending: () => false,
        async resume() { throw new Error('Unexpected resume') },
        async evaluateTurn({ outputText }) {
          evaluated.push(outputText)
          throw new Error('Evaluation failed')
        },
      },
    })
    expect(await persistence.get(runId)).toMatchObject({ status: scenario === 'cancel' ? 'cancelled' : 'failed',
      checkpoint: { outputText: scenario === 'no session' ? proposal : '', streamEventCount: 2 } })
    expect(evaluated).toEqual(scenario === 'evaluation failure' ? [proposal] : [])
  },
)

it.each(['interrupted', 'rejected'])('excludes %s delegation requests from partial answers', async scenario => {
  const persistence = createInMemoryRunStore()
  const gateway: ProviderGateway = { describe: () => undefined, async *stream() {
    yield { type: 'text-delta', text: '<islemind_dele' }
    yield { type: 'text-delta', text: 'gate>{"tasks":[{"agentId":"child","task":"private task"}]}' }
    if (scenario === 'interrupted') throw new Error('Disconnected')
    yield { type: 'text-delta', text: '</islemind_delegate>' }
  } }
  const runtime = createAssistantRuntime({ persistence, providerGateway: gateway, clock: { now: () => 1 }, ids: { next: () => 'unused' } })
  await runtime.execute({ runId, request, context })
  expect(await persistence.get(runId)).toMatchObject({ status: 'failed',
    checkpoint: { outputText: '', streamEventCount: scenario === 'interrupted' ? 2 : 3 } })
})

it.each(['failed', 'cancelled'] as const)('checkpoints only confirmed activity output when %s', async outcome => {
  const persistence = createInMemoryRunStore()
  const runtime = createAssistantRuntime({ persistence, clock: { now: () => 1 }, ids: { next: () => 'unused' },
    providerGateway: { describe: () => undefined, async *stream() {} } })
  await runtime.executeActivity({ runId, kind: 'chat', conversationId: request.conversationId, context, request,
    providerId: request.providerId, model: request.model, executor: { async execute({ checkpointStreamEvent }) {
      await checkpointStreamEvent?.({ type: 'text-delta', text: 'Looking up' })
      await checkpointStreamEvent?.({ type: 'tool-call', toolCallId: 'call', toolName: 'lookup', arguments: {} })
      if (outcome === 'failed') throw new Error('Activity interrupted')
      return { outcome, outputText: 'Retained work' }
    } } })
  expect(await persistence.get(runId)).toMatchObject({ status: outcome,
    checkpoint: { outputText: outcome === 'failed' ? '' : 'Retained work', streamEventCount: 2 } })
})

it.each([NaN, Infinity, 399, 600, 401.5])('omits invalid transport status %s from durable evidence', async status => {
  const persistence = createInMemoryRunStore()
  const runtime = createAssistantRuntime({ persistence, providerGateway: { describe: () => undefined,
    async *stream() { throw new ProviderHttpError(status, privateBody) } },
    clock: { now: () => 1 }, ids: { next: () => 'unused' } })
  await runtime.execute({ runId, request, context })
  expect((await persistence.get(runId))?.failure?.httpStatus).toBeUndefined()
})

it('honors authoritative cancellation even when the provider then throws HTTP 401', async () => {
  const cancellation = new AbortController()
  const persistence = createInMemoryRunStore()
  const runtime = createAssistantRuntime({ persistence, providerGateway: { describe: () => undefined,
    async *stream() { cancellation.abort(); throw new ProviderHttpError(401, privateBody) } },
    clock: { now: () => 1 }, ids: { next: () => 'unused' } })
  await runtime.execute({ runId, request, context, cancellationSignal: cancellation.signal })
  expect((await persistence.get(runId))?.status).toBe('cancelled')
  expect((await persistence.get(runId))?.failure).toBeUndefined()
})

it.each(['bad_auth', 'rate_limited', 'network_error'] as const)('preserves callback adapter classification %s without persisting its message', async code => {
  const persistence = createInMemoryRunStore()
  const runtime = createAssistantRuntime({ persistence, providerGateway: { describe: () => undefined,
    async *stream() { throw providerRuntimeError(privateBody, 'private-credential-scope', code) } },
    clock: { now: () => 1 }, ids: { next: () => 'unused' } })
  await runtime.execute({ runId, request, context })
  const saved = await persistence.get(runId)
  const journal = await persistence.list(runId)
  expect(saved?.failure?.providerErrorCode).toBe(code)
  expect(JSON.stringify({ saved, journal })).not.toContain(privateBody)
  expect(JSON.stringify({ saved, journal })).not.toContain('private-credential-scope')
})
