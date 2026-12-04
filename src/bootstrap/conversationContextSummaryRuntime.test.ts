import type { AssistantRun } from '@/modules/assistant-runtime'
import type { Message } from '@/types/chatContracts'
import { loadProviderAdmissionStoreFixture, prepareStoreExecution } from './testing/providerAdmissionStoreFixture'

it('reports selected model summaries in planner units while holding wire capacity separately', async () => {
  const fixture = await loadProviderAdmissionStoreFixture()
  try {
    const { asAssistantRunId } = require('@/core') as typeof import('@/core')
    const { buildAssistantContextPlanReceipt, projectContextCapacity } = require('@/modules/assistant-runtime') as typeof import('@/modules/assistant-runtime')
    const { estimateMessageTokens, estimateTextTokens } = require('@/services/tokenUsage') as typeof import('@/services/tokenUsage')
    const { prepareConversationContextSummary } = require('./conversationContextSummaryRuntime') as typeof import('./conversationContextSummaryRuntime')
    const { planChatContext } = require('./contextPlanning') as typeof import('./contextPlanning')
    const { req, wire } = await prepareStoreExecution(fixture, 'primary', { type: 'openai-compatible', model: 'fixture-model' })
    const settings = { ...fixture.useSettingsStore.getState().settings,
      modelContextCompressionEnabled: true, remoteCompactMode: 'auto' as const }
    fixture.useSettingsStore.setState({ settings })
    const sourceMessages: Message[] = [
      'Archive question', '\u5408\u6210\u8bb0\u5f55\u3002'.repeat(3_000), 'Archive decision',
      'First reply', 'Next question', 'Second reply', 'Follow-up question', 'Third reply', 'What comes next?',
    ].map((content, index) => ({ id: `message-${index}`, role: index % 2 ? 'assistant' : 'user',
      status: 'done', content, timestamp: index }))
    const { provider, model } = req
    const conversationId = 'conversation'
    const systemPrompt = 'Keep answers concise and preserve current constraints.'
    const plan = planChatContext({ messages: sourceMessages,
      contextSources: [{ id: 'base', type: 'retrieved_context', text: 'Background is already in the main request.' }],
      modelContextWindow: 8_192, maxOutputTokens: 100, systemPrompt, provider, providerType: provider.type, model, settings })
    const receipt = buildAssistantContextPlanReceipt({ providerId: provider.id, model, conversationId,
      settings, plan, activePrompt: plan.packed })
    const request = { ...req, conversationId, systemPrompt, settings, webSearchMode: 'off' as const,
      messages: plan.messages, contextPrompt: plan.contextPrompt }
    const baseContextPrompt = plan.remoteCompactProbe.contextPrompt
    const baseline = fixture.executor.sampleProviderChatFirstDispatchBounds(request)?.maximum
    expect(baseline).toBeDefined()
    const prepare = await prepareConversationContextSummary({ request, receipt, baseContextPrompt, sourceMessages })
    expect(prepare).toBeDefined()

    const runId = asAssistantRunId('summary-capacity-run')
    await fixture.assistantRunBudgetStore.create(runId)
    const summary = 'Keep the archived baseline.'
    wire.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: summary } }],
      usage: { prompt_tokens: 31, completion_tokens: 7, total_tokens: 38 } }))
    const selected = await prepare!({ id: runId } as AssistantRun, new AbortController().signal, jest.fn())
    expect(wire).toHaveBeenCalledTimes(1)
    expect((await fixture.assistantRunBudgetStore.get(runId))?.mainRequestHolds).toMatchObject([baseline])
    if (!selected.payload) throw new Error('Expected the model summary to replace the local payload')
    const { contextPrompt } = selected.payload
    const fixedPrefix = `${baseContextPrompt}\n\n`
    expect(contextPrompt.startsWith(fixedPrefix)).toBe(true)
    const summaryBlock = contextPrompt.slice(fixedPrefix.length)
    expect(summaryBlock).toContain(summary)
    const messageTokens = estimateMessageTokens(sourceMessages.slice(-6))
    const summaryBlockTokens = estimateTextTokens(summaryBlock)
    const packedTokens = messageTokens + summaryBlockTokens
    const capacity = projectContextCapacity({ receipt: selected.receipt, runId, capturedAt: 0 })
    const fixedFragmentTokens = receipt.sourceManifest.filter(source => source.decision !== 'excluded'
      && source.type !== 'recent_messages' && source.type !== 'history_summary' && source.type !== 'remote_compact_state')
      .reduce((total, source) => total + source.estimatedTokens, 0)
    expect(selected.receipt.budget).toMatchObject({ contextPromptTokens: estimateTextTokens(contextPrompt), messageTokens })
    expect(selected.receipt.compression.compressedTokens).toBe(summaryBlockTokens)
    expect(capacity).toMatchObject({ estimatedMessageTokens: packedTokens,
      usedTokens: fixedFragmentTokens + packedTokens,
      activeContextTokens: plan.packed.fixedTokens + packedTokens,
      tokensUntilCompaction: plan.packed.budgetTokens - packedTokens })
    expect(selected.receipt.budget.includedFragmentTokens).toBe(capacity.usedTokens)
    expect(capacity.segments).toContainEqual(expect.objectContaining({ type: 'recent_messages', tokens: messageTokens }))
    expect(capacity.segments).toContainEqual(expect.objectContaining({ type: 'history_summary', tokens: summaryBlockTokens }))
  } finally { await fixture.close() }
})
