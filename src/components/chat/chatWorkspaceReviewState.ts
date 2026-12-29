import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { TFunction } from 'i18next'

import type { ChatWorkspacePrivateMemoryConfirmation } from '@/modules/workspaces'
import {
  createChatWorkspaceReviewSession,
  type ChatWorkspaceReviewViewState,
} from '@/presentation/features/conversations/chatWorkspaceReviewCommand'
import type { ChatWorkspaceReviewControllerOutcome } from '@/presentation/features/conversations/chatWorkspaceReviewController'

import type {
  ChatWorkspaceReviewBusyAction,
  ChatWorkspaceReviewConfirmationRequest,
  ChatWorkspaceReviewLabels,
  ChatWorkspaceReviewSheetProps,
} from './ChatWorkspaceReviewSheet'
import type {
  ChatWorkspaceReviewKind,
  ChatWorkspaceReviewStatus,
} from './chatWorkspaceReviewPresentation'

interface PendingConfirmation {
  readonly request: ChatWorkspaceReviewConfirmationRequest
  readonly token?: ChatWorkspacePrivateMemoryConfirmation
}

export function useChatWorkspaceReviewState({
  active = true,
  conversationId,
  t,
}: {
  active?: boolean
  conversationId?: string
  t: TFunction
}): {
  openReview: () => void
  sheetProps: ChatWorkspaceReviewSheetProps
} {
  const [review] = useState(createChatWorkspaceReviewSession)
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [busyAction, setBusyAction] = useState<ChatWorkspaceReviewBusyAction | null>(null)
  const [feedback, setFeedback] = useState<{ error?: string; capacityNotice?: string } | null>(null)
  const [state, setState] = useState<ChatWorkspaceReviewViewState | null>(null)
  const [pendingConfirmation, setPendingConfirmation] = useState<PendingConfirmation | null>(null)
  const operationSequence = useRef(0)
  const labels = useMemo(() => buildLabels(t), [t])

  const closeReview = useCallback(() => {
    operationSequence.current += 1
    review.cancel()
    setOpen(false)
    setLoading(false)
    setBusyAction(null)
    setFeedback(null)
    setState(null)
    setPendingConfirmation(null)
  }, [review])

  useLayoutEffect(closeReview, [active, closeReview, conversationId])

  useLayoutEffect(() => () => {
    operationSequence.current += 1
    review.cancel()
  }, [review])

  function openReview() {
    if (!active || !conversationId) return
    setOpen(true)
    setPendingConfirmation(null)
    void refresh(true)
  }

  async function refresh(initial = false) {
    if (!conversationId) {
      setFeedback({ error: t('chat.workspaceReviewErrorUnavailable') })
      return
    }
    const sequence = ++operationSequence.current
    setFeedback(null)
    setPendingConfirmation(null)
    if (initial || !state) setLoading(true)
    else setBusyAction({ kind: 'refresh' })
    const outcome = await review.load(conversationId)
    if (operationSequence.current !== sequence) return
    if (outcome.status === 'ready') {
      setState(outcome.state)
    } else if (outcome.status === 'failed') {
      setFeedback({ error: t('chat.workspaceReviewErrorUnavailable') })
    }
    setLoading(false)
    setBusyAction(null)
  }

  async function requestConfirmation(request: ChatWorkspaceReviewConfirmationRequest) {
    if (!state) return
    if (request.kind === 'dismiss-writeback') {
      setFeedback(null)
      setPendingConfirmation({ request })
      return
    }
    await mutate(request, () => request.kind === 'approve-writeback'
      ? review.approve(state, request.writebackId)
      : review.clearPrivateMemory(state))
  }

  async function approve(writebackId: string) {
    if (!state) return
    const request = { kind: 'approve-writeback' as const, writebackId }
    const token = pendingConfirmation?.request.kind === request.kind
      && pendingConfirmation.request.writebackId === writebackId
      ? pendingConfirmation.token
      : undefined
    await mutate(request, () => review.approve(state, writebackId, token))
  }

  async function dismiss(writebackId: string) {
    if (!state) return
    const request = { kind: 'dismiss-writeback' as const, writebackId }
    await mutate(request, () => review.dismiss(state, writebackId))
  }

  async function clearPrivateMemory() {
    if (!state) return
    const request = { kind: 'clear-private-memory' as const }
    const token = pendingConfirmation?.request.kind === request.kind
      ? pendingConfirmation.token
      : undefined
    await mutate(request, () => review.clearPrivateMemory(state, token))
  }

  async function mutate(
    request: ChatWorkspaceReviewConfirmationRequest,
    operation: () => Promise<ChatWorkspaceReviewControllerOutcome>,
  ) {
    const sequence = ++operationSequence.current
    setFeedback(null)
    setBusyAction(request)
    const outcome = await operation()
    if (operationSequence.current !== sequence) return
    applyMutationOutcome(outcome, request)
    setBusyAction(null)
  }

  function applyMutationOutcome(
    outcome: ChatWorkspaceReviewControllerOutcome,
    request: ChatWorkspaceReviewConfirmationRequest,
  ) {
    if (outcome.status === 'updated') {
      setState(outcome.state)
      setPendingConfirmation(null)
      return
    }
    if (outcome.status === 'confirmation_required') {
      setState(outcome.state)
      setPendingConfirmation({ request, token: outcome.confirmation })
      return
    }
    if (outcome.status === 'stale') {
      if (outcome.state) setState(outcome.state)
      setPendingConfirmation(null)
      setFeedback({ error: t('chat.workspaceReviewErrorStale') })
      return
    }
    if (outcome.status === 'not_found') {
      setState(outcome.state)
      setPendingConfirmation(null)
      setFeedback({ error: t('chat.workspaceReviewErrorNotFound') })
      return
    }
    if (outcome.status === 'capacity_reached') {
      setPendingConfirmation(null)
      setFeedback({ capacityNotice: labels.formatCapacityError(outcome.kind) })
      return
    }
    if (outcome.status === 'failed') {
      setPendingConfirmation(null)
      setFeedback({ error: t('chat.workspaceReviewErrorUnavailable') })
    }
  }

  return {
    openReview,
    sheetProps: {
      open: active && open && (!state || state.conversationId === conversationId),
      loading,
      busyAction,
      error: feedback?.error ?? null,
      capacityNotice: feedback?.capacityNotice,
      projection: state?.projection ?? null,
      confirmation: pendingConfirmation?.request ?? null,
      labels,
      onApprove: approve,
      onDismiss: dismiss,
      onClearPrivateMemory: clearPrivateMemory,
      onRefresh: refresh,
      onClose: closeReview,
      onRequestConfirmation: requestConfirmation,
      onCancelConfirmation() {
        setPendingConfirmation(null)
      },
    },
  }
}

function buildLabels(t: TFunction): ChatWorkspaceReviewLabels & { formatCapacityError(kind: ChatWorkspaceReviewKind): string } {
  const statusLabels: Readonly<Record<ChatWorkspaceReviewStatus, string>> = {
    pending: t('chat.workspaceReviewStatusPending'),
    'needs-attention': t('chat.workspaceReviewStatusAttention'),
    duplicate: t('chat.workspaceReviewStatusDuplicate'),
    conflict: t('chat.workspaceReviewStatusConflict'),
    blocked: t('chat.workspaceReviewStatusBlocked'),
  }
  const kindLabels: Readonly<Record<ChatWorkspaceReviewKind, string>> = {
    summary: t('chat.workspaceReviewKindSummary'),
    character: t('chat.workspaceReviewKindCharacter'),
    lorebook: t('chat.workspaceReviewKindLorebook'),
    memory: t('chat.workspaceReviewKindMemory'),
    scene: t('chat.workspaceReviewKindScene'),
    shaping: t('chat.workspaceReviewKindShaping'),
  }
  return {
    title: t('chat.workspaceReviewTitle'),
    subtitle: t('chat.workspaceReviewSubtitle'),
    close: t('dialog.close'),
    closeHint: t('chat.workspaceReviewCloseHint'),
    refresh: t('common.refresh'),
    refreshHint: t('chat.workspaceReviewRefreshHint'),
    loading: t('common.loading'),
    errorTitle: t('chat.workspaceReviewErrorTitle'),
    formatCapacityError: kind => t('chat.workspaceReviewErrorCapacity', { kind: kindLabels[kind] }),
    pendingListTitle: t('chat.workspaceReviewPendingListTitle'),
    emptyState: t('chat.workspaceReviewEmpty'),
    privateMemoryTitle: t('chat.workspaceReviewPrivateTitle'),
    approve: t('chat.workspaceReviewApprove'),
    dismiss: t('chat.workspaceReviewDismiss'),
    confirm: t('common.confirm'),
    cancel: t('common.cancel'),
    confirmHint: t('chat.workspaceReviewConfirmHint'),
    cancelHint: t('chat.workspaceReviewCancelHint'),
    clearPrivateMemory: t('chat.workspaceReviewClearPrivate'),
    clearPrivateMemoryHint: t('chat.workspaceReviewClearPrivateHint'),
    formatPendingWritebackCount: (count) => t('chat.workspaceReviewPendingCount', { count }),
    formatReviewUnitCount: (count) => t('chat.workspaceReviewUnitCount', { count }),
    formatPrivateMemoryCount: (count) => t('chat.workspaceReviewPrivateCount', { count }),
    formatHiddenWritebackCount: (count) => t('chat.workspaceReviewHiddenCount', { count }),
    formatWritebackPosition: (position, total) => t('chat.workspaceReviewPosition', { position, total }),
    formatWritebackAccessibilityLabel: ({ position, total, status, reviewUnitCount, kindCounts }) => t(
      'chat.workspaceReviewItemAccessibility',
      {
        position,
        total,
        status: statusLabels[status],
        units: t('chat.workspaceReviewUnitCount', { count: reviewUnitCount }),
        kinds: kindCounts.length > 0
          ? kindCounts.map(({ kind, count }) => t('chat.workspaceReviewKindCount', { kind: kindLabels[kind], count })).join(', ')
          : t('chat.workspaceReviewUnitCount', { count: reviewUnitCount }),
      },
    ),
    formatApproveHint: (position) => t('chat.workspaceReviewApproveHint', { position }),
    formatDismissHint: (position) => t('chat.workspaceReviewDismissHint', { position }),
    formatKindCount: (kind, count) => t('chat.workspaceReviewKindCount', { kind: kindLabels[kind], count }),
    formatPrivateMemoryDescription: (count) => t('chat.workspaceReviewPrivateDescription', { count }),
    formatConfirmationTitle: (request) => t(request.kind === 'approve-writeback'
      ? 'chat.workspaceReviewApproveConfirmTitle'
      : request.kind === 'dismiss-writeback'
        ? 'chat.workspaceReviewDismissConfirmTitle'
        : 'chat.workspaceReviewClearConfirmTitle'),
    formatConfirmationDescription: (request) => t(request.kind === 'approve-writeback'
      ? 'chat.workspaceReviewApproveConfirmDescription'
      : request.kind === 'dismiss-writeback'
        ? 'chat.workspaceReviewDismissConfirmDescription'
        : 'chat.workspaceReviewClearConfirmDescription'),
    statusLabels,
  }
}
