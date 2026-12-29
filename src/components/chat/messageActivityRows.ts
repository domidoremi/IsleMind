import type { ProcessTrace } from '@/core'
import { sanitizeTraceDisplayText as safeActivityText } from '@/core'
import { isMessageResponseActive, safeResponseLifecycleSummary } from '@/modules/conversations'
import type { AndroidFileReview } from '@/modules/tasks'
import { readVisibleChatMessageText } from '@/services/chatInternalOutputGuard'
import type { Message, MessageResponseLifecycleEntry, ResponseLifecycleStage } from '@/types/chatContracts'
import type { TFunction } from 'i18next'
import {
  androidHandoffForTrace, fileReceiptForTrace, formatProcessTraceForDisplay, isAgentIntentTrace, isAgentPlanTrace,
  isAgentWorkflowEnvelopeTrace, isWorkArtifactAuditTrace, metadataSummaryForTrace, type AndroidFileResult, type AndroidHandoff,
} from './tracePresentation'

export type MessageActivityState = ProcessTrace['status'] | 'waiting' | 'incomplete' | 'paused'
export type MessageActivityKind = ResponseLifecycleStage | 'command' | 'edit' | 'search' | 'retrieval' | 'tool' | 'tool_request'
export interface MessageActivityDetail {
  kind: 'summary' | 'input' | 'output'
  text: string
}
export interface MessageActivityRow {
  id: string
  kind: MessageActivityKind
  state: MessageActivityState
  androidHandoff?: AndroidHandoff
  fileResult?: AndroidFileResult
  fileReview?: AndroidFileReview
  subject?: string
  startedAt?: number
  completedAt?: number
  durationMs?: number
  details: MessageActivityDetail[]
}

/** Project recorded events, not a fabricated checklist. A trace keeps its identity
 * when its result arrives, so expanding one activity never opens another one. */
export function collectMessageActivityRows(
  message: Message,
  traces: ProcessTrace[],
  replyStarted = Boolean(readVisibleChatMessageText(message).trim()),
): MessageActivityRow[] {
  const paused = message.responseLifecycle?.stage === 'paused'
  // Workflow bookkeeping uses the historical "reasoning" trace type too. It
  // is not model thinking and must not produce several meaningless "Completed"
  // rows (or leak its internal step/status text into a thinking disclosure).
  const currentTraces = [...new Map(traces.map(trace => [trace.id, trace])).values()]
  const internalTraceIds = new Set(currentTraces.filter(trace => isAgentIntentTrace(trace) || isAgentPlanTrace(trace) ||
    isAgentWorkflowEnvelopeTrace(trace) || isNonExecutionTrace(trace) || (trace.type === 'reasoning' && trace.id.endsWith('-start') &&
      Boolean(trace.metadata?.toolName || trace.metadata?.toolId))).map(trace => trace.id))
  const visibleTraces = currentTraces.filter(trace => !trace.metadata?.hiddenSignature && trace.type !== 'system' && !internalTraceIds.has(trace.id))
  const traceRows = new Map(visibleTraces.map(trace => [trace.id, activityForTrace(trace, message.status, paused)]))
  const history = message.responseLifecycle?.history ?? []
  const rows: MessageActivityRow[] = []
  const linked = new Set<string>()
  for (const [index, entry] of history.entries()) {
    if (entry.traceId && internalTraceIds.has(entry.traceId)) continue
    if (entry.stage === 'completed' || entry.stage === 'error' || entry.stage === 'cancelled') continue
    // The response body itself displays generation once text has arrived.
    if (entry.stage === 'generating' && replyStarted) continue
    const next = history[index + 1]
    const matches = visibleTraces.filter(trace => matchesLifecycleActivity(trace, entry, next))
    if (matches.length) {
      for (const trace of matches) {
        const row = traceRows.get(trace.id)!
        if (!linked.has(trace.id)) {
          row.startedAt ??= entry.startedAt
          rows.push(row)
          linked.add(trace.id)
        }
        if (entry.stage === 'thinking') {
          const summary = safeActivitySummary(entry.summary)
          if (summary) row.details = [{ kind: 'summary', text: summary }]
        }
      }
      continue
    }
    const summary = entry.stage === 'thinking' || entry.stage === 'paused' ? safeActivitySummary(entry.summary) : undefined
    rows.push({
      id: `lifecycle:${entry.stage}:${entry.startedAt}:${entry.traceId ?? ''}`,
      kind: entry.stage,
      state: entry.stage === 'paused'
        ? entry.completedAt !== undefined ? 'done' : 'paused'
        : next?.stage === 'error' || next?.stage === 'cancelled'
          ? next.stage
          : entry.completedAt !== undefined
            ? 'done'
            : unsettledState(message.status, paused),
      startedAt: entry.startedAt,
      completedAt: entry.completedAt,
      details: summary ? [{ kind: 'summary', text: summary }] : [],
    })
  }
  for (const trace of visibleTraces) {
    if (!linked.has(trace.id)) rows.push(traceRows.get(trace.id)!)
  }
  // Sort by start, never completion: a slow parallel command must not jump down
  // the list (or exchange disclosure state with a faster command) on completion.
  rows.sort((a, b) => (a.startedAt ?? message.startedAt ?? message.timestamp) - (b.startedAt ?? message.startedAt ?? message.timestamp))
  if (paused && !rows.some(row => row.kind === 'paused')) {
    rows.push({ id: 'pause', kind: 'paused', state: 'paused', details: [] })
  }
  if (!rows.length && !replyStarted && isMessageResponseActive(message)) {
    rows.push({ id: 'request', kind: message.status === 'sending' ? 'preparing' : 'waiting', state: 'running', details: [] })
  }
  if ((message.status === 'error' || message.status === 'cancelled') && !rows.some(row => row.state === message.status)) {
    rows.push({ id: 'terminal', kind: message.status, state: message.status, details: [] })
  }
  return rows
}

function isNonExecutionTrace(trace: ProcessTrace): boolean {
  const meta = trace.metadata ?? {}
  // Raw argument/name fragments are transport diagnostics, not execution.
  // Harness permission decisions and operation receipts supply the real rows.
  if (meta.clientToolCall === true && meta.source === 'provider' && trace.status !== 'error' && trace.status !== 'cancelled') return true
  // Never suppress an actual operation, permission decision, or failure just
  // because its id resembles a preparation event. Receipts remain authoritative.
  if (trace.status === 'error' || trace.status === 'cancelled' ||
    meta.toolName || meta.toolId || meta.toolCallId || meta.operationId ||
    meta.errorCode || meta.code || meta.decision || meta.permission) return false
  if (trace.type === 'tool' && /^(?:mcp-(?:manifest|empty|disabled)|provider-tools|tool-gateway)-/.test(trace.id)) return true
  // These are local diagnostic summaries, not additional retrieval operations.
  if (trace.type === 'retrieval' && (trace.status === 'done' || trace.status === 'skipped') &&
    /^(?:rag-generation-verify|rag-evaluate)-/.test(trace.id)) return true
  if (trace.type === 'retrieval' && (trace.status === 'done' || trace.status === 'skipped') &&
    typeof meta.stage === 'string' && trace.id.startsWith('rag-') && trace.id.endsWith(`-${meta.stage}`)) {
    // The RAG planner also records packing/quality diagnostics and a deferred
    // FLARE hint. These are not extra retrieval calls or unfinished work.
    if (['plan', 'rerank', 'pack', 'verify'].includes(meta.stage)) return true
    if (meta.stage === 'flare' && trace.status === 'skipped' && meta.reason === 'missing-evidence') return true
  }
  if (trace.type === 'retrieval' && trace.id.startsWith('context-') &&
    meta.memoryEnabled === false && meta.knowledgeEnabled === false &&
    !meta.sourceCount && !meta.ragPlan) return true
  if (trace.status !== 'skipped') return false
  if (trace.type === 'search' && trace.id.startsWith('native-search-')) return typeof meta.requestedMode === 'string' && meta.requestedMode !== 'native'
  return trace.type === 'memory' && trace.id.startsWith('memory-extract-') && meta.transitionReason === 'memory_disabled'
}

function matchesLifecycleActivity(trace: ProcessTrace, entry: MessageResponseLifecycleEntry, next?: MessageResponseLifecycleEntry): boolean {
  const sameKind = entry.stage === 'thinking' ? trace.type === 'reasoning'
    : entry.stage === 'tool_calling' || entry.stage === 'tool_result' ? trace.type === 'tool'
      : entry.stage === 'working' ? ['search', 'retrieval', 'memory', 'knowledge'].includes(trace.type)
        : false
  if (!sameKind) return false
  if (entry.traceId) return trace.id === entry.traceId
  // Legacy histories may lack a trace id. Only correlate a real event boundary;
  // do not attach an unrelated tool/summary simply because it is the latest one.
  if (entry.stage === 'tool_result') return trace.completedAt === entry.startedAt
  return trace.startedAt !== undefined && trace.startedAt >= entry.startedAt &&
    (next ? trace.startedAt < next.startedAt : entry.completedAt === undefined || trace.startedAt <= entry.completedAt)
}

function unsettledState(status: Message['status'], paused = false): MessageActivityState {
  if (status === 'error' || status === 'cancelled') return status
  return status === 'done' || paused ? 'incomplete' : 'running'
}

function activityForTrace(trace: ProcessTrace, messageStatus: Message['status'], paused: boolean): MessageActivityRow {
  const workArtifactAudit = isWorkArtifactAuditTrace(trace)
  const metadata = (workArtifactAudit ? undefined : trace.metadata) ?? {}
  const permissionPending = metadata.errorCode === 'permission_required' || metadata.code === 'permission_required' ||
    metadata.decision === 'confirm' || metadata.decision === 'ask'
  const cancelled = trace.status === 'cancelled' || metadata.errorCode === 'cancelled' || metadata.code === 'confirmation_declined' ||
    messageStatus === 'cancelled' && permissionPending
  const file = fileReceiptForTrace(trace)
  if (file) {
    // The native diagnostic and input can contain user-selected paths. Project only the bounded receipt.
    const completed = 'applied' in file
    return {
      id: `trace:${trace.id}`, kind: 'edit',
      state: cancelled ? 'cancelled' : !completed && trace.status === 'done' ? 'incomplete' : trace.status,
      ...(completed ? { fileResult: file } : { fileReview: file }),
      startedAt: trace.startedAt, completedAt: trace.completedAt, durationMs: trace.durationMs, details: [],
    }
  }
  const state: MessageActivityState = cancelled ? 'cancelled' : permissionPending ? 'waiting'
    : trace.status === 'running' || trace.status === 'pending'
      ? paused ? unsettledState(messageStatus, true)
        : messageStatus === 'streaming' || messageStatus === 'sending' ? trace.status : unsettledState(messageStatus)
      : trace.status
  const toolName = safeActivityText(metadata.toolName ?? metadata.toolId, 120)
  const kind = activityKind(trace, toolName)
  const display = formatProcessTraceForDisplay(trace, 2400)
  const subject = trace.type === 'tool'
    ? safeActivityText(kind === 'edit' ? metadata.filePath ?? metadata.path : undefined, 120) || toolName || safeActivityText(display.title, 120)
    : undefined
  const details: MessageActivityDetail[] = []
  if (workArtifactAudit) {
    const summary = metadataSummaryForTrace(trace)
    if (summary) details.push({ kind: 'summary', text: summary })
  } else if (kind === 'thinking') {
    // Only explicit provider display summaries are eligible. Never expose raw
    // reasoning, including private blocks inside an otherwise safe summary.
    const summary = safeActivitySummary(display.content)
    if (summary) details.push({ kind: 'summary', text: summary })
  } else {
    const input = safeActivityText(metadata.inputSummary, 1600)
    const output = safeActivityText(display.content || metadata.outputSummary || (state === 'error' ? metadata.errorMessage ?? metadata.errorCode : undefined), 2400)
    if (input) details.push({ kind: 'input', text: input })
    if (output && output !== input) details.push({ kind: 'output', text: output })
  }
  const androidHandoff = state === 'done' && kind === 'tool' ? androidHandoffForTrace(trace) : undefined
  return { id: `trace:${trace.id}`, kind, state, androidHandoff, subject, startedAt: trace.startedAt, completedAt: trace.completedAt, durationMs: trace.durationMs, details }
}

function activityKind(trace: ProcessTrace, toolName: string): MessageActivityKind {
  if (trace.type === 'reasoning') return 'thinking'
  if (trace.type === 'search') return 'search'
  if (trace.type !== 'tool') return 'retrieval'
  if (trace.metadata?.toolCallMode === 'native-provider' &&
    (trace.metadata.toolCallSource === 'provider' || trace.metadata.source === 'provider') &&
    typeof trace.metadata.permission !== 'string') return 'tool_request'
  // Classify only the recorded tool identity, not arbitrary output text.
  if (/(?:^|[.:/])(?:exec_command|execute_command|run_command|run_shell|shell|bash|powershell|terminal|run_code)$/i.test(toolName)) return 'command'
  if (/(?:^|[.:/])(?:apply_patch|edit_file|write_file|replace_in_file|apply_operations)$/i.test(toolName)) return 'edit'
  if (/(?:^|[.:/_])(?:search|web_search|search_web)$/i.test(toolName)) return 'search'
  return 'tool'
}

function safeActivitySummary(value: unknown): string | undefined {
  return safeResponseLifecycleSummary(safeActivityText(value, 720))
}

export function messageActivityLabel(row: MessageActivityRow, t: TFunction): string {
  if (row.fileResult) {
    const { operation, applied, skipped } = row.fileResult
    return [
      t(`messageBubble.activity.fileReview.${operation}`),
      applied ? t('trace.meta.androidAuditAppliedCount', { count: applied }) : t('agentTasks.fileEffect.none'),
      skipped ? t('trace.meta.androidAuditSkippedCount', { count: skipped }) : '',
    ].filter(Boolean).join(' · ')
  }
  if (row.fileReview) return [
    t(`messageBubble.activity.fileReview.${row.fileReview.operation}`),
    row.state === 'incomplete' ? '' : t(`messageBubble.activity.state.${row.state}`),
    t(`messageBubble.activity.fileReview.${row.fileReview.effect}`),
  ].filter(Boolean).join(' · ')
  if (row.androidHandoff) return t(`messageBubble.activity.androidHandoff.${row.androidHandoff}`)
  if (row.kind === 'paused') return t('agentTasks.status.paused')
  const active = row.state === 'running'
  const phase = active ? 'active' : row.state === 'done' ? 'done' : 'idle'
  const label = t(`messageBubble.activity.${row.kind}.${phase}`, { subject: row.subject ?? '' }).trim()
  return ['pending', 'error', 'cancelled', 'skipped', 'waiting', 'incomplete'].includes(row.state) && row.kind !== 'error' && row.kind !== 'cancelled'
    ? `${label} · ${t(`messageBubble.activity.state.${row.state}`)}`
    : label
}
