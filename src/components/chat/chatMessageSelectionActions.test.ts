import { createInstance, type TFunction } from 'i18next'
import * as Clipboard from 'expo-clipboard'
import * as Crypto from 'expo-crypto'
import * as FileSystem from 'expo-file-system/legacy'
import * as Linking from 'expo-linking'
import * as Sharing from 'expo-sharing'

import en from '@/i18n/resources/en.json'
import type { Conversation, Message } from '@/types/chatContracts'

import { copyConversationLinkToClipboard, copySelectedMessagesToClipboard, exportSelectedMessagesMarkdown } from './chatMessageSelectionActions'

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }))
jest.mock('expo-crypto', () => ({ randomUUID: jest.fn() }))
jest.mock('expo-linking', () => ({ createURL: jest.fn() }))
jest.mock('expo-sharing', () => ({ isAvailableAsync: jest.fn(), shareAsync: jest.fn() }))
jest.mock('expo-file-system/legacy', () => ({
  __esModule: true, cacheDirectory: 'file://export-cache/', documentDirectory: null,
  EncodingType: { UTF8: 'utf8' }, makeDirectoryAsync: jest.fn(), writeAsStringAsync: jest.fn(), deleteAsync: jest.fn(),
}))

let t: TFunction
const dialog = { toast: jest.fn(), confirm: jest.fn() }
const message: Message = {
  id: 'answer', role: 'assistant', content: 'Answer [1].', timestamp: 1788854500366, status: 'done',
  citations: [{ id: 'policy', type: 'knowledge', title: 'Atlas pilot policy', excerpt: 'private source content' }],
}
const conversation: Conversation = {
  id: 'chat', title: 'Atlas', providerId: 'unused', model: 'unused', systemPrompt: '', temperature: 0.7,
  maxTokens: 1024, messages: [message], createdAt: 0, updatedAt: 0,
}
const userProtocolExample = '```xml\n<think>Literal user example</think>\n```'
const selectedMessages: Message[] = [
  { ...message, id: 'example', role: 'user', content: userProtocolExample, citations: undefined },
  { ...message, responseText: '<THINK>Private outer <think>Private inner</THINK> Private tail</think>Answer [1].' },
]
const exportMessages = (selectedMessages = [message]) => exportSelectedMessagesMarkdown({ conversation, selectedMessages, dialog, t })
const exportDirectory = 'file://export-cache/message-export-00000000-0000-4000-8000-000000000001/'

beforeAll(async () => {
  t = await createInstance().init({ lng: 'en', resources: { en: { translation: en } } })
})

beforeEach(() => {
  jest.resetAllMocks()
  Object.assign(FileSystem, { cacheDirectory: 'file://export-cache/', documentDirectory: null })
  dialog.confirm.mockResolvedValue(true)
  jest.mocked(Linking.createURL).mockReturnValue('islemind://chat')
  jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true)
  jest.mocked(Crypto.randomUUID).mockReturnValue('00000000-0000-4000-8000-000000000001')
  jest.mocked(Sharing.isAvailableAsync).mockResolvedValue(true)
  jest.mocked(Sharing.shareAsync).mockResolvedValue(undefined)
  jest.mocked(FileSystem.makeDirectoryAsync).mockResolvedValue(undefined)
  jest.mocked(FileSystem.writeAsStringAsync).mockResolvedValue(undefined)
  jest.mocked(FileSystem.deleteAsync).mockResolvedValue(undefined)
})

it('copies the user example and public assistant answer without internal text, sources, or confirmation', async () => {
  const before = JSON.stringify(selectedMessages)
  const timestamp = new Date(message.timestamp).toLocaleString()
  expect(await copySelectedMessagesToClipboard({ selectedMessages, dialog, t })).toBe(true)
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith(
    `## 1. User · ${timestamp}\n\n${userProtocolExample}\n\n---\n\n## 2. Assistant · ${timestamp}\n\nAnswer [1].`,
  )
  expect(dialog.confirm).not.toHaveBeenCalled()
  expect(Sharing.shareAsync).not.toHaveBeenCalled()
  expect(JSON.stringify(selectedMessages)).toBe(before)
})

it.each(['false', 'rejection'])('does not claim an ordinary copy when the clipboard reports %s', async (failure) => {
  if (failure === 'false') jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false)
  else jest.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error('Unavailable'))
  expect(await copySelectedMessagesToClipboard({ selectedMessages: [message], dialog, t })).toBe(false)
  expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: t('chat.clipboardUnavailable'), tone: 'amber' }))
})

it.each(['false', 'rejection'])('does not claim a copied conversation link when the clipboard reports %s', async (failure) => {
  if (failure === 'false') jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false)
  else jest.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error('Unavailable'))
  expect(await copyConversationLinkToClipboard({ conversationId: conversation.id, dialog, t })).toBe(false)
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith('islemind://chat/chat')
  expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: t('chat.clipboardUnavailable'), tone: 'amber' }))
})

it('waits for source-disclosure consent and cancellation has no clipboard or file effect', async () => {
  let settle!: (confirmed: boolean) => void
  dialog.confirm.mockImplementationOnce(() => new Promise<boolean>((resolve) => { settle = resolve }))
  const pending = exportMessages()
  expect(dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: t('messageBubble.exportSourcesConfirmMessage') }))
  expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
  expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
  settle(false)
  expect(await pending).toBe(false)
  expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
  expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
  expect(Sharing.shareAsync).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

it('exports identical public Markdown to clipboard and file with consent, without changing the conversation', async () => {
  const selectionConversation = { ...conversation, messages: selectedMessages }
  const before = JSON.stringify(selectionConversation)
  expect(await exportSelectedMessagesMarkdown({ conversation: selectionConversation, selectedMessages, dialog, t })).toBe(true)
  expect(dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: t('messageBubble.exportSourcesConfirmMessage') }))
  expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
  const [[text]] = jest.mocked(Clipboard.setStringAsync).mock.calls
  expect(text).toContain(userProtocolExample)
  expect(text).toContain('Answer [1].')
  expect(text).toContain('Atlas pilot policy')
  expect(text.match(/<\/?think>/gi)).toEqual(['<think>', '</think>'])
  expect(text).not.toMatch(/Private (?:outer|inner|tail)|private source content/)
  expect(FileSystem.makeDirectoryAsync).toHaveBeenCalledWith(exportDirectory)
  expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(`${exportDirectory}Atlas-messages.md`, text, { encoding: 'utf8' })
  expect(Sharing.shareAsync).toHaveBeenCalledWith(`${exportDirectory}Atlas-messages.md`, expect.objectContaining({ mimeType: 'text/markdown' }))
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(exportDirectory, { idempotent: true })
  expect(dialog.toast).toHaveBeenLastCalledWith({ title: t('common.copied'), message: t('messageBubble.multiSelectShareClosed', { count: 2 }), tone: 'mint' })
  expect(JSON.stringify(selectionConversation)).toBe(before)
})

it('preserves the first share file while a second export with the same filename is rejected by sharing', async () => {
  const files = new Map<string, string>()
  jest.mocked(Crypto.randomUUID).mockReturnValueOnce('00000000-0000-4000-8000-000000000001')
    .mockReturnValueOnce('00000000-0000-4000-8000-000000000002')
  jest.mocked(FileSystem.writeAsStringAsync).mockImplementation(async (uri, text) => { files.set(uri, text) })
  jest.mocked(FileSystem.deleteAsync).mockImplementation(async (uri) => {
    for (const path of files.keys()) if (path === uri || path.startsWith(uri)) files.delete(path)
  })
  let dismiss!: () => void
  let shareStarted!: (uri: string) => void
  const firstShare = new Promise<string>(resolve => { shareStarted = resolve })
  jest.mocked(Sharing.shareAsync).mockImplementationOnce(uri => new Promise(resolve => { dismiss = resolve; shareStarted(uri) }))
    .mockRejectedValueOnce(new Error('Share already in progress'))
  const first = exportMessages([{ ...message, content: 'First selected text', citations: undefined }])
  const firstUri = await firstShare
  try {
    const second = exportSelectedMessagesMarkdown({
      conversation: { ...conversation, id: 'different-chat' },
      selectedMessages: [{ ...message, content: 'Different selected text', citations: undefined }], dialog, t,
    })
    await expect(second).resolves.toBe(true)
    expect(files.get(firstUri)).toContain('First selected text')
    expect(files.get(firstUri)).not.toContain('Different selected text')
    expect(files.size).toBe(1)
  } finally {
    dismiss()
    await first
  }
  expect(files.size).toBe(0)
})

it('keeps the clipboard fallback when creating a private export directory fails', async () => {
  jest.mocked(FileSystem.makeDirectoryAsync).mockRejectedValueOnce(new Error('Directory unavailable'))
  await expect(exportMessages()).resolves.toBe(true)
  expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
  expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
  expect(Sharing.shareAsync).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ message: t('messageBubble.multiSelectExportClipboardFallback'), tone: 'amber' }))
})

it.each(['no-directory', 'sharing-unavailable', 'availability-error'])('honestly reports clipboard-only export for %s without writing or deleting a file', async (mode) => {
  if (mode === 'no-directory') Object.assign(FileSystem, { cacheDirectory: null })
  if (mode === 'sharing-unavailable') jest.mocked(Sharing.isAvailableAsync).mockResolvedValueOnce(false)
  if (mode === 'availability-error') jest.mocked(Sharing.isAvailableAsync).mockRejectedValueOnce(new Error('Unavailable'))
  expect(await exportMessages()).toBe(true)
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith(expect.stringContaining('Atlas pilot policy'))
  expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  expect(Sharing.shareAsync).not.toHaveBeenCalled()
  expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: t('common.copied'), message: t('messageBubble.multiSelectExportClipboardFallback') }))
})

it.each(['false', 'rejection'])('does not claim an export or touch files when the clipboard reports %s', async (failure) => {
  if (failure === 'false') jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false)
  else jest.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error('Unavailable'))
  expect(await exportMessages()).toBe(false)
  expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
  expect(Sharing.shareAsync).not.toHaveBeenCalled()
  expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: t('messageBubble.multiSelectExportFailed'), tone: 'amber' }))
})

it.each([false, true])('honors the installed Expo Web legacy clipboard result %s and removes its temporary textarea', async (result) => {
  const webClipboard = jest.requireActual('expo-clipboard/build/web/ClipboardModule').default
  const documentBefore = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const textarea = { textContent: '', select: jest.fn() }
  const documentMock = { createElement: jest.fn(() => textarea), body: { appendChild: jest.fn(), removeChild: jest.fn() }, execCommand: jest.fn(() => result) }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: documentMock })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: jest.fn().mockRejectedValue(new Error('Denied')) } } })
  try {
    jest.mocked(Clipboard.setStringAsync).mockImplementationOnce((text) => webClipboard.setStringAsync(text, {}))
    expect(await exportMessages()).toBe(result)
    expect(documentMock.execCommand).toHaveBeenCalledWith('copy')
    expect(documentMock.body.removeChild).toHaveBeenCalledWith(textarea)
    if (!result) {
      expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
      expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: t('messageBubble.multiSelectExportFailed') }))
    }
  } finally {
    if (documentBefore) Object.defineProperty(globalThis, 'document', documentBefore)
    else Reflect.deleteProperty(globalThis, 'document')
    if (navigatorBefore) Object.defineProperty(globalThis, 'navigator', navigatorBefore)
    else Reflect.deleteProperty(globalThis, 'navigator')
  }
})

it.each(['write', 'share'])('retains clipboard success but does not claim sharing after a %s failure, with best-effort cleanup', async (failure) => {
  if (failure === 'write') jest.mocked(FileSystem.writeAsStringAsync).mockRejectedValueOnce(new Error('Disk full'))
  else jest.mocked(Sharing.shareAsync).mockRejectedValueOnce(new Error('Share failed'))
  jest.mocked(FileSystem.deleteAsync).mockRejectedValueOnce(new Error('Cleanup unavailable'))
  expect(await exportMessages()).toBe(true)
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1)
  expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ message: t('messageBubble.multiSelectExportClipboardFallback'), tone: 'amber' }))
})

it('does not export an empty selection and does not ask about absent sources', async () => {
  expect(await exportMessages([])).toBe(false)
  expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
  expect(dialog.confirm).not.toHaveBeenCalled()
  expect(await exportMessages([{ ...message, citations: undefined }])).toBe(true)
  expect(dialog.confirm).not.toHaveBeenCalled()
})
