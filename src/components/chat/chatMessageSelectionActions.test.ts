import { createInstance, type TFunction } from 'i18next'
import * as Clipboard from 'expo-clipboard'
import * as Crypto from 'expo-crypto'
import * as FileSystem from 'expo-file-system/legacy'
import * as Linking from 'expo-linking'
import * as Sharing from 'expo-sharing'
import { Platform } from 'react-native'

import en from '@/i18n/resources/en.json'
import * as BrowserFileDownload from '@/platform/native/browserFileDownload'
import { isWebClipboardWritePending, writeClipboardText } from '@/platform/native/clipboard'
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

it.each(['native', 'web'] as const)('keeps message boundaries in identical copied and %s exported Markdown', async target => {
  const platform = jest.replaceProperty(Platform, 'OS', target === 'web' ? 'web' : 'android')
  const download = jest.spyOn(BrowserFileDownload, 'downloadBrowserTextFile').mockReturnValue('blob:message-boundaries')
  const messages: Message[] = [
    { ...message, role: 'user', content: '```text\nFirst code', citations: undefined },
    { ...message, id: 'following', content: 'Following answer.', citations: undefined },
  ]
  const before = JSON.stringify(messages)
  try {
    expect(await copySelectedMessagesToClipboard({ selectedMessages: messages, dialog, t })).toBe(true)
    const copied = jest.mocked(Clipboard.setStringAsync).mock.calls[0][0]
    expect(copied).toContain('First code\n```\n\n---\n\n## 2. Assistant')
    expect(await exportSelectedMessagesMarkdown({ conversation, selectedMessages: messages, dialog, t })).toBe(true)
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
    if (target === 'web') {
      expect(download).toHaveBeenCalledWith(copied, 'Atlas-messages.md', 'text/markdown;charset=utf-8')
      expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
    } else {
      expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(expect.any(String), copied, { encoding: 'utf8' })
      expect(download).not.toHaveBeenCalled()
    }
    expect(JSON.stringify(messages)).toBe(before)
  } finally {
    download.mockRestore()
    platform.restore()
  }
})

it.each(['native', 'web'] as const)('keeps sent attachment names in both copied and %s exported messages', async target => {
  const platform = jest.replaceProperty(Platform, 'OS', target === 'web' ? 'web' : 'android')
  const download = jest.spyOn(BrowserFileDownload, 'downloadBrowserTextFile').mockReturnValue('blob:attachment-names')
  const messages: Message[] = [{ ...message, role: 'user', content: '', citations: undefined, attachments: [
    { id: 'file', type: 'pdf', name: 'Quarterly report.pdf', size: 15, mimeType: 'application/pdf', uri: 'file:///private-local/report.pdf', base64: 'private-file-bytes' },
  ] }]
  const before = JSON.stringify(messages)
  try {
    expect(await copySelectedMessagesToClipboard({ selectedMessages: messages, dialog, t })).toBe(true)
    const copied = jest.mocked(Clipboard.setStringAsync).mock.calls[0][0]
    expect(copied).toContain('- ` Quarterly report.pdf `')
    expect(copied).not.toContain(t('messageBubble.emptyResponse'))
    expect(copied).not.toMatch(/private-local|private-file-bytes/)
    expect(await exportSelectedMessagesMarkdown({ conversation, selectedMessages: messages, dialog, t })).toBe(true)
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
    expect(dialog.confirm).not.toHaveBeenCalled()
    if (target === 'web') {
      expect(download).toHaveBeenCalledWith(copied, 'Atlas-messages.md', 'text/markdown;charset=utf-8')
      expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
    } else {
      expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(expect.any(String), copied, { encoding: 'utf8' })
      expect(Sharing.shareAsync).toHaveBeenCalledTimes(1)
    }
    expect(JSON.stringify(messages)).toBe(before)
  } finally {
    download.mockRestore()
    platform.restore()
  }
})

it.each(['false', 'rejection'])('does not claim an ordinary copy when the clipboard reports %s', async (failure) => {
  if (failure === 'false') jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false)
  else jest.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error('Unavailable'))
  expect(await copySelectedMessagesToClipboard({ selectedMessages: [message], dialog, t })).toBe(false)
  expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: t('chat.clipboardUnavailable'), tone: 'amber' }))
})

describe('Web selected-message copy', () => {
  beforeEach(() => jest.replaceProperty(Platform, 'OS', 'web'))
  afterEach(() => jest.restoreAllMocks())

  it('starts immediately and silently rejects overlapping selections without replaying them', async () => {
    let finish!: (copied: boolean) => void
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const first = copySelectedMessagesToClipboard({ selectedMessages: [message], dialog, t })
    try {
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(jest.mocked(Clipboard.setStringAsync).mock.calls[0][0]).toContain(message.content)
      expect(await copySelectedMessagesToClipboard({ selectedMessages: [selectedMessages[0]], dialog, t })).toBe(false)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(dialog.toast).not.toHaveBeenCalled()
    } finally {
      finish(true)
      await first
    }
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
    expect(await copySelectedMessagesToClipboard({ selectedMessages: [selectedMessages[0]], dialog, t })).toBe(true)
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
    expect(jest.mocked(Clipboard.setStringAsync).mock.calls[1][0]).toContain(userProtocolExample)
  })

  it('silently rejects a selection while another clipboard owner is pending', async () => {
    let finish!: (copied: boolean) => void
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const external = writeClipboardText('Document text')
    try {
      expect(await copySelectedMessagesToClipboard({ selectedMessages: [message], dialog, t })).toBe(false)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(dialog.toast).not.toHaveBeenCalled()
    } finally {
      finish(true)
      await external
    }
  })

  it.each(['false', 'rejection'] as const)('allows a fresh explicit copy after a %s result', async outcome => {
    if (outcome === 'false') jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false)
    else jest.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error('Unavailable'))
    expect(await copySelectedMessagesToClipboard({ selectedMessages: [message], dialog, t })).toBe(false)
    expect(dialog.toast).toHaveBeenCalledTimes(1)
    expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: t('chat.clipboardUnavailable'), tone: 'amber' }))
    expect(await copySelectedMessagesToClipboard({ selectedMessages: [message], dialog, t })).toBe(true)
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
  })

  it.each(['android', 'ios'] as const)('preserves overlapping native selection copies on %s', async runtime => {
    jest.replaceProperty(Platform, 'OS', runtime)
    let finish!: (copied: boolean) => void
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const first = copySelectedMessagesToClipboard({ selectedMessages: [message], dialog, t })
    try {
      expect(await copySelectedMessagesToClipboard({ selectedMessages: [selectedMessages[0]], dialog, t })).toBe(true)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
    } finally {
      finish(true)
      await first
    }
  })
})

describe('Shared clipboard ownership for explicit copies and export fallbacks', () => {
  const actions = ['link', 'messages'] as const
  const run = (action: typeof actions[number], signal?: AbortSignal) => action === 'link'
    ? copyConversationLinkToClipboard({ conversationId: conversation.id, dialog, t, signal })
    : copySelectedMessagesToClipboard({ selectedMessages: [message], dialog, t, signal })
  const runExport = (signal?: AbortSignal) => exportSelectedMessagesMarkdown({ conversation, selectedMessages: [message], dialog, t, signal })
  const other = (action: typeof actions[number]) => action === 'link' ? 'messages' : 'link'
  function deferredBoolean() {
    let resolve!: (value: boolean) => void, reject!: (reason: Error) => void
    const promise = new Promise<boolean>((complete, fail) => { resolve = complete; reject = fail })
    return { promise, resolve, reject }
  }
  function expectNoExportEffects() {
    expect(BrowserFileDownload.downloadBrowserTextFile).not.toHaveBeenCalled()
    expectNoNativeExportEffects()
  }
  function expectNoNativeExportEffects() {
    expect(Sharing.isAvailableAsync).not.toHaveBeenCalled()
    expect(FileSystem.makeDirectoryAsync).not.toHaveBeenCalled()
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
    expect(Sharing.shareAsync).not.toHaveBeenCalled()
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  }
  beforeEach(() => {
    jest.replaceProperty(Platform, 'OS', 'web')
    jest.spyOn(BrowserFileDownload, 'downloadBrowserTextFile').mockReturnValue('blob:shared-export')
  })
  afterEach(() => jest.restoreAllMocks())

  it.each(actions)('silently skips a Web %s while an external writer owns the clipboard, then permits an explicit retry', async action => {
    const deferred = deferredBoolean()
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(deferred.promise)
    const external = writeClipboardText('Document text')
    try {
      expect(await run(action)).toBe(false)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(dialog.confirm).not.toHaveBeenCalled()
      expect(dialog.toast).not.toHaveBeenCalled()
      expectNoExportEffects()
    } finally {
      deferred.resolve(true)
      await external
    }
    expect(isWebClipboardWritePending()).toBe(false)
    expect(await run(action)).toBe(true)
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
  })

  it.each(actions)('a pending Web %s prevents synchronous repeats and the other clipboard entry without replaying them', async action => {
    const deferred = deferredBoolean()
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(deferred.promise)
    const first = run(action)
    const repeated = run(action)
    try {
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(await repeated).toBe(false)
      expect(isWebClipboardWritePending()).toBe(true)
      expect(await run(other(action))).toBe(false)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(dialog.toast).not.toHaveBeenCalled()
      expectNoExportEffects()
    } finally {
      deferred.resolve(true)
      await Promise.all([first, repeated])
    }
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
    expect(isWebClipboardWritePending()).toBe(false)
    expect(await run(other(action))).toBe(true)
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
  })

  it('exports the reviewed sources without taking over another clipboard writer that began during consent', async () => {
    const consent = deferredBoolean(), deferred = deferredBoolean()
    dialog.confirm.mockReturnValueOnce(consent.promise)
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(deferred.promise)
    const exporting = runExport()
    let external = Promise.resolve(false)
    try {
      expect(dialog.confirm).toHaveBeenCalledTimes(1)
      expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
      external = writeClipboardText('Document text')
      consent.resolve(true)
      expect(await exporting).toBe(true)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: t('messageBubble.export') }))
      expect(isWebClipboardWritePending()).toBe(true)
      expect(BrowserFileDownload.downloadBrowserTextFile).toHaveBeenCalledTimes(1)
      expectNoNativeExportEffects()
    } finally {
      consent.resolve(true)
      deferred.resolve(true)
      await Promise.all([exporting, external])
    }
    expect(await runExport()).toBe(true)
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
  })

  it.each(['cancelled', 'departed'] as const)('keeps another Web writer occupied after source consent is %s', async outcome => {
    const consent = deferredBoolean(), deferred = deferredBoolean()
    const controller = new AbortController()
    dialog.confirm.mockReturnValueOnce(consent.promise)
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(deferred.promise)
    const exporting = runExport(controller.signal)
    const external = writeClipboardText('Document text')
    try {
      if (outcome === 'departed') controller.abort()
      consent.resolve(outcome !== 'cancelled')
      expect(await exporting).toBe(false)
      expect(isWebClipboardWritePending()).toBe(true)
      expect(await run('link')).toBe(false)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(dialog.toast).not.toHaveBeenCalled()
      expectNoExportEffects()
    } finally {
      consent.resolve(false)
      deferred.resolve(true)
      await Promise.all([exporting, external])
    }
    expect(isWebClipboardWritePending()).toBe(false)
  })

  it('does not queue or take over a busy clipboard fallback when the file download fails', async () => {
    const deferred = deferredBoolean()
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(deferred.promise)
    const external = writeClipboardText('Another document')
    jest.mocked(BrowserFileDownload.downloadBrowserTextFile).mockImplementation(() => { throw new Error('Download unavailable') })
    try {
      expect(await runExport()).toBe(false)
      expect(isWebClipboardWritePending()).toBe(true)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: t('messageBubble.multiSelectExportFailed') }))
    } finally {
      deferred.resolve(true)
      await external
    }
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
    expect(await runExport()).toBe(true)
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
    expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ message: t('messageBubble.multiSelectExportClipboardFallback') }))
  })

  it.each(actions)('does not release an aborted Web %s write until the underlying clipboard operation settles', async action => {
    const deferred = deferredBoolean()
    const controller = new AbortController()
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(deferred.promise)
    const first = run(action, controller.signal)
    try {
      controller.abort()
      expect(isWebClipboardWritePending()).toBe(true)
      expect(await run(other(action))).toBe(false)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
      expect(dialog.toast).not.toHaveBeenCalled()
      expectNoExportEffects()
      deferred.resolve(true)
      expect(await first).toBe(false)
      expect(isWebClipboardWritePending()).toBe(false)
      expect(dialog.toast).not.toHaveBeenCalled()
      expectNoExportEffects()
      expect(await run(other(action))).toBe(true)
      expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
    } finally {
      deferred.resolve(true)
      await first
    }
  })

  it.each(actions.flatMap(action => (['false', 'rejection'] as const).map(outcome => ({ action, outcome }))))(
    'releases a failed Web $action clipboard owner after $outcome without replaying it', async ({ action, outcome }) => {
      const deferred = deferredBoolean()
      jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(deferred.promise)
      const first = run(action)
      try {
        if (outcome === 'rejection') deferred.reject(new Error('Clipboard unavailable'))
        else deferred.resolve(false)
        expect(await first).toBe(false)
        expect(isWebClipboardWritePending()).toBe(false)
        expect(dialog.toast).toHaveBeenCalledTimes(1)
        expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({
          title: t('chat.clipboardUnavailable'), tone: 'amber',
        }))
        expectNoExportEffects()
        expect(await run(action)).toBe(true)
        expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(2)
        expectNoExportEffects()
        expect(dialog.toast).toHaveBeenCalledTimes(2)
        expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ tone: 'mint' }))
      } finally {
        deferred.resolve(true)
        await first
      }
    },
  )

  it.each((['android', 'ios'] as const).flatMap(runtime => actions.map(action => ({ runtime, action }))))(
    'preserves concurrent $runtime copies while a native $action write is pending', async ({ runtime, action }) => {
      jest.replaceProperty(Platform, 'OS', runtime)
      const deferred = deferredBoolean()
      jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(deferred.promise)
      const first = run(action)
      try {
        expect(await run(action)).toBe(true)
        expect(await run(other(action))).toBe(true)
        expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(3)
        expect(isWebClipboardWritePending()).toBe(false)
      } finally {
        deferred.resolve(true)
        expect(await first).toBe(true)
      }
    },
  )
})

it.each(['false', 'rejection'])('does not claim a copied conversation link when the clipboard reports %s', async (failure) => {
  if (failure === 'false') jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false)
  else jest.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error('Unavailable'))
  expect(await copyConversationLinkToClipboard({ conversationId: conversation.id, dialog, t })).toBe(false)
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith('islemind://chat/chat')
  expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: t('chat.clipboardUnavailable'), tone: 'amber' }))
})

it.each(['messages', 'link'] as const)('does not start copying %s for an inactive owner', async action => {
  const controller = new AbortController()
  controller.abort()
  const options = { conversationId: conversation.id, selectedMessages: [message], dialog, t, signal: controller.signal }
  const copied = await (action === 'messages' ? copySelectedMessagesToClipboard(options) : copyConversationLinkToClipboard(options))
  expect({ copied, copies: jest.mocked(Clipboard.setStringAsync).mock.calls.length, feedback: dialog.toast.mock.calls.length })
    .toEqual({ copied: false, copies: 0, feedback: 0 })
})

it.each((['messages', 'link'] as const).flatMap(action =>
  (['success', 'false', 'rejection'] as const).map(outcome => ({ action, outcome })),
))('silences late $outcome feedback when copying $action after departure', async ({ action, outcome }) => {
  let resolve!: (copied: boolean) => void, reject!: (reason: Error) => void
  jest.mocked(Clipboard.setStringAsync).mockImplementationOnce(() => new Promise<boolean>((settle, fail) => { resolve = settle; reject = fail }))
  const controller = new AbortController()
  const options = { conversationId: conversation.id, selectedMessages: [message], dialog, t, signal: controller.signal }
  const copying = action === 'messages' ? copySelectedMessagesToClipboard(options) : copyConversationLinkToClipboard(options)
  expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
  controller.abort()
  if (outcome === 'rejection') reject(new Error('Clipboard unavailable'))
  else resolve(outcome === 'success')
  expect({ copied: await copying, feedback: dialog.toast.mock.calls.length }).toEqual({ copied: false, feedback: 0 })
  expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
})

it.each(['clipboard', 'availability', 'directory', 'write', 'share'] as const)(
  'does not continue or report a late export failure from %s after departure', async phase => {
    if (phase === 'clipboard') jest.mocked(Sharing.isAvailableAsync).mockResolvedValueOnce(false)
    const files = new Map<string, string>()
    jest.mocked(FileSystem.writeAsStringAsync).mockImplementation(async (uri, text) => { files.set(uri, text) })
    jest.mocked(FileSystem.deleteAsync).mockImplementation(async uri => {
      for (const path of files.keys()) if (path.startsWith(uri)) files.delete(path)
    })
    let reject!: (reason: Error) => void, entered!: () => void
    const reached = new Promise<void>(resolve => { entered = resolve })
    const waiting = new Promise<never>((_resolve, fail) => { reject = fail })
    const checkpoint = phase === 'clipboard' ? Clipboard.setStringAsync : phase === 'availability' ? Sharing.isAvailableAsync
      : phase === 'directory' ? FileSystem.makeDirectoryAsync : phase === 'write' ? FileSystem.writeAsStringAsync : Sharing.shareAsync
    jest.mocked(checkpoint).mockImplementationOnce(() => { entered(); return waiting })
    const controller = new AbortController()
    const before = JSON.stringify(conversation)
    const exporting = exportSelectedMessagesMarkdown({ conversation, selectedMessages: [{ ...message, citations: undefined }], dialog, t, signal: controller.signal })
    try {
      expect(await Promise.race([reached.then(() => true), exporting.then(() => false)])).toBe(true)
      controller.abort()
      reject(new Error('Synthetic port failure'))
      expect({ exported: await exporting, feedback: dialog.toast.mock.calls.length }).toEqual({ exported: false, feedback: 0 })
      expect(jest.mocked(FileSystem.deleteAsync).mock.calls).toEqual(phase === 'write' ? [[exportDirectory, { idempotent: true }]] : [])
      expect(Sharing.shareAsync).toHaveBeenCalledTimes(phase === 'share' ? 1 : 0)
      expect(FileSystem.writeAsStringAsync).toHaveBeenCalledTimes(['write', 'share'].includes(phase) ? 1 : 0)
      expect(FileSystem.makeDirectoryAsync).toHaveBeenCalledTimes(['directory', 'write', 'share'].includes(phase) ? 1 : 0)
      expect(files.size).toBe(phase === 'share' ? 1 : 0)
      if (phase === 'share') expect(files.get(`${exportDirectory}Atlas-messages.md`)).toBe(jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][1])
      expect(JSON.stringify(conversation)).toBe(before)
    } finally {
      reject(new Error('Synthetic port settled during cleanup'))
      await exporting
    }
  },
)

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

it.each([false, true])('does not start an export from an inactive owner (sources: %s)', async includeSources => {
  const controller = new AbortController()
  controller.abort()
  const original = JSON.stringify(conversation)
  expect(await exportSelectedMessagesMarkdown({
    conversation, selectedMessages: [{ ...message, citations: includeSources ? message.citations : undefined }],
    dialog, t, signal: controller.signal,
  })).toBe(false)
  expect(dialog.confirm).not.toHaveBeenCalled()
  expect(dialog.toast).not.toHaveBeenCalled()
  expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
  expect(Sharing.isAvailableAsync).not.toHaveBeenCalled()
  expect(FileSystem.makeDirectoryAsync).not.toHaveBeenCalled()
  expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
  expect(Sharing.shareAsync).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  expect(JSON.stringify(conversation)).toBe(original)
})

it('rejects late source consent after the export owner has departed', async () => {
  let settle!: (confirmed: boolean) => void
  dialog.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { settle = resolve }))
  const controller = new AbortController()
  const original = JSON.stringify(conversation)
  const exporting = exportSelectedMessagesMarkdown({ conversation, selectedMessages: [message], dialog, t, signal: controller.signal })
  expect(dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }))
  controller.abort()
  settle(true)
  expect(await exporting).toBe(false)
  expect(dialog.toast).not.toHaveBeenCalled()
  expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
  expect(Sharing.isAvailableAsync).not.toHaveBeenCalled()
  expect(FileSystem.makeDirectoryAsync).not.toHaveBeenCalled()
  expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
  expect(Sharing.shareAsync).not.toHaveBeenCalled()
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  expect(JSON.stringify(conversation)).toBe(original)
})

it('cleans an export file when its owner departs while the write succeeds', async () => {
  const files = new Map<string, string>()
  let finishWrite!: () => void
  let enterWrite!: () => void
  const reachedWrite = new Promise<void>(resolve => { enterWrite = resolve })
  const pendingWrite = new Promise<void>(resolve => { finishWrite = resolve })
  jest.mocked(FileSystem.writeAsStringAsync).mockImplementation(async (uri, text) => {
    enterWrite()
    await pendingWrite
    files.set(uri, text)
  })
  jest.mocked(FileSystem.deleteAsync).mockImplementation(async uri => {
    for (const path of files.keys()) if (path.startsWith(uri)) files.delete(path)
  })
  const controller = new AbortController()
  const exporting = exportSelectedMessagesMarkdown({
    conversation, selectedMessages: [{ ...message, citations: undefined }], dialog, t, signal: controller.signal,
  })

  try {
    await reachedWrite
    controller.abort()
    finishWrite()

    expect(await exporting).toBe(false)
    expect(Sharing.shareAsync).not.toHaveBeenCalled()
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(exportDirectory, { idempotent: true })
    expect(files.size).toBe(0)
  } finally {
    finishWrite()
    await exporting
  }
})

describe('Web Markdown download', () => {
  const descriptors = [
    [globalThis, 'document', Object.getOwnPropertyDescriptor(globalThis, 'document')],
    [globalThis, 'Blob', Object.getOwnPropertyDescriptor(globalThis, 'Blob')],
    [URL, 'createObjectURL', Object.getOwnPropertyDescriptor(URL, 'createObjectURL')],
    [URL, 'revokeObjectURL', Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')],
  ] as const
  let link: { href: string; download: string; click: jest.Mock; remove: jest.Mock }
  const createObjectURL = jest.fn<string, [Blob]>()
  const revokeObjectURL = jest.fn()
  const createElement = jest.fn()
  const appendChild = jest.fn()
  function expectNoNativeFileEffects() {
    expect(Sharing.isAvailableAsync).not.toHaveBeenCalled()
    expect(Sharing.shareAsync).not.toHaveBeenCalled()
    expect(FileSystem.makeDirectoryAsync).not.toHaveBeenCalled()
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  }
  beforeEach(() => {
    jest.useFakeTimers()
    jest.replaceProperty(Platform, 'OS', 'web')
    Object.assign(FileSystem, { cacheDirectory: null, documentDirectory: null })
    link = { href: '', download: '', click: jest.fn(), remove: jest.fn() }
    createObjectURL.mockReturnValue('blob:markdown-download')
    createElement.mockReturnValue(link)
    Object.defineProperty(globalThis, 'Blob', { configurable: true, value: jest.requireActual('node:buffer').Blob })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement, body: { appendChild } } })
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL })
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL })
  })
  afterEach(() => {
    jest.runOnlyPendingTimers()
    jest.useRealTimers()
    jest.restoreAllMocks()
    for (const [target, key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(target, key, descriptor)
      else Reflect.deleteProperty(target, key)
    }
  })

  it('downloads public Markdown without changing the clipboard, with a safe filename and delayed URL cleanup', async () => {
    const before = JSON.stringify(selectedMessages)
    expect(await exportSelectedMessagesMarkdown({ conversation: { ...conversation, title: '计划/Atlas' }, selectedMessages, dialog, t })).toBe(true)
    expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
    expect(dialog.confirm).toHaveBeenCalledTimes(1)
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    const blob = createObjectURL.mock.calls[0][0]
    const copied = await blob.text()
    expect(blob.type).toBe('text/markdown;charset=utf-8')
    expect(await blob.text()).toBe(copied)
    expect(copied).toContain(userProtocolExample)
    expect(copied).toContain('Atlas pilot policy')
    expect(copied).not.toContain('Private outer')
    expect(copied).not.toContain('private source content')
    expect(link.download).toBe('计划-Atlas-messages.md')
    expect(link.href).toBe('blob:markdown-download')
    expect(appendChild).toHaveBeenCalledWith(link)
    expect(link.click).toHaveBeenCalledTimes(1)
    expect(link.remove).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).not.toHaveBeenCalled()
    jest.advanceTimersByTime(29_999)
    expect(revokeObjectURL).not.toHaveBeenCalled()
    jest.advanceTimersByTime(1)
    expect(revokeObjectURL.mock.calls).toEqual([['blob:markdown-download']])
    expect(dialog.toast).toHaveBeenLastCalledWith({ title: t('messageBubble.export'), message: t('messageBubble.multiSelectExportDownloadPrepared'), tone: 'mint' })
    expect(JSON.stringify(selectedMessages)).toBe(before)
    expectNoNativeFileEffects()
  })

  it.each(['element', 'append', 'click', 'remove'])('keeps the clipboard fallback and releases the download URL after a browser %s failure', async phase => {
    const failure = new Error('Browser download failed')
    if (phase === 'element') createElement.mockImplementationOnce(() => { throw failure })
    if (phase === 'append') appendChild.mockImplementationOnce(() => { throw failure })
    if (phase === 'click') link.click.mockImplementationOnce(() => { throw failure })
    if (phase === 'remove') link.remove.mockImplementationOnce(() => { throw failure })
    expect(await exportMessages()).toBe(true)
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(1)
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(dialog.toast).toHaveBeenLastCalledWith({ title: t('common.copied'), message: t('messageBubble.multiSelectExportClipboardFallback'), tone: 'amber' })
    jest.advanceTimersByTime(30_000)
    expect(revokeObjectURL.mock.calls).toEqual([['blob:markdown-download']])
    expectNoNativeFileEffects()
  })

  it.each(['false', 'rejected'])('downloads the reviewed Markdown without consulting a clipboard that would return %s', async outcome => {
    if (outcome === 'false') jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false)
    else jest.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error('Clipboard unavailable'))
    const before = JSON.stringify(selectedMessages)
    expect(await exportSelectedMessagesMarkdown({ conversation, selectedMessages, dialog, t })).toBe(true)
    expect(dialog.confirm).toHaveBeenCalledTimes(1)
    expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    const attemptedText = await createObjectURL.mock.calls[0][0].text()
    expect(attemptedText).toContain('Answer [1].')
    expect(attemptedText).toContain('Atlas pilot policy')
    expect(attemptedText).not.toMatch(/Private (?:outer|inner|tail)|private source content/)
    expect(link.click).toHaveBeenCalledTimes(1)
    expect(link.remove).toHaveBeenCalledTimes(1)
    expect(dialog.toast).toHaveBeenLastCalledWith({ title: t('messageBubble.export'), message: t('messageBubble.multiSelectExportDownloadPrepared'), tone: 'mint' })
    expect(JSON.stringify(selectedMessages)).toBe(before)
    jest.advanceTimersByTime(30_000)
    expect(revokeObjectURL.mock.calls).toEqual([['blob:markdown-download']])
    expectNoNativeFileEffects()
  })

  it.each(['false', 'rejected'])('reports failure when both a %s clipboard result and the browser download fail', async outcome => {
    if (outcome === 'false') jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false)
    else jest.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error('Clipboard unavailable'))
    link.click.mockImplementationOnce(() => { throw new Error('Download unavailable') })
    expect(await exportMessages()).toBe(false)
    expect(link.click).toHaveBeenCalledTimes(1)
    expect(dialog.toast).toHaveBeenLastCalledWith({ title: t('messageBubble.multiSelectExportFailed'), tone: 'amber' })
    jest.advanceTimersByTime(30_000)
    expect(revokeObjectURL.mock.calls).toEqual([['blob:markdown-download']])
    expectNoNativeFileEffects()
  })

  it.each([true, false])('does not report or replay a cancelled clipboard fallback that resolves %s', async copied => {
    let complete!: (value: boolean) => void
    jest.mocked(Clipboard.setStringAsync).mockReturnValueOnce(new Promise<boolean>(resolve => { complete = resolve }))
    link.click.mockImplementationOnce(() => { throw new Error('Download unavailable') })
    const controller = new AbortController()
    const operation = exportSelectedMessagesMarkdown({ conversation, selectedMessages: [{ ...message, citations: undefined }], dialog, t, signal: controller.signal })
    controller.abort()
    complete(copied)
    expect(await operation).toBe(false)
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    expect(link.click).toHaveBeenCalledTimes(1)
    expect(dialog.toast).not.toHaveBeenCalled()
    expectNoNativeFileEffects()
  })

  it('does not copy or download when source export is declined', async () => {
    dialog.confirm.mockResolvedValueOnce(false)
    expect(await exportMessages()).toBe(false)
    expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
    expect(createObjectURL).not.toHaveBeenCalled()
    expect(createElement).not.toHaveBeenCalled()
    expect(dialog.toast).not.toHaveBeenCalled()
    expectNoNativeFileEffects()
  })
})

it('exports public Markdown to a file with consent, without changing the conversation or clipboard', async () => {
  const selectionConversation = { ...conversation, messages: selectedMessages }
  const before = JSON.stringify(selectionConversation)
  expect(await exportSelectedMessagesMarkdown({ conversation: selectionConversation, selectedMessages, dialog, t })).toBe(true)
  expect(dialog.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: t('messageBubble.exportSourcesConfirmMessage') }))
  expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
  const [[, text]] = jest.mocked(FileSystem.writeAsStringAsync).mock.calls
  expect(text).toContain(userProtocolExample)
  expect(text).toContain('Answer [1].')
  expect(text).toContain('Atlas pilot policy')
  expect(text.match(/<\/?think>/gi)).toEqual(['<think>', '</think>'])
  expect(text).not.toMatch(/Private (?:outer|inner|tail)|private source content/)
  expect(FileSystem.makeDirectoryAsync).toHaveBeenCalledWith(exportDirectory)
  expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(`${exportDirectory}Atlas-messages.md`, text, { encoding: 'utf8' })
  expect(Sharing.shareAsync).toHaveBeenCalledWith(`${exportDirectory}Atlas-messages.md`, expect.objectContaining({ mimeType: 'text/markdown' }))
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  expect(dialog.toast).toHaveBeenLastCalledWith({ title: t('messageBubble.export'), message: t('messageBubble.multiSelectShareClosed', { count: 2 }), tone: 'mint' })
  expect(JSON.stringify(selectionConversation)).toBe(before)
})

it.each(['会话笔记', '会話のメモ', 'Cafe\u0301'])('shares the complete Markdown with its readable %s conversation title', async title => {
  const named = { ...conversation, title }
  const original = JSON.stringify(named)
  expect(await exportSelectedMessagesMarkdown({ conversation: named, selectedMessages: [message], dialog, t })).toBe(true)
  const [[, text]] = jest.mocked(FileSystem.writeAsStringAsync).mock.calls
  const uri = `${exportDirectory}${title}-messages.md`
  expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(uri, text, { encoding: 'utf8' })
  expect(Sharing.shareAsync).toHaveBeenCalledWith(uri, expect.objectContaining({ dialogTitle: `${title}-messages.md` }))
  expect(JSON.stringify(named)).toBe(original)
})

it.each(['title', 'id'] as const)('shares the complete message when a restored conversation has a long %s', async field => {
  const longPart = 'Archived-notes-'.repeat(30)
  const restored = { ...conversation, title: field === 'title' ? longPart : '', id: field === 'id' ? longPart : conversation.id }
  const original = JSON.stringify(restored)
  jest.mocked(FileSystem.writeAsStringAsync).mockImplementation(async uri => {
    if (uri.slice(uri.lastIndexOf('/') + 1).length > 255) throw new Error('Filename component is too long')
  })

  expect(await exportSelectedMessagesMarkdown({ conversation: restored, selectedMessages: [message], dialog, t })).toBe(true)
  expect(Sharing.shareAsync).toHaveBeenCalledTimes(1)
  const [[uri]] = jest.mocked(Sharing.shareAsync).mock.calls
  const [[, text]] = jest.mocked(FileSystem.writeAsStringAsync).mock.calls
  expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(uri, text, { encoding: 'utf8' })
  expect(text).toContain(message.content)
  expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ message: t('messageBubble.multiSelectShareClosed', { count: 1 }), tone: 'mint' }))
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  expect(JSON.stringify(restored)).toBe(original)
})

it('keeps separate complete share files when a second export with the same filename is rejected by sharing', async () => {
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
    expect(files.size).toBe(2)
  } finally {
    dismiss()
    await first
  }
  expect(files.size).toBe(2)
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
})

it.each(['resolved', 'rejected'] as const)('keeps the complete Markdown source readable after the share sheet is %s', async outcome => {
  const files = new Map<string, string>()
  const before = JSON.stringify(conversation)
  const selected = [{ ...message, citations: undefined }]
  jest.mocked(FileSystem.writeAsStringAsync).mockImplementation(async (uri, text) => { files.set(uri, text) })
  jest.mocked(FileSystem.deleteAsync).mockImplementation(async uri => {
    for (const path of files.keys()) if (path.startsWith(uri)) files.delete(path)
  })
  let resolveShare!: () => void, rejectShare!: (error: Error) => void, enteredShare!: (uri: string) => void
  const reachedShare = new Promise<string>(resolve => { enteredShare = resolve })
  jest.mocked(Sharing.shareAsync).mockImplementationOnce(uri => new Promise<void>((resolve, reject) => {
    resolveShare = resolve
    rejectShare = reject
    enteredShare(uri)
  }))
  const pending = exportMessages(selected)
  const result = pending.then(value => value)
  const uri = await Promise.race([reachedShare, result.then(() => undefined)])
  expect(uri).toBe(`${exportDirectory}Atlas-messages.md`)
  const text = jest.mocked(FileSystem.writeAsStringAsync).mock.calls[0][1]
  expect(files.get(uri!)).toBe(text)
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  if (outcome === 'resolved') resolveShare()
  else rejectShare(new Error('Share closed with an error'))
  expect(await result).toBe(true)
  expect(files.get(uri!)).toBe(text)
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
  expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ tone: outcome === 'resolved' ? 'mint' : 'amber' }))
  expect(JSON.stringify(conversation)).toBe(before)
})

it('removes only an incomplete later export while preserving an already shared file', async () => {
  const files = new Map<string, string>()
  jest.mocked(Crypto.randomUUID).mockReturnValueOnce('00000000-0000-4000-8000-000000000001')
    .mockReturnValueOnce('00000000-0000-4000-8000-000000000002')
  jest.mocked(FileSystem.writeAsStringAsync).mockImplementationOnce(async (uri, text) => { files.set(uri, text) })
    .mockImplementationOnce(async uri => { files.set(uri, 'Partial file'); throw new Error('Disk full') })
  jest.mocked(FileSystem.deleteAsync).mockImplementation(async uri => {
    for (const path of files.keys()) if (path.startsWith(uri)) files.delete(path)
  })
  expect(await exportMessages([{ ...message, citations: undefined }])).toBe(true)
  const firstUri = `${exportDirectory}Atlas-messages.md`
  const firstText = files.get(firstUri)
  expect(firstText).toContain(message.content)
  expect(await exportMessages([{ ...message, content: 'Later selection', citations: undefined }])).toBe(true)
  const incompleteDirectory = exportDirectory.replace('000000000001', '000000000002')
  expect(jest.mocked(FileSystem.deleteAsync).mock.calls).toEqual([[incompleteDirectory, { idempotent: true }]])
  expect(files.size).toBe(1)
  expect(files.get(firstUri)).toBe(firstText)
  expect(Sharing.shareAsync).toHaveBeenCalledTimes(1)
  expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ message: t('messageBubble.multiSelectExportClipboardFallback'), tone: 'amber' }))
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

describe('Native Markdown export independent of clipboard availability', () => {
  beforeEach(() => { jest.replaceProperty(Platform, 'OS', 'android') })
  afterEach(() => jest.restoreAllMocks())

  it.each((['android', 'ios'] as const).flatMap(runtime =>
    (['false', 'rejection'] as const).map(outcome => ({ runtime, outcome })),
  ))('shares reviewed Markdown on $runtime without consulting a clipboard that would return $outcome', async ({ runtime, outcome }) => {
    jest.replaceProperty(Platform, 'OS', runtime)
    if (outcome === 'false') jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false)
    else jest.mocked(Clipboard.setStringAsync).mockRejectedValueOnce(new Error('Unavailable'))
    const before = JSON.stringify(selectedMessages)

    expect(await exportMessages(selectedMessages)).toBe(true)

    expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
    const [[, text]] = jest.mocked(FileSystem.writeAsStringAsync).mock.calls
    expect(text).toContain('Atlas pilot policy')
    expect(text).toContain('Answer [1].')
    expect(text).not.toMatch(/Private (?:outer|inner|tail)|private source content/)
    expect(dialog.confirm).toHaveBeenCalledTimes(1)
    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(exportDirectory + 'Atlas-messages.md', text, { encoding: 'utf8' })
    expect(Sharing.shareAsync).toHaveBeenCalledWith(exportDirectory + 'Atlas-messages.md', expect.objectContaining({ mimeType: 'text/markdown' }))
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    expect(dialog.toast).toHaveBeenLastCalledWith({
      title: t('messageBubble.export'), message: t('messageBubble.multiSelectShareClosed', { count: selectedMessages.length }), tone: 'mint',
    })
    expect(dialog.toast.mock.calls[0][0].message).not.toMatch(/copied/i)
    expect(JSON.stringify(selectedMessages)).toBe(before)
  })

  it.each(['no-directory', 'sharing-unavailable', 'availability-error'] as const)('reports failure when neither clipboard nor %s can provide an export', async mode => {
    jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false)
    if (mode === 'no-directory') Object.assign(FileSystem, { cacheDirectory: null, documentDirectory: null })
    if (mode === 'sharing-unavailable') jest.mocked(Sharing.isAvailableAsync).mockResolvedValueOnce(false)
    if (mode === 'availability-error') jest.mocked(Sharing.isAvailableAsync).mockRejectedValueOnce(new Error('Unavailable'))

    expect(await exportMessages()).toBe(false)

    expect(FileSystem.makeDirectoryAsync).not.toHaveBeenCalled()
    expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled()
    expect(Sharing.shareAsync).not.toHaveBeenCalled()
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled()
    expect(dialog.toast).toHaveBeenCalledTimes(1)
    expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: t('messageBubble.multiSelectExportFailed'), tone: 'amber' }))
  })

  it.each(['directory', 'write', 'share'] as const)('reports a failed %s handoff without a clipboard fallback and permits an explicit retry', async phase => {
    jest.mocked(Clipboard.setStringAsync).mockResolvedValueOnce(false)
    if (phase === 'directory') jest.mocked(FileSystem.makeDirectoryAsync).mockRejectedValueOnce(new Error('Directory unavailable'))
    if (phase === 'write') jest.mocked(FileSystem.writeAsStringAsync).mockRejectedValueOnce(new Error('Disk full'))
    if (phase === 'share') jest.mocked(Sharing.shareAsync).mockRejectedValueOnce(new Error('Sharing unavailable'))

    expect(await exportMessages()).toBe(false)

    expect(FileSystem.makeDirectoryAsync).toHaveBeenCalledTimes(1)
    expect(FileSystem.writeAsStringAsync).toHaveBeenCalledTimes(phase === 'directory' ? 0 : 1)
    expect(Sharing.shareAsync).toHaveBeenCalledTimes(phase === 'share' ? 1 : 0)
    expect(jest.mocked(FileSystem.deleteAsync).mock.calls).toEqual(phase === 'write' ? [[exportDirectory, { idempotent: true }]] : [])
    expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: t('messageBubble.multiSelectExportFailed'), tone: 'amber' }))

    expect(await exportMessages()).toBe(true)
    expect(Sharing.shareAsync).toHaveBeenCalledTimes(phase === 'share' ? 2 : 1)
  })
})

it.each([false, true])('honors the installed Expo Web legacy clipboard result %s when file sharing is unavailable and removes its temporary textarea', async (result) => {
  jest.mocked(Sharing.isAvailableAsync).mockResolvedValueOnce(false)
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

it.each(['write', 'share'])('retains clipboard success after a %s failure and cleans only incomplete files', async (failure) => {
  if (failure === 'write') jest.mocked(FileSystem.writeAsStringAsync).mockRejectedValueOnce(new Error('Disk full'))
  else jest.mocked(Sharing.shareAsync).mockRejectedValueOnce(new Error('Share failed'))
  jest.mocked(FileSystem.deleteAsync).mockRejectedValueOnce(new Error('Cleanup unavailable'))
  expect(await exportMessages()).toBe(true)
  expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(failure === 'write' ? 1 : 0)
  if (failure === 'write') expect(FileSystem.deleteAsync).toHaveBeenCalledWith(exportDirectory, { idempotent: true })
  expect(dialog.toast).toHaveBeenLastCalledWith(expect.objectContaining({ message: t('messageBubble.multiSelectExportClipboardFallback'), tone: 'amber' }))
})

it.each((['web', 'android', 'ios'] as const).flatMap(runtime =>
  (['idle', 'pending'] as const).map(clipboard => ({ runtime, clipboard })),
))('finishes a $runtime file export with an unresponsive $clipboard clipboard without writing to it', async ({ runtime, clipboard }) => {
  const platform = jest.replaceProperty(Platform, 'OS', runtime)
  const download = jest.spyOn(BrowserFileDownload, 'downloadBrowserTextFile').mockReturnValue('blob:independent-export')
  let release!: (copied: boolean) => void
  jest.mocked(Clipboard.setStringAsync).mockReturnValue(new Promise(resolve => { release = resolve }))
  const previousCopy = clipboard === 'pending' ? writeClipboardText('Previously copied document') : Promise.resolve(false)
  const source = [{ ...message, citations: undefined }]
  let receipt: boolean | undefined
  const operation = exportSelectedMessagesMarkdown({ conversation, selectedMessages: source, dialog, t })
  void operation.then(result => { receipt = result })
  try {
    if (runtime === 'web') expect(download).toHaveBeenCalledTimes(1)
    for (let index = 0; index < 16; index += 1) await Promise.resolve()
    expect(receipt).toBe(true)
    expect(Clipboard.setStringAsync).toHaveBeenCalledTimes(clipboard === 'pending' ? 1 : 0)
    if (clipboard === 'pending') expect(Clipboard.setStringAsync).toHaveBeenCalledWith('Previously copied document')
    if (runtime === 'web') {
      expect(download).toHaveBeenCalledTimes(1)
      expect(isWebClipboardWritePending()).toBe(clipboard === 'pending')
      expect(Sharing.shareAsync).not.toHaveBeenCalled()
    } else {
      expect(Sharing.shareAsync).toHaveBeenCalledTimes(1)
      expect(download).not.toHaveBeenCalled()
    }
  } finally {
    release?.(true)
    await previousCopy
    await operation
    download.mockRestore()
    platform.restore()
  }
})

it('does not export an empty selection and does not ask about absent sources', async () => {
  expect(await exportMessages([])).toBe(false)
  expect(Clipboard.setStringAsync).not.toHaveBeenCalled()
  expect(dialog.confirm).not.toHaveBeenCalled()
  expect(await exportMessages([{ ...message, citations: undefined }])).toBe(true)
  expect(dialog.confirm).not.toHaveBeenCalled()
})
