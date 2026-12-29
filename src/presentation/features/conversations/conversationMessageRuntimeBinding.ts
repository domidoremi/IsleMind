import type { AssistantRun } from '@/modules/assistant-runtime'
import type { ConversationToolCatalogManifest } from '@/modules/integrations'
import type {
  WorkflowRunLimits,
  WorkflowStepToolRequest as ConversationToolRequest,
  SaveWorkflowSkillSuggestionInput,
  SaveWorkflowSkillSuggestionResult,
} from '@/modules/tasks'
import type { Attachment, Conversation } from '@/types/chatContracts'
import type { ConversationChatWorkflowReplyStartLifecycle } from '@/modules/conversations'

import type { ConversationMessageInput } from './conversationMessageController'

export const CONVERSATION_MESSAGE_RUNTIME_UNINITIALIZED_ERROR =
  'conversation_message_runtime_uninitialized'
export const CONVERSATION_MESSAGE_RUNTIME_ALREADY_BOUND_ERROR =
  'conversation_message_runtime_already_bound'
export const CONVERSATION_REPLY_STARTER_UNINITIALIZED_ERROR =
  'conversation_reply_starter_not_bound'
export const CONVERSATION_WORKFLOW_REPLY_STARTER_UNINITIALIZED_ERROR =
  'conversation_workflow_reply_starter_not_bound'
export const CONVERSATION_TOOL_CATALOG_UNINITIALIZED_ERROR =
  'conversation_tool_catalog_not_bound'
export const CONVERSATION_WORKFLOW_SKILL_UNINITIALIZED_ERROR =
  'conversation_workflow_skill_not_bound'

export type ConversationMessageRuntimeDispatch = (
  input: ConversationMessageInput,
) => Promise<void>

export type ConversationReplyRuntimeStart = (conversationId: string, answerVersionOf?: string) => Promise<void>

export interface ConversationConfirmedWorkflowReplyStartOptions {
  explicitToolRequest: ConversationToolRequest
  limits: Partial<WorkflowRunLimits>
  userConfirmed: true
}

export type ConversationConfirmedWorkflowReplyRuntimeStart = (
  conversation: Conversation,
  content: string,
  options: ConversationConfirmedWorkflowReplyStartOptions,
  lifecycle?: ConversationChatWorkflowReplyStartLifecycle,
) => Promise<void>

export interface ConversationMessageRuntime {
  captureAttachments?: (attachments: readonly Attachment[], options?: { signal?: AbortSignal }) => Promise<Attachment[]>
  dispatchAfterUserProjection: ConversationMessageRuntimeDispatch
  startAfterHistoryProjection: ConversationReplyRuntimeStart
  startConfirmedWorkflowReply: ConversationConfirmedWorkflowReplyRuntimeStart
  getLatestResponseRun(conversationId: string, responseMessageId: string): Promise<AssistantRun | undefined>
  captureResponseSteering?(conversationId: string, responseMessageId: string): ((text: string) => Promise<boolean>) | undefined
  cancelResponseRun(runId: AssistantRun['id']): Promise<AssistantRun>
  resumePausedResponse?: (
    conversationId: string,
    assistantMessageId: string,
    identity: import('./pausedConversationResponseAction').PausedConversationResponseIdentity,
    signal?: AbortSignal,
  ) => Promise<boolean>
  resumePendingModelOperation?: (
    conversationId: string,
    assistantMessageId: string,
    runId: string,
    approved: boolean,
    identity: { continuationToken: string; continuationDigest: string },
    signal?: AbortSignal,
  ) => Promise<boolean>
  listConversationToolManifests(): Promise<ConversationToolCatalogManifest[]>
  resolveConversationTool(
    request: ConversationToolRequest,
    manifests: ConversationToolCatalogManifest[],
  ): ConversationToolCatalogManifest | null
  saveApprovedWorkflowSkillSuggestion(
    input: SaveWorkflowSkillSuggestionInput,
  ): Promise<SaveWorkflowSkillSuggestionResult>
}

let runtime: ConversationMessageRuntime | undefined

/**
 * Installs the composition-root runtime methods atomically. Repeating the same
 * method identities is safe for React development lifecycles; replacing any
 * method is not.
 */
export function bindConversationMessageRuntime(
  nextRuntime: ConversationMessageRuntime,
): void {
  if (!runtime) {
    runtime = {
      captureAttachments: nextRuntime.captureAttachments,
      dispatchAfterUserProjection: nextRuntime.dispatchAfterUserProjection,
      startAfterHistoryProjection: nextRuntime.startAfterHistoryProjection,
      startConfirmedWorkflowReply: nextRuntime.startConfirmedWorkflowReply,
      getLatestResponseRun: nextRuntime.getLatestResponseRun,
      captureResponseSteering: nextRuntime.captureResponseSteering,
      cancelResponseRun: nextRuntime.cancelResponseRun,
      resumePausedResponse: nextRuntime.resumePausedResponse,
      resumePendingModelOperation: nextRuntime.resumePendingModelOperation,
      listConversationToolManifests: nextRuntime.listConversationToolManifests,
      resolveConversationTool: nextRuntime.resolveConversationTool,
      saveApprovedWorkflowSkillSuggestion: nextRuntime.saveApprovedWorkflowSkillSuggestion,
    }
    return
  }

  if (!hasSameRuntimeMethods(runtime, nextRuntime)) {
    throw new Error(CONVERSATION_MESSAGE_RUNTIME_ALREADY_BOUND_ERROR)
  }
}

export function releaseConversationMessageRuntime(
  boundRuntime: ConversationMessageRuntime,
): void {
  if (runtime && hasSameRuntimeMethods(runtime, boundRuntime)) runtime = undefined
}

export async function saveApprovedConversationWorkflowSkillRuntime(
  input: SaveWorkflowSkillSuggestionInput,
): Promise<SaveWorkflowSkillSuggestionResult> {
  const save = runtime?.saveApprovedWorkflowSkillSuggestion
  if (!save) throw new Error(CONVERSATION_WORKFLOW_SKILL_UNINITIALIZED_ERROR)
  return save(input)
}

export async function listConversationToolManifestsRuntime(): Promise<ConversationToolCatalogManifest[]> {
  const list = runtime?.listConversationToolManifests
  if (!list) throw new Error(CONVERSATION_TOOL_CATALOG_UNINITIALIZED_ERROR)
  return list()
}

export function resolveConversationToolRuntime(
  request: ConversationToolRequest,
  manifests: ConversationToolCatalogManifest[],
): ConversationToolCatalogManifest | null {
  const resolve = runtime?.resolveConversationTool
  if (!resolve) throw new Error(CONVERSATION_TOOL_CATALOG_UNINITIALIZED_ERROR)
  return resolve(request, manifests)
}

/**
 * Presentation-owned runtime seam. A send before explicit bootstrap
 * composition fails closed rather than relying on import evaluation order.
 */
export async function dispatchConversationMessageRuntime(
  input: ConversationMessageInput,
): Promise<void> {
  const dispatch = runtime?.dispatchAfterUserProjection
  if (!dispatch) {
    throw new Error(CONVERSATION_MESSAGE_RUNTIME_UNINITIALIZED_ERROR)
  }

  await dispatch(input)
}

export async function captureConversationMessageAttachments(
  attachments: readonly Attachment[], options?: { signal?: AbortSignal },
): Promise<Attachment[]> {
  if (runtime?.captureAttachments) return runtime.captureAttachments(attachments, options)
  if (attachments.some(item => item.savedDocumentId !== undefined || item.textSnapshot !== undefined)) {
    throw new Error(CONVERSATION_MESSAGE_RUNTIME_UNINITIALIZED_ERROR)
  }
  return [...attachments]
}

/**
 * Starts a reply only after presentation has selected the exact conversation
 * history to run. Retry and regenerate await this seam so startup failures are
 * reported without falling back to import-evaluation ordering.
 */
export async function startConversationReplyAfterHistoryProjectionRuntime(
  conversationId: string,
  answerVersionOf?: string,
): Promise<void> {
  const start = runtime?.startAfterHistoryProjection
  if (!start) {
    throw new Error(CONVERSATION_REPLY_STARTER_UNINITIALIZED_ERROR)
  }

  await start(conversationId, answerVersionOf)
}

/**
 * Restarts a confirmed Chat workflow reply after bootstrap has installed the durable
 * runtime implementation. Confirmation keeps its retry entry until the starter
 * projects a replacement and invokes its synchronous lifecycle callbacks.
 */
export async function startConfirmedConversationWorkflowReplyRuntime(
  conversation: Conversation,
  content: string,
  options: ConversationConfirmedWorkflowReplyStartOptions,
  lifecycle?: ConversationChatWorkflowReplyStartLifecycle,
): Promise<void> {
  const start = runtime?.startConfirmedWorkflowReply
  if (!start) {
    throw new Error(CONVERSATION_WORKFLOW_REPLY_STARTER_UNINITIALIZED_ERROR)
  }

  await start(conversation, content, options, lifecycle)
}

export async function resumePendingConversationModelOperationRuntime(
  conversationId: string,
  assistantMessageId: string,
  runId: string,
  approved: boolean,
  identity: { continuationToken: string; continuationDigest: string },
  signal?: AbortSignal,
): Promise<boolean> {
  const resume = runtime?.resumePendingModelOperation
  if (!resume) return false
  if (signal) return resume(conversationId, assistantMessageId, runId, approved, identity, signal)
  return resume(conversationId, assistantMessageId, runId, approved, identity)
}

export async function resumePausedConversationResponseRuntime(
  conversationId: string,
  assistantMessageId: string,
  identity: import('./pausedConversationResponseAction').PausedConversationResponseIdentity,
  signal?: AbortSignal,
): Promise<boolean> {
  const resume = runtime?.resumePausedResponse
  if (!resume) return false
  return resume(conversationId, assistantMessageId, identity, signal)
}

export async function getLatestConversationResponseRunRuntime(
  conversationId: string,
  responseMessageId: string,
): Promise<AssistantRun | undefined> {
  const read = runtime?.getLatestResponseRun
  // Unavailable persistence is not evidence that a stale message has no owner.
  if (!read) throw new Error(CONVERSATION_MESSAGE_RUNTIME_UNINITIALIZED_ERROR)
  return read(conversationId, responseMessageId)
}

export function captureResponseSteeringRuntime(conversationId: string, responseMessageId: string) {
  const owner = runtime
  const send = owner?.captureResponseSteering?.(conversationId, responseMessageId)
  if (!send) return undefined
  return async (text: string) => owner === runtime && send(text)
}

export async function cancelConversationResponseRunRuntime(runId: AssistantRun['id']): Promise<AssistantRun> {
  const cancel = runtime?.cancelResponseRun
  if (!cancel) throw new Error(CONVERSATION_MESSAGE_RUNTIME_UNINITIALIZED_ERROR)
  return cancel(runId)
}

function hasSameRuntimeMethods(
  currentRuntime: ConversationMessageRuntime,
  nextRuntime: ConversationMessageRuntime,
): boolean {
  return currentRuntime.dispatchAfterUserProjection === nextRuntime.dispatchAfterUserProjection
    && currentRuntime.captureAttachments === nextRuntime.captureAttachments
    && currentRuntime.startAfterHistoryProjection === nextRuntime.startAfterHistoryProjection
    && currentRuntime.startConfirmedWorkflowReply === nextRuntime.startConfirmedWorkflowReply
    && currentRuntime.getLatestResponseRun === nextRuntime.getLatestResponseRun
    && currentRuntime.captureResponseSteering === nextRuntime.captureResponseSteering
    && currentRuntime.cancelResponseRun === nextRuntime.cancelResponseRun
    && currentRuntime.resumePausedResponse === nextRuntime.resumePausedResponse
    && currentRuntime.resumePendingModelOperation === nextRuntime.resumePendingModelOperation
    && currentRuntime.listConversationToolManifests === nextRuntime.listConversationToolManifests
    && currentRuntime.resolveConversationTool === nextRuntime.resolveConversationTool
    && currentRuntime.saveApprovedWorkflowSkillSuggestion === nextRuntime.saveApprovedWorkflowSkillSuggestion
}
