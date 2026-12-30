import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import * as Clipboard from 'expo-clipboard'
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRef, useEffect, useImperativeHandle, useLayoutEffect, type ComponentProps, type Ref } from 'react'
import { useTranslation } from 'react-i18next'
import { AppState, Platform, TextInput, View, type AppStateStatus } from 'react-native'
import { SafeAreaInsetsContext } from 'react-native-safe-area-context'

import { APPLICATION_DATA_STORAGE_KEYS, createApplicationDataRecordRuntime } from '@/bootstrap/applicationDataRecordRuntime'
import { prepareConversationTextAttachments } from '@/bootstrap/conversationTextAttachments'
import {
  CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH,
  CONVERSATION_TEXT_ATTACHMENT_COUNT_LIMIT,
  CONVERSATION_COMPOSER_DRAFT_SCHEMA,
  captureConversationTextAttachments,
  createConversationComposerDraftPersistence,
  createSqliteConversationRepository,
  sanitizeAttachmentsForPersistence,
  type ConversationComposerDraftEnvelope,
} from '@/modules/conversations'
import { createSqliteDocumentRepository, readSavedDocumentAttachment, type DocumentRepository } from '@/modules/documents'
import { isWebClipboardWritePending, writeClipboardText } from '@/platform/native/clipboard'
import { restoreAccessibilityFocus } from '@/platform/native/restoreAccessibilityFocus'
import { createAsyncStorageApplicationRecordStorage, type SqliteDatabase, type SqliteExecutor, type SqliteValue } from '@/platform/storage'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'
import { resolveChatMultimodalPolicy } from '@/presentation/features/chat/chatMultimodalPolicy'
import {
  appendToConversationComposerDraft,
  bindConversationComposerDraftPersistence,
  notifyConversationComposerDraftReset,
  releaseConversationComposerDraftPersistence,
  resetConversationComposerDrafts,
  retainConversationDraftRecovery,
} from '@/presentation/features/conversations/conversationComposerDraftCommand'
import { createConversationMessageController, type ConversationMessageInput } from '@/presentation/features/conversations/conversationMessageController'
import { bindConversationMessageRuntime, captureConversationMessageAttachments, releaseConversationMessageRuntime, type ConversationMessageRuntime } from '@/presentation/features/conversations/conversationMessageRuntimeBinding'
import { CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR, notifyConversationEditorInvalidation, withConversationStoreRestore } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { pickDocument, pickImage, takePhoto } from '@/services/attachment'
import type { transcribeLocalAudio } from '@/services/speech'
import { useChatStore } from '@/store/chatStore'
import type { Attachment, Conversation } from '@/types/chatContracts'

import { Composer } from './Composer'
import { StreamingIntentSheet } from './StreamingIntentSheet'
import { ChatContextDraftProvider, useReadChatContextDraft } from './chatContextDraft'
import { buildChatMessageEditPlan } from './chatMessageEditState'
import { useChatMessageSelectionController } from './chatMessageSelectionState'
import { cancelPendingStreamingMessage, sendActiveChatMessage, useChatStreamingSubmitActions, usePendingStreamingMessageDispatch } from './chatStreamingIntentActions'
import type { ComposerExternalSubmission } from './composerDraftState'
import { ChatWorkspaceDraftContext, useChatWorkspaceDraftSession } from './useChatWorkspaceDraftSession'
import { COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS } from './useComposerDraftPersistence'

const mockToast = jest.fn()
const mockConfirm = jest.fn<Promise<boolean>, []>()
const mockGetDocument = jest.fn<ReturnType<DocumentRepository['get']>, Parameters<DocumentRepository['get']>>()
const mockListDocuments = jest.fn<ReturnType<DocumentRepository['list']>, Parameters<DocumentRepository['list']>>()
let mockUseActualSavedDocumentPicker = false
let mockTranslateAttachmentNames = false
let mockUseActualVoiceInput = false
const mockIdleVoiceInput = { state: { phase: 'idle' as const }, isActive: () => false, cancel: async () => {} }
const mockVoiceRecorder = {}
const mockTranscribeLocalAudio = jest.fn<ReturnType<typeof transcribeLocalAudio>, Parameters<typeof transcribeLocalAudio>>()
jest.mock('@/bootstrap/documentLibrary', () => ({ documentLibrary: {
  get: (...args: Parameters<DocumentRepository['get']>) => mockGetDocument(...args),
  list: (...args: Parameters<DocumentRepository['list']>) => mockListDocuments(...args),
} }))
jest.mock('@/i18n/service', () => ({ ...jest.requireActual('@/i18n/service'), st: (key: string) => key }))
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, params?: { name?: string }) => mockTranslateAttachmentNames && key === 'chat.removeAttachment'
    ? `Remove attachment ${params?.name}` : key,
  i18n: { language: 'en' },
}) }))
jest.mock('@/hooks/useAppTheme', () => {
  const colors = jest.requireActual<typeof import('@/theme/colors')>('@/theme/colors').getColors('light', 'minimal')
  return { useAppTheme: () => ({ colors, canonicalThemeId: 'minimal' }) }
})
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, View } = require('react-native')
  return {
    IsleButton: ({ label, onPress, disabled }: { label: string; onPress: () => void; disabled?: boolean }) =>
      <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}><Text>{label}</Text></Pressable>,
    IslePressable: Pressable,
    IsleSheet: View,
    ISLE_MIN_TOUCH_TARGET: 44,
    useIsleDialog: () => ({ toast: mockToast, confirm: mockConfirm }),
  }
})
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/ProviderBrandIcon', () => ({ ProviderBrandIcon: () => null }))
jest.mock('@/components/ui/HighFrameSpinner', () => ({ HighFrameSpinner: () => null }))
jest.mock('./theme-surfaces/ChatThemeSurfaces', () => ({ ChatComposerThemeSurface: require('react-native').View }))
jest.mock('@/services/attachment', () => ({
  classifyAttachmentPickerFailure: jest.requireActual<typeof import('@/services/attachment')>('@/services/attachment').classifyAttachmentPickerFailure,
  pickDocument: jest.fn(), pickImage: jest.fn(), takePhoto: jest.fn(),
}))
jest.mock('@/services/speech', () => ({
  useLocalAudioRecorder: () => ({ recorder: mockVoiceRecorder, durationMillis: 0 }),
  getAudioRecordingAvailability: () => 'available',
  requestMicrophonePermission: async () => ({ granted: true }),
  startLocalAudioRecording: async () => {},
  cancelLocalAudioRecording: async () => {},
  stopLocalAudioRecording: async () => 'file:///draft-reset-recording.m4a',
  transcribeLocalAudio: (...args: Parameters<typeof transcribeLocalAudio>) => mockTranscribeLocalAudio(...args),
  deleteLocalAudioRecording: async () => {},
}))
jest.mock('./useComposerVoiceInput', () => ({
  useComposerVoiceInput: (options: Parameters<typeof import('./useComposerVoiceInput').useComposerVoiceInput>[0]) => mockUseActualVoiceInput
    ? jest.requireActual<typeof import('./useComposerVoiceInput')>('./useComposerVoiceInput').useComposerVoiceInput(options)
    : mockIdleVoiceInput,
}))
jest.mock('./CodeWorkspaceSheet', () => {
  const { Pressable } = require('react-native')
  return { CodeWorkspaceSheet: ({ onInsertPath }: { onInsertPath: (path: string) => void }) =>
    <Pressable accessibilityRole="button" accessibilityLabel="Insert workspace path" onPress={() => onInsertPath('workspace/qa.txt')} /> }
})
jest.mock('@/platform/native/restoreAccessibilityFocus', () => ({ restoreAccessibilityFocus: jest.fn() }))
jest.mock('./SavedDocumentPicker', () => {
  const native = require('react-native') as typeof import('react-native')
  const { Pressable } = native
  // Resolve RN's lazy picker imports in suite setup, outside the first pending-selection race.
  void native.Modal
  void native.KeyboardAvoidingView
  const { SavedDocumentPicker: ActualSavedDocumentPicker } = jest.requireActual<typeof import('./SavedDocumentPicker')>('./SavedDocumentPicker')
  return {
    SavedDocumentPicker: (props: Parameters<typeof import('./SavedDocumentPicker')['SavedDocumentPicker']>[0]) => {
      const { onSelect } = props
      if (mockUseActualSavedDocumentPicker || !onSelect) return <ActualSavedDocumentPicker {...props} />
      return <>
        <Pressable accessibilityRole="button" accessibilityLabel="Close picker" onPress={props.onClose} />
        <Pressable accessibilityRole="button" accessibilityLabel="Add saved note" onPress={() => onSelect({
          id: 'saved-document:note', savedDocumentId: 'note', type: 'text', name: 'Saved note.txt', uri: '', mimeType: 'text/plain', size: 0,
        })} />
      </>
    },
  }
})

it('hides slash actions and results when the palette is turned off while keeping references available', async () => {
  const command = { id: 'search', label: 'Search', run: jest.fn() }
  const composer = (enabled: boolean) => <Composer onSend={jest.fn()} utilitiesOpen commands={enabled ? [command] : []}
    references={[{ id: 'notes', type: 'knowledge', label: 'Notes', value: 'notes' }]}
    viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  const screen = await render(composer(true))
  const input = () => screen.getByLabelText('chat.inputAccessibility')
  const commandButtons = () => screen.queryAllByRole('button', { name: 'chat.openCommandPanel' })
  try {
    expect(commandButtons()).toHaveLength(2)
    await fireEvent.changeText(input(), 'Draft /')
    expect(screen.getByRole('button', { name: 'Search' })).toBeTruthy()
    await screen.rerender(composer(false))
    expect(commandButtons()).toHaveLength(0)
    expect(screen.queryByRole('button', { name: 'Search' })).toBeNull()
    expect(screen.queryByText('chat.noCommandMatches')).toBeNull()
    expect(input()).toHaveProp('value', 'Draft /')
    await fireEvent.changeText(input(), 'Draft /unknown')
    expect(screen.queryByText('chat.noCommandMatches')).toBeNull()
    await fireEvent.changeText(input(), 'Draft @No')
    await fireEvent.press(screen.getByRole('button', { name: 'Notes' }))
    expect(input()).toHaveProp('value', 'Draft @Notes')
    await screen.rerender(composer(true))
    expect(commandButtons()).toHaveLength(2)
    await fireEvent.changeText(input(), 'Draft /unknown')
    expect(screen.getByText('chat.noCommandMatches')).toBeTruthy()
  } finally { await screen.unmount() }
})

it.each(['command', 'reference'] as const)('preserves Markdown and undo history when choosing a %s', async kind => {
  const run = jest.fn()
  const onReferenceSelected = jest.fn()
  const reference = { id: 'notes', type: 'knowledge' as const, label: 'Notes', value: 'notes' }
  const prefix = 'Keep this break  \nKeep this tab\t\nNext line '
  const original = prefix + (kind === 'command' ? '/No' : '@No')
  const screen = await render(<Composer onSend={jest.fn()} commands={[{ id: 'notes', label: 'Notes', run }]}
    references={[reference]} onReferenceSelected={onReferenceSelected} viewportHeight={800}
    horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
  const input = () => screen.getByLabelText('chat.inputAccessibility')
  try {
    await fireEvent.changeText(input(), original)
    await fireEvent.press(screen.getByRole('button', { name: 'Notes' }))
    expect(input()).toHaveProp('value', prefix + (kind === 'command' ? '' : '@Notes'))
    expect(run).toHaveBeenCalledTimes(kind === 'command' ? 1 : 0)
    expect(onReferenceSelected).toHaveBeenCalledTimes(kind === 'reference' ? 1 : 0)
    await fireEvent(input(), 'contentSizeChange', { nativeEvent: { contentSize: { width: 300, height: 8 * 22 + 16 } } })
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerExpandDraft' }))
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerUndo' }))
    expect(input()).toHaveProp('value', original)
  } finally { await screen.unmount() }
})

it.each(['without newline', 'with newline'] as const)('preserves undo history when inserting a workspace path %s', async ending => {
  const original = 'Keep this break  \nKeep this tab\t' + (ending === 'with newline' ? '\n' : '')
  const screen = await render(<Composer onSend={jest.fn()} utilitiesOpen viewportHeight={800}
    horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
  const input = () => screen.getByLabelText('chat.inputAccessibility')
  try {
    await fireEvent.changeText(input(), original)
    await fireEvent.press(screen.getByRole('button', { name: 'chat.codeWorkspace' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Insert workspace path' }))
    const inserted = original + (ending === 'with newline' ? '' : '\n') + 'workspace/qa.txt'
    expect(input()).toHaveProp('value', inserted)
    await fireEvent(input(), 'contentSizeChange', { nativeEvent: { contentSize: { width: 300, height: 8 * 22 + 16 } } })
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerExpandDraft' }))
    expect(screen.getByRole('button', { name: 'chat.composerUndo' })).toBeEnabled()
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerUndo' }))
    expect(input()).toHaveProp('value', original)
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerRedo' }))
    expect(input()).toHaveProp('value', inserted)
  } finally { await screen.unmount() }
})

it('keeps native text entered before the workspace path selection commits', async () => {
  const screen = await render(<Composer onSend={jest.fn()} utilitiesOpen viewportHeight={800}
    horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
  const input = () => screen.getByLabelText('chat.inputAccessibility')
  try {
    await fireEvent.changeText(input(), 'Original draft')
    await fireEvent.press(screen.getByRole('button', { name: 'chat.codeWorkspace' }))
    const insert = screen.getByRole('button', { name: 'Insert workspace path' })
    await act(async () => {
      await fireEvent.changeText(input(), 'Newer draft')
      expect(input()).toHaveProp('value', 'Original draft')
      await fireEvent.press(insert)
    })
    expect(input()).toHaveProp('value', 'Newer draft\nworkspace/qa.txt')
  } finally { await screen.unmount() }
})

it('keeps a source excerpt appended before the workspace path selection commits', async () => {
  const key = 'workspace-path-with-source-excerpt'
  let stored: unknown = null
  const persistence = createConversationComposerDraftPersistence({ storage: {
    read: async () => stored,
    write: async value => { stored = value },
    remove: async () => { stored = null },
  } })
  await persistence.save(key, 'Original draft')
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={jest.fn()} utilitiesOpen viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    await fireEvent.press(screen.getByRole('button', { name: 'chat.codeWorkspace' }))
    const insert = screen.getByRole('button', { name: 'Insert workspace path' })
    await act(async () => {
      await appendToConversationComposerDraft(key, '> Selected source')
      expect(input()).toHaveProp('value', 'Original draft')
      await fireEvent.press(insert)
    })
    const withExcerpt = 'Original draft\n\n> Selected source'
    expect(input()).toHaveProp('value', withExcerpt + '\nworkspace/qa.txt')
    await fireEvent(input(), 'contentSizeChange', { nativeEvent: { contentSize: { width: 300, height: 8 * 22 + 16 } } })
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerExpandDraft' }))
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerUndo' }))
    expect(input()).toHaveProp('value', withExcerpt)
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerRedo' }))
    expect(input()).toHaveProp('value', withExcerpt + '\nworkspace/qa.txt')
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerUndo' }))
    expect(input()).toHaveProp('value', withExcerpt)
    await screen.unmount()
    view = undefined
    await expect(persistence.load(key)).resolves.toMatchObject({ content: withExcerpt })
  } finally {
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it.each(['accepted', 'rejected'] as const)('waits for an external append before sending the reviewed draft: %s', async outcome => {
  const key = 'append-before-send'
  const { restart, finishRead, storage } = delayDraftRead(key, 'Original draft', [])
  const persistence = restart()
  const onSend = jest.fn((_text: string) => outcome === 'rejected' ? false as const : undefined)
  let view: Awaited<ReturnType<typeof render>> | undefined
  bindConversationComposerDraftPersistence(persistence)
  try {
    await finishRead()
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    const send = () => screen.getByRole('button', { name: 'chat.sendMessage' })
    expect(send()).toBeEnabled()
    await act(async () => {
      await appendToConversationComposerDraft(key, '> Selected source')
      expect(input()).toHaveProp('value', 'Original draft')
      await fireEvent.press(send())
    })
    const appended = 'Original draft\n\n> Selected source'
    expect(onSend).not.toHaveBeenCalled()
    expect(storage.write.mock.calls.some(([value]) => value.drafts.some(draft => draft.submissionId))).toBe(false)
    expect(input()).toHaveProp('value', appended)
    await fireEvent.press(send())
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend.mock.calls[0][0]).toBe(appended)
    expect(input()).toHaveProp('value', outcome === 'accepted' ? '' : appended)
    await screen.unmount()
    view = undefined
    await persistence.load(key)
    const reopened = await restart().load(key)
    expect(reopened?.content).toBe(outcome === 'accepted' ? undefined : appended)
  } finally {
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it.each(['command', 'copy'] as const)('uses an external append before the %s action commits', async action => {
  const key = 'append-before-action'
  const original = action === 'command' ? 'Draft /No' : 'Draft line\n'.repeat(7) + 'Last line'
  const { restart, finishRead } = delayDraftRead(key, original, [])
  const persistence = restart()
  const run = jest.fn()
  const copy = jest.mocked(Clipboard.setStringAsync).mockReset().mockResolvedValue(true)
  let view: Awaited<ReturnType<typeof render>> | undefined
  bindConversationComposerDraftPersistence(persistence)
  try {
    await finishRead()
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={jest.fn()}
      commands={[{ id: 'notes', label: 'Notes', run }]} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    const button = action === 'command' ? screen.getByRole('button', { name: 'Notes' }) : await openDraftCopyToolbar(screen)
    await act(async () => {
      await appendToConversationComposerDraft(key, '> Selected source')
      expect(input()).toHaveProp('value', original)
      await fireEvent.press(button)
    })
    const appended = original + '\n\n> Selected source'
    expect(run).not.toHaveBeenCalled()
    if (action === 'copy') expect(copy).toHaveBeenCalledWith(appended)
    expect(input()).toHaveProp('value', appended)
    await screen.unmount()
    view = undefined
    await persistence.load(key)
    expect(await restart().load(key)).toMatchObject({ content: appended })
  } finally {
    await view?.unmount()
    copy.mockReset()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it.each(['command', 'reference'] as const)('ignores a stale %s when native input has already changed', async kind => {
  const run = jest.fn()
  const onReferenceSelected = jest.fn()
  const screen = await render(<Composer onSend={jest.fn()} commands={[{ id: 'notes', label: 'Notes', run }]}
    references={[{ id: 'notes', type: 'knowledge', label: 'Notes', value: 'notes' }]} onReferenceSelected={onReferenceSelected}
    viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
  const input = () => screen.getByLabelText('chat.inputAccessibility')
  try {
    const original = kind === 'command' ? 'Draft /No' : 'Draft @No'
    await fireEvent.changeText(input(), original)
    const pick = screen.getByRole('button', { name: 'Notes' })
    await act(async () => {
      await fireEvent.changeText(input(), 'Newer draft')
      expect(input()).toHaveProp('value', original)
      await fireEvent.press(pick)
    })
    expect(input()).toHaveProp('value', 'Newer draft')
    expect(run).not.toHaveBeenCalled()
    expect(onReferenceSelected).not.toHaveBeenCalled()
  } finally { await screen.unmount() }
})

it.each(['cancel', 'attach', 'reopen', 'switch drafts'] as const)('handles Android picker return focus when users %s', async action => {
  jest.replaceProperty(Platform, 'OS', 'android')
  const focusInput = jest.spyOn(TextInput.State, 'focusTextInput')
  const restore = jest.mocked(restoreAccessibilityFocus).mockClear()
  const frames = new Map<number, FrameRequestCallback>()
  let frameId = 0
  jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => { frames.set(++frameId, callback); return frameId })
  jest.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(id => { if (typeof id === 'number') frames.delete(id) })
  const tools = createRef<View>()
  const composer = (draftKey?: string) => <>
    <View ref={tools} accessible accessibilityRole="button" accessibilityLabel="Tools" />
    <Composer draftPersistenceKey={draftKey} utilitiesTriggerRef={tools} onSend={jest.fn()} utilitiesOpen
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  </>
  let view: Awaited<ReturnType<typeof render>> | undefined

  try {
    const screen = view = await render(composer())
    const open = () => fireEvent.press(screen.getByRole('button', { name: 'chat.savedDocuments.title' }))
    await open()
    focusInput.mockClear()
    await fireEvent.press(screen.getByRole('button', { name: action === 'attach' ? 'Add saved note' : 'Close picker' }))
    expect(screen.queryByRole('button', { name: 'Close picker' })).toBeNull()
    expect(restore).not.toHaveBeenCalled()

    if (action === 'reopen') {
      await open()
      expect(screen.getByRole('button', { name: 'Close picker' })).toBeTruthy()
    }
    if (action === 'switch drafts') await screen.rerender(composer('other-conversation'))
    await act(() => {
      const pending = [...frames.values()]
      frames.clear()
      pending.forEach(callback => callback(0))
    })

    if (action === 'cancel') {
      expect(tools.current).not.toBeNull()
      expect(restore).toHaveBeenCalledTimes(1)
      expect(restore).toHaveBeenCalledWith(tools.current)
    } else expect(restore).not.toHaveBeenCalled()
    if (action === 'attach') expect(screen.getByText('Saved note.txt')).toBeTruthy()
    expect(focusInput).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    jest.restoreAllMocks()
  }
})

it.each(['attachment chip', 'context review'] as const)('preserves the draft after failed deletion with a queued removal from %s', async surface => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  let started!: () => void
  const removalStarted = new Promise<void>(resolve => { started = resolve })
  let finish!: () => void
  const pendingRemoval = new Promise<void>(resolve => { finish = resolve })
  const key = 'draft-reset-pending'
  const content = 'Notes before clearing data'
  const document = { id: 'saved-document:notes', documentId: 'notes', name: 'Notes to retain.md' }
  let stored: unknown = null
  const persistence = createConversationComposerDraftPersistence({ storage: {
    read: async () => stored,
    write: async value => { stored = value },
    remove: async () => { started(); await pendingRemoval; throw new Error('storage unavailable') },
  } })
  await persistence.save(key, content, undefined, [document])
  bindConversationComposerDraftPersistence(persistence)
  const onSend = jest.fn()
  let readDraft: ReturnType<typeof useReadChatContextDraft>
  function ContextReview() {
    readDraft = useReadChatContextDraft()
    return null
  }
  let view: Awaited<ReturnType<typeof render>> | undefined
  let resetting: Promise<unknown> | undefined
  try {
    const rendered = await render(<ChatContextDraftProvider scopeKey={key}>
      <Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
        horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
      <ContextReview />
    </ChatContextDraftProvider>)
    view = rendered
    const input = () => rendered.getByLabelText('chat.inputAccessibility')
    const send = () => rendered.getByRole('button', { name: 'chat.sendMessage' })
    expect(input()).toHaveProp('value', content)
    expect(send()).toBeEnabled()
    const reviewedAttachment = readDraft!()!.textAttachments![0]
    const chip = rendered.getByRole('button', { name: 'chat.removeAttachment' })

    await act(async () => {
      resetting = resetConversationComposerDrafts(() => persistence.clear()).catch((error: unknown) => error)
      if (surface === 'context review') readDraft!()?.removeTextAttachment?.(reviewedAttachment)
      else await fireEvent.press(chip)
      await removalStarted
    })
    expect(input()).toHaveProp('editable', false)
    expect(input()).toHaveProp('accessibilityHint', 'chat.draftResetting')
    expect(rendered.getByRole('button', { name: 'chat.removeAttachment' })).toBeDisabled()
    expect(readDraft?.()?.removeTextAttachment).toBeUndefined()
    expect(send()).toBeDisabled()
    await fireEvent.press(send())
    expect(onSend).not.toHaveBeenCalled()

    await act(async () => { finish(); await resetting })
    expect(await resetting).toMatchObject({ message: 'storage unavailable' })
    expect(input()).toHaveProp('value', content)
    expect(input()).toHaveProp('editable', true)
    expect(rendered.getByText(document.name)).toBeTruthy()
    await expect(persistence.load(key)).resolves.toMatchObject({ content, documents: [document] })
    expect(send()).toBeEnabled()
  } finally {
    finish()
    await resetting
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
  }
})

it.each(['transcript first', 'excerpt first'] as const)('keeps speech and a source excerpt added before the same commit: %s', async order => {
  const key = 'voice-and-source-excerpt'
  let stored: unknown = null
  const storage = {
    read: async () => stored,
    write: async (value: unknown) => { stored = value },
    remove: async () => { stored = null },
  }
  const persistence = createConversationComposerDraftPersistence({ storage })
  await persistence.save(key, 'Original draft')
  let finishTranscription!: (text: string) => void
  const pendingTranscription = new Promise<string>(resolve => { finishTranscription = resolve })
  mockTranscribeLocalAudio.mockReset().mockReturnValueOnce(pendingTranscription)
  mockUseActualVoiceInput = true
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined

  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={jest.fn()} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    expect(input()).toHaveProp('value', 'Original draft')
    await fireEvent.press(screen.getByRole('button', { name: 'chat.voiceInput' }))
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'chat.stopRecording' })[0]).toBeEnabled())
    await fireEvent.press(screen.getAllByRole('button', { name: 'chat.stopRecording' })[0])
    await waitFor(() => expect(mockTranscribeLocalAudio).toHaveBeenCalledTimes(1))

    await act(async () => {
      if (order === 'excerpt first') await appendToConversationComposerDraft(key, '> Selected source')
      finishTranscription('New speech')
      await pendingTranscription
      if (order === 'transcript first') await appendToConversationComposerDraft(key, '> Selected source')
    })
    const expected = order === 'transcript first'
      ? 'Original draft\nNew speech\n\n> Selected source'
      : 'Original draft\n\n> Selected source\nNew speech'
    expect(input()).toHaveProp('value', expected)
    await screen.unmount()
    view = undefined
    await persistence.load(key)
    expect(await createConversationComposerDraftPersistence({ storage }).load(key)).toMatchObject({ content: expected })
  } finally {
    try {
      await act(async () => { finishTranscription(''); await pendingTranscription })
      await view?.unmount()
    } finally {
      mockUseActualVoiceInput = false
      mockTranscribeLocalAudio.mockReset()
      notifyConversationComposerDraftReset()
      releaseConversationComposerDraftPersistence(persistence)
    }
  }
})

it.each(['excerpt', 'speech', 'speech and excerpt'] as const)('keeps an uncommitted %s through successive IME events', async source => {
  const key = 'ime-during-append'
  const { restart, finishRead } = delayDraftRead(key, '前n后', [])
  const persistence = restart()
  let finishTranscript!: (text: string) => void
  const transcript = new Promise<string>(resolve => { finishTranscript = resolve })
  const onSend = jest.fn()
  mockUseActualVoiceInput = source !== 'excerpt'
  mockTranscribeLocalAudio.mockReset().mockReturnValueOnce(transcript)
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    await finishRead()
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    const type = async (text: string, cursor: number, eventCount: number) => {
      await fireEvent(input(), 'change', { nativeEvent: { text, selection: { start: cursor, end: cursor }, eventCount } })
      await fireEvent.changeText(input(), text)
    }
    if (source !== 'excerpt') {
      await fireEvent.press(screen.getByRole('button', { name: 'chat.voiceInput' }))
      await waitFor(() => expect(screen.getAllByRole('button', { name: 'chat.stopRecording' })[0]).toBeEnabled())
      await fireEvent.press(screen.getAllByRole('button', { name: 'chat.stopRecording' })[0])
      await waitFor(() => expect(mockTranscribeLocalAudio).toHaveBeenCalledTimes(1))
    }
    await act(async () => {
      finishTranscript('Spoken next')
      await transcript
      if (source !== 'speech') await appendToConversationComposerDraft(key, '> Selected source')
      await type('前ni后', 3, 1)
      await type('前你后', 2, 2)
      expect(input()).toHaveProp('value', '前n后')
    })
    const suffix = (source === 'excerpt' ? '' : '\nSpoken next') + (source === 'speech' ? '' : '\n\n> Selected source')
    expect(onSend).not.toHaveBeenCalled()
    expect(input()).toHaveProp('value', '前你后' + suffix)
    expect(input()).toHaveProp('selection', { start: 2, end: 2 })
    await fireEvent(input(), 'contentSizeChange', { nativeEvent: { contentSize: { width: 300, height: 8 * 22 + 16 } } })
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerExpandDraft' }))
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerUndo' }))
    expect(input()).toHaveProp('value', '前n后' + suffix)
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerRedo' }))
    expect(input()).toHaveProp('value', '前你后' + suffix)
    await screen.unmount()
    view = undefined
    await persistence.load(key)
    expect(await restart().load(key)).toMatchObject({ content: '前你后' + suffix })
  } finally {
    await act(async () => { finishTranscript(''); await transcript })
    await view?.unmount()
    mockUseActualVoiceInput = false
    mockTranscribeLocalAudio.mockReset()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it.each(['same text', 'edit', 'over limit'] as const)('allows review, deletion and sending after replacing a draft with an excerpt: %s', async scenario => {
  const key = 'edit-before-append-commit'
  const excerpt = '> Excerpt'
  const { restart, finishRead } = delayDraftRead(key, excerpt, [])
  const persistence = restart()
  const onSend = jest.fn()
  const typed = scenario === 'over limit' ? 'x'.repeat(CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH - excerpt.length - 1)
    : scenario === 'edit' ? 'Revised' : ''
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    await finishRead()
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    expect(input()).toHaveProp('value', excerpt)
    const send = () => screen.getByRole('button', { name: 'chat.sendMessage' })
    await act(async () => {
      await fireEvent.changeText(input(), '')
      await appendToConversationComposerDraft(key, excerpt)
      if (typed) await fireEvent.changeText(input(), typed)
      await fireEvent.press(send())
    })
    expect(onSend).not.toHaveBeenCalled()
    expect(input()).toHaveProp('value', typed ? typed + '\n\n' + excerpt : excerpt)
    if (scenario === 'over limit') expect(send()).toBeDisabled()
    if (typed) await fireEvent.changeText(input(), typed)
    await fireEvent.press(send())
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend.mock.calls[0][0]).toBe(typed || excerpt)
  } finally {
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it.each(['finish', 'cancel', 'existing chat'] as const)('protects voice input during the first send: %s', async outcome => {
  const key = outcome === 'existing chat' ? 'voice-existing' : '__setup__'
  const { restart, finishRead } = delayDraftRead(key, 'Typed first', [])
  const persistence = restart()
  let finishTranscript!: (text: string) => void
  const transcript = new Promise<string>(resolve => { finishTranscript = resolve })
  const onSend = jest.fn().mockResolvedValue(undefined)
  mockUseActualVoiceInput = true
  mockTranscribeLocalAudio.mockReset().mockReturnValueOnce(transcript)
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend} utilitiesOpen showInlineVoice={false}
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(finishRead)
    const send = () => screen.getByRole('button', { name: 'chat.sendMessage' })
    const record = screen.getByRole('button', { name: 'chat.voiceInput' })
    if (outcome === 'finish') {
      const sendClick = send().props.onClick
      await act(() => {
        record.props.onClick({ nativeEvent: {} })
        sendClick({ nativeEvent: {} })
      })
      expect(onSend).not.toHaveBeenCalled()
    } else await fireEvent.press(record)
    const stop = screen.getAllByRole('button', { name: 'chat.stopRecording' })[0]
    if (outcome !== 'existing chat') {
      await fireEvent.press(send())
      expect(onSend).not.toHaveBeenCalled()
      expect(send()).toBeDisabled()
      expect(send()).toHaveProp('accessibilityHint', 'chat.finishVoiceInputBeforeSend')
    }
    await fireEvent.press(stop)
    await waitFor(() => expect(mockTranscribeLocalAudio).toHaveBeenCalledTimes(1))
    await fireEvent.press(send())
    if (outcome === 'existing chat') {
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onSend.mock.calls[0][0]).toBe('Typed first')
    } else {
      expect(onSend).not.toHaveBeenCalled()
      expect(send()).toBeDisabled()
    }
    if (outcome === 'cancel') await fireEvent.press(screen.getByRole('button', { name: 'chat.cancelVoiceInput' }))
    await act(async () => { finishTranscript('Spoken next'); await transcript })
    const expected = outcome === 'existing chat' ? 'Spoken next' : outcome === 'cancel' ? 'Typed first' : 'Typed first\nSpoken next'
    expect(screen.getByLabelText('chat.inputAccessibility')).toHaveProp('value', expected)
    if (outcome !== 'existing chat') {
      expect(onSend).not.toHaveBeenCalled()
      await fireEvent.press(send())
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onSend.mock.calls[0][0]).toBe(expected)
    }
  } finally {
    await act(finishRead)
    await act(async () => { finishTranscript(''); await transcript })
    await view?.unmount()
    mockUseActualVoiceInput = false
    mockTranscribeLocalAudio.mockReset()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it.each(['saved document', 'streaming choice'] as const)('keeps a completed transcript when leaving a draft after trying to send with a %s', async mode => {
  const key = 'voice-before-retained-send'
  const streaming = mode === 'streaming choice'
  const documents = streaming ? [] : [{ id: 'saved-document:note', documentId: 'note', name: 'Saved note.txt' }]
  const { restart, finishRead } = delayDraftRead(key, 'Typed first', documents)
  const persistence = restart()
  let finishTranscript!: (text: string) => void
  const transcript = new Promise<string>(resolve => { finishTranscript = resolve })
  let accept!: () => void
  const admission = new Promise<void>(resolve => { accept = resolve })
  const send = jest.fn(() => admission)
  mockUseActualVoiceInput = true
  mockTranscribeLocalAudio.mockReset().mockReturnValueOnce(transcript)
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={send} streaming={streaming}
      onSendWhileStreaming={streaming ? send : undefined} onStop={jest.fn()} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(finishRead)
    const submit = () => screen.getByRole('button', { name: 'chat.sendMessage' })
    const sendClick = submit().props.onClick
    const recordClick = screen.getByRole('button', { name: 'chat.voiceInput' }).props.onClick
    await act(() => {
      recordClick({ nativeEvent: {} })
      sendClick({ nativeEvent: {} })
    })
    expect(submit()).toBeDisabled()
    expect(submit()).toHaveProp('accessibilityHint', 'chat.finishVoiceInputBeforeSend')
    await fireEvent.press(screen.getAllByRole('button', { name: 'chat.stopRecording' })[0])
    await waitFor(() => expect(mockTranscribeLocalAudio).toHaveBeenCalledTimes(1))
    expect(submit()).toBeDisabled()
    await fireEvent.press(submit())
    await act(async () => { finishTranscript('Spoken next'); await transcript })
    expect(screen.getByText('chat.voiceAddedToDraft')).toBeTruthy()
    expect(submit()).toBeEnabled()
    await screen.unmount()
    view = undefined
    await act(async () => { accept(); await admission })
    await persistence.load(key)
    expect(await restart().load(key)).toMatchObject({ content: 'Typed first\nSpoken next', ...(streaming ? {} : { documents }) })
    expect(send).not.toHaveBeenCalled()
  } finally {
    await act(finishRead)
    await act(async () => { finishTranscript(''); accept(); await Promise.all([transcript, admission]) })
    await view?.unmount()
    mockUseActualVoiceInput = false
    mockTranscribeLocalAudio.mockReset()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it.each(['first send', 'saved document', 'streaming choice'] as const)('blocks new recordings during a pending %s and allows them after rejection', async mode => {
  const key = mode === 'first send' ? '__setup__' : 'record-after-rejection'
  const streaming = mode === 'streaming choice'
  const documents = mode === 'saved document' ? [{ id: 'saved-document:note', documentId: 'note', name: 'Saved note.txt' }] : []
  const { restart, finishRead } = delayDraftRead(key, 'Retry this message', documents)
  const persistence = restart()
  let rejectSend!: () => void
  const pending = new Promise<false>(resolve => { rejectSend = () => resolve(false) })
  const onSend = jest.fn(() => pending)
  mockUseActualVoiceInput = true
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend} streaming={streaming}
      onSendWhileStreaming={streaming ? onSend : undefined}
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(finishRead)
    const record = () => screen.getByRole('button', { name: 'chat.voiceInput' })
    const recordClick = record().props.onClick
    await act(() => {
      screen.getByRole('button', { name: 'chat.sendMessage' }).props.onClick({ nativeEvent: {} })
      recordClick({ nativeEvent: {} })
    })
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    expect(screen.queryAllByRole('button', { name: 'chat.stopRecording' })).toHaveLength(0)
    expect(record()).toBeDisabled()
    await act(async () => { rejectSend(); await pending })
    expect(screen.getByLabelText('chat.inputAccessibility')).toHaveProp('value', 'Retry this message')
    await fireEvent.press(record())
    expect(screen.getAllByRole('button', { name: 'chat.stopRecording' })[0]).toBeEnabled()
  } finally {
    await act(finishRead)
    await act(async () => { rejectSend(); await pending })
    await view?.unmount()
    mockUseActualVoiceInput = false
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it.each(['retry', 'discard', 'switch owner', 'reset'] as const)('recovers a failed dictation through an explicit %s action', async action => {
  const key = 'voice-failed-dictation'
  const otherKey = 'voice-failed-dictation-other'
  let stored: unknown = null
  const persistence = createConversationComposerDraftPersistence({ storage: {
    read: async () => stored, write: async value => { stored = value }, remove: async () => { stored = null },
  } })
  await persistence.save(key, 'Original draft')
  await persistence.save(otherKey, 'Other draft')
  mockTranscribeLocalAudio.mockReset().mockRejectedValueOnce(new Error('Synthetic transcription unavailable'))
    .mockResolvedValueOnce('Recovered dictation')
  mockUseActualVoiceInput = true
  bindConversationComposerDraftPersistence(persistence)
  const onSend = jest.fn()
  const composer = (draftKey: string) => <Composer key={draftKey} draftPersistenceKey={draftKey} onSend={onSend} viewportHeight={800}
    horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(composer(key))
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    expect(input()).toHaveProp('value', 'Original draft')
    await fireEvent.press(screen.getByRole('button', { name: 'chat.voiceInput' }))
    await fireEvent.press((await screen.findAllByRole('button', { name: 'chat.stopRecording' }))[0])
    const retry = await screen.findByRole('button', { name: 'chat.retryVoiceTranscription' })
    expect(screen.getByText('chat.voiceTranscriptionRetryMessage')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'chat.voiceInput' })).toBeDisabled()
    expect(input()).toHaveProp('value', 'Original draft')
    expect(mockTranscribeLocalAudio).toHaveBeenCalledTimes(1)
    if (action === 'retry') {
      await fireEvent.press(retry)
    } else {
      const oldRetry = retry.props.onClick
      if (action === 'discard') await fireEvent.press(screen.getByRole('button', { name: 'chat.discardVoiceRecording' }))
      else if (action === 'switch owner') await screen.rerender(composer(otherKey))
      else await act(() => resetConversationComposerDrafts(() => persistence.clear()))
      expect(screen.queryByRole('button', { name: 'chat.retryVoiceTranscription' })).toBeNull()
      await act(async () => oldRetry({ nativeEvent: {} }))
      expect(mockTranscribeLocalAudio).toHaveBeenCalledTimes(1)
      await waitFor(() => expect(screen.getByRole('button', { name: 'chat.voiceInput' })).toBeEnabled())
      await fireEvent.press(screen.getByRole('button', { name: 'chat.voiceInput' }))
      await fireEvent.press((await screen.findAllByRole('button', { name: 'chat.stopRecording' }))[0])
    }
    const base = action === 'switch owner' ? 'Other draft' : action === 'reset' ? '' : 'Original draft'
    await waitFor(() => expect(input()).toHaveProp('value', base ? `${base}\nRecovered dictation` : 'Recovered dictation'))
    expect(mockTranscribeLocalAudio).toHaveBeenCalledTimes(2)
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    mockUseActualVoiceInput = false
    mockTranscribeLocalAudio.mockReset()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it('ignores a pending voice transcript after draft reset and accepts a fresh recording', async () => {
  const key = 'voice-transcript-reset'
  let stored: unknown = null
  const persistence = createConversationComposerDraftPersistence({ storage: {
    read: async () => stored,
    write: async value => { stored = value },
    remove: async () => { stored = null },
  } })
  await persistence.save(key, 'Before clearing the draft')
  let finishTranscription!: (text: string) => void
  const pendingTranscription = new Promise<string>(resolve => { finishTranscription = resolve })
  mockTranscribeLocalAudio.mockReturnValueOnce(pendingTranscription).mockResolvedValueOnce('Fresh recording')
  mockUseActualVoiceInput = true
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined

  try {
    const rendered = view = await render(<Composer draftPersistenceKey={key} onSend={jest.fn()} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const input = () => rendered.getByLabelText('chat.inputAccessibility')
    expect(input()).toHaveProp('value', 'Before clearing the draft')
    await fireEvent.press(rendered.getByRole('button', { name: 'chat.voiceInput' }))
    await waitFor(() => expect(rendered.getAllByRole('button', { name: 'chat.stopRecording' })[0]).toBeEnabled())
    await fireEvent.press(rendered.getAllByRole('button', { name: 'chat.stopRecording' })[0])
    await waitFor(() => expect(mockTranscribeLocalAudio).toHaveBeenCalledTimes(1))

    await act(async () => { await resetConversationComposerDrafts(() => persistence.clear()) })
    expect(input()).toHaveProp('value', '')
    await fireEvent.changeText(input(), 'New draft after clearing')
    await act(async () => { finishTranscription('Speech recorded before clearing'); await pendingTranscription })
    expect(input()).toHaveProp('value', 'New draft after clearing')

    await waitFor(() => expect(rendered.getByRole('button', { name: 'chat.voiceInput' })).toBeEnabled())
    await fireEvent.press(rendered.getByRole('button', { name: 'chat.voiceInput' }))
    await waitFor(() => expect(rendered.getAllByRole('button', { name: 'chat.stopRecording' })[0]).toBeEnabled())
    await fireEvent.press(rendered.getAllByRole('button', { name: 'chat.stopRecording' })[0])
    await waitFor(() => expect(input()).toHaveProp('value', 'New draft after clearing\nFresh recording'))
  } finally {
    try {
      await act(async () => { finishTranscription(''); await pendingTranscription })
      await view?.unmount()
    } finally {
      mockUseActualVoiceInput = false
      mockTranscribeLocalAudio.mockReset()
      notifyConversationComposerDraftReset()
      releaseConversationComposerDraftPersistence(persistence)
    }
  }
})

it('preserves the draft and pending voice transcript after a failed draft reset', async () => {
  const key = 'voice-transcript-failed-reset'
  const content = 'Draft to retain'
  let stored: unknown = null
  const persistence = createConversationComposerDraftPersistence({ storage: {
    read: async () => stored,
    write: async value => { stored = value },
    remove: async () => { throw new Error('storage unavailable') },
  } })
  await persistence.save(key, content)
  let finishTranscription!: (text: string) => void
  const pendingTranscription = new Promise<string>(resolve => { finishTranscription = resolve })
  mockTranscribeLocalAudio.mockReturnValueOnce(pendingTranscription)
  mockUseActualVoiceInput = true
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined

  try {
    const rendered = view = await render(<Composer draftPersistenceKey={key} onSend={jest.fn()} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const input = () => rendered.getByLabelText('chat.inputAccessibility')
    expect(input()).toHaveProp('value', content)
    await fireEvent.press(rendered.getByRole('button', { name: 'chat.voiceInput' }))
    await waitFor(() => expect(rendered.getAllByRole('button', { name: 'chat.stopRecording' })[0]).toBeEnabled())
    await fireEvent.press(rendered.getAllByRole('button', { name: 'chat.stopRecording' })[0])
    await waitFor(() => expect(mockTranscribeLocalAudio).toHaveBeenCalledTimes(1))

    await act(async () => {
      await expect(resetConversationComposerDrafts(() => persistence.clear())).rejects.toThrow('storage unavailable')
    })
    expect(input()).toHaveProp('value', content)
    expect(input()).toHaveProp('editable', true)
    await act(async () => { finishTranscription('Speech to retain'); await pendingTranscription })
    expect(input()).toHaveProp('value', `${content}\nSpeech to retain`)
  } finally {
    try {
      await act(async () => { finishTranscription(''); await pendingTranscription })
      await view?.unmount()
    } finally {
      mockUseActualVoiceInput = false
      mockTranscribeLocalAudio.mockReset()
      notifyConversationComposerDraftReset()
      releaseConversationComposerDraftPersistence(persistence)
    }
  }
})

it('ignores a file-picker result from before the draft reset and accepts a fresh selection', async () => {
  const key = 'attachment-picker-reset'
  const persistence = createConversationComposerDraftPersistence({ storage: {
    read: async () => null, write: async () => {}, remove: async () => {},
  } })
  const oldAttachment = { id: 'old-file', type: 'text' as const, name: 'Before reset.txt', uri: 'file:///old.txt', mimeType: 'text/plain', size: 1 }
  const freshAttachment = { ...oldAttachment, id: 'new-file', name: 'After reset.txt', uri: 'file:///new.txt' }
  jest.mocked(pickDocument).mockImplementationOnce(async () => {
    notifyConversationComposerDraftReset()
    return oldAttachment
  })
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined

  try {
    const rendered = await render(<Composer draftPersistenceKey={key} onSend={jest.fn()} utilitiesOpen viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    view = rendered
    const attach = () => rendered.getByRole('button', { name: 'chat.attachFile' })
    await fireEvent.press(attach())
    expect(pickDocument).toHaveBeenCalledTimes(1)
    expect(rendered.queryByText(oldAttachment.name)).toBeNull()

    jest.mocked(pickDocument).mockResolvedValueOnce(freshAttachment)
    await fireEvent.press(attach())
    expect(rendered.getByText(freshAttachment.name)).toBeTruthy()
  } finally {
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

function delayDraftRead(key: string, content: string, documents: NonNullable<ConversationComposerDraftEnvelope['drafts'][number]['documents']>, readFails = false) {
  const originalDraft = { key, content, documents, updatedAt: 50 }
  let stored: ConversationComposerDraftEnvelope | null = { schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA, drafts: [originalDraft] }
  let finishRead!: () => void
  const pendingRead = new Promise<void>(resolve => { finishRead = resolve })
  const read = jest.fn(async () => stored)
  if (readFails) read.mockRejectedValueOnce(new Error('storage unavailable during restore'))
  read.mockImplementationOnce(async () => { await pendingRead; return stored })
  const storage = {
    read,
    write: jest.fn(async (value: ConversationComposerDraftEnvelope) => { stored = value }),
    remove: async () => { stored = null },
  }
  const restart = () => createConversationComposerDraftPersistence({ storage, now: () => 100 })
  return { originalDraft, storage, restart, finishRead: async () => { finishRead(); await pendingRead }, readStored: () => stored }
}

it.each([
  { edit: 'add', slowWrite: false },
  { edit: 'remove', slowWrite: false },
  { edit: 'add', slowWrite: true },
] as const)('commits a Web saved-document $edit and the latest text without the typing debounce (slow write: $slowWrite)', async ({ edit, slowWrite }) => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const browser = new EventTarget()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  const key = 'web-saved-document-edit'
  const originalText = 'Continue this draft.'
  const latestText = 'Keep this unsent text.'
  const document = { id: 'saved-document:note', documentId: 'note', name: 'Saved note.txt' }
  const adding = edit === 'add'
  const { restart, storage, finishRead } = delayDraftRead(key, originalText, adding ? [] : [document])
  let finishWrite!: () => void
  const pendingWrite = new Promise<void>(resolve => { finishWrite = resolve })
  if (slowWrite) {
    const write = storage.write.getMockImplementation()!
    storage.write.mockImplementationOnce(async value => { await pendingWrite; await write(value) })
  }
  const persistence = restart()
  bindConversationComposerDraftPersistence(persistence)
  const onSend = jest.fn()
  const unload = () => !browser.dispatchEvent(new Event('beforeunload', { cancelable: true }))
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend} utilitiesOpen
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(finishRead)
    await fireEvent.changeText(screen.getByLabelText('chat.inputAccessibility'), latestText)
    expect(unload()).toBe(true)
    expect(storage.write).not.toHaveBeenCalled()

    if (adding) {
      await fireEvent.press(screen.getByRole('button', { name: 'chat.savedDocuments.title' }))
      await fireEvent.press(screen.getByRole('button', { name: 'Add saved note' }))
    } else await fireEvent.press(screen.getByRole('button', { name: 'chat.removeAttachment' }))
    expect(!!screen.queryByText(document.name)).toBe(adding)
    expect(storage.write).toHaveBeenCalledTimes(1)
    if (slowWrite) {
      expect(unload()).toBe(true)
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      await act(async () => { finishWrite(); await pendingWrite })
    }
    // Without unmounting, the new owner can only read committed storage.
    const committed = await restart().load(key)
    expect(committed?.content).toBe(latestText)
    expect(committed?.documents ?? []).toEqual(adding ? [document] : [])
    expect(unload()).toBe(false)
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect(storage.write).toHaveBeenCalledTimes(1)
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await act(async () => { finishWrite(); await finishRead() })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    platform.restore()
    jest.useRealTimers()
  }
})

it.each(['focused', 'focus moved', 'newer edit', 'write failed'] as const)('keeps an unsaved Web draft protected during a manual retry: %s', async outcome => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const ownerDocument = { activeElement: {} }
  const trigger = { isConnected: true, ownerDocument }
  const otherControl = {}
  const inputHost = { focus: jest.fn(() => { ownerDocument.activeElement = inputHost }) }
  const native = require('react-native') as typeof import('react-native')
  const OriginalInput = native.TextInput
  const inputMock = jest.spyOn(native, 'TextInput', 'get').mockReturnValue(function WebFocusInput(
    { ref, ...props }: ComponentProps<typeof TextInput> & { ref?: Ref<TextInput> },
  ) {
    useImperativeHandle(ref, () => inputHost as unknown as TextInput)
    return <OriginalInput {...props} />
  } as unknown as typeof TextInput)
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const browser = new EventTarget()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  const key = 'web-draft-save-failed'
  const originalText = 'The previously saved draft.'
  const latestText = 'Keep this unsent edit.'
  const { restart, storage, finishRead } = delayDraftRead(key, originalText, [])
  const write = storage.write.getMockImplementation()!
  let finishWrite!: () => void
  const pendingWrite = new Promise<void>(resolve => { finishWrite = resolve })
  storage.write
    .mockRejectedValueOnce(new Error('Draft storage temporarily unavailable'))
    .mockRejectedValueOnce(new Error('Draft storage temporarily unavailable'))
    .mockImplementationOnce(async value => {
      await pendingWrite
      if (outcome === 'write failed') throw new Error('Draft storage still unavailable')
      await write(value)
    })
  const persistence = restart()
  bindConversationComposerDraftPersistence(persistence)
  const onSend = jest.fn()
  const unload = () => !browser.dispatchEvent(new Event('beforeunload', { cancelable: true }))
  const failureLabel = 'chat.draftSaveFailed'
  const retryButton = { name: 'chat.retryDraftSave' }
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend}
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(finishRead)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    expect(input()).toHaveProp('value', originalText)
    await fireEvent.changeText(input(), latestText)
    expect(storage.write).not.toHaveBeenCalled()
    await act(async () => { await jest.advanceTimersByTimeAsync(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS) })

    expect(storage.write).toHaveBeenCalledTimes(2)
    expect(screen.getByText(failureLabel)).toHaveProp('accessibilityRole', 'alert')
    expect(screen.getByText(failureLabel)).toHaveProp('accessibilityLiveRegion', 'polite')
    expect(input()).toHaveProp('value', latestText)
    expect(unload()).toBe(true)
    await expect(restart().load(key)).resolves.toMatchObject({ content: originalText })

    ownerDocument.activeElement = trigger
    inputHost.focus.mockClear()
    // RN Web's keyboard handler may leave currentTarget on the document.
    await fireEvent(screen.getByRole('button', retryButton), 'press', { currentTarget: trigger.ownerDocument, target: trigger, key: 'Enter' })
    expect(storage.write).toHaveBeenCalledTimes(3)
    expect(unload()).toBe(true)
    expect(inputHost.focus).not.toHaveBeenCalled()
    if (outcome === 'focus moved') ownerDocument.activeElement = otherControl
    if (outcome === 'newer edit') await fireEvent.changeText(input(), 'An edit made while saving.')
    await act(async () => { finishWrite(); await pendingWrite })

    const currentAndSaved = outcome === 'focused' || outcome === 'focus moved'
    await expect(restart().load(key)).resolves.toMatchObject({ content: outcome === 'write failed' ? originalText : latestText })
    expect(Boolean(screen.queryByText(failureLabel))).toBe(!currentAndSaved)
    expect(Boolean(screen.queryByRole('button', retryButton))).toBe(!currentAndSaved)
    expect(unload()).toBe(!currentAndSaved)
    expect(ownerDocument.activeElement).toBe(outcome === 'focused' ? inputHost : outcome === 'focus moved' ? otherControl : trigger)
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await act(async () => { finishWrite(); await finishRead() })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    inputMock.mockRestore()
    platform.restore()
    jest.useRealTimers()
  }
})

it.each(['text', 'saved document'] as const)('explains a Web draft conflict for %s', async kind => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() })
  const appState = jest.mocked(AppState.addEventListener)
  const existingSubscriptions = appState.mock.calls.length
  const copy = jest.mocked(Clipboard.setStringAsync).mockClear().mockResolvedValue(true)
  const key = 'web-draft-conflict'
  const text = 'Unpublished text from this tab.'
  const otherText = 'Saved text from another tab.'
  const hasText = kind === 'text'
  const label = hasText ? 'chat.draftSaveConflict' : 'chat.draftAttachmentSaveConflict'
  let stored: ConversationComposerDraftEnvelope | null = null
  let lock = Promise.resolve()
  let finishWrite!: () => void
  const pendingWrite = new Promise<void>(resolve => { finishWrite = resolve })
  const storage = {
    read: async () => stored,
    write: jest.fn(async (value: ConversationComposerDraftEnvelope) => { stored = value })
      .mockImplementationOnce(async () => { await pendingWrite; throw new Error('storage unavailable') }),
    remove: async () => { stored = null },
    runExclusive<T>(work: () => Promise<T>): Promise<T> {
      const pending = lock.then(work)
      lock = pending.then(() => undefined, () => undefined)
      return pending
    },
  }
  const persistence = createConversationComposerDraftPersistence({ storage })
  const otherTab = createConversationComposerDraftPersistence({ storage })
  let finishPeerCopy: ((copied: boolean) => void) | undefined
  let peerCopy: Promise<boolean> | undefined
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={jest.fn()} utilitiesOpen
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    expect(input()).toHaveProp('editable', true)
    if (hasText) {
      await fireEvent.changeText(input(), text)
      await act(async () => {
        for (const [event, listener] of appState.mock.calls.slice(existingSubscriptions)) {
          if (event === 'change') listener('background')
        }
      })
    } else {
      await fireEvent.press(screen.getByRole('button', { name: 'chat.savedDocuments.title' }))
      await fireEvent.press(screen.getByRole('button', { name: 'Add saved note' }))
    }
    expect(storage.write).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(label)).toBeNull()

    const peerSaved = otherTab.save(key, otherText)
    await act(async () => { finishWrite(); await peerSaved })
    expect(screen.getByText(label)).toHaveProp('accessibilityRole', 'alert')
    expect(screen.queryByRole('button', { name: 'common.retry' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'chat.retryDraftSave' })).toBeNull()
    expect(await otherTab.load(key)).toMatchObject({ content: otherText })
    if (hasText) {
      expect(input()).toHaveProp('value', text)
      const peerWrite = new Promise<boolean>(resolve => { finishPeerCopy = resolve })
      copy.mockReturnValueOnce(peerWrite)
      mockToast.mockClear()
      await act(() => { peerCopy = writeClipboardText('Text copied from another entry') })
      expect(isWebClipboardWritePending()).toBe(true)
      const copyButton = screen.getByRole('button', { name: 'chat.composerCopyAll' })
      expect(copyButton).toBeDisabled()
      await fireEvent.press(await openDraftCopyToolbar(screen))
      expect(copy).toHaveBeenCalledTimes(1)
      expect(copy).toHaveBeenCalledWith('Text copied from another entry')
      expect(mockToast).not.toHaveBeenCalled()
      await fireEvent.press(screen.getByRole('button', { name: 'chat.composerCollapseDraft' }))
      await act(async () => { finishPeerCopy!(true); await peerCopy })
      expect(screen.getByRole('button', { name: 'chat.composerCopyAll' })).toBeEnabled()
      await fireEvent.press(screen.getByRole('button', { name: 'chat.composerCopyAll' }))
      expect(copy).toHaveBeenCalledWith(text)

      await otherTab.remove(key)
      const latestText = 'A fresh edit after the conflict.'
      await fireEvent.changeText(input(), latestText)
      expect(screen.getByText(label)).toBeTruthy()
      await act(async () => { await jest.advanceTimersByTimeAsync(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS) })
      expect(await otherTab.load(key)).toMatchObject({ content: latestText })
    } else {
      expect(screen.getByText('Saved note.txt')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'chat.composerCopyAll' })).toBeNull()
      expect(copy).not.toHaveBeenCalled()
      await act(async () => { await resetConversationComposerDrafts(() => persistence.clear()) })
      expect(screen.queryByText('Saved note.txt')).toBeNull()
    }
    expect(screen.queryByText(label)).toBeNull()
  } finally {
    await act(async () => { finishPeerCopy?.(true); await peerCopy })
    finishWrite()
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    copy.mockReset()
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    platform.restore()
    jest.useRealTimers()
  }
})

async function openDraftCopyToolbar(screen: Awaited<ReturnType<typeof render>>) {
  if (Platform.OS === 'android') {
    await fireEvent(screen.getByTestId('composer-text-measurement', { includeHiddenElements: true }), 'layout', {
      nativeEvent: { layout: { height: 8 * 22 + 16 } },
    })
  } else {
    await fireEvent(screen.getByLabelText('chat.inputAccessibility'), 'contentSizeChange', {
      nativeEvent: { contentSize: { width: 300, height: 8 * 22 + 16 } },
    })
  }
  const expand = screen.queryByRole('button', { name: 'chat.composerExpandDraft' })
  if (expand) await fireEvent.press(expand)
  await fireEvent.press(screen.getByRole('button', { name: 'chat.composerMoreTools' }))
  return screen.getByTestId('composer-tool-copy-all')
}

it.each([
  { edit: 'backspace', before: 'abc', text: 'ac', cursor: 1 },
  { edit: 'insertion', before: 'abc', text: 'abXc', cursor: 3 },
  { edit: 'backspace in repeated text', before: 'aaaa', text: 'aaa', cursor: 1 },
  { edit: 'forward delete in repeated text', before: 'aaaa', text: 'aaa', cursor: 2 },
].flatMap(edit => ['selection first', 'text first'].map(order => ({ ...edit, order }))))(
  'uses the native text-event caret after $edit when $order', async ({ before, text, cursor, order }) => {
    const descriptor = Object.getOwnPropertyDescriptor(Platform, 'OS')!
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' })
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      const screen = view = await render(<Composer initialDraft={before} initialDraftKey="native-caret" onSend={jest.fn()}
        viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
      const input = () => screen.getByLabelText('chat.inputAccessibility')
      await waitFor(() => expect(input()).toHaveProp('value', before))
      await fireEvent(input(), 'selectionChange', { nativeEvent: { selection: { start: 2, end: 2 } } })
      const selection = { start: cursor, end: cursor }
      const selectionEvent = () => fireEvent(input(), 'selectionChange', { nativeEvent: { selection } })
      if (order === 'selection first') await selectionEvent()
      await act(async () => {
        // RN invokes onChange before onChangeText for the same native event.
        await fireEvent(input(), 'change', { nativeEvent: { text, selection, eventCount: 1 } })
        await fireEvent.changeText(input(), text)
      })
      expect(input()).toHaveProp('value', text)
      expect(input()).toHaveProp('selection', selection)
      if (order === 'text first') await selectionEvent()
      expect(input()).toHaveProp('selection', selection)
    } finally {
      await view?.unmount()
      Object.defineProperty(Platform, 'OS', descriptor)
    }
  },
)

it.each([true, false])('only clears an unchanged draft when its confirmation returns %s', async confirmed => {
  let finishConfirmation!: (confirmed: boolean) => void
  const pendingConfirmation = new Promise<boolean>(resolve => { finishConfirmation = resolve })
  mockConfirm.mockReset().mockReturnValueOnce(pendingConfirmation)
  const text = 'A draft to review before clearing.'
  const screen = await render(<Composer initialDraft={text} initialDraftKey="clear-draft" onSend={jest.fn()}
    viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
  const input = () => screen.getByLabelText('chat.inputAccessibility')
  try {
    await openDraftCopyToolbar(screen)
    await fireEvent.press(screen.getByTestId('composer-tool-clear-text'))
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    expect(input()).toHaveProp('value', text)
    await act(async () => { finishConfirmation(confirmed); await pendingConfirmation })
    expect(input()).toHaveProp('value', confirmed ? '' : text)
  } finally {
    await act(async () => { finishConfirmation(false); await pendingConfirmation })
    await screen.unmount()
    mockConfirm.mockReset()
  }
})

it.each(['edit', 'edit and restore'] as const)('keeps the draft after a pending clear confirmation and %s', async change => {
  let finishConfirmation!: (confirmed: boolean) => void
  const pendingConfirmation = new Promise<boolean>(resolve => { finishConfirmation = resolve })
  mockConfirm.mockReset().mockReturnValueOnce(pendingConfirmation)
  const text = 'A draft to review before clearing.'
  const screen = await render(<Composer initialDraft={text} initialDraftKey="clear-draft" onSend={jest.fn()}
    viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
  const input = () => screen.getByLabelText('chat.inputAccessibility')
  try {
    await openDraftCopyToolbar(screen)
    await fireEvent.press(screen.getByTestId('composer-tool-clear-text'))
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    await act(async () => {
      await fireEvent.changeText(input(), 'Newer draft')
      if (change === 'edit and restore') await fireEvent.changeText(input(), text)
      finishConfirmation(true)
      await pendingConfirmation
    })
    expect(input()).toHaveProp('value', change === 'edit' ? 'Newer draft' : text)
  } finally {
    await act(async () => { finishConfirmation(false); await pendingConfirmation })
    await screen.unmount()
    mockConfirm.mockReset()
  }
})

it('keeps speech received during a pending clear confirmation and allows a fresh confirmation', async () => {
  let finishConfirmation!: (confirmed: boolean) => void
  const pendingConfirmation = new Promise<boolean>(resolve => { finishConfirmation = resolve })
  let finishTranscription!: (text: string) => void
  const pendingTranscription = new Promise<string>(resolve => { finishTranscription = resolve })
  mockConfirm.mockReset().mockReturnValueOnce(pendingConfirmation).mockResolvedValueOnce(true)
  mockTranscribeLocalAudio.mockReset().mockReturnValueOnce(pendingTranscription)
  mockUseActualVoiceInput = true
  const text = 'A draft to review before clearing.'
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer initialDraft={text} initialDraftKey="clear-draft" onSend={jest.fn()}
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    await fireEvent.press(screen.getByRole('button', { name: 'chat.voiceInput' }))
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'chat.stopRecording' })[0]).toBeEnabled())
    await fireEvent.press(screen.getAllByRole('button', { name: 'chat.stopRecording' })[0])
    await waitFor(() => expect(mockTranscribeLocalAudio).toHaveBeenCalledTimes(1))
    await openDraftCopyToolbar(screen)
    await fireEvent.press(screen.getByTestId('composer-tool-clear-text'))
    expect(mockConfirm).toHaveBeenCalledTimes(1)
    await act(async () => { finishTranscription('New speech to keep'); await pendingTranscription })
    const updatedText = `${text}\nNew speech to keep`
    expect(input()).toHaveProp('value', updatedText)
    await act(async () => { finishConfirmation(true); await pendingConfirmation })
    expect(input()).toHaveProp('value', updatedText)
    await fireEvent.press(screen.getByTestId('composer-tool-clear-text'))
    expect(mockConfirm).toHaveBeenCalledTimes(2)
    expect(input()).toHaveProp('value', '')
  } finally {
    await act(async () => { finishTranscription(''); finishConfirmation(false); await pendingTranscription; await pendingConfirmation })
    await view?.unmount()
    mockUseActualVoiceInput = false
    mockTranscribeLocalAudio.mockReset()
    mockConfirm.mockReset()
  }
}, 15000)

function observeDraftCopyFocus() {
  const native = require('react-native') as typeof import('react-native')
  const OriginalInput = native.TextInput
  const inputHost = { focus: jest.fn() }
  const inputMock = jest.spyOn(native, 'TextInput', 'get').mockReturnValue(function CopyFocusInput(
    { ref, ...props }: ComponentProps<typeof TextInput> & { ref?: Ref<TextInput> },
  ) {
    useImperativeHandle(ref, () => inputHost as unknown as TextInput)
    return <OriginalInput {...props} />
  } as unknown as typeof TextInput)
  return { focus: inputHost.focus, restore: () => inputMock.mockRestore() }
}

it.each([
  { os: 'web', outcome: 'success' },
  { os: 'web', outcome: 'false' },
  { os: 'web', outcome: 'reject' },
  { os: 'android', outcome: 'success' },
] as const)('settles a current $os draft copy after $outcome and preserves native concurrency', async ({ os, outcome }) => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', os)
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() })
  const { focus: focusInput, restore: restoreInput } = observeDraftCopyFocus()
  const frames: FrameRequestCallback[] = []
  const animation = jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => { frames.push(callback); return frames.length })
  let finish!: () => void
  const pending = new Promise<boolean>((resolve, reject) => {
    finish = () => outcome === 'reject' ? reject(new Error('Clipboard unavailable')) : resolve(outcome === 'success')
  })
  const settled = pending.then(() => undefined, () => undefined)
  const copy = jest.mocked(Clipboard.setStringAsync).mockReset().mockReturnValue(pending)
  const text = 'Copy this entire draft.\nSecond line.\nThird line.\nFourth line.\nFifth line.\nSixth line.\nSeventh line.'
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer initialDraft={text} initialDraftKey="copy-draft" onSend={jest.fn()}
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const button = await openDraftCopyToolbar(screen)
    frames.length = 0
    focusInput.mockClear()
    mockToast.mockClear()
    await fireEvent.press(button)
    await fireEvent.press(button)
    const admitted = os === 'web' ? 1 : 2
    expect(copy).toHaveBeenCalledTimes(admitted)
    expect(copy).toHaveBeenCalledWith(text)
    expect(mockToast).not.toHaveBeenCalled()
    await act(async () => { finish(); await settled })
    expect(mockToast).toHaveBeenCalledTimes(admitted)
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: outcome === 'success' ? 'common.copied' : 'common.copyFailed' }))
    await act(() => { frames.splice(0).forEach(callback => callback(0)) })
    expect(focusInput).toHaveBeenCalledTimes(admitted)
  } finally {
    await act(async () => { finish(); await settled })
    await view?.unmount()
    copy.mockReset()
    animation.mockRestore()
    restoreInput()
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    platform.restore()
    jest.useRealTimers()
  }
})

it.each([
  { change: 'edit', outcome: 'success' },
  { change: 'edit', outcome: 'false' },
  { change: 'edit', outcome: 'reject' },
  { change: 'switch drafts', outcome: 'false' },
  { change: 'unmount', outcome: 'reject' },
  { change: 'edit after copy completes', outcome: 'success' },
] as const)('ignores an old draft copy after $change when the clipboard returns $outcome', async ({ change, outcome }) => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() })
  const { focus: focusInput, restore: restoreInput } = observeDraftCopyFocus()
  const frames: FrameRequestCallback[] = []
  const animation = jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => { frames.push(callback); return frames.length })
  let finish!: () => void
  const pending = new Promise<boolean>((resolve, reject) => {
    finish = () => outcome === 'reject' ? reject(new Error('Clipboard unavailable')) : resolve(outcome === 'success')
  })
  const settled = pending.then(() => undefined, () => undefined)
  const copy = jest.mocked(Clipboard.setStringAsync).mockReset().mockReturnValue(pending)
  const persistence = createConversationComposerDraftPersistence({ storage: {
    read: async () => null, write: async () => {}, remove: async () => {},
  } })
  bindConversationComposerDraftPersistence(persistence)
  const text = 'Copy this entire draft.\nSecond line.\nThird line.\nFourth line.\nFifth line.\nSixth line.\nSeventh line.'
  const composer = (key: string) => <Composer draftPersistenceKey={key} initialDraft={text} initialDraftKey="copy-draft" onSend={jest.fn()}
    viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(composer('draft-copy-owner'))
    const button = await openDraftCopyToolbar(screen)
    await fireEvent.press(button)
    expect(copy).toHaveBeenCalledTimes(1)
    if (change === 'edit') await fireEvent.changeText(screen.getByLabelText('chat.inputAccessibility'), 'A newer draft.')
    else if (change === 'switch drafts') await screen.rerender(composer('another-draft'))
    else if (change === 'unmount') { await screen.unmount(); view = undefined }
    frames.length = 0
    focusInput.mockClear()
    mockToast.mockClear()
    await act(async () => { finish(); await settled })
    if (change === 'edit after copy completes') {
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'common.copied' }))
      expect(frames).toHaveLength(1)
      await fireEvent.changeText(screen.getByLabelText('chat.inputAccessibility'), 'A draft edited before refocusing.')
    } else expect(mockToast).not.toHaveBeenCalled()
    await act(() => { frames.splice(0).forEach(callback => callback(0)) })
    expect(focusInput).not.toHaveBeenCalled()
  } finally {
    await act(async () => { finish(); await settled })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    copy.mockReset()
    animation.mockRestore()
    restoreInput()
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    platform.restore()
    jest.useRealTimers()
  }
})

it.each([0, 1, 2])('persists an Android saved-document selection after %i transient storage failures', async failures => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const key = 'attach-before-cold-reopen'
  const originalText = 'Continue this draft.'
  const editedText = 'Continue this draft with the saved note.'
  const { restart, storage, finishRead } = delayDraftRead(key, originalText, [])
  for (let attempt = 0; attempt < failures; attempt++) {
    storage.write.mockRejectedValueOnce(new Error('Draft storage temporarily unavailable'))
  }
  const persistence = restart()
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={jest.fn()} utilitiesOpen
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(finishRead)
    const input = screen.getByLabelText('chat.inputAccessibility')
    expect(input).toHaveProp('value', originalText)
    await fireEvent.changeText(input, editedText)
    await fireEvent.press(screen.getByRole('button', { name: 'chat.savedDocuments.title' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Add saved note' }))
    expect(screen.getByText('Saved note.txt')).toBeTruthy()

    if (failures === 2) {
      expect(storage.write).toHaveBeenCalledTimes(2)
      await expect(restart().load(key)).resolves.toMatchObject({ content: originalText })
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    }
    // A new storage owner cannot see process recovery or trigger unmount cleanup.
    await expect(restart().load(key)).resolves.toMatchObject({ content: editedText,
      documents: [{ id: 'saved-document:note', documentId: 'note', name: 'Saved note.txt' }] })
    expect(storage.write).toHaveBeenCalledTimes(failures + 1)
  } finally {
    await act(finishRead)
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
    jest.useRealTimers()
  }
})

it.each(['edit', 'clear', 'edit again'] as const)('offers to retry an unsaved Android text draft after users %s', async action => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const key = 'android-text-save-failed'
  const original = 'Last saved text.'
  const edit = action === 'clear' ? '' : 'Unsent changes.'
  const draft = delayDraftRead(key, original, [])
  const unavailable = new Error('Draft storage unavailable')
  if (action === 'clear') jest.spyOn(draft.storage, 'remove').mockRejectedValueOnce(unavailable)
  else draft.storage.write.mockRejectedValueOnce(unavailable)
  const persistence = draft.restart()
  bindConversationComposerDraftPersistence(persistence)
  const onSend = jest.fn()
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(draft.finishRead)
    const input = screen.getByLabelText('chat.inputAccessibility')
    await fireEvent.changeText(input, edit)
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect(input).toHaveProp('value', edit)
    await expect(draft.restart().load(key)).resolves.toMatchObject({ content: original })
    expect(screen.getByText('chat.draftSaveFailed')).toHaveProp('accessibilityRole', 'alert')

    if (action === 'edit') {
      draft.storage.write.mockRejectedValueOnce(unavailable)
      await fireEvent.press(screen.getByRole('button', { name: 'chat.retryDraftSave' }))
      expect(screen.getByText('chat.draftSaveFailed')).toBeTruthy()
      await expect(draft.restart().load(key)).resolves.toMatchObject({ content: original })
    }
    const latest = action === 'edit again' ? 'Keep the most recent text.' : edit
    if (action === 'edit again') await fireEvent.changeText(input, latest)
    await fireEvent.press(screen.getByRole('button', { name: 'chat.retryDraftSave' }))
    expect(screen.queryByText('chat.draftSaveFailed')).toBeNull()
    expect(input).toHaveProp('value', latest)
    expect(await draft.restart().load(key)).toEqual(latest ? { key, content: latest, updatedAt: 100 } : null)
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect(action === 'clear' ? draft.storage.remove : draft.storage.write).toHaveBeenCalledTimes(action === 'edit' ? 3 : 2)
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
    jest.useRealTimers()
  }
})

it.each(['android', 'web'] as const)('shows the length warning instead of offering to retry an oversized draft on %s', async os => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', os)
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  if (os === 'web') Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() })
  const key = 'draft-too-long-to-retry'
  const draft = delayDraftRead(key, 'Stored text.', [])
  const persistence = draft.restart()
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={jest.fn()} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(draft.finishRead)
    const input = screen.getByLabelText('chat.inputAccessibility')
    const oversized = 'a'.repeat(CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH + 1)
    await fireEvent.changeText(input, oversized)
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect(input).toHaveProp('value', oversized)
    expect(screen.getByText('chat.composerDraftExceeded')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'chat.retryDraftSave' })).toBeNull()
    await expect(draft.restart().load(key)).resolves.toMatchObject({ content: 'Stored text.' })
    await fireEvent.changeText(input, 'Shortened text.')
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    await expect(draft.restart().load(key)).resolves.toMatchObject({ content: 'Shortened text.' })
    expect(screen.queryByText('chat.draftSaveFailed')).toBeNull()
  } finally {
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
    if (os === 'web') {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
      else Reflect.deleteProperty(globalThis, 'window')
    }
    jest.useRealTimers()
  }
})

it.each(['attach', 'remove a pending attachment'] as const)('shows an Android save failure and retries the current draft after users %s', async edit => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const key = 'android-document-save-failed'
  const originalText = 'Review this note.'
  const latestText = 'Review the conclusion in this note.'
  const draft = delayDraftRead(key, originalText, [])
  const document = { id: 'saved-document:note', documentId: 'note', name: 'Saved note.txt' }
  const remove = edit !== 'attach'
  let finishAttach!: () => void
  const attaching = new Promise<void>(resolve => { finishAttach = resolve })
  if (remove) {
    const write = draft.storage.write.getMockImplementation()!
    draft.storage.write.mockImplementationOnce(async value => { await attaching; await write(value) })
  }
  const saveError = new Error('Draft storage unavailable')
  draft.storage.write.mockRejectedValueOnce(saveError).mockRejectedValueOnce(saveError).mockRejectedValueOnce(saveError)
  const persistence = draft.restart()
  bindConversationComposerDraftPersistence(persistence)
  const onSend = jest.fn()
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend} utilitiesOpen viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(draft.finishRead)
    await fireEvent.press(screen.getByRole('button', { name: 'chat.savedDocuments.title' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Add saved note' }))
    if (remove) await fireEvent.press(screen.getByRole('button', { name: 'chat.removeAttachment' }))
    await act(async () => finishAttach())
    expect(screen.queryByText('chat.draftSaveFailed')).toBeNull()
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))

    expect(await draft.restart().load(key)).toEqual(remove ? { key, content: originalText, updatedAt: 100, documents: [document] }
      : { key, content: originalText, updatedAt: 50 })
    expect(screen.getByText('chat.draftSaveFailed')).toHaveProp('accessibilityRole', 'alert')
    expect(!!screen.queryByText(document.name)).toBe(!remove)
    await fireEvent.changeText(screen.getByLabelText('chat.inputAccessibility'), latestText)
    await fireEvent.press(screen.getByRole('button', { name: 'chat.retryDraftSave' }))

    expect(await draft.restart().load(key)).toEqual({ key, content: latestText, updatedAt: 100, ...(remove ? {} : { documents: [document] }) })
    expect(screen.queryByText('chat.draftSaveFailed')).toBeNull()
    expect(onSend).not.toHaveBeenCalled()
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect(draft.storage.write).toHaveBeenCalledTimes(remove ? 5 : 4)
  } finally {
    await act(async () => { finishAttach(); await draft.finishRead() })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
    jest.useRealTimers()
  }
})

it.each(['reset', 'attachment handoff'] as const)('discards a pending Android saved document selection on %s in the same conversation', async change => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const key = 'document-picker-owner-reset'
  const content = 'Draft before clearing data'
  const document = { schema: 'islemind.saved-document.v2' as const, id: 'note', revision: 'r1', title: 'Saved note',
    body: 'Committed note body', createdAt: 1, updatedAt: 1 }
  const { restart, finishRead } = delayDraftRead(key, content, [])
  const persistence = restart()
  const onSend = jest.fn()
  let releaseCheck!: () => void
  const readCheck = new Promise<void>(resolve => { releaseCheck = resolve })
  mockUseActualSavedDocumentPicker = true
  mockListDocuments.mockResolvedValue([document])
  mockGetDocument.mockResolvedValue(document).mockImplementationOnce(async () => document)
    .mockImplementationOnce(async () => { await readCheck; return document })
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const replacement: Attachment = { id: 'saved-document:other', savedDocumentId: 'other', type: 'text', name: 'Other note', uri: '', mimeType: 'text/plain', size: 0 }
    const composer = (edited = false) => <SafeAreaInsetsContext.Provider value={{ top: 0, right: 0, bottom: 0, left: 0 }}>
      <Composer draftPersistenceKey={key} onSend={onSend} utilitiesOpen viewportHeight={800}
        initialDraft={edited ? 'Edited question' : undefined} initialAttachments={edited ? [replacement] : undefined}
        horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
    </SafeAreaInsetsContext.Provider>
    const screen = view = await render(composer())
    await act(finishRead)
    expect(screen.getByLabelText('chat.inputAccessibility')).toHaveProp('value', content)
    const openPicker = () => fireEvent.press(screen.getByRole('button', { name: 'chat.savedDocuments.title' }))
    const previewNote = async () => {
      await fireEvent.press(await screen.findByRole('button', { name: document.title }))
      expect(await screen.findByTestId('saved-document-preview')).toHaveTextContent(document.body)
    }
    const attach = () => fireEvent.press(screen.getByRole('button', { name: 'chat.savedDocuments.attach' }))
    await openPicker()
    await previewNote()
    await attach()
    expect(mockGetDocument).toHaveBeenCalledTimes(2)
    const signal = mockGetDocument.mock.calls[1]?.[1]?.signal
    expect(signal?.aborted).toBe(false)

    const replaced = change === 'attachment handoff'
    if (replaced) await screen.rerender(composer(true))
    await act(async () => {
      if (!replaced) await resetConversationComposerDrafts(() => persistence.clear())
      releaseCheck()
      await readCheck
    })
    const documents = replaced ? [{ id: replacement.id, documentId: replacement.savedDocumentId, name: replacement.name }] : []
    if (replaced) expect(await restart().load(key)).toMatchObject({ content: 'Edited question', documents })
    else expect(await restart().load(key)).toBeNull()
    expect(screen.queryByTestId('saved-document-picker')).toBeNull()
    expect(signal?.aborted).toBe(true)
    expect(onSend).not.toHaveBeenCalled()

    await openPicker()
    await previewNote()
    await attach()
    expect(await restart().load(key)).toMatchObject({ content: replaced ? 'Edited question' : '',
      documents: [...documents, { id: 'saved-document:note', documentId: 'note', name: document.title }] })
  } finally {
    releaseCheck()
    await act(finishRead)
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    mockUseActualSavedDocumentPicker = false
    mockListDocuments.mockReset()
    mockGetDocument.mockReset()
    platform.restore()
  }
})

it.each([
  { background: 'after', foreground: 'before' },
  { background: 'after', foreground: 'after' },
  { background: 'before', foreground: 'before' },
  { background: 'before', foreground: 'after' },
] as const)('saves an Android removal when backgrounding is $background the edit and resuming is $foreground the retry fails', async ({ background, foreground }) => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const calls = jest.mocked(AppState.addEventListener).mock.calls
  const before = calls.length
  const changeState = (next: AppStateStatus) => act(async () => {
    for (const [event, listener] of calls.slice(before)) if (event === 'change') listener(next)
  })
  const key = 'remove-then-resume'
  const text = 'Keep this prompt without the old report.'
  const document = { id: 'saved-document:old', documentId: 'old', name: 'Old report.txt' }
  const { finishRead, restart, storage } = delayDraftRead(key, text, [document])
  let failInitial!: () => void
  let failRetry!: () => void
  const initial = new Promise<void>(resolve => { failInitial = resolve })
  const retry = new Promise<void>(resolve => { failRetry = resolve })
  storage.write.mockImplementationOnce(async () => { await initial; throw new Error('Draft storage unavailable') })
    .mockImplementationOnce(async () => { await retry; throw new Error('Draft storage retry unavailable') })
  const persistence = restart()
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={jest.fn()} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(finishRead)
    expect(screen.getByText(document.name)).toBeTruthy()
    if (background === 'before') {
      await changeState('background')
      expect(storage.write).not.toHaveBeenCalled()
    }
    await fireEvent.press(screen.getByRole('button', { name: 'chat.removeAttachment' }))
    expect(screen.queryByText(document.name)).toBeNull()
    expect(storage.write).toHaveBeenCalledTimes(1)
    if (background === 'after') await changeState('background')
    await act(async () => failInitial())
    expect(await restart().load(key)).toEqual({ key, content: text, documents: [document], updatedAt: 50 })
    expect(storage.write).toHaveBeenCalledTimes(2)

    if (foreground === 'before') await changeState('active')
    await act(async () => failRetry())
    if (foreground === 'after') await changeState('active')

    // Observe only durable storage, before a typing timer or unmount could save the edit.
    expect(await restart().load(key)).toEqual({ key, content: text, updatedAt: 100 })
    expect(storage.write).toHaveBeenCalledTimes(3)
  } finally {
    await act(async () => { failInitial(); failRetry(); await finishRead() })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
    jest.useRealTimers()
  }
})

it.each([
  { outcome: 'failed', timing: 'before backgrounding' },
  { outcome: 'successful', timing: 'before backgrounding' },
  { outcome: 'failed', timing: 'in the background commit' },
] as const)('preserves the Android background save boundary when clearing drafts is $outcome and starts $timing', async ({ outcome, timing }) => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const stateEvents = jest.mocked(AppState.addEventListener).mock.calls
  const subscriptionStart = stateEvents.length
  const key = 'android-background-during-draft-clear'
  const content = 'Keep this text after removing the old note.'
  const document = { id: 'saved-document:old', documentId: 'old', name: 'Old note.txt' }
  const draft = delayDraftRead(key, content, [document])
  draft.storage.write.mockRejectedValueOnce(new Error('Draft storage unavailable'))
    .mockRejectedValueOnce(new Error('Draft storage retry unavailable'))
  const persistence = draft.restart()
  bindConversationComposerDraftPersistence(persistence)
  let finishClear!: () => void
  const clearing = new Promise<void>(resolve => { finishClear = resolve })
  const clearError = new Error('Unable to clear the drafts')
  let result: Promise<unknown> | undefined
  const startClear = () => {
    result = resetConversationComposerDrafts(async () => {
      await clearing
      if (outcome === 'failed') throw clearError
      await persistence.clear()
    }).catch(error => error)
  }
  const changeToBackground = () => {
    for (const [event, listener] of stateEvents.slice(subscriptionStart)) if (event === 'change') listener('background')
  }
  const onSend = jest.fn()
  function Editor({ clearOnCommit = false }: { clearOnCommit?: boolean }) {
    useLayoutEffect(() => {
      if (clearOnCommit) startClear()
    }, [clearOnCommit])
    return <Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  }
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Editor />)
    await act(draft.finishRead)
    expect(screen.getByText(document.name)).toBeTruthy()
    await fireEvent.press(screen.getByRole('button', { name: 'chat.removeAttachment' }))
    expect(screen.queryByText(document.name)).toBeNull()
    expect(draft.storage.write).toHaveBeenCalledTimes(2)

    if (timing === 'before backgrounding') {
      await act(startClear)
      await act(changeToBackground)
    } else {
      await act(async () => {
        changeToBackground()
        await screen.rerender(<Editor clearOnCommit />)
      })
    }
    expect(result).toBeDefined()
    expect(await draft.restart().load(key)).toEqual(draft.originalDraft)
    expect(draft.storage.write).toHaveBeenCalledTimes(2)

    await act(async () => { finishClear(); await result })
    if (outcome === 'failed') {
      expect(await result).toBe(clearError)
      // Do not resume, advance the typing timer or unmount to trigger the save.
      expect(await draft.restart().load(key)).toEqual({ key, content, updatedAt: 100 })
      expect(draft.storage.write).toHaveBeenCalledTimes(3)
    } else {
      expect(await result).toBeUndefined()
      expect(await draft.restart().load(key)).toBeNull()
      expect(draft.storage.write).toHaveBeenCalledTimes(2)
    }
  } finally {
    await act(async () => { finishClear(); await result; await draft.finishRead() })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
    jest.useRealTimers()
  }
})

it.each([
  { outcome: 'failed', departure: 'close' },
  { outcome: 'failed', departure: 'switch' },
  { outcome: 'failed', departure: 'reopen' },
  { outcome: 'failed after an earlier save', departure: 'close' },
  { outcome: 'failed with a newer save', departure: 'switch' },
  { outcome: 'successful', departure: 'close' },
] as const)('keeps the Android draft clear boundary when users $departure and the clear is $outcome', async ({ outcome, departure }) => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const appState = jest.mocked(AppState.addEventListener)
  const subscriptionStart = appState.mock.calls.length
  const key = 'android-departed-draft-clear'
  const otherKey = 'android-other-draft'
  const content = 'Keep the latest text without the old attachment.'
  const oldDocument = { id: 'saved-document:old', documentId: 'old', name: 'Old draft note.txt' }
  const newerDocument = { id: 'saved-document:new', documentId: 'new', name: 'Newer draft note.txt' }
  const draft = delayDraftRead(key, 'Previously saved text.', [oldDocument])
  const clearError = new Error('Unable to clear the drafts')
  let beginClear!: () => void
  const clearStarted = new Promise<void>(resolve => { beginClear = resolve })
  let finishClear!: () => void
  const clearing = new Promise<void>(resolve => { finishClear = resolve })
  let lock = Promise.resolve()
  const restart = () => createConversationComposerDraftPersistence({ now: () => 100, storage: {
    ...draft.storage,
    async remove() {
      beginClear()
      await clearing
      if (outcome !== 'successful') throw clearError
      await draft.storage.remove()
    },
    runExclusive<T>(work: () => Promise<T>) {
      const pending = lock.then(work)
      lock = pending.then(() => undefined, () => undefined)
      return pending
    },
  } })
  const persistence = restart()
  const earlierSavePending = outcome === 'failed after an earlier save'
  let finishEarlierSave!: () => void
  const earlierSave = new Promise<void>(resolve => { finishEarlierSave = resolve })
  if (earlierSavePending) {
    const write = draft.storage.write.getMockImplementation()!
    draft.storage.write.mockImplementationOnce(async value => { await earlierSave; await write(value) })
  }
  draft.storage.write.mockRejectedValueOnce(new Error('Draft storage unavailable'))
  if (outcome !== 'failed after an earlier save') draft.storage.write.mockRejectedValueOnce(new Error('Draft storage retry unavailable'))
  const onSend = jest.fn()
  const composer = (draftKey: string) => <Composer draftPersistenceKey={draftKey} onSend={onSend} viewportHeight={800}
    horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  bindConversationComposerDraftPersistence(persistence)
  let resetting: Promise<unknown> | undefined
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(composer(key))
    await act(draft.finishRead)
    await fireEvent.changeText(screen.getByLabelText('chat.inputAccessibility'), content)
    if (earlierSavePending) await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    await fireEvent.press(screen.getByRole('button', { name: 'chat.removeAttachment' }))
    expect(screen.queryByText(oldDocument.name)).toBeNull()
    expect(draft.storage.write).toHaveBeenCalledTimes(earlierSavePending ? 1 : 2)

    await act(async () => {
      resetting = resetConversationComposerDrafts(() => persistence.clear()).catch(error => error)
      if (!earlierSavePending) await clearStarted
      for (const [event, listener] of appState.mock.calls.slice(subscriptionStart)) if (event === 'change') listener('background')
    })
    if (departure === 'switch') await screen.rerender(composer(otherKey))
    else {
      await screen.unmount()
      view = departure === 'reopen' ? await render(composer(key)) : undefined
    }
    expect(draft.readStored()?.drafts).toEqual([draft.originalDraft])
    if (earlierSavePending) {
      await act(async () => { finishEarlierSave(); await clearStarted })
      expect(draft.readStored()?.drafts).toEqual([{ key, content, documents: [oldDocument], updatedAt: 100 }])
    }
    const newerText = 'A newer draft with a different attachment.'
    const newerSave = outcome === 'failed with a newer save' ? restart().save(key, newerText, undefined, [newerDocument]) : undefined

    await act(async () => {
      finishClear()
      await resetting
      await newerSave
      // Wait for the bound owner's queued operations; verify storage below via a new owner.
      await persistence.load(key)
    })
    const fromDisk = await restart().load(key)
    if (outcome === 'successful') {
      expect(await resetting).toBeUndefined()
      expect(fromDisk).toBeNull()
      expect(draft.storage.write).toHaveBeenCalledTimes(2)
    } else if (outcome === 'failed with a newer save') {
      expect(await resetting).toBe(clearError)
      expect(fromDisk).toEqual({ key, content: newerText, updatedAt: 100, documents: [newerDocument] })
      expect(draft.storage.write).toHaveBeenCalledTimes(3)
    } else {
      expect(await resetting).toBe(clearError)
      expect(fromDisk).toEqual({ key, content, updatedAt: 100 })
      expect(draft.storage.write).toHaveBeenCalledTimes(3)
      if (departure === 'reopen') {
        expect(view?.getByLabelText('chat.inputAccessibility')).toHaveProp('value', content)
        expect(view?.queryByText(oldDocument.name)).toBeNull()
      }
    }
    if (departure === 'switch') expect(screen.getByLabelText('chat.inputAccessibility')).toHaveProp('value', '')
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await act(async () => { finishEarlierSave(); finishClear(); await resetting; await draft.finishRead() })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
    jest.useRealTimers()
  }
})

it.each(['with a batched background event', 'before the background event arrives', 'after the obsolete attachment write fails', 'after guarded recovery',
  'after guarded recovery with an intervening independent edit'] as const)(
  'does not restore a quickly removed Android attachment %s', async timing => {
    jest.useFakeTimers()
    const platform = jest.replaceProperty(Platform, 'OS', 'android')
    const appState = jest.mocked(AppState.addEventListener)
    const existingSubscriptions = appState.mock.calls.length
    const key = 'remove-before-cold-reopen'
    const text = 'Keep this text without the document.'
    const fixture = delayDraftRead(key, text, [])
    const { originalDraft, storage, finishRead } = fixture
    const independentDocument = timing === 'after guarded recovery with an intervening independent edit'
      ? { id: 'saved-document:other', documentId: 'other', name: 'Other note.txt' } : undefined
    const independentText = 'New text from an independent draft owner.'
    let lock = Promise.resolve()
    const restart = independentDocument ? () => createConversationComposerDraftPersistence({ now: () => 100, storage: {
      ...storage,
      runExclusive<T>(work: () => Promise<T>) {
        const pending = lock.then(work)
        lock = pending.then(() => undefined, () => undefined)
        return pending
      },
    } }) : fixture.restart
    const persistence = restart()
    const write = storage.write.getMockImplementation()!
    let completeAttach!: () => void
    const pendingAttach = new Promise<void>(resolve => { completeAttach = resolve })
    storage.write.mockImplementationOnce(async snapshot => {
      await pendingAttach
      if (timing === 'after the obsolete attachment write fails') throw new Error('Obsolete attachment write failed')
      await write(snapshot)
    })
    bindConversationComposerDraftPersistence(persistence)
    if (timing.startsWith('after guarded recovery')) {
      retainConversationDraftRecovery(key, { content: text, attachments: [], base: originalDraft, requireMatchingBase: true })
    }
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      const screen = view = await render(<Composer draftPersistenceKey={key} onSend={jest.fn()} utilitiesOpen
        viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
      await act(finishRead)
      await fireEvent.press(screen.getByRole('button', { name: 'chat.savedDocuments.title' }))
      await fireEvent.press(screen.getByRole('button', { name: 'Add saved note' }))
      expect(storage.write.mock.calls[0]?.[0].drafts[0]?.documents?.[0]?.documentId).toBe('note')

      let independentSave: Promise<void> | undefined
      if (independentDocument) {
        await act(async () => { independentSave = restart().save(key, independentText, undefined, [independentDocument]) })
      }
      await act(async () => {
        const remove = fireEvent.press(screen.getByRole('button', { name: 'chat.removeAttachment' }))
        if (timing === 'with a batched background event') {
          for (const [event, listener] of appState.mock.calls.slice(existingSubscriptions)) {
            if (event === 'change') listener('background')
          }
        }
        await remove
      })
      expect(screen.queryByText('Saved note.txt')).toBeNull()
      await act(async () => completeAttach())
      await independentSave
      expect(await restart().load(key)).toEqual(independentDocument
        ? { key, content: independentText, documents: [independentDocument], updatedAt: 100 }
        : { key, content: text, updatedAt: 100 })
      expect(screen.queryByText('Saved note.txt')).toBeNull()
      expect(screen.getByLabelText('chat.inputAccessibility')).toHaveProp('value', independentDocument ? independentText : text)
      expect(storage.write).toHaveBeenCalledTimes(2)
    } finally {
      completeAttach()
      await act(finishRead)
      await view?.unmount()
      notifyConversationComposerDraftReset()
      releaseConversationComposerDraftPersistence(persistence)
      platform.restore()
      jest.useRealTimers()
    }
  },
)

it.each(['steered', 'streaming_guide_unavailable'] as const)('keeps the draft until the streaming guide settles: %s', async outcome => {
  const key = 'streaming-guide-' + outcome
  const text = 'Focus on the conclusion.'
  const { restart, finishRead } = delayDraftRead(key, text, [])
  const persistence = restart()
  const onSend = jest.fn()
  let finishGuide!: () => void
  const pending = new Promise<void>(resolve => { finishGuide = resolve })
  const onSendWhileStreaming = jest.fn(async () => {
    await pending
    if (outcome === 'streaming_guide_unavailable') throw new Error(outcome)
    return 'steered' as const
  })
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  mockToast.mockClear()
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} streaming onSend={onSend} onStop={jest.fn()}
      onSendWhileStreaming={onSendWhileStreaming} viewportHeight={800} horizontalPadding={12} safeAreaTop={0}
      safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(finishRead)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    await fireEvent.press(screen.getByRole('button', { name: 'chat.sendMessage' }))
    expect(onSendWhileStreaming).toHaveBeenCalledWith(text, [], expect.any(String))
    expect(input()).toHaveProp('value', text)
    expect(mockToast).not.toHaveBeenCalled()

    await act(() => finishGuide())
    expect(onSend).not.toHaveBeenCalled()
    if (outcome === 'steered') {
      expect(input()).toHaveProp('value', '')
      expect(mockToast).toHaveBeenCalledWith({ title: 'agentTasks.steered', tone: 'success' })
      expect(await restart().load(key)).toBeNull()
    } else {
      expect(input()).toHaveProp('value', text)
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'chat.guideUnavailable', tone: 'warning' }))
      await expect(restart().load(key)).resolves.toMatchObject({ content: text })
    }
  } finally {
    await act(finishRead)
    await act(() => finishGuide())
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it.each(['cancel', 'queue', 'return queued draft', 'queue save failure', 'cold reopen after queue', 'cold reopen during dispatch',
  'same-ID restore after queue', 'same-ID restore during queue save', 'reopen without choosing',
  'interrupt with a missing document'] as const)('keeps an Android saved-document draft through the streaming choice: %s', async choice => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const key = `streaming-draft-${choice}`
  const originalText = 'Earlier draft'
  const text = 'Compare the examples in the saved note.'
  const documents = [{ id: 'saved-document:note', documentId: 'note', name: 'Saved note.txt' }]
  const { storage, restart, finishRead } = delayDraftRead(key, originalText, [])
  let persistence = restart()
  const writeDraft = storage.write.getMockImplementation()!
  let finishWrite!: () => void
  const heldWrite = new Promise<void>(resolve => { finishWrite = resolve })
  let finishDispatch!: () => void
  const heldDispatch = new Promise<void>(resolve => { finishDispatch = resolve })
  let finishParking!: () => void
  const heldParking = new Promise<void>(resolve => { finishParking = resolve })
  const chat: Conversation = { id: key, title: 'Chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
    temperature: 0.7, maxTokens: 128, messages: [], createdAt: 1, updatedAt: 1 }
  const other = { ...chat, id: `${key}-other` }
  const stopStreaming = jest.fn()
  const scrollToLatestMessage = jest.fn()
  const restoreViaSession = jest.fn()
  let committedConversation = chat
  const getLatestConversation = (id: string) => [committedConversation, other].find(item => item.id === id)
  const commitUserMessage = jest.fn(async (_id: string, message: Conversation['messages'][number]) => {
    committedConversation = { ...committedConversation, messages: [...committedConversation.messages, message] }
    return committedConversation
  })
  const dispatchLegacyMessage = jest.fn(async () => {})
  const controller = createConversationMessageController({ prepareAttachments: prepareConversationTextAttachments,
    createMessageId: () => 'fixture-message', now: () => 3, normalizeContent: value => value,
    estimateTextTokens: jest.fn(), buildEstimatedUsage: jest.fn(), dispatchLegacyMessage,
    store: { commitUserMessage, getConversation: getLatestConversation, getPendingHistoryRemoval: () => undefined, setError: jest.fn() },
  })
  const sendMessage = jest.fn(async (input: ConversationMessageInput) => {
    if (choice === 'interrupt with a missing document') return controller.send(input)
    if (choice === 'cold reopen during dispatch') {
      await heldDispatch
      return
    }
    input.onUserMessageCommitted?.(input.draftSubmissionId ?? 'fixture-message')
  })
  function Workspace({ conversation, streaming }: { conversation: Conversation; streaming: boolean }) {
    const session = useChatWorkspaceDraftSession(conversation.id)
    useEffect(() => {
      if (session.quickStartDraft) restoreViaSession(session.quickStartDraft)
    }, [session.quickStartDraft])
    usePendingStreamingMessageDispatch({ ...session, active: true, conversation, isStreaming: streaming,
      onApplyStarter: session.applyQuickStartDraft, sendMessage })
    const actions = useChatStreamingSubmitActions({ ...session, conversation, requestedOutput: 'auto', sendMessage,
      getLatestConversation, scrollToLatestMessage, stopStreaming })
    return <ChatWorkspaceDraftContext.Provider value={session}>
      <Composer key={conversation.id} draftPersistenceKey={conversation.id} streaming={streaming} onSend={actions.submit}
        onSendWhileStreaming={actions.submitWhileStreaming} onStop={stopStreaming} utilitiesOpen
        pendingNotice={session.pendingStreamingMessage ? 'Waiting to send' : undefined}
        onClearPending={() => cancelPendingStreamingMessage({ pending: session.pendingStreamingMessage,
          setPendingStreamingMessage: session.setPendingStreamingMessage, onApplyStarter: session.applyQuickStartDraft })}
        initialDraft={session.quickStartDraft?.content} initialAttachments={session.quickStartDraft?.attachments}
        initialDraftKey={session.quickStartDraft?.key} restoreInitialDraftIfEmpty={session.quickStartDraft?.restoreIfEmpty}
        viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
      {session.intentDraft ? <StreamingIntentSheet draft={session.intentDraft} insets={{ top: 0, bottom: 0, left: 0, right: 0 }}
        keyboardLift={0} onCancel={actions.cancelStreamingIntent} onChoose={actions.applyStreamingIntent} /> : null}
    </ChatWorkspaceDraftContext.Provider>
  }
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  mockToast.mockClear()
  try {
    const screen = view = await render(<Workspace conversation={chat} streaming />)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    const choiceSheet = () => screen.queryByTestId('chat-streaming-intent-sheet')
    const button = (name: string) => screen.getByRole('button', { name })
    await act(finishRead)
    expect(input()).toHaveProp('value', originalText)
    await fireEvent.press(button('chat.savedDocuments.title'))
    await fireEvent.press(button('Add saved note'))
    await expect(restart().load(key)).resolves.toMatchObject({ content: originalText, documents })
    storage.write.mockImplementationOnce(async snapshot => { await heldWrite; await writeDraft(snapshot) })
    await fireEvent.changeText(input(), text)
    await fireEvent.press(button('chat.sendMessage'))
    expect(storage.write).toHaveBeenCalledTimes(2)
    expect(choiceSheet()).toBeNull()
    expect(sendMessage).not.toHaveBeenCalled()

    await act(() => finishWrite())
    await waitFor(() => expect(choiceSheet()).toBeTruthy())
    const saved = await restart().load(key)
    expect(saved).toMatchObject({ content: text, documents, submissionId: expect.any(String) })
    expect(input()).toHaveProp('editable', false)

    if (choice === 'cancel') {
      await screen.rerender(<Workspace conversation={chat} streaming={false} />)
      expect(choiceSheet()).toBeTruthy()
      expect(sendMessage).not.toHaveBeenCalled()
      await fireEvent.press(button('chat.cancelStreamingIntent'))
      expect(choiceSheet()).toBeNull()
      expect(input()).toHaveProp('value', text)
      expect(screen.getAllByText(documents[0].name)).toHaveLength(1)
      await expect(restart().load(key)).resolves.toMatchObject({ content: text, documents })
      expect(sendMessage).not.toHaveBeenCalled()
    } else if (choice === 'queue save failure') {
      let failParking!: () => void
      const parking = new Promise<void>(resolve => { failParking = resolve })
      storage.write.mockImplementationOnce(async () => { await parking; throw new Error('Could not save the queue recovery copy') })
      await fireEvent.press(button('chat.intentQueue'))
      expect(screen.getByText('chat.streamingInputSaving')).toBeTruthy()
      expect(button('chat.intentQueue')).toBeDisabled()
      await screen.rerender(<Workspace conversation={chat} streaming={false} />)
      expect(sendMessage).not.toHaveBeenCalled()
      await act(async () => failParking())
      expect(choiceSheet()).toBeNull()
      expect(input()).toHaveProp('value', text)
      expect(screen.getAllByText(documents[0].name)).toHaveLength(1)
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'chat.streamingQueueNotSaved' }))
      await expect(restart().load(key)).resolves.toMatchObject({ content: text, documents })
      await expect(restart().loadDeferred!(key)).resolves.toBeNull()
      expect(sendMessage).not.toHaveBeenCalled()
    } else if (choice === 'same-ID restore after queue' || choice === 'same-ID restore during queue save') {
      if (choice === 'same-ID restore during queue save') {
        storage.write.mockImplementationOnce(async snapshot => { await heldParking; await writeDraft(snapshot) })
      }
      await fireEvent.press(button('chat.intentQueue'))
      if (choice === 'same-ID restore during queue save') expect(screen.getByText('chat.streamingInputSaving')).toBeTruthy()
      else expect(screen.getByRole('button', { name: 'chat.clearPending' })).toBeTruthy()
      await act(async () => {
        await withConversationStoreRestore(async () => notifyConversationEditorInvalidation(new Set([chat.id])))
        finishParking()
      })
      await screen.rerender(<Workspace conversation={{ ...chat, title: 'Restored from backup' }} streaming={false} />)
      expect(sendMessage).not.toHaveBeenCalled()
      expect(choiceSheet()).toBeNull()
      expect(screen.queryByRole('button', { name: 'chat.clearPending' })).toBeNull()

      await screen.unmount()
      view = await render(<Workspace conversation={{ ...chat, title: 'Restored from backup' }} streaming={false} />)
      expect(view.getByLabelText('chat.inputAccessibility')).toHaveProp('value', text)
      expect(view.getAllByText(documents[0].name)).toHaveLength(1)
      expect(sendMessage).not.toHaveBeenCalled()
      await expect(restart().load(key)).resolves.toMatchObject({ content: text, documents })
      await expect(restart().loadDeferred!(key)).resolves.toBeNull()
    } else if (choice === 'queue' || choice === 'return queued draft') {
      await fireEvent.press(button('chat.intentQueue'))
      expect(choiceSheet()).toBeNull()
      expect(input()).toHaveProp('value', '')
      expect(screen.queryByTestId('composer-waiting-draft')).toBeNull()
      expect(sendMessage).not.toHaveBeenCalled()
      if (choice === 'return queued draft') {
        await fireEvent.press(button('chat.clearPending'))
        await waitFor(() => expect(input()).toHaveProp('value', text))
        expect(screen.getAllByText(documents[0].name)).toHaveLength(1)
        expect(screen.queryByRole('button', { name: 'chat.clearPending' })).toBeNull()
        await screen.rerender(<Workspace conversation={chat} streaming={false} />)
        expect(sendMessage).not.toHaveBeenCalled()
        await expect(restart().load(key)).resolves.toMatchObject({ content: text, documents })
      } else {
        await screen.rerender(<Workspace conversation={other} streaming={false} />)
        expect(sendMessage).not.toHaveBeenCalled()
        await screen.rerender(<Workspace conversation={chat} streaming={false} />)
        expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ conversation: expect.objectContaining({ id: key }), content: text,
          draftSubmissionId: saved!.submissionId, attachments: [expect.objectContaining({ id: documents[0].id, savedDocumentId: documents[0].documentId })] }))
        await screen.rerender(<Workspace conversation={chat} streaming={false} />)
        expect(sendMessage).toHaveBeenCalledTimes(1)
        await expect(restart().load(key)).resolves.toBeNull()
      }
      await expect(restart().loadDeferred!(key)).resolves.toBeNull()
    } else if (choice === 'interrupt with a missing document') {
      mockGetDocument.mockResolvedValueOnce(undefined)
      await fireEvent.press(button('chat.intentInterrupt'))
      expect(choiceSheet()).toBeNull()
      expect(stopStreaming.mock.calls).toEqual([[key]])
      expect(mockGetDocument).toHaveBeenCalledTimes(1)
      expect(mockGetDocument).toHaveBeenCalledWith(documents[0].documentId, expect.anything())
      expect(commitUserMessage).not.toHaveBeenCalled()
      expect(dispatchLegacyMessage).not.toHaveBeenCalled()
      expect(input()).toHaveProp('value', text)
      await expect(restart().load(key)).resolves.toMatchObject({ content: text, documents })
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'chat.savedDocuments.missing' }))
      expect(screen.getByText('chat.savedDocuments.missingAttachment')).toBeTruthy()
      const remove = button('chat.savedDocuments.removeMissingAttachment')
      expect(remove).toBeEnabled()
      await screen.rerender(<Workspace conversation={chat} streaming={false} />)
      await fireEvent.press(button('chat.savedDocuments.removeMissingAttachment'))
      expect(screen.queryByText('chat.savedDocuments.missingAttachment')).toBeNull()
      expect(input()).toHaveProp('value', text)
      await fireEvent.press(button('chat.sendMessage'))
      expect(mockGetDocument).toHaveBeenCalledTimes(1)
      expect(commitUserMessage).toHaveBeenCalledTimes(1)
      expect(commitUserMessage).toHaveBeenCalledWith(key, expect.objectContaining({ content: text }))
      expect(dispatchLegacyMessage).toHaveBeenCalledTimes(1)
    } else {
      if (choice !== 'reopen without choosing') {
        await fireEvent.press(button('chat.intentQueue'))
        expect(choiceSheet()).toBeNull()
        expect(input()).toHaveProp('value', '')
        expect(screen.queryByTestId('composer-waiting-draft')).toBeNull()
        await expect(restart().loadDeferred!(key)).resolves.toMatchObject({ content: text, documents, submissionId: saved!.submissionId })
        if (choice === 'cold reopen during dispatch') {
          await screen.rerender(<Workspace conversation={chat} streaming={false} />)
          expect(sendMessage).toHaveBeenCalledTimes(1)
          expect(screen.queryByRole('button', { name: 'chat.clearPending' })).toBeNull()
          expect(screen.queryByTestId('composer-waiting-draft')).toBeNull()
          expect(input()).toHaveProp('value', '')
        }
      }
      await screen.unmount()
      view = undefined
      notifyConversationComposerDraftReset()
      releaseConversationComposerDraftPersistence(persistence)
      persistence = restart()
      bindConversationComposerDraftPersistence(persistence)
      const reopened = view = await render(<Workspace conversation={chat} streaming={false} />)
      expect(reopened.getByLabelText('chat.inputAccessibility')).toHaveProp('value', text)
      expect(reopened.getAllByText(documents[0].name)).toHaveLength(1)
      expect(reopened.queryByTestId('chat-streaming-intent-sheet')).toBeNull()
      expect(sendMessage).toHaveBeenCalledTimes(choice === 'cold reopen during dispatch' ? 1 : 0)
      if (choice === 'reopen without choosing') expect(storage.write).toHaveBeenCalledTimes(2)
    }
    expect(restoreViaSession).not.toHaveBeenCalled()
    expect(stopStreaming).toHaveBeenCalledTimes(choice === 'interrupt with a missing document' ? 1 : 0)
  } finally {
    finishWrite()
    finishParking()
    await act(finishRead)
    await view?.unmount()
    notifyConversationComposerDraftReset()
    await act(async () => finishDispatch())
    releaseConversationComposerDraftPersistence(persistence)
    mockGetDocument.mockReset()
    platform.restore()
  }
})

function QueueWorkspace({ chat, streaming, sendMessage, onSendFailure }: {
  chat: Conversation
  streaming: boolean
  sendMessage: (input: ConversationMessageInput) => Promise<void>
  onSendFailure?: (saved: boolean) => void
}) {
  const session = useChatWorkspaceDraftSession(chat.id)
  usePendingStreamingMessageDispatch({ ...session, active: true, conversation: chat, isStreaming: streaming,
    onApplyStarter: session.applyQuickStartDraft, onSendFailure, sendMessage })
  const actions = useChatStreamingSubmitActions({ ...session, conversation: chat, requestedOutput: 'auto', sendMessage,
    getLatestConversation: () => chat, scrollToLatestMessage: () => {}, stopStreaming: () => {} })
  return <ChatWorkspaceDraftContext.Provider value={session}>
    <Composer key={chat.id} draftPersistenceKey={chat.id} streaming={streaming} onSend={actions.submit}
      onSendWhileStreaming={actions.submitWhileStreaming} utilitiesOpen
      pendingNotice={session.pendingStreamingMessage ? 'Waiting to send' : undefined}
      onClearPending={() => cancelPendingStreamingMessage({ pending: session.pendingStreamingMessage,
        setPendingStreamingMessage: session.setPendingStreamingMessage, onApplyStarter: session.applyQuickStartDraft })}
      initialDraft={session.quickStartDraft?.content} initialAttachments={session.quickStartDraft?.attachments}
      initialDraftKey={session.quickStartDraft?.key} restoreInitialDraftIfEmpty={session.quickStartDraft?.restoreIfEmpty}
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
    {session.intentDraft ? <StreamingIntentSheet draft={session.intentDraft} insets={{ top: 0, bottom: 0, left: 0, right: 0 }}
      keyboardLift={0} onCancel={actions.cancelStreamingIntent} onChoose={actions.applyStreamingIntent} /> : null}
  </ChatWorkspaceDraftContext.Provider>
}

it.each(['cancellation', 'dispatch failure'] as const)(
  'warns before leaving while a queued photo waits behind a newer Web draft after %s', async outcome => {
    jest.useFakeTimers()
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const browser = new EventTarget()
    Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
    const warns = () => !browser.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    const key = 'web-waiting-photo'
    const chat: Conversation = { id: key, title: 'Chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
      temperature: 0.7, maxTokens: 128, messages: [], createdAt: 1, updatedAt: 1 }
    const photo: Attachment = { id: 'photo', type: 'image', uri: 'blob:temporary', name: 'Sign.png', mimeType: 'image/png', size: 4, base64: 'iVBORw==' }
    const { restart, finishRead, storage } = delayDraftRead(key, 'Read the sign', [])
    const persistence = restart()
    const sendMessage = jest.fn(async (input: ConversationMessageInput) => { input.onUserMessageCommitted?.(input.draftSubmissionId ?? 'fixture-message') })
    if (outcome === 'dispatch failure') sendMessage.mockRejectedValueOnce(new Error('Offline'))
    const onSendFailure = jest.fn()
    const workspace = (streaming: boolean) => <QueueWorkspace chat={chat} streaming={streaming} sendMessage={sendMessage} onSendFailure={onSendFailure} />
    bindConversationComposerDraftPersistence(persistence)
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      const home = view = await render(workspace(true))
      await act(finishRead)
      expect(warns()).toBe(false)
      jest.mocked(pickImage).mockResolvedValueOnce(photo)
      await fireEvent.press(home.getByRole('button', { name: 'chat.attachImage' }))
      await fireEvent.press(home.getByRole('button', { name: 'chat.sendMessage' }))
      await fireEvent.press(home.getByRole('button', { name: 'chat.intentQueue' }))
      await fireEvent.changeText(home.getByLabelText('chat.inputAccessibility'), 'New draft')
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      await expect(restart().load(key)).resolves.toMatchObject({ content: 'New draft' })
      expect(warns()).toBe(true)
      if (outcome === 'cancellation') await fireEvent.press(home.getByRole('button', { name: 'chat.clearPending' }))
      else await home.rerender(workspace(false))
      const attempts = outcome === 'cancellation' ? 0 : 1
      expect(onSendFailure).toHaveBeenCalledTimes(attempts)
      expect(home.getByTestId('composer-waiting-draft')).toBeVisible()
      expect(home.queryByText(photo.name)).toBeNull()
      expect(warns()).toBe(true)
      await home.unmount()
      view = undefined
      expect(warns()).toBe(true)

      const reopened = view = await render(workspace(false))
      expect(reopened.getByLabelText('chat.inputAccessibility')).toHaveProp('value', 'New draft')
      await fireEvent.press(reopened.getByRole('button', { name: 'chat.sendMessage' }))
      expect(sendMessage).toHaveBeenNthCalledWith(attempts + 1, expect.objectContaining({ content: 'New draft', attachments: [] }))
      expect(reopened.getByLabelText('chat.inputAccessibility')).toHaveProp('value', 'Read the sign')
      expect(reopened.getByText(photo.name)).toBeVisible()
      expect(warns()).toBe(true)
      await fireEvent.press(reopened.getByRole('button', { name: 'chat.sendMessage' }))
      expect(sendMessage).toHaveBeenNthCalledWith(attempts + 2, expect.objectContaining({ content: 'Read the sign', attachments: [photo] }))
      expect(sendMessage).toHaveBeenCalledTimes(attempts + 2)
      expect(warns()).toBe(false)
      expect(JSON.stringify(storage.write.mock.calls)).not.toContain(photo.base64)
    } finally {
      await act(finishRead)
      await view?.unmount()
      notifyConversationComposerDraftReset()
      releaseConversationComposerDraftPersistence(persistence)
      platform.restore()
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
      else Reflect.deleteProperty(globalThis, 'window')
      jest.useRealTimers()
    }
  },
)

it.each([
  { kind: 'photo', os: 'web', outcome: 'failure', later: 'text', route: 'stay' },
  { kind: 'photo', os: 'web', outcome: 'failure', later: 'photo', route: 'stay' },
  { kind: 'photo', os: 'web', outcome: 'failure', later: 'text', route: 'leave' },
  { kind: 'photo', os: 'web', outcome: 'failure', later: 'text', route: 'return' },
  { kind: 'photo', os: 'web', outcome: 'failure', later: 'none', route: 'leave' },
  { kind: 'photo', os: 'web', outcome: 'failure', later: 'cleared', route: 'leave' },
  { kind: 'photo', os: 'web', outcome: 'reset', later: 'text', route: 'leave' },
  { kind: 'photo', os: 'web', outcome: 'reset', later: 'text', route: 'return' },
  { kind: 'photo', os: 'web', outcome: 'commit', later: 'text', route: 'stay' },
  { kind: 'photo', os: 'web', outcome: 'commit', later: 'none', route: 'leave' },
  { kind: 'photo', os: 'android', outcome: 'failure', later: 'text', route: 'stay' },
  { kind: 'photo', os: 'android', outcome: 'failure', later: 'text', route: 'leave' },
  { kind: 'photo', os: 'android', outcome: 'commit', later: 'none', route: 'leave' },
  { kind: 'text', os: 'web', outcome: 'failure', later: 'text', route: 'stay' },
  { kind: 'text', os: 'web', outcome: 'failure', later: 'text', route: 'leave' },
  { kind: 'text', os: 'web', outcome: 'failure', later: 'photo', route: 'stay' },
  { kind: 'text', os: 'web', outcome: 'commit', later: 'text', route: 'leave' },
  { kind: 'text', os: 'android', outcome: 'failure', later: 'text', route: 'return' },
  { kind: 'text', os: 'android', outcome: 'failure', later: 'cleared', route: 'leave' },
] as const)('isolates a direct $kind on $os after $outcome (later draft: $later, $route)', async ({ kind, os, outcome, later, route }) => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', os)
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const browser = new EventTarget()
  if (os === 'web') Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  const warns = () => !browser.dispatchEvent(new Event('beforeunload', { cancelable: true }))
  const key = 'direct-submission'
  const chat: Conversation = { id: key, title: 'Chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
    temperature: 0.7, maxTokens: 128, messages: [], createdAt: 1, updatedAt: 1 }
  const photo: Attachment = { id: 'direct-photo', type: 'image', uri: 'blob:temporary', name: 'Sign.png', mimeType: 'image/png', size: 4, base64: 'iVBORw==' }
  const other = { ...photo, id: 'new-photo', name: 'Other.png', uri: 'blob:other' }
  const files = kind === 'photo' ? [photo] : []
  const caption = kind === 'text' ? 'First question' : later === 'photo' ? '' : 'Read the sign'
  const { restart, finishRead, storage } = delayDraftRead(key, caption, [])
  const persistence = restart()
  const pending = Promise.withResolvers<void>()
  const sendMessage = jest.fn(async (input: ConversationMessageInput) => { input.onUserMessageCommitted?.(input.draftSubmissionId ?? 'fixture') })
    .mockImplementationOnce(() => pending.promise)
  const workspace = () => <QueueWorkspace chat={chat} streaming={false} sendMessage={sendMessage} />
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const home = view = await render(workspace())
    await act(finishRead)
    if (kind === 'photo') {
      jest.mocked(pickImage).mockResolvedValueOnce(photo)
      await fireEvent.press(home.getByRole('button', { name: 'chat.attachImage' }))
    }
    await fireEvent.press(home.getByRole('button', { name: 'chat.sendMessage' }))
    const sent = sendMessage.mock.calls[0][0]
    expect(sent).toMatchObject({ content: caption, attachments: files })
    expect(home.queryByText(photo.name)).toBeNull()
    if (later === 'text' || later === 'cleared') {
      await fireEvent.changeText(home.getByLabelText('chat.inputAccessibility'), 'Next question')
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      await expect(restart().load(key)).resolves.toMatchObject({ content: 'Next question' })
      if (later === 'cleared') await fireEvent.changeText(home.getByLabelText('chat.inputAccessibility'), '')
    } else if (later === 'photo') {
      jest.mocked(pickImage).mockResolvedValueOnce(other)
      await fireEvent.press(home.getByRole('button', { name: 'chat.attachImage' }))
    }
    const nextText = route === 'return' ? 'Edited after return' : later === 'text' ? 'Next question' : ''
    if (route !== 'stay') {
      await home.unmount()
      view = undefined
      expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
      if (route === 'return') {
        view = await render(workspace())
        expect(view.queryByText(photo.name)).toBeNull()
        await fireEvent.changeText(view.getByLabelText('chat.inputAccessibility'), nextText)
      }
    }
    const protectedDuringSend = warns()
    if (outcome === 'reset') {
      await act(async () => { await persistence.clear(); notifyConversationComposerDraftReset() })
      expect(warns()).toBe(false)
    }
    if (outcome === 'commit') {
      await act(() => sent.onUserMessageCommitted?.('different-id'))
      expect(warns()).toBe(os === 'web')
      expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
      await act(() => sent.onUserMessageCommitted?.(sent.draftSubmissionId ?? 'fixture'))
      expect(warns()).toBe(false)
      if (!view) expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
    }
    await act(async () => { pending.reject(new Error('Write or reply failed')); await pending.promise.catch(() => {}) })
    if (!view) view = await render(workspace())
    const screen = view
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    const send = () => fireEvent.press(screen.getByRole('button', { name: 'chat.sendMessage' }))
    const hasNext = (later === 'text' || later === 'photo') && outcome !== 'reset'
    if (hasNext) {
      expect(input()).toHaveProp('value', nextText)
      if (later === 'photo') expect(screen.getByText(other.name)).toBeVisible()
      expect(screen.queryByText(photo.name)).toBeNull()
      expect(!!screen.queryByTestId('composer-waiting-draft')).toBe(outcome === 'failure')
      await send()
      expect(sendMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({ content: nextText, attachments: later === 'photo' ? [other] : [] }))
    }
    if (outcome === 'failure') {
      expect(input()).toHaveProp('value', caption)
      if (kind === 'photo') expect(screen.getByText(photo.name)).toBeVisible()
      else await expect(restart().load(key)).resolves.toMatchObject({ content: caption })
      expect(warns()).toBe(os === 'web' && kind === 'photo')
      await send()
      expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ content: caption, attachments: files }))
    }
    expect(input()).toHaveProp('value', '')
    expect(screen.queryByTestId('composer-waiting-draft')).toBeNull()
    expect(screen.queryByText(photo.name)).toBeNull()
    expect(sendMessage).toHaveBeenCalledTimes(1 + Number(hasNext) + Number(outcome === 'failure'))
    expect(warns()).toBe(false)
    expect(protectedDuringSend).toBe(os === 'web')
    expect(JSON.stringify(storage.write.mock.calls)).not.toContain(photo.base64)
  } finally {
    await act(async () => { pending.resolve(); await pending.promise.catch(() => {}); finishRead() })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
    if (os === 'web') {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
      else Reflect.deleteProperty(globalThis, 'window')
    }
    jest.useRealTimers()
  }
})

it('keeps a document from another tab after a Web image-only send is rejected', async () => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() })
  const key = 'web-rejected-photo'
  const { storage, finishRead } = delayDraftRead(key, 'Previous text', [])
  const open = () => createConversationComposerDraftPersistence({ now: () => 100,
    storage: { ...storage, runExclusive: async <T,>(work: () => Promise<T>) => work() } })
  const persistence = open()
  const doc = { id: 'other', documentId: 'other-doc', name: 'Notes' }
  const image: Attachment = { id: 'photo', type: 'image', uri: 'blob:temporary', name: 'Sign.png', mimeType: 'image/png', size: 4, base64: 'iVBORw==' }
  const onSend = jest.fn(() => false as const)
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} utilitiesOpen onSend={onSend}
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(finishRead)
    const input = screen.getByLabelText('chat.inputAccessibility')
    await open().save(key, 'Another tab', undefined, [doc])
    await fireEvent.changeText(input, 'Local edit')
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    await expect(open().load(key)).resolves.toMatchObject({ content: 'Local edit', documents: [doc] })
    expect(screen.queryByText(doc.name)).toBeNull()
    jest.mocked(pickImage).mockResolvedValueOnce(image)
    await fireEvent.press(screen.getByRole('button', { name: 'chat.attachImage' }))
    await fireEvent.changeText(input, '')
    await fireEvent.press(screen.getByRole('button', { name: 'chat.sendMessage' }))
    expect(onSend).toHaveBeenCalledWith('', [image], expect.any(String))
    expect(screen.getByText(image.name)).toBeVisible()
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    await expect(open().load(key)).resolves.toMatchObject({ content: '', documents: [doc] })
  } finally {
    await act(finishRead)
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    jest.useRealTimers()
  }
})

it.each([
  { os: 'android', caption: '' }, { os: 'android', caption: 'Read the sign' },
  { os: 'web', caption: '' }, { os: 'web', caption: 'Read the sign' },
] as const)('sends a queued image once in the original chat after remount on $os (caption: "$caption")', async ({ os, caption }) => {
  const platform = jest.replaceProperty(Platform, 'OS', os)
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  if (os === 'web') Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() })
  const key = 'queued-image'
  const chat: Conversation = { id: key, title: 'Chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
    temperature: 0.7, maxTokens: 128, messages: [], createdAt: 1, updatedAt: 1 }
  const image: Attachment = { id: 'photo', type: 'image', uri: 'blob:temporary', name: 'Sign.png', mimeType: 'image/png', size: 4, base64: 'iVBORw==' }
  const { restart, finishRead, storage } = delayDraftRead(key, 'Discard this old text', [])
  const persistence = restart()
  const sendMessage = jest.fn(async (input: ConversationMessageInput) => { input.onUserMessageCommitted?.(input.draftSubmissionId ?? 'fixture-message') })
  const workspace = (conversation: Conversation, streaming: boolean) => <QueueWorkspace chat={conversation} streaming={streaming} sendMessage={sendMessage} />
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const home = view = await render(workspace(chat, true))
    await act(finishRead)
    const input = home.getByLabelText('chat.inputAccessibility')
    expect(input).toHaveProp('value', 'Discard this old text')
    jest.mocked(pickImage).mockResolvedValueOnce(image)
    await fireEvent.press(home.getByRole('button', { name: 'chat.attachImage' }))
    await fireEvent.changeText(input, caption)
    await fireEvent.press(home.getByRole('button', { name: 'chat.sendMessage' }))
    await fireEvent.press(home.getByRole('button', { name: 'chat.intentQueue' }))
    expect(home.queryByText(image.name)).toBeNull()
    await home.rerender(workspace({ ...chat, id: 'other' }, false))
    expect(home.queryByText(image.name)).toBeNull()
    expect(sendMessage).not.toHaveBeenCalled()
    await home.unmount()
    view = undefined

    const detail = view = await render(workspace(chat, false))
    await detail.rerender(workspace(chat, false))
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ conversation: chat, content: caption, attachments: [image] }))
    expect(detail.queryByText(image.name)).toBeNull()
    expect(detail.getByLabelText('chat.inputAccessibility')).toHaveProp('value', '')
    expect(JSON.stringify(storage.write.mock.calls)).not.toContain(image.base64)
    await expect(restart().load(key)).resolves.toBeNull()
    await expect(restart().loadDeferred?.(key)).resolves.toBeNull()
  } finally {
    await act(finishRead)
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
    if (os === 'web') {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
      else Reflect.deleteProperty(globalThis, 'window')
    }
  }
})

it.each([
  { os: 'android', reopening: 'route remount' },
  { os: 'android', reopening: 'cold reopen' },
  { os: 'android', reopening: 'cold reopen before dispatch' },
  { os: 'web', reopening: 'cold reopen' },
  { os: 'web', reopening: 'cold reopen before dispatch' },
] as const)('keeps a queued turn and a separate saved-document draft on $os through $reopening', async ({ os, reopening }) => {
  const platform = jest.replaceProperty(Platform, 'OS', os)
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  if (os === 'web') Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() })
  const key = `failed-queue-${os}-${reopening}`
  const queuedText = 'Earlier question about the report.'
  const newText = 'Later question about the note.'
  const report = { id: 'saved-document:report', documentId: 'report', name: 'Saved report.txt' }
  const note = { id: 'saved-document:note', documentId: 'note', name: 'Saved note.txt' }
  const { restart, finishRead } = delayDraftRead(key, queuedText, [report])
  let persistence = restart()
  const chat: Conversation = { id: key, title: 'Chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
    temperature: 0.7, maxTokens: 128, messages: [], createdAt: 1, updatedAt: 1 }
  const dispatched = reopening === 'cold reopen before dispatch' ? 0 : 1
  const sendMessage = jest.fn(async (input: ConversationMessageInput) => {
    input.onUserMessageCommitted?.(input.draftSubmissionId ?? 'fixture-message')
  })
  if (dispatched) sendMessage.mockRejectedValueOnce(new Error('Could not read the queued document'))
  const onSendFailure = jest.fn()
  function Workspace({ streaming }: { streaming: boolean }) {
    return <QueueWorkspace chat={chat} streaming={streaming} sendMessage={sendMessage} onSendFailure={onSendFailure} />
  }
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  const input = () => view!.getByLabelText('chat.inputAccessibility')
  const press = (name: string) => fireEvent.press(view!.getByRole('button', { name }))
  try {
    view = await render(<Workspace streaming />)
    await act(finishRead)
    expect(input()).toHaveProp('value', queuedText)
    await press('chat.sendMessage')
    await press('chat.intentQueue')
    expect(input()).toHaveProp('value', '')
    expect(sendMessage).not.toHaveBeenCalled()

    await fireEvent.changeText(input(), newText)
    await press('chat.savedDocuments.title')
    await press('Add saved note')
    if (dispatched) await view.rerender(<Workspace streaming={false} />)
    expect(onSendFailure).toHaveBeenCalledTimes(dispatched)
    expect(input()).toHaveProp('value', newText)
    expect(!!view.queryByTestId('composer-waiting-draft')).toBe(!!dispatched)
    await view.unmount()
    view = undefined
    await expect(restart().load(key)).resolves.toMatchObject({ content: newText, documents: [note] })
    if (reopening !== 'route remount') {
      notifyConversationComposerDraftReset()
      releaseConversationComposerDraftPersistence(persistence)
      persistence = restart()
      bindConversationComposerDraftPersistence(persistence)
    }

    view = await render(<Workspace streaming={false} />)
    expect(input()).toHaveProp('value', newText)
    expect(view.getByText(note.name)).toBeTruthy()
    expect(view.queryByText(report.name)).toBeNull()
    expect(sendMessage).toHaveBeenCalledTimes(dispatched)
    await press('chat.sendMessage')
    expect(sendMessage).toHaveBeenNthCalledWith(dispatched + 1, expect.objectContaining({ content: newText,
      attachments: [expect.objectContaining({ savedDocumentId: note.documentId })] }))
    await waitFor(() => expect(input()).toHaveProp('value', queuedText))
    expect(view.getByText(report.name)).toBeTruthy()
    expect(view.queryByText(note.name)).toBeNull()
    expect(sendMessage).toHaveBeenCalledTimes(dispatched + 1)
    await press('chat.sendMessage')
    expect(sendMessage).toHaveBeenNthCalledWith(dispatched + 2, expect.objectContaining({ content: queuedText,
      attachments: [expect.objectContaining({ savedDocumentId: report.documentId })] }))
    await expect(restart().load(key)).resolves.toBeNull()
  } finally {
    await act(finishRead)
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
    if (os === 'web') {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
      else Reflect.deleteProperty(globalThis, 'window')
    }
  }
})

it.each([
  { interaction: 'typing' },
  { interaction: 'typing and pressing Send', pressesSend: true },
  { interaction: 'typing and retrying a failed read', readFails: true },
  { interaction: 'typing and stopping generation with six saved documents', stops: true, atDocumentLimit: true },
])('keeps the saved document after $interaction before draft restore', async ({ pressesSend, readFails, stops, atDocumentLimit }) => {
  jest.useFakeTimers()
  const key = 'delayed-draft-restore'
  const document = { id: 'attachment-a', documentId: 'document-a', name: 'Saved notes.txt' }
  const documents = atDocumentLimit ? [document, ...Array.from({ length: CONVERSATION_TEXT_ATTACHMENT_COUNT_LIMIT - 1 }, (_, index) => ({
    id: `attachment-${index}`, documentId: `document-${index}`, name: `Notes ${index}.txt`,
  }))] : [document]
  const newText = 'Compare the two examples in the saved notes.'
  const { originalDraft, storage: { read }, restart, finishRead, readStored } = delayDraftRead(key, 'Previously saved text', documents, readFails)
  const persistence = restart()
  const onSend = jest.fn(async () => {})
  const onStop = jest.fn()
  const composer = (streaming = false) => <Composer draftPersistenceKey={key} onSend={onSend} onStop={onStop} streaming={streaming}
    utilitiesOpen viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  bindConversationComposerDraftPersistence(persistence)
  if (readFails) retainConversationDraftRecovery(key, { attachments: [{ id: document.id, savedDocumentId: document.documentId,
    type: 'text', name: document.name, uri: '', mimeType: 'text/plain', size: 0 }] })
  let view: Awaited<ReturnType<typeof render>> | undefined

  try {
    const rendered = await render(composer(stops))
    view = rendered
    const input = () => rendered.getByLabelText('chat.inputAccessibility')
    const send = () => rendered.getByRole('button', { name: 'chat.sendMessage' })
    const savedDocuments = () => rendered.getByRole('button', { name: 'chat.savedDocuments.title' })
    expect(read).toHaveBeenCalledTimes(1)
    await fireEvent.changeText(input(), newText)
    expect(input()).toHaveProp('value', newText)
    expect(savedDocuments()).toBeDisabled()
    const attachFile = rendered.getByRole('button', { name: 'chat.attachFile' })
    expect(attachFile).toBeEnabled()
    if (stops) {
      await fireEvent.press(rendered.getByRole('button', { name: 'chat.stopGenerating' }))
      expect(onStop).toHaveBeenCalledTimes(1)
      expect(onSend).not.toHaveBeenCalled()
      await rendered.rerender(composer())
    }
    if (pressesSend) {
      const temporary = { id: 'temporary-note', type: 'text' as const, name: 'Temporary note.txt', uri: 'file:///temporary-note.txt', mimeType: 'text/plain', size: 5 }
      jest.mocked(pickDocument).mockResolvedValueOnce(temporary)
      await fireEvent.press(attachFile)
      expect(rendered.getByText(temporary.name)).toBeTruthy()
      await fireEvent.press(rendered.getByRole('button', { name: 'chat.removeAttachment' }))
      expect(rendered.queryByText(temporary.name)).toBeNull()
      await fireEvent.press(send())
      expect(onSend).not.toHaveBeenCalled()
    }
    if (readFails) {
      expect(rendered.getByRole('alert')).toHaveTextContent('chat.draftRestoreFailed')
      const removeCached = rendered.getByRole('button', { name: 'chat.removeAttachment' })
      expect(removeCached).toBeDisabled()
      await fireEvent.press(removeCached)
      expect(rendered.getByText(document.name)).toBeTruthy()
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(readStored()?.drafts).toEqual([originalDraft])
      await fireEvent.press(rendered.getByRole('button', { name: 'common.retry' }))
      expect(read).toHaveBeenCalledTimes(2)
    }

    expect(onSend).not.toHaveBeenCalled()
    await act(finishRead)
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect(await restart().load(key)).toMatchObject({ content: newText, documents })
    expect(input()).toHaveProp('value', newText)
    expect(rendered.getByText(document.name)).toBeTruthy()
    expect(rendered.queryByText('chat.draftRestoreFailed')).toBeNull()
    expect(send()).toBeEnabled()
    if (atDocumentLimit) expect(savedDocuments()).toBeDisabled()
    else expect(savedDocuments()).toBeEnabled()
    if (pressesSend) {
      await fireEvent.press(send())
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onSend).toHaveBeenCalledWith(newText, [expect.objectContaining({ id: document.id, savedDocumentId: document.documentId })],
        expect.stringMatching(/^composer-/))
    }
  } finally {
    await act(finishRead)
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    jest.useRealTimers()
  }
})

it.each(['composer', 'context review'] as const)('keeps the rejected draft and document when edited during capture from %s', async surface => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const key = 'typing-during-document-capture'
  const text = 'Compare the private appendix with last month.'
  const nextText = 'Suggest a meeting title.'
  const document = { id: 'saved-document:annex', documentId: 'annex', name: 'Private appendix.txt' }
  const { restart, finishRead } = delayDraftRead(key, text, [document])
  const persistence = restart()
  let rejectRead!: (error: Error) => void
  const reading = new Promise<never>((_resolve, reject) => { rejectRead = reject })
  const readDocument = jest.fn(() => reading)
  const commitUserMessage = jest.fn()
  const dispatchLegacyMessage = jest.fn()
  const conversation: Conversation = { id: key, title: 'Chat', providerId: 'unused', model: 'unused', systemPrompt: '',
    temperature: 0, maxTokens: 500, createdAt: 1, updatedAt: 2, messages: [] }
  const controller = createConversationMessageController({
    prepareAttachments: attachments => captureConversationTextAttachments(attachments, readDocument),
    createMessageId: () => 'test-message', now: () => 3, normalizeContent: content => content,
    estimateTextTokens: jest.fn(), buildEstimatedUsage: jest.fn(), dispatchLegacyMessage,
    store: { commitUserMessage, getConversation: () => conversation, getPendingHistoryRemoval: () => undefined, setError: jest.fn() },
  })
  const onSend = jest.fn((content: string, attachments: Attachment[], draftSubmissionId?: string) => sendActiveChatMessage({
    conversation, content, attachments, draftSubmissionId, requestedOutput: 'reply', sendMessage: controller.send,
  }))
  let readDraft: ReturnType<typeof useReadChatContextDraft>
  function ContextReview() {
    readDraft = useReadChatContextDraft()
    return null
  }
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined

  try {
    const screen = view = await render(<ChatContextDraftProvider scopeKey={key}>
      <Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
        horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
      <ContextReview />
    </ChatContextDraftProvider>)
    await act(finishRead)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    const send = () => screen.getByRole('button', { name: 'chat.sendMessage' })
    const reviewedAttachment = readDraft!()!.textAttachments![0]
    const removeFromReview = () => readDraft!()?.removeTextAttachment?.(reviewedAttachment)
    expect(input()).toHaveProp('value', text)
    expect(screen.getByText(document.name)).toBeTruthy()

    if (surface === 'context review') {
      await act(async () => {
        const pressed = fireEvent.press(send())
        removeFromReview()
        await pressed
      })
    } else await fireEvent.press(send())
    expect(readDocument).toHaveBeenCalledWith(document.documentId, expect.anything())
    expect(input()).toHaveProp('value', text)
    expect(input()).toHaveProp('editable', false)
    expect(readDraft?.()?.removeTextAttachment).toBeUndefined()
    if (surface === 'composer') {
      const removeDocument = screen.getByRole('button', { name: 'chat.removeAttachment' })
      expect(removeDocument).toBeDisabled()
      await fireEvent.press(removeDocument)
      await fireEvent.changeText(input(), nextText)
    }
    await act(async () => { rejectRead(new Error('fixture: saved document read failed')); await reading.catch(() => undefined) })

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(commitUserMessage).not.toHaveBeenCalled()
    expect(dispatchLegacyMessage).not.toHaveBeenCalled()
    expect(await restart().load(key)).toMatchObject({ content: text, documents: [document] })
    expect(screen.getByText(document.name)).toBeTruthy()
    expect(input()).toHaveProp('value', text)
    expect(input()).toHaveProp('editable', true)
    expect(send()).toBeEnabled()
    await fireEvent.press(send())
    expect(onSend).toHaveBeenCalledTimes(2)
    expect(onSend.mock.calls[1].slice(0, 2)).toEqual(onSend.mock.calls[0].slice(0, 2))
    if (surface === 'context review') {
      await act(() => { expect(removeFromReview()).toBe(true) })
      expect(screen.queryByText(document.name)).toBeNull()
      expect(input()).toHaveProp('value', text)
      const remainingDraft = await restart().load(key)
      expect(remainingDraft).toMatchObject({ content: text })
      expect(remainingDraft).not.toHaveProperty('documents')
    }
  } finally {
    await act(async () => { rejectRead(new Error('fixture cleanup')); await reading.catch(() => undefined) })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
  }
})

function openDocumentSendDatabase(filename = ':memory:') {
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite')
  const native = new DatabaseSync(filename)
  const parameters = (values: readonly SqliteValue[]) => values.map(value => typeof value === 'boolean' ? Number(value) : value)
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, values = []) {
      const result = native.prepare(sql).run(...parameters(values))
      return { changes: Number(result.changes), lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return (native.prepare(sql).get(...parameters(values)) ?? null) as Row | null
    },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return native.prepare(sql).all(...parameters(values)) as Row[]
    },
  }
  const database: SqliteDatabase = { ...executor, async transaction(work) {
    native.exec('BEGIN IMMEDIATE')
    try { const result = await work(executor); native.exec('COMMIT'); return result }
    catch (error) { native.exec('ROLLBACK'); throw error }
  } }
  return { databaseProvider: { get: async () => database }, close: () => native.close() }
}

async function openDocumentDraftStorage(filename: string) {
  const { databaseProvider, close } = openDocumentSendDatabase(filename)
  try {
    const database = await databaseProvider.get()
    await database.exec('CREATE TABLE IF NOT EXISTS fixture_application_records (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    const removeItem = async (key: string) => { await database.run('DELETE FROM fixture_application_records WHERE key = ?', [key]) }
    const storage = createAsyncStorageApplicationRecordStorage({
      async getItem(key) {
        const row = await database.getFirst<{ value: string }>('SELECT value FROM fixture_application_records WHERE key = ?', [key])
        return row?.value ?? null
      },
      async setItem(key, value) {
        await database.run('INSERT OR REPLACE INTO fixture_application_records (key, value) VALUES (?, ?)', [key, value])
      },
      removeItem,
      async multiRemove(keys) { for (const key of keys) await removeItem(key) },
    })
    const records = createApplicationDataRecordRuntime({ storage, reportFailure: jest.fn() })
    return {
      close,
      readSerializedDrafts: () => storage.read(APPLICATION_DATA_STORAGE_KEYS.COMPOSER_DRAFTS),
      openDraftOwner(conversations: ReturnType<typeof createSqliteConversationRepository>) {
        return createConversationComposerDraftPersistence({
          hasAcceptedSubmission: (key, id) => conversations.hasAcceptedComposerSubmission(id, key),
          readDraftOwner: key => conversations.readComposerDraftOwner(key),
          storage: {
            read: () => records.read('COMPOSER_DRAFTS'),
            write: value => records.write('COMPOSER_DRAFTS', value),
            remove: () => records.remove('COMPOSER_DRAFTS'),
          },
        })
      },
    }
  } catch (error) { close(); throw error }
}

it.each(['background', 'active'] as const)('keeps a restored Android document reference when the editor mounts while %s', async appState => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const previousState = AppState.currentState
  AppState.currentState = appState
  const application = openDocumentSendDatabase()
  const drafts = await openDocumentDraftStorage(':memory:')
  const conversations = createSqliteConversationRepository(application.databaseProvider)
  const persistence = drafts.openDraftOwner(conversations)
  const key = 'restored-draft-while-backgrounded'
  const document = { id: 'saved-document:note', documentId: 'note', name: 'Saved note.txt' }
  const priorContent = 'Previously persisted text.'
  const editedContent = 'Late native input with the restored document.'
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    await persistence.save(key, priorContent, undefined, [document])
    bindConversationComposerDraftPersistence(persistence)
    const onSend = jest.fn()
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const editor = screen.getByLabelText('chat.inputAccessibility')
    expect(editor).toHaveProp('value', priorContent)
    expect(screen.getByText(document.name)).toBeTruthy()
    // The background event was delivered before this editor subscribed.
    await fireEvent.changeText(editor, editedContent)
    const read = async () => drafts.openDraftOwner(conversations).load(key)
    expect(await read()).toMatchObject({ content: appState === 'background' ? editedContent : priorContent, documents: [document] })
    if (appState === 'active') {
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(await read()).toMatchObject({ content: editedContent, documents: [document] })
    }
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    await persistence.load(key)
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    drafts.close()
    application.close()
    AppState.currentState = previousState
    platform.restore()
    jest.useRealTimers()
  }
})

it.each(['background', 'resumed', 'active'] as const)('saves only new Android input after a successful draft clear while %s', async scenario => {
  jest.useFakeTimers()
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const previousState = AppState.currentState
  AppState.currentState = 'active'
  const subscriptions = jest.mocked(AppState.addEventListener).mock.calls
  const initialSubscriptions = subscriptions.length
  const changeState = (state: AppStateStatus) => {
    AppState.currentState = state
    for (const [type, listener] of subscriptions.slice(initialSubscriptions)) if (type === 'change') listener(state)
  }
  const application = openDocumentSendDatabase()
  const drafts = await openDocumentDraftStorage(':memory:')
  const conversations = createSqliteConversationRepository(application.databaseProvider)
  const persistence = drafts.openDraftOwner(conversations)
  const key = 'new-input-after-successful-draft-clear'
  const document = { id: 'saved-document:cleared', documentId: 'cleared', name: 'Cleared note.txt' }
  const editedContent = 'New input after clearing the old draft.'
  const read = () => drafts.openDraftOwner(conversations).load(key)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    await persistence.save(key, 'Old text to clear.', undefined, [document])
    bindConversationComposerDraftPersistence(persistence)
    const onSend = jest.fn()
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const editor = screen.getByLabelText('chat.inputAccessibility')
    expect(editor).toHaveProp('value', 'Old text to clear.')
    expect(screen.getByText(document.name)).toBeTruthy()
    await act(() => resetConversationComposerDrafts(async () => {
      if (scenario !== 'active') changeState('background')
      if (scenario === 'resumed') changeState('active')
      await persistence.clear()
    }))
    expect(editor).toHaveProp('value', '')
    expect(screen.queryByText(document.name)).toBeNull()
    expect(await read()).toBeNull()

    // Clearing the draft does not deliver a new AppState event.
    await fireEvent.changeText(editor, editedContent)
    const expected = { key, content: editedContent, updatedAt: expect.any(Number), recoveryGeneration: '0' }
    expect(await read()).toEqual(scenario === 'background' ? expected : null)
    if (scenario !== 'background') {
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(await read()).toEqual(expected)
    }
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    await persistence.load(key)
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    drafts.close()
    application.close()
    AppState.currentState = previousState
    platform.restore()
    jest.useRealTimers()
  }
})

it('can remove one of two same-title Android attachments after reopening without sending the wrong document', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const { databaseProvider, close } = openDocumentSendDatabase()
  let sequence = 0
  const library = createSqliteDocumentRepository({ databaseProvider, createId: () => `fixture-${++sequence}`, now: () => 3 })
  const title = 'Project report'
  const key = 'reopen-same-title-documents'
  const text = 'Read the remaining report.'
  let persistence: ReturnType<typeof createConversationComposerDraftPersistence> | undefined
  let view: Awaited<ReturnType<typeof render>> | undefined
  mockTranslateAttachmentNames = true
  try {
    const remove = await library.create({ title, body: 'This report must not be sent.' })
    const keep = await library.create({ title, body: 'This is the reviewed report.' })
    const selections = [remove, keep].map(document => ({ id: `saved-document:${document.id}`, documentId: document.id, name: document.title }))
    const { finishRead, restart } = delayDraftRead(key, text, selections)
    persistence = restart()
    bindConversationComposerDraftPersistence(persistence)
    const onSend = jest.fn(async (_text: string, attachments: Attachment[]) =>
      captureConversationTextAttachments(attachments, (id, options) => readSavedDocumentAttachment(library, id, options)))
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={async (value, attachments) => { await onSend(value, attachments) }}
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(finishRead)
    expect(screen.getByLabelText('chat.inputAccessibility')).toHaveProp('value', text)
    const removeReport = screen.getByRole('button', { name: `Remove attachment ${title} · ${remove.id}` })
    expect(within(removeReport).getByText(remove.id)).toBeVisible()
    expect(within(screen.getByRole('button', { name: `Remove attachment ${title} · ${keep.id}` })).getByText(keep.id)).toBeVisible()
    await fireEvent.press(removeReport)
    expect(await restart().load(key)).toMatchObject({ content: text, documents: [selections[1]] })
    expect(screen.getByRole('button', { name: `Remove attachment ${title}` })).toHaveTextContent(title)
    expect(screen.queryByText(keep.id)).toBeNull()

    await fireEvent.press(screen.getByRole('button', { name: 'chat.sendMessage' }))
    expect(onSend).toHaveBeenCalledWith(text, [expect.objectContaining({ savedDocumentId: keep.id })])
    await expect(onSend.mock.results[0].value).resolves.toMatchObject([{ textSnapshot: { documentId: keep.id, text: keep.body } }])
  } finally {
    await view?.unmount()
    notifyConversationComposerDraftReset()
    if (persistence) releaseConversationComposerDraftPersistence(persistence)
    mockTranslateAttachmentNames = false
    platform.restore()
    close()
  }
})

it('drops a queued Android Add in the background, then reopens both stores and sends the full latest body beyond the preview', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const subscriptions = jest.mocked(AppState.addEventListener).mock.calls
  const initialSubscriptions = subscriptions.length
  const changeState = (next: AppStateStatus, listeners = subscriptions.slice(initialSubscriptions)) => act(async () => {
    for (const [type, listener] of listeners) if (type === 'change') listener(next)
  })
  const key = 'saved-document-add-during-background'
  const text = 'Review the attached report.'
  const reviewedBody = `Version one was visible in the picker.\n${'Source table from the original report.\n'.repeat(48)}Version one appendix: 231.`
  const committedBody = `Version two is now committed.\n${'Updated figures from the final report.\n'.repeat(48)}Version two appendix: 917.`
  const scratch = mkdtempSync(join(tmpdir(), 'islemind-document-draft-'))
  const appPath = join(scratch, 'application.sqlite')
  const draftsPath = join(scratch, 'drafts.sqlite')
  let app: ReturnType<typeof openDocumentSendDatabase> | undefined
  let drafts: Awaited<ReturnType<typeof openDocumentDraftStorage>> | undefined
  let sequence = 0
  const open = async () => {
    const { databaseProvider } = app = openDocumentSendDatabase(appPath)
    const draftStore = drafts = await openDocumentDraftStorage(draftsPath)
    const library = createSqliteDocumentRepository({ databaseProvider, createId: () => `fixture-${++sequence}`, now: () => 3 })
    const conversations = createSqliteConversationRepository(databaseProvider)
    mockGetDocument.mockImplementation(library.get)
    mockListDocuments.mockImplementation(library.list)
    return { library, conversations, draftStore, openDraftOwner: () => draftStore.openDraftOwner(conversations) }
  }
  let persistence: ReturnType<typeof createConversationComposerDraftPersistence> | undefined
  let view: Awaited<ReturnType<typeof render>> | undefined
  const editor = (onSend: ComponentProps<typeof Composer>['onSend']) => <SafeAreaInsetsContext.Provider value={{ top: 0, right: 0, bottom: 0, left: 0 }}>
    <Composer draftPersistenceKey={key} onSend={onSend} utilitiesOpen viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  </SafeAreaInsetsContext.Provider>
  mockUseActualSavedDocumentPicker = true
  try {
    const warm = await open()
    await warm.conversations.save({ id: key, title: 'Fixture chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
      temperature: 0, maxTokens: 500, createdAt: 1, updatedAt: 2, messages: [] })
    persistence = warm.openDraftOwner()
    await persistence.save(key, text)
    bindConversationComposerDraftPersistence(persistence)
    const original = await warm.library.create({ title: 'Reviewed report', body: reviewedBody })
    const unexpectedSend = jest.fn()
    const screen = view = await render(editor(unexpectedSend))
    const composerSubscriptions = subscriptions.slice(initialSubscriptions)
    await fireEvent.press(screen.getByRole('button', { name: 'chat.savedDocuments.title' }))
    await fireEvent.press(await screen.findByRole('button', { name: original.title }))
    const preview = await screen.findByTestId('saved-document-preview')
    expect(preview).toHaveTextContent(/^Version one was visible in the picker\./)
    expect(preview).not.toHaveTextContent(/Version one appendix: 231\./)
    expect(screen.getByText('chat.savedDocuments.previewLimited')).toBeTruthy()
    const add = () => screen.getByRole('button', { name: 'chat.savedDocuments.attach' })

    await changeState('background')
    // RN may already have queued the press before reporting the state change to JS.
    await fireEvent.press(add())
    const primary = { key, content: text, updatedAt: expect.any(Number), recoveryGeneration: '0' }
    expect(await warm.openDraftOwner().load(key)).toEqual(primary)
    expect(mockGetDocument.mock.calls.map(([id]) => id)).toEqual([original.id])

    await changeState('active')
    await fireEvent.press(add())
    const selection = { id: `saved-document:${original.id}`, documentId: original.id, name: original.title }
    expect(screen.queryByTestId('saved-document-picker')).toBeNull()
    await changeState('background', composerSubscriptions)
    // Read durable storage before unmount can rescue a missed background write.
    expect(await warm.openDraftOwner().load(key)).toEqual({ ...primary, documents: [selection] })
    const latest = await warm.library.save(original.id, original.revision, { title: original.title, body: committedBody })
    expect(unexpectedSend).not.toHaveBeenCalled()

    await screen.unmount()
    view = undefined
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    persistence = undefined
    warm.draftStore.close()
    drafts = undefined
    app?.close()
    app = undefined

    const cold = await open()
    const restored = await cold.conversations.loadRecord(key)
    if (!restored) throw new Error('Fixture chat missing after reopening SQLite')
    let chat = restored
    persistence = cold.openDraftOwner()
    const savedEnvelope = await cold.draftStore.readSerializedDrafts()
    if (!savedEnvelope) throw new Error('Fixture draft missing after reopening SQLite')
    expect(JSON.parse(savedEnvelope)).toEqual({
      schema: CONVERSATION_COMPOSER_DRAFT_SCHEMA,
      drafts: [{ ...primary, documents: [selection] }],
    })
    bindConversationComposerDraftPersistence(persistence)
    const snapshot = { documentId: original.id, revision: latest.revision, text: committedBody }
    const dispatchLegacyMessage = jest.fn(async () => {})
    const controller = createConversationMessageController({ prepareAttachments: prepareConversationTextAttachments,
      createMessageId: () => 'unexpected-generated-id', now: () => 5, normalizeContent: text => text,
      estimateTextTokens: jest.fn(), buildEstimatedUsage: jest.fn(), dispatchLegacyMessage,
      store: {
        async commitUserMessage(id, message) {
          expect(id).toBe(key)
          const updated = { ...chat, messages: [...chat.messages, message] }
          await cold.conversations.save(updated)
          return chat = updated
        },
        getConversation: () => chat, getPendingHistoryRemoval: () => undefined, setError: jest.fn(),
      },
    })
    const onSend = jest.fn((content: string, attachments: Attachment[], draftSubmissionId?: string) => sendActiveChatMessage({
      conversation: chat, content, attachments, draftSubmissionId, requestedOutput: 'reply', sendMessage: controller.send,
    }))
    mockGetDocument.mockClear()
    const reopened = view = await render(editor(onSend))
    expect(reopened.getByLabelText('chat.inputAccessibility')).toHaveProp('value', text)
    expect(reopened.getByText(original.title)).toBeTruthy()
    expect(mockGetDocument).not.toHaveBeenCalled()
    await fireEvent.press(reopened.getByRole('button', { name: 'chat.sendMessage' }))
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend.mock.calls[0][1]).toEqual([expect.objectContaining({ id: selection.id, savedDocumentId: original.id })])
    expect(onSend.mock.calls[0][1][0]?.textSnapshot).toBeUndefined()
    expect(mockGetDocument.mock.calls.map(([id]) => id)).toEqual([original.id])
    expect(dispatchLegacyMessage).toHaveBeenCalledTimes(1)
    expect(dispatchLegacyMessage).toHaveBeenCalledWith(expect.objectContaining({ content: text, attachments: [expect.objectContaining({
      id: selection.id, textSnapshot: expect.objectContaining(snapshot),
    })] }))
    const persisted = await cold.conversations.loadRecord(key)
    expect(persisted?.messages).toMatchObject([{ id: onSend.mock.calls[0][2], content: text, attachments: [{ textSnapshot: snapshot }] }])
    expect(await cold.openDraftOwner().load(key)).toBeNull()
  } finally {
    await view?.unmount()
    notifyConversationComposerDraftReset()
    if (persistence) releaseConversationComposerDraftPersistence(persistence)
    mockUseActualSavedDocumentPicker = false
    mockGetDocument.mockReset()
    mockListDocuments.mockReset()
    platform.restore()
    drafts?.close()
    app?.close()
    rmSync(draftsPath, { force: true })
    rmSync(appPath, { force: true })
    rmdirSync(scratch)
  }
})

const documentReopenCases = ['same draft', 'retry after failed read', 'changed text'] as const
it.each(documentReopenCases)('keeps document sends distinct after reopening during capture: %s', async scenario => {
  const key = 'reopen-during-document-capture'
  const content = 'Read the attached report.'
  const nextContent = 'Compare the report with the summary.'
  const document = { id: 'saved-document:report', documentId: 'report', name: 'Saved report.txt' }
  const { restart, finishRead } = delayDraftRead(key, content, [document])
  const persistence = restart()
  const { databaseProvider, close } = openDocumentSendDatabase()
  const repository = createSqliteConversationRepository(databaseProvider)
  let chat: Conversation = { id: key, title: 'Chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
    temperature: 0, maxTokens: 500, createdAt: 1, updatedAt: 2, messages: [] }
  const snapshot = { schema: 'islemind.document-attachment.v1' as const, documentId: document.documentId,
    revision: 'saved-r1', title: document.name, text: 'Committed report', updatedAt: 3 }
  let settleRead!: () => void
  const reading = new Promise<void>(resolve => { settleRead = resolve })
  const readDocument = jest.fn(async () => { await reading; return snapshot })
  if (scenario === 'retry after failed read') {
    readDocument.mockImplementationOnce(async () => { await reading; throw new Error('fixture: report read failed') })
  }
  const dispatchLegacyMessage = jest.fn(async () => {})
  let committed = Promise.resolve(chat)
  const controller = createConversationMessageController({
    prepareAttachments: items => captureConversationTextAttachments(items, readDocument),
    createMessageId: () => 'unexpected-generated-id', now: () => 4, normalizeContent: text => text,
    estimateTextTokens: jest.fn(), buildEstimatedUsage: jest.fn(), dispatchLegacyMessage,
    store: {
      commitUserMessage(_id, message) {
        committed = committed.then(async current => {
          const updated = { ...current, messages: [...current.messages, message] }
          await repository.save(updated)
          return chat = updated
        })
        return committed
      },
      getConversation: () => chat, getPendingHistoryRemoval: () => undefined, setError: jest.fn(),
    },
  })
  const sends: Promise<unknown>[] = []
  const onSend = (text: string, attachments: Attachment[], draftSubmissionId?: string) => {
    const request = sendActiveChatMessage({ conversation: chat, content: text, attachments, draftSubmissionId,
      requestedOutput: 'reply', sendMessage: controller.send })
    sends.push(request)
    return request
  }
  const composer = () => <Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
    horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  let view: Awaited<ReturnType<typeof render>> | undefined
  bindConversationComposerDraftPersistence(persistence)
  try {
    await repository.save(chat)
    view = await render(composer())
    await act(finishRead)
    const send = () => view!.getByRole('button', { name: 'chat.sendMessage' })
    await fireEvent.press(send())
    expect(readDocument).toHaveBeenCalledTimes(1)
    expect((await repository.loadRecord(key))?.messages).toEqual([])

    await view.unmount()
    view = await render(composer())
    const input = () => view!.getByLabelText('chat.inputAccessibility')
    expect(input()).toHaveProp('value', content)
    expect(view.getByText(document.name)).toBeTruthy()
    expect(send()).toBeDisabled()
    expect(send()).toHaveProp('accessibilityState', expect.objectContaining({ busy: true }))
    if (scenario === 'changed text') {
      await fireEvent.changeText(input(), nextContent)
      expect(send()).toBeEnabled()
    }
    await fireEvent.press(send())
    await act(async () => { settleRead(); await Promise.allSettled(sends) })

    if (scenario === 'retry after failed read') {
      expect(readDocument).toHaveBeenCalledTimes(1)
      expect(dispatchLegacyMessage).not.toHaveBeenCalled()
      expect((await repository.loadRecord(key))?.messages).toEqual([])
      expect(await restart().load(key)).toMatchObject({ content, documents: [document] })
      expect(input()).toHaveProp('value', content)
      expect(view.getByText(document.name)).toBeTruthy()
      expect(send()).toBeEnabled()
      await fireEvent.press(send())
      await act(async () => { await Promise.allSettled(sends) })
    }

    const expectedContents = scenario === 'changed text' ? [content, nextContent] : [content]
    const persisted = await repository.loadRecord(key)
    expect({ reads: readDocument.mock.calls.length, writes: persisted?.messages.length,
      dispatches: dispatchLegacyMessage.mock.calls.length }).toEqual({ reads: scenario === 'same draft' ? 1 : 2,
      writes: expectedContents.length, dispatches: expectedContents.length })
    expect(persisted?.messages).toMatchObject(expectedContents.map(text => ({ content: text, attachments: [{ textSnapshot: snapshot }] })))
    expect(await restart().load(key)).toBeNull()
  } finally {
    await act(async () => { settleRead(); await Promise.allSettled(sends) })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    close()
  }
})

it.each(['deleted', 'read failure', 'combined size'] as const)('recovers a restored draft with two same-name documents: %s', async failure => {
  const key = 'restored-document-error'
  const content = 'Review these reports.'
  const title = 'Report.txt'
  const { databaseProvider, close } = openDocumentSendDatabase()
  let sequence = 0
  const library = createSqliteDocumentRepository({ databaseProvider, createId: () => `fixture-${++sequence}`, now: () => 3 })
  const repository = createSqliteConversationRepository(databaseProvider)
  let chat: Conversation = { id: key, title: 'Chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
    temperature: 0, maxTokens: 500, createdAt: 1, updatedAt: 2, messages: [] }
  const dispatchLegacyMessage = jest.fn(async () => {})
  const controller = createConversationMessageController({ prepareAttachments: prepareConversationTextAttachments,
    createMessageId: () => 'report-message', now: () => 5, normalizeContent: text => text,
    estimateTextTokens: jest.fn(), buildEstimatedUsage: jest.fn(), dispatchLegacyMessage,
    store: {
      async commitUserMessage(_id, message) {
        const updated = { ...chat, messages: [...chat.messages, message] }
        await repository.save(updated)
        return chat = updated
      },
      getConversation: () => chat, getPendingHistoryRemoval: () => undefined, setError: jest.fn(),
    },
  })
  const onSend = (text: string, attachments: Attachment[], draftSubmissionId?: string) => sendActiveChatMessage({
    conversation: chat, content: text, attachments, draftSubmissionId, requestedOutput: 'reply', sendMessage: controller.send,
  })
  let view: Awaited<ReturnType<typeof render>> | undefined
  let persistence: ReturnType<typeof createConversationComposerDraftPersistence> | undefined
  let storedDrafts: ConversationComposerDraftEnvelope | null = null
  const storage = {
    read: async () => storedDrafts,
    write: async (envelope: ConversationComposerDraftEnvelope) => { storedDrafts = envelope },
    remove: async () => { storedDrafts = null },
  }
  const restart = () => createConversationComposerDraftPersistence({ storage })
  mockToast.mockClear()
  try {
    const kept = await library.create({ title, body: 'Original body of kept document.' })
    const oversized = failure === 'combined size'
    const other = await library.create({ title, body: oversized ? 'b'.repeat(24_000) : 'Body of other document.' })
    const documents = [kept, other].map(doc => ({ id: `saved-document:${doc.id}`, documentId: doc.id, name: doc.title }))
    await restart().save(key, content, undefined, documents)
    if (failure === 'deleted') await library.remove(other.id, other.revision)
    let latest = await library.save(kept.id, kept.revision, {
      title, body: oversized ? 'a'.repeat(24_001) : 'Latest committed body of kept document.',
    })
    let failNextRead = failure === 'read failure'
    mockGetDocument.mockImplementation(async (id, options) => {
      if (id === other.id && failNextRead) { failNextRead = false; throw new Error('fixture: SQLite temporarily unavailable') }
      return library.get(id, options)
    })
    await repository.save(chat)
    persistence = restart()
    bindConversationComposerDraftPersistence(persistence)
    view = await render(<Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const send = () => view!.getByRole('button', { name: 'chat.sendMessage' })
    await fireEvent.press(send())
    expect((await repository.loadRecord(key))?.messages).toEqual([])
    expect(dispatchLegacyMessage).not.toHaveBeenCalled()
    expect(await restart().load(key)).toMatchObject({ content, documents })
    expect(view.getByLabelText('chat.inputAccessibility')).toHaveProp('value', content)
    if (failure === 'deleted') {
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'chat.savedDocuments.missing' }))
      expect(view.getByText('chat.savedDocuments.missingAttachment')).toBeTruthy()
      expect(view.getAllByRole('button', { name: 'chat.savedDocuments.removeMissingAttachment' })).toHaveLength(1)
      await fireEvent.press(view.getByRole('button', { name: 'chat.savedDocuments.removeMissingAttachment' }))
      expect(view.getAllByRole('button', { name: 'chat.removeAttachment' })).toHaveLength(1)
    } else {
      const titleKey = oversized ? 'chat.savedDocuments.totalTooLarge' : 'chat.savedDocuments.readFailed'
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: titleKey }))
      expect(view.queryByText('chat.savedDocuments.missingAttachment')).toBeNull()
      expect(view.queryByRole('button', { name: 'chat.savedDocuments.removeMissingAttachment' })).toBeNull()
      expect(view.getAllByRole('button', { name: 'chat.removeAttachment' })).toHaveLength(2)
      if (oversized) latest = await library.save(latest.id, latest.revision, { title, body: 'a'.repeat(24_000) })
    }
    await fireEvent.press(send())
    expect(dispatchLegacyMessage).toHaveBeenCalledTimes(1)
    expect((await repository.loadRecord(key))?.messages).toMatchObject([{ content, attachments: [
      { textSnapshot: { documentId: latest.id, revision: latest.revision, text: latest.body } },
      ...(failure === 'deleted' ? [] : [{ textSnapshot: { documentId: other.id, text: other.body } }]),
    ] }])
    expect(await restart().load(key)).toBeNull()
  } finally {
    await view?.unmount()
    notifyConversationComposerDraftReset()
    if (persistence) releaseConversationComposerDraftPersistence(persistence)
    mockGetDocument.mockReset()
    close()
  }
})

it.each(['over the length limit', 'using an unsupported file'] as const)('keeps Stop available while the next draft is %s', async reason => {
  const overLimit = reason === 'over the length limit'
  const files: Attachment[] = overLimit ? [] : [{ id: 'notes', type: 'pdf', name: 'Notes.pdf', uri: '', mimeType: 'application/pdf', size: 4, base64: 'JVBERg==' }]
  const text = overLimit ? 'x'.repeat(CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH + 1) : 'Compare these'
  const policy = resolveChatMultimodalPolicy({
    provider: { id: 'fixture', type: 'openai', name: 'Fixture', apiKey: '', models: ['text-only'], enabled: true },
    resolveProviderCapabilityManifest: () => ({ modalities: {
      input: { text: true, image: false, file: false, audio: false, video: false }, output: { text: true, speech: false },
    } }),
  })
  const onSend = jest.fn()
  const onStop = jest.fn()
  const onSendWhileStreaming = jest.fn(() => false as const)
  const composer = (streaming: boolean, disabled = false) => <Composer streaming={streaming} disabled={disabled} onSend={onSend} onStop={onStop}
    initialAttachments={files} multimodalPolicy={policy} onSendWhileStreaming={onSendWhileStreaming}
    viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  const screen = await render(composer(true))
  try {
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    const button = () => screen.getByTestId('send-button')
    await fireEvent.changeText(input(), text)
    expect(button()).toHaveProp('accessibilityLabel', 'chat.stopGenerating')
    expect(button()).toHaveProp('accessibilityHint', 'chat.stopGeneratingAccessibilityHint')
    expect(button()).toBeEnabled()
    await fireEvent.press(button())
    expect(onStop).toHaveBeenCalledTimes(1)
    expect(onSend).not.toHaveBeenCalled()
    expect(onSendWhileStreaming).not.toHaveBeenCalled()

    await screen.rerender(composer(false))
    expect(input()).toHaveProp('value', text)
    expect(button()).toBeDisabled()
    expect(button()).toHaveProp('accessibilityHint', overLimit ? 'chat.composerDraftExceeded' : 'chat.multimodalUnavailableFile')
    await screen.rerender(composer(true, true))
    expect(button()).toBeDisabled()
    expect(button()).toHaveProp('accessibilityLabel', 'chat.sendMessage')
    expect(button()).toHaveProp('accessibilityHint', 'chat.sendMessageUnavailableAccessibilityHint')
    await screen.rerender(composer(true))
    if (overLimit) await fireEvent.changeText(input(), text.slice(0, -1))
    else await fireEvent.press(screen.getByRole('button', { name: 'chat.removeAttachment' }))
    expect(button()).toHaveProp('accessibilityLabel', 'chat.sendMessage')
    expect(button()).toBeEnabled()
    await fireEvent.press(button())
    expect(onSendWhileStreaming).toHaveBeenCalledWith(overLimit ? text.slice(0, -1) : text, [])
    expect(onStop).toHaveBeenCalledTimes(1)
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await screen.unmount()
  }
})

it.each(['valid', 'over the limit'] as const)('uses the Android input before its render commits when the last edit is %s', async edit => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const key = 'android-last-input-before-send'
  const initialText = 'Review the attached report.'
  const latestText = edit === 'valid' ? `${initialText} Include the figures from May.`
    : 'a'.repeat(CONVERSATION_COMPOSER_DRAFT_MAX_CONTENT_LENGTH + 1)
  const { databaseProvider, close } = openDocumentSendDatabase()
  const library = createSqliteDocumentRepository({ databaseProvider, createId: () => 'report', now: () => 3 })
  const repository = createSqliteConversationRepository(databaseProvider)
  const drafts = await openDocumentDraftStorage(':memory:')
  const persistence = drafts.openDraftOwner(repository)
  let chat: Conversation = { id: key, title: 'Chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
    temperature: 0, maxTokens: 500, createdAt: 1, updatedAt: 2, messages: [] }
  const readDocument = jest.fn((id: string, options: { signal?: AbortSignal }) => readSavedDocumentAttachment(library, id, options))
  const dispatchLegacyMessage = jest.fn(async () => {})
  const controller = createConversationMessageController({
    prepareAttachments: items => captureConversationTextAttachments(items, readDocument),
    createMessageId: () => 'fixture-message', now: () => 4, normalizeContent: text => text,
    estimateTextTokens: jest.fn(), buildEstimatedUsage: jest.fn(), dispatchLegacyMessage,
    store: {
      async commitUserMessage(_id, message) {
        const committed = { ...chat, messages: [...chat.messages, message] }
        await repository.save(committed)
        return chat = committed
      },
      getConversation: () => chat, getPendingHistoryRemoval: () => undefined, setError: jest.fn(),
    },
  })
  const readDraft = () => drafts.openDraftOwner(repository).load(key)
  let draftAtSend: Awaited<ReturnType<typeof readDraft>> | undefined
  const onSend = jest.fn(async (text: string, attachments: Attachment[], draftSubmissionId?: string) => {
    draftAtSend = await readDraft()
    return sendActiveChatMessage({ conversation: chat, content: text, attachments, draftSubmissionId,
      requestedOutput: 'reply', sendMessage: controller.send })
  })
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const document = await library.create({ title: 'Saved report', body: 'The committed figures for May.' })
    const selection = { id: `saved-document:${document.id}`, documentId: document.id, name: document.title }
    await repository.save(chat)
    await persistence.save(key, initialText, undefined, [selection])
    bindConversationComposerDraftPersistence(persistence)
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    const send = screen.getByRole('button', { name: 'chat.sendMessage' })
    expect(send).toBeEnabled()
    await act(async () => {
      await fireEvent.changeText(input(), latestText)
      expect(input()).toHaveProp('value', initialText)
      await fireEvent.press(send)
    })

    const stored = await createSqliteConversationRepository(databaseProvider).loadRecord(key)
    if (edit === 'over the limit') {
      expect(onSend).not.toHaveBeenCalled()
      expect(dispatchLegacyMessage).not.toHaveBeenCalled()
      expect(readDocument).not.toHaveBeenCalled()
      expect(stored?.messages).toEqual([])
      expect(await readDraft()).toMatchObject({ content: initialText, documents: [selection] })
      expect(input()).toHaveProp('value', latestText)
      return
    }
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(draftAtSend).toMatchObject({ content: latestText, documents: [selection], submissionId: expect.stringMatching(/^composer-/) })
    expect(readDocument.mock.calls.map(([id]) => id)).toEqual([document.id])
    expect(dispatchLegacyMessage).toHaveBeenCalledTimes(1)
    expect(stored?.messages).toMatchObject([{ content: latestText,
      attachments: [{ id: selection.id, textSnapshot: { documentId: document.id, revision: document.revision, text: document.body } }],
    }])
    expect(await readDraft()).toBeNull()
    expect(input()).toHaveProp('value', '')
  } finally {
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
    drafts.close()
    close()
  }
})

it.each(['closing', 'switching conversations'] as const)('persists the last Android input before the edit renders when %s', async transition => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const key = 'android-leaving-before-edit-renders'
  const otherKey = 'other-conversation'
  const otherText = 'Unrelated draft.'
  const initialText = 'Review the report.'
  const latestText = `${initialText}\nInclude the figures for May.`
  const document = { id: 'saved-document:Report%2FMay', documentId: 'Report%2FMay', name: 'Report.md' }
  const drafts = await openDocumentDraftStorage(':memory:')
  const { databaseProvider, close } = openDocumentSendDatabase()
  const conversations = createSqliteConversationRepository(databaseProvider)
  const persistence = drafts.openDraftOwner(conversations)
  const onSend = jest.fn()
  const composer = (draftKey: string) => <Composer draftPersistenceKey={draftKey} onSend={onSend} viewportHeight={800}
    horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    await persistence.save(key, initialText, undefined, [document])
    await persistence.save(otherKey, otherText)
    bindConversationComposerDraftPersistence(persistence)
    const screen = view = await render(composer(key))
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    expect(input()).toHaveProp('value', initialText)

    await act(async () => {
      await fireEvent.changeText(input(), latestText)
      expect(input()).toHaveProp('value', initialText)
      await screen.rerender(transition === 'closing' ? <View /> : composer(otherKey))
    })

    if (transition === 'closing') expect(screen.queryByLabelText('chat.inputAccessibility')).toBeNull()
    else expect(input()).toHaveProp('value', otherText)
    const reader = drafts.openDraftOwner(conversations)
    await waitFor(async () => expect(await reader.load(key)).toMatchObject({ content: latestText, documents: [document] }))
    expect(await reader.load(otherKey)).toMatchObject({ content: otherText })
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    drafts.close()
    close()
    platform.restore()
  }
})

it.each(['leaving', 'sending'] as const)('excludes a removed Android document when %s before the edit renders', async transition => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const key = 'android-removal-before-render'
  const text = 'Review the remaining report.'
  const { databaseProvider, close } = openDocumentSendDatabase()
  let sequence = 0
  const library = createSqliteDocumentRepository({ databaseProvider, createId: () => `report-${++sequence}`, now: () => 3 })
  const drafts = await openDocumentDraftStorage(':memory:')
  const persistence = drafts.openDraftOwner(createSqliteConversationRepository(databaseProvider))
  const readDocument = jest.fn((id: string, options: { signal?: AbortSignal }) => readSavedDocumentAttachment(library, id, options))
  let finishSend!: () => void
  const sendPending = new Promise<void>(resolve => { finishSend = resolve })
  const onSend = jest.fn(async (_text: string, attachments: Attachment[], _submissionId?: string) => {
    await captureConversationTextAttachments(attachments, readDocument)
    await sendPending
  })
  let view: Awaited<ReturnType<typeof render>> | undefined
  mockTranslateAttachmentNames = true
  try {
    const removed = await library.create({ title: 'Old report.md', body: 'Exclude this document.' })
    const retained = await library.create({ title: 'May report.md', body: 'Review this document.' })
    const selections = [removed, retained].map(document => ({ id: `saved-document:${document.id}`, documentId: document.id, name: document.title }))
    await persistence.save(key, text, undefined, selections)
    bindConversationComposerDraftPersistence(persistence)
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const remove = () => screen.getByRole('button', { name: `Remove attachment ${removed.title}` })
    const send = screen.getByRole('button', { name: 'chat.sendMessage' })
    await act(async () => {
      await fireEvent.press(remove())
      expect(remove()).toBeVisible()
      if (transition === 'leaving') await screen.rerender(<View />)
      else await fireEvent.press(send)
    })

    const readDraft = () => drafts.openDraftOwner(createSqliteConversationRepository(databaseProvider)).load(key)
    if (transition === 'leaving') {
      await waitFor(async () => expect(await readDraft()).toMatchObject({ content: text, documents: [selections[1]] }))
      expect(onSend).not.toHaveBeenCalled()
      expect(readDocument).not.toHaveBeenCalled()
    } else {
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onSend).toHaveBeenCalledWith(text, [expect.objectContaining({ savedDocumentId: retained.id })], expect.stringMatching(/^composer-/))
      expect(readDocument.mock.calls.map(([id]) => id)).toEqual([retained.id])
      expect(await readDraft()).toMatchObject({ content: text, documents: [selections[1]], submissionId: onSend.mock.calls[0][2] })
      await act(() => finishSend())
      await waitFor(async () => expect(await readDraft()).toBeNull())
    }
  } finally {
    await act(() => finishSend())
    await view?.unmount()
    mockTranslateAttachmentNames = false
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    drafts.close()
    close()
    platform.restore()
  }
})

it('does not send a reopened Android document draft from a press queued before its editor was retired', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const key = 'retired-reopened-document-draft'
  const content = 'Review the saved note.'
  const { databaseProvider, close } = openDocumentSendDatabase()
  let sequence = 0
  const library = createSqliteDocumentRepository({ databaseProvider, createId: () => `fixture-${++sequence}`, now: () => 3 })
  const conversations = createSqliteConversationRepository(databaseProvider)
  const drafts = await openDocumentDraftStorage(':memory:')
  const persistence = drafts.openDraftOwner(conversations)
  const readDocument = jest.fn((id: string, options: { signal?: AbortSignal }) => readSavedDocumentAttachment(library, id, options))
  const onSend = jest.fn(async (_text: string, attachments: Attachment[], _id?: string) => {
    await captureConversationTextAttachments(attachments, readDocument)
    return false as const
  })
  const editor = () => <Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
    horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const document = await library.create({ title: 'Retained note', body: 'Committed note body.' })
    const selection = { id: `saved-document:${document.id}`, documentId: document.id, name: document.title }
    await drafts.openDraftOwner(conversations).save(key, content, undefined, [selection])
    bindConversationComposerDraftPersistence(persistence)
    const screen = view = await render(editor())
    expect(screen.getByText(document.title)).toBeTruthy()
    const send = screen.getByRole('button', { name: 'chat.sendMessage' })
    expect(send).toBeEnabled()

    await act(async () => {
      notifyConversationEditorInvalidation(new Set([key]))
      await fireEvent.press(send)
    })

    expect(onSend).not.toHaveBeenCalled()
    expect(readDocument).not.toHaveBeenCalled()
    expect(await drafts.openDraftOwner(conversations).load(key)).toMatchObject({ content, documents: [selection] })
    await screen.unmount()
    const reopened = view = await render(editor())
    expect(reopened.getByText(document.title)).toBeTruthy()
    await fireEvent.press(reopened.getByRole('button', { name: 'chat.sendMessage' }))
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenCalledWith(content, [expect.objectContaining({ savedDocumentId: document.id })], expect.any(String))
    expect(readDocument.mock.calls).toEqual([[document.id, expect.any(Object)]])
  } finally {
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    platform.restore()
    drafts.close()
    close()
  }
})

it('stops reading later Android draft attachments when backup replacement invalidates a pending send', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const key = 'backup-during-document-capture'
  const content = 'Summarize the saved report.'
  const { databaseProvider, close } = openDocumentSendDatabase()
  let sequence = 0
  const library = createSqliteDocumentRepository({ databaseProvider, createId: () => `fixture-${++sequence}`, now: () => 3 })
  const repository = createSqliteConversationRepository(databaseProvider)
  let chat: Conversation = { id: key, title: 'Chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
    temperature: 0, maxTokens: 500, createdAt: 1, updatedAt: 2, messages: [] }
  const commitUserMessage = jest.fn<Promise<Conversation>, [string, Conversation['messages'][number]]>(async (_id, message) => {
    const updated = { ...chat, messages: [...chat.messages, message] }
    await repository.save(updated)
    return chat = updated
  })
  const dispatchLegacyMessage = jest.fn(async () => {})
  const runtime: ConversationMessageRuntime = {
    captureAttachments: prepareConversationTextAttachments, dispatchAfterUserProjection: dispatchLegacyMessage,
    startAfterHistoryProjection: jest.fn(), startConfirmedWorkflowReply: jest.fn(), getLatestResponseRun: jest.fn(),
    cancelResponseRun: jest.fn(), listConversationToolManifests: jest.fn(), resolveConversationTool: jest.fn(),
    saveApprovedWorkflowSkillSuggestion: jest.fn(),
  }
  const controller = createConversationMessageController({ prepareAttachments: captureConversationMessageAttachments,
    createMessageId: () => 'report-message',
    now: () => 5, normalizeContent: text => text, estimateTextTokens: jest.fn(), buildEstimatedUsage: jest.fn(), dispatchLegacyMessage,
    store: { commitUserMessage, getConversation: () => chat, getPendingHistoryRemoval: () => undefined, setError: jest.fn() },
  })
  const onSend = jest.fn((text: string, attachments: Attachment[], draftSubmissionId?: string) => sendActiveChatMessage({
    conversation: chat, content: text, attachments, draftSubmissionId, requestedOutput: 'reply', sendMessage: controller.send,
  }))
  let releaseRead!: () => void
  const pendingRead = new Promise<void>(resolve => { releaseRead = resolve })
  let view: Awaited<ReturnType<typeof render>> | undefined
  let persistence: ReturnType<typeof createConversationComposerDraftPersistence> | undefined
  try {
    const originals = [
      await library.create({ title: 'Saved report', body: 'Opening\nOld committed conclusion.' }),
      await library.create({ title: 'Saved appendix', body: 'Old appendix.' }),
    ]
    const restored = originals.map((document, index) => ({ ...document, revision: `import:synthetic-backup:${index}`,
      body: `Restored ${document.title} text. 日本語`, updatedAt: 4 }))
    const documents = originals.map(document => ({ id: `saved-document:${document.id}`, documentId: document.id, name: document.title }))
    const draft = delayDraftRead(key, content, documents)
    persistence = draft.restart()
    bindConversationComposerDraftPersistence(persistence)
    bindConversationMessageRuntime(runtime)
    await repository.save(chat)
    let readBeforeRestore: Awaited<ReturnType<DocumentRepository['get']>>
    mockGetDocument.mockImplementation(library.get).mockImplementationOnce(async (id, options) => {
      readBeforeRestore = await library.get(id, options)
      await pendingRead
      return readBeforeRestore
    })

    view = await render(<Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(draft.finishRead)
    const send = () => view!.getByRole('button', { name: 'chat.sendMessage' })
    const input = () => view!.getByLabelText('chat.inputAccessibility')
    await fireEvent.press(send())
    expect(readBeforeRestore!).toEqual(originals[0])
    expect(send()).toBeDisabled()
    expect(commitUserMessage).not.toHaveBeenCalled()

    // Apply the document participant's SQLite replacement under the production restore gate.
    await withConversationStoreRestore(() => library.replaceSnapshot(restored, [originals, restored]))
    expect(await library.loadSnapshot()).toEqual(restored)
    await act(async () => {
      releaseRead()
      await expect(onSend.mock.results[0].value).rejects.toThrow(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
    })
    expect(mockGetDocument.mock.calls.map(([id]) => id)).toEqual([originals[0].id])
    expect(commitUserMessage).not.toHaveBeenCalled()
    expect(dispatchLegacyMessage).not.toHaveBeenCalled()
    expect((await repository.loadRecord(key))?.messages).toEqual([])
    expect(await draft.restart().load(key)).toMatchObject({ content, documents })
    expect(input()).toHaveProp('value', content)
    for (const document of originals) expect(view.getByText(document.title)).toBeTruthy()
    expect(send()).toBeEnabled()

    await fireEvent.press(send())
    expect(mockGetDocument.mock.calls.map(([id]) => id)).toEqual([originals[0].id, ...originals.map(document => document.id)])
    expect(commitUserMessage).toHaveBeenCalledTimes(1)
    expect(dispatchLegacyMessage).toHaveBeenCalledTimes(1)
    const expectedAttachments = restored.map(document => ({ textSnapshot: {
      documentId: document.id, revision: document.revision, text: document.body,
    } }))
    expect(dispatchLegacyMessage).toHaveBeenCalledWith(expect.objectContaining({
      content, attachments: expectedAttachments.map(attachment => expect.objectContaining({
        textSnapshot: expect.objectContaining(attachment.textSnapshot),
      })),
    }))
    expect((await repository.loadRecord(key))?.messages).toMatchObject([{ content, attachments: expectedAttachments }])
    expect(await draft.restart().load(key)).toBeNull()
    expect(input()).toHaveProp('value', '')
  } finally {
    await act(async () => { releaseRead(); await Promise.allSettled(onSend.mock.results.map(result => result.value)) })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    if (persistence) releaseConversationComposerDraftPersistence(persistence)
    releaseConversationMessageRuntime(runtime)
    mockGetDocument.mockReset()
    platform.restore()
    close()
  }
})

it.each(['staying in the editor', 'reopening the draft'] as const)(
  'clears only an accepted saved-document submission when %s', async navigation => {
    jest.useFakeTimers()
    const key = 'accept-document-with-later-file'
    const text = 'Compare the totals in the saved report.'
    const document = { id: 'saved-document:report', documentId: 'report', name: 'Saved report.txt' }
    const added: Attachment = { id: 'added', type: 'text', name: 'Local note.txt', uri: 'file:///local-note.txt', mimeType: 'text/plain', size: 4 }
    const { restart, finishRead } = delayDraftRead(key, text, [document])
    const persistence = restart()
    let accept!: () => void
    const admission = new Promise<void>(resolve => { accept = resolve })
    const onSend = jest.fn<Promise<void>, [string, Attachment[], string?]>(() => admission)
    const composer = () => <Composer draftPersistenceKey={key} onSend={onSend} utilitiesOpen viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
    bindConversationComposerDraftPersistence(persistence)
    let view: Awaited<ReturnType<typeof render>> | undefined

    try {
      let screen = view = await render(composer())
      await act(finishRead)
      const input = () => screen.getByLabelText('chat.inputAccessibility')
      await fireEvent.press(screen.getByRole('button', { name: 'chat.sendMessage' }))
      const submittedId = onSend.mock.calls[0][2]
      expect(submittedId).toEqual(expect.stringMatching(/^composer-/))
      jest.mocked(pickDocument).mockResolvedValueOnce(added)
      await fireEvent.press(screen.getByRole('button', { name: 'chat.attachFile' }))
      expect(screen.getByText(added.name)).toBeTruthy()
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(await restart().load(key)).toMatchObject({ content: text, documents: [document], submissionId: submittedId })

      if (navigation === 'reopening the draft') {
        await screen.unmount()
        screen = view = await render(composer())
        expect(input()).toHaveProp('value', text)
        expect(screen.getByText(added.name)).toBeTruthy()
      }
      await act(async () => { accept(); await admission })
      expect(input()).toHaveProp('value', '')
      expect(input()).toHaveProp('editable', true)
      expect(screen.queryByText(document.name)).toBeNull()
      expect(screen.getByText(added.name)).toBeTruthy()
      expect(await restart().load(key)).toBeNull()
      expect(onSend).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => { accept(); await admission })
      await view?.unmount()
      notifyConversationComposerDraftReset()
      releaseConversationComposerDraftPersistence(persistence)
      jest.useRealTimers()
    }
  },
)

it.each(['remove', 'reselect', 'still in memory', 'reading', 'cancelled', 'failed'] as const)('handles the file in a reopened message edit: %s', async action => {
  const file: Attachment = { id: 'file', type: 'pdf', name: 'Notes.pdf', uri: 'file:///notes.pdf', mimeType: 'application/pdf', size: 4, base64: 'JVBERg==' }
  const snapshot: Attachment = { id: 'saved-document:note', type: 'text', name: 'Note', uri: '', mimeType: 'text/plain', size: 4,
    textSnapshot: { schema: 'islemind.document-attachment.v1', documentId: 'note', revision: 'v1', text: 'Body', title: 'Note', updatedAt: 1 } }
  const live = [file, snapshot]
  const message = { id: 'question', role: 'user' as const, content: 'Compare these', timestamp: 1, status: 'done' as const,
    attachments: action === 'still in memory' ? live : sanitizeAttachmentsForPersistence(live) }
  const conversation: Conversation = { id: 'edit-file', title: 'Chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
    temperature: 0.7, maxTokens: 128, createdAt: 1, updatedAt: 2, messages: [message] }
  const plan = buildChatMessageEditPlan(conversation, message)
  if (!plan) throw new Error('Expected an editable user message')
  const onSend = jest.fn()
  mockTranslateAttachmentNames = true
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const onStop = jest.fn()
    const composer = (streaming = false) => <Composer initialDraft={plan.draft.content} initialAttachments={plan.draft.attachments}
      onSend={onSend} onStop={onStop} streaming={streaming} utilitiesOpen viewportHeight={800} horizontalPadding={12}
      safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
    const screen = view = await render(composer())
    const send = () => screen.getByRole('button', { name: 'chat.sendMessage' })
    const checkStop = async () => {
      await screen.rerender(composer(true))
      const stop = screen.getByRole('button', { name: 'chat.stopGenerating' })
      expect(stop).toHaveProp('accessibilityHint', 'chat.stopGeneratingAccessibilityHint')
      await fireEvent.press(stop)
      expect(onStop).toHaveBeenCalledTimes(1)
      onStop.mockClear()
      expect(onSend).not.toHaveBeenCalled()
      await screen.rerender(composer())
      expect(send()).toBeDisabled()
    }
    const replacement = { ...file, id: 'picked-again' }
    if (action !== 'still in memory') {
      expect(send()).toBeDisabled()
      expect(send()).toHaveProp('accessibilityHint', 'chat.composerReselectAttachments')
      expect(screen.getByText('chat.composerReselectAttachments')).toBeVisible()
      expect(screen.getByText('chat.attachmentUnavailable')).toBeVisible()
      await fireEvent.press(send())
      expect(onSend).not.toHaveBeenCalled()
      if (action === 'reselect') {
        jest.mocked(pickDocument).mockResolvedValueOnce(replacement)
        await fireEvent.press(screen.getByRole('button', { name: 'chat.attachFile' }))
        expect(screen.getByRole('button', { name: 'Remove attachment Notes.pdf' })).toBeVisible()
        expect(send()).toBeDisabled()
      } else {
        await checkStop()
      }
      await fireEvent.press(screen.getByRole('button', { name: 'Remove attachment Notes.pdf · chat.attachmentUnavailable' }))
    }
    if (action === 'reading' || action === 'cancelled' || action === 'failed') {
      const pending = Promise.withResolvers<Attachment | null>()
      jest.mocked(pickDocument).mockReturnValueOnce(pending.promise)
      const choose = screen.getByRole('button', { name: 'chat.attachFile' })
      const sendClick = send().props.onClick
      try {
        await act(() => {
          choose.props.onClick({ nativeEvent: {} })
          if (action === 'reading') sendClick({ nativeEvent: {} })
        })
        expect(onSend).not.toHaveBeenCalled()
        expect(send()).toBeDisabled()
        expect(send()).toHaveProp('accessibilityHint', 'chat.attachmentPickerPending')
        await fireEvent.press(send())
        expect(onSend).not.toHaveBeenCalled()
        if (action === 'reading') await checkStop()
      } finally {
        await act(async () => {
          if (action === 'failed') pending.reject(new Error('Could not read file'))
          else pending.resolve(action === 'reading' ? replacement : null)
        })
      }
      expect(onSend).not.toHaveBeenCalled()
    }
    expect(screen.queryByText('chat.composerReselectAttachments')).toBeNull()
    expect(screen.getByLabelText('chat.inputAccessibility')).toHaveProp('value', message.content)
    expect(send()).toBeEnabled()
    await fireEvent.press(send())
    const reselected = action === 'reselect' || action === 'reading'
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenCalledWith(message.content, action === 'still in memory' ? live : reselected ? [snapshot, replacement] : [snapshot])
    expect(screen.queryByText(file.name)).toBeNull()
    expect(send()).toBeDisabled()
  } finally {
    mockTranslateAttachmentNames = false
    await view?.unmount()
  }
})

it('does not apply a queued removal to a new draft with the same attachment ID', async () => {
  const file: Attachment = { id: 'saved-document:note', type: 'text', name: 'Note.txt', uri: '', mimeType: 'text/plain', size: 0, savedDocumentId: 'note' }
  const replacement = { ...file, name: 'Updated note.txt' }
  const onSend = jest.fn()
  const composer = (key: string, item: Attachment) => <Composer initialDraft={key} initialDraftKey={key} initialAttachments={[item]}
    onSend={onSend} viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  const screen = await render(composer('Original', file))
  const remove = () => screen.getByRole('button', { name: 'chat.removeAttachment' })
  const queuedClick = remove().props.onClick
  await screen.rerender(composer('Edited message', replacement))
  expect(screen.getByText(replacement.name)).toBeVisible()
  await act(() => queuedClick({ nativeEvent: {} }))
  expect(screen.queryByText(replacement.name)).not.toBeNull()
  expect(screen.getByLabelText('chat.inputAccessibility')).toHaveProp('value', 'Edited message')
  await fireEvent.press(remove())
  expect(screen.queryByText(replacement.name)).toBeNull()
  expect(onSend).not.toHaveBeenCalled()
})

it.each(['before rejection', 'after rejection'] as const)('keeps both attachments when a local file is added %s', async order => {
  let rejectSend!: (error: Error) => void
  const sending = new Promise<void>((_resolve, reject) => { rejectSend = reject })
  const onSend = jest.fn(() => sending)
  const text = 'Compare the examples in the notes.'
  const original = { id: 'original', type: 'text' as const, name: 'Original notes.txt', uri: '', mimeType: 'text/plain', size: 0, savedDocumentId: 'notes' }
  const added = { id: 'added', type: 'text' as const, name: 'New file.txt', uri: 'file:///new-file.txt', mimeType: 'text/plain', size: 4, base64: 'dGVzdA==' }
  jest.mocked(pickDocument).mockResolvedValueOnce(added)

  const view = await render(<Composer initialDraft={text} initialDraftKey="attachment-recovery" initialAttachments={[original]} onSend={onSend}
    utilitiesOpen viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
  const attachFile = () => fireEvent.press(view.getByRole('button', { name: 'chat.attachFile' }))

  try {
    await fireEvent.press(view.getByRole('button', { name: 'chat.sendMessage' }))
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenCalledWith(text, [original])
    if (order === 'before rejection') {
      await attachFile()
      expect(view.queryByText(added.name)).not.toBeNull()
    }
    await act(async () => { rejectSend(new Error('send rejected')); await sending.catch(() => undefined) })
    if (order === 'after rejection') await attachFile()

    expect(view.queryByText(added.name)).not.toBeNull()
    expect(view.queryByText(original.name)).not.toBeNull()
  } finally {
    rejectSend(new Error('fixture cleanup'))
    await sending.catch(() => undefined)
    await view.unmount()
  }
})

it.each([
  { action: 'undo', outcome: 'accepted' },
  { action: 'redo', outcome: 'accepted' },
  { action: 'undo', outcome: 'rejected' },
  { action: 'redo', outcome: 'rejected' },
] as const)('forgets cleared $action history and keeps new history when the old send is $outcome', async ({ action, outcome }) => {
  const key = `clear-during-send-${action}-${outcome}`
  const persistence = createConversationComposerDraftPersistence({ storage: {
    read: async () => null, write: async () => {}, remove: async () => {},
  } })
  let finishSend!: () => void
  const sending = new Promise<void | false>(resolve => { finishSend = () => resolve(outcome === 'accepted' ? undefined : false) })
  const onSend = jest.fn(() => sending)
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  const discardedDraft = 'Discard this next draft.\nSecond line.\nThird line.\nFourth line.\nFifth line.\nSixth line.\nSeventh line.'
  const freshDraft = 'Fresh draft after clearing.\nSecond line.\nThird line.\nFourth line.\nFifth line.\nSixth line.\nSeventh line.'

  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend}
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    await fireEvent.changeText(input(), 'Message being sent')
    await fireEvent.press(screen.getByRole('button', { name: 'chat.sendMessage' }))
    expect(onSend).toHaveBeenCalledTimes(1)
    await fireEvent.changeText(input(), discardedDraft)
    await fireEvent(input(), 'contentSizeChange', { nativeEvent: { contentSize: { width: 300, height: 8 * 22 + 16 } } })
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerExpandDraft' }))
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerQuote' }))
    if (action === 'redo') await fireEvent.press(screen.getByRole('button', { name: 'chat.composerUndo' }))

    await act(async () => { await resetConversationComposerDrafts(() => persistence.clear()) })
    expect(input()).toHaveProp('value', '')
    expect(screen.queryByRole('button', { name: 'chat.composerUndo', disabled: false })).toBeNull()
    expect(screen.queryByRole('button', { name: 'chat.composerRedo', disabled: false })).toBeNull()
    await fireEvent.changeText(input(), freshDraft)
    await fireEvent(input(), 'contentSizeChange', { nativeEvent: { contentSize: { width: 300, height: 8 * 22 + 16 } } })
    const expand = screen.queryByRole('button', { name: 'chat.composerExpandDraft' })
    if (expand) await fireEvent.press(expand)
    expect(screen.getByRole('button', { name: 'chat.composerRedo' })).toBeDisabled()
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerUndo' }))
    expect(input()).toHaveProp('value', '')
    expect(screen.queryByRole('button', { name: 'chat.composerUndo', disabled: false })).toBeNull()
    expect(screen.getByRole('button', { name: 'chat.composerRedo' })).toBeEnabled()

    await act(async () => { finishSend(); await sending })
    expect(input()).toHaveProp('value', '')
    expect(screen.getByRole('button', { name: 'chat.composerRedo' })).toBeEnabled()
    await fireEvent.press(screen.getByRole('button', { name: 'chat.composerRedo' }))
    expect(input()).toHaveProp('value', freshDraft)
  } finally {
    await act(async () => { finishSend(); await sending })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it('keeps a file added after reset without restoring the rejected draft', async () => {
  const key = 'reset-during-send'
  const text = 'Notes discarded by reset.'
  const original = { id: 'original', documentId: 'notes', name: 'Original notes.txt' }
  const added = { id: 'added', type: 'text' as const, name: 'New file.txt', uri: 'file:///new-file.txt', mimeType: 'text/plain', size: 4, base64: 'dGVzdA==' }
  const { restart, finishRead } = delayDraftRead(key, text, [original])
  const persistence = restart()
  let rejectSend!: (error: Error) => void
  const sending = new Promise<void>((_resolve, reject) => { rejectSend = reject })
  const onSend = jest.fn(() => sending)
  let view: Awaited<ReturnType<typeof render>> | undefined
  bindConversationComposerDraftPersistence(persistence)

  try {
    await finishRead()
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend}
      utilitiesOpen viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await fireEvent.press(screen.getByRole('button', { name: 'chat.sendMessage' }))
    expect(onSend).toHaveBeenCalledWith(text, [expect.objectContaining({ id: original.id, savedDocumentId: original.documentId })],
      expect.stringMatching(/^composer-/))
    await act(async () => { notifyConversationComposerDraftReset(); await persistence.clear() })
    jest.mocked(pickDocument).mockResolvedValueOnce(added)
    await fireEvent.press(screen.getByRole('button', { name: 'chat.attachFile' }))
    expect(screen.queryByText(added.name)).not.toBeNull()

    await act(async () => { rejectSend(new Error('send rejected')); await sending.catch(() => undefined) })
    expect(screen.queryByText(added.name)).not.toBeNull()
    expect(screen.queryByText(original.name)).toBeNull()
    expect(screen.getByLabelText('chat.inputAccessibility')).toHaveProp('value', '')
  } finally {
    await act(async () => { rejectSend(new Error('fixture cleanup')); await sending.catch(() => undefined) })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it.each([
  { entry: 'chat.attachFile', picker: pickDocument, type: 'text', name: 'Empty.txt', mimeType: 'text/plain', text: '' },
  { entry: 'chat.attachImage', picker: pickImage, type: 'image', name: 'Empty.png', mimeType: 'image/png', text: 'Keep this question' },
] as const)('does not offer to send an empty local attachment from $entry and accepts a retry', async ({ entry, picker, type, name, mimeType, text }) => {
  const onSend = jest.fn()
  const empty = { id: 'empty', uri: '', type, name, mimeType, size: 0, base64: '' }
  const retry = { ...empty, id: 'retry', size: 1, base64: 'YQ==' }
  jest.mocked(picker).mockResolvedValueOnce(empty)
  const view = await render(<Composer initialDraft={text} onSend={onSend} utilitiesOpen viewportHeight={800}
    horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
  try {
    const attach = () => fireEvent.press(view.getByRole('button', { name: entry }))
    const before = mockToast.mock.calls.length
    await attach()
    expect(view.queryByText(name)).toBeNull()
    expect(view.getByLabelText('chat.inputAccessibility')).toHaveProp('value', text)
    expect(mockToast).toHaveBeenCalledTimes(before + 1)
    expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'chat.attachmentEmpty' }))
    if (!text) expect(view.queryByRole('button', { name: 'chat.sendMessage', disabled: false })).toBeNull()
    jest.mocked(picker).mockResolvedValueOnce(retry)
    await attach()
    expect(view.getByText(name)).toBeVisible()
    await fireEvent.press(view.getByRole('button', { name: 'chat.sendMessage' }))
    expect(onSend).toHaveBeenCalledWith(text, [retry])
  } finally { await view.unmount() }
})

it.each([
  { entry: 'chat.attachFile', picker: pickDocument, error: 'error.fileTooLarge', message: 'chat.fileTooLarge20' },
  { entry: 'chat.attachImage', picker: pickImage, error: 'error.fileTooLarge', message: 'chat.fileTooLarge20' },
  { entry: 'chat.attachCamera', picker: takePhoto, error: 'Unsupported file type: expected an image.', message: 'chat.attachmentImageRequired' },
  { entry: 'chat.attachImage', picker: pickImage, error: 'Unsupported file type: text/plain. Only images and videos are supported.', message: 'chat.attachmentImageRequired' },
  { entry: 'chat.attachCamera', picker: takePhoto, error: 'Camera permission is required to take a photo.', message: 'chat.attachmentPickerFailedMessage' },
])('explains $entry failure with $message and keeps the draft editable', async ({ entry, picker, error, message }) => {
  jest.mocked(picker).mockRejectedValueOnce(new Error(error))
  const view = await render(<Composer initialDraft="Keep this" onSend={jest.fn()} utilitiesOpen viewportHeight={800}
    horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
  try {
    const choose = () => view.getByRole('button', { name: entry })
    const before = mockToast.mock.calls.length
    await fireEvent.press(choose())
    expect(mockToast).toHaveBeenCalledTimes(before + 1)
    expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'chat.attachmentPickerFailed', message }))
    expect(view.getByLabelText('chat.inputAccessibility')).toHaveProp('value', 'Keep this')
    expect(choose()).not.toBeDisabled()
  } finally { await view.unmount() }
})

it.each(['selected', 'cancelled', 'failed'] as const)('opens only one attachment picker at a time and allows another after it is %s', async outcome => {
  const selected: Attachment = { id: 'selected-once', type: 'text', name: 'Selected once.txt', uri: 'file:///selected.txt', mimeType: 'text/plain', size: 4, base64: 'dGVzdA==' }
  const next = { ...selected, id: 'next-selection', name: 'Next selection.txt' }
  let finishPick!: (value: Attachment | null) => void
  let failPick!: (error: Error) => void
  const picking = new Promise<Attachment | null>((resolve, reject) => { finishPick = resolve; failPick = reject })
  let opened = false
  const startPick = jest.fn(() => {
    if (opened) return Promise.reject(new Error('A document picker is already in progress'))
    opened = true
    return picking
  })
  jest.mocked(pickDocument).mockReset().mockImplementation(startPick)
  jest.mocked(pickImage).mockClear()
  jest.mocked(takePhoto).mockClear()
  const toastCount = mockToast.mock.calls.length
  const composer = (utilitiesOpen = true) => <Composer onSend={jest.fn()} utilitiesOpen={utilitiesOpen} viewportHeight={800}
    horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  const view = await render(composer())
  let pressingPicker: ReturnType<typeof fireEvent.press> | undefined

  try {
    const attachFile = () => view.getByRole('button', { name: 'chat.attachFile' })
    const progress = () => view.queryByRole('progressbar', { name: 'chat.attachmentPickerPending' })
    expect(progress()).toBeNull()
    await act(async () => { pressingPicker = fireEvent.press(attachFile()) })
    expect(progress()).toBeVisible()
    for (const name of ['chat.attachFile', 'chat.attachImage', 'chat.attachCamera']) {
      expect(view.getByRole('button', { name })).toBeDisabled()
    }
    await view.rerender(composer(false))
    expect(view.queryByRole('button', { name: 'chat.attachFile' })).toBeNull()
    expect(progress()).toBeVisible()
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    await view.rerender(composer())
    await fireEvent.press(attachFile())
    await fireEvent.press(view.getByRole('button', { name: 'chat.attachImage' }))
    await fireEvent.press(view.getByRole('button', { name: 'chat.attachCamera' }))
    expect(startPick).toHaveBeenCalledTimes(1)
    expect(pickImage).not.toHaveBeenCalled()
    expect(takePhoto).not.toHaveBeenCalled()
    expect(mockToast).toHaveBeenCalledTimes(toastCount)

    await act(async () => {
      if (outcome === 'failed') failPick(new Error('Picker unavailable'))
      else finishPick(outcome === 'selected' ? selected : null)
      await pressingPicker
    })
    expect(progress()).toBeNull()
    for (const name of ['chat.attachFile', 'chat.attachImage', 'chat.attachCamera']) {
      expect(view.getByRole('button', { name })).not.toBeDisabled()
    }
    await view.rerender(composer(false))
    expect(appUpdateActivity.getSnapshot().blocked).toBe(outcome === 'selected')
    await view.rerender(composer())
    expect(view.queryAllByText(selected.name)).toHaveLength(outcome === 'selected' ? 1 : 0)
    expect(mockToast).toHaveBeenCalledTimes(toastCount + (outcome === 'failed' ? 1 : 0))
    jest.mocked(pickDocument).mockResolvedValueOnce(next)
    await fireEvent.press(attachFile())
    expect(pickDocument).toHaveBeenCalledTimes(2)
    expect(view.getByText(next.name)).toBeTruthy()
  } finally {
    await act(async () => { finishPick(null); await pressingPicker })
    await view.unmount()
    jest.mocked(pickDocument).mockReset()
  }
})

it.each([
  { entry: 'chat.attachFile', picker: pickDocument },
  { entry: 'chat.attachImage', picker: pickImage },
  { entry: 'chat.attachCamera', picker: takePhoto },
].flatMap(entry => ['success', 'failure'].map(outcome => ({ ...entry, outcome }))))(
  'cancels attachment selection from $entry before late $outcome without losing the draft or a retry', async ({ entry, picker, outcome }) => {
    const existing: Attachment = { id: 'existing', type: 'text', name: 'Already selected.txt', uri: '', mimeType: 'text/plain', size: 1, base64: 'YQ==' }
    const late = { ...existing, id: 'late', name: 'Cancelled selection.txt' }
    const next = { ...existing, id: 'retry', name: 'Retry selection.txt' }
    const original = Promise.withResolvers<Attachment | null>()
    const retry = Promise.withResolvers<Attachment | null>()
    jest.mocked(picker).mockReset().mockReturnValueOnce(original.promise)
    const onSend = jest.fn()
    const toastCount = mockToast.mock.calls.length
    const view = await render(<Composer initialDraft="Keep this question" initialAttachments={[existing]} onSend={onSend}
      utilitiesOpen viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    let firstPress: ReturnType<typeof fireEvent.press> | undefined
    let retryPress: ReturnType<typeof fireEvent.press> | undefined
    try {
      const choose = () => view.getByRole('button', { name: entry })
      const send = () => view.getByRole('button', { name: 'chat.sendMessage' })
      await act(() => { firstPress = fireEvent.press(choose()) })
      const firstSignal = jest.mocked(picker).mock.calls[0][0]
      const cancel = view.getByRole('button', { name: 'chat.cancelAttachmentSelection' })
      const oldCancel = cancel.props.onClick
      expect(send()).toBeDisabled()
      await fireEvent.press(cancel)
      expect(firstSignal?.aborted).toBe(true)
      expect(view.queryByRole('progressbar', { name: 'chat.attachmentPickerPending' })).toBeNull()
      expect(view.queryByRole('button', { name: 'chat.cancelAttachmentSelection' })).toBeNull()
      expect(view.getByLabelText('chat.inputAccessibility')).toHaveProp('value', 'Keep this question')
      expect(view.getByText(existing.name)).toBeVisible()
      expect(send()).toBeEnabled()
      expect(onSend).not.toHaveBeenCalled()

      jest.mocked(picker).mockReturnValueOnce(retry.promise)
      await act(() => { retryPress = fireEvent.press(choose()) })
      const retrySignal = jest.mocked(picker).mock.calls[1][0]
      expect(retrySignal).toBeDefined()
      expect(retrySignal).not.toBe(firstSignal)
      await act(() => oldCancel({ nativeEvent: {} }))
      expect(retrySignal?.aborted).toBe(false)
      await act(async () => {
        if (outcome === 'failure') original.reject(new Error('Late read failure'))
        else original.resolve(late)
        await firstPress
      })
      expect(view.queryByText(late.name)).toBeNull()
      expect(view.getByRole('progressbar', { name: 'chat.attachmentPickerPending' })).toBeVisible()
      expect(choose()).toBeDisabled()
      expect(send()).toBeDisabled()
      expect(mockToast).toHaveBeenCalledTimes(toastCount)
      await act(async () => { retry.resolve(next); await retryPress })
      expect(view.getByText(next.name)).toBeVisible()
      expect(send()).toBeEnabled()
      await act(() => oldCancel({ nativeEvent: {} }))
      await fireEvent.press(send())
      expect(onSend).toHaveBeenCalledWith('Keep this question', [existing, next])
    } finally {
      await act(async () => { original.resolve(null); retry.resolve(null); await firstPress; await retryPress })
      await view.unmount()
      jest.mocked(picker).mockReset()
    }
  },
)

it('releases an attachment-only update blocker when adding is cancelled with the tools panel closed', async () => {
  const pending = Promise.withResolvers<Attachment | null>()
  jest.mocked(pickDocument).mockReset().mockReturnValueOnce(pending.promise)
  const onSend = jest.fn()
  const composer = (utilitiesOpen: boolean) => <Composer onSend={onSend} utilitiesOpen={utilitiesOpen} viewportHeight={800}
    horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  const view = await render(composer(true))
  let pressing: ReturnType<typeof fireEvent.press> | undefined
  try {
    await act(() => { pressing = fireEvent.press(view.getByRole('button', { name: 'chat.attachFile' })) })
    await view.rerender(composer(false))
    expect(view.queryByRole('button', { name: 'chat.attachFile' })).toBeNull()
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    await fireEvent.press(view.getByRole('button', { name: 'chat.cancelAttachmentSelection' }))
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
    expect(view.queryByRole('progressbar', { name: 'chat.attachmentPickerPending' })).toBeNull()
    expect(onSend).not.toHaveBeenCalled()
    await act(async () => { pending.resolve(null); await pressing })
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
  } finally {
    await act(async () => { pending.resolve(null); await pressing })
    await view.unmount()
    jest.mocked(pickDocument).mockReset()
  }
})

it.each(['file', 'error', 'text only'] as const)('handles late picker results during same-conversation draft handoff: %s', async outcome => {
  const pending = Promise.withResolvers<Attachment | null>()
  const startPick = jest.fn((_signal?: AbortSignal) => pending.promise)
  jest.mocked(pickDocument).mockImplementationOnce(startPick)
  const oldFile: Attachment = { id: 'old', type: 'text', name: 'Previous file.txt', uri: 'file:///old.txt', mimeType: 'text/plain', size: 4, base64: 'dGVzdA==' }
  const newFile = { ...oldFile, id: 'replacement', name: 'Edited message.txt', uri: 'file:///replacement.txt' }
  const composer = (text: string, files?: Attachment[]) => <Composer initialDraft={text} initialDraftKey={text} initialAttachments={files}
    onSend={jest.fn()} utilitiesOpen viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  const screen = await render(composer('Original'))
  const attachFile = () => screen.getByRole('button', { name: 'chat.attachFile' })
  let pressing: ReturnType<typeof fireEvent.press> | undefined
  try {
    await act(async () => { pressing = fireEvent.press(attachFile()) })
    const signal = startPick.mock.calls[0][0]
    const toastCount = mockToast.mock.calls.length
    const replace = outcome !== 'text only'
    await screen.rerender(composer('Edited question', replace ? [newFile] : undefined))
    if (replace) expect(attachFile()).not.toBeDisabled()
    else expect(attachFile()).toBeDisabled()
    await act(async () => {
      if (outcome === 'error') pending.reject(new Error('Cannot read previous file'))
      else pending.resolve(oldFile)
      await pressing
    })
    expect(screen.getByLabelText('chat.inputAccessibility')).toHaveProp('value', 'Edited question')
    expect(screen.queryAllByText(oldFile.name)).toHaveLength(replace ? 0 : 1)
    expect(screen.queryAllByText(newFile.name)).toHaveLength(replace ? 1 : 0)
    expect(mockToast).toHaveBeenCalledTimes(toastCount)
    expect(signal?.aborted).toBe(replace)
    expect(attachFile()).not.toBeDisabled()
  } finally {
    await act(async () => { pending.resolve(null); await pressing })
    await screen.unmount()
  }
})

it.each(['reset', 'switch', 'unmount', 'attachment handoff'] as const)('cancels the file picker on %s and ignores its late result without affecting a new selection', async exit => {
  const key = `${exit}-during-picker`
  const { restart, finishRead } = delayDraftRead(key, 'Notes discarded by reset.', [])
  const persistence = restart()
  const selected = { id: 'selected', type: 'text' as const, name: 'Old file.txt', uri: 'file:///old-file.txt', mimeType: 'text/plain', size: 4, base64: 'dGVzdA==' }
  let finishPick!: () => void
  const picking = new Promise<typeof selected>(resolve => { finishPick = () => resolve(selected) })
  let view: Awaited<ReturnType<typeof render>> | undefined
  let finishCurrentPick = () => {}
  let pressingCurrentPicker: ReturnType<typeof fireEvent.press> | undefined
  bindConversationComposerDraftPersistence(persistence)
  const composer = (draftKey = key, file?: Attachment) => <Composer draftPersistenceKey={draftKey} onSend={jest.fn()}
    initialAttachments={file ? [file] : undefined} utilitiesOpen viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />

  try {
    await finishRead()
    let screen = view = await render(composer())
    const attachFile = screen.getByRole('button', { name: 'chat.attachFile' })
    const startPick = jest.fn((_signal?: AbortSignal) => picking)
    jest.mocked(pickDocument).mockImplementationOnce(startPick)
    let pressingPicker!: ReturnType<typeof fireEvent.press>
    await act(async () => { pressingPicker = fireEvent.press(attachFile) })
    expect(startPick).toHaveBeenCalledTimes(1)
    const signal = startPick.mock.calls[0][0]
    expect(signal).toBeDefined()
    expect(signal?.aborted).toBe(false)
    if (exit === 'reset') await act(async () => { notifyConversationComposerDraftReset(); await persistence.clear() })
    else if (exit === 'switch') await screen.rerender(composer('next-picker-owner'))
    else if (exit === 'attachment handoff') await screen.rerender(composer(key, { ...selected, id: 'other', name: 'Replacement.txt' }))
    else { await screen.unmount(); view = undefined }
    expect(signal?.aborted).toBe(true)

    if (exit === 'unmount') screen = view = await render(composer())
    expect(screen.queryByRole('progressbar', { name: 'chat.attachmentPickerPending' })).toBeNull()
    const current = { ...selected, id: 'current', name: 'Current file.txt' }
    const currentPicking = new Promise<typeof current>(resolve => { finishCurrentPick = () => resolve(current) })
    const currentPick = jest.fn((_signal?: AbortSignal) => currentPicking)
    jest.mocked(pickDocument).mockImplementationOnce(currentPick)
    await act(async () => { pressingCurrentPicker = fireEvent.press(screen.getByRole('button', { name: 'chat.attachFile' })) })
    const currentSignal = currentPick.mock.calls[0][0]
    expect(currentSignal).toBeDefined()
    expect(currentSignal?.aborted).toBe(false)
    expect(currentSignal).not.toBe(signal)
    const pickerCallCount = jest.mocked(pickDocument).mock.calls.length

    const toastCount = mockToast.mock.calls.length
    await act(async () => { finishPick(); await pressingPicker })

    expect(screen.queryByText(selected.name)).toBeNull()
    expect(screen.getByRole('progressbar', { name: 'chat.attachmentPickerPending' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'chat.attachFile' })).toBeDisabled()
    await fireEvent.press(screen.getByRole('button', { name: 'chat.attachFile' }))
    expect(pickDocument).toHaveBeenCalledTimes(pickerCallCount)
    await act(async () => { finishCurrentPick(); await pressingCurrentPicker })
    expect(screen.queryByRole('progressbar', { name: 'chat.attachmentPickerPending' })).toBeNull()
    expect(screen.getByText(current.name)).toBeTruthy()
    expect(currentSignal?.aborted).toBe(false)
    expect(mockToast).toHaveBeenCalledTimes(toastCount)
  } finally {
    await act(async () => { finishPick(); finishCurrentPick(); await pressingCurrentPicker })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it.each([
  { mode: 'idle', streaming: false, outcome: 'accepted' },
  { mode: 'streaming with a rejected send', streaming: true, outcome: 'rejected' },
  { mode: 'canceled while restoring', streaming: false, outcome: 'canceled' },
])('checks repair replay ownership after restore without changing the draft: $mode', async ({ streaming, outcome }) => {
  jest.useFakeTimers()
  const key = 'repair-while-restoring'
  const draftText = 'Unsent analysis for a different task.'
  const document = { id: 'attachment-a', documentId: 'document-a', name: 'Unsent notes.txt' }
  const { originalDraft, storage, restart, finishRead } = delayDraftRead(key, draftText, [document])
  const persistence = restart()
  let finishSend!: () => void
  const pendingSend = new Promise<void>(resolve => { finishSend = resolve }).then(() => {
    if (outcome === 'rejected') throw new Error('repair prompt rejected')
  })
  const onSend = jest.fn(() => pendingSend)
  const onSendWhileStreaming = jest.fn(() => pendingSend)
  let current = true
  const request: ComposerExternalSubmission = {
    content: 'Verify the repaired local connection with a regression test.',
    isCurrent: () => current,
    onSettled: jest.fn(),
  }
  const composer = (externalSubmission?: ComposerExternalSubmission) => <Composer draftPersistenceKey={key}
    externalSubmission={externalSubmission} onSend={onSend} onSendWhileStreaming={onSendWhileStreaming} streaming={streaming}
    viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined

  try {
    view = await render(composer())
    expect(storage.read).toHaveBeenCalledTimes(1)
    await view.rerender(composer(request))
    expect(onSend).not.toHaveBeenCalled()
    expect(onSendWhileStreaming).not.toHaveBeenCalled()
    expect(request.onSettled).not.toHaveBeenCalled()

    if (outcome === 'canceled') current = false
    await act(finishRead)
    const submit = streaming ? onSendWhileStreaming : onSend
    const expectedCalls = outcome === 'canceled' ? [] : [[request.content, []]]
    expect(submit.mock.calls).toEqual(expectedCalls)
    expect(streaming ? onSend : onSendWhileStreaming).not.toHaveBeenCalled()
    expect(view.getByLabelText('chat.inputAccessibility')).toHaveProp('value', draftText)
    expect(view.getByText(document.name)).toBeTruthy()
    expect(request.onSettled).not.toHaveBeenCalled()

    await act(async () => { finishSend(); await pendingSend.catch(() => undefined) })
    await view.rerender(composer())
    await view.rerender(composer(request))
    expect(submit.mock.calls).toEqual(expectedCalls)
    expect(jest.mocked(request.onSettled).mock.calls).toEqual(outcome === 'canceled' ? [] : [[outcome === 'accepted']])
    expect(view.getByLabelText('chat.inputAccessibility')).toHaveProp('value', draftText)
    expect(view.getByText(document.name)).toBeTruthy()
    await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
    expect(await restart().load(key)).toEqual(originalDraft)
    expect(storage.write).not.toHaveBeenCalled()
  } finally {
    await act(finishRead)
    await act(async () => { finishSend(); await pendingSend.catch(() => undefined) })
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
    jest.useRealTimers()
  }
})

it.each(['queued', 'cancel', 'typing before confirm', 'typing during stop', 'typing before render', 'added file', 'replaced file', 'unchanged'] as const)(
  'protects the current composer during a delayed question edit (%s)', async change => {
    jest.useFakeTimers()
    const key = `edit-question-${change}`
    const original = 'Unsent question'
    const { restart, finishRead } = delayDraftRead(key, original, [])
    const persistence = restart()
    const file: Attachment = { id: 'file', type: 'pdf', name: 'Notes.pdf', uri: 'file:///notes.pdf', mimeType: 'application/pdf', size: 4 }
    const replacement = { ...file, name: 'Updated.pdf', uri: 'file:///updated.pdf' }
    const question = { id: 'question', role: 'user' as const, content: 'Earlier question', timestamp: 1, status: 'done' as const,
      attachments: change === 'added file' || change === 'cancel' ? [file] : undefined }
    const conversation: Conversation = { id: key, title: 'Chat', providerId: 'fixture', model: 'fixture', systemPrompt: '',
      temperature: 0.7, maxTokens: 128, createdAt: 1, updatedAt: 2, messages: [question] }
    const previous = useChatStore.getState()
    const stop = Promise.withResolvers<boolean>()
    const safeStopMessage = jest.fn(() => stop.promise)
    const prompt = Promise.withResolvers<boolean>()
    const confirm = jest.fn(() => prompt.promise)
    const updateConversation = jest.fn(), toast = jest.fn(), setActiveActionMessageId = jest.fn()
    const workspace = createRef<ReturnType<typeof useChatWorkspaceDraftSession>>()
    const selection = createRef<ReturnType<typeof useChatMessageSelectionController>>()
    function Workspace() {
      const { t } = useTranslation()
      const session = useChatWorkspaceDraftSession(key)
      useImperativeHandle(workspace, () => session)
      const actions = useChatMessageSelectionController({ conversation, t, safeStopMessage,
        updateConversation, dialog: { toast, confirm }, setActiveActionMessageId, onApplyStarter: session.applyQuickStartDraft })
      useImperativeHandle(selection, () => actions)
      return <ChatWorkspaceDraftContext.Provider value={session}>
        <Composer draftPersistenceKey={key} onSend={jest.fn()} utilitiesOpen initialDraft={session.quickStartDraft?.content}
          initialAttachments={session.quickStartDraft?.attachments} initialDraftKey={session.quickStartDraft?.key}
          restoreInitialDraftIfEmpty={session.quickStartDraft?.restoreIfEmpty} viewportHeight={800} horizontalPadding={12}
          safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
      </ChatWorkspaceDraftContext.Provider>
    }
    bindConversationComposerDraftPersistence(persistence)
    useChatStore.setState({ conversations: [conversation], currentId: key })
    let view: Awaited<ReturnType<typeof render>> | undefined
    let editing: Promise<void> | undefined
    try {
      const screen = view = await render(<ChatContextDraftProvider scopeKey={key}><Workspace /></ChatContextDraftProvider>)
      if (change === 'unchanged') {
        await act(() => { editing = selection.current?.editUserMessage(question) })
        expect(safeStopMessage).not.toHaveBeenCalled()
        expect(confirm).not.toHaveBeenCalled()
        expect(toast).toHaveBeenCalledWith({ title: 'messageBubble.editBusy', tone: 'amber' })
        toast.mockClear()
      }
      await act(finishRead)
      const input = () => screen.getByLabelText('chat.inputAccessibility')
      const attach = async (item: Attachment) => {
        jest.mocked(pickDocument).mockResolvedValueOnce(item)
        await fireEvent.press(screen.getByRole('button', { name: 'chat.attachFile' }))
        expect(screen.getByText(item.name)).toBeTruthy()
      }
      expect(input()).toHaveProp('value', original)
      if (change === 'queued') {
        await act(() => workspace.current?.setPendingStreamingMessage({ conversationId: key, intent: 'queue',
          content: 'Send this later', attachments: [file], requestedOutput: 'auto' }))
        await act(() => selection.current?.editUserMessage(question))
        expect(confirm).not.toHaveBeenCalled()
        expect(toast).toHaveBeenCalledWith({ title: 'messageBubble.editBusy', tone: 'amber' })
        expect(safeStopMessage).not.toHaveBeenCalled()
        expect(workspace.current?.pendingStreamingMessage).toMatchObject({ content: 'Send this later', attachments: [file] })
        expect(input()).toHaveProp('value', original)
        return
      }
      if (change === 'replaced file' || change === 'unchanged') await attach(file)
      if (change === 'cancel') await attach(replacement)
      await act(() => { editing = selection.current?.editUserMessage(question) })
      expect(confirm).toHaveBeenCalledTimes(1)
      const warning = ['messageBubble.editConfirmLast', 'messageBubble.editConfirmReplaceText']
      if (change === 'cancel') warning.push('messageBubble.editConfirmReplaceFiles')
      if (change === 'replaced file' || change === 'unchanged') warning.push('messageBubble.editConfirmKeepFiles')
      expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ message: warning.join('\n'), confirmLabel: 'messageBubble.editConfirmMove' }))
      expect(safeStopMessage).not.toHaveBeenCalled()
      if (change === 'typing before confirm') await fireEvent.changeText(input(), 'New text')
      await act(() => { prompt.resolve(change !== 'cancel') })
      if (change === 'typing before confirm' || change === 'cancel') {
        await editing
        expect(safeStopMessage).not.toHaveBeenCalled()
        expect(updateConversation).not.toHaveBeenCalled()
        expect(input()).toHaveProp('value', change === 'cancel' ? original : 'New text')
        if (change === 'cancel') expect(screen.getByText(replacement.name)).toBeTruthy()
        return
      }
      expect(safeStopMessage).toHaveBeenCalledWith(key)
      if (change === 'typing during stop') await fireEvent.changeText(input(), 'New text')
      await act(async () => { stop.resolve(true); await editing })
      expect(selection.current?.rewindingMessageIds.has(question.id)).toBe(change !== 'typing during stop')
      if (change === 'replaced file') await fireEvent.press(screen.getByRole('button', { name: 'chat.removeAttachment' }))
      if (change === 'added file' || change === 'replaced file') await attach(replacement)
      await act(() => {
        if (change === 'typing before render') input().props.onChangeText('New text')
        jest.advanceTimersByTime(180)
      })
      expect(selection.current?.rewindingMessageIds.size).toBe(0)
      const expected = change === 'unchanged' ? question.content : change.startsWith('typing') ? 'New text' : original
      expect(input()).toHaveProp('value', expected)
      if (change === 'unchanged') {
        expect(updateConversation).toHaveBeenCalledWith(key, { messages: [] })
        expect(toast).toHaveBeenCalledWith({ title: 'messageBubble.editInserted', tone: 'mint' })
        expect(screen.getByText(file.name)).toBeTruthy()
      } else {
        expect(updateConversation).not.toHaveBeenCalled()
        expect(toast).not.toHaveBeenCalled()
        if (!change.startsWith('typing')) expect(screen.getByText(replacement.name)).toBeTruthy()
      }
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      await expect(restart().load(key)).resolves.toMatchObject({ content: expected })
    } finally {
      prompt.resolve(false)
      stop.resolve(false)
      await act(finishRead)
      await editing
      await view?.unmount()
      useChatStore.setState(previous)
      notifyConversationComposerDraftReset()
      releaseConversationComposerDraftPersistence(persistence)
      jest.useRealTimers()
    }
  },
)

it('waits for restore before replacing the initial text and keeps the saved document', async () => {
  const key = 'replace-text-while-restoring'
  const document = { id: 'attachment-a', documentId: 'document-a', name: 'Unsent notes.txt' }
  const { originalDraft, storage, restart, finishRead, readStored } = delayDraftRead(key, 'Previously saved text', [document])
  const persistence = restart()
  const replacement = 'Please revise the introduction.'
  const onSend = jest.fn()
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined

  try {
    const rendered = await render(<Composer draftPersistenceKey={key} initialDraft={replacement} initialDraftKey="replace-text" onSend={onSend}
      viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    view = rendered
    const input = () => rendered.getByLabelText('chat.inputAccessibility')
    expect(input()).toHaveProp('value', '')
    expect(storage.read).toHaveBeenCalledTimes(1)
    expect(storage.write).not.toHaveBeenCalled()
    expect(readStored()?.drafts).toEqual([originalDraft])

    await act(finishRead)
    expect(input()).toHaveProp('value', replacement)
    expect(rendered.getByText(document.name)).toBeTruthy()
    expect(await restart().load(key)).toMatchObject({ content: replacement, documents: [document] })
    expect(onSend).not.toHaveBeenCalled()
  } finally {
    await act(finishRead)
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it.each(['identical new draft', 'no new draft', 'rejected send'] as const)('keeps only the draft that still needs saving: %s', async scenario => {
  jest.useFakeTimers()
  let stored: unknown = null
  const storage = {
    read: async () => stored,
    write: jest.fn(async (value: unknown) => { stored = value }),
    remove: async () => { stored = null },
  }
  const persistence = createConversationComposerDraftPersistence({ storage, now: () => 100 })
  bindConversationComposerDraftPersistence(persistence)

  const rejects = scenario === 'rejected send'
  let finishSend!: (accepted: boolean) => void
  const sending = new Promise<boolean>(resolve => { finishSend = resolve }).then(accepted => {
    if (!accepted) throw new Error('send rejected')
  })
  const onSend = jest.fn<Promise<void>, [string, Attachment[], string?]>(() => sending)
  const key = 'reopen-before-completing-send'
  const text = 'Please check the saved draft.'
  const editor = () => <Composer draftPersistenceKey={key} onSend={onSend}
    viewportHeight={800} horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0}
    keyboardLift={0} motion="none" />

  try {
    const original = await render(editor())
    await fireEvent.changeText(original.getByLabelText('chat.inputAccessibility'), text)
    await fireEvent.press(original.getByRole('button', { name: 'chat.sendMessage' }))
    const submissionId = onSend.mock.calls[0]?.[2]
    expect(submissionId).toEqual(expect.stringMatching(/^composer-/))
    expect(original.getByLabelText('chat.inputAccessibility')).toHaveProp('value', '')
    if (!rejects) await original.unmount()

    const hasNewDraft = scenario === 'identical new draft'
    if (hasNewDraft) {
      const reopened = await render(editor())
      const input = reopened.getByLabelText('chat.inputAccessibility')
      const writesBeforeEdit = storage.write.mock.calls.length
      await fireEvent.changeText(input, '')
      await fireEvent.changeText(input, text)
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      expect(storage.write).toHaveBeenCalledTimes(writesBeforeEdit + 1)
      await reopened.unmount()
    }
    expect((await persistence.load(key))?.content).toBe(text)
    if (!rejects && !hasNewDraft) expect((await persistence.load(key))?.submissionId).toBe(submissionId)

    await act(async () => { finishSend(!rejects); await sending.catch(() => undefined) })
    if (rejects) {
      expect(original.getByLabelText('chat.inputAccessibility')).toHaveProp('value', text)
      await act(async () => jest.advanceTimersByTime(COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS))
      await original.unmount()
    }

    const expected = hasNewDraft || rejects ? text : undefined
    const restarted = createConversationComposerDraftPersistence({ storage, now: () => 100 })
    expect((await restarted.load(key))?.content).toBe(expected)

    const restored = await render(editor())
    expect(restored.getByLabelText('chat.inputAccessibility')).toHaveProp('value', expected ?? '')
    expect(onSend).toHaveBeenCalledTimes(1)
    await restored.unmount()
  } finally {
    await act(async () => { finishSend(true); await sending.catch(() => undefined); notifyConversationComposerDraftReset() })
    releaseConversationComposerDraftPersistence(persistence)
    jest.useRealTimers()
  }
})

it('does not submit an unrecorded draft identity and retains text and attachments for retry', async () => {
  const key = 'submission-draft-write-failure'
  const content = 'Keep this draft until it can be sent.'
  const document = { id: 'attachment-a', documentId: 'document-a', name: 'Saved notes.txt' }
  const { storage, restart, finishRead } = delayDraftRead(key, content, [document], false)
  const persistence = restart()
  const onSend = jest.fn<Promise<void>, [string, Attachment[], string?]>(async () => {})
  storage.write.mockRejectedValueOnce(new Error('fixture: draft submission write failed'))
  bindConversationComposerDraftPersistence(persistence)
  let view: Awaited<ReturnType<typeof render>> | undefined
  try {
    const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
    await act(finishRead)
    const input = () => screen.getByLabelText('chat.inputAccessibility')
    const send = () => screen.getByRole('button', { name: 'chat.sendMessage' })
    await fireEvent.press(send())
    expect(onSend).not.toHaveBeenCalled()
    expect(input()).toHaveProp('value', content)
    expect(screen.getByText(document.name)).toBeTruthy()

    onSend.mockImplementationOnce(async (_content, _attachments, id) => {
      await expect(restart().load(key)).resolves.toMatchObject({ content, documents: [document], submissionId: id })
    })
    await fireEvent.press(send())
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend.mock.calls[0][2]).toEqual(expect.stringMatching(/^composer-/))
    expect(input()).toHaveProp('value', '')
    expect(screen.queryByText(document.name)).toBeNull()
  } finally {
    await act(finishRead)
    await view?.unmount()
    notifyConversationComposerDraftReset()
    releaseConversationComposerDraftPersistence(persistence)
  }
})

it.each([
  { outcome: 'fails in the background', rejected: true, resumed: false },
  { outcome: 'fails after returning to the foreground', rejected: true, resumed: true },
  { outcome: 'succeeds in the background', rejected: false, resumed: false },
])('keeps the correct Android draft after a submission write $outcome', async ({ rejected, resumed }) => {
    jest.useFakeTimers()
    const platform = jest.replaceProperty(Platform, 'OS', 'android')
    const key = 'failed-document-admission-during-background'
    const originalText = 'Draft before the last edit.'
    const newText = 'Keep this latest draft and its document.'
    const document = { id: 'saved-document:notes', documentId: 'notes', name: 'Saved notes.txt' }
    const { storage, restart, finishRead } = delayDraftRead(key, originalText, [document])
    const persistence = restart()
    const subscriptions = jest.mocked(AppState.addEventListener).mock.calls
    const before = subscriptions.length
    const changeState = (next: AppStateStatus) => act(() => {
      for (const [type, listener] of subscriptions.slice(before)) if (type === 'change') listener(next)
    })
    let finishWrite!: () => void
    const writing = new Promise<void>(resolve => { finishWrite = resolve })
    const write = storage.write.getMockImplementation()!
    storage.write.mockImplementationOnce(async value => {
      await writing
      if (rejected) throw new Error('fixture: submission identity write failed')
      await write(value)
    })
    const onSend = jest.fn()
    bindConversationComposerDraftPersistence(persistence)
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      const screen = view = await render(<Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
        horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />)
      await act(finishRead)
      const input = () => screen.getByLabelText('chat.inputAccessibility')
      const send = () => screen.getByRole('button', { name: 'chat.sendMessage' })
      await fireEvent.changeText(input(), newText)
      await fireEvent.press(send())
      expect(storage.write.mock.calls[0]?.[0]?.drafts[0]).toMatchObject({ content: newText, submissionId: expect.any(String) })
      expect(await restart().load(key)).toMatchObject({ content: originalText, documents: [document] })
      await changeState('background')
      if (resumed) await changeState('active')
      await act(() => finishWrite())

      if (!rejected) {
        expect(onSend).toHaveBeenCalledTimes(1)
        expect(input()).toHaveProp('value', '')
        expect(screen.queryByText(document.name)).toBeNull()
        expect(await restart().load(key)).toBeNull()
        return
      }
      expect(onSend).not.toHaveBeenCalled()
      expect(input()).toHaveProp('value', newText)
      expect(screen.getByText(document.name)).toBeTruthy()
      // A cold launch must see the unsent edit without a timer or unmount write.
      expect(await restart().load(key)).toEqual({ key, content: newText, documents: [document], updatedAt: 100 })
    } finally {
      await act(() => finishWrite())
      await act(finishRead)
      await view?.unmount()
      notifyConversationComposerDraftReset()
      releaseConversationComposerDraftPersistence(persistence)
      platform.restore()
      jest.useRealTimers()
    }
  },
)

it.each(['blocked', 'rejected after leaving', 'committed after leaving', 'accepted', 'reset'] as const)(
  'keeps a later Home draft separate while the first send is %s', async outcome => {
    const key = '__setup__'
    const text = 'Read the sign.'
    const photo: Attachment = { id: 'sign', type: 'image', uri: 'file:///sign.png', name: 'Sign.png', mimeType: 'image/png', size: 4, base64: 'iVBORw==' }
    const { restart, storage, finishRead } = delayDraftRead(key, text, [])
    const persistence = restart()
    const writing = Promise.withResolvers<void>()
    const write = storage.write.getMockImplementation()!
    storage.write.mockImplementationOnce(async value => { await writing.promise; await write(value) })
    const dispatch = Promise.withResolvers<false | void>()
    const onSend = jest.fn<Promise<false | void>, [string, Attachment[], string?, (() => void)?]>().mockResolvedValue(undefined)
      .mockReturnValueOnce(dispatch.promise)
    const workspace = createRef<ReturnType<typeof useChatWorkspaceDraftSession>>()
    function Home() {
      const session = useChatWorkspaceDraftSession(null)
      useImperativeHandle(workspace, () => session)
      return <ChatWorkspaceDraftContext.Provider value={session}>
        <Composer draftPersistenceKey={key} onSend={onSend} utilitiesOpen initialDraft={session.quickStartDraft?.content}
          initialAttachments={session.quickStartDraft?.attachments} initialDraftKey={session.quickStartDraft?.key}
          restoreInitialDraftIfEmpty={session.quickStartDraft?.restoreIfEmpty} viewportHeight={800} horizontalPadding={12}
          safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
      </ChatWorkspaceDraftContext.Provider>
    }
    bindConversationComposerDraftPersistence(persistence)
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      let screen = view = await render(<Home />)
      await act(finishRead)
      const input = () => screen.getByLabelText('chat.inputAccessibility')
      const send = () => fireEvent.press(screen.getByRole('button', { name: 'chat.sendMessage' }))
      jest.mocked(pickImage).mockResolvedValueOnce(photo)
      await fireEvent.press(screen.getByRole('button', { name: 'chat.attachImage' }))
      await send()
      expect(onSend).not.toHaveBeenCalled()
      await fireEvent.changeText(input(), 'Next question')
      await act(() => writing.resolve())
      expect(onSend.mock.calls[0]?.slice(0, 3)).toEqual([text, [photo], expect.stringMatching(/^composer-/)])
      const leaving = outcome.endsWith('after leaving')
      if (leaving) {
        await screen.unmount()
        view = undefined
        await expect(restart().load(key)).resolves.toMatchObject({ content: 'Next question' })
        expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
        if (outcome === 'committed after leaving') {
          await act(() => onSend.mock.calls[0][3]?.())
          expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
        }
      }
      if (outcome === 'reset') await act(async () => { await persistence.clear(); notifyConversationComposerDraftReset() })
      await act(async () => {
        if (leaving) dispatch.reject(new Error('fixture: failed to send or start reply'))
        else dispatch.resolve(outcome === 'accepted' ? undefined : false)
        await dispatch.promise.catch(() => {})
      })
      if (leaving) screen = view = await render(<Home />)
      expect(input()).toHaveProp('value', outcome === 'reset' ? '' : 'Next question')
      expect(screen.queryByText(photo.name)).toBeNull()
      const recover = outcome === 'blocked' || outcome === 'rejected after leaving'
      expect(workspace.current?.drafts).toHaveLength(recover ? 1 : 0)
      if (recover) {
        expect(screen.getByTestId('composer-waiting-draft')).toBeVisible()
        await fireEvent.changeText(input(), '')
        expect(input()).toHaveProp('value', text)
        expect(screen.getByText(photo.name)).toBeVisible()
        expect(workspace.current?.drafts).toHaveLength(0)
      }
      expect(onSend).toHaveBeenCalledTimes(1)
    } finally {
      await act(() => { writing.resolve(); dispatch.resolve(false) })
      await act(finishRead)
      await view?.unmount()
      notifyConversationComposerDraftReset()
      releaseConversationComposerDraftPersistence(persistence)
    }
  })

it.each(['configuration block', 'send rejection', 'navigation before cancellation'] as const)(
  'preserves the saved Home draft until its send is admitted: %s', async outcome => {
    const key = '__setup__'
    const content = 'Compare the examples from the saved notes.'
    const document = { id: 'attachment-a', documentId: 'document-a', name: 'Saved notes.txt' }
    const { restart, finishRead } = delayDraftRead(key, content, [document])
    const persistence = restart()
    let cancelSend!: () => void
    const delayedCancellation = new Promise<false>(resolve => { cancelSend = () => resolve(false) })
    const onSend = jest.fn<Promise<false | void>, [string, Attachment[], string?]>().mockResolvedValue(undefined)
    if (outcome === 'configuration block') onSend.mockResolvedValueOnce(false)
    else if (outcome === 'send rejection') onSend.mockRejectedValueOnce(new Error('fixture: message not accepted'))
    else onSend.mockReturnValueOnce(delayedCancellation)
    const composer = () => <Composer draftPersistenceKey={key} onSend={onSend} viewportHeight={800}
      horizontalPadding={12} safeAreaTop={0} safeAreaBottom={0} keyboardLift={0} motion="none" />
    bindConversationComposerDraftPersistence(persistence)
    let view: Awaited<ReturnType<typeof render>> | undefined
    try {
      let screen = view = await render(composer())
      await act(finishRead)
      const input = () => screen.getByLabelText('chat.inputAccessibility')
      const send = () => screen.getByRole('button', { name: 'chat.sendMessage' })

      await fireEvent.press(send())
      expect(onSend).toHaveBeenCalledTimes(1)
      if (outcome === 'navigation before cancellation') {
        await screen.unmount()
        view = undefined
        await act(async () => { cancelSend(); await delayedCancellation })
        screen = view = await render(composer())
      }
      expect(input()).toHaveProp('value', content)
      expect(screen.getByText(document.name)).toBeTruthy()
      expect(await restart().load(key)).toMatchObject({ content, documents: [document] })

      await fireEvent.press(send())
      expect(onSend).toHaveBeenCalledTimes(2)
      expect(input()).toHaveProp('value', '')
      expect(screen.queryByText(document.name)).toBeNull()
      expect(await restart().load(key)).toBeNull()
    } finally {
      await act(finishRead)
      await act(async () => { cancelSend(); await delayedCancellation })
      await view?.unmount()
      notifyConversationComposerDraftReset()
      releaseConversationComposerDraftPersistence(persistence)
    }
  })
