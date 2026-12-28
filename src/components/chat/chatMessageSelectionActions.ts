import type { TFunction } from 'i18next'
import { randomUUID } from 'expo-crypto'
import * as FileSystem from 'expo-file-system/legacy'
import * as Linking from 'expo-linking'
import * as Sharing from 'expo-sharing'
import { Platform } from 'react-native'

import { isWebClipboardWritePending, writeClipboardText } from '@/platform/native/clipboard'
import { downloadBrowserTextFile } from '@/platform/native/browserFileDownload'
import { buildConversationDeepLink } from '@/presentation/app-shell/conversationDeepLink'
import { getConversationStoreRestoreRevision, isConversationStoreRestoreBlocked } from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import type { Conversation, Message } from '@/types/chatContracts'

import type { ChatContextDraft } from './chatContextDraft'
import { isUnfinishedReply } from './chatMessageEditState'
import { buildSelectedMessagesExportFileName, formatSelectedMessagesForExport } from './messageSelectionFormatting'

export type MessageActionDialog = {
  toast: (options: { title: string; message?: string; tone: 'mint' | 'amber' }) => void
  confirm: (options: {
    title: string
    signal?: AbortSignal
    message: string
    confirmLabel: string
    cancelLabel: string
    tone: 'danger' | 'mint'
  }) => Promise<boolean>
}

export async function copyConversationLinkToClipboard({
  conversationId,
  dialog,
  t,
  signal,
}: {
  conversationId: string
  dialog: MessageActionDialog
  t: TFunction
  signal?: AbortSignal
}) {
  if (signal?.aborted || (Platform.OS === 'web' && isWebClipboardWritePending())) return false
  const url = buildConversationDeepLink(Linking.createURL('/chat'), conversationId)
  const copied = await writeClipboardText(url).catch(() => false)
  if (signal?.aborted) return false
  if (!copied) {
    dialog.toast({ title: t('chat.clipboardUnavailable'), tone: 'amber' })
    return false
  }
  dialog.toast({ title: t('chat.linkCopied'), message: url, tone: 'mint' })
  return true
}

export async function copySelectedMessagesToClipboard({
  selectedMessages,
  dialog,
  t,
  language,
  signal,
  isCurrent,
}: {
  selectedMessages: Message[]
  dialog: MessageActionDialog
  t: TFunction
  language?: string
  signal?: AbortSignal
  isCurrent?: () => boolean
}): Promise<boolean> {
  if (signal?.aborted || isCurrent?.() === false || (Platform.OS === 'web' && isWebClipboardWritePending())) return false
  if (!selectedMessages.length) {
    dialog.toast({ title: t('messageBubble.multiSelectNone'), tone: 'amber' })
    return false
  }
  const text = formatSelectedMessagesForExport(selectedMessages, t, { language })
  const copied = await writeClipboardText(text).catch(() => false)
  if (signal?.aborted || isCurrent?.() === false) return false
  if (!copied) {
    dialog.toast({ title: t('chat.clipboardUnavailable'), tone: 'amber' })
    return false
  }
  dialog.toast({ title: t('common.copied'), message: t('messageBubble.multiSelectCopied', { count: selectedMessages.length }), tone: 'mint' })
  return true
}

export async function exportSelectedMessagesMarkdown({
  conversation,
  selectedMessages,
  dialog,
  t,
  language,
  signal,
}: {
  conversation: Conversation
  selectedMessages: Message[]
  dialog: MessageActionDialog
  t: TFunction
  language?: string
  signal?: AbortSignal
}): Promise<boolean> {
  if (signal?.aborted || (Platform.OS === 'web' && isWebClipboardWritePending())) return false
  if (!selectedMessages.length) {
    dialog.toast({ title: t('messageBubble.multiSelectNone'), tone: 'amber' })
    return false
  }

  const text = formatSelectedMessagesForExport(selectedMessages, t, { includeSources: true, language })
  if (selectedMessages.some((message) => message.citations?.length)) {
    const confirmed = await dialog.confirm({
      title: t('messageBubble.exportSourcesConfirmTitle'),
      message: t('messageBubble.exportSourcesConfirmMessage'),
      confirmLabel: t('messageBubble.export'),
      cancelLabel: t('common.cancel'),
      tone: 'mint',
      signal,
    })
    if (!confirmed || signal?.aborted || (Platform.OS === 'web' && isWebClipboardWritePending())) return false
  }

  const copied = await writeClipboardText(text).catch(() => false)
  if (signal?.aborted) return false
  if (!copied && Platform.OS !== 'web') {
    dialog.toast({ title: t('messageBubble.multiSelectExportFailed'), message: t('chat.clipboardUnavailable'), tone: 'amber' })
    return false
  }
  const exportFileName = buildSelectedMessagesExportFileName(conversation.title, conversation.id)
  if (Platform.OS === 'web') {
    // Clipboard access is a fallback, not a prerequisite for the requested download.
    try {
      downloadBrowserTextFile(text, exportFileName, 'text/markdown;charset=utf-8')
      if (signal?.aborted) return false
      dialog.toast({ title: t(copied ? 'common.copied' : 'messageBubble.export'), message: t('messageBubble.multiSelectExportDownloadPrepared'), tone: 'mint' })
    } catch {
      if (signal?.aborted) return false
      if (!copied) {
        dialog.toast({ title: t('messageBubble.multiSelectExportFailed'), tone: 'amber' })
        return false
      }
      dialog.toast({ title: t('common.copied'), message: t('messageBubble.multiSelectExportClipboardFallback'), tone: 'amber' })
    }
    return true
  }
  const exportDirectory = FileSystem.cacheDirectory ?? FileSystem.documentDirectory
  const sharingAvailable = exportDirectory && await Sharing.isAvailableAsync().catch(() => false)
  if (signal?.aborted) return false
  if (!sharingAvailable) {
    dialog.toast({ title: t('common.copied'), message: t('messageBubble.multiSelectExportClipboardFallback'), tone: 'mint' })
    return true
  }

  let ownedDirectory: string | undefined
  let fileWritten = false
  let sharingStarted = false
  try {
    const directory = `${exportDirectory}message-export-${randomUUID()}/`
    await FileSystem.makeDirectoryAsync(directory)
    ownedDirectory = directory
    if (signal?.aborted) return false
    const uri = `${directory}${exportFileName}`
    await FileSystem.writeAsStringAsync(uri, text, { encoding: FileSystem.EncodingType.UTF8 })
    fileWritten = true
    if (signal?.aborted) return false
    sharingStarted = true
    await Sharing.shareAsync(uri, {
      mimeType: 'text/markdown',
      dialogTitle: exportFileName,
      UTI: 'net.daringfireball.markdown',
    })
    if (signal?.aborted) return false
    dialog.toast({ title: t('common.copied'), message: t('messageBubble.multiSelectShareClosed', { count: selectedMessages.length }), tone: 'mint' })
    return true
  } catch {
    if (signal?.aborted) return false
    // The clipboard copy succeeded, but opening a share target is not a save.
    dialog.toast({ title: t('common.copied'), message: t('messageBubble.multiSelectExportClipboardFallback'), tone: 'amber' })
    return true
  } finally {
    // Closing the share sheet does not establish that its receiver finished reading.
    if (ownedDirectory && (!fileWritten || !sharingStarted)) await FileSystem.deleteAsync(ownedDirectory, { idempotent: true }).catch(() => undefined)
  }
}

export function confirmChatMessageEdit({ range, draft, dialog, t, signal }: {
  range: Message[]
  draft?: ChatContextDraft
  dialog: MessageActionDialog
  t: TFunction
  signal: AbortSignal
}) {
  const count = range.length - 1
  const details = [count ? t('messageBubble.editConfirmHistory', { count }) : t('messageBubble.editConfirmLast')]
  if (range.some(isUnfinishedReply)) details.push(t('messageBubble.editConfirmStop'))
  if (draft?.text.trim()) details.push(t('messageBubble.editConfirmReplaceText'))
  if (draft?.attachmentCount) details.push(range[0].attachments?.length
    ? t('messageBubble.editConfirmReplaceFiles') : t('messageBubble.editConfirmKeepFiles'))
  return dialog.confirm({
    title: t('messageBubble.editConfirmTitle'),
    message: details.join('\n'),
    confirmLabel: count ? t('messageBubble.editConfirm') : t('messageBubble.editConfirmMove'),
    cancelLabel: t('common.cancel'),
    tone: 'danger',
    signal,
  })
}

export async function deleteSelectedMessagesWithConfirmation({
  conversationId,
  selectedMessages,
  dialog,
  t,
  removeMessages,
  signal,
  isCurrent,
}: {
  conversationId: string
  selectedMessages: Message[]
  dialog: MessageActionDialog
  t: TFunction
  removeMessages: (id: string, messageIds: ReadonlySet<string>) => number
  signal?: AbortSignal
  isCurrent?: () => boolean
}): Promise<number> {
  const restoreRevision = getConversationStoreRestoreRevision()
  if (signal?.aborted || isConversationStoreRestoreBlocked() || isCurrent?.() === false) return 0
  const selected = new Set(selectedMessages.map((message) => message.id))
  if (!selected.size) {
    dialog.toast({ title: t('messageBubble.multiSelectNone'), tone: 'amber' })
    return 0
  }
  const confirmed = await dialog.confirm({
    title: t('messageBubble.multiSelectDeleteTitle', { count: selected.size }),
    message: t('messageBubble.multiSelectDeleteMessage'),
    confirmLabel: t('common.delete'),
    cancelLabel: t('common.cancel'),
    tone: 'danger',
    signal,
  })
  if (!confirmed || signal?.aborted || isConversationStoreRestoreBlocked()
    || restoreRevision !== getConversationStoreRestoreRevision() || isCurrent?.() === false) return 0

  const removed = removeMessages(conversationId, selected)
  if (!removed) {
    dialog.toast({ title: t('messageBubble.multiSelectDeleteFailed'), tone: 'amber' })
    return 0
  }
  dialog.toast({ title: t('messageBubble.multiSelectDeleted'), message: t('messageBubble.multiSelectDeletedMessage', { count: removed }), tone: 'mint' })
  return removed
}
