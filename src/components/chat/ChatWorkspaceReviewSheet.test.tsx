import { fireEvent, render, within } from '@testing-library/react-native'
import i18next from 'i18next'
import { Pressable } from 'react-native'
import {
  createChatWorkspaceReviewRuntime, normalizeTavernSnapshot, type ChatWorkspaceReviewRuntime, type TavernSnapshot,
} from '@/modules/workspaces'
import { bindChatWorkspaceReviewRuntime, releaseChatWorkspaceReviewRuntime } from '@/presentation/features/conversations/chatWorkspaceReviewCommand'
import { ChatWorkspaceReviewSheet } from './ChatWorkspaceReviewSheet'
import { useChatWorkspaceReviewState } from './chatWorkspaceReviewState'

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 24, bottom: 16 }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'off' }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({
  colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal',
}) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: { strong: 2 } }))

const i18n = i18next.createInstance()
let runtime: ChatWorkspaceReviewRuntime
const resolveRuntime = () => runtime
beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: require('@/i18n/resources/en.json') } } })
})
afterEach(() => releaseChatWorkspaceReviewRuntime(resolveRuntime))

function Review() {
  const review = useChatWorkspaceReviewState({ conversationId: 'chat', t: i18n.t })
  return <>
    <Pressable accessibilityLabel="Review" onPress={review.openReview} />
    <ChatWorkspaceReviewSheet {...review.sheetProps} />
  </>
}

async function setup(count: number, withMemoryOverflow = false) {
  let snapshot = normalizeTavernSnapshot({
    characters: [{ id: 'speaker', name: 'Speaker' }],
    relationshipMemories: withMemoryOverflow ? Array.from({ length: 47 }, (_, i) => ({
      id: 'saved-' + i, characterId: 'speaker', content: 'Saved ' + i, weight: 1,
    })) : [],
    pendingWritebacks: Array.from({ length: count }, (_, index) => ({
      id: 'pending-' + (count - index), updatedAt: count - index,
      ...(index === count - 1 ? { relationshipMemoryCandidates: [{
        id: 'private', characterId: 'speaker', kind: 'boundary', content: 'Private candidate',
        suggestedUserVisible: false, reason: 'Test', requiresUserConfirmation: true,
      }, ...(withMemoryOverflow ? [{ id: 'second', characterId: 'speaker', content: 'Second candidate' }] : [])] }
        : { summaryDraft: { id: 'summary-' + index, summary: 'Summary ' + index } }),
    })),
  }, 100)
  const original = snapshot
  let revision = 1
  runtime = createChatWorkspaceReviewRuntime({ now: () => 200, scopePort: {
    loadActiveScope: async conversationId => ({ status: 'ready', conversationId, workspaceId: 'workspace', repositoryRevision: revision, snapshot }),
    loadLinkedScope: jest.fn(),
    async compareAndSwap(input) {
      if (input.expectedRepositoryRevision !== revision) return { status: 'conflict' }
      snapshot = input.snapshot as TavernSnapshot
      return { status: 'applied', conversationId: input.conversationId, workspaceId: input.workspaceId, repositoryRevision: ++revision, snapshot }
    },
  } })
  bindChatWorkspaceReviewRuntime(resolveRuntime)
  const view = await render(<Review />)
  await fireEvent.press(view.getByLabelText('Review'))
  expect(view.getByText(count + ' pending')).toBeTruthy()
  // Give the native virtualized list a viewport and one measured row, then scroll to the oldest draft.
  const list = view.getByTestId('chat-workspace-review-list')
  const layout = { x: 0, y: 0, width: 350, height: 240 }
  await fireEvent(list, 'layout', { nativeEvent: { layout } })
  await fireEvent(view.getByTestId('chat-workspace-review-row-1'), 'layout', { nativeEvent: { layout: { ...layout, height: 120 } } })
  await fireEvent(list, 'contentSizeChange', 350, count * 120)
  await fireEvent.scroll(list, { nativeEvent: { contentOffset: { x: 0, y: (count - 2) * 120 },
    contentSize: { width: 350, height: count * 120 }, layoutMeasurement: layout } })
  const row = within(await view.findByTestId('chat-workspace-review-row-' + count))
  expect(row.getByText('Change set ' + count + ' of ' + count)).toBeTruthy()
  expect(row.getByLabelText(new RegExp('^Change set ' + count + ' of ' + count + ','))).toBeTruthy()
  expect(view.queryByText('Private candidate')).toBeNull()
  return { view, row, original, read: () => snapshot, changeRevision: () => { revision++ } }
}

it.each([24, 25])('dismisses only the oldest of %i pending changes after explicit confirmation', async count => {
  const { view, row, original, read } = await setup(count)
  await fireEvent.press(row.getByRole('button', { name: 'Dismiss' }))
  expect(view.getByText('Dismiss this change set?')).toBeTruthy()
  expect(read()).toBe(original)
  await fireEvent.press(view.getByRole('button', { name: 'Confirm' }))
  expect(view.getByText((count - 1) + ' pending')).toBeTruthy()
  expect(read().pendingWritebacks).toEqual(original.pendingWritebacks.slice(0, -1))
  expect(read().relationshipMemories).toHaveLength(0)
})

it('requires a fresh private-memory confirmation for change 48 even after scrolling', async () => {
  const { view, row, original, read, changeRevision } = await setup(48)
  await fireEvent.press(row.getByRole('button', { name: 'Approve' }))
  expect(view.getByText('Approve private changes?')).toBeTruthy()
  expect(read()).toBe(original)
  changeRevision()
  await fireEvent.press(view.getByRole('button', { name: 'Confirm' }))
  expect(view.getByText('Workspace state changed. Refresh to review the latest version.')).toBeTruthy()
  expect(read()).toBe(original)
  await fireEvent.press(view.getByRole('button', { name: 'Refresh' }))
  await fireEvent.press(row.getByRole('button', { name: 'Approve' }))
  await fireEvent.press(view.getByRole('button', { name: 'Confirm' }))
  expect(view.getByText('47 pending')).toBeTruthy()
  expect(read().pendingWritebacks).toEqual(original.pendingWritebacks.slice(0, 47))
  expect(read().relationshipMemories).toMatchObject([{ content: 'Private candidate', userVisible: false }])
})

it('keeps both candidates pending when only one memory fits and clears the private approval', async () => {
  const { view, row, original, read } = await setup(2, true)
  await fireEvent.press(row.getByRole('button', { name: 'Approve' }))
  expect(view.getByText('Approve private changes?')).toBeTruthy()
  await fireEvent.press(view.getByRole('button', { name: 'Confirm' }))
  expect(read()).toBe(original)
  expect(view.getByText(/Memory limit would be exceeded/)).toBeTruthy()
  expect(view.getByText('2 pending')).toBeTruthy()
  expect(view.queryByText('Private candidate')).toBeNull()
  await fireEvent.press(row.getByRole('button', { name: 'Approve' }))
  expect(view.getByText('Approve private changes?')).toBeTruthy()
})
