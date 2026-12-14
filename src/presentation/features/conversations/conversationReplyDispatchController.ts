import { composeUserFacingError, extractUserFacingErrorDetail } from '@/core'
import type { ConversationToolCatalogManifest } from '@/modules/integrations'
import type {
  ConversationChatWorkflowRuntimeRequestedOutput,
  WorkflowRunLimits,
} from '@/modules/tasks'
import type { Attachment, Conversation } from '@/types/chatContracts'
import type { Settings } from '@/types/settingsContracts'
import {
  CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR,
  getConversationStoreRestoreRevision,
  isConversationStoreRestoreBlocked,
} from './conversationStorePersistenceCommand'

export interface ConversationReplyDispatchInput {
  conversation: Conversation
  content: string
  attachments?: Attachment[]
  workflowId?: string
  requestedOutput?: ConversationChatWorkflowRuntimeRequestedOutput
}

export interface ConversationReplyWorkflowBlockState {
  workflowId: string
  reason: 'workflow-disabled' | 'workflow-review-required' | 'workflow-invalid'
}

export interface ConversationReplyDecisionContext<
  TManifest extends ConversationToolCatalogManifest = ConversationToolCatalogManifest,
  TBlockedState extends ConversationReplyWorkflowBlockState = ConversationReplyWorkflowBlockState,
> {
  manifests?: TManifest[]
  enabledWorkflowIds?: string[]
  blockedWorkflowStates?: TBlockedState[]
}

export interface ConversationReplyWorkflowStartOptions<
  TManifest extends ConversationToolCatalogManifest,
  TBlockedState extends ConversationReplyWorkflowBlockState,
> {
  workflowId?: string
  requestedOutput?: ConversationChatWorkflowRuntimeRequestedOutput
  manifests?: TManifest[]
  enabledWorkflowIds?: string[]
  blockedWorkflowStates?: TBlockedState[]
  limits: WorkflowRunLimits
}

export interface ConversationReplyDispatchControllerDependencies<
  TManifest extends ConversationToolCatalogManifest,
  TBlockedState extends ConversationReplyWorkflowBlockState,
> {
  normalizeContent(content: string): string
  readSettings(): Settings
  resolveDecisionContext(
    conversation: Conversation,
    settings: Settings,
  ): Promise<ConversationReplyDecisionContext<TManifest, TBlockedState>>
  resolveWorkflowRunLimits(settings: Settings): WorkflowRunLimits
  startWorkflowReply(
    conversation: Conversation,
    content: string,
    options: ConversationReplyWorkflowStartOptions<TManifest, TBlockedState>,
  ): Promise<void>
  startAssistantReply(conversationId: string): Promise<void>
  isConversationCurrent?(conversationId: string): boolean
  reportError(message: string): void
  sendFailedFallback(): string
}

export interface ConversationReplyDispatchController {
  dispatch(input: ConversationReplyDispatchInput): Promise<void>
}

/**
 * Routes typed text directly to Assistant Runtime. Only explicit structured
 * workflow/output controls may enter the durable Chat workflow lane.
 */
export function createConversationReplyDispatchController<
  TManifest extends ConversationToolCatalogManifest,
  TBlockedState extends ConversationReplyWorkflowBlockState,
>(
  dependencies: ConversationReplyDispatchControllerDependencies<
    TManifest,
    TBlockedState
  >,
): ConversationReplyDispatchController {
  return {
    async dispatch({
      conversation,
      content,
      attachments = [],
      workflowId,
      requestedOutput,
    }) {
      const restoreRevision = getConversationStoreRestoreRevision()
      if (isConversationStoreRestoreBlocked()) throw new Error(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
      const normalizedContent = dependencies.normalizeContent(content)
      if (!normalizedContent && attachments.length === 0) return

      const restoreChanged = () => isConversationStoreRestoreBlocked() || restoreRevision !== getConversationStoreRestoreRevision()
      const reportStartupFailure = (error: unknown): void => {
        if (restoreChanged() || dependencies.isConversationCurrent?.(conversation.id) === false) return
        dependencies.reportError(composeUserFacingError(dependencies.sendFailedFallback(), extractUserFacingErrorDetail(error)))
      }
      const normalizedWorkflowId = workflowId?.trim()
      const startsStructuredWorkflow = Boolean(normalizedWorkflowId)
        || requestedOutput === 'work-artifact'
      if (!startsStructuredWorkflow) {
        void dependencies.startAssistantReply(conversation.id).catch(reportStartupFailure)
        return
      }

      const settings = dependencies.readSettings()
      const decisionContext = await dependencies.resolveDecisionContext(
        conversation,
        settings,
      )
      if (restoreChanged()) {
        throw new Error(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
      }
      const limits = dependencies.resolveWorkflowRunLimits(settings)
      void dependencies.startWorkflowReply(conversation, normalizedContent, {
        ...(normalizedWorkflowId ? { workflowId: normalizedWorkflowId } : {}),
        requestedOutput,
        manifests: decisionContext.manifests,
        enabledWorkflowIds: decisionContext.enabledWorkflowIds,
        blockedWorkflowStates: decisionContext.blockedWorkflowStates,
        limits,
      }).catch(reportStartupFailure)
    },
  }
}
