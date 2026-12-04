import type { AssistantContextPlanReceipt, AssistantRun, AssistantSummaryRecoveryBinding } from '@/modules/assistant-runtime'
import { resolveConversationContextSettings } from '@/modules/conversations'
import { mergeApplicationSummaryIntoContextPrompt, resolveApplicationContextSummaryBudget, resolveProviderLocalCompressionPrivacy,
  resolveProviderRemoteCompactThreshold, type ApplicationContextSummaryMessage, type ProviderRuntimeChatRequest } from '@/modules/providers'
import { estimateMessageTokens, estimateTextTokens } from '@/services/tokenUsage'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import type { Message } from '@/types/chatContracts'
import { reserveContextSummaryAttempt } from './assistantRunGovernance'
import { readSummaryDialogueContent } from './contextPlanning'
import { runApplicationContextSummary } from './providerApplicationContextSummary'
import { providerRemoteCompactLifecycle } from './providerRemoteCompactLifecycle'

type SummaryMainRequest = ProviderRuntimeChatRequest & { readonly contextPrompt: string }
type SummaryPayload = { readonly messages: ApplicationContextSummaryMessage[]; readonly contextPrompt: string;
  readonly isSelectionPolicyCurrent: () => boolean }

export async function prepareConversationContextSummary(input: {
  request: SummaryMainRequest
  receipt?: AssistantContextPlanReceipt
  baseContextPrompt?: string
  sourceMessages: readonly Message[]
}) {
  const { request, receipt, baseContextPrompt } = input
  const constraint = request.executionConstraint
  const policy = receipt?.contextPolicy
  if (baseContextPrompt === undefined || !receipt || !policy?.enabled || !policy.modelSummaryEnabled
    || policy.strategy !== 'local-structured-v2' || !receipt.compression.triggered
    || !constraint || request.attachments?.length || request.providerToolDeclarations?.length
    || request.webSearchMode !== 'off' || request.remoteCompactEligible || request.previousResponseId
    || !summarySettingsAllow(request.settings) || input.sourceMessages.some(message => message.attachments?.length)) return
  const conversationId = request.conversationId
  if (!conversationId) return
  const { recentCount, summaryCharBudget } = resolveApplicationContextSummaryBudget()
  const dialogue: ApplicationContextSummaryMessage[] = input.sourceMessages.flatMap(message => {
    const content = readSummaryDialogueContent(message)
    return content ? [{ role: message.role, content }] : []
  })
  if (dialogue.length <= recentCount) return
  const isCurrent = () => {
    if (request.isSelectionPolicyCurrent?.() === false) return false
    const conversation = useChatStore.getState().conversations.find(item => item.id === conversationId)
    const settings = resolveConversationContextSettings(useSettingsStore.getState().settings, conversation)
    return summarySettingsAllow(settings) && !providerRemoteCompactLifecycle.getCompactionGuardState(conversationId).autoDisabled
      && (policy.estimatedPreCompactionTokens ?? 0) >= resolveProviderRemoteCompactThreshold(settings.remoteCompactThreshold) * policy.requestBudgetTokens
  }
  if (!isCurrent() || request.signal?.aborted) return
  const { sampleProviderChatFirstDispatchBounds } = await import('./providerRuntimeExecutor')
  const baseline = (await sampleProviderChatFirstDispatchBounds(request))?.maximum
  if (!baseline || !isCurrent() || request.signal?.aborted) return

  return async (run: AssistantRun, signal: AbortSignal, rememberHold: (attemptId: string) => void): Promise<{
    readonly receipt: AssistantContextPlanReceipt
    readonly payload?: SummaryPayload
    readonly summaryRecovery?: AssistantSummaryRecoveryBinding
  }> => {
    const fallback = (code: string) => ({ receipt: { ...receipt,
      failureCodes: [...new Set([...receipt.failureCodes, code])].slice(-64) } })
    if (!isCurrent()) return fallback('summary_policy_changed')
    const result = await runApplicationContextSummary({
      route: { ...request, executionConstraint: constraint, isSelectionPolicyCurrent: isCurrent },
      runId: run.id, signal, conversationId, sessionId: request.sessionId, messages: dialogue,
      contextPrompt: baseContextPrompt, modelContextWindow: receipt.budget.modelContextWindow,
      async reserveAttempt(target) {
        if (signal.aborted || !isCurrent()) return false
        const held = await reserveContextSummaryAttempt(run, target, baseline)
        if (held) rememberHold(target.attemptId)
        return held
      },
    })
    if (!isCurrent()) return fallback('summary_policy_changed')
    if (!result.ok || !result.summary) return fallback(`summary_${result.failureCode ?? 'empty_summary'}`)
    if (result.summary.length > summaryCharBudget) return fallback('summary_output_too_large')

    const payload = { messages: result.recentMessages, contextPrompt: result.contextPrompt, isSelectionPolicyCurrent: isCurrent }
    const sample = sampleProviderChatFirstDispatchBounds({ ...request, ...payload, signal })
    const bounds = sample?.maximum
    if (!isCurrent()) return fallback('summary_policy_changed')
    // Keep the local request intact unless the returned text proves both fit and a smaller input reservation.
    if (!bounds || bounds.inputEstimate >= baseline.inputEstimate || bounds.outputReservation > baseline.outputReservation) {
      return fallback('summary_no_capacity_gain')
    }
    const applied = appliedSummaryReceipt({ receipt, payload, dialogue, summary: result.summary })
    // Alias-aware request restoration requires separate evidence. Only capture
    // an unambiguous wire identity that the recovery adapter can reconstruct.
    const summaryRecovery: AssistantSummaryRecoveryBinding | undefined = sample?.bodyDigest
      && request.model === constraint.identity.model && (request.requestedModel ?? request.model) === request.model
      && isConversationSummaryRecoveryPolicyCurrent(conversationId, applied)
      ? { schema: 'islemind.application-summary-recovery.v1', identity: constraint.identity,
          scope: constraint.scope, bodyDigest: sample.bodyDigest }
      : undefined
    return { payload, receipt: applied, ...(summaryRecovery ? { summaryRecovery } : {}) }
  }
}

export function isConversationSummaryRecoveryPolicyCurrent(conversationId: string, receipt: AssistantContextPlanReceipt): boolean {
  const policy = receipt.contextPolicy
  if (receipt.conversationId !== conversationId || receipt.compression.strategy !== 'application-model-summary'
    || !receipt.compression.triggered || !policy?.enabled || !policy.modelSummaryEnabled || policy.mode !== 'auto'
    || policy.strategy !== 'application-model-summary' || policy.requestBudgetTokens <= 0) return false
  const conversation = useChatStore.getState().conversations.find(item => item.id === conversationId)
  if (!conversation) return false
  const global = useSettingsStore.getState().settings
  const effective = resolveConversationContextSettings(global, conversation)
  const source = effective !== global ? 'conversation'
    : typeof global.remoteCompactThreshold === 'number' && Number.isFinite(global.remoteCompactThreshold) ? 'global' : 'default'
  const threshold = resolveProviderRemoteCompactThreshold(effective.remoteCompactThreshold)
  return summarySettingsAllow(effective) && policy.source === source && policy.threshold === threshold
    && (policy.estimatedPreCompactionTokens ?? 0) >= threshold * policy.requestBudgetTokens
    && !providerRemoteCompactLifecycle.getCompactionGuardState(conversationId).autoDisabled
}

function summarySettingsAllow(settings: ProviderRuntimeChatRequest['settings']): boolean {
  return settings?.modelContextCompressionEnabled === true && (settings.remoteCompactMode ?? 'auto') === 'auto'
    && resolveProviderLocalCompressionPrivacy(settings).allowed
}

function appliedSummaryReceipt({ receipt, payload, dialogue, summary }: {
  receipt: AssistantContextPlanReceipt; payload: SummaryPayload; dialogue: readonly ApplicationContextSummaryMessage[]
  summary: string
}): AssistantContextPlanReceipt {
  // Local prefix hashes and remote-state diagnostics describe a different body.
  const { manifestId, prefixHash, cacheDiagnostics, ...base } = receipt
  const summaryTokens = estimateTextTokens(summary)
  const contextPromptTokens = estimateTextTokens(payload.contextPrompt)
  const summaryBlockTokens = estimateTextTokens(mergeApplicationSummaryIntoContextPrompt({ summary }))
  const messageTokens = estimateMessageTokens(payload.messages)
  // The planner's request budget is already net of the fixed system and base context prompt.
  const estimatedInputTokens = messageTokens + summaryBlockTokens
  const oldMessages = dialogue.slice(0, -payload.messages.length)
  const sourceTokens = estimateMessageTokens(oldMessages)
  const sourceManifest = receipt.sourceManifest.flatMap(source => {
    if (source.type === 'remote_compact_state') return []
    const history = source.type === 'history_summary'
    if (!history && source.type !== 'recent_messages') return [source]
    const estimatedTokens = history ? summaryBlockTokens : messageTokens
    return [{ ...source,
      sourceId: history ? 'application-model-summary' : source.sourceId,
      decision: 'included' as const, reason: 'included', estimatedTokens,
      tokenCap: history ? summaryBlockTokens : source.tokenCap,
      originalEstimatedTokens: history ? sourceTokens : sourceTokens + messageTokens,
      budgetShare: Math.round((estimatedTokens / Math.max(1, base.budget.requestBudgetTokens)) * 1000) / 1000,
    }]
  })
  const fragmentBudget = sourceManifest.reduce((total, source) => ({
    includedFragmentTokens: total.includedFragmentTokens + (source.decision === 'excluded' ? 0 : source.estimatedTokens),
    originalFragmentTokens: total.originalFragmentTokens + source.originalEstimatedTokens,
    totalTokenCap: total.totalTokenCap + source.tokenCap,
  }), { includedFragmentTokens: 0, originalFragmentTokens: 0, totalTokenCap: 0 })
  return {
    ...base, sourceManifest,
    budget: { ...base.budget, ...fragmentBudget, contextPromptTokens, messageTokens, estimatedInputTokens,
      activeContextTokens: base.budget.fixedTokens + estimatedInputTokens,
      tokensUntilCompaction: Math.max(0, base.budget.requestBudgetTokens - estimatedInputTokens) },
    compression: { ...base.compression, strategy: 'application-model-summary', triggerReason: 'message_budget_exceeded',
      sourceMessageCount: oldMessages.length, keptMessageCount: payload.messages.length, sourceTokens,
      compressedTokens: summaryBlockTokens, estimatedSavedTokens: Math.max(0, sourceTokens - summaryBlockTokens),
      compressionRatio: sourceTokens ? summaryBlockTokens / sourceTokens : 0, summaryTokens, summarySectionCount: 1 },
    ...(base.contextPolicy ? { contextPolicy: { ...base.contextPolicy, strategy: 'application-model-summary' } } : {}),
  }
}
