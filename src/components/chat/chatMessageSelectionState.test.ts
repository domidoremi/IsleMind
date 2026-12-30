import { createElement } from 'react'
import { act, fireEvent, render, renderHook } from '@testing-library/react-native'
import { Dimensions, Platform } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import * as FileSystem from 'expo-file-system/legacy'
import * as Sharing from 'expo-sharing'
import { router } from 'expo-router'
import { documentLibrary } from '@/bootstrap/documentLibrary'
import { DOCUMENT_BODY_LIMIT, SAVED_DOCUMENT_SCHEMA, type SavedDocument } from '@/modules/documents'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'
import { useDocumentLibraryViewState } from '@/presentation/features/documents/useDocumentLibraryViewState'
import type { Conversation, Message } from '@/types/chatContracts'
import type { ConversationStorePersistencePort } from '@/modules/conversations'
import {
  bindConversationStorePersistence,
  isConversationStoreRestorePending,
  loadConversationRecord,
  releaseConversationStorePersistence,
  withConversationStoreRestore,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { lockConversation } from '@/services/conversationLock'
import { useChatStore } from '@/store/chatStore'
import { writeClipboardText } from '@/platform/native/clipboard'
import * as BrowserFileDownload from '@/platform/native/browserFileDownload'
import { useChatMessageSelectionController } from './chatMessageSelectionState'
import { MessageMultiSelectBar } from './MessageMultiSelectBar'
import { ChatActiveControlsLayer } from './ChatActiveControlsLayer'

const mockEdit = jest.fn()
const mockUser = { id: 'user', role: 'user' as const, content: 'Draft', timestamp: 1, status: 'done' as const }
const mockConversation = { id: 'conversation', messages: [mockUser] } as Conversation
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: { getState: () => ({ settings: {}, providers: [] }) } }))
jest.mock('@/bootstrap/conversationAssistantDetachedWorkRegistry', () => ({ cancelAllConversationAssistantDetachedWork: jest.fn() }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => 'none' }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({
  colors: jest.requireActual('@/theme/colors').getColors('light', 'minimal'), isLiquidGlass: false,
}) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/components/ui/isle', () => ({ IslePressable: require('react-native').Pressable }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }))
jest.mock('@/bootstrap/documentLibrary', () => ({ documentLibrary: { create: jest.fn() } }))
jest.mock('expo-crypto', () => ({ randomUUID: () => 'synthetic-export' }))
jest.mock('expo-linking', () => ({ createURL: () => 'islemind://chat' }))
jest.mock('expo-sharing', () => ({ isAvailableAsync: jest.fn(), shareAsync: jest.fn() }))
jest.mock('expo-file-system/legacy', () => ({
  __esModule: true, cacheDirectory: 'file://export-cache/', EncodingType: { UTF8: 'utf8' },
  makeDirectoryAsync: jest.fn(), writeAsStringAsync: jest.fn(), deleteAsync: jest.fn(),
}))
jest.mock('./chatMessageDraftActions', () => ({
  ...jest.requireActual('./chatMessageDraftActions'),
  editUserChatMessageDraft: (...args: unknown[]) => mockEdit(...args),
}))

beforeEach(() => {
  jest.clearAllMocks()
  useChatStore.setState({ conversations: [mockConversation], draftConversationIds: new Set(), currentId: mockConversation.id })
})

async function duringPausedRestore(check: () => void | Promise<void>) {
  let finish!: () => void
  const waiting = new Promise<void>(resolve => { finish = resolve })
  let restoring: Promise<void> | undefined
  try {
    await act(() => { restoring = withConversationStoreRestore(() => waiting) })
    await check()
  } finally {
    await act(async () => { finish(); await restoring })
  }
}

describe('selection reconciliation with current messages', () => {
  const retained: Message = { ...mockUser, id: 'retained', content: 'Retained selection' }
  function optionsFor(conversation: Conversation) {
    return {
      conversation, dialog: { toast: jest.fn(), confirm: jest.fn() }, onApplyStarter: jest.fn(),
      safeStopMessage: jest.fn(), setActiveActionMessageId: jest.fn(), updateConversation: jest.fn(),
      t: (key: string) => key,
    } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  }

  describe('saving a selection to Documents', () => {
    const reply: Message = { ...retained, role: 'assistant', content: 'Selected answer' }
    const other: Message = { ...reply, id: 'stream', status: 'streaming', content: 'Unselected' }
    const saved: SavedDocument = { id: 'excerpt%2Fone', title: 'Excerpt', body: 'Text', schema: SAVED_DOCUMENT_SCHEMA,
      createdAt: 1, updatedAt: 1, revision: 'saved' }
    beforeEach(() => {
      jest.mocked(documentLibrary.create).mockReset()
      jest.mocked(router.push).mockReset()
    })
    const setup = async (first: Message = mockUser) => {
      const conversation = { ...mockConversation, messages: [first, reply, other] }
      const options = optionsFor(conversation)
      const confirm = jest.mocked(options.dialog.confirm)
      useChatStore.setState({ conversations: [conversation] })
      const view = await renderHook((props: typeof options) => useChatMessageSelectionController(props), { initialProps: options })
      await act(() => view.result.current.startMessageMultiSelect(reply))
      await act(() => view.result.current.toggleSelectedMessage(first))
      return { ...view, options, conversation, confirm }
    }

    it('accepts only one save in chat order through unrelated streaming updates', async () => {
      const { options, conversation, confirm, result, rerender } = await setup()
      let accept!: (value: boolean) => void
      confirm.mockReturnValue(new Promise(resolve => { accept = resolve }))
      jest.mocked(documentLibrary.create).mockResolvedValueOnce(saved)
      const save = result.current.saveSelectedMessagesDocument
      let first!: Promise<boolean>, duplicate!: Promise<boolean>
      await act(() => { first = save(); duplicate = save() })
      expect(await duplicate).toBe(false)
      expect(result.current.saveDocumentPending).toBe(true)
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(documentLibrary.create).not.toHaveBeenCalled()
      const current = { ...conversation, messages: [mockUser, reply, { ...other, content: 'Updated stream' }] }
      useChatStore.setState({ conversations: [current] })
      await rerender({ ...options, conversation: current })
      await act(async () => { accept(true); expect(await first).toBe(true) })
      expect(documentLibrary.create).toHaveBeenCalledTimes(1)
      expect(documentLibrary.create).toHaveBeenCalledWith({
        title: 'messageBubble.selectionDocumentTitle', body: expect.stringMatching(/Draft[\s\S]*Selected answer$/),
      })
      expect(router.push).toHaveBeenCalledWith({ pathname: '/documents/edit', params: { id: 'excerpt%252Fone' } })
      expect(result.current.multiSelectActive).toBe(false)
      expect(await save()).toBe(false)
      expect(useChatStore.getState().conversations[0]).toBe(current)
    })

    it.each(['cancel', 'removed', 'replaced', 'reordered', 'switched', 'reselected', 'language', 'restore'] as const)(
      'does not save when confirmation loses its original selection (%s)', async change => {
        const { options, conversation, confirm, result, rerender } = await setup()
        let accept!: (value: boolean) => void
        confirm.mockReturnValue(new Promise(resolve => { accept = resolve }))
        let saving!: Promise<boolean>
        await act(() => { saving = result.current.saveSelectedMessagesDocument() })
        expect(confirm).toHaveBeenCalledTimes(1)
        if (change === 'removed' || change === 'replaced' || change === 'reordered') {
          const messages = change === 'removed' ? [mockUser] : change === 'replaced' ? [mockUser, { ...reply }] : [reply, mockUser]
          // The store has changed but React has not received the new rows yet.
          useChatStore.setState({ conversations: [{ ...conversation, messages }] })
        }
        if (change === 'switched') useChatStore.setState({ currentId: 'elsewhere' })
        if (change === 'reselected') await act(() => result.current.startMessageMultiSelect(mockUser))
        if (change === 'language') await rerender({ ...options, language: 'ja' })
        if (change === 'restore') await duringPausedRestore(() => expect(confirm.mock.calls[0][0].signal?.aborted).toBe(true))
        await act(async () => { accept(change !== 'cancel'); expect(await saving).toBe(false) })
        expect(documentLibrary.create).not.toHaveBeenCalled()
        expect(router.push).not.toHaveBeenCalled()
        expect(options.dialog.toast).not.toHaveBeenCalled()
        if (change === 'cancel') expect(result.current.selectedMessages).toEqual([mockUser, reply])
      },
    )

    it('refuses an oversized excerpt rather than saving a truncated document', async () => {
      const { options, confirm, result } = await setup({ ...mockUser, content: 'a'.repeat(DOCUMENT_BODY_LIMIT) })
      await act(async () => { expect(await result.current.saveSelectedMessagesDocument()).toBe(false) })
      expect(confirm).not.toHaveBeenCalled()
      expect(options.dialog.toast).toHaveBeenCalledWith({ title: 'messageBubble.selectionDocumentTooLong', tone: 'amber' })
      expect(documentLibrary.create).not.toHaveBeenCalled()
      expect(result.current.selectedMessageIds.size).toBe(2)
    })

    it('retains the selection on a failed write and never repeats a save if navigation fails', async () => {
      const { options, confirm, result } = await setup()
      confirm.mockResolvedValue(true)
      jest.mocked(documentLibrary.create).mockRejectedValueOnce(new Error('write')).mockResolvedValueOnce(saved)
      await act(async () => { expect(await result.current.saveSelectedMessagesDocument()).toBe(false) })
      expect(options.dialog.toast).toHaveBeenCalledWith({ title: 'messageBubble.selectionDocumentSaveFailed', tone: 'amber' })
      expect(router.push).not.toHaveBeenCalled()
      expect(result.current.selectedMessages).toEqual([mockUser, reply])
      expect(result.current.saveDocumentPending).toBe(false)
      expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
      jest.mocked(router.push).mockImplementationOnce(() => { throw new Error('navigation') })
      await act(async () => { expect(await result.current.saveSelectedMessagesDocument()).toBe(true) })
      expect(result.current.multiSelectActive).toBe(false)
      expect(options.dialog.toast).toHaveBeenLastCalledWith({
        title: 'documents.saved', message: 'messageBubble.selectionDocumentOpenFailed', tone: 'amber',
      })
      expect(documentLibrary.create).toHaveBeenCalledTimes(2)
    })

    it('finishes an accepted write in the catalog without taking over the next screen', async () => {
      const { options, confirm, result, unmount } = await setup()
      confirm.mockResolvedValue(true)
      let finish!: (value: SavedDocument) => void
      jest.mocked(documentLibrary.create).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      let saving!: Promise<boolean>
      await act(() => { saving = result.current.saveSelectedMessagesDocument() })
      expect(documentLibrary.create).toHaveBeenCalledTimes(1)
      await unmount()
      expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
      finish({ ...saved, id: 'late' })
      expect(await saving).toBe(true)
      expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
      expect(router.push).not.toHaveBeenCalled()
      expect(options.dialog.toast).not.toHaveBeenCalled()
      const catalog = await renderHook(() => useDocumentLibraryViewState(documentLibrary))
      expect(catalog.result.current.documents[0]).toEqual({ id: 'late', title: 'Excerpt', createdAt: 1, updatedAt: 1 })
    })
  })

  it.each([false, true])('removes deleted selections and closes an empty toolbar (retain another: %s)', async retainAnother => {
    const conversation = { ...mockConversation, messages: [mockUser, retained] }
    const options = optionsFor(conversation)
    useChatStore.setState({ conversations: [conversation] })
    let controller!: ReturnType<typeof useChatMessageSelectionController>
    function Toolbar({ conversation: current }: { conversation: Conversation }) {
      controller = useChatMessageSelectionController({ ...options, conversation: current })
      return createElement(ChatActiveControlsLayer, { messageSelectionController: controller, composerBottomInset: 0, keyboardLift: 0 })
    }
    const view = await render(createElement(Toolbar, { conversation }))
    try {
      await act(() => controller.startMessageMultiSelect(mockUser))
      if (retainAnother) await act(() => controller.toggleSelectedMessage(retained))
      expect(view.getByRole('button', { name: 'common.copy' })).toBeTruthy()
      const current = { ...conversation, messages: [retained] }
      await act(() => useChatStore.setState({ conversations: [current] }))
      await view.rerender(createElement(Toolbar, { conversation: current }))
      expect(controller.selectedMessageIds).toEqual(new Set(retainAnother ? [retained.id] : []))
      expect(controller.selectedMessages).toEqual(retainAnother ? [retained] : [])
      expect(controller.multiSelectActive).toBe(retainAnother)
      expect(Boolean(view.queryByRole('button', { name: 'common.copy' }))).toBe(retainAnother)
      await act(() => useChatStore.setState({ conversations: [conversation] }))
      await view.rerender(createElement(Toolbar, { conversation }))
      expect(controller.selectedMessageIds.has(mockUser.id)).toBe(false)
    } finally { await view.unmount() }
  })

  it.each((['sending', 'streaming'] as const).flatMap(status =>
    [false, true].map(retainAnother => ({ status, retainAnother })),
  ))('removes a selection that becomes $status (retain another: $retainAnother)', async ({ status, retainAnother }) => {
    const changing: Message = { ...mockUser, role: status === 'sending' ? 'user' : 'assistant' }
    const conversation = { ...mockConversation, messages: [changing, retained] }
    const options = optionsFor(conversation)
    useChatStore.setState({ conversations: [conversation] })
    const view = await renderHook((props: typeof options) => useChatMessageSelectionController(props), { initialProps: options })
    try {
      await act(() => view.result.current.startMessageMultiSelect(changing))
      if (retainAnother) await act(() => view.result.current.toggleSelectedMessage(retained))
      const generating = { ...changing, status, content: 'Partial response' }
      const current = { ...conversation, messages: [generating, retained] }
      await act(() => useChatStore.setState({ conversations: [current] }))
      await view.rerender({ ...options, conversation: current })
      expect(view.result.current.selectedMessageIds).toEqual(new Set(retainAnother ? [retained.id] : []))
      expect(view.result.current.selectedMessages).toEqual(retainAnother ? [retained] : [])
      expect(view.result.current.multiSelectActive).toBe(retainAnother)
      await act(() => view.result.current.toggleSelectedMessage(generating))
      expect(view.result.current.selectedMessageIds.has(changing.id)).toBe(false)
      if (retainAnother) {
        jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
        expect(await view.result.current.copySelectedMessages()).toBe(true)
        const copied = jest.mocked(Clipboard.setStringAsync).mock.calls[0][0]
        expect(copied).toContain(retained.content)
        expect(copied).not.toContain(generating.content)
      }
      const completed = { ...generating, status: 'done' as const }
      const finished = { ...conversation, messages: [completed, retained] }
      await act(() => useChatStore.setState({ conversations: [finished] }))
      await view.rerender({ ...options, conversation: finished })
      expect(view.result.current.selectedMessageIds.has(changing.id)).toBe(false)
      await act(() => view.result.current.toggleSelectedMessage(completed))
      expect(view.result.current.selectedMessageIds.has(changing.id)).toBe(true)
    } finally { await view.unmount() }
  })

  it('keeps source consent valid while an unselected reply continues streaming', async () => {
    const platform = jest.replaceProperty(Platform, 'OS', 'android')
    let accept!: (accepted: boolean) => void
    const confirm = jest.fn((_options: { signal?: AbortSignal }) => new Promise<boolean>(resolve => { accept = resolve }))
    const selected: Message = { ...mockUser, citations: [{ id: 'source', type: 'knowledge', title: 'Selected source' }] }
    const unselected: Message = { ...retained, status: 'streaming', content: 'Partial unselected reply' }
    const conversation = { ...mockConversation, messages: [selected, unselected] }
    const options = { ...optionsFor(conversation), dialog: { toast: jest.fn(), confirm } }
    useChatStore.setState({ conversations: [conversation] })
    jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
    jest.mocked(Sharing.isAvailableAsync).mockResolvedValue(false)
    const view = await renderHook((props: typeof options) => useChatMessageSelectionController(props), { initialProps: options })
    let exporting: Promise<boolean> | undefined
    try {
      await act(() => view.result.current.startMessageMultiSelect(selected))
      await act(() => { exporting = view.result.current.exportSelectedMessages() })
      const signal = confirm.mock.calls[0][0].signal
      expect(signal?.aborted).toBe(false)
      const current = { ...conversation, messages: [selected, { ...unselected, content: 'More unselected text' }] }
      await act(() => useChatStore.setState({ conversations: [current] }))
      await view.rerender({ ...options, conversation: current })
      expect(signal?.aborted).toBe(false)
      confirm.mockResolvedValueOnce(false)
      expect(await view.result.current.exportSelectedMessages()).toBe(false)
      expect(confirm).toHaveBeenCalledTimes(1)
      await act(async () => { accept(true); expect(await exporting).toBe(true) })
      const copied = jest.mocked(Clipboard.setStringAsync).mock.calls[0][0]
      expect(copied).toContain(selected.content)
      expect(copied).toContain('Selected source')
      expect(copied).not.toContain('More unselected text')
    } finally {
      accept?.(false)
      await exporting
      await view.unmount()
      platform.restore()
    }
  })
})

describe('selected-message copy and export', () => {
  const secondMessage: Message = { ...mockUser, id: 'second', content: 'Second selection' }
  const createOptions = () => ({
    active: true, conversation: { ...mockConversation, messages: [mockUser, secondMessage] }, language: 'en',
    dialog: { toast: jest.fn(), confirm: jest.fn() }, onApplyStarter: jest.fn(), safeStopMessage: jest.fn(),
    setActiveActionMessageId: jest.fn(), updateConversation: jest.fn(), t: (key: string) => key,
  }) as unknown as Parameters<typeof useChatMessageSelectionController>[0]

  beforeEach(() => {
    jest.replaceProperty(Platform, 'OS', 'web')
    jest.mocked(Clipboard.setStringAsync).mockReset().mockResolvedValue(true)
    jest.spyOn(BrowserFileDownload, 'downloadBrowserTextFile').mockImplementation(() => { throw new Error('Download unavailable; testing clipboard fallback') })
  })
  afterEach(() => jest.restoreAllMocks())

  it.each([true, false])('keeps export busy through native file writing and sharing without copying (clipboard available: %s)', async copied => {
    jest.replaceProperty(Platform, 'OS', 'android')
    jest.mocked(Clipboard.setStringAsync).mockResolvedValue(copied)
    let finishWrite!: () => void, closeShare!: () => void
    jest.mocked(Sharing.isAvailableAsync).mockResolvedValue(true)
    jest.mocked(FileSystem.makeDirectoryAsync).mockResolvedValue(undefined)
    jest.mocked(FileSystem.writeAsStringAsync).mockResolvedValue(undefined)
      .mockReturnValueOnce(new Promise(resolve => { finishWrite = resolve }))
    jest.mocked(Sharing.shareAsync).mockResolvedValue(undefined)
      .mockReturnValueOnce(new Promise(resolve => { closeShare = resolve }))
    const options = createOptions()
    let controller!: ReturnType<typeof useChatMessageSelectionController>
    function Toolbar() {
      controller = useChatMessageSelectionController(options)
      return createElement(ChatActiveControlsLayer, { messageSelectionController: controller, composerBottomInset: 0, keyboardLift: 0 })
    }
    const view = await render(createElement(Toolbar))
    const exportButton = () => view.getByRole('button', { name: 'messageBubble.export' })
    try {
      await act(() => controller.startMessageMultiSelect(mockUser))
      const queuedExport = controller.exportSelectedMessages
      await fireEvent.press(exportButton())
      expect(FileSystem.writeAsStringAsync).toHaveBeenCalledTimes(1)
      expect(exportButton()).toBeDisabled()
      expect(exportButton().props.accessibilityState).toMatchObject({ disabled: true, busy: true })
      expect(await queuedExport()).toBe(false)
      for (const name of ['common.copy', 'common.delete', 'common.cancel']) expect(view.getByRole('button', { name })).toBeEnabled()
      await act(() => finishWrite())
      expect(Sharing.shareAsync).toHaveBeenCalledTimes(1)
      expect(exportButton()).toBeDisabled()
      await fireEvent.press(exportButton())
      expect(await queuedExport()).toBe(false)
      await act(() => closeShare())
      expect(exportButton()).toBeEnabled()
      expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
      expect(FileSystem.makeDirectoryAsync).toHaveBeenCalledTimes(1)
      expect(FileSystem.writeAsStringAsync).toHaveBeenCalledTimes(1)
      expect(Sharing.shareAsync).toHaveBeenCalledTimes(1)
      expect(options.dialog.toast).toHaveBeenCalledTimes(1)
      expect(options.dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'messageBubble.export', tone: 'mint' }))
      await fireEvent.press(exportButton())
      expect(Sharing.shareAsync).toHaveBeenCalledTimes(2)
    } finally {
      await act(() => { finishWrite(); closeShare() })
      await view.unmount()
    }
  })

  it('rejects same-turn exports and never unlocks a new selection when an earlier native copy finishes', async () => {
    jest.replaceProperty(Platform, 'OS', 'ios')
    let finishA!: (ok: boolean) => void, finishB!: (ok: boolean) => void
    jest.mocked(Clipboard.setStringAsync)
      .mockReturnValueOnce(new Promise(resolve => { finishA = resolve }))
      .mockReturnValueOnce(new Promise(resolve => { finishB = resolve }))
    jest.mocked(Sharing.isAvailableAsync).mockResolvedValue(false)
    const options = createOptions()
    const view = await renderHook(() => useChatMessageSelectionController(options))
    let first!: Promise<boolean>, second!: Promise<boolean>, duplicate!: Promise<boolean>
    try {
      await act(() => view.result.current.startMessageMultiSelect(mockUser))
      await act(() => {
        first = view.result.current.exportSelectedMessages()
        duplicate = view.result.current.exportSelectedMessages()
      })
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(await duplicate).toBe(false)
      await act(() => view.result.current.startMessageMultiSelect(secondMessage))
      await act(() => { second = view.result.current.exportSelectedMessages() })
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
      await act(async () => { finishA(true); expect(await first).toBe(false) })
      expect(await view.result.current.exportSelectedMessages()).toBe(false)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
      expect(options.dialog.toast).not.toHaveBeenCalled()
      await act(async () => { finishB(false); expect(await second).toBe(false) })
      await act(async () => { expect(await view.result.current.exportSelectedMessages()).toBe(true) })
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(3)
      expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith(expect.stringContaining(secondMessage.content))
    } finally {
      await act(async () => { finishA(false); finishB(false); await Promise.all([first, second, duplicate]) })
      await view.unmount()
    }
  })

  it.each((['selection', 'content', 'language'] as const).flatMap(change =>
    (['success', 'false', 'rejection'] as const).map(outcome => ({ change, outcome })),
  ))('silences a late $outcome after committed $change changes and rejects the saved callback', async ({ change, outcome }) => {
    let finish!: (copied: boolean) => void, fail!: (error: Error) => void
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise((resolve, reject) => { finish = resolve; fail = reject }))
    const options = createOptions()
    const view = await renderHook((props: typeof options) => useChatMessageSelectionController(props), { initialProps: options })
    let copying: Promise<boolean> | undefined
    try {
      await act(() => view.result.current.startMessageMultiSelect(mockUser))
      const savedCopy = view.result.current.copySelectedMessages
      copying = savedCopy()
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      if (change === 'selection') await act(() => view.result.current.startMessageMultiSelect(secondMessage))
      else await view.rerender(change === 'language' ? { ...options, language: 'ja' } : {
        ...options, conversation: { ...options.conversation, messages: [{ ...mockUser, content: 'Updated selected text' }, secondMessage] },
      })
      if (outcome === 'rejection') fail(new Error('Clipboard unavailable'))
      else finish(outcome === 'success')
      expect(await copying).toBe(false)
      expect(options.dialog.toast).not.toHaveBeenCalled()
      expect(await savedCopy()).toBe(false)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(await view.result.current.copySelectedMessages()).toBe(true)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
      expect(options.dialog.toast).toHaveBeenCalledTimes(1)
      expect(jest.mocked(Clipboard.setStringAsync).mock.calls[1][0]).toContain(
        change === 'selection' ? secondMessage.content : change === 'content' ? 'Updated selected text' : mockUser.content,
      )
    } finally {
      finish(true)
      await copying
      await view.unmount()
    }
  })

  it.each(['success', 'false', 'rejection'] as const)('silences a late Markdown export %s after a selection change', async outcome => {
    let finish!: (copied: boolean) => void, fail!: (error: Error) => void
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise((resolve, reject) => { finish = resolve; fail = reject }))
    const options = createOptions()
    const view = await renderHook(() => useChatMessageSelectionController(options))
    let exporting: Promise<boolean> | undefined
    try {
      await act(() => view.result.current.startMessageMultiSelect(mockUser))
      const oldExport = view.result.current.exportSelectedMessages
      await act(() => { exporting = oldExport() })
      await act(() => view.result.current.startMessageMultiSelect(secondMessage))
      await act(async () => { expect(await view.result.current.exportSelectedMessages()).toBe(false) })
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(options.dialog.toast).toHaveBeenLastCalledWith({ title: 'messageBubble.multiSelectExportFailed', tone: 'amber' })
      jest.mocked(options.dialog.toast).mockClear()
      if (outcome === 'rejection') fail(new Error('Clipboard unavailable'))
      else finish(outcome === 'success')
      expect(await exporting).toBe(false)
      expect(options.dialog.toast).not.toHaveBeenCalled()
      expect(await oldExport()).toBe(false)
      await act(async () => { expect(await view.result.current.exportSelectedMessages()).toBe(true) })
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
      expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith(expect.stringContaining(secondMessage.content))
      expect(options.dialog.toast).toHaveBeenCalledTimes(1)
    } finally {
      finish(true)
      await exporting
      await view.unmount()
    }
  })

  it.each(['copySelectedMessages', 'exportSelectedMessages'] as const)('keeps the pending %s receipt valid when only an unselected message changes', async action => {
    let finish!: (copied: boolean) => void
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const options = createOptions()
    const view = await renderHook((props: typeof options) => useChatMessageSelectionController(props), { initialProps: options })
    let copying: Promise<boolean> | undefined
    try {
      await act(() => view.result.current.startMessageMultiSelect(mockUser))
      const savedCopy = view.result.current[action]
      await act(() => { copying = savedCopy() })
      await view.rerender({ ...options, conversation: { ...options.conversation,
        messages: [mockUser, { ...secondMessage, content: 'Unselected response continues streaming' }],
      } })
      await act(async () => { finish(true); expect(await copying).toBe(true) })
      expect(options.dialog.toast).toHaveBeenCalledTimes(1)
      await act(async () => { expect(await savedCopy()).toBe(true) })
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
    } finally {
      finish(true)
      await copying
      await view.unmount()
    }
  })

  it('keeps the old A receipt invalid after switching A to B and back to A', async () => {
    let finish!: (copied: boolean) => void
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const options = createOptions()
    const view = await renderHook(() => useChatMessageSelectionController(options))
    let copying: Promise<boolean> | undefined
    try {
      await act(() => view.result.current.startMessageMultiSelect(mockUser))
      const savedCopy = view.result.current.copySelectedMessages
      copying = savedCopy()
      await act(() => view.result.current.startMessageMultiSelect(secondMessage))
      await act(() => view.result.current.startMessageMultiSelect(mockUser))
      finish(true)
      expect(await copying).toBe(false)
      expect(await savedCopy()).toBe(false)
      expect(options.dialog.toast).not.toHaveBeenCalled()
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(await view.result.current.copySelectedMessages()).toBe(true)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
    } finally {
      finish(true)
      await copying
      await view.unmount()
    }
  })

  it.each(['covered', 'changed conversation', 'unmounted'] as const)(
    'holds the write and silences the old receipt after the Web owner is %s', async departure => {
      let finish!: (copied: boolean) => void
      jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      const options = createOptions()
      const view = await renderHook((props: typeof options) => useChatMessageSelectionController(props), { initialProps: options })
      let copying: Promise<boolean> | undefined
      try {
        await act(() => view.result.current.startMessageMultiSelect(mockUser))
        const savedCopy = view.result.current.copySelectedMessages
        copying = savedCopy()
        if (departure === 'unmounted') await view.unmount()
        else {
          await view.rerender(departure === 'covered' ? { ...options, active: false } : {
            ...options, conversation: { ...options.conversation, id: 'next-conversation' },
          })
          await view.rerender(options)
          await act(() => view.result.current.startMessageMultiSelect(mockUser))
          expect(await view.result.current.copySelectedMessages()).toBe(false)
        }
        expect(await writeClipboardText('Other owner before the old write settles')).toBe(false)
        expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
        finish(true)
        expect(await copying).toBe(false)
        expect(await savedCopy()).toBe(false)
        expect(options.dialog.toast).not.toHaveBeenCalled()
        expect(await writeClipboardText('Other owner after the old write settles')).toBe(true)
        expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
      } finally {
        finish(true)
        await copying
        if (departure !== 'unmounted') await view.unmount()
      }
    },
  )

  it.each(['android', 'ios'] as const)('retains native copy feedback across selection changes on %s', async runtime => {
    jest.replaceProperty(Platform, 'OS', runtime)
    let finish!: (copied: boolean) => void
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const options = createOptions()
    const view = await renderHook(() => useChatMessageSelectionController(options))
    let copying: Promise<boolean> | undefined
    try {
      await act(() => view.result.current.startMessageMultiSelect(mockUser))
      const savedCopy = view.result.current.copySelectedMessages
      copying = savedCopy()
      await act(() => view.result.current.startMessageMultiSelect(secondMessage))
      expect(await savedCopy()).toBe(false)
      expect(await view.result.current.copySelectedMessages()).toBe(true)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
      finish(true)
      expect(await copying).toBe(true)
      expect(options.dialog.toast).toHaveBeenCalledTimes(2)
    } finally {
      finish(true)
      await copying
      await view.unmount()
    }
  })

  it.each([
    { width: 320, compact: true },
    { width: 380, compact: false },
  ])('keeps message-selection actions inside the toolbar at $width dp', async ({ width, compact }) => {
    const previous = Dimensions.get('window')
    await act(() => { Dimensions.set({ window: { ...previous, width, height: 568 } }) })
    const view = await render(createElement(MessageMultiSelectBar, {
      count: 3, bottomOffset: 0, onCancel: jest.fn(), onCopy: jest.fn(), onExport: jest.fn(), onDelete: jest.fn(),
    }))
    try {
      expect(view.getByLabelText('messageBubble.multiSelectToolbar').props.style).toMatchObject({
        flexDirection: compact ? 'column' : 'row',
        alignItems: compact ? 'stretch' : 'center',
      })
      expect(view.getByTestId('message-multi-select-actions').props.style)
        .toMatchObject(compact ? { width: '100%' } : { flex: 1 })
      for (const name of ['common.copy', 'messageBubble.export', 'common.delete', 'common.cancel']) {
        expect(view.getByRole('button', { name })).toBeTruthy()
      }
    } finally {
      await view.unmount()
      await act(() => { Dimensions.set({ window: previous }) })
    }
  })

  it('disables toolbar clipboard actions during a write, rejects queued callbacks, and enables a fresh selection afterward', async () => {
    let finish!: (copied: boolean) => void
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const options = createOptions(), onCancel = jest.fn(), onExport = jest.fn(), onDelete = jest.fn()
    let controller!: ReturnType<typeof useChatMessageSelectionController>
    let copying: Promise<boolean> | undefined
    function Toolbar() {
      controller = useChatMessageSelectionController(options)
      return createElement(MessageMultiSelectBar, {
        count: controller.selectedMessages.length, bottomOffset: 0, onCancel, onExport, onDelete,
        onCopy: () => { copying = controller.copySelectedMessages() },
      })
    }
    const view = await render(createElement(Toolbar))
    try {
      await act(() => controller.startMessageMultiSelect(mockUser))
      await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      const copy = view.getByRole('button', { name: 'common.copy' })
      expect(copy).toBeDisabled()
      expect(copy.props.accessibilityState).toMatchObject({ disabled: true, busy: true })
      await fireEvent.press(copy)
      await act(() => controller.startMessageMultiSelect(secondMessage))
      expect(await controller.copySelectedMessages()).toBe(false)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(options.dialog.toast).not.toHaveBeenCalled()
      const exportButton = view.getByRole('button', { name: 'messageBubble.export' })
      expect(exportButton).toBeDisabled()
      expect(exportButton.props.accessibilityState).toMatchObject({ disabled: true, busy: true })
      await fireEvent.press(exportButton)
      expect(onExport).not.toHaveBeenCalled()
      for (const name of ['common.delete', 'common.cancel']) {
        const button = view.getByRole('button', { name })
        expect(button).toBeEnabled()
        await fireEvent.press(button)
      }
      expect([onDelete.mock.calls.length, onCancel.mock.calls.length]).toEqual([1, 1])
      await act(async () => { finish(true); expect(await copying).toBe(false) })
      expect(options.dialog.toast).not.toHaveBeenCalled()
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(view.getByRole('button', { name: 'common.copy' })).toBeEnabled()
      expect(view.getByRole('button', { name: 'messageBubble.export' })).toBeEnabled()
      await fireEvent.press(view.getByRole('button', { name: 'messageBubble.export' }))
      expect(onExport).toHaveBeenCalledTimes(1)
      await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
      expect(await copying).toBe(true)
      expect(jest.mocked(Clipboard.setStringAsync).mock.calls[1][0]).toContain(secondMessage.content)
      expect(options.dialog.toast).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => { finish(true); await copying })
      await view.unmount()
    }
  })

  it('keeps new toolbar instances disabled until another owner settles, including across unmount', async () => {
    let finish!: (copied: boolean) => void
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const external = writeClipboardText('Pending document text')
    const onCopy = jest.fn(), onExport = jest.fn()
    const toolbar = createElement(MessageMultiSelectBar, {
      count: 1, bottomOffset: 0, onCopy, onCancel: jest.fn(), onExport, onDelete: jest.fn(),
    })
    let view = await render(toolbar)
    try {
      expect(view.getByRole('button', { name: 'common.copy' })).toBeDisabled()
      expect(view.getByRole('button', { name: 'messageBubble.export' })).toBeDisabled()
      await view.unmount()
      view = await render(toolbar)
      expect(view.getByRole('button', { name: 'common.copy' })).toBeDisabled()
      expect(view.getByRole('button', { name: 'messageBubble.export' })).toBeDisabled()
      await fireEvent.press(view.getByRole('button', { name: 'common.copy' }))
      await fireEvent.press(view.getByRole('button', { name: 'messageBubble.export' }))
      expect(onCopy).not.toHaveBeenCalled()
      expect(onExport).not.toHaveBeenCalled()
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      await act(async () => { finish(true); await external })
      expect(view.getByRole('button', { name: 'common.copy' })).toBeEnabled()
      expect(view.getByRole('button', { name: 'messageBubble.export' })).toBeEnabled()
    } finally {
      await act(async () => { finish(true); await external })
      await view.unmount()
    }
  })
})

it.each(['user', 'assistant'] as const)('inserts a well-formed long %s quote without changing the saved transcript', async role => {
  const prefix = '中'.repeat(5999)
  const body = `${prefix}\u{1F30A}tail`
  const message: Message = { ...mockUser, role, content: body, responseText: role === 'assistant' ? body : undefined }
  const conversation = { ...mockConversation, messages: [message] }
  const original = JSON.stringify(conversation)
  useChatStore.setState({ conversations: [conversation] })
  const onApplyStarter = jest.fn(), updateConversation = jest.fn(), safeStopMessage = jest.fn()
  const setActiveActionMessageId = jest.fn(), toast = jest.fn()
  const options = { conversation, onApplyStarter, updateConversation, safeStopMessage, setActiveActionMessageId,
    dialog: { toast }, t: (key: string) => key,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  const view = await renderHook(() => useChatMessageSelectionController(options))
  try {
    await act(() => view.result.current.startMessageMultiSelect(message))
    expect(view.result.current.selectedMessages).toEqual([message])
    await act(() => view.result.current.quoteMessage(message))
    expect(onApplyStarter).toHaveBeenCalledTimes(1)
    const [draft, attachments, restoreIfEmpty, insertedTitle] = onApplyStarter.mock.calls[0]
    const expected = `messageBubble.quoteDraftHeader\n> ${prefix}\n> \n> …\n\n`
    expect({ matches: draft === expected, length: draft.length, tail: draft.slice(-18), attachments, restoreIfEmpty })
      .toEqual({ matches: true, length: expected.length, tail: expected.slice(-18), attachments: undefined, restoreIfEmpty: true })
    expect(view.result.current.multiSelectActive).toBe(false)
    expect(view.result.current.selectedMessages).toEqual([])
    expect(setActiveActionMessageId).toHaveBeenLastCalledWith(null)
    expect(insertedTitle).toBe('messageBubble.quoteInserted')
    expect(toast).not.toHaveBeenCalled()
    expect(updateConversation).not.toHaveBeenCalled()
    expect(safeStopMessage).not.toHaveBeenCalled()
    expect(JSON.stringify(conversation)).toBe(original)
    expect(JSON.stringify(useChatStore.getState().conversations[0])).toBe(original)
  } finally { await view.unmount() }
})

it.each(['success', 'failure', 'unmounted', 'restored'] as const)('does not trim history before Stop or after an abandoned edit (%s)', async outcome => {
  let finish!: (success: boolean) => void
  const stopping = new Promise<boolean>(resolve => { finish = resolve })
  const options = {
    conversation: mockConversation, safeStopMessage: jest.fn(() => stopping),
    setActiveActionMessageId: jest.fn(), updateConversation: jest.fn(),
    dialog: { toast: jest.fn(), confirm: async () => true }, onApplyStarter: jest.fn(), t: (key: string) => key,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  const view = await renderHook(() => useChatMessageSelectionController(options))
  const editing = view.result.current.editUserMessage(mockUser)
  await Promise.resolve()
  expect(mockEdit).not.toHaveBeenCalled()
  if (outcome === 'unmounted') await view.unmount()
  if (outcome === 'restored') {
    await act(() => withConversationStoreRestore(async () => {
      useChatStore.setState({ conversations: [{ ...mockConversation, messages: [{ ...mockUser, content: 'Restored text' }] }] })
    }))
  }
  await act(async () => { finish(outcome !== 'failure'); await editing })
  expect(mockEdit).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 0)
  if (outcome === 'success') expect(mockEdit).toHaveBeenCalledWith(expect.objectContaining({ conversation: mockConversation, message: mockUser }))
})

it.each(['progress', 'restarted', 'earlier reply', 'new turn', 'lock'] as const)('checks edit consent before Stop, allowing only the same live reply (%s)', async change => {
  const reply: Message = { ...mockUser, id: 'live', role: 'assistant', content: 'Starting', timestamp: 2, status: 'streaming' }
  const conversation = { ...mockConversation, messages: [mockUser, reply] }
  useChatStore.setState({ conversations: [conversation] })
  const approval = Promise.withResolvers<boolean>()
  const safeStopMessage = jest.fn(async () => true)
  const onApplyStarter = jest.fn(), updateConversation = jest.fn()
  const dialog = { toast: jest.fn(), confirm: jest.fn(() => approval.promise) }
  const options = { conversation, safeStopMessage, onApplyStarter, updateConversation, dialog,
    setActiveActionMessageId: jest.fn(), t: (key: string) => key,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  let unlock: (() => void) | undefined
  mockEdit.mockImplementation(jest.requireActual<typeof import('./chatMessageDraftActions')>('./chatMessageDraftActions').editUserChatMessageDraft)
  jest.useFakeTimers()
  const view = await renderHook(() => useChatMessageSelectionController(options))
  const editing = view.result.current.editUserMessage(mockUser)
  try {
    expect(dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({ tone: 'danger',
      message: 'messageBubble.editConfirmHistory\nmessageBubble.editConfirmStop' }))
    expect(safeStopMessage).not.toHaveBeenCalled()
    const messages: Message[] = [mockUser, { ...reply, content: 'Updated' }]
    if (change === 'restarted') messages[1] = { ...reply, startedAt: 4 }
    if (change === 'earlier reply') {
      messages[1] = { ...reply, status: 'done' }
      messages.unshift({ ...reply, id: 'earlier', timestamp: 0 })
    }
    if (change === 'new turn') messages.push({ ...mockUser, id: 'new', timestamp: 3 })
    if (change === 'lock') unlock = lockConversation(conversation.id)
    await act(async () => {
      useChatStore.setState({ conversations: [{ ...conversation, messages }] })
      approval.resolve(true)
      await editing
    })
    await act(() => jest.runOnlyPendingTimers())
    const expected = change === 'progress' ? 1 : 0
    expect(safeStopMessage).toHaveBeenCalledTimes(expected)
    expect(updateConversation).toHaveBeenCalledTimes(expected)
    expect(onApplyStarter).toHaveBeenCalledTimes(expected)
  } finally {
    unlock?.()
    approval.resolve(false)
    await editing
    await view.unmount()
    mockEdit.mockReset()
    jest.useRealTimers()
  }
})

it.each([false, true])('uses the transcript at invocation for a retained edit while protecting later arrivals (new arrival during Stop: %s)', async newArrival => {
  jest.useFakeTimers()
  const reply: Message = { id: 'reply', role: 'assistant', content: 'Initial answer', timestamp: 2, status: 'done' }
  const initial = { ...mockConversation, messages: [mockUser, reply] }
  const latest = { ...initial, messages: [mockUser, { ...reply, content: 'Updated answer' },
    { ...mockUser, id: 'follow-up', content: 'New follow-up', timestamp: 3 }] }
  const original = JSON.stringify({ initial, latest })
  useChatStore.setState({ conversations: [initial] })
  let finishStop!: (success: boolean) => void
  const stopping = new Promise<boolean>(resolve => { finishStop = resolve })
  const safeStopMessage = jest.fn(() => stopping), onApplyStarter = jest.fn(), updateConversation = jest.fn()
  const options = { conversation: initial, safeStopMessage, onApplyStarter, updateConversation,
    dialog: { toast: jest.fn(), confirm: async () => true }, setActiveActionMessageId: jest.fn(), t: (key: string) => key,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  const { editUserChatMessageDraft } = jest.requireActual<typeof import('./chatMessageDraftActions')>('./chatMessageDraftActions')
  mockEdit.mockImplementation(editUserChatMessageDraft)
  const view = await renderHook((conversation: Conversation) => useChatMessageSelectionController({ ...options, conversation }), { initialProps: initial })
  let editing: Promise<void> | undefined
  try {
    const retainedEdit = view.result.current.editUserMessage
    await act(() => useChatStore.setState({ conversations: [latest] }))
    await view.rerender(latest)
    await act(() => { editing = retainedEdit(mockUser) })
    expect(safeStopMessage).toHaveBeenCalledTimes(1)
    expect(mockEdit).not.toHaveBeenCalled()
    if (newArrival) {
      const arriving = { ...latest, messages: [...latest.messages, { ...reply, id: 'new-arrival', content: 'Arrived during Stop', timestamp: 4 }] }
      await act(() => useChatStore.setState({ conversations: [arriving] }))
      await view.rerender(arriving)
    }
    await act(async () => { finishStop(true); await editing })
    await act(() => jest.runOnlyPendingTimers())
    expect(onApplyStarter).toHaveBeenCalledTimes(newArrival ? 0 : 1)
    expect(updateConversation).toHaveBeenCalledTimes(newArrival ? 0 : 1)
    if (!newArrival) {
      expect(onApplyStarter).toHaveBeenCalledWith(mockUser.content, undefined, false)
      expect(updateConversation).toHaveBeenCalledWith(initial.id, expect.objectContaining({ messages: [] }))
    }
    expect(view.result.current.rewindingMessageIds.size).toBe(0)
    expect(JSON.stringify({ initial, latest })).toBe(original)
  } finally {
    finishStop(false)
    await editing
    await view.unmount()
    mockEdit.mockReset()
    jest.useRealTimers()
  }
})

it.each([false, true])('settles the rewind animation without committing an outdated edit (restore: %s)', async restored => {
  jest.useFakeTimers()
  try {
    const { editUserChatMessageDraft } = jest.requireActual<typeof import('./chatMessageDraftActions')>('./chatMessageDraftActions')
    mockEdit.mockImplementationOnce(editUserChatMessageDraft)
    const dialog = { toast: jest.fn(), confirm: async () => true }
    const onApplyStarter = jest.fn()
    const updateConversation = jest.fn()
    const options = {
      conversation: mockConversation, safeStopMessage: async () => true,
      setActiveActionMessageId: jest.fn(), updateConversation, dialog, onApplyStarter, t: (key: string) => key,
    } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
    const view = await renderHook(() => useChatMessageSelectionController(options))
    await act(() => view.result.current.editUserMessage(mockUser))
    expect(view.result.current.rewindingMessageIds).toEqual(new Set([mockUser.id]))

    if (restored) await duringPausedRestore(() => {
      expect(view.result.current.rewindingMessageIds.size).toBe(0)
    })
    await act(() => jest.runOnlyPendingTimers())

    expect(view.result.current.rewindingMessageIds.size).toBe(0)
    if (restored) {
      expect(updateConversation).not.toHaveBeenCalled()
      expect(onApplyStarter).not.toHaveBeenCalled()
      expect(dialog.toast).not.toHaveBeenCalled()
    } else {
      expect(updateConversation).toHaveBeenCalledWith(mockConversation.id, { messages: [] })
      expect(onApplyStarter).toHaveBeenCalledWith(mockUser.content, undefined, false)
      expect(dialog.toast).toHaveBeenCalledWith({ title: 'messageBubble.editInserted', tone: 'mint' })
    }
  } finally {
    jest.useRealTimers()
  }
})

it.each(['deleted earlier', 'updated earlier', 'deleted target', 'updated target', 'new send', 'pending send', 'locked'] as const)(
  'preserves newer transcript changes during the rewind animation (%s)', async outcome => {
    const first: Message = { ...mockUser, id: 'first', content: 'Earlier question' }
    const earlier: Message = { ...mockUser, id: 'earlier', role: 'assistant', content: 'Earlier answer' }
    const reply: Message = { ...mockUser, id: 'reply', role: 'assistant', content: 'Reply to the edited turn' }
    const followUp: Message = { ...mockUser, id: 'follow-up', content: 'New question' }
    const conversation: Conversation = {
      ...mockConversation, title: 'Synthetic conversation', createdAt: 1, updatedAt: 2,
      messages: [first, earlier, mockUser, reply],
    }
    useChatStore.setState({ conversations: [conversation] })
    let stored = conversation
    const saveRecord = jest.fn(async (record: Conversation) => { stored = record })
    const persistence: ConversationStorePersistencePort = {
      loadHistoryPage: async () => ({ rows: [], hasMore: false }), loadRecord: async () => stored,
      saveRecord, deleteRecord: jest.fn(), replaceRecords: jest.fn(),
      readActiveSelection: async () => conversation.id, writeActiveSelection: jest.fn(),
    }
    const dialog = { toast: jest.fn(), confirm: async () => true }
    const onApplyStarter = jest.fn()
    const store = useChatStore.getState()
    const options = {
      conversation, safeStopMessage: async () => true, dialog, onApplyStarter,
      setActiveActionMessageId: jest.fn(), updateConversation: store.updateConversation, t: (key: string) => key,
    } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
    let unlock: (() => void) | undefined
    let finishWrite: (() => void) | undefined
    let sending: Promise<Conversation> | undefined

    jest.useFakeTimers()
    bindConversationStorePersistence(persistence)
    try {
      const { editUserChatMessageDraft } = jest.requireActual<typeof import('./chatMessageDraftActions')>('./chatMessageDraftActions')
      mockEdit.mockImplementationOnce(editUserChatMessageDraft)
      const view = await renderHook(() => useChatMessageSelectionController(options))
      await act(() => view.result.current.editUserMessage(mockUser))
      expect(view.result.current.rewindingMessageIds).toEqual(new Set(['user', 'reply']))
      expect(saveRecord).not.toHaveBeenCalled()

      let expectedHistory: Message[]
      switch (outcome) {
        case 'deleted earlier':
          store.removeMessages(conversation.id, new Set([earlier.id]))
          expectedHistory = [first]
          break
        case 'updated earlier': {
          const changed = { ...earlier, content: 'Updated earlier answer' }
          store.updateMessage(conversation.id, earlier.id, { content: changed.content })
          expectedHistory = [first, changed]
          break
        }
        case 'deleted target':
          store.removeMessages(conversation.id, new Set([mockUser.id]))
          expectedHistory = [first, earlier, reply]
          break
        case 'updated target': {
          const changed = { ...mockUser, content: 'A different draft' }
          store.updateMessage(conversation.id, mockUser.id, { content: changed.content })
          expectedHistory = [first, earlier, changed, reply]
          break
        }
        case 'new send':
          await store.commitUserMessage(conversation.id, followUp)
          expectedHistory = [first, earlier, mockUser, reply, followUp]
          break
        case 'pending send': {
          const waiting = new Promise<void>(resolve => { finishWrite = resolve })
          saveRecord.mockImplementationOnce(async record => { await waiting; stored = record })
          sending = store.commitUserMessage(conversation.id, followUp)
          expect(useChatStore.getState().conversations[0]?.messages).not.toContainEqual(followUp)
          expectedHistory = [first, earlier, mockUser, reply, followUp]
          break
        }
        case 'locked':
          unlock = lockConversation(conversation.id)
          expectedHistory = conversation.messages
          break
      }

      await act(() => jest.runOnlyPendingTimers())
      finishWrite?.()
      await sending

      const rows = (messages?: Message[]) => messages?.map(({ id, content }) => [id, content])
      expect(view.result.current.rewindingMessageIds.size).toBe(0)
      expect(rows(useChatStore.getState().conversations[0]?.messages)).toEqual(rows(expectedHistory))
      expect(rows((await loadConversationRecord(conversation.id))?.messages)).toEqual(rows(expectedHistory))
      if (outcome === 'deleted earlier' || outcome === 'updated earlier') {
        expect(onApplyStarter).toHaveBeenCalledWith(mockUser.content, undefined, false)
        expect(dialog.toast).toHaveBeenCalledWith({ title: 'messageBubble.editInserted', tone: 'mint' })
      } else {
        expect(onApplyStarter).not.toHaveBeenCalled()
        expect(dialog.toast).not.toHaveBeenCalled()
      }
    } finally {
      finishWrite?.()
      await sending
      unlock?.()
      releaseConversationStorePersistence(persistence)
      jest.useRealTimers()
    }
  },
)

it.each(['confirm', 'cancel', 'locked'] as const)('preserves live reply updates during multi-select deletion (%s)', async outcome => {
  const reply: Message = { id: 'reply', role: 'assistant', content: 'Partial reply', timestamp: 2, status: 'streaming' }
  const conversation = {
    ...mockConversation, title: 'Synthetic conversation', providerId: 'synthetic', model: 'synthetic',
    messages: [mockUser, reply], createdAt: 1, updatedAt: 2,
  }
  useChatStore.setState({ conversations: [conversation] })
  let stored: Conversation = conversation
  const saveRecord = jest.fn(async (record: Conversation) => { stored = record })
  const persistence: ConversationStorePersistencePort = {
    loadHistoryPage: async () => ({ rows: [], hasMore: false }), loadRecord: async () => stored,
    saveRecord, deleteRecord: jest.fn(), replaceRecords: jest.fn(),
    readActiveSelection: async () => conversation.id, writeActiveSelection: jest.fn(),
  }
  bindConversationStorePersistence(persistence)
  let confirm!: (accepted: boolean) => void
  const dialog = { toast: jest.fn(), confirm: jest.fn(() => new Promise<boolean>(resolve => { confirm = resolve })) }
  const options = {
    conversation, dialog, onApplyStarter: jest.fn(), safeStopMessage: jest.fn(), setActiveActionMessageId: jest.fn(),
    t: (key: string, values?: { count?: number }) => values?.count === undefined ? key : `${key}:${values.count}`,
    updateConversation: useChatStore.getState().updateConversation,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  let unlock: (() => void) | undefined
  try {
    const view = await renderHook(() => useChatMessageSelectionController(options))
    await act(() => view.result.current.startMessageMultiSelect(mockUser))
    expect(view.result.current.selectedMessages.map(message => message.id)).toEqual(['user'])
    const deleting = view.result.current.deleteSelectedMessages()
    expect(dialog.confirm).toHaveBeenCalledTimes(1)
    expect(saveRecord).not.toHaveBeenCalled()

    useChatStore.getState().updateMessage(conversation.id, reply.id, { content: 'Completed reply', status: 'done' })
    await useChatStore.getState().addMessage(conversation.id, { id: 'new', role: 'user', content: 'Follow-up', timestamp: 3, status: 'done' })
    const beforeDelete = await loadConversationRecord(conversation.id)
    saveRecord.mockClear()
    if (outcome === 'locked') unlock = lockConversation(conversation.id)
    await act(async () => {
      confirm(outcome !== 'cancel')
      expect(await deleting).toBe(outcome === 'confirm' ? 1 : 0)
    })

    const messages = useChatStore.getState().conversations[0].messages
    const expectedIds = outcome === 'confirm' ? ['reply', 'new'] : ['user', 'reply', 'new']
    expect(messages.map(message => message.id)).toEqual(expectedIds)
    expect(messages.find(message => message.id === reply.id)).toMatchObject({ content: 'Completed reply', status: 'done' })
    const afterDelete = await loadConversationRecord(conversation.id)
    expect(afterDelete?.messages.map(message => message.id)).toEqual(expectedIds)
    expect(afterDelete?.messages.find(message => message.id === reply.id)).toEqual(beforeDelete?.messages.find(message => message.id === reply.id))
    expect(saveRecord).toHaveBeenCalledTimes(outcome === 'confirm' ? 1 : 0)
    if (outcome === 'confirm') {
      expect(dialog.toast).toHaveBeenCalledWith(expect.objectContaining({ message: 'messageBubble.multiSelectDeletedMessage:1' }))
    } else if (outcome === 'locked') {
      expect(dialog.toast).toHaveBeenCalledTimes(1)
      expect(dialog.toast).toHaveBeenCalledWith({ title: 'messageBubble.multiSelectDeleteFailed', tone: 'amber' })
    } else {
      expect(dialog.toast).not.toHaveBeenCalled()
    }
  } finally {
    unlock?.()
    releaseConversationStorePersistence(persistence)
  }
})

it.each(['removed', 'replaced'] as const)('keeps the entire selection if one target is %s before the view refreshes', async change => {
  const second: Message = { ...mockUser, id: 'other', content: 'Other message' }
  const conversation = { ...mockConversation, messages: [mockUser, second] }
  const latest = { ...conversation, messages: change === 'removed' ? [mockUser] : [mockUser, { ...second, content: 'Updated message' }] }
  useChatStore.setState({ conversations: [conversation], draftConversationIds: new Set([conversation.id]) })
  let confirm!: (accepted: boolean) => void
  const dialog = { toast: jest.fn(), confirm: jest.fn(() => new Promise<boolean>(resolve => { confirm = resolve })) }
  const options = {
    conversation, dialog, onApplyStarter: jest.fn(), safeStopMessage: jest.fn(), setActiveActionMessageId: jest.fn(),
    t: (key: string) => key, updateConversation: useChatStore.getState().updateConversation,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  const view = await renderHook(() => useChatMessageSelectionController(options))
  try {
    await act(() => view.result.current.startMessageMultiSelect(mockUser))
    await act(() => view.result.current.toggleSelectedMessage(second))
    expect(view.result.current.selectedMessages).toEqual(conversation.messages)
    const deleting = view.result.current.deleteSelectedMessages()
    useChatStore.setState({ conversations: [latest] })
    await act(async () => { confirm(true); await deleting })
    expect(useChatStore.getState().conversations[0].messages).toEqual(latest.messages)
    expect(await deleting).toBe(0)
    expect(dialog.toast).not.toHaveBeenCalled()
  } finally {
    confirm?.(false)
    await view.unmount()
  }
})

it.each(['in progress', 'completed'] as const)('preserves replaced messages when an old deletion confirmation crosses a restore (%s)', async phase => {
  const conversation: Conversation = {
    ...mockConversation, title: 'Synthetic conversation', providerId: 'synthetic', model: 'synthetic',
    systemPrompt: '', temperature: 0.7, maxTokens: 512, generationParameterOverrides: {}, createdAt: 1, updatedAt: 2,
  }
  const replacement: Conversation = {
    ...conversation, title: 'Restored conversation', updatedAt: 3,
    messages: [{ ...mockUser, content: 'Restored text with the same message ID' }],
  }
  const original = JSON.stringify(replacement)
  useChatStore.setState({ conversations: [conversation], currentId: conversation.id })
  let stored = conversation
  const saveRecord = jest.fn(async (record: Conversation) => { stored = record })
  const persistence: ConversationStorePersistencePort = {
    loadHistoryPage: async () => ({ rows: [{ id: stored.id, title: stored.title, updatedAt: stored.updatedAt, preview: '' }], hasMore: false }),
    loadRecord: async () => stored, saveRecord, deleteRecord: jest.fn(),
    replaceRecords: async records => { stored = records[0] },
    readActiveSelection: async () => conversation.id, writeActiveSelection: jest.fn(),
  }
  let confirm!: (accepted: boolean) => void
  const dialog = { toast: jest.fn(), confirm: jest.fn(() => new Promise<boolean>(resolve => { confirm = resolve })) }
  const options = {
    conversation, dialog, onApplyStarter: jest.fn(), safeStopMessage: jest.fn(), setActiveActionMessageId: jest.fn(),
    t: (key: string) => key, updateConversation: useChatStore.getState().updateConversation,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  let finishRestore!: () => void
  let projectionReady!: () => void
  const waiting = new Promise<void>(resolve => { finishRestore = resolve })
  const ready = new Promise<void>(resolve => { projectionReady = resolve })
  let restoring: Promise<void> | undefined
  let deleting: Promise<number> | undefined
  bindConversationStorePersistence(persistence)
  const view = await renderHook(() => useChatMessageSelectionController(options))
  try {
    await act(() => view.result.current.startMessageMultiSelect(mockUser))
    deleting = view.result.current.deleteSelectedMessages()
    expect(dialog.confirm).toHaveBeenCalledTimes(1)
    expect(saveRecord).not.toHaveBeenCalled()

    await act(async () => {
      restoring = withConversationStoreRestore(async () => {
        await persistence.replaceRecords([replacement])
        await useChatStore.getState().load({ afterReplacement: true })
        projectionReady()
        await waiting
      })
      await ready
    })
    expect(useChatStore.getState().conversations[0]).toEqual(replacement)
    if (phase === 'completed') await act(async () => { finishRestore(); await restoring })

    await act(async () => {
      confirm(true)
      expect(await deleting).toBe(0)
    })
    expect(JSON.stringify(useChatStore.getState().conversations[0])).toBe(original)
    expect(JSON.stringify(await loadConversationRecord(conversation.id))).toBe(original)
    expect(saveRecord).not.toHaveBeenCalled()
    expect(dialog.toast).not.toHaveBeenCalled()
  } finally {
    confirm?.(false)
    await deleting
    await act(async () => { finishRestore(); await restoring })
    await view.unmount()
    releaseConversationStorePersistence(persistence)
  }
})

it('does not open a deletion confirmation while a conversation restore is active', async () => {
  const dialog = { toast: jest.fn(), confirm: jest.fn(async () => true) }
  const options = {
    conversation: mockConversation, dialog, onApplyStarter: jest.fn(), safeStopMessage: jest.fn(), setActiveActionMessageId: jest.fn(),
    t: (key: string) => key, updateConversation: useChatStore.getState().updateConversation,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  const original = JSON.stringify(useChatStore.getState().conversations)
  const view = await renderHook(() => useChatMessageSelectionController(options))
  try {
    await act(() => view.result.current.startMessageMultiSelect(mockUser))
    await duringPausedRestore(async () => {
      await act(async () => { expect(await view.result.current.deleteSelectedMessages()).toBe(0) })
    })
    expect(dialog.confirm).not.toHaveBeenCalled()
    expect(dialog.toast).not.toHaveBeenCalled()
    expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
  } finally { await view.unmount() }
})

it('keeps selection inactive while recovery is pending and resumes on the same page', async () => {
  const options = {
    conversation: mockConversation, setActiveActionMessageId: jest.fn(), onApplyStarter: jest.fn(),
    dialog: { toast: jest.fn(), confirm: jest.fn() }, t: (key: string) => key,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  const view = await renderHook(() => useChatMessageSelectionController(options))
  try {
    await act(() => withConversationStoreRestore(async ({ setPending }) => setPending(true)))
    const pending = view.result.current
    await act(() => pending.startMessageMultiSelect(mockUser))
    expect(view.result.current.selectedMessages).toHaveLength(0)
    expect(await pending.exportSelectedMessages()).toBe(false)
    expect(options.dialog.toast).not.toHaveBeenCalled()
    await act(() => withConversationStoreRestore(async ({ setPending }) => setPending(false)))
    await act(() => pending.toggleSelectedMessage(mockUser))
    expect(view.result.current.selectedMessages).toHaveLength(0)
    await act(() => view.result.current.startMessageMultiSelect(mockUser))
    expect(view.result.current.selectedMessages).toEqual([mockUser])
  } finally {
    await view.unmount()
    if (isConversationStoreRestorePending()) await withConversationStoreRestore(async ({ setPending }) => setPending(false))
  }
})

it.each(['covered', 'changed conversation', 'unmounted', 'restored', 'reselected'] as const)(
  'rejects a late deletion result and saved callback after its owner is %s', async departure => {
    let confirm!: (accepted: boolean) => void
    const dialog = { toast: jest.fn(), confirm: jest.fn(async (_options: { signal?: AbortSignal }) => false)
      .mockImplementationOnce(() => new Promise<boolean>(resolve => { confirm = resolve })) }
    const options = {
      active: true, conversation: mockConversation, dialog, onApplyStarter: jest.fn(), safeStopMessage: jest.fn(),
      setActiveActionMessageId: jest.fn(), updateConversation: useChatStore.getState().updateConversation, t: (key: string) => key,
    } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
    const view = await renderHook((props: typeof options) => useChatMessageSelectionController(props), { initialProps: options })
    const original = JSON.stringify(useChatStore.getState().conversations)
    let deleting: Promise<number> | undefined
    try {
      await act(() => view.result.current.startMessageMultiSelect(mockUser))
      const { deleteSelectedMessages: oldDelete, startMessageMultiSelect: oldSelect } = view.result.current
      deleting = oldDelete()
      const signal = dialog.confirm.mock.calls[0][0].signal as AbortSignal
      expect(signal.aborted).toBe(false)
      if (departure === 'unmounted') await view.unmount()
      else if (departure === 'reselected') {
        await act(() => view.result.current.clearMessageSelection())
        await act(() => view.result.current.startMessageMultiSelect(mockUser))
      } else if (departure === 'restored') {
        await duringPausedRestore(async () => {
          expect(signal.aborted).toBe(true)
          expect(view.result.current.selectedMessageIds.size).toBe(0)
          expect(view.result.current.multiSelectActive).toBe(false)
          await act(() => view.result.current.startMessageMultiSelect(mockUser))
          expect(view.result.current.selectedMessageIds.size).toBe(0)
        })
        await act(() => oldSelect(mockUser))
        expect(view.result.current.selectedMessageIds.size).toBe(0)
      } else {
        const changed = departure === 'covered'
          ? { ...options, active: false }
          : { ...options, conversation: { ...mockConversation, id: 'next' } }
        await view.rerender(changed)
        if (departure === 'covered') {
          expect(await view.result.current.deleteSelectedMessages()).toBe(0)
          expect(dialog.confirm).toHaveBeenCalledTimes(1)
        }
        await view.rerender(options)
      }
      expect(signal.aborted).toBe(true)
      expect(await oldDelete()).toBe(0)
      expect(dialog.confirm).toHaveBeenCalledTimes(1)
      // The owner check also rejects adapters that return true after cancellation.
      await act(async () => { confirm(true); expect(await deleting).toBe(0) })
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
      expect(dialog.toast).not.toHaveBeenCalled()
      if (departure === 'reselected') expect(view.result.current.selectedMessages).toEqual([mockUser])
      if (departure === 'restored') {
        await act(() => view.result.current.startMessageMultiSelect(mockUser))
        expect(view.result.current.selectedMessages).toEqual([mockUser])
      }
    } finally {
      confirm?.(false)
      await deleting
      if (departure !== 'unmounted') await view.unmount()
    }
  },
)

it('retires source consent when an earlier edit finishes stopping and clears the selection', async () => {
  const answer: Message = { ...mockUser, id: 'answer', role: 'assistant', content: 'Previous answer',
    citations: [{ id: 'source', type: 'knowledge', title: 'Synthetic source' }] }
  const conversation = { ...mockConversation, messages: [mockUser, answer] }
  useChatStore.setState({ conversations: [conversation] })
  let stop!: (ok: boolean) => void, confirm!: (ok: boolean) => void
  const waiting = new Promise<boolean>(resolve => { stop = resolve })
  const dialog = { toast: jest.fn(), confirm: jest.fn((_options: { signal?: AbortSignal }) => new Promise<boolean>(resolve => { confirm = resolve }))
    .mockResolvedValueOnce(true) }
  const options = {
    conversation, dialog, onApplyStarter: jest.fn(), safeStopMessage: () => waiting,
    setActiveActionMessageId: jest.fn(), updateConversation: jest.fn(), t: (key: string) => key,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  mockEdit.mockImplementationOnce(jest.requireActual<typeof import('./chatMessageDraftActions')>('./chatMessageDraftActions').editUserChatMessageDraft)
  jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
  jest.useFakeTimers()
  const view = await renderHook(() => useChatMessageSelectionController(options))
  const editing = view.result.current.editUserMessage(mockUser)
  let exporting: Promise<boolean> | undefined
  try {
    expect(dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'messageBubble.editConfirmTitle' }))
    dialog.confirm.mockClear()
    await act(() => view.result.current.startMessageMultiSelect(answer))
    const oldExport = view.result.current.exportSelectedMessages
    await act(() => { exporting = oldExport() })
    expect(dialog.confirm).toHaveBeenCalledTimes(1)
    const signal = dialog.confirm.mock.calls[0][0].signal
    await act(async () => { stop(true); await editing })
    expect(view.result.current.selectedMessages).toHaveLength(0)
    confirm(true)
    expect(await exporting).toBe(false)
    expect(signal?.aborted).toBe(true)
    expect(await oldExport()).toBe(false)
    expect(dialog.confirm).toHaveBeenCalledTimes(1)
    expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
    expect(Sharing.isAvailableAsync).not.toHaveBeenCalled()
    expect(dialog.toast).not.toHaveBeenCalled()
  } finally {
    stop(false)
    confirm?.(false)
    await editing
    await exporting
    await view.unmount()
    jest.useRealTimers()
  }
})

it.each(['covered', 'changed conversation', 'unmounted', 'restored'] as const)(
  'rejects late export consent and a saved callback after its owner is %s', async departure => {
    let confirm!: (accepted: boolean) => void
    const dialog = { toast: jest.fn(), confirm: jest.fn(async (_options: { signal?: AbortSignal }) => false)
      .mockImplementationOnce(() => new Promise<boolean>(resolve => { confirm = resolve })) }
    const message = { ...mockUser, citations: [{ id: 'source', type: 'knowledge' as const, title: 'Synthetic source' }] }
    const conversation = { ...mockConversation, messages: [message] }
    useChatStore.setState({ conversations: [conversation] })
    const options = {
      active: true, conversation, dialog, onApplyStarter: jest.fn(), safeStopMessage: jest.fn(),
      setActiveActionMessageId: jest.fn(), updateConversation: useChatStore.getState().updateConversation, t: (key: string) => key,
    } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
    const view = await renderHook((props: typeof options) => useChatMessageSelectionController(props), { initialProps: options })
    const original = JSON.stringify(useChatStore.getState().conversations)
    let exporting: Promise<boolean> | undefined
    try {
      await act(() => view.result.current.startMessageMultiSelect(message))
      const { exportSelectedMessages: oldExport, toggleSelectedMessage: oldToggle } = view.result.current
      await act(() => { exporting = oldExport() })
      const signal = dialog.confirm.mock.calls[0][0].signal as AbortSignal
      expect(signal.aborted).toBe(false)
      if (departure === 'unmounted') await view.unmount()
      else if (departure === 'restored') {
        await duringPausedRestore(() => {
          expect(signal.aborted).toBe(true)
          expect(view.result.current.selectedMessageIds.size).toBe(0)
        })
        await act(() => oldToggle(message))
        expect(view.result.current.selectedMessageIds.size).toBe(0)
      } else {
        const changed = departure === 'covered'
          ? { ...options, active: false }
          : { ...options, conversation: { ...conversation, id: 'next' } }
        await view.rerender(changed)
        if (departure === 'covered') {
          expect(await view.result.current.exportSelectedMessages()).toBe(false)
          expect(dialog.confirm).toHaveBeenCalledTimes(1)
        }
        await view.rerender(options)
      }
      expect(signal.aborted).toBe(true)
      expect(await oldExport()).toBe(false)
      expect(dialog.confirm).toHaveBeenCalledTimes(1)
      await act(async () => { confirm(true); expect(await exporting).toBe(false) })
      expect(dialog.toast).not.toHaveBeenCalled()
      expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
      expect(Sharing.isAvailableAsync).not.toHaveBeenCalled()
      expect(FileSystem.makeDirectoryAsync).not.toHaveBeenCalled()
      expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
      expect(Sharing.shareAsync).not.toHaveBeenCalled()
      expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
    } finally {
      confirm?.(false)
      await exporting
      if (departure !== 'unmounted') await view.unmount()
    }
  },
)

it.each((['messages', 'link'] as const).flatMap(action =>
  (['covered', 'changed conversation', 'unmounted'] as const).map(departure => ({ action, departure })),
))('rejects a saved copy $action callback after $departure, including after returning', async ({ action, departure }) => {
  jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
  const dialog = { toast: jest.fn(), confirm: jest.fn() }
  const options = {
    active: true, conversation: mockConversation, dialog, onApplyStarter: jest.fn(), safeStopMessage: jest.fn(),
    setActiveActionMessageId: jest.fn(), updateConversation: jest.fn(), t: (key: string) => key,
  } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
  const view = await renderHook((props: typeof options) => useChatMessageSelectionController(props), { initialProps: options })
  const original = JSON.stringify(useChatStore.getState().conversations)
  try {
    await act(() => view.result.current.startMessageMultiSelect(mockUser))
    const oldCopy = action === 'messages' ? view.result.current.copySelectedMessages : view.result.current.copyConversationLink
    if (departure === 'unmounted') await view.unmount()
    else {
      await view.rerender(departure === 'covered' ? { ...options, active: false } : { ...options, conversation: { ...mockConversation, id: 'next' } })
      if (departure === 'covered') {
        await (action === 'messages' ? view.result.current.copySelectedMessages() : view.result.current.copyConversationLink())
        expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
      }
      await view.rerender(options)
    }
    await oldCopy()
    expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
    expect(dialog.toast).not.toHaveBeenCalled()
    expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
    expect(options.updateConversation).not.toHaveBeenCalled()
    expect(options.onApplyStarter).not.toHaveBeenCalled()
    if (departure !== 'unmounted') {
      await act(() => view.result.current.startMessageMultiSelect(mockUser))
      await act(async () => { await (action === 'messages' ? view.result.current.copySelectedMessages() : view.result.current.copyConversationLink()) })
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(dialog.toast).toHaveBeenCalledTimes(1)
    }
  } finally {
    if (departure !== 'unmounted') await view.unmount()
  }
})

it.each((['covered', 'changed conversation', 'unmounted'] as const).flatMap(departure =>
  (['rewinding', 'waiting for stop'] as const).map(phase => ({ departure, phase })),
))(
  'abandons an edit $phase and rejects its saved callback after $departure', async ({ departure, phase }) => {
    let finishStop!: () => void
    const stopping = new Promise<boolean>(resolve => { finishStop = () => resolve(true) })
    const safeStopMessage = jest.fn(() => phase === 'rewinding' ? Promise.resolve(true) : stopping)
    const dialog = { toast: jest.fn(), confirm: async () => true }, onApplyStarter = jest.fn(), updateConversation = jest.fn()
    const options = {
      active: true, conversation: mockConversation, dialog, onApplyStarter, safeStopMessage,
      setActiveActionMessageId: jest.fn(), updateConversation, t: (key: string) => key,
    } as unknown as Parameters<typeof useChatMessageSelectionController>[0]
    const original = JSON.stringify(useChatStore.getState().conversations)
    const { editUserChatMessageDraft } = jest.requireActual<typeof import('./chatMessageDraftActions')>('./chatMessageDraftActions')
    mockEdit.mockImplementation(editUserChatMessageDraft)
    jest.useFakeTimers()
    const view = await renderHook((props: typeof options) => useChatMessageSelectionController(props), { initialProps: options })
    let editing: Promise<void> | undefined, staleEdit: Promise<void> | undefined, hiddenEdit: Promise<void> | undefined
    try {
      const oldEdit = view.result.current.editUserMessage
      await act(() => { editing = oldEdit(mockUser) })
      if (phase === 'rewinding') {
        await editing
        expect(view.result.current.rewindingMessageIds).toEqual(new Set([mockUser.id]))
      } else expect(mockEdit).not.toHaveBeenCalled()

      if (departure === 'unmounted') await view.unmount()
      else {
        await view.rerender(departure === 'covered'
          ? { ...options, active: false }
          : { ...options, conversation: { ...mockConversation, id: 'next' } })
        if (departure === 'covered') hiddenEdit = view.result.current.editUserMessage(mockUser)
        await view.rerender(options)
      }
      staleEdit = oldEdit(mockUser)
      expect(safeStopMessage).toHaveBeenCalledTimes(1)
      await act(async () => { finishStop(); await Promise.all([editing, staleEdit, hiddenEdit]) })
      await act(() => jest.runOnlyPendingTimers())
      expect(mockEdit).toHaveBeenCalledTimes(phase === 'rewinding' ? 1 : 0)
      expect(onApplyStarter).not.toHaveBeenCalled()
      expect(updateConversation).not.toHaveBeenCalled()
      expect(dialog.toast).not.toHaveBeenCalled()
      expect(JSON.stringify(useChatStore.getState().conversations)).toBe(original)
      if (departure !== 'unmounted') expect(view.result.current.rewindingMessageIds.size).toBe(0)
    } finally {
      finishStop()
      await Promise.all([editing, staleEdit, hiddenEdit])
      if (departure !== 'unmounted') await view.unmount()
      mockEdit.mockReset()
      jest.useRealTimers()
    }
  },
)
