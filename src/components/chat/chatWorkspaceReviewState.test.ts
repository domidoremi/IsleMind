import { act, renderHook } from '@testing-library/react-native'
import type { TFunction } from 'i18next'

import type {
  ChatWorkspaceReviewLoadOutcome,
  ChatWorkspaceReviewProjection,
  ChatWorkspaceReviewRuntime,
} from '@/modules/workspaces'
import {
  bindChatWorkspaceReviewRuntime,
  releaseChatWorkspaceReviewRuntime,
} from '@/presentation/features/conversations/chatWorkspaceReviewCommand'
import { useChatWorkspaceReviewState } from './chatWorkspaceReviewState'

const t = ((key: string) => key) as TFunction
const runtime: jest.Mocked<ChatWorkspaceReviewRuntime> = {
  loadReview: jest.fn(),
  approvePendingWriteback: jest.fn(),
  dismissPendingWriteback: jest.fn(),
  clearPrivateMemory: jest.fn(),
}
const resolveRuntime = () => runtime
const projection: ChatWorkspaceReviewProjection = {
  schema: 'islemind.chat-workspace-review.v1',
  conversationId: 'chat', workspaceId: 'workspace', revision: 1,
  pendingWritebacks: [], pendingWritebacksTruncated: false,
  counts: {
    pendingWritebackCount: 0, pendingReviewUnitCount: 0, pendingSummaryCount: 0,
    pendingCharacterCount: 0, pendingLorebookCount: 0, pendingRelationshipMemoryCandidateCount: 0,
    pendingPrivateRelationshipMemoryCandidateCount: 0, pendingPersistablePrivateRelationshipMemoryCandidateCount: 0,
    pendingSceneCount: 0, existingRelationshipMemoryCount: 2, existingPrivateRelationshipMemoryCount: 2,
    totalPrivateRelationshipMemoryCount: 2,
  },
}

beforeEach(() => {
  jest.resetAllMocks()
  bindChatWorkspaceReviewRuntime(resolveRuntime)
})
afterEach(() => releaseChatWorkspaceReviewRuntime(resolveRuntime))

it('starts a reopened review without the previous counts or confirmation, even when loading fails', async () => {
  let finish!: (outcome: ChatWorkspaceReviewLoadOutcome) => void
  runtime.loadReview.mockResolvedValueOnce({ status: 'ready', projection })
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce({ status: 'ready', projection: { ...projection, revision: 2 } })
  runtime.clearPrivateMemory.mockResolvedValueOnce({
    status: 'confirmation_required', operation: 'clear_private_memory', projection,
    confirmation: { revision: 1, privateMemoryCount: 2 },
  })
  const { result } = await renderHook(() => useChatWorkspaceReviewState({ conversationId: 'chat', t }))
  await act(() => result.current.openReview())
  expect(result.current.sheetProps.projection?.privateMemoryCount).toBe(2)
  await act(() => result.current.sheetProps.onRequestConfirmation({ kind: 'clear-private-memory' }))
  expect(result.current.sheetProps.confirmation).toEqual({ kind: 'clear-private-memory' })
  await act(() => result.current.sheetProps.onClose())
  await act(() => result.current.openReview())
  expect(result.current.sheetProps).toMatchObject({
    open: true, loading: true, projection: null, confirmation: null, error: null,
  })
  await act(() => finish({ status: 'failed', reason: 'read failed' }))
  expect(result.current.sheetProps).toMatchObject({
    open: true, loading: false, projection: null, confirmation: null, error: 'chat.workspaceReviewErrorUnavailable',
  })
  await act(() => result.current.sheetProps.onRefresh())
  expect(result.current.sheetProps).toMatchObject({
    loading: false, error: null, projection: { privateMemoryCount: 2 }, confirmation: null,
  })
})
