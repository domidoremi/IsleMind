import { act, renderHook } from '@testing-library/react-native'
import { Platform } from 'react-native'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'
import { notifyConversationComposerDraftReset } from '@/presentation/features/conversations/conversationComposerDraftCommand'
import { createConversationMessageController, type ConversationMessageInput } from '@/presentation/features/conversations/conversationMessageController'
import {
  bindConversationStorePersistence, CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR, deleteConversationRecord,
  notifyConversationEditorInvalidation, releaseConversationStorePersistence, withConversationStoreRestore,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import { createResponseLifecycle, isMessageResponseActive, type ConversationStorePersistencePort } from '@/modules/conversations'
import type { Attachment, Conversation, Message } from '@/types/chatContracts'
import { discardChatWorkspaceDraftSession, useChatWorkspaceDraftSession } from './useChatWorkspaceDraftSession'
import { resolveComposerInitialDraft } from './composerDraftState'
import { applyStreamingIntentDraft, cancelPendingStreamingMessage, sendActiveChatMessage, usePendingStreamingMessageDispatch } from './chatStreamingIntentActions'

const conversation: Conversation = { id: 'original', title: 'Original', providerId: 'fixture', model: 'fixture',
  systemPrompt: '', temperature: 0.7, maxTokens: 1024, messages: [], createdAt: 0, updatedAt: 0 }
const attachment: Attachment = { id: 'original-document', savedDocumentId: 'doc-1', type: 'text', uri: '',
  name: '同名文档', mimeType: 'text/plain', size: 0 }
const payload = () => ({ conversationId: conversation.id, content: '中文 😀 {{NAME_ab12cd34}}',
  attachments: [attachment], requestedOutput: 'reply' as const })
const draft = () => ({ ...payload(), settle: jest.fn() })
const photo: Attachment = { id: 'photo', type: 'image', uri: 'blob:local', name: 'Sign.png', mimeType: 'image/png', size: 4, base64: 'iVBORw==' }
const queued = () => ({ ...payload(), intent: 'queue' as const })
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

beforeEach(() => notifyConversationComposerDraftReset())
afterEach(() => notifyConversationComposerDraftReset())

it('hands one unsent queue from Home to detail without leaking it into another chat or sending twice', async () => {
  const sendMessage = jest.fn(async (_input: unknown) => undefined)
  const run = ({ id, active, streaming }: { id: string; active: boolean; streaming: boolean }) => {
    const session = useChatWorkspaceDraftSession(id)
    usePendingStreamingMessageDispatch({ ...session, active, isStreaming: streaming,
      conversation: { ...conversation, id }, onApplyStarter: session.applyQuickStartDraft, sendMessage })
    return session
  }
  const home = await renderHook(run, { initialProps: { id: conversation.id, active: true, streaming: true } })
  await act(() => home.result.current.setPendingStreamingMessage(queued()))
  await home.rerender({ id: 'other', active: false, streaming: false })
  expect(home.result.current.pendingStreamingMessage).toBeNull()
  expect(sendMessage).not.toHaveBeenCalled()
  await home.unmount()
  const detail = await renderHook(run, { initialProps: { id: conversation.id, active: false, streaming: false } })
  expect(detail.result.current.pendingStreamingMessage?.attachments[0]).toBe(attachment)
  await detail.rerender({ id: conversation.id, active: true, streaming: false })
  await renderHook(run, { initialProps: { id: conversation.id, active: true, streaming: false } })
  expect(sendMessage).toHaveBeenCalledTimes(1)
  expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ conversation, content: draft().content, attachments: [attachment] }))
})

describe('sending after the current reply', () => {
  const replying: Message = { id: 'answer', role: 'assistant', status: 'streaming', content: 'Partial', timestamp: 1,
    responseLifecycle: createResponseLifecycle(1, 'generating') }
  const paused: Message = { ...replying, responseLifecycle: createResponseLifecycle(2, 'paused', { traceId: 'harness-pause-v1:run:9' }) }
  const done: Message = { ...replying, status: 'done', responseLifecycle: createResponseLifecycle(3, 'completed') }
  const cancelled: Message = { ...replying, id: 'discarded', status: 'cancelled', responseLifecycle: createResponseLifecycle(3, 'cancelled') }

  function workspace(sendMessage: (input: ConversationMessageInput) => Promise<void>) {
    return (messages: Message[]) => {
      const session = useChatWorkspaceDraftSession(conversation.id)
      usePendingStreamingMessageDispatch({ ...session, active: true, conversation: { ...conversation, messages },
        isStreaming: messages.some(message => message.status === 'streaming' && isMessageResponseActive(message)),
        onApplyStarter: session.applyQuickStartDraft, sendMessage })
      return session
    }
  }

  it('keeps the attachment queued across pause and reopen, then dispatches once after the resumed reply ends', async () => {
    const sendMessage = jest.fn(async (input: ConversationMessageInput) => { input.onUserMessageCommitted?.('next') })
    const run = workspace(sendMessage)
    const home = await renderHook(run, { initialProps: [replying] })
    await act(() => home.result.current.setPendingStreamingMessage(queued()))
    await home.rerender([paused])
    expect(sendMessage).not.toHaveBeenCalled()
    expect(home.result.current.pendingStreamingMessage?.attachments).toEqual([attachment])
    await home.unmount()
    const detail = await renderHook(run, { initialProps: [paused, cancelled] })
    expect(detail.result.current.pendingStreamingMessage?.content).toBe(payload().content)
    await detail.rerender([replying])
    expect(sendMessage).not.toHaveBeenCalled()
    await detail.rerender([done])
    await detail.rerender([done])
    expect(detail.result.current.pendingStreamingMessage).toBeNull()
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: payload().content, attachments: [attachment] }))
  })

  it('allows cancelling an unsent queue while the reply is paused without losing its attachment', async () => {
    const sendMessage = jest.fn(async () => undefined)
    const owner = await renderHook(workspace(sendMessage), { initialProps: [{ ...paused, status: 'sending' as const }] })
    await act(() => owner.result.current.setPendingStreamingMessage(queued()))
    const session = owner.result.current
    await act(() => {
      expect(cancelPendingStreamingMessage({ pending: session.pendingStreamingMessage, onApplyStarter: session.applyQuickStartDraft,
        setPendingStreamingMessage: session.setPendingStreamingMessage })).toBe(true)
    })
    await owner.rerender([done])
    expect(sendMessage).not.toHaveBeenCalled()
    expect(owner.result.current.quickStartDraft).toEqual(expect.objectContaining({ content: payload().content, attachments: [attachment] }))
  })

  it('does not wait on a historical pause superseded by a later turn', async () => {
    const sendMessage = jest.fn(async (input: ConversationMessageInput) => { input.onUserMessageCommitted?.('next') })
    const later: Message = { id: 'later', role: 'user', content: 'Another question', timestamp: 4, status: 'done' }
    const owner = await renderHook(workspace(sendMessage), { initialProps: [paused, later, cancelled] })
    await act(() => owner.result.current.setPendingStreamingMessage(queued()))
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })
})

it('keeps an Android queue protected through dispatch and a late receipt from a different chat', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'android')
  const send = deferred<void>()
  const sendMessage = jest.fn((_input: ConversationMessageInput) => send.promise)
  try {
    const owner = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
    await act(() => owner.result.current.setPendingStreamingMessage({ ...queued(), content: '', attachments: [photo] }))
    await owner.unmount()
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    const dispatch = await renderHook(() => {
      const session = useChatWorkspaceDraftSession(conversation.id)
      usePendingStreamingMessageDispatch({ ...session, active: true, conversation, isStreaming: false,
        onApplyStarter: session.applyQuickStartDraft, sendMessage })
    })
    await dispatch.unmount()
    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    const other = await renderHook(useChatWorkspaceDraftSession, { initialProps: 'other' })
    const release = other.result.current.holdDirectSubmission()
    await other.unmount()
    discardChatWorkspaceDraftSession('other')
    release()
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    sendMessage.mock.calls[0][0].onUserMessageCommitted?.('photo')
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
  } finally {
    await act(async () => { send.resolve(); await send.promise })
    platform.restore()
  }
})

describe('Web image-only queue protection', () => {
  let browser: EventTarget
  let originalWindow: PropertyDescriptor | undefined
  let platform: jest.ReplaceProperty<typeof Platform.OS>
  const message = () => ({ ...queued(), content: '', attachments: [photo], draftSubmissionId: 'composer-photo' })
  const warns = () => !browser.dispatchEvent(new Event('beforeunload', { cancelable: true }))

  beforeEach(() => {
    platform = jest.replaceProperty(Platform, 'OS', 'web')
    originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    browser = new EventTarget()
    Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  })
  afterEach(() => {
    notifyConversationComposerDraftReset()
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    platform.restore()
  })

  it.each(['receipt', 'chat deletion', 'draft reset'] as const)(
    'keeps automatic updates blocked after the chat unmounts until %s', async outcome => {
      expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
      const owner = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
      let release = () => {}
      try {
        await act(() => { release = owner.result.current.holdDirectSubmission() })
        expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
        await owner.unmount()
        expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
        await act(() => {
          if (outcome === 'receipt') release()
          else if (outcome === 'chat deletion') discardChatWorkspaceDraftSession(conversation.id)
          else notifyConversationComposerDraftReset()
        })
        expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
      } finally {
        release()
      }
    },
  )

  it('protects a queued file between routes and releases the listener after the last draft is consumed', async () => {
    const home = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
    expect(warns()).toBe(false)
    await act(() => home.result.current.setPendingStreamingMessage(message()))
    expect(warns()).toBe(true)
    await home.unmount()
    expect(warns()).toBe(true)
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    const next = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
    const session = next.result.current
    await act(() => cancelPendingStreamingMessage({ pending: session.pendingStreamingMessage,
      onApplyStarter: session.applyQuickStartDraft, setPendingStreamingMessage: session.setPendingStreamingMessage }))
    const draft = next.result.current.quickStartDraft
    if (!draft) throw new Error('Expected the photo to return to the composer')
    expect(draft.attachments).toEqual([photo])
    expect(warns()).toBe(true)
    await act(() => session.consumeQuickStartDraft(draft.key))
    expect(warns()).toBe(false)
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
  })

  it.each(['commit', 'failure', 'delete', 'reset'] as const)(
    'protects a claimed photo until %s and ignores late receipts', async outcome => {
      const send = deferred<void>()
      const sendMessage = jest.fn((_input: ConversationMessageInput) => send.promise)
      const owner = await renderHook(() => {
        const session = useChatWorkspaceDraftSession(conversation.id)
        usePendingStreamingMessageDispatch({ ...session, active: true, conversation, isStreaming: false,
          onApplyStarter: session.applyQuickStartDraft, sendMessage })
        return session
      })
      try {
        await act(() => owner.result.current.setPendingStreamingMessage(message()))
        expect(sendMessage).toHaveBeenCalledTimes(1)
        expect(owner.result.current.pendingStreamingMessage).toBeNull()
        const receipt = sendMessage.mock.calls[0][0].onUserMessageCommitted
        if (!receipt) throw new Error('Expected a message receipt callback')
        await act(() => receipt('different-message'))
        expect(warns()).toBe(true)
        await owner.unmount()
        expect(warns()).toBe(true)
        if (outcome === 'failure') {
          await act(async () => { send.reject(new Error('Storage unavailable')); await send.promise.catch(() => {}) })
          expect(warns()).toBe(true)
          expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
          const reopened = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
          const restored = reopened.result.current.quickStartDraft
          if (!restored) throw new Error('Expected the unsent photo')
          expect(restored.attachments).toEqual([photo])
          await act(() => reopened.result.current.consumeQuickStartDraft(restored.key))
        } else if (outcome === 'commit') receipt('composer-photo')
        else if (outcome === 'delete') discardChatWorkspaceDraftSession(conversation.id)
        else notifyConversationComposerDraftReset()
        expect(warns()).toBe(false)
        receipt('composer-photo')
        expect(warns()).toBe(false)
        expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
      } finally {
        await act(async () => { send.resolve(); await send.promise.catch(() => {}) })
      }
    },
  )
})

it('restores a late send failure to the original chat after the workspace switches and unmounts', async () => {
  const send = deferred<void>()
  const run = (id: string) => {
    const session = useChatWorkspaceDraftSession(id)
    usePendingStreamingMessageDispatch({ ...session, active: true, isStreaming: false, conversation: { ...conversation, id },
      onApplyStarter: session.applyQuickStartDraft, sendMessage: () => send.promise })
    return session
  }
  const owner = await renderHook(run, { initialProps: conversation.id })
  await act(() => owner.result.current.setPendingStreamingMessage(queued()))
  await owner.rerender('other')
  await act(async () => { send.reject(new Error('save failed')); await send.promise.catch(() => {}) })
  expect(owner.result.current.quickStartDraft).toBeNull()
  await owner.unmount()
  const original = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
  expect(original.result.current.quickStartDraft).toEqual(expect.objectContaining({ content: draft().content,
    attachments: [attachment], restoreIfEmpty: true }))
})

it('discards a temporary branch including unsent handoffs and late recovery from its old editor', async () => {
  const owner = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
  const previous = owner.result.current
  const release = previous.holdDirectSubmission()
  await act(() => previous.applyQuickStartDraft('For this branch only'))
  await act(() => notifyConversationEditorInvalidation(new Set([conversation.id]), 'discard'))
  await act(() => previous.applyQuickStartDraft('Failed send', [photo], true))
  expect(owner.result.current.drafts).toEqual([])
  expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
  release()
})

it('keeps draft actions stable and announces insertion to the current listener only', async () => {
  const first = jest.fn(), current = jest.fn()
  const owner = await renderHook((listener: ((title: string) => void) | null) =>
    useChatWorkspaceDraftSession(conversation.id, listener ?? undefined), { initialProps: first })
  const actions = owner.result.current
  await act(() => actions.applyQuickStartDraft('Quote', [], true, 'Quote inserted'))
  const key = owner.result.current.quickStartDraft!.key
  await owner.rerender(null)
  expect(owner.result.current.applyQuickStartDraft).toBe(actions.applyQuickStartDraft)
  await owner.rerender(current)
  expect(owner.result.current.consumeQuickStartDraft).toBe(actions.consumeQuickStartDraft)
  await act(() => actions.consumeQuickStartDraft(key))
  expect(first).not.toHaveBeenCalled()
  expect(current.mock.calls).toEqual([['Quote inserted']])
})

it.each(['switches chats', 'unmounts'])('keeps the waiting draft when its previous editor %s before acknowledging insertion', async boundary => {
  const inserted = jest.fn()
  const owner = await renderHook((id: string) => useChatWorkspaceDraftSession(id, inserted), { initialProps: conversation.id })
  await act(() => owner.result.current.applyQuickStartDraft('Quote', [], true, 'Quote inserted'))
  const previous = owner.result.current
  if (boundary === 'unmounts') await owner.unmount()
  else await owner.rerender('other')
  await act(() => previous.consumeQuickStartDraft(previous.quickStartDraft!.key))
  const restored = await renderHook(() => useChatWorkspaceDraftSession(conversation.id))
  expect(restored.result.current.quickStartDraft?.content).toBe('Quote')
  expect(inserted).not.toHaveBeenCalled()
})

it('announces a queued prompt only once in the editor that actually inserts it', async () => {
  const original = jest.fn(), inserted = jest.fn()
  const home = await renderHook(() => useChatWorkspaceDraftSession(conversation.id, original))
  await act(() => {
    home.result.current.applyQuickStartDraft('Continue', [], true, 'Continuation inserted')
    home.result.current.applyQuickStartDraft('Quote', [], true, 'Quote inserted')
  })
  const [first, second] = home.result.current.drafts
  const expired = home.result.current
  await home.unmount()
  const detail = await renderHook(() => useChatWorkspaceDraftSession(conversation.id, inserted))
  const other = await renderHook(() => useChatWorkspaceDraftSession('other', inserted))
  await act(() => notifyConversationEditorInvalidation(new Set([conversation.id])))
  await act(() => {
    expired.consumeQuickStartDraft(first.key)
    other.result.current.consumeQuickStartDraft(first.key)
  })
  expect(original).not.toHaveBeenCalled()
  expect(inserted).not.toHaveBeenCalled()
  expect(detail.result.current.quickStartDraft?.content).toBe('Continue')
  await act(() => {
    detail.result.current.consumeQuickStartDraft(first.key)
    detail.result.current.consumeQuickStartDraft(first.key)
  })
  expect(inserted.mock.calls).toEqual([['Continuation inserted']])
  expect(detail.result.current.quickStartDraft?.content).toBe('Quote')
  await act(() => discardChatWorkspaceDraftSession(conversation.id))
  await act(() => detail.result.current.consumeQuickStartDraft(second.key))
  expect(inserted).toHaveBeenCalledTimes(1)
  expect(original).not.toHaveBeenCalled()
})

it('keeps an unconsumed handoff behind restored text and ignores the old editor consuming it', async () => {
  const owner = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
  await act(() => owner.result.current.applyQuickStartDraft('Skill prompt'))
  const previous = owner.result.current
  const key = previous.quickStartDraft?.key
  if (!key) throw new Error('Expected the prompt to be waiting')
  await act(() => notifyConversationEditorInvalidation(new Set([conversation.id])))
  const next = owner.result.current.quickStartDraft
  if (!next) throw new Error('Missing prompt after restore')
  expect(resolveComposerInitialDraft({ initialDraft: next.content, initialDraftKey: next.key,
    restoreInitialDraftIfEmpty: !!next.restoreIfEmpty, currentContent: 'Restored work', currentAttachmentCount: 0,
  }).kind).toBe('preserve-current')
  await act(() => { previous.consumeQuickStartDraft(key); previous.applyQuickStartDraft('Late prompt') })
  expect(owner.result.current.drafts).toEqual([{ key, content: 'Skill prompt', attachments: [], restoreIfEmpty: true }])
  await act(() => owner.result.current.consumeQuickStartDraft(key))
  expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
})

it('retires an idle editor before it can queue an old turn in a restored chat with the same ID', async () => {
  const sendMessage = jest.fn(async () => undefined)
  const owner = await renderHook(() => {
    const session = useChatWorkspaceDraftSession(conversation.id)
    usePendingStreamingMessageDispatch({ ...session, active: true, conversation, isStreaming: false,
      onApplyStarter: session.applyQuickStartDraft, sendMessage })
    return session
  })
  const previous = owner.result.current
  const request = draft()
  await act(async () => withConversationStoreRestore(async () => {
    notifyConversationEditorInvalidation(new Set([conversation.id]))
    previous.setPendingStreamingMessage(queued())
  }))
  expect(sendMessage).not.toHaveBeenCalled()
  await act(() => previous.setIntentDraft(request))
  expect(request.settle.mock.calls).toEqual([[false]])
  expect(owner.result.current.intentDraft).toBeNull()
  const release = previous.holdDirectSubmission()
  expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
  release()
  await act(() => owner.result.current.setPendingStreamingMessage({ ...queued(), content: 'Current' }))
  expect(sendMessage).toHaveBeenCalledTimes(1)
  expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ content: 'Current' }))
})

it('converts a waiting local queue to a draft once and preserves unrelated workspaces', async () => {
  const owner = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
  const other = await renderHook(useChatWorkspaceDraftSession, { initialProps: 'other' })
  const setup = await renderHook(() => useChatWorkspaceDraftSession(null))
  const imported = await renderHook(useChatWorkspaceDraftSession, { initialProps: '__setup__' })
  const otherStart = other.result.current.applyQuickStartDraft
  const setupStart = setup.result.current.applyQuickStartDraft
  await act(() => owner.result.current.setPendingStreamingMessage({ ...queued(), attachments: [photo] }))
  await act(() => imported.result.current.setPendingStreamingMessage({ ...queued(), conversationId: '__setup__' }))
  const pending = owner.result.current.pendingStreamingMessage
  const invalidate = () => notifyConversationEditorInvalidation(new Set([conversation.id, '__setup__']))
  await act(() => { invalidate(); invalidate(); otherStart('Other'); setupStart('Setup') })
  expect(pending?.isCurrent?.()).toBe(false)
  expect(owner.result.current.pendingStreamingMessage).toBeNull()
  expect(owner.result.current.drafts).toMatchObject([{ content: queued().content, attachments: [photo], restoreIfEmpty: true }])
  expect(other.result.current.quickStartDraft).toMatchObject({ content: 'Other', restoreIfEmpty: false })
  expect(setup.result.current.quickStartDraft).toMatchObject({ content: 'Setup', restoreIfEmpty: false })
  expect(imported.result.current.pendingStreamingMessage).toBeNull()
  expect(imported.result.current.drafts).toMatchObject([{ content: queued().content, attachments: [attachment], restoreIfEmpty: true }])
  await act(() => discardChatWorkspaceDraftSession('__setup__'))
  expect(imported.result.current.quickStartDraft).toBeNull()
  expect(setup.result.current.quickStartDraft?.content).toBe('Setup')
})

it('allows a direct send displaced by new typing to return only as a waiting draft until its claim settles', async () => {
  const owner = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
  const previous = owner.result.current
  const release = previous.holdDirectSubmission()
  await act(() => {
    notifyConversationEditorInvalidation(new Set([conversation.id]))
    previous.applyQuickStartDraft('Old starter')
    previous.applyQuickStartDraft('Unsent', [photo], true)
    release()
    previous.applyQuickStartDraft('Too late', [], true)
  })
  expect(owner.result.current.drafts).toMatchObject([{ content: 'Unsent', attachments: [photo], restoreIfEmpty: true }])
})

it('returns a claimed local photo once after replacement without reviving the old queue or clearing newer input', async () => {
  const send = deferred<void>()
  const sendMessage = jest.fn(() => send.promise)
  const owner = await renderHook(() => {
    const session = useChatWorkspaceDraftSession(conversation.id)
    usePendingStreamingMessageDispatch({ ...session, active: true, conversation, isStreaming: false,
      onApplyStarter: session.applyQuickStartDraft, sendMessage })
    return session
  })
  const previous = owner.result.current
  await act(() => previous.setPendingStreamingMessage({ ...queued(), content: '', attachments: [photo] }))
  expect(sendMessage).toHaveBeenCalledTimes(1)
  await act(async () => withConversationStoreRestore(async () => notifyConversationEditorInvalidation(new Set([conversation.id]))))
  await act(() => previous.applyQuickStartDraft('Not the photo', [], true))
  await act(() => owner.result.current.applyQuickStartDraft('Fresh prompt'))
  await act(async () => { send.reject(new Error('Interrupted')); await send.promise.catch(() => {}) })
  await act(() => previous.applyQuickStartDraft('Late prompt', [], true))
  expect(owner.result.current.drafts).toMatchObject([
    { content: 'Fresh prompt' }, { content: '', attachments: [photo], restoreIfEmpty: true },
  ])
  expect(sendMessage).toHaveBeenCalledTimes(1)
  expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
})

it('lets a restored conversation send while the old queued document read is still settling', async () => {
  const read = deferred<void>()
  const nextRead = deferred<void>()
  const releaseDraft = jest.fn()
  const onSendFailure = jest.fn()
  let current = conversation
  const controller = createConversationMessageController({
    prepareAttachments: async items => {
      if (items.length) await (current === conversation ? read : nextRead).promise
      return []
    },
    createMessageId: () => 'new-turn', normalizeContent: text => text, now: () => 1,
    estimateTextTokens: jest.fn(), buildEstimatedUsage: jest.fn(), dispatchLegacyMessage: jest.fn(),
    store: { getConversation: () => current, getPendingHistoryRemoval: () => undefined, setError: jest.fn(),
      async commitUserMessage(_id, message) { return current = { ...current, messages: [...current.messages, message] } } },
  })
  const sendMessage = jest.fn(controller.send)
  const sendNext = () => sendActiveChatMessage({ conversation: current, content: 'New question', attachments: [],
    requestedOutput: 'reply', sendMessage })
  const owner = await renderHook(() => {
    const session = useChatWorkspaceDraftSession(current.id)
    usePendingStreamingMessageDispatch({ ...session, active: true, isStreaming: false, conversation: current,
      onApplyStarter: session.applyQuickStartDraft, onSendFailure, sendMessage })
    return session
  })
  await act(() => owner.result.current.setPendingStreamingMessage({ ...queued(), draftSubmissionId: 'old-turn', releaseDraft }))
  expect(sendMessage).toHaveBeenCalledTimes(1)
  expect(owner.result.current.pendingStreamingMessage).toBeNull()
  await act(async () => withConversationStoreRestore(async () => {
    current = { ...conversation, title: 'Restored from backup' }
    notifyConversationEditorInvalidation(new Set([current.id]))
  }))
  try {
    await expect(sendNext()).resolves.toBeUndefined()
    await act(() => owner.result.current.setPendingStreamingMessage({ ...queued(), draftSubmissionId: 'new-queue' }))
    expect(sendMessage).toHaveBeenCalledTimes(3)
    await act(async () => {
      read.resolve()
      await expect(sendMessage.mock.results[0].value).rejects.toThrow(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
    })
    await expect(sendNext()).rejects.toThrow('streaming_draft_already_pending')
  } finally {
    await act(async () => { read.resolve(); nextRead.resolve(); await Promise.allSettled(sendMessage.mock.results.map(item => item.value)) })
  }
  expect(current.messages.map(item => item.id)).toEqual(['new-turn', 'new-queue'])
  expect(releaseDraft).toHaveBeenCalledTimes(1)
  expect(onSendFailure).not.toHaveBeenCalled()
  expect(owner.result.current.quickStartDraft).toBeNull()
})

it('returns a cancelled queue once, preserves an existing handoff, and consumes it across route remounts', async () => {
  const owner = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
  await act(() => {
    owner.result.current.applyQuickStartDraft('current draft', [], true)
    owner.result.current.setPendingStreamingMessage(queued())
  })
  const cancel = { pending: owner.result.current.pendingStreamingMessage, onApplyStarter: owner.result.current.applyQuickStartDraft,
    setPendingStreamingMessage: owner.result.current.setPendingStreamingMessage }
  await act(() => { expect(cancelPendingStreamingMessage(cancel)).toBe(true); expect(cancelPendingStreamingMessage(cancel)).toBe(false) })
  expect(owner.result.current.drafts.map(item => item.content)).toEqual(['current draft', draft().content])
  await act(() => owner.result.current.consumeQuickStartDraft(owner.result.current.quickStartDraft!.key))
  expect(owner.result.current.quickStartDraft?.attachments?.[0]).toBe(attachment)
  await act(() => owner.result.current.consumeQuickStartDraft(owner.result.current.quickStartDraft!.key))
  await owner.unmount()
  const otherRoute = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
  expect(otherRoute.result.current.quickStartDraft).toBeNull()
})

it('rejects replacing an outstanding queued or choosing draft without losing the first selection', async () => {
  const owner = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
  const first = draft()
  await act(() => owner.result.current.setIntentDraft(first))
  expect(() => owner.result.current.setIntentDraft(draft())).toThrow('streaming_draft_already_pending')
  expect(owner.result.current.intentDraft).toMatchObject(first)
  await act(() => { owner.result.current.setPendingStreamingMessage(queued()); owner.result.current.setIntentDraft(null) })
  expect(() => owner.result.current.setIntentDraft(draft())).toThrow('streaming_draft_already_pending')
  expect(() => owner.result.current.setPendingStreamingMessage(queued())).toThrow('streaming_draft_already_pending')
  expect(owner.result.current.pendingStreamingMessage?.attachments[0]).toBe(attachment)
})

it.each([true, false])('binds Stop acknowledgement (%s) and a failed send to the original editor', async success => {
  const stop = deferred<boolean>()
  const owner = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
  const intentDraft = draft()
  await act(() => owner.result.current.setIntentDraft(intentDraft))
  const failure = new Error('storage failed')
  const sendMessage = jest.fn(async () => { throw failure })
  const input = { conversation, draft: owner.result.current.intentDraft, intent: 'interrupt' as const,
    getLatestConversation: () => conversation, stopStreaming: () => stop.promise, sendMessage,
    scrollToLatestMessage: jest.fn(),
    setIntentDraft: owner.result.current.setIntentDraft, setPendingStreamingMessage: owner.result.current.setPendingStreamingMessage }
  await act(() => { expect(applyStreamingIntentDraft(input)).toBe(true); expect(applyStreamingIntentDraft(input)).toBe(false) })
  expect(owner.result.current.intentDraft?.processing).toBe('interrupt')
  await owner.rerender('other')
  await act(async () => { stop.resolve(success); await stop.promise })
  expect(sendMessage).toHaveBeenCalledTimes(success ? 1 : 0)
  expect(owner.result.current.quickStartDraft).toBeNull()
  await owner.rerender(conversation.id)
  expect(intentDraft.settle.mock.calls).toEqual([[success ? { error: failure } : false]])
  expect(owner.result.current.quickStartDraft).toBeNull()
  expect(owner.result.current.intentDraft).toBeNull()
})

it('does not revive a stopped or failed draft after global reset; an idle owner can accept a new draft', async () => {
  const stop = deferred<boolean>()
  const owner = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
  const idle = await renderHook(useChatWorkspaceDraftSession, { initialProps: 'idle' })
  const intentDraft = draft()
  await act(() => owner.result.current.setIntentDraft(intentDraft))
  const obsoleteRestore = owner.result.current.applyQuickStartDraft
  const sendMessage = jest.fn(async () => undefined)
  await act(() => applyStreamingIntentDraft({ conversation, draft: owner.result.current.intentDraft, intent: 'interrupt',
    getLatestConversation: () => conversation, stopStreaming: () => stop.promise, sendMessage,
    scrollToLatestMessage: jest.fn(), setIntentDraft: owner.result.current.setIntentDraft,
    setPendingStreamingMessage: owner.result.current.setPendingStreamingMessage }))
  await act(() => notifyConversationComposerDraftReset())
  await act(async () => { stop.resolve(true); await stop.promise; obsoleteRestore('must not return') })
  expect(sendMessage).not.toHaveBeenCalled()
  expect(intentDraft.settle.mock.calls).toEqual([[false]])
  expect(owner.result.current.quickStartDraft).toBeNull()
  await act(() => idle.result.current.applyQuickStartDraft('new after reset'))
  expect(idle.result.current.quickStartDraft?.content).toBe('new after reset')
})

it('retires only the deleted conversation, including late callbacks after its pending item was claimed', async () => {
  const original = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
  const other = await renderHook(useChatWorkspaceDraftSession, { initialProps: 'other' })
  const lateOriginal = original.result.current.applyQuickStartDraft
  const lateOther = other.result.current.applyQuickStartDraft
  await act(() => discardChatWorkspaceDraftSession(conversation.id))
  await act(() => { lateOriginal('deleted content'); lateOther('still available') })
  expect(original.result.current.quickStartDraft).toBeNull()
  expect(other.result.current.quickStartDraft?.content).toBe('still available')
})

it('refuses an effect with a retired queue snapshot after reset, even before its route receives a new render', async () => {
  const owner = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
  await act(() => owner.result.current.setPendingStreamingMessage(queued()))
  const pendingStreamingMessage = owner.result.current.pendingStreamingMessage
  await act(() => notifyConversationComposerDraftReset())
  const sendMessage = jest.fn(async () => undefined)
  await renderHook(() => usePendingStreamingMessageDispatch({ active: true, conversation, isStreaming: false,
    pendingStreamingMessage, sendMessage, onApplyStarter: jest.fn(), setPendingStreamingMessage: jest.fn() }))
  expect(sendMessage).not.toHaveBeenCalled()
})

it('preserves the queue on delete failure and retires it only after the existing record owner commits', async () => {
  const deletion = jest.fn().mockRejectedValueOnce(new Error('disk failed')).mockResolvedValue(undefined)
  const persistence = { deleteRecord: deletion } as unknown as ConversationStorePersistencePort
  bindConversationStorePersistence(persistence)
  try {
    const owner = await renderHook(useChatWorkspaceDraftSession, { initialProps: conversation.id })
    const releaseDraft = jest.fn()
    await act(() => owner.result.current.setPendingStreamingMessage({ ...queued(), releaseDraft }))
    const oldSnapshot = owner.result.current.pendingStreamingMessage!
    const lateRestore = owner.result.current.applyQuickStartDraft
    await act(async () => { await expect(deleteConversationRecord(conversation.id)).rejects.toThrow('disk failed') })
    expect(owner.result.current.pendingStreamingMessage).toBe(oldSnapshot)
    expect(oldSnapshot.isCurrent?.()).toBe(true)
    expect(releaseDraft).not.toHaveBeenCalled()
    await act(async () => { await deleteConversationRecord(conversation.id) })
    expect(owner.result.current.pendingStreamingMessage).toBeNull()
    expect(oldSnapshot.isCurrent?.()).toBe(false)
    expect(releaseDraft).toHaveBeenCalledTimes(1)
    await act(() => lateRestore('deleted content must not return'))
    expect(owner.result.current.quickStartDraft).toBeNull()
    await act(() => discardChatWorkspaceDraftSession(conversation.id))
    expect(releaseDraft).toHaveBeenCalledTimes(1)
  } finally { releaseConversationStorePersistence(persistence) }
})
