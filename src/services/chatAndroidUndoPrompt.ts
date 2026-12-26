import type { Message } from '@/types/chatContracts'
import type { ProcessTrace } from '@/core'
import { clampTraceText, redactSensitiveText } from '@/core'
import { readVisibleChatMessageText } from './chatInternalOutputGuard'

const ANDROID_UNDO_OPERATIONS_PROMPT_LIMIT = 2400
const ANDROID_UNDO_OPERATION_PROMPT_MAX_ITEMS = 20
const ANDROID_UNDO_PROMPT_TEXT_LIMIT = 1400
const ANDROID_UNDO_PROMPT_FIELD_LIMIT = 360

export function hasAndroidUndoDraftOperations(message: Message): boolean {
  return fitAndroidUndoOperationsForPrompt(collectAndroidUndoOperationsFromMessage(message).operations).length > 0
}

export function buildAndroidUndoPromptContext(message: Message, emptyResponse: string): string {
  const undoTrace = findAndroidUndoFollowUpTrace(message)
  const metadata = undoTrace?.metadata
  const manifest = collectAndroidUndoOperationsFromMessage(message)
  const undoOperations = fitAndroidUndoOperationsForPrompt(manifest.operations)
  const summary = undoOperations.length && metadata?.androidUndoOperationCount === undoOperations.length
    ? safeChatPromptText(metadata.androidUndoSummary, ANDROID_UNDO_PROMPT_FIELD_LIMIT)
    : ''
  const undoOperationsJson = undoOperations.length
    ? JSON.stringify(undoOperations, null, 2)
    : ''
  const omittedCount = manifest.totalCount - undoOperations.length
  const previousResult = boundedAndroidUndoResult(message) || emptyResponse
  const toolName = metadata?.androidUndoToolName === 'android.files.undo_operations'
    ? metadata.androidUndoToolName
    : 'android.files.undo_operations'
  return [
    `Undo tool: ${toolName}`,
    `Undo operations: ${undoOperations.length}`,
    omittedCount > 0 ? `Undo operations included: ${undoOperations.length} of ${manifest.totalCount}; ${omittedCount} omitted from this bounded draft. Only prepare the listed operations; do not infer omitted operations. Review the full receipt for complete details of the remaining operations.` : '',
    undoOperationsJson ? 'Undo operations JSON:' : '',
    undoOperationsJson,
    metadata?.androidUndoRequiresVisibleConfirmation === true ? 'Visible confirmation required: yes' : 'Visible confirmation required: required before applying',
    'Delete-based rollback: unsupported',
    summary ? `Trace summary: ${summary}` : '',
    '',
    'Previous result:',
    previousResult,
  ].filter((line) => line !== '').join('\n')
}

export function boundedAndroidUndoResult(message: Message): string {
  return safeChatPromptText(readVisibleChatMessageText(message), ANDROID_UNDO_PROMPT_TEXT_LIMIT)
}

export function safeChatPromptText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  return clampTraceText(redactSensitiveText(value.trim()), limit).trim()
}

function collectAndroidUndoOperationsFromMessage(message: Message): { operations: Record<string, unknown>[]; totalCount: number } {
  for (const trace of collectMessageTracesForAndroidUndo(message)) {
    if (!isAndroidUndoOperationManifestTrace(trace)) continue
    const metadataOperations = readArray(trace.metadata?.undoOperations)
    const safeMetadataOperations = sanitizeAndroidUndoOperationsForPrompt(metadataOperations)
    if (metadataOperations && safeMetadataOperations.length) {
      return { operations: safeMetadataOperations, totalCount: metadataOperations.length }
    }
    const parsed = parseJsonObject(trace.content)
    if (parsed && (
      (parsed.source !== undefined && parsed.source !== 'android') ||
      (parsed.toolId !== undefined && parsed.toolId !== 'android:files.apply_operations') ||
      (parsed.mode !== undefined && parsed.mode !== 'apply')
    )) continue
    const undoOperations = parsed ? readArray(parsed.undoOperations) : undefined
    const safeOperations = sanitizeAndroidUndoOperationsForPrompt(undoOperations)
    if (undoOperations && safeOperations.length) return { operations: safeOperations, totalCount: undoOperations.length }
    const totalCount = metadataOperations?.length || undoOperations?.length || 0
    if (totalCount) return { operations: [], totalCount }
  }
  return { operations: [], totalCount: 0 }
}

function fitAndroidUndoOperationsForPrompt(operations: Record<string, unknown>[]): Record<string, unknown>[] {
  const included: Record<string, unknown>[] = []
  for (const operation of operations) {
    if (included.length >= ANDROID_UNDO_OPERATION_PROMPT_MAX_ITEMS) break
    // Keep manifests executable: never cut a URI or serialize part of an operation.
    if (JSON.stringify([...included, operation], null, 2).length <= ANDROID_UNDO_OPERATIONS_PROMPT_LIMIT) {
      included.push(operation)
    }
  }
  return included
}

function findAndroidUndoFollowUpTrace(message: Message): ProcessTrace | undefined {
  return collectMessageTracesForAndroidUndo(message).find(isAndroidUndoFollowUpTrace)
}

function collectMessageTracesForAndroidUndo(message: Message): ProcessTrace[] {
  return [
    ...(message.retrievalTrace ?? []),
    ...(message.reasoning ?? []),
    ...(message.toolCalls ?? []),
  ]
    .map((trace, index) => ({ trace, index, order: resolveTraceOrder(trace, index) }))
    .sort((left, right) => left.order - right.order || left.index - right.index)
    .map((item) => item.trace)
}

function resolveTraceOrder(trace: ProcessTrace, fallback: number): number {
  const timestamp = trace.completedAt ?? trace.startedAt
  return typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : fallback
}

function isAndroidUndoFollowUpTrace(trace: ProcessTrace): boolean {
  const metadata = trace.metadata
  return isAgentWorkflowEnvelopeTrace(trace) &&
    typeof metadata?.androidUndoOperationCount === 'number' &&
    metadata.androidUndoOperationCount > 0 &&
    metadata.androidUndoToolName === 'android.files.undo_operations' &&
    metadata.androidUndoRequiresVisibleConfirmation === true
}

function isAndroidUndoOperationManifestTrace(trace: ProcessTrace): boolean {
  const metadata = trace.metadata
  return trace.type === 'tool' &&
    metadata?.source === 'android' &&
    metadata?.toolId === 'android:files.apply_operations' &&
    (metadata.mode === undefined || metadata.mode === 'apply')
}

function isAgentWorkflowEnvelopeTrace(trace: ProcessTrace): boolean {
  return isAgentSynthesisTrace(trace) ||
    isAgentWorkflowCompletionTrace(trace) ||
    isAgentWorkflowSkillTrace(trace)
}

function isAgentSynthesisTrace(trace: ProcessTrace): boolean {
  return trace.type === 'reasoning' && trace.title === 'Agent synthesis'
}

function isAgentWorkflowCompletionTrace(trace: ProcessTrace): boolean {
  return isAgentWorkflowEnvelopeType(trace) && trace.title === 'Agent workflow'
}

function isAgentWorkflowSkillTrace(trace: ProcessTrace): boolean {
  return isAgentWorkflowEnvelopeType(trace) && trace.title === 'Agent workflow skill'
}

function isAgentWorkflowEnvelopeType(trace: ProcessTrace): boolean {
  return trace.type === 'reasoning' || trace.type === 'system'
}

function parseJsonObject(value: string | undefined): Record<string, unknown> | undefined {
  if (!value?.trim()) return undefined
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function readArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined
}

function sanitizeAndroidUndoOperationsForPrompt(value: unknown[] | undefined): Record<string, unknown>[] {
  if (!value?.length) return []
  return value
    .map(sanitizeAndroidUndoOperationForPrompt)
    .filter((operation): operation is Record<string, unknown> => Boolean(operation))
}

function sanitizeAndroidUndoOperationForPrompt(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const sanitized = sanitizeAndroidUndoPromptValue(value, 0)
  if (!sanitized || typeof sanitized !== 'object' || Array.isArray(sanitized)) return undefined
  const operation = sanitized as Record<string, unknown>
  if (operation.action !== 'move' || operation.requiresUserConfirmation !== true) return undefined
  if (!isNonEmptyAndroidUndoField(operation.id) || !/^[A-Za-z0-9_.:-]{1,160}$/.test(operation.id)) return undefined
  if (!isNonEmptyAndroidUndoField(operation.targetName)) return undefined
  if (operation.conflictPolicy !== undefined && operation.conflictPolicy !== 'rename' && operation.conflictPolicy !== 'skip') return undefined
  for (const key of ['sourceUri', 'sourceParentUri', 'targetParentUri']) {
    const uri = operation[key]
    if (!isNonEmptyAndroidUndoField(uri) || uri.length > 4096 || !uri.startsWith('content://') || !uri.includes('/tree/')) return undefined
  }
  return operation
}

function isNonEmptyAndroidUndoField(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function sanitizeAndroidUndoPromptValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactSensitiveText(value)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  if (Array.isArray(value)) {
    if (depth >= 3) return '[redacted]'
    return value.slice(0, ANDROID_UNDO_OPERATION_PROMPT_MAX_ITEMS).map((item) => sanitizeAndroidUndoPromptValue(item, depth + 1))
  }
  if (value && typeof value === 'object') {
    if (depth >= 3) return '[redacted]'
    const result: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value).slice(0, 32)) {
      const safeKey = safeChatPromptText(key, 80)
      if (!safeKey) continue
      result[safeKey] = isSensitivePromptKey(safeKey) ? '[redacted]' : sanitizeAndroidUndoPromptValue(child, depth + 1)
    }
    return result
  }
  return undefined
}

function isSensitivePromptKey(value: string): boolean {
  return /(api[_-]?key|authorization|bearer|password|secret|token)/i.test(value)
}
