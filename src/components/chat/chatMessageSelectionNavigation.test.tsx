import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import { Text } from 'react-native'
import { ExpoRoot, router, Stack } from 'expo-router'
import { getMockContext } from 'expo-router/testing-library'
import type { ConversationStorePersistencePort } from '@/modules/conversations'
import type { Conversation } from '@/types/chatContracts'
import {
  bindConversationStorePersistence,
  releaseConversationStorePersistence,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { useChatStore } from '@/store/chatStore'
import { IsleDialogProvider, useIsleDialog } from '@/components/ui/isle/Dialog'
import ConversationDeepLinkScreen from '../../../app/chat/[id]'

let mockDeleting: Promise<number> | undefined
let mockDialog: ReturnType<typeof useIsleDialog>

jest.mock('@/store/settingsStore', () => {
  const state = { settings: { hapticsEnabled: false }, providers: [] }
  return { useSettingsStore: Object.assign((selector: (value: typeof state) => unknown) => selector(state), { getState: () => state }) }
})
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const colors = require('@/theme/colors').getColors('light', 'minimal')
  return { colors, design: colors.design, canonicalThemeId: 'minimal', isDark: false }
} }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/hooks/useTransparencyPreference', () => ({ useTransparencyPreference: () => false }))
jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('moti', () => ({ MotiView: require('react-native').View, AnimatePresence: require('react').Fragment }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/presentation/app-shell/ThemeDetailFrame', () => ({ ThemeDetailFrame: ({ children }: any) => children }))
jest.mock('@/utils/lazyLoad', () => ({ createLazyComponent: () => () => null }))
jest.mock('./chatActiveWorkspaceLayoutState', () => ({ useChatActiveWorkspaceLayoutState: () => ({}) }))
jest.mock('./chatMessageListScrollState', () => ({ useChatMessageListScrollController: () => ({}) }))
jest.mock('@/presentation/layout/WorkspaceViewport', () => ({ useWorkspaceViewport: () => ({ width: 400, height: 800, fontScale: 1 }) }))
jest.mock('@/components/chat/ChatWorkspace', () => {
  const { useChatActiveWorkspaceControllers } = require('./chatActiveWorkspaceControllers')
  const { useIsleDialog } = require('@/components/ui/isle/Dialog')
  const { useChatStore } = require('@/store/chatStore')
  const { Pressable, Text } = require('react-native')
  return { ChatWorkspace: ({ active, conversation }: { active: boolean; conversation: Conversation }) => {
    const controllers = useChatActiveWorkspaceControllers({
      active, conversation, dialog: useIsleDialog(), onApplyStarter: jest.fn(),
      updateConversation: useChatStore.getState().updateConversation, modelAccessSettings: {},
    })
    const selection = controllers.messageSelectionController
    return <>
      <Text testID="selection-route-active">{String(active)}</Text>
      <Text testID="selected-message-count">{selection.selectedMessages.length}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Select first message"
        onPress={() => selection.startMessageMultiSelect(conversation.messages[0])}><Text>Select</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Delete selected messages"
        onPress={() => { mockDeleting = selection.deleteSelectedMessages() }}><Text>Delete selected</Text></Pressable>
    </>
  } }
})

function Layout() {
  return <IsleDialogProvider><CaptureDialog /><Stack screenOptions={{ animation: 'none', headerShown: false }} /></IsleDialogProvider>
}
function CaptureDialog() { mockDialog = useIsleDialog(); return null }

const routes = {
  _layout: Layout,
  index: () => <Text>History origin</Text>,
  settings: () => <Text>Settings destination</Text>,
  'chat/[id]': ConversationDeepLinkScreen,
}

function conversation(id: string): Conversation {
  return {
    id, title: `Synthetic ${id}`, providerId: 'synthetic', model: 'synthetic', systemPrompt: '',
    temperature: 0.7, maxTokens: 512, generationParameterOverrides: {}, createdAt: 1, updatedAt: 2,
    messages: [{ id: `${id}-message`, role: 'user', content: `Retained ${id} text`, timestamp: 1, status: 'done' }],
  }
}

it.each(['back', 'covered', 'changed conversation'] as const)(
  'retires a deletion confirmation when its actual conversation route is %s', async navigation => {
    const previous = useChatStore.getState()
    const source = conversation('source'), next = conversation('next')
    const original = JSON.stringify([source, next])
    const records = new Map([source, next].map(record => [record.id, record]))
    const saveRecord = jest.fn(async (record: Conversation) => { records.set(record.id, record) })
    const persistence: ConversationStorePersistencePort = {
      loadRecord: async id => records.get(id), saveRecord,
      loadHistoryPage: async () => ({ rows: [], hasMore: false }),
      deleteRecord: jest.fn(), replaceRecords: jest.fn(),
      readActiveSelection: async () => source.id, writeActiveSelection: jest.fn(),
    }
    bindConversationStorePersistence(persistence)
    useChatStore.setState({ conversations: [source, next], currentId: source.id, draftConversationIds: new Set() })
    mockDeleting = undefined
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      view = await render(<ExpoRoot context={getMockContext(routes)} location="/" />)
      await act(() => router.push('/chat/source'))
      expect(await view.findByTestId('selection-route-active')).toHaveTextContent(/^true$/)
      await fireEvent.press(view.getByRole('button', { name: 'Select first message' }))
      await fireEvent.press(view.getByRole('button', { name: 'Delete selected messages' }))
      expect(view.getByText('messageBubble.multiSelectDeleteTitle')).toBeVisible()
      const activateOldConfirmation = view.getByRole('button', { name: 'common.delete' }).props.onClick
      const deleting = mockDeleting!
      expect(saveRecord).not.toHaveBeenCalled()

      await act(() => {
        if (navigation === 'back') router.back()
        if (navigation === 'covered') router.push('/settings')
        if (navigation === 'changed conversation') router.setParams({ id: next.id })
      })
      if (navigation === 'back') expect(await view.findByText('History origin')).toBeVisible()
      if (navigation === 'covered') {
        expect(await view.findByText('Settings destination')).toBeVisible()
        expect(view.getByTestId('selection-route-active', { includeHiddenElements: true })).toHaveTextContent(/^false$/)
      }
      if (navigation === 'changed conversation') await waitFor(() => expect(useChatStore.getState().currentId).toBe(next.id))
      const staleDialogVisible = Boolean(view.queryByText('messageBubble.multiSelectDeleteTitle'))
      // A previously queued activation must not mutate the departed conversation or consume the next dialog.
      let unrelated!: Promise<boolean>
      await act(() => {
        unrelated = mockDialog.confirm({ title: 'Unrelated approval', confirmLabel: 'Approve unrelated' })
        activateOldConfirmation({ nativeEvent: {} })
      })
      const deleted = await deleting
      const state = JSON.stringify(useChatStore.getState().conversations)
      const persisted = JSON.stringify([...records.values()])
      expect({ staleDialogVisible, deleted, state, persisted, writes: saveRecord.mock.calls.length })
        .toEqual({ staleDialogVisible: false, deleted: 0, state: original, persisted: original, writes: 0 })
      expect(view.queryByText('messageBubble.multiSelectDeleted')).toBeNull()
      expect(view.getByText('Unrelated approval')).toBeVisible()
      await fireEvent.press(view.getByRole('button', { name: 'Approve unrelated' }))
      expect(await unrelated).toBe(true)

      if (navigation === 'back') await act(() => router.push('/chat/source'))
      if (navigation === 'covered') await act(() => router.back())
      if (navigation === 'changed conversation') await act(() => router.setParams({ id: source.id }))
      expect(await view.findByTestId('selection-route-active')).toHaveTextContent(/^true$/)
      await fireEvent.press(view.getByRole('button', { name: 'Select first message' }))
      await fireEvent.press(view.getByRole('button', { name: 'Delete selected messages' }))
      const currentDeletion = mockDeleting!
      await fireEvent.press(view.getByRole('button', { name: 'common.delete' }))
      expect(await currentDeletion).toBe(1)
      expect(useChatStore.getState().conversations.find(record => record.id === source.id)?.messages).toEqual([])
      expect(records.get(source.id)?.messages).toEqual([])
      expect(records.get(next.id)).toEqual(next)
      expect(saveRecord).toHaveBeenCalledTimes(1)
    } finally {
      await view?.unmount()
      await mockDeleting
      releaseConversationStorePersistence(persistence)
      useChatStore.setState(previous, true)
    }
  }, 15000,
)
