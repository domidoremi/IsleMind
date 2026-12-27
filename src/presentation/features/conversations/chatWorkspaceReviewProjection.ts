import type {
  ChatWorkspacePendingReviewCounts,
  ChatWorkspaceReviewProjection as WorkspaceReviewProjection,
} from '@/modules/workspaces'
import type {
  ChatWorkspaceReviewProjection as ChatReviewProjection,
  ChatWorkspaceReviewWritebackProjection,
} from '@/components/chat/chatWorkspaceReviewPresentation'

export function projectChatWorkspaceReview(
  projection: WorkspaceReviewProjection,
): ChatReviewProjection {
  return {
    pendingWritebackCount: projection.counts.pendingWritebackCount,
    reviewUnitCount: projection.counts.pendingReviewUnitCount,
    privateMemoryCount: projection.counts.totalPrivateRelationshipMemoryCount,
    canClearPrivateMemory: projection.counts.totalPrivateRelationshipMemoryCount > 0,
    pendingWritebacks: projection.pendingWritebacks.map((pending) => ({
      id: pending.id,
      ...resolveApproval(pending.counts),
      reviewUnitCount: pending.counts.reviewUnitCount,
      kindCounts: {
        summary: pending.counts.summaryCount,
        character: pending.counts.characterCount,
        lorebook: pending.counts.lorebookCount,
        memory: pending.counts.relationshipMemoryCandidateCount,
        scene: pending.counts.sceneCount,
      },
      canDismiss: pending.counts.reviewUnitCount > 0,
      approveConfirmationRequired:
        pending.counts.persistablePrivateRelationshipMemoryCandidateCount > 0,
    })),
  }
}

function resolveApproval(
  counts: ChatWorkspacePendingReviewCounts,
): Pick<ChatWorkspaceReviewWritebackProjection, 'status' | 'canApprove'> {
  const blockedCount = counts.blockedDraftCount + counts.duplicateRelationshipMemoryCandidateCount + counts.conflictingRelationshipMemoryCandidateCount
  const canApprove = counts.reviewUnitCount > blockedCount
  if (!canApprove && blockedCount > 0) {
    if (counts.blockedDraftCount > 0) return { canApprove, status: 'blocked' }
    return { canApprove, status: counts.conflictingRelationshipMemoryCandidateCount > 0 ? 'conflict' : 'duplicate' }
  }
  return {
    canApprove,
    status: blockedCount > 0 || counts.privateRelationshipMemoryCandidateCount > 0 ? 'needs-attention' : 'pending',
  }
}
