import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { subscribeConversationComposerDraftReset } from '@/presentation/features/conversations/conversationComposerDraftCommand'
import type { Attachment } from '@/types/chatContracts'
import type { RuntimeRepairIntent } from './RuntimeRepairIntentCard'
import type { ComposerExternalSubmission } from './composerDraftState'
import { emitRuntimeRepairReplayEvent } from './runtimeRepairReplayEvents'

interface RuntimeRepairIntentActionsInput {
  conversationId: string
  runtimeRepairIntent?: RuntimeRepairIntent
  closeOverlays: () => void
  onApplyStarter: (draft: string, attachments?: Attachment[], restoreIfEmpty?: boolean) => void
}

interface RuntimeRepairIntentScope {
  conversationId: string
  intentKey: string
}

interface RuntimeRepairIntentOwner extends RuntimeRepairIntentScope {
  dismissed: boolean
  submission?: ComposerExternalSubmission
}

export interface RuntimeRepairIntentActions {
  runtimeRepairSubmission?: ComposerExternalSubmission
  visibleRuntimeRepairIntent?: RuntimeRepairIntent
  sendRuntimeRepairIntent: () => void
  applyRuntimeRepairIntentDraft: () => void
  dismissRuntimeRepairIntent: () => void
}

export function useRuntimeRepairIntentActions({
  conversationId,
  runtimeRepairIntent,
  closeOverlays,
  onApplyStarter,
}: RuntimeRepairIntentActionsInput): RuntimeRepairIntentActions {
  const intentKey = runtimeRepairIntent?.key
  const ownerRef = useRef<RuntimeRepairIntentOwner | undefined>(undefined)
  const [runtimeRepairSubmission, setRuntimeRepairSubmission] = useState<ComposerExternalSubmission>()
  const [dismissedScope, setDismissedScope] = useState<RuntimeRepairIntentScope>()
  const visibleRuntimeRepairIntent = dismissedScope?.conversationId === conversationId && dismissedScope.intentKey === intentKey
    ? undefined
    : runtimeRepairIntent

  useLayoutEffect(() => {
    setRuntimeRepairSubmission(undefined)
    if (intentKey === undefined) return
    const owner: RuntimeRepairIntentOwner = { conversationId, intentKey, dismissed: false }
    ownerRef.current = owner
    const unsubscribe = subscribeConversationComposerDraftReset(() => {
      if (ownerRef.current !== owner || !owner.submission) return
      owner.submission = undefined
      setRuntimeRepairSubmission(undefined)
    })
    return () => {
      ownerRef.current = undefined
      unsubscribe()
    }
  }, [conversationId, intentKey])

  const getCurrentOwner = useCallback(() => {
    const owner = ownerRef.current
    return owner?.conversationId === conversationId && owner.intentKey === intentKey && !owner.dismissed
      ? owner
      : undefined
  }, [conversationId, intentKey])

  const sendRuntimeRepairIntent = useCallback(() => {
    const owner = getCurrentOwner()
    if (!visibleRuntimeRepairIntent || !owner || owner.submission) return
    const submission: ComposerExternalSubmission = {
      content: visibleRuntimeRepairIntent.prompt,
      isCurrent: () => ownerRef.current === owner && owner.submission === submission,
      onSettled: (accepted) => {
        if (!submission.isCurrent()) return
        owner.submission = undefined
        setRuntimeRepairSubmission(undefined)
        if (!accepted) return
        owner.dismissed = true
        setDismissedScope({ conversationId, intentKey: owner.intentKey })
        emitRuntimeRepairReplayEvent({
          conversationId,
          event: 'runtime.repair.replay.submitted',
          intent: visibleRuntimeRepairIntent,
          trigger: 'one-click-send',
        })
      },
    }
    owner.submission = submission
    setRuntimeRepairSubmission(submission)
    closeOverlays()
  }, [closeOverlays, conversationId, getCurrentOwner, visibleRuntimeRepairIntent])

  const applyRuntimeRepairIntentDraft = useCallback(() => {
    if (!visibleRuntimeRepairIntent || !getCurrentOwner()) return
    onApplyStarter(visibleRuntimeRepairIntent.prompt, [], true)
    emitRuntimeRepairReplayEvent({
      conversationId,
      event: 'runtime.repair.replay.applied',
      intent: visibleRuntimeRepairIntent,
      trigger: 'restore-draft',
    })
  }, [conversationId, getCurrentOwner, onApplyStarter, visibleRuntimeRepairIntent])

  const dismissRuntimeRepairIntent = useCallback(() => {
    const owner = getCurrentOwner()
    if (!visibleRuntimeRepairIntent || !owner) return
    owner.dismissed = true
    owner.submission = undefined
    setRuntimeRepairSubmission(undefined)
    setDismissedScope({ conversationId, intentKey: owner.intentKey })
    emitRuntimeRepairReplayEvent({
      conversationId,
      event: 'runtime.repair.replay.dismissed',
      intent: visibleRuntimeRepairIntent,
      trigger: 'dismiss',
    })
  }, [conversationId, getCurrentOwner, visibleRuntimeRepairIntent])

  return {
    runtimeRepairSubmission,
    visibleRuntimeRepairIntent,
    sendRuntimeRepairIntent,
    applyRuntimeRepairIntentDraft,
    dismissRuntimeRepairIntent,
  }
}
