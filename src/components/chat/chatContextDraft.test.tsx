import { useRef, useState } from 'react'
import { act, fireEvent, render } from '@testing-library/react-native'
import { Pressable as MockPressable } from 'react-native'
import { ChatContextDraftProvider, useChatContextDraftPresence, usePublishChatContextDraft, useReadChatContextDraft, type ChatContextDraft } from './chatContextDraft'
import type { Attachment } from '@/types/chatContracts'

function Publisher({ text, ready = true }: { text: string; ready?: boolean }) {
  usePublishChatContextDraft({ text, ready, attachmentCount: 2 })
  return null
}

function Reader({ capture }: { capture: (value: ChatContextDraft | undefined) => void }) {
  const read = useReadChatContextDraft()
  const renderCount = useRef(0)
  renderCount.current += 1
  return <MockPressable testID="read-context-draft" onPress={() => capture(read?.())} accessibilityLabel={String(renderCount.current)} />
}

it('reads the latest committed draft on demand without requiring storage', async () => {
  const capture = jest.fn()
  const tree = (text: string) => <ChatContextDraftProvider scopeKey="chat-a">
    <Publisher text={text} />
    <Reader capture={capture} />
  </ChatContextDraftProvider>
  const screen = await render(tree('first draft'))
  await screen.rerender(tree('latest draft'))
  await fireEvent.press(screen.getByTestId('read-context-draft'))
  expect(capture).toHaveBeenLastCalledWith({ ready: true, text: 'latest draft', attachmentCount: 2 })
})

it('isolates workspace readers and clears an unmounted publisher instead of exposing another chat', async () => {
  const capturedA = jest.fn()
  const capturedB = jest.fn()
  const tree = (publishA: boolean) => <>
    <ChatContextDraftProvider scopeKey="chat-a">
      {publishA ? <Publisher text="private draft a" /> : null}
      <Reader capture={capturedA} />
    </ChatContextDraftProvider>
    <ChatContextDraftProvider scopeKey="chat-b">
      <Publisher text="private draft b" ready={false} />
      <Reader capture={capturedB} />
    </ChatContextDraftProvider>
  </>
  const screen = await render(tree(true))
  const readers = screen.getAllByTestId('read-context-draft')
  await fireEvent.press(readers[0])
  await fireEvent.press(readers[1])
  expect(capturedA).toHaveBeenLastCalledWith({ ready: true, text: 'private draft a', attachmentCount: 2 })
  expect(capturedB).toHaveBeenLastCalledWith({ ready: false, text: 'private draft b', attachmentCount: 2 })
  await act(() => screen.rerender(tree(false)))
  await fireEvent.press(screen.getAllByTestId('read-context-draft')[0])
  expect(capturedA).toHaveBeenLastCalledWith(undefined)
})

it('publishes a replaced document with the same ID and count, including its current removal callback', async () => {
  const first: Attachment = { id: 'selected', type: 'text', uri: '', name: 'First selection', size: 0, mimeType: 'text/plain', savedDocumentId: 'doc' }
  const second = { ...first, name: 'Reselected document' }
  const firstRemove = jest.fn(() => true), secondRemove = jest.fn(() => true), capture = jest.fn()
  function DocumentPublisher({ attachment, remove }: { attachment: Attachment; remove: typeof firstRemove }) {
    usePublishChatContextDraft({ ready: true, text: 'Same question', attachmentCount: 1, textAttachments: [attachment], removeTextAttachment: remove })
    return null
  }
  const tree = (attachment: Attachment, remove: typeof firstRemove) => <ChatContextDraftProvider scopeKey="chat">
    <DocumentPublisher attachment={attachment} remove={remove} /><Reader capture={capture} />
  </ChatContextDraftProvider>
  const screen = await render(tree(first, firstRemove))
  await screen.rerender(tree(second, secondRemove))
  await fireEvent.press(screen.getByTestId('read-context-draft'))
  expect(capture.mock.lastCall![0].textAttachments[0]).toBe(second)
  expect(capture.mock.lastCall![0].removeTextAttachment).toBe(secondRemove)
})

it('notifies presence only on empty, draft or loading transitions and clears an unmounted publisher', async () => {
  let update!: (draft: ChatContextDraft) => void
  let hide!: () => void
  const observed: string[] = []
  function StatefulPublisher() {
    const [draft, setDraft] = useState<ChatContextDraft>({ ready: true, text: '', attachmentCount: 0 })
    update = setDraft
    usePublishChatContextDraft(draft)
    return null
  }
  function Publication() {
    const [shown, setShown] = useState(true)
    hide = () => setShown(false)
    return shown ? <StatefulPublisher /> : null
  }
  function Presence() { observed.push(useChatContextDraftPresence()); return null }
  const screen = await render(<ChatContextDraftProvider scopeKey="presence"><Publication /><Presence /></ChatContextDraftProvider>)
  expect(observed.at(-1)).toBe('empty')
  await act(() => update({ ready: true, text: 'private text', attachmentCount: 0 }))
  expect(observed.at(-1)).toBe('draft')
  const count = observed.length
  await act(() => update({ ready: true, text: 'private text changed', attachmentCount: 0 }))
  expect(observed).toHaveLength(count)
  await act(() => update({ ready: true, text: '', attachmentCount: 1 }))
  expect(observed).toHaveLength(count)
  await act(() => update({ ready: true, text: '', attachmentCount: 0 }))
  expect(observed.at(-1)).toBe('empty')
  await act(hide)
  expect(observed.at(-1)).toBe('loading')
  await screen.unmount()
})
