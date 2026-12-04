import {
  buildApplicationContextSummaryPrompt,
  classifyApplicationContextSummaryFailure,
  mergeApplicationSummaryIntoContextPrompt,
  parseApplicationContextSummaryText,
  resolveApplicationContextSummaryBudget,
  fitApplicationContextSummaryMessages,
  providerExecutionIdentityKey,
  ProviderExecutionTargetObserverError,
  resolveProviderLocalCompressionPrivacy,
  type ApplicationContextSummaryFailureCode,
  type ApplicationContextSummaryMessage,
  type ProviderChatExecutionConstraint,
  type ProviderExecutionTarget,
  APPLICATION_CONTEXT_SUMMARY_MAX_CONCURRENT,
} from '@/modules/providers'
import { generateProviderText } from '@/bootstrap/providerRuntime'
import { redactSensitiveText, snapshotPlainData, stripPrivateProtocolText } from '@/core'
import { estimateTextTokens } from '@/services/tokenUsage'
import type { ProviderRuntimeChatRequest } from '@/modules/providers'
import type { AIProvider } from '@/types/providerContracts'

export interface RunApplicationContextSummaryInput {
  /** The main turn's already admitted route and live revocation checks. */
  route: Pick<ProviderRuntimeChatRequest, 'provider' | 'model' | 'requestedModel' | 'settings'
    | 'readCurrentAccessSettings' | 'isSelectionPolicyCurrent'> & { executionConstraint: ProviderChatExecutionConstraint }
  runId: string
  /** Return false for optional budget denial; storage failures must reject. */
  reserveAttempt(target: ProviderExecutionTarget): Promise<boolean>
  messages: readonly ApplicationContextSummaryMessage[]
  /** Base context for the main turn; never included in the summary request. */
  contextPrompt?: string
  signal?: AbortSignal
  conversationId?: string
  sessionId?: string
  temperature?: number
  /** Override timeout (ms); otherwise derived from settings with a hard cap. */
  timeoutMs?: number
  /** Selected model context window used to bound this dedicated summary turn. */
  modelContextWindow?: number
  /** Explicit summary input budget; otherwise derived from modelContextWindow. */
  maxInputTokens?: number
  /** Main-turn system prompt, retained for composition-contract symmetry. */
  systemPrompt?: string
  /** Main-turn output budget, retained for composition-contract symmetry. */
  maxOutputTokens?: number
}

export interface RunApplicationContextSummaryResult {
  ok: boolean
  summary: string
  contextPrompt: string
  recentMessages: ApplicationContextSummaryMessage[]
  olderMessageCount: number
  failureReason?: string
  failureCode?: ApplicationContextSummaryFailureCode
  durationMs: number
  timeoutMs: number
  estimatedInputChars: number
  estimatedInputTokens: number
  summaryChars: number
  estimatedSavedChars: number
  truncatedMessageCount: number
}

let activeSummaryCount = 0

/**
 * Runs a dedicated non-streaming chat turn with the selected provider/model to
 * summarize older history. Enforces timeout + process-wide concurrency.
 * On failure returns ok:false so callers keep local packing.
 */
export async function runApplicationContextSummary(
  input: RunApplicationContextSummaryInput,
): Promise<RunApplicationContextSummaryResult> {
  const startedAt = Date.now()
  const { route, reserveAttempt, runId, signal, conversationId, sessionId } = input
  const provider = snapshotPlainData(route.provider)
  const constraint = snapshotPlainData(route.executionConstraint)
  const settings = snapshotPlainData(route.settings)
  const { model, requestedModel, isSelectionPolicyCurrent, readCurrentAccessSettings } = route
  const budget = resolveApplicationContextSummaryBudget({
    upstreamTimeoutMs: input.timeoutMs
      ?? settings?.upstreamRequestTimeoutMs
      ?? 60_000,
  })
  const timeoutMs = input.timeoutMs
    ? Math.min(budget.timeoutMs, Math.max(1_000, Math.floor(input.timeoutMs)))
    : budget.timeoutMs

  const dialogue = input.messages.filter(({ role, content }) => (role === 'user' || role === 'assistant') && typeof content === 'string')
  const recentMessages = dialogue.slice(-budget.recentCount).map(({ role, content }) => ({ role, content }))
  const oldestRetainedIndex = dialogue.length - recentMessages.length
  const redactSummaryText = createSummaryTextRedactor(provider)
  const maxInputTokens = input.maxInputTokens
    ?? Math.max(512, Math.floor((input.modelContextWindow ?? 8192) * 0.62) - budget.maxTokens)
  // Only a sanitized copy of older visible dialogue goes to the auxiliary model.
  // The latest turns and base context belong to the main request alone.
  const fitted = fitApplicationContextSummaryMessages({
    olderMessages: dialogue.slice(0, oldestRetainedIndex).map(({ role, content }) => ({ role, content: redactSummaryText(content) })),
    recentMessages: [],
    maxInputTokens,
    estimateTextTokens,
  })
  const boundedSplit = {
    olderMessages: fitted.olderMessages,
    recentMessages,
  }
  if (!boundedSplit.olderMessages.length) {
    return emptySuccess(input, boundedSplit.recentMessages, startedAt, timeoutMs, 'no_older_messages', fitted.estimatedInputTokens, fitted.truncatedMessageCount)
  }

  if (signal?.aborted) {
    return fail(input, boundedSplit, startedAt, timeoutMs, 'aborted', 'summary_aborted', 0, fitted.estimatedInputTokens, fitted.truncatedMessageCount)
  }
  if (settings?.modelContextCompressionEnabled !== true || (settings.remoteCompactMode ?? 'auto') !== 'auto'
    || !resolveProviderLocalCompressionPrivacy(settings).allowed) {
    return fail(input, boundedSplit, startedAt, timeoutMs, 'not_admitted', 'summary_not_admitted')
  }

  if (activeSummaryCount >= APPLICATION_CONTEXT_SUMMARY_MAX_CONCURRENT) {
    return fail(input, boundedSplit, startedAt, timeoutMs, 'concurrency_saturated', 'summary_concurrency_saturated')
  }
  const prompt = buildApplicationContextSummaryPrompt({
    olderMessages: boundedSplit.olderMessages,
    recentMessages: [],
    summaryCharBudget: budget.summaryCharBudget,
    maxTokens: budget.maxTokens,
  })

  activeSummaryCount += 1
  const timeoutController = new AbortController()
  const onParentAbort = () => timeoutController.abort()
  signal?.addEventListener('abort', onParentAbort, { once: true })
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs)
  let observed = false
  let admitted = false
  let rejected: 'not_admitted' | 'provider_error' | undefined
  let reservationFailure: { error: unknown } | undefined
  const request: ProviderRuntimeChatRequest = {
    provider,
    model,
    requestedModel,
    systemPrompt: prompt.systemPrompt,
    messages: [{ role: 'user', content: prompt.userPrompt }],
    maxTokens: budget.maxTokens,
    temperature: input.temperature ?? 0.2,
    generationParameterSources: { temperature: 'internal-policy', maxTokens: 'internal-policy' },
    requireOutputTokenBound: true,
    stream: false,
    signal: timeoutController.signal,
    conversationId,
    sessionId,
    usageContext: {
      source: 'context',
      runId,
      ...(conversationId ? { correlationId: conversationId } : {}),
    },
    executionConstraint: constraint,
    targetCredentialGroupId: constraint.identity.credentialSource.kind === 'group' ? constraint.identity.credentialSource.groupId : undefined,
    readCurrentAccessSettings,
    isSelectionPolicyCurrent,
    allowFallback: false,
    failoverPolicy: { mode: 'off' },
    async onExecutionTarget(target) {
      if (timeoutController.signal.aborted) throw new Error('The application summary was stopped.')
      // Some protocol and capacity corrections are independent of the retry count.
      if (observed) {
        rejected = 'provider_error'
        throw new Error('The application summary only admits one provider attempt.')
      }
      observed = true
      if (providerExecutionIdentityKey(target) === providerExecutionIdentityKey(constraint.identity)
        && target.scope?.scopeId === constraint.scope.scopeId && target.scope.epoch === constraint.scope.epoch) {
        try { admitted = await reserveAttempt(target) }
        catch (error) { reservationFailure = { error }; throw error }
      }
      if (!admitted) {
        rejected = 'not_admitted'
        throw new Error('The application summary route or budget was not admitted.')
      }
    },
    remoteCompactEligible: false,
    settings: {
      ...settings,
      remoteCompactMode: 'off',
      transportMode: 'http',
      requestRectificationEnabled: false,
      sessionAffinityEnabled: false,
      cacheInjectionEnabled: false,
      upstreamRequestTimeoutMs: timeoutMs,
      upstreamMaxRetries: 0,
    },
  }

  try {
    const raw = await generateProviderText(request)
    if (timeoutController.signal.aborted || rejected || !admitted) {
      throw new Error('The application summary did not complete an admitted attempt.')
    }
    const summary = redactSummaryText(parseApplicationContextSummaryText(raw)).trim()
    if (!summary) {
      return fail(input, boundedSplit, startedAt, timeoutMs, 'empty_summary', 'empty_summary', prompt.estimatedInputChars, fitted.estimatedInputTokens, fitted.truncatedMessageCount)
    }
    const durationMs = Date.now() - startedAt
    const sourceChars = estimateTranscriptChars(boundedSplit.olderMessages)
    return {
      ok: true,
      summary,
      contextPrompt: mergeApplicationSummaryIntoContextPrompt({
        baseContextPrompt: input.contextPrompt,
        summary,
      }),
      recentMessages: boundedSplit.recentMessages,
      olderMessageCount: boundedSplit.olderMessages.length,
      durationMs,
      timeoutMs,
      estimatedInputChars: prompt.estimatedInputChars,
      estimatedInputTokens: fitted.estimatedInputTokens,
      summaryChars: summary.length,
      estimatedSavedChars: Math.max(0, sourceChars - summary.length),
      truncatedMessageCount: fitted.truncatedMessageCount,
    }
  } catch (error) {
    if (reservationFailure) throw reservationFailure.error
    if (error instanceof ProviderExecutionTargetObserverError && !rejected) throw error
    const classified = classifyApplicationContextSummaryFailure(error)
    const code = signal?.aborted ? 'aborted'
      : timeoutController.signal.aborted ? 'timeout'
      : rejected ?? (admitted ? classified.code : 'not_admitted')
    return fail(
      input,
      boundedSplit,
      startedAt,
      timeoutMs,
      code,
      code === 'timeout' ? `summary_timeout_${timeoutMs}ms` : `summary_${code}`,
      prompt.estimatedInputChars,
      fitted.estimatedInputTokens,
      fitted.truncatedMessageCount,
    )
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onParentAbort)
    activeSummaryCount -= 1
  }
}

function createSummaryTextRedactor(provider: AIProvider): (text: string) => string {
  const knownKeys = [...new Set([provider.apiKey, ...(provider.credentialGroups ?? []).map(group => group.apiKey)]
    .map(key => key?.trim()).filter((key): key is string => !!key))].sort((left, right) => right.length - left.length)
  return (text) => {
    let visible = stripPrivateProtocolText(text)
    for (const key of knownKeys) visible = visible.replaceAll(key, '[redacted]')
    return redactSensitiveText(visible)
  }
}

/** Test/helper: current in-flight summary turns. */
export function getApplicationContextSummaryActiveCount(): number {
  return activeSummaryCount
}

/** Test helper: reset concurrency gate (do not use in production paths). */
export function resetApplicationContextSummaryConcurrencyForTests(): void {
  activeSummaryCount = 0
}

function emptySuccess(
  input: RunApplicationContextSummaryInput,
  recentMessages: ApplicationContextSummaryMessage[],
  startedAt: number,
  timeoutMs: number,
  _code: ApplicationContextSummaryFailureCode,
  estimatedInputTokens: number,
  truncatedMessageCount: number,
): RunApplicationContextSummaryResult {
  return {
    ok: true,
    summary: '',
    contextPrompt: input.contextPrompt?.trim() ?? '',
    recentMessages,
    olderMessageCount: 0,
    durationMs: Date.now() - startedAt,
    timeoutMs,
    estimatedInputChars: 0,
    estimatedInputTokens,
    summaryChars: 0,
    estimatedSavedChars: 0,
    truncatedMessageCount,
  }
}

function fail(
  input: RunApplicationContextSummaryInput,
  split: { olderMessages: ApplicationContextSummaryMessage[]; recentMessages: ApplicationContextSummaryMessage[] },
  startedAt: number,
  timeoutMs: number,
  code: ApplicationContextSummaryFailureCode,
  message: string,
  estimatedInputChars = 0,
  estimatedInputTokens = 0,
  truncatedMessageCount = 0,
): RunApplicationContextSummaryResult {
  return {
    ok: false,
    summary: '',
    contextPrompt: input.contextPrompt?.trim() ?? '',
    recentMessages: split.recentMessages,
    olderMessageCount: split.olderMessages.length,
    failureReason: message.slice(0, 240),
    failureCode: code,
    durationMs: Date.now() - startedAt,
    timeoutMs,
    estimatedInputChars,
    estimatedInputTokens,
    summaryChars: 0,
    estimatedSavedChars: 0,
    truncatedMessageCount,
  }
}

function estimateTranscriptChars(messages: readonly ApplicationContextSummaryMessage[]): number {
  return messages.reduce((sum, message) => sum + message.content.length, 0)
}
