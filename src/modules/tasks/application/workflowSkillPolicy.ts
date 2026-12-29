import type { ConversationSkillMutationOptions, SkillDefinition, SkillSnapshot } from '@/types/skillContracts'
import type {
  WorkflowDefinitionDecodeResult,
  WorkflowDefinitionPermission,
  WorkflowDefinitionPolicy,
  WorkflowDefinitionRecord,
  WorkflowDefinitionToolManifest,
  WorkflowDefinitionToolRequest,
  WorkflowDefinitionValidationResult,
} from './workflowDefinitionPolicy'
import type { WorkflowIntent } from './workflowIntentClassifier'
import type { WorkflowExecutionRun } from './workflowExecutionRunContracts'
import {
  createWorkflowSkillFormattingPolicy,
  type WorkflowSkillFormattingPolicyDependencies,
} from './workflowSkillFormattingPolicy'

export type WorkflowSkillIntent = WorkflowIntent

export type WorkflowSkillSuggestionRun = Pick<
  WorkflowExecutionRun,
  'goal' | 'intent' | 'status' | 'steps'
>

export interface WorkflowSkillSuggestion {
  ok: boolean
  requiresUserApproval: true
  workflow: WorkflowDefinitionRecord
  validation: WorkflowDefinitionValidationResult
  skill?: SkillDefinition
  approvalSummary: string
}

export interface WorkflowSkillSavePreview {
  workflowId: string
  name: string
  enabled: boolean
  permissionCeiling: WorkflowDefinitionPermission
  expectedOutput: NonNullable<WorkflowDefinitionRecord['expectedOutput']> | 'reply'
  stepCount: number
  requiredTools: string[]
  ragProfileRequirements: string[]
  acceptanceChecks: string[]
  errorCount: number
  warningCount: number
  approvalSummary: string
}

export interface WorkflowSkillSelection {
  workflow: WorkflowDefinitionRecord
  validation: WorkflowDefinitionValidationResult
  reason: 'single-selected' | 'matched-trigger'
  availableCount: number
}

export type WorkflowRuntimeBlockReason = 'workflow-disabled' | 'workflow-review-required' | 'workflow-invalid'

export interface WorkflowRuntimeBlockState {
  workflowId: string
  reason: WorkflowRuntimeBlockReason
  snapshotChanged?: true
}

type WorkflowSkillSnapshot = Pick<SkillSnapshot, 'skillIds' | 'systemPrompt'> & Partial<Pick<SkillSnapshot, 'variables'>>

export interface SelectWorkflowDefinitionOptions {
  enabledWorkflowIds?: Iterable<string>
}

export interface CreateWorkflowSkillSuggestionInput {
  workflow: WorkflowDefinitionRecord
  manifests: WorkflowDefinitionToolManifest[]
  priority?: number
  now?: number
}

export interface CreateWorkflowSkillSuggestionFromRunInput {
  run: WorkflowSkillSuggestionRun
  manifests: WorkflowDefinitionToolManifest[]
  priority?: number
  now?: number
}

export interface WorkflowSkillApproval {
  approved: boolean
  approvedBy?: string
  approvedAt?: number
  visibleSummary?: string
}

export interface SaveWorkflowSkillSuggestionInput {
  suggestion: WorkflowSkillSuggestion
  approval?: WorkflowSkillApproval
  now?: number
  signal?: AbortSignal
}

export interface SaveWorkflowSkillSuggestionResult {
  ok: boolean
  status: 'saved' | 'already_saved' | 'blocked'
  requiresUserApproval: true
  skill?: SkillDefinition
  reason?: 'approval_required' | 'invalid_workflow' | 'missing_skill' | 'payload_too_large' | 'skill_id_conflict'
  approvalSummary: string
}

export type WorkflowSkillState = 'enabled' | 'disabled'

export interface SaveWorkflowSkillStateInput {
  skill: SkillDefinition
  state: WorkflowSkillState
  approval?: WorkflowSkillApproval
  manifests?: WorkflowDefinitionToolManifest[]
  now?: number
  signal?: AbortSignal
}

export interface SaveWorkflowSkillStateResult {
  ok: boolean
  status: 'saved' | 'blocked'
  requiresUserApproval: true
  skill?: SkillDefinition
  reason?: 'approval_required' | 'not_agent_workflow' | 'missing_skill' | 'invalid_workflow'
}

export interface ListWorkflowSkillsOptions {
  includeDisabled?: boolean
}

export interface WorkflowSkillPolicyDependencies
  extends WorkflowSkillFormattingPolicyDependencies {
  workflowDefinitionPolicy: WorkflowDefinitionPolicy
  persistence: WorkflowSkillPersistencePort
  renderSkillSystemPrompt?(skill: SkillDefinition, variables: SkillSnapshot['variables']): string
  now(): number
  redactSensitiveText(value: string): string
  clampWorkflowOutput(value: string, limit: number): string
  formatToolRequestIdentity(request: WorkflowDefinitionToolRequest | undefined): string
  resolveUniqueManifest(
    request: WorkflowDefinitionToolRequest,
    manifests: readonly WorkflowDefinitionToolManifest[],
  ): WorkflowDefinitionToolManifest | null | undefined
}

export interface WorkflowSkillPersistencePort {
  listSkills(): Promise<SkillDefinition[]>
  upsertSkill(skill: SkillDefinition, options?: ConversationSkillMutationOptions): Promise<SkillDefinition>
}

function assertWorkflowSkillOperationActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw Object.assign(new Error('Workflow skill operation cancelled'), { name: 'AbortError' })
}

export interface WorkflowSkillPolicy {
  createWorkflowSkillSuggestion(
    input: CreateWorkflowSkillSuggestionInput,
  ): WorkflowSkillSuggestion
  buildWorkflowSkillSavePreview(
    suggestion: WorkflowSkillSuggestion,
  ): WorkflowSkillSavePreview
  extractWorkflowDefinitionsFromSkillSnapshot(
    snapshot: Pick<SkillSnapshot, 'systemPrompt'> | undefined,
  ): WorkflowDefinitionRecord[]
  hasWorkflowDefinitionCandidatesInSkillSnapshot(
    snapshot: Pick<SkillSnapshot, 'systemPrompt'> | undefined,
  ): boolean
  selectWorkflowDefinitionFromSkillSnapshot(
    snapshot: Pick<SkillSnapshot, 'systemPrompt'> | undefined,
    content: string,
    manifests: WorkflowDefinitionToolManifest[],
    options?: SelectWorkflowDefinitionOptions,
  ): WorkflowSkillSelection | undefined
  listEnabledWorkflowIdsForSkillSnapshot(
    snapshot: WorkflowSkillSnapshot | undefined,
  ): Promise<string[]>
  listBlockedWorkflowStatesForSkillSnapshot(
    snapshot: WorkflowSkillSnapshot | undefined,
    manifests?: WorkflowDefinitionToolManifest[],
  ): Promise<WorkflowRuntimeBlockState[]>
  createWorkflowSkillSuggestionFromRun(
    input: CreateWorkflowSkillSuggestionFromRunInput,
  ): WorkflowSkillSuggestion | undefined
  saveApprovedWorkflowSkillSuggestion(
    input: SaveWorkflowSkillSuggestionInput,
  ): Promise<SaveWorkflowSkillSuggestionResult>
  getWorkflowSkillState(
    skill: Pick<SkillDefinition, 'tags'>,
  ): WorkflowSkillState
  isWorkflowSkillImportReviewRequired(
    skill: Pick<SkillDefinition, 'tags'>,
  ): boolean
  isWorkflowSkill(skill: Pick<SkillDefinition, 'tags'>): boolean
  isWorkflowSkillLocallyApproved(
    skill: Pick<SkillDefinition, 'tags'>,
  ): boolean
  isWorkflowSkillReviewRequired(
    skill: Pick<SkillDefinition, 'tags'>,
  ): boolean
  isWorkflowSkillEnabled(
    skill: Pick<SkillDefinition, 'tags'>,
  ): boolean
  isSkillSelectableWithWorkflowSkillState(
    skill: Pick<SkillDefinition, 'tags'>,
  ): boolean
  extractWorkflowIdFromSkill(
    skill: Pick<SkillDefinition, 'tags' | 'id'>,
  ): string | undefined
  mergeWorkflowSkillEditTags(
    existingSkill: Pick<SkillDefinition, 'tags'> | undefined,
    requestedTags: string[] | undefined,
  ): string[] | undefined
  buildWorkflowSkillReviewRequiredEdit(
    existingSkill: SkillDefinition | undefined,
    editedSkill: SkillDefinition,
  ): SkillDefinition
  listWorkflowSkills(
    options?: ListWorkflowSkillsOptions,
  ): Promise<SkillDefinition[]>
  saveApprovedWorkflowSkillState(
    input: SaveWorkflowSkillStateInput,
  ): Promise<SaveWorkflowSkillStateResult>
  buildWorkflowApprovalSummary(
    workflow: WorkflowDefinitionRecord,
    validation: Pick<WorkflowDefinitionValidationResult, 'ok' | 'errors' | 'warnings'>,
  ): string
  collectWorkflowRagProfileRequirements(
    workflow: WorkflowDefinitionRecord,
  ): string[]
}

const WORKFLOW_SKILL_PAYLOAD_CHAR_LIMIT = 24000
const WORKFLOW_DEFINITION_MARKER = 'Workflow definition:'
const WORKFLOW_SKILL_PREVIEW_TEXT_LIMIT = 180
const WORKFLOW_SKILL_PREVIEW_LIST_ITEM_LIMIT = 140
const WORKFLOW_APPROVAL_SUMMARY_LINE_LIMIT = 360
const WORKFLOW_APPROVAL_DESCRIPTION_TEXT_LIMIT = 720
interface NormalizedWorkflowSkillSuggestionForSave {
  workflow: WorkflowDefinitionRecord
  skill: SkillDefinition
  approvalSummary: string
}

export function createWorkflowSkillPolicy(
  dependencies: WorkflowSkillPolicyDependencies,
): WorkflowSkillPolicy {
  const workflowDefinitionPolicy = dependencies.workflowDefinitionPolicy
  const listSkills = dependencies.persistence.listSkills
  const upsertSkill = dependencies.persistence.upsertSkill
  const redactSensitiveText = dependencies.redactSensitiveText
  const clampWorkflowOutput = dependencies.clampWorkflowOutput
  const formatToolRequestIdentity = dependencies.formatToolRequestIdentity
  const resolveUniqueToolManifest = dependencies.resolveUniqueManifest
  const {
    buildWorkflowApprovalSummary,
    buildWorkflowSkillDefinition,
    collectWorkflowToolRefs,
    collectReusableWorkflowToolArguments,
    collectWorkflowRagProfileRequirements,
  } = createWorkflowSkillFormattingPolicy(dependencies)

function isWorkflowSkillControlTag(tag: string): boolean {
  return tag === 'agent-workflow' ||
    tag.startsWith('workflow:') ||
    tag.startsWith('workflow-status:') ||
    tag.startsWith('workflow-import:') ||
    tag.startsWith('approval:') ||
    tag.startsWith('approved-by:') ||
    tag.startsWith('approved-at:')
}

function createWorkflowSkillSuggestion(input: CreateWorkflowSkillSuggestionInput): WorkflowSkillSuggestion {
  const validation = workflowDefinitionPolicy.validate(input.workflow, input.manifests)
  const workflow = validation.definition ?? input.workflow
  const approvalSummary = buildWorkflowApprovalSummary(workflow, validation)
  if (!validation.ok) {
    return {
      ok: false,
      requiresUserApproval: true,
      workflow,
      validation,
      approvalSummary,
    }
  }

  const now = input.now ?? dependencies.now()
  return {
    ok: true,
    requiresUserApproval: true,
    workflow,
    validation,
    skill: buildWorkflowSkillDefinition({
      workflow,
      serializedDefinition: workflowDefinitionPolicy.serialize(workflow),
      priority: input.priority,
      createdAt: now,
      updatedAt: now,
    }),
    approvalSummary,
  }
}

function buildWorkflowSkillSavePreview(suggestion: WorkflowSkillSuggestion): WorkflowSkillSavePreview {
  const workflow = suggestion.workflow
  return {
    workflowId: workflow.id,
    name: safeWorkflowPreviewText(workflow.name, WORKFLOW_SKILL_PREVIEW_TEXT_LIMIT) || 'Agent workflow',
    enabled: workflow.enabled,
    permissionCeiling: workflow.permissionCeiling,
    expectedOutput: workflow.expectedOutput ?? 'reply',
    stepCount: workflow.steps.length,
    requiredTools: collectWorkflowToolRefs(workflow),
    ragProfileRequirements: collectWorkflowRagProfileRequirements(workflow),
    acceptanceChecks: safeWorkflowPreviewList(workflow.acceptanceChecks, WORKFLOW_SKILL_PREVIEW_LIST_ITEM_LIMIT),
    errorCount: suggestion.validation.errors.length,
    warningCount: suggestion.validation.warnings.length,
    approvalSummary: safeWorkflowApprovalSummary(suggestion.approvalSummary),
  }
}

function extractWorkflowDefinitionsFromSkillSnapshot(
  snapshot: Pick<SkillSnapshot, 'systemPrompt'> | undefined
): WorkflowDefinitionRecord[] {
  return decodeWorkflowDefinitionsFromSkillSnapshot(snapshot)
    .filter((result): result is Extract<WorkflowDefinitionDecodeResult, { ok: true }> => result.ok)
    .map((result) => result.definition)
}

function hasWorkflowDefinitionCandidatesInSkillSnapshot(
  snapshot: Pick<SkillSnapshot, 'systemPrompt'> | undefined,
): boolean {
  return decodeWorkflowDefinitionsFromSkillSnapshot(snapshot).length > 0
}

function decodeWorkflowDefinitionsFromSkillSnapshot(
  snapshot: Pick<SkillSnapshot, 'systemPrompt'> | undefined,
): WorkflowDefinitionDecodeResult[] {
  if (!snapshot?.systemPrompt) return []
  return extractJsonObjectsAfterMarker(snapshot.systemPrompt, WORKFLOW_DEFINITION_MARKER)
    .map((value) => workflowDefinitionPolicy.decode(value))
}

function selectWorkflowDefinitionFromSkillSnapshot(
  snapshot: Pick<SkillSnapshot, 'systemPrompt'> | undefined,
  content: string,
  manifests: WorkflowDefinitionToolManifest[],
  options: SelectWorkflowDefinitionOptions = {}
): WorkflowSkillSelection | undefined {
  const enabledWorkflowIds = options.enabledWorkflowIds ? new Set(options.enabledWorkflowIds) : undefined
  const workflows = extractWorkflowDefinitionsFromSkillSnapshot(snapshot)
  const valid = workflows
    .map((workflow) => ({ workflow, validation: workflowDefinitionPolicy.validate(workflow, manifests) }))
    .filter((item) => item.validation.ok && item.validation.definition?.enabled)
    .filter((item) => !enabledWorkflowIds || enabledWorkflowIds.has(item.validation.definition!.id))
    .map((item) => ({ workflow: item.validation.definition!, validation: item.validation }))

  if (valid.length === 1) {
    return {
      ...valid[0],
      reason: 'single-selected',
      availableCount: valid.length,
    }
  }

  const normalizedContent = normalizeWorkflowMatchText(content)
  const matched = valid.filter(({ workflow }) => workflowMatchesContent(workflow, normalizedContent))
  if (matched.length === 1) {
    return {
      ...matched[0],
      reason: 'matched-trigger',
      availableCount: valid.length,
    }
  }

  return undefined
}

async function listEnabledWorkflowIdsForSkillSnapshot(
  snapshot: WorkflowSkillSnapshot | undefined,
): Promise<string[]> {
  return (await checkWorkflowSkillSnapshot(snapshot)).enabled
}

async function listBlockedWorkflowStatesForSkillSnapshot(
  snapshot: WorkflowSkillSnapshot | undefined,
  manifests: WorkflowDefinitionToolManifest[] = [],
): Promise<WorkflowRuntimeBlockState[]> {
  return (await checkWorkflowSkillSnapshot(snapshot, manifests)).blocked
}

async function checkWorkflowSkillSnapshot(
  snapshot: WorkflowSkillSnapshot | undefined,
  manifests?: WorkflowDefinitionToolManifest[],
) {
  const enabled: string[] = []
  const blocked: WorkflowRuntimeBlockState[] = []
  const decodeResults = decodeWorkflowDefinitionsFromSkillSnapshot(snapshot)
  if (!snapshot || !decodeResults.length) return { enabled, blocked }

  // IDs identify the selection, not the revision. Never pick the last of two definitions.
  const workflows = new Map<string, WorkflowDefinitionRecord | undefined>()
  for (const result of decodeResults) {
    if (!result.ok) continue
    const { id } = result.definition
    workflows.set(id, workflows.has(id) ? undefined : result.definition)
  }
  const ids = new Set(snapshot.skillIds)
  const variables = { ...snapshot.variables }
  const owners = new Map<string, SkillDefinition | undefined>()
  for (const skill of ids.size ? await listSkills() : []) {
    if (!ids.has(skill.id) || !isWorkflowSkill(skill)) continue
    const id = extractWorkflowIdFromSkill(skill)
    if (!id) continue
    owners.set(id, owners.has(id) ? undefined : skill)
    if (!workflows.has(id)) workflows.set(id, undefined)
  }
  for (const [workflowId, workflow] of workflows) {
    const skill = owners.get(workflowId)
    if (!owners.has(workflowId)) {
      blocked.push({ workflowId, reason: 'workflow-disabled' })
    } else if (!skill) {
      blocked.push({ workflowId, reason: 'workflow-invalid' })
    } else if (isWorkflowSkillReviewRequired(skill)) {
      blocked.push({ workflowId, reason: 'workflow-review-required' })
    } else if (!isWorkflowSkillEnabled(skill)) {
      blocked.push({ workflowId, reason: 'workflow-disabled' })
    } else if (!isValidSelectedWorkflow(workflow, manifests)) {
      blocked.push({ workflowId, reason: 'workflow-invalid' })
    } else {
      const systemPrompt = dependencies.renderSkillSystemPrompt?.(skill, variables) ?? skill.systemPrompt
      const approved = uniqueWorkflowDefinition({ systemPrompt }, workflowId)
      if (approved && sameWorkflowDefinition(workflow, approved)) enabled.push(workflowId)
      else blocked.push({ workflowId, reason: 'workflow-invalid', snapshotChanged: true })
    }
  }
  return { enabled, blocked }
}

function isValidSelectedWorkflow(
  workflow: WorkflowDefinitionRecord | undefined,
  manifests?: WorkflowDefinitionToolManifest[],
): workflow is WorkflowDefinitionRecord {
  // Listing enabled IDs precedes catalog admission. An explicit empty catalog still enforces it.
  if (manifests === undefined) return workflow !== undefined
  if (!workflow || !workflowDefinitionPolicy.validate(workflow, manifests).ok) return false
  return true
}

function createWorkflowSkillSuggestionFromRun(input: CreateWorkflowSkillSuggestionFromRunInput): WorkflowSkillSuggestion | undefined {
  const { run, manifests } = input
  if (run.status !== 'done') return undefined
  const reusableSteps = run.steps
    .filter((step) => step.status === 'done' && step.toolRequest)
    .map((step, index) => ({
      id: `step-${index + 1}`,
      title: redactSensitiveText(step.title || `Step ${index + 1}`),
      toolRequest: sanitizeWorkflowToolRequest(step.toolRequest, step.observation),
      acceptance: [
        `tool status: ${step.observation?.status ?? step.status}`,
        'user reviews or fills runtime arguments before execution',
      ],
    }))
  if (!reusableSteps.length) return undefined

  const toolRefs = reusableSteps.map((step) => formatToolRequestIdentity(step.toolRequest)).filter(Boolean)
  const now = input.now ?? dependencies.now()
  const workflow = workflowDefinitionPolicy.create({
    id: `agent-workflow-${hashString(`${run.intent ?? 'workflow'}:${toolRefs.join('|')}:${run.goal}`).toString(36)}`,
    name: buildWorkflowNameFromRun(run),
    description: buildWorkflowDescriptionFromRun(run),
    enabled: true,
    triggerHints: buildWorkflowTriggerHints(run),
    steps: reusableSteps,
    permissionCeiling: resolvePermissionCeiling(reusableSteps.map((step) => step.toolRequest), manifests),
    expectedOutput: expectedOutputForIntent(run.intent),
    acceptanceChecks: [
      'records trace evidence',
      'requires visible user approval before saving',
      'does not persist run-specific tool arguments',
    ],
    now,
  })
  return createWorkflowSkillSuggestion({
    workflow,
    manifests,
    priority: input.priority,
    now,
  })
}

async function saveApprovedWorkflowSkillSuggestion(
  input: SaveWorkflowSkillSuggestionInput
): Promise<SaveWorkflowSkillSuggestionResult> {
  const signal = input.signal
  assertWorkflowSkillOperationActive(signal)
  const { suggestion } = input
  if (!input.approval?.approved) {
    return buildBlockedSaveResult(suggestion, 'approval_required')
  }
  if (!suggestion.ok) {
    return buildBlockedSaveResult(suggestion, 'invalid_workflow')
  }
  if (!suggestion.skill) {
    return buildBlockedSaveResult(suggestion, 'missing_skill')
  }
  const normalized = normalizeWorkflowSkillSuggestionForSave(suggestion)
  if (!normalized) {
    return buildBlockedSaveResult(suggestion, 'invalid_workflow')
  }

  const now = input.now ?? dependencies.now()
  const approvedSkill: SkillDefinition = {
    ...normalized.skill,
    tags: buildApprovedWorkflowSkillTags(normalized.skill, input.approval),
    description: buildApprovedWorkflowSkillDescription(normalized.skill, input.approval),
    updatedAt: now,
  }
  const existingSkill = await findExistingWorkflowSkill(approvedSkill.id)
  assertWorkflowSkillOperationActive(signal)
  if (existingSkill) {
    if (isSameWorkflowSkill(existingSkill, normalized.workflow.id) && isSameApprovedWorkflowSkill(existingSkill, approvedSkill)) {
      return {
        ok: true,
        status: 'already_saved',
        requiresUserApproval: true,
        skill: existingSkill,
        approvalSummary: normalized.approvalSummary,
      }
    }
    return buildBlockedSaveResult(suggestion, 'skill_id_conflict')
  }
  if (JSON.stringify(approvedSkill).length > WORKFLOW_SKILL_PAYLOAD_CHAR_LIMIT) {
    return buildBlockedSaveResult(suggestion, 'payload_too_large')
  }
  const saved = await upsertSkill(approvedSkill, { expectedSkill: null, signal })
  return {
    ok: true,
    status: 'saved',
    requiresUserApproval: true,
    skill: saved,
    approvalSummary: normalized.approvalSummary,
  }
}

function getWorkflowSkillState(skill: Pick<SkillDefinition, 'tags'>): WorkflowSkillState {
  return skill.tags.includes('workflow-status:disabled') ? 'disabled' : 'enabled'
}

function isWorkflowSkillImportReviewRequired(skill: Pick<SkillDefinition, 'tags'>): boolean {
  return isWorkflowSkill(skill) && skill.tags.includes('workflow-import:review-required')
}

function isWorkflowSkill(skill: Pick<SkillDefinition, 'tags'>): boolean {
  return skill.tags.includes('agent-workflow')
}

function isWorkflowSkillLocallyApproved(skill: Pick<SkillDefinition, 'tags'>): boolean {
  return isWorkflowSkill(skill) && skill.tags.includes('approval:user-visible')
}

function isWorkflowSkillReviewRequired(skill: Pick<SkillDefinition, 'tags'>): boolean {
  return isWorkflowSkill(skill) && (
    isWorkflowSkillImportReviewRequired(skill) ||
    !isWorkflowSkillLocallyApproved(skill)
  )
}

function isWorkflowSkillEnabled(skill: Pick<SkillDefinition, 'tags'>): boolean {
  return isWorkflowSkill(skill) && getWorkflowSkillState(skill) === 'enabled' && !isWorkflowSkillReviewRequired(skill)
}

function isSkillSelectableWithWorkflowSkillState(skill: Pick<SkillDefinition, 'tags'>): boolean {
  return !isWorkflowSkill(skill) || isWorkflowSkillEnabled(skill)
}

function extractWorkflowIdFromSkill(skill: Pick<SkillDefinition, 'tags' | 'id'>): string | undefined {
  return skill.tags.find((tag) => tag.startsWith('workflow:'))?.slice('workflow:'.length)
    ?? (skill.id.startsWith('skill-agent-workflow-') ? skill.id.slice('skill-'.length) : undefined)
}

function buildWorkflowSkillStateUpdate(
  skill: SkillDefinition,
  state: WorkflowSkillState,
  now = dependencies.now(),
  approval?: WorkflowSkillApproval
): SkillDefinition {
  const tags = approval?.approved
    ? buildApprovedWorkflowSkillTags({ ...skill, tags: replaceWorkflowStateTags(skill.tags, state) }, approval)
    : replaceWorkflowStateTags(skill.tags, state)
  return {
    ...skill,
    tags,
    description: approval?.approved
      ? buildApprovedWorkflowSkillDescription(skill, approval)
      : skill.description,
    updatedAt: now,
  }
}

function mergeWorkflowSkillEditTags(
  existingSkill: Pick<SkillDefinition, 'tags'> | undefined,
  requestedTags: string[] | undefined
): string[] | undefined {
  const requested = [...new Set((requestedTags ?? []).map((tag) => tag.trim()).filter(Boolean))]
  const editableTags = requested.filter((tag) => !isWorkflowSkillControlTag(tag))
  if (!existingSkill || !isWorkflowSkill(existingSkill)) {
    return editableTags.length ? editableTags : undefined
  }
  const preservedControlTags = existingSkill.tags.filter(isWorkflowSkillControlTag)
  return [...new Set([...editableTags, ...preservedControlTags])].map((tag) => tag.slice(0, 80))
}

function buildWorkflowSkillReviewRequiredEdit(
  existingSkill: SkillDefinition | undefined,
  editedSkill: SkillDefinition
): SkillDefinition {
  if (!existingSkill || !isWorkflowSkill(existingSkill)) return editedSkill
  if (!hasWorkflowSkillDefinitionEdit(existingSkill, editedSkill)) return editedSkill
  return {
    ...editedSkill,
    tags: markWorkflowSkillReviewRequired(editedSkill.tags),
    description: buildWorkflowReviewRequiredDescription(editedSkill.description),
  }
}

async function listWorkflowSkills(options: ListWorkflowSkillsOptions = {}): Promise<SkillDefinition[]> {
  const skills = await listSkills()
  return skills.filter((skill) => {
    if (!isWorkflowSkill(skill)) return false
    if (options.includeDisabled) return true
    return isWorkflowSkillEnabled(skill)
  })
}

async function saveApprovedWorkflowSkillState(
  input: SaveWorkflowSkillStateInput
): Promise<SaveWorkflowSkillStateResult> {
  const signal = input.signal
  assertWorkflowSkillOperationActive(signal)
  if (!input.approval?.approved) {
    return buildBlockedStateResult('approval_required')
  }
  if (!isWorkflowSkill(input.skill)) {
    return buildBlockedStateResult('not_agent_workflow')
  }
  const expected = JSON.parse(JSON.stringify(input.skill)) as SkillDefinition
  const existingSkill = await findExistingWorkflowSkill(input.skill.id)
  assertWorkflowSkillOperationActive(signal)
  if (!existingSkill || !isSameWorkflowSkill(existingSkill, extractWorkflowIdFromSkill(input.skill) ?? '')) {
    return buildBlockedStateResult('missing_skill')
  }
  if (input.state === 'enabled' && !validateWorkflowSkillEnableRequest(existingSkill, input.manifests ?? []).ok) {
    return buildBlockedStateResult('invalid_workflow')
  }
  const now = input.now ?? dependencies.now()
  const approval: WorkflowSkillApproval = {
    ...input.approval,
    approvedAt: input.approval.approvedAt ?? now,
  }
  const skill = buildWorkflowSkillStateUpdate(existingSkill, input.state, now, approval)
  const saved = await upsertSkill(skill, { expectedSkill: expected, signal })
  return {
    ok: true,
    status: 'saved',
    requiresUserApproval: true,
    skill: saved,
  }
}

function buildApprovedWorkflowSkillTags(skill: SkillDefinition, approval: WorkflowSkillApproval): string[] {
  const tags = [
    ...skill.tags.filter((tag) => (
      tag !== 'approval:user-visible' &&
      !tag.startsWith('approved-by:') &&
      !tag.startsWith('approved-at:')
    )),
    'approval:user-visible',
  ]
  const approvedBy = sanitizeWorkflowApprovalTagValue(approval.approvedBy)
  const approvedAt = sanitizeWorkflowApprovalTimestamp(approval.approvedAt)
  if (approvedBy) tags.push(`approved-by:${approvedBy}`)
  if (approvedAt) tags.push(`approved-at:${approvedAt}`)
  return [...new Set(tags.map((tag) => tag.slice(0, 80)))]
}

function sanitizeWorkflowApprovalTagValue(value: string | undefined): string | undefined {
  if (!value) return undefined
  const sanitized = redactSensitiveText(value)
    .trim()
    .toLocaleLowerCase()
    .replace(/[\u0000-\u001f\u007f]+/g, '-')
    .replace(/[^a-z0-9_.@-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/^-+|-+$/g, '')
  return sanitized || undefined
}

function sanitizeWorkflowApprovalTimestamp(value: number | undefined): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return String(Math.trunc(value)).slice(0, 32)
}

async function findExistingWorkflowSkill(skillId: string): Promise<SkillDefinition | undefined> {
  const skills = await listSkills()
  return skills.find((skill) => skill.id === skillId)
}

function isSameWorkflowSkill(skill: SkillDefinition, workflowId: string): boolean {
  return isWorkflowSkill(skill) && extractWorkflowIdFromSkill(skill) === workflowId
}

function isSameApprovedWorkflowSkill(existing: SkillDefinition, reviewed: SkillDefinition): boolean {
  // Re-approval metadata may change; the saved definition, state and configuration may not.
  const definitionTags = (skill: SkillDefinition) => skill.tags
    .filter(tag => !tag.startsWith('approved-by:') && !tag.startsWith('approved-at:'))
    .sort()
  return !isWorkflowSkillReviewRequired(existing)
    && existing.schema === reviewed.schema
    && existing.version === reviewed.version
    && sameStringList(definitionTags(existing), definitionTags(reviewed))
    && !hasWorkflowSkillDefinitionEdit(
      { ...existing, description: stripWorkflowApprovalDescription(existing.description ?? '') },
      { ...reviewed, description: stripWorkflowApprovalDescription(reviewed.description ?? '') },
    )
}

function uniqueWorkflowDefinition(snapshot: Pick<SkillSnapshot, 'systemPrompt'>, workflowId: string) {
  const matches = extractWorkflowDefinitionsFromSkillSnapshot(snapshot).filter(item => item.id === workflowId)
  return matches.length === 1 ? matches[0] : undefined
}

function validateWorkflowSkillEnableRequest(
  skill: SkillDefinition,
  manifests: WorkflowDefinitionToolManifest[]
): WorkflowDefinitionValidationResult {
  const workflowId = extractWorkflowIdFromSkill(skill)
  const workflow = workflowId
    ? uniqueWorkflowDefinition(skill, workflowId)
    : undefined
  if (!workflow) {
    return {
      ok: false,
      errors: ['workflow definition is missing or ambiguous.'],
      warnings: [],
    }
  }
  return workflowDefinitionPolicy.validate(workflow, manifests)
}

function normalizeWorkflowSkillSuggestionForSave(
  suggestion: WorkflowSkillSuggestion
): NormalizedWorkflowSkillSuggestionForSave | undefined {
  if (!suggestion.validation.ok || !suggestion.validation.definition || !suggestion.skill) return undefined
  const workflow = sanitizeWorkflowDefinitionForSave(suggestion.workflow)
  const validationWorkflow = sanitizeWorkflowDefinitionForSave(suggestion.validation.definition)
  if (!workflow || !validationWorkflow || !sameWorkflowDefinition(workflow, validationWorkflow)) return undefined
  const skill = buildWorkflowSkillDefinition({
    workflow,
    serializedDefinition: workflowDefinitionPolicy.serialize(workflow),
    priority: suggestion.skill.priority,
    createdAt: suggestion.skill.createdAt,
    updatedAt: suggestion.skill.updatedAt,
  })
  if (!isWorkflowSuggestionSkillBoundToDefinition(suggestion.skill, skill)) return undefined
  return {
    workflow,
    skill,
    approvalSummary: buildWorkflowApprovalSummary(workflow, suggestion.validation),
  }
}

function sanitizeWorkflowDefinitionForSave(value: WorkflowDefinitionRecord | undefined): WorkflowDefinitionRecord | undefined {
  if (!value || typeof value !== 'object') return undefined
  const decoded = workflowDefinitionPolicy.decode(value)
  return decoded.ok ? decoded.definition : undefined
}

function sameWorkflowDefinition(left: WorkflowDefinitionRecord, right: WorkflowDefinitionRecord): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function isWorkflowSuggestionSkillBoundToDefinition(skill: SkillDefinition, expected: SkillDefinition): boolean {
  return (
    skill.schema === expected.schema &&
    skill.id === expected.id &&
    skill.name === expected.name &&
    skill.layer === expected.layer &&
    skill.version === expected.version &&
    skill.description === expected.description &&
    skill.stackPolicy === expected.stackPolicy &&
    Number.isFinite(skill.priority) &&
    Number.isFinite(skill.createdAt) &&
    Number.isFinite(skill.updatedAt) &&
    skill.systemPrompt === expected.systemPrompt &&
    skill.expectedReplyFormat === expected.expectedReplyFormat &&
    sameStringList(skill.tags, expected.tags) &&
    sameStringList(skill.enabledTools ?? [], expected.enabledTools ?? [])
  )
}

function sameStringList(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function extractJsonObjectsAfterMarker(input: string, marker: string): unknown[] {
  const values: unknown[] = []
  let searchFrom = 0
  while (searchFrom < input.length) {
    const markerIndex = input.indexOf(marker, searchFrom)
    if (markerIndex < 0) break
    const objectStart = input.indexOf('{', markerIndex + marker.length)
    if (objectStart < 0) break
    const objectEnd = findJsonObjectEnd(input, objectStart)
    if (objectEnd < 0) {
      searchFrom = objectStart + 1
      continue
    }
    try {
      values.push(JSON.parse(input.slice(objectStart, objectEnd + 1)))
    } catch {
      // Invalid user-edited workflow definitions are ignored and never executed.
    }
    searchFrom = objectEnd + 1
  }
  return values
}

function findJsonObjectEnd(input: string, objectStart: number): number {
  let depth = 0
  let inString = false
  let escaping = false
  for (let index = objectStart; index < input.length; index += 1) {
    const char = input[index]
    if (inString) {
      if (escaping) {
        escaping = false
      } else if (char === '\\') {
        escaping = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '{') depth += 1
    if (char === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

function workflowMatchesContent(workflow: WorkflowDefinitionRecord, normalizedContent: string): boolean {
  if (!normalizedContent) return false
  const candidates = [
    workflow.name,
    workflow.id,
    ...workflow.triggerHints,
  ].map(normalizeWorkflowMatchText).filter((value) => value.length >= 2)
  return candidates.some((candidate) => normalizedContent.includes(candidate))
}

function normalizeWorkflowMatchText(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, ' ').trim()
}

function replaceWorkflowStateTags(tags: string[], state: WorkflowSkillState): string[] {
  return [
    ...tags.filter((tag) => (
      !tag.startsWith('workflow-status:') &&
      (state !== 'enabled' || tag !== 'workflow-import:review-required')
    )),
    `workflow-status:${state}`,
  ]
}

function markWorkflowSkillReviewRequired(tags: string[]): string[] {
  const normalized = tags.filter((tag) => (
    tag !== 'approval:user-visible' &&
    !tag.startsWith('approved-by:') &&
    !tag.startsWith('approved-at:') &&
    tag !== 'workflow-import:review-required' &&
    tag !== 'workflow-status:enabled' &&
    tag !== 'workflow-status:disabled'
  ))
  return [...new Set([...normalized, 'workflow-status:disabled', 'workflow-import:review-required'])].map((tag) => tag.slice(0, 80))
}

function hasWorkflowSkillDefinitionEdit(existingSkill: SkillDefinition, editedSkill: SkillDefinition): boolean {
  return (
    existingSkill.name !== editedSkill.name ||
    existingSkill.layer !== editedSkill.layer ||
    existingSkill.priority !== editedSkill.priority ||
    existingSkill.description !== editedSkill.description ||
    existingSkill.systemPrompt !== editedSkill.systemPrompt ||
    existingSkill.providerId !== editedSkill.providerId ||
    existingSkill.model !== editedSkill.model ||
    existingSkill.temperature !== editedSkill.temperature ||
    existingSkill.maxTokens !== editedSkill.maxTokens ||
    existingSkill.firstUserMessage !== editedSkill.firstUserMessage ||
    existingSkill.expectedReplyFormat !== editedSkill.expectedReplyFormat ||
    existingSkill.stackPolicy !== editedSkill.stackPolicy ||
    JSON.stringify(existingSkill.variables ?? []) !== JSON.stringify(editedSkill.variables ?? []) ||
    !sameStringList(existingSkill.enabledTools ?? [], editedSkill.enabledTools ?? []) ||
    !sameStringList(existingSkill.knowledgeSources ?? [], editedSkill.knowledgeSources ?? [])
  )
}

function buildWorkflowReviewRequiredDescription(description: string | undefined): string | undefined {
  const base = description
    ? stripWorkflowReviewRequiredDescription(stripWorkflowApprovalDescription(description))
    : ''
  const suffix = 'Workflow edit requires local review before re-enabling.'
  return base ? `${base}\n${suffix}` : suffix
}

function stripWorkflowReviewRequiredDescription(value: string): string {
  return value.split('\n')
    .filter((line) => line.trim() !== 'Workflow edit requires local review before re-enabling.')
    .join('\n')
    .trim()
}

function buildApprovedWorkflowSkillDescription(
  skill: SkillDefinition,
  approval: WorkflowSkillApproval
): string | undefined {
  const summary = safeWorkflowApprovalDescriptionText(approval.visibleSummary ?? '')
  const base = skill.description
    ? safeWorkflowApprovalDescriptionText(stripWorkflowApprovalDescription(skill.description))
    : ''
  if (!summary) return base || undefined
  const suffix = `Approval: ${summary}`
  return base ? `${base}\n${suffix}` : suffix
}

function stripWorkflowApprovalDescription(value: string): string {
  return value.split('\n')
    .filter((line) => !line.trimStart().startsWith('Approval:'))
    .join('\n')
    .trim()
}

function safeWorkflowPreviewText(value: string, limit: number): string {
  return clampWorkflowOutput(redactSensitiveText(value.replace(/\s+/g, ' ').trim()), limit)
    .replace(/\n\[output truncated\]$/, ' [truncated]')
    .trim()
}

function safeWorkflowPreviewList(values: readonly string[], limit: number): string[] {
  return values.map((value) => safeWorkflowPreviewText(value, limit)).filter(Boolean)
}

function safeWorkflowApprovalSummary(value: string): string {
  return value.split('\n')
    .map((line) => safeWorkflowPreviewText(line, WORKFLOW_APPROVAL_SUMMARY_LINE_LIMIT))
    .filter(Boolean)
    .join('\n')
}

function safeWorkflowApprovalDescriptionText(value: string): string {
  return safeWorkflowPreviewText(value, WORKFLOW_APPROVAL_DESCRIPTION_TEXT_LIMIT)
}

function sanitizeWorkflowToolRequest(
  request?: WorkflowDefinitionToolRequest,
  observation?: WorkflowSkillSuggestionRun['steps'][number]['observation']
): WorkflowDefinitionToolRequest | undefined {
  if (!request) return undefined
  const safeRequest: WorkflowDefinitionToolRequest = {
    toolId: request.toolId,
    name: request.name,
    source: request.source,
    serverId: request.serverId,
  }
  const safeArguments = collectReusableWorkflowToolArguments(request, observation)
  return safeArguments ? { ...safeRequest, arguments: safeArguments } : safeRequest
}

function buildWorkflowNameFromRun(run: WorkflowSkillSuggestionRun): string {
  const label = run.intent ? intentLabel(run.intent) : 'Agent workflow'
  const goal = run.goal.trim().replace(/\s+/g, ' ')
  const suffix = goal ? `: ${goal}` : ''
  return clampWorkflowOutput(redactSensitiveText(`${label}${suffix}`), 72).replace(/\n\[output truncated\]$/, '')
}

function buildWorkflowDescriptionFromRun(run: WorkflowSkillSuggestionRun): string {
  return [
    'Saved from a visible agent run.',
    'Run-specific tool arguments are not persisted; review the workflow before reuse.',
    `Original goal: ${clampWorkflowOutput(redactSensitiveText(run.goal.trim()), 360)}`,
    `Steps: ${run.steps.length}`,
  ].join('\n')
}

function buildWorkflowTriggerHints(run: WorkflowSkillSuggestionRun): string[] {
  const hints = [
    run.intent ?? '',
    ...run.goal.split(/[\s,，。.;；:：!?！？/\\|()[\]{}"'`]+/).map((item) => item.trim()).filter((item) => item.length >= 2),
  ]
  return [...new Set(hints)].slice(0, 6)
}

function expectedOutputForIntent(
  intent: WorkflowIntent | undefined,
): WorkflowDefinitionRecord['expectedOutput'] {
  switch (intent) {
    case 'work_artifact':
      return 'work-artifact'
    case 'rag_evidence':
      return 'rag-evidence'
    case 'handoff':
      return 'handoff'
    case 'diagnostic':
      return 'diagnostic'
    case 'plain_chat':
    case 'settings_action':
    case 'tool_task':
    case undefined:
      return 'reply'
  }
}

function resolvePermissionCeiling(
  requests: Array<WorkflowDefinitionToolRequest | undefined>,
  manifests: WorkflowDefinitionToolManifest[],
): WorkflowDefinitionPermission {
  return requests
    .map((request) => resolveWorkflowToolManifest(request, manifests)?.permission ?? 'read-only')
    .reduce((highest, permission) => permissionRank(permission) > permissionRank(highest) ? permission : highest, 'read-only' as WorkflowDefinitionPermission)
}

function resolveWorkflowToolManifest(
  request: WorkflowDefinitionToolRequest | undefined,
  manifests: WorkflowDefinitionToolManifest[],
): WorkflowDefinitionToolManifest | undefined {
  if (!request) return undefined
  return resolveUniqueToolManifest(request, manifests) ?? undefined
}

function permissionRank(permission: WorkflowDefinitionPermission): number {
  if (permission === 'destructive') return 2
  if (permission === 'read-write') return 1
  return 0
}

function intentLabel(intent: WorkflowIntent): string {
  switch (intent) {
    case 'rag_evidence':
      return 'RAG evidence workflow'
    case 'work_artifact':
      return 'Work artifact workflow'
    case 'handoff':
      return 'Handoff workflow'
    case 'diagnostic':
      return 'Diagnostic workflow'
    case 'tool_task':
      return 'Tool workflow'
    case 'settings_action':
      return 'Settings workflow'
    case 'plain_chat':
      return 'Chat workflow'
  }
}

function hashString(value: string): number {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return Math.abs(hash | 0)
}

function buildBlockedSaveResult(
  suggestion: WorkflowSkillSuggestion,
  reason: SaveWorkflowSkillSuggestionResult['reason']
): SaveWorkflowSkillSuggestionResult {
  return {
    ok: false,
    status: 'blocked',
    requiresUserApproval: true,
    reason,
    approvalSummary: suggestion.approvalSummary,
  }
}

function buildBlockedStateResult(reason: SaveWorkflowSkillStateResult['reason']): SaveWorkflowSkillStateResult {
  return {
    ok: false,
    status: 'blocked',
    requiresUserApproval: true,
    reason,
  }
}

  return {
    createWorkflowSkillSuggestion,
    buildWorkflowSkillSavePreview,
    extractWorkflowDefinitionsFromSkillSnapshot,
    hasWorkflowDefinitionCandidatesInSkillSnapshot,
    selectWorkflowDefinitionFromSkillSnapshot,
    listEnabledWorkflowIdsForSkillSnapshot,
    listBlockedWorkflowStatesForSkillSnapshot,
    createWorkflowSkillSuggestionFromRun,
    saveApprovedWorkflowSkillSuggestion,
    getWorkflowSkillState,
    isWorkflowSkillImportReviewRequired,
    isWorkflowSkill,
    isWorkflowSkillLocallyApproved,
    isWorkflowSkillReviewRequired,
    isWorkflowSkillEnabled,
    isSkillSelectableWithWorkflowSkillState,
    extractWorkflowIdFromSkill,
    mergeWorkflowSkillEditTags,
    buildWorkflowSkillReviewRequiredEdit,
    listWorkflowSkills,
    saveApprovedWorkflowSkillState,
    buildWorkflowApprovalSummary,
    collectWorkflowRagProfileRequirements,
  }
}
