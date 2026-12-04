import type { AssistantRun } from '../contracts'
import type { AssistantConversationWorkspaceWritebackOutcomeProjection } from './assistantConversationFinalizationRuntime'

export interface AssistantConversationWorkspaceWritebackReceiptLookupInput {
  readonly assistantRunId: AssistantRun['id']
  readonly conversationId: string
  readonly assistantMessageId: string
}

export interface AssistantConversationWorkspaceWritebackRecoveryTarget
  extends AssistantConversationWorkspaceWritebackReceiptLookupInput {
  readonly workspaceId: string
  readonly expectedAuthorityRevision: number
  readonly idempotencyKey: string
}

export interface AssistantConversationWorkspaceWritebackRecoveryTargets {
  readonly targets: readonly AssistantConversationWorkspaceWritebackRecoveryTarget[]
  readonly invalidTargetCount: number
}

export interface AssistantConversationWorkspaceWritebackRecoveryDependencies {
  listTargets(options: { readonly signal: AbortSignal }): Promise<AssistantConversationWorkspaceWritebackRecoveryTargets>
  lookupReceipt(
    input: AssistantConversationWorkspaceWritebackReceiptLookupInput,
    options: { readonly signal: AbortSignal },
  ): Promise<unknown>
  projectWorkspaceWritebackOutcome(
    projection: AssistantConversationWorkspaceWritebackOutcomeProjection,
    options: { readonly signal: AbortSignal },
  ): Promise<'projected' | 'unchanged' | 'missing'>
  markReconciled(
    target: AssistantConversationWorkspaceWritebackRecoveryTarget,
    options: { readonly signal: AbortSignal },
  ): Promise<void>
}

export interface AssistantConversationWorkspaceWritebackRecoveryReport {
  readonly status: 'completed' | 'cancelled'
  readonly checkedRunCount: number
  readonly projectedReceiptCount: number
  readonly noReceiptCount: number
  readonly ambiguousReceiptCount: number
  readonly failedReceiptCount: number
  readonly skippedRunCount: number
}

interface CommittedReceipt {
  readonly assistantRunId: AssistantRun['id']
  readonly conversationId: string
  readonly assistantMessageId: string
  readonly workspaceId: string
  readonly expectedAuthorityRevision: number
  readonly idempotencyKey: string
  readonly outcomeStatus: 'applied' | 'no_changes'
  readonly authorityRevision: number
  readonly createdAt: number
}

type ParsedLookupOutcome =
  | { readonly status: 'none' | 'ambiguous' | 'cancelled' | 'failed' }
  | { readonly status: 'committed'; readonly receipt: CommittedReceipt }
  | { readonly status: 'invalid' }

/**
 * Reconciles committed receipts for interrupted runs independently of whether
 * the run's state changed on this startup.
 * The dependency surface deliberately cannot resolve or execute a writeback.
 */
export function createAssistantConversationWorkspaceWritebackRecoveryRuntime(
  dependencies: AssistantConversationWorkspaceWritebackRecoveryDependencies,
) {
  return {
    async reconcile(
      options: { readonly signal: AbortSignal },
    ): Promise<AssistantConversationWorkspaceWritebackRecoveryReport> {
      const counts = {
        checkedRunCount: 0,
        projectedReceiptCount: 0,
        noReceiptCount: 0,
        ambiguousReceiptCount: 0,
        failedReceiptCount: 0,
        skippedRunCount: 0,
      }
      if (options.signal.aborted) return report('cancelled', counts)
      let candidates: AssistantConversationWorkspaceWritebackRecoveryTargets
      try {
        candidates = await dependencies.listTargets(options)
      } catch {
        if (options.signal.aborted) return report('cancelled', counts)
        counts.failedReceiptCount += 1
        return report('completed', counts)
      }
      if (options.signal.aborted) return report('cancelled', counts)
      counts.failedReceiptCount += candidates.invalidTargetCount
      const checkedRuns = new Set<AssistantRun['id']>()

      for (const target of candidates.targets) {
        if (options.signal.aborted) return report('cancelled', counts)
        if (checkedRuns.has(target.assistantRunId)) {
          counts.skippedRunCount += 1
          continue
        }
        checkedRuns.add(target.assistantRunId)
        counts.checkedRunCount += 1

        const lookupInput = Object.freeze({
          assistantRunId: target.assistantRunId,
          conversationId: target.conversationId,
          assistantMessageId: target.assistantMessageId,
        })
        let candidate: unknown
        try {
          candidate = await dependencies.lookupReceipt(lookupInput, options)
        } catch {
          if (options.signal.aborted) return report('cancelled', counts)
          counts.failedReceiptCount += 1
          continue
        }
        if (options.signal.aborted) return report('cancelled', counts)

        const outcome = parseLookupOutcome(candidate, target)
        switch (outcome.status) {
          case 'none':
            counts.noReceiptCount += 1
            continue
          case 'ambiguous':
            counts.ambiguousReceiptCount += 1
            continue
          case 'cancelled':
            return report('cancelled', counts)
          case 'failed':
          case 'invalid':
            counts.failedReceiptCount += 1
            continue
          case 'committed':
            break
        }

        const receipt = outcome.receipt
        const projection = Object.freeze({
          assistantRunId: receipt.assistantRunId,
          conversationId: receipt.conversationId,
          assistantMessageId: receipt.assistantMessageId,
          workspaceId: receipt.workspaceId,
          repositoryAuthorityRevision: receipt.expectedAuthorityRevision,
          idempotencyKey: receipt.idempotencyKey,
          status: receipt.outcomeStatus,
          origin: 'recovered' as const,
          authorityRevision: receipt.authorityRevision,
          occurredAt: receipt.createdAt,
        })
        try {
          const result = await dependencies.projectWorkspaceWritebackOutcome(projection, options)
          if (result === 'projected') counts.projectedReceiptCount += 1
          else counts.skippedRunCount += 1
          if (options.signal.aborted) return report('cancelled', counts)
          if (result !== 'missing') await dependencies.markReconciled(target, options)
        } catch {
          if (options.signal.aborted) return report('cancelled', counts)
          counts.failedReceiptCount += 1
        }
      }

      return report(options.signal.aborted ? 'cancelled' : 'completed', counts)
    },
  }
}

function parseLookupOutcome(
  candidate: unknown,
  expected: AssistantConversationWorkspaceWritebackRecoveryTarget,
): ParsedLookupOutcome {
  const value = readRecord(candidate)
  if (!value) return { status: 'invalid' }
  switch (value.status) {
    case 'none':
    case 'ambiguous':
    case 'cancelled':
    case 'failed':
      return { status: value.status }
    case 'committed': {
      const receipt = readCommittedReceipt(value.receipt, expected)
      return receipt ? { status: 'committed', receipt } : { status: 'invalid' }
    }
    default:
      return { status: 'invalid' }
  }
}

function readCommittedReceipt(
  candidate: unknown,
  expected: AssistantConversationWorkspaceWritebackRecoveryTarget,
): CommittedReceipt | undefined {
  const value = readRecord(candidate)
  if (!value) return undefined
  if (
    value.assistantRunId !== expected.assistantRunId
    || value.conversationId !== expected.conversationId
    || value.assistantMessageId !== expected.assistantMessageId
    || value.workspaceId !== expected.workspaceId
    || value.idempotencyKey !== expected.idempotencyKey
    || value.expectedAuthorityRevision !== expected.expectedAuthorityRevision
    || (value.outcomeStatus !== 'applied' && value.outcomeStatus !== 'no_changes')
    || !isNonNegativeSafeInteger(value.authorityRevision)
    || !isNonNegativeSafeInteger(value.createdAt)
    || (value.outcomeStatus === 'applied' && value.authorityRevision <= expected.expectedAuthorityRevision)
    || (value.outcomeStatus === 'no_changes' && value.authorityRevision !== expected.expectedAuthorityRevision)
  ) {
    return undefined
  }
  return Object.freeze({
    assistantRunId: expected.assistantRunId,
    conversationId: expected.conversationId,
    assistantMessageId: expected.assistantMessageId,
    workspaceId: expected.workspaceId,
    expectedAuthorityRevision: expected.expectedAuthorityRevision,
    idempotencyKey: expected.idempotencyKey,
    outcomeStatus: value.outcomeStatus,
    authorityRevision: value.authorityRevision,
    createdAt: value.createdAt,
  })
}

function report(
  status: AssistantConversationWorkspaceWritebackRecoveryReport['status'],
  counts: Omit<AssistantConversationWorkspaceWritebackRecoveryReport, 'status'>,
): AssistantConversationWorkspaceWritebackRecoveryReport {
  return Object.freeze({ status, ...counts })
}

function readRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  try {
    return value as Readonly<Record<string, unknown>>
  } catch {
    return undefined
  }
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
