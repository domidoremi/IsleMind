import { generateProviderText } from '@/bootstrap/providerRuntime'
import { ProviderExecutionTargetObserverError, type ApplicationContextSummaryMessage, type ProviderExecutionTarget } from '@/modules/providers'
import type { AIProvider } from '@/types/providerContracts'
import { runApplicationContextSummary, type RunApplicationContextSummaryInput } from './providerApplicationContextSummary'

jest.mock('@/bootstrap/providerRuntime', () => ({ generateProviderText: jest.fn() }))

const generate = jest.mocked(generateProviderText)
const provider: AIProvider = {
  id: 'connection', type: 'openai', name: 'Synthetic connection', models: ['model'], enabled: true,
  apiKey: 'synthetic-primary-fixture-value',
  credentialGroups: [{ id: 'secondary', label: 'Secondary', enabled: false, apiKey: 'synthetic-group-fixture-value' }],
}
const target: ProviderExecutionTarget = {
  providerId: provider.id, model: 'model', credentialSource: { kind: 'primary' }, protocolAdapterId: 'openai-chat',
  endpointVariant: 'connection-variant', scope: { scopeId: 'fixture-scope', epoch: 'fixture-epoch' }, attemptId: 'fixture-attempt',
}
const recent: ApplicationContextSummaryMessage[] = [
  { role: 'user', content: '  Recent request with intentional whitespace\n' },
  { role: 'assistant', content: '' },
  { role: 'user', content: 'Another request' },
  { role: 'assistant', content: 'Old intermediate response' },
  { role: 'assistant', content: 'Last intermediate response' },
  { role: 'user', content: `   CURRENT MESSAGE\n${'中'.repeat(5_000)}\n  ` },
]

function admittedInput(overrides: Partial<RunApplicationContextSummaryInput> = {}): RunApplicationContextSummaryInput {
  return {
    route: {
      provider, model: target.model, requestedModel: 'selected-alias',
      executionConstraint: { identity: target, scope: target.scope!, fallbackUsed: false },
      settings: { modelContextCompressionEnabled: true, remoteCompactMode: 'auto' },
    },
    runId: 'fixture-run', conversationId: 'fixture-conversation',
    reserveAttempt: async () => true,
    messages: [{ role: 'user', content: 'Older turn' }, ...recent],
    ...overrides,
  }
}

beforeEach(() => {
  generate.mockReset().mockImplementation(async request => {
    await request.onExecutionTarget?.(target)
    return 'A safe derived summary'
  })
})

it('sends only visible older dialogue with known credentials removed, retaining base context only for the main turn', async () => {
  const contextPrompt = 'PRIVATE RETRIEVAL AND MEMORY'
  const systemPrompt = 'PRIVATE MAIN SYSTEM INSTRUCTIONS'
  const input = admittedInput({
    contextPrompt,
    systemPrompt,
    messages: [
      { role: 'system', content: 'PRIVATE SYSTEM ROLE' },
      { role: 'user', content: `OLD USER FACT ${provider.apiKey}` },
      { role: 'assistant', content: `OLD ASSISTANT FACT <think>PRIVATE REASONING</think> <islemind_tool_call>PRIVATE TOOL PAYLOAD</islemind_tool_call> Bearer GENERATEDBEARERTOKEN01 ${provider.credentialGroups![0].apiKey}` },
      ...recent,
    ] as ApplicationContextSummaryMessage[],
  })

  const result = await runApplicationContextSummary(input)
  expect(generate).toHaveBeenCalledTimes(1)
  const request = generate.mock.calls[0][0]
  const modelInput = `${request.systemPrompt}\n${request.messages[0].content}`
  expect(modelInput).toContain('OLD USER FACT')
  expect(modelInput).toContain('OLD ASSISTANT FACT')
  for (const excluded of [contextPrompt, systemPrompt, 'PRIVATE REASONING', 'PRIVATE TOOL PAYLOAD', 'PRIVATE SYSTEM ROLE',
    'GENERATEDBEARERTOKEN01', provider.apiKey, provider.credentialGroups![0].apiKey!, 'Recent request', 'CURRENT MESSAGE']) {
    expect(modelInput).not.toContain(excluded)
  }
  expect(request.attachments).toBeUndefined()
  expect(request.providerToolDeclarations).toBeUndefined()
  expect(result).toMatchObject({ ok: true, summary: 'A safe derived summary', recentMessages: recent, olderMessageCount: 2 })
  expect(result.contextPrompt).toContain(contextPrompt)
  expect(result.contextPrompt).toContain(result.summary)
})

it('bounds older history without trimming or dropping any recent message', async () => {
  const messages: ApplicationContextSummaryMessage[] = [
    { role: 'user', content: `Older beginning ${'界'.repeat(8_000)} older end` },
    ...recent,
  ]
  const result = await runApplicationContextSummary(admittedInput({ messages, maxInputTokens: 512 }))

  expect(result).toMatchObject({ ok: true, recentMessages: recent, olderMessageCount: 1, truncatedMessageCount: 1 })
  expect(result.estimatedInputTokens).toBeLessThanOrEqual(512)
  expect(generate).toHaveBeenCalledTimes(1)
  expect(generate.mock.calls[0][0].messages[0].content).not.toContain('CURRENT MESSAGE')
})

it('returns the original recent messages on both a provider failure and an empty summary', async () => {
  generate.mockImplementationOnce(async request => {
    await request.onExecutionTarget!(target)
    throw new Error('synthetic failure')
  }).mockImplementationOnce(async request => {
    await request.onExecutionTarget!(target)
    return ''
  })
  const input = admittedInput()

  await expect(runApplicationContextSummary(input)).resolves.toMatchObject({ ok: false, failureCode: 'provider_error', recentMessages: recent })
  await expect(runApplicationContextSummary(input)).resolves.toMatchObject({ ok: false, failureCode: 'empty_summary', recentMessages: recent })
})

it('does not send a request when only private older content remains', async () => {
  const messages: ApplicationContextSummaryMessage[] = [{ role: 'assistant', content: '<reasoning>PRIVATE</reasoning>' }, ...recent]
  await expect(runApplicationContextSummary(admittedInput({ messages }))).resolves.toMatchObject({
    ok: true, summary: '', recentMessages: recent,
  })
  expect(generate).not.toHaveBeenCalled()
})

it('reserves only one attempt with the selected identity and isolates its usage from the main reply', async () => {
  const reserveAttempt = jest.fn(async () => true)
  generate.mockImplementationOnce(async request => {
    expect(request).toMatchObject({
      provider: { id: provider.id }, model: target.model, requestedModel: 'selected-alias',
      usageContext: { source: 'context', runId: 'fixture-run', correlationId: 'fixture-conversation' },
      requireOutputTokenBound: true, allowFallback: false, stream: false,
      settings: { upstreamMaxRetries: 0, requestRectificationEnabled: false, remoteCompactMode: 'off' },
    })
    await request.onExecutionTarget!(target)
    await expect(request.onExecutionTarget!({ ...target, attemptId: 'rectification-attempt' })).rejects.toThrow()
    return ''
  })

  await expect(runApplicationContextSummary(admittedInput({ reserveAttempt }))).resolves.toMatchObject({ ok: false })
  expect(reserveAttempt).toHaveBeenCalledTimes(1)
  expect(reserveAttempt).toHaveBeenCalledWith(target)
})

it('does not reserve on a changed key or binding and falls back when the optional budget is denied', async () => {
  const reserveAttempt = jest.fn(async () => false)
  generate.mockImplementationOnce(async request => {
    await request.onExecutionTarget!({ ...target, credentialSource: { kind: 'group', groupId: 'changed-key' } })
    return 'Must not be accepted'
  })

  await expect(runApplicationContextSummary(admittedInput({ reserveAttempt }))).resolves.toMatchObject({
    ok: false, failureCode: 'not_admitted', recentMessages: recent,
  })
  expect(reserveAttempt).not.toHaveBeenCalled()
  await expect(runApplicationContextSummary(admittedInput({ reserveAttempt }))).resolves.toMatchObject({
    ok: false, failureCode: 'not_admitted', recentMessages: recent,
  })
  expect(reserveAttempt).toHaveBeenCalledTimes(1)
})

it('does not turn a failed attempt or usage receipt write into a local fallback', async () => {
  const writeFailure = new Error('Synthetic reservation write failed')
  await expect(runApplicationContextSummary(admittedInput({ reserveAttempt: async () => { throw writeFailure } }))).rejects.toBe(writeFailure)

  const settlementFailure = new ProviderExecutionTargetObserverError(new Error('Synthetic settlement write failed'))
  generate.mockImplementationOnce(async request => {
    await request.onExecutionTarget!(target)
    throw settlementFailure
  })
  await expect(runApplicationContextSummary(admittedInput())).rejects.toBe(settlementFailure)
})

it.each([
  { modelContextCompressionEnabled: false },
  { remoteCompactMode: 'off' },
  { remoteCompactMode: 'required' },
  { localCompressionAllowed: false },
] as const)('does not call the provider when %j disallows a summary', async settings => {
  const input = admittedInput()
  input.route.settings = { ...input.route.settings, ...settings }
  await expect(runApplicationContextSummary(input)).resolves.toMatchObject({ ok: false, failureCode: 'not_admitted', recentMessages: recent })
  expect(generate).not.toHaveBeenCalled()
})

it.each(['aborted', 'timeout'] as const)('ignores a provider result that arrives after the auxiliary request is %s', async reason => {
  const caller = new AbortController()
  jest.useFakeTimers()
  try {
    generate.mockImplementationOnce(async request => {
      await request.onExecutionTarget!(target)
      if (reason === 'aborted') caller.abort()
      else jest.advanceTimersByTime(1_000)
      return 'Late summary text'
    })
    await expect(runApplicationContextSummary(admittedInput({ signal: caller.signal, timeoutMs: 1_000 }))).resolves.toMatchObject({
      ok: false, failureCode: reason, summary: '', recentMessages: recent,
    })
  } finally { jest.useRealTimers() }
})
