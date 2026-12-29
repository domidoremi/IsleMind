import { measureJsonCharacters, sanitizeTraceMetadataValue, sanitizeTraceDisplayText, type ProcessTrace } from '@/core'
import { decodeModelOperationBatch, isModelOperationConfirmationExpired, MODEL_OPERATION_CONFIRMATION_TTL_MS, type AssistantRun, type AssistantRunSummary } from '@/modules/assistant-runtime'
import type { TaskEffectActivity } from '@/modules/tasks'
import type { AgentTaskPort } from './agentTaskPort'

/** Preserve stored metadata even when its timestamp is outside the displayable date range. */
export function agentRunDateLabel(timestamp: number, language?: string, format: 'date' | 'date-time' = 'date-time'): string {
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return '—'
  return format === 'date' ? date.toLocaleDateString(language) : date.toLocaleString(language)
}

/** Display data only; approval still submits the exact rendered continuation identity. */
export function agentConfirmationPreview(run: AssistantRun) {
  const pending = run.pendingModelOperation
  if (!pending) return undefined
  try {
    const call = pending.continuationState.call
    if (!isRecord(call) || call.operationId !== pending.operationId || !isRecord(call.arguments)) return undefined
    // Deliberately exclude providerMetadata, reasoning replay and continuation tokens.
    const display = { operationId: call.operationId, arguments: call.arguments }
    measureJsonCharacters(display, 16_000)
    const parameters = JSON.stringify(sanitizeTraceMetadataValue(call.arguments), null, 2)
    if (parameters.length > 24_000) return undefined
    const queued = pending.continuationState.operationBatch
    const batch = queued ? decodeModelOperationBatch(queued) : undefined
    if (batch && (batch.calls[batch.receipts.length]?.callId !== pending.callId
      || batch.startStepIndex + batch.receipts.length !== pending.stepIndex)) return undefined
    return { operation: sanitizeTraceDisplayText(call.operationId, 320), parameters,
      ...(batch ? { position: batch.receipts.length + 1, total: batch.calls.length } : {}) }
  } catch { return undefined }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Only root Agents own the execution scope. A gap is not a durable status. */
export function agentExecutionNeedsReview(run: AssistantRun | AssistantRunSummary, check: AgentTaskPort['hasUnconfirmedExecution']) {
  const agentOwned = ('agentDefinition' in run && !!run.agentDefinition) || ('agentName' in run && !!run.agentName)
  return agentOwned && !!run.engineVersion && !run.parentRunId && run.cancellationRequestedAt === undefined
    && (run.status === 'running' || run.status === 'queued') && check(run.id, run.status)
}

/** A durable stop request is visible until a terminal status replaces it. */
export function agentRunStatusLabelKey(run: Pick<AssistantRun, 'status' | 'engineVersion' | 'cancellationRequestedAt'>, executionUnconfirmed: boolean) {
  const terminal = run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled'
  return !run.engineVersion ? 'agentTasks.legacy'
    : run.cancellationRequestedAt !== undefined && !terminal ? 'agentTasks.cancelling'
    : executionUnconfirmed ? 'agentSchedules.state.needs-review' : `agentTasks.status.${run.status}`
}

/** Rejections recorded before any executor dispatch; the operation did not run. */
const NOT_EXECUTED_CODES = new Set(['confirmation_expired', 'authorization_denied', 'confirmation_state_invalid',
  'catalog_revision_mismatch', 'confirmation_already_consumed', 'step_limit_reached', 'arguments_invalid',
  'operation_unavailable', 'operation_identity_mismatch', 'schema_revision_mismatch', 'catalog_not_frozen', 'multiple_operations_requested'])

/** A run's final answer is not evidence that an unfinished operation succeeded. */
export function agentActivityState(trace: ProcessTrace, run: AssistantRun, executionUnconfirmed = false) {
  if (trace.status === 'pending') {
    if (run.status === 'cancelled') return 'cancelled'
    // A terminal run cannot approve it anymore; it never dispatched.
    return run.status === 'succeeded' || run.status === 'failed' ? 'notExecuted' : 'waiting'
  }
  if (trace.status === 'error' && NOT_EXECUTED_CODES.has(String(trace.metadata?.code || trace.metadata?.errorCode || ''))) return 'notExecuted'
  if (trace.status !== 'running') return trace.status
  if (run.status === 'running' && run.cancellationRequestedAt === undefined && !executionUnconfirmed) return 'running'
  if (run.lifecycleCheckpoint?.effectCertainty === 'uncertain') return 'uncertain'
  return 'incomplete'
}

export type AgentTone = 'default' | 'mint' | 'amber' | 'danger'

/** Visual tone only; wording always comes from the actual durable state. */
export function agentRunTone(run: AssistantRun): AgentTone {
  if (run.lifecycleCheckpoint?.effectCertainty === 'uncertain' && run.status !== 'running') return 'amber'
  if (run.status === 'succeeded') return 'mint'
  if (run.status === 'failed') return 'danger'
  if (run.status === 'awaiting-confirmation' || run.status === 'paused') return 'amber'
  return 'default'
}

export function agentStateTone(state: string): AgentTone {
  if (state === 'done' || state === 'succeeded') return 'mint'
  if (state === 'error' || state === 'failed') return 'danger'
  if (['waiting', 'awaiting-confirmation', 'paused', 'uncertain', 'incomplete', 'skipped', 'partial', 'notExecuted', 'handoff', 'requested'].includes(state)) return 'amber'
  return 'default'
}

/** Paused runs whose last operation outcome is unknown can only be inspected and stopped. */
export function agentRecoveryMode(run: AssistantRun): 'resumable' | 'reconciliation' | undefined {
  if (run.status !== 'paused') return undefined
  const checkpoint = run.lifecycleCheckpoint
  if (checkpoint?.effectCertainty === 'uncertain' || checkpoint?.recovery === 'reconciliation-required') return 'reconciliation'
  return checkpoint?.recovery === 'resumable' ? 'resumable' : undefined
}

export function agentConfirmationExpiry(run: AssistantRun, now: number) {
  const pending = run.pendingModelOperation
  if (!pending) return undefined
  return { expiresAt: pending.requestedAt + MODEL_OPERATION_CONFIRMATION_TTL_MS,
    expired: isModelOperationConfirmationExpired(pending.requestedAt, now) }
}

const KNOWN_RECEIPT_CODES = new Set(['confirmation_declined', 'confirmation_expired', 'authorization_denied', 'batch_stopped',
  'confirmation_already_consumed', 'confirmation_state_invalid', 'catalog_revision_mismatch', 'execution_failed', 'cancelled',
  'permission_required', 'confirmation_required', 'step_limit_reached', 'arguments_invalid', 'operation_unavailable'])

/** Receipt codes are data; unknown codes are displayed verbatim (bounded), never mapped to success. */
export function agentReceiptCode(code: unknown): { key?: string; raw: string } | undefined {
  if (typeof code !== 'string' || !code) return undefined
  const raw = sanitizeTraceDisplayText(code, 120)
  return KNOWN_RECEIPT_CODES.has(code) ? { key: `agentTasks.code.${code}`, raw } : { raw }
}

// The operation journal retains the manifest ID, not the native intent's launch details.
const ANDROID_HANDOFFS = new Map([
  ['android:calendar.open_create_event', 'calendar'],
  ['android:reminder.open_create_todo', 'reminder'],
  ['android:notifications.open_settings', 'notifications'],
  ['android:apk.open_installer', 'installer'],
  ['android:alarm.open_create_intent', 'alarm'],
])

export function agentActivitySummary(trace: ProcessTrace, run: AssistantRun, executionUnconfirmed = false) {
  const toolId = typeof trace.metadata?.toolId === 'string' ? trace.metadata.toolId : ''
  const external = ANDROID_HANDOFFS.get(toolId)
  const state = external && trace.status === 'done'
    ? external === 'alarm' ? 'requested' : 'handoff'
    : agentActivityState(trace, run, executionUnconfirmed)
  const code = trace.status === 'done' ? undefined : agentReceiptCode(trace.metadata?.code || trace.metadata?.errorCode)
  let hint = code?.key
  if (state === 'handoff' || state === 'requested') hint = `agentTasks.activityHint.${external}`
  else if (trace.status === 'pending') hint = state === 'waiting' ? 'agentTasks.activityHint.waiting' : undefined
  else if (state === 'running') hint = 'agentTasks.activityHint.running'
  else if (state === 'uncertain' || state === 'incomplete') hint = 'agentTasks.activityHint.verify'
  else if (state === 'error') hint = 'agentTasks.activityHint.error'
  const titleKey = external ? `deviceCapabilities.${toolId.replace(':', '.')}` : undefined
  return { state, titleKey, hint, code }
}

/** A completed no-op has a receipt but is not a new file or directory. */
export function agentEffectApplied(entry: TaskEffectActivity) {
  return entry.state === 'succeeded' && entry.receipt?.effect === 'applied'
}

/** Human-readable receipt rows; URIs remain selectable evidence rather than parsed display names. */
export function agentEffectRows(entry: TaskEffectActivity, expanded = true) {
  const { intent, receipt } = entry
  const rows: { label: string; value: string }[] = []
  const push = (label: string, value: unknown) => {
    if (typeof value === 'string' && value) rows.push({ label, value: sanitizeTraceDisplayText(value, 4096) })
  }
  if (expanded || !intent.targetName?.includes('://')) push('targetName', intent.targetName)
  if (!expanded) return rows
  push('sourceUri', intent.sourceUri)
  push('sourceParentUri', intent.sourceParentUri)
  push('targetParentUri', intent.targetParentUri)
  if (receipt) {
    push('targetUri', receipt.targetUri)
    rows.push({ label: 'bytesCopied', value: String(receipt.bytesCopied) })
    if (receipt.completedSteps?.length) rows.push({ label: 'completedSteps', value: receipt.completedSteps.join(' → ') })
    push('reason', receipt.reason)
  }
  return rows
}

/** Partial, uncertain and missing receipts require target inspection before any new request. */
export function agentEffectNeedsReview(entry: TaskEffectActivity) {
  return !entry.receipt || entry.state === 'uncertain' || entry.receipt.effect === 'partial' || entry.receipt.effect === 'uncertain'
}
