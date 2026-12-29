import { asAssistantRunId, freezeChatRequest, type AssistantRunId, type ChatRequest } from '@/core'
import { PROVIDER_PROTOCOL_ADAPTER_IDS } from '@/types/providerContracts'
import { providerExecutionIdentityKey, type ProviderExecutionTarget } from '@/modules/providers'
import { freezeAgentDefinition, type FrozenAgentDefinition } from './agentDefinition'
import { buildAssistantCapabilityRevision, buildAssistantRequestHash } from './application/requestIdentity'
import { ASSISTANT_RUN_REQUEST_SNAPSHOT_SCHEMA, type AssistantContextPlanReceipt, type AssistantRun, type AssistantRunCapturedRequestSnapshot, type AssistantRunStatus, type AssistantSummaryRecoveryBinding, type RunJournalEntry } from './contracts'
import { HARNESS_PAUSE_REASONS, type HarnessPauseReason } from './harnessPauseReason'
import type { HarnessCheckpoint } from './harnessCheckpointTypes'
import { decodeDelegation } from './agentCollaboration'
import { decodeModelOperationBatch } from './application/modelOperationBatch'
export type { HarnessCheckpoint } from './harnessCheckpointTypes'

export const HARNESS_CHECKPOINT_SCHEMA = 'islemind.harness-checkpoint.v1' as const

/** Bounded UI/alert projection: never hands prompts, output or tool arguments to observers. */
export interface RunSnapshot {
  readonly id: AssistantRunId
  readonly rootRunId?: AssistantRunId
  readonly parentRunId?: AssistantRunId
  readonly taskKind?: AssistantRun['taskKind']
  readonly status: AssistantRunStatus
  readonly cancellationRequested?: true
  readonly sequence: number
  readonly agentId?: string
  readonly agentRevision?: number
  readonly phase?: HarnessCheckpoint['phase']
  readonly effectCertainty?: HarnessCheckpoint['effectCertainty']
  readonly recovery?: HarnessCheckpoint['recovery']
  readonly waiting: boolean
  readonly waitingReason?: HarnessPauseReason
  readonly pendingSteeringCount: number
}

export function projectRunSnapshot(run: AssistantRun): RunSnapshot {
  return Object.freeze({ id: run.id, status: run.status, sequence: run.journalSequence,
    ...(run.cancellationRequestedAt !== undefined ? { cancellationRequested: true as const } : {}),
    ...(run.rootRunId ? { rootRunId: run.rootRunId } : {}),
    ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
    ...(run.taskKind ? { taskKind: run.taskKind } : {}),
    ...(run.agentDefinition ? { agentId: run.agentDefinition.id, agentRevision: run.agentDefinition.revision } : {}),
    ...(run.lifecycleCheckpoint ? { phase: run.lifecycleCheckpoint.phase,
      effectCertainty: run.lifecycleCheckpoint.effectCertainty, recovery: run.lifecycleCheckpoint.recovery } : {}),
    ...(run.lifecycleCheckpoint?.waitingReason ? { waitingReason: run.lifecycleCheckpoint.waitingReason } : {}),
    waiting: run.status === 'paused' || run.status === 'awaiting-confirmation',
    pendingSteeringCount: run.lifecycleCheckpoint?.steering.length ?? 0,
  })
}

export function createHarnessCheckpoint(input: Omit<HarnessCheckpoint, 'schema' | 'requestHash' | 'capabilityRevision'>): HarnessCheckpoint {
  const request = freezeChatRequest(input.request)
  const summaryRecovery = input.summaryRecovery === undefined ? undefined : readSummaryRecoveryBinding(input.summaryRecovery)
  if (summaryRecovery && (!isSummaryRecoveryBaseline(input) || !matchesSummaryRecoveryRequest(summaryRecovery, request))) {
    throw new Error('Invalid summary recovery checkpoint')
  }
  return Object.freeze({ ...input, request, schema: HARNESS_CHECKPOINT_SCHEMA,
    ...(summaryRecovery ? { summaryRecovery } : {}),
    ...(input.operationBatch ? { operationBatch: decodeModelOperationBatch(input.operationBatch) } : {}),
    requestHash: buildAssistantRequestHash(request), capabilityRevision: buildAssistantCapabilityRevision(request),
    steering: Object.freeze(input.steering.map((entry) => Object.freeze({ ...entry }))),
  })
}

export function isFirstProviderDispatchCheckpoint(entry: RunJournalEntry): boolean {
  return entry.type === 'run.checkpointed' && entry.data?.firstProviderDispatch === true
}

export function firstProviderDispatchRecovery(receipt: AssistantContextPlanReceipt | undefined): HarnessCheckpoint['recovery'] {
  // A saved body has no authority to replay the original summary policy or admitted key slot.
  return receipt?.compression.strategy === 'application-model-summary' ? 'reconciliation-required' : 'resumable'
}

export function readSummaryRecoveryBinding(value: unknown): AssistantSummaryRecoveryBinding {
  const record = checkedRecord(value, ['schema', 'identity', 'scope', 'bodyDigest'])
  const identity = checkedRecord(record.identity, ['providerId', 'model', 'credentialSource', 'protocolAdapterId', 'endpointVariant'])
  const scope = checkedRecord(record.scope, ['scopeId', 'epoch'])
  const sourceKind = (identity.credentialSource as { kind?: unknown } | undefined)?.kind
  const source = checkedRecord(identity.credentialSource, sourceKind === 'group' ? ['kind', 'groupId'] : ['kind'])
  const protocol = PROVIDER_PROTOCOL_ADAPTER_IDS.find(id => id === identity.protocolAdapterId)
  if (record.schema !== 'islemind.application-summary-recovery.v1' || !protocol
    || typeof record.bodyDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(record.bodyDigest)
    || (sourceKind !== 'primary' && sourceKind !== 'none' && sourceKind !== 'group')) {
    throw new Error('Invalid summary recovery binding')
  }
  return Object.freeze({ schema: record.schema, bodyDigest: record.bodyDigest, identity: Object.freeze({
    providerId: checkedIdentity(identity.providerId), model: checkedIdentity(identity.model), protocolAdapterId: protocol,
    endpointVariant: checkedIdentity(identity.endpointVariant), credentialSource: Object.freeze(sourceKind === 'group'
      ? { kind: sourceKind, groupId: checkedIdentity(source.groupId) } : { kind: sourceKind }),
  }), scope: Object.freeze({ scopeId: checkedIdentity(scope.scopeId), epoch: checkedIdentity(scope.epoch) }) })
}

export function matchesSummaryRecoveryTarget(binding: AssistantSummaryRecoveryBinding, target: ProviderExecutionTarget): boolean {
  return providerExecutionIdentityKey(binding.identity) === providerExecutionIdentityKey(target)
    && binding.scope.scopeId === target.scope?.scopeId && binding.scope.epoch === target.scope?.epoch
}

/** Structural eligibility only; continuing still requires the stored snapshot and fresh provider admission. */
export function hasUnattemptedSummaryRecovery(run: AssistantRun): boolean {
  const checkpoint = run.lifecycleCheckpoint
  if (!checkpoint?.summaryRecovery || !checkpoint.request || run.cancellationRequestedAt !== undefined
    || run.agentDefinition || run.parentRunId || run.pendingModelOperation || run.routeDetails
    || run.checkpoint?.outputText || run.checkpoint?.streamEventCount
    || checkpoint.request.conversationId !== run.conversationId
    || checkpoint.request.providerId !== run.providerId || checkpoint.request.model !== run.model) return false
  try {
    return isSummaryRecoveryBaseline(checkpoint)
      && matchesSummaryRecoveryRequest(readSummaryRecoveryBinding(checkpoint.summaryRecovery), checkpoint.request)
  } catch { return false }
}

export function matchesSummaryRecoverySnapshot(run: AssistantRun, snapshot: AssistantRunCapturedRequestSnapshot | undefined): boolean {
  const checkpoint = run.lifecycleCheckpoint
  const receipt = snapshot?.schema === ASSISTANT_RUN_REQUEST_SNAPSHOT_SCHEMA ? snapshot.contextReceipt : undefined
  return !!checkpoint && hasUnattemptedSummaryRecovery(run)
    && snapshot?.schema === ASSISTANT_RUN_REQUEST_SNAPSHOT_SCHEMA && snapshot.runId === run.id
    && snapshot.requestHash === checkpoint.requestHash && snapshot.capabilityRevision === checkpoint.capabilityRevision
    && buildAssistantRequestHash(checkpoint.request) === checkpoint.requestHash
    && buildAssistantCapabilityRevision(checkpoint.request) === checkpoint.capabilityRevision
    && buildAssistantRequestHash(snapshot.request) === checkpoint.requestHash
    && buildAssistantCapabilityRevision(snapshot.request) === checkpoint.capabilityRevision
    && receipt?.providerId === run.providerId && receipt.model === run.model && receipt.conversationId === run.conversationId
    && receipt.compression.triggered && receipt.compression.strategy === 'application-model-summary'
    && receipt.contextPolicy?.strategy === 'application-model-summary' && receipt.contextPolicy.mode === 'auto'
    && receipt.contextPolicy.enabled && receipt.contextPolicy.modelSummaryEnabled
}

function isSummaryRecoveryBaseline(checkpoint: Omit<HarnessCheckpoint, 'schema' | 'requestHash' | 'capabilityRevision'>): boolean {
  return checkpoint.phase === 'provider' && checkpoint.recovery === 'reconciliation-required' && checkpoint.effectCertainty === 'none'
    && checkpoint.stepIndex === 0 && checkpoint.outputText === '' && checkpoint.streamEventCount === 0
    && !checkpoint.requiresOperationSession && !checkpoint.operationBatch && !checkpoint.steering.length
}

function matchesSummaryRecoveryRequest(binding: AssistantSummaryRecoveryBinding, request: ChatRequest): boolean {
  return binding.identity.providerId === request.providerId && binding.identity.model === request.model
    && !request.providerStateBinding && !request.toolDefinitions?.length
}

function checkedRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length
    || !keys.every(key => Object.hasOwn(value, key))) throw new Error('Invalid summary recovery binding')
  return value as Record<string, unknown>
}

function checkedIdentity(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\u0000-\u001f]/u.test(value)) {
    throw new Error('Invalid summary recovery identity')
  }
  return value
}

/** A late request snapshot is allowed only with the exact, empty first-turn baseline. */
export function matchesFirstProviderDispatchSnapshot(entry: RunJournalEntry, run: AssistantRun, snapshot?: AssistantRunCapturedRequestSnapshot): boolean {
  const checkpoint = run.lifecycleCheckpoint
  return entry.sequence > 2 && entry.data?.phase === 'provider' && entry.data.stepIndex === 0
    && run.status === 'running' && run.startedAt !== undefined && run.cancellationRequestedAt === undefined
    && run.checkpoint === undefined && !run.pendingModelOperation && !!checkpoint
    && checkpoint.phase === 'provider' && checkpoint.stepIndex === 0 && checkpoint.outputText === ''
    && checkpoint.streamEventCount === 0 && checkpoint.effectCertainty === 'none'
    && !checkpoint.waitingReason && !checkpoint.operationBatch && checkpoint.steering.length === 0
    && snapshot?.schema === ASSISTANT_RUN_REQUEST_SNAPSHOT_SCHEMA
    && checkpoint.recovery === firstProviderDispatchRecovery(snapshot.contextReceipt)
    && (!checkpoint.summaryRecovery || matchesSummaryRecoverySnapshot(run, snapshot))
    && checkpoint.requiresOperationSession === !!snapshot.request.toolDefinitions?.length
    && !!snapshot.requestHash && checkpoint.requestHash === snapshot.requestHash
    && buildAssistantRequestHash(checkpoint.request) === snapshot.requestHash
    && !!snapshot.capabilityRevision && checkpoint.capabilityRevision === snapshot.capabilityRevision
    && snapshot.contextReceipt?.providerId === run.providerId && snapshot.contextReceipt.model === run.model
    && (snapshot.contextReceipt.conversationId === undefined || snapshot.contextReceipt.conversationId === run.conversationId)
}

/** Persistence boundary, fail closed on malformed/unsupported continuation data. */
export function decodeHarnessState(json: string | null | undefined): {
  agentDefinition?: FrozenAgentDefinition; lifecycleCheckpoint?: HarnessCheckpoint
} & Pick<AssistantRun, 'rootRunId' | 'parentRunId' | 'taskKind' | 'delegation'> {
  if (!json) return {}
  if (json.length > 5 * 1024 * 1024) throw new Error('Harness checkpoint exceeds limit.')
  const value = JSON.parse(json)
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => !['agentDefinition', 'lifecycleCheckpoint', 'rootRunId', 'parentRunId', 'taskKind', 'delegation'].includes(key))) {
    throw new Error('Invalid Harness checkpoint envelope.')
  }
  const definition = value.agentDefinition === undefined ? undefined : freezeAgentDefinition(value.agentDefinition)
  const ownership: Pick<AssistantRun, 'rootRunId' | 'parentRunId' | 'taskKind' | 'delegation'> = {}
  for (const key of ['rootRunId', 'parentRunId'] as const) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'string' || !value[key] || value[key].length > 512) throw new Error('Invalid Harness ownership')
      ownership[key] = asAssistantRunId(value[key])
    }
  }
  if (ownership.parentRunId && ownership.parentRunId !== ownership.rootRunId) throw new Error('Harness child depth exceeds limit')
  if (value.taskKind !== undefined) {
    if (!['chat', 'research', 'artifact'].includes(value.taskKind)) throw new Error('Invalid Harness task kind')
    ownership.taskKind = value.taskKind
  }
  if (value.delegation !== undefined) ownership.delegation = decodeDelegation(value.delegation)
  if (ownership.parentRunId && ownership.delegation?.children.length) throw new Error('Child cannot delegate')
  const item = value.lifecycleCheckpoint
  if (item === undefined) return { ...ownership, ...(definition ? { agentDefinition: definition } : {}) }
  if (!item || typeof item !== 'object' || Array.isArray(item)
    || Object.keys(item).length !== 12 + (item.waitingReason === undefined ? 0 : 1) + (item.operationBatch === undefined ? 0 : 1)
      + (item.summaryRecovery === undefined ? 0 : 1) || item.schema !== HARNESS_CHECKPOINT_SCHEMA
    || (item.waitingReason !== undefined && !HARNESS_PAUSE_REASONS.includes(item.waitingReason))
    || !['ready', 'provider', 'operation', 'confirmation', 'complete'].includes(item.phase)
    || !['none', 'settled', 'uncertain'].includes(item.effectCertainty)
    || !['resumable', 'reconciliation-required'].includes(item.recovery)
    || typeof item.requiresOperationSession !== 'boolean'
    || !Number.isSafeInteger(item.stepIndex) || item.stepIndex < 0 || item.stepIndex > 1_000_000
    || typeof item.outputText !== 'string' || item.outputText.length > 1_000_000
    || !Number.isSafeInteger(item.streamEventCount) || item.streamEventCount < 0
    || !Array.isArray(item.steering) || item.steering.length > 64
    || !item.steering.every((entry: { id?: unknown; text?: unknown; createdAt?: unknown }) => entry
      && Object.keys(entry).length === 3 && typeof entry.id === 'string' && entry.id.length > 0 && entry.id.length <= 512
      && typeof entry.text === 'string' && entry.text.trim().length > 0 && entry.text.length <= 8_000
      && Number.isSafeInteger(entry.createdAt) && Number(entry.createdAt) >= 0)
    || (item.effectCertainty === 'uncertain' && item.recovery !== 'reconciliation-required')
    || (item.phase === 'operation' && item.effectCertainty !== 'uncertain')) {
    throw new Error('Invalid Harness continuation checkpoint.')
  }
  const checkpoint = createHarnessCheckpoint(item)
  if (checkpoint.operationBatch && (!checkpoint.requiresOperationSession || checkpoint.phase === 'provider'
    || checkpoint.operationBatch.requestHash !== checkpoint.requestHash
    || checkpoint.operationBatch.startStepIndex + checkpoint.operationBatch.receipts.length !== checkpoint.stepIndex
    || checkpoint.operationBatch.receipts.length >= checkpoint.operationBatch.calls.length)) {
    throw new Error('Invalid queued operation checkpoint')
  }
  if (checkpoint.requestHash !== item.requestHash || checkpoint.capabilityRevision !== item.capabilityRevision) {
    throw new Error('Harness checkpoint identity mismatch.')
  }
  return { ...ownership, ...(definition ? { agentDefinition: definition } : {}), lifecycleCheckpoint: checkpoint }
}
