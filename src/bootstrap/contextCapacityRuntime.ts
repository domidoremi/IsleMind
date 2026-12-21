import {
  createSqliteAssistantRunPersistence,
  projectContextCapacity,
  type ContextCapacityView,
} from '@/modules/assistant-runtime'
import { throwIfAborted } from '@/core'
import { createExpoSqliteDatabaseProvider } from '@/platform/storage'
import { loadAssistantRunUsageAttempts } from './usageStatisticsRuntime'

const runPersistence = createSqliteAssistantRunPersistence(createExpoSqliteDatabaseProvider())

export type ContextCapacityLoadResult =
  | { readonly kind: 'ready'; readonly view: ContextCapacityView; readonly reportedInput?: ContextReportedInput }
  /** The conversation has no run that captured a context receipt yet. */
  | { readonly kind: 'empty' }
  /** The stored receipt could not be decoded. Diagnostic data only, so the caller degrades. */
  | { readonly kind: 'unreadable' }

export interface ContextReportedInput {
  readonly attemptId: string
  readonly tokens: number
  readonly recordedAt: number
}

/**
 * Reads the most recent durable context receipt for a conversation and projects
 * it for the Chat context capacity card. The receipt is captured before the
 * first provider dispatch of a run. It describes the latest captured request
 * plan, not proof that a provider received or completed it.
 */
export async function loadContextCapacity(
  conversationId: string,
  signal?: AbortSignal,
): Promise<ContextCapacityLoadResult> {
  throwIfAborted(signal)
  if (!conversationId.trim()) return { kind: 'empty' }
  let captured
  try {
    captured = await runPersistence.getLatestContextReceipt(conversationId, signal)
  } catch {
    throwIfAborted(signal)
    return { kind: 'unreadable' }
  }
  throwIfAborted(signal)
  if (!captured) return { kind: 'empty' }
  const view = projectContextCapacity({
    runId: captured.runId,
    capturedAt: captured.capturedAt,
    receipt: captured.receipt,
  })
  // Exact run counters are bounded. Missing or mismatched attribution is
  // unknown; never substitute another conversation, continuation, or estimate.
  let reportedInput: ContextReportedInput | undefined
  try {
    const { records, truncated } = await loadAssistantRunUsageAttempts(view.runId, view.providerId, signal)
    throwIfAborted(signal)
    // Find the unique initial Chat attempt before checking its outcome. A
    // successful repair or a repeated initial attempt after resume cannot
    // supply the first request snapshot's reported input.
    const initialAttempts = records.filter(record => record.runId === view.runId
      && record.conversationId === conversationId && record.providerId === view.providerId
      && record.operationSource === 'chat' && record.dataSource === 'live-provider'
      && record.attempt === 0 && record.attemptReason === 'initial')
    const first = initialAttempts.length === 1 ? initialAttempts[0] : undefined
    const inputTokens = first?.tokens.inputTokens
    if (!truncated && first && first.occurredAt >= view.capturedAt && first.upstreamModel === view.model
      && first.status === 'success' && first.measurementSource === 'provider'
      && inputTokens !== undefined && Number.isSafeInteger(inputTokens) && inputTokens >= 0) reportedInput = {
      attemptId: first.id, tokens: inputTokens, recordedAt: first.completedAt,
    }
  } catch {
    throwIfAborted(signal)
    // Optional diagnostic usage cannot hide the durable context plan.
  }
  return {
    kind: 'ready',
    view,
    ...(reportedInput ? { reportedInput } : {}),
  }
}
