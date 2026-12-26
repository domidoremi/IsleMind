export interface WorkflowAndroidUndoFollowUp {
  readonly count: number
  readonly toolName: 'android.files.undo_operations'
  readonly summary: string
}

export interface WorkflowAndroidUndoFollowUpObservation {
  readonly output?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

export interface WorkflowAndroidUndoFollowUpStep {
  readonly observation?: WorkflowAndroidUndoFollowUpObservation
}

export interface WorkflowAndroidUndoFollowUpRun {
  readonly steps: readonly WorkflowAndroidUndoFollowUpStep[]
}

export function buildWorkflowAndroidUndoFollowUp(
  run: WorkflowAndroidUndoFollowUpRun,
): WorkflowAndroidUndoFollowUp | undefined {
  const undoOperationCount = firstApplyUndoCount(run.steps)
  if (!undoOperationCount) return undefined

  return {
    count: undoOperationCount,
    toolName: 'android.files.undo_operations',
    summary: `Undo available for ${undoOperationCount} reversible Android SAF move operation(s). Reversal must use android.files.undo_operations from a visible user confirmation; delete-based undo remains unsupported.`,
  }
}

export function appendWorkflowAndroidUndoFollowUp(
  output: string | undefined,
  followUp: WorkflowAndroidUndoFollowUp | undefined,
): string | undefined {
  if (!followUp) return output
  return [
    output,
    [
      'Android undo available.',
      `Undo operations: ${followUp.count}`,
      'Requires visible confirmation through android.files.undo_operations.',
      'Delete-based undo remains unsupported.',
    ].join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n')
}

export function projectWorkflowAndroidUndoFollowUpMetadata(
  followUp: WorkflowAndroidUndoFollowUp | undefined,
): Record<string, unknown> {
  if (!followUp) return {}
  return {
    androidUndoOperationCount: followUp.count,
    androidUndoToolName: followUp.toolName,
    androidUndoRequiresVisibleConfirmation: true,
    androidUndoSummary: followUp.summary,
  }
}

function firstApplyUndoCount(steps: readonly WorkflowAndroidUndoFollowUpStep[]): number | undefined {
  for (const { observation } of steps) {
    if (!observation || !matchesApplyReceipt(observation.metadata)) continue
    const count = readUndoOperationCount(observation.metadata?.undoOperations) ?? parseUndoOperationCount(observation.output)
    if (count) return count
  }
  return undefined
}

// Legacy receipts can omit identity, but an explicit non-apply result must never offer a redo.
function matchesApplyReceipt(receipt: Readonly<Record<string, unknown>> | undefined): boolean {
  return (receipt?.source === undefined || receipt.source === 'android') &&
    (receipt?.toolId === undefined || receipt.toolId === 'android:files.apply_operations') &&
    (receipt?.mode === undefined || receipt.mode === 'apply')
}

function parseUndoOperationCount(value: string | undefined): number | undefined {
  if (!value) return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    if (!isPlainRecord(parsed) || !matchesApplyReceipt(parsed)) return undefined
    return readUndoOperationCount(parsed.undoOperations)
  } catch {
    return undefined
  }
}

function readUndoOperationCount(value: unknown): number | undefined {
  return Array.isArray(value) && value.length ? value.length : undefined
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
