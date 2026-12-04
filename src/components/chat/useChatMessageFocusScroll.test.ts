import { act, renderHook } from '@testing-library/react-native'
import type { FlashListRef } from '@shopify/flash-list'
import type { Message } from '@/types/chatContracts'
import { useChatMessageFocusScroll } from './useChatMessageFocusScroll'
import type { ChatMessageScrollTarget } from './chatMessageFocus'

function fixture() {
  const scroll = jest.fn()
  const layout = jest.fn<ReturnType<FlashListRef<Message>['getLayout']>, [number]>(() => ({ x: 0, y: 1000, width: 390, height: 220 }))
  const target: ChatMessageScrollTarget = { key: 'chat:a', index: 27 }
  const loaded = { current: false }
  return { scroll, layout, loaded, props: { target, active: true, isListLoaded: () => loaded.current,
    listRef: { current: { scrollToOffset: scroll, getLayout: layout, getFirstItemOffset: () => 64 } as unknown as FlashListRef<Message> },
    autoStickToBottom: { current: true }, topInset: 88, onBegin: jest.fn() } }
}
beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())
async function settle() { for (let i = 0; i < 12; i++) await act(() => jest.runOnlyPendingTimers()) }
async function load(loaded: { current: boolean }, handleListLoad: () => void) {
  loaded.current = true
  await act(handleListLoad)
}

it('waits for measurements, corrects changed row heights and leaves the target below the header', async () => {
  const { scroll, layout, loaded, props } = fixture()
  const { result } = await renderHook(useChatMessageFocusScroll, { initialProps: props })
  expect(props.autoStickToBottom.current).toBe(false)
  expect(result.current.pending()).toBe(true)
  expect(scroll).not.toHaveBeenCalled()
  await load(loaded, result.current.handleListLoad)
  expect(scroll).toHaveBeenLastCalledWith({ offset: 976, animated: false, skipFirstItemOffset: true })
  layout.mockReturnValue({ x: 0, y: 1100, width: 390, height: 220 })
  await settle()
  expect(scroll).toHaveBeenLastCalledWith({ offset: 1076, animated: false, skipFirstItemOffset: true })
  expect(result.current.pending()).toBe(false)
})

it('does not re-scroll on theme, stream or return updates after the initial reveal', async () => {
  const { scroll, loaded, props } = fixture()
  const { result, rerender } = await renderHook(useChatMessageFocusScroll, { initialProps: props })
  await load(loaded, result.current.handleListLoad)
  await settle()
  const count = scroll.mock.calls.length
  await rerender({ ...props, topInset: 112, target: { ...props.target } })
  await rerender({ ...props, active: false })
  await rerender(props)
  await settle()
  expect(scroll).toHaveBeenCalledTimes(count)
})

it('resumes a linked reveal first loaded while covered but leaves a reader-cancelled target alone', async () => {
  const { scroll, loaded, props } = fixture()
  const { result, rerender } = await renderHook(useChatMessageFocusScroll, { initialProps: props })
  await rerender({ ...props, active: false })
  await load(loaded, result.current.handleListLoad)
  await settle()
  expect(scroll).not.toHaveBeenCalled()

  await rerender(props)
  expect(scroll).toHaveBeenCalledWith({ offset: 976, animated: false, skipFirstItemOffset: true })
  await act(result.current.cancel)
  const count = scroll.mock.calls.length
  await rerender({ ...props, active: false })
  await rerender(props)
  await settle()
  expect(scroll).toHaveBeenCalledTimes(count)
})

it('cancels pending corrections when the reader interacts or the route is covered', async () => {
  const { scroll, loaded, props } = fixture()
  const { result, rerender } = await renderHook(useChatMessageFocusScroll, { initialProps: props })
  await load(loaded, result.current.handleListLoad)
  await act(result.current.cancel)
  await settle()
  expect(scroll).toHaveBeenCalledTimes(1)
  const next = { ...props, target: { ...props.target, key: 'chat:other' } }
  await rerender(next)
  expect(scroll).toHaveBeenCalledTimes(2)
  await rerender({ ...next, active: false })
  await settle()
  expect(scroll).toHaveBeenCalledTimes(2)
})

it('supersedes an old target and cancels on unmount', async () => {
  const { scroll, layout, loaded, props } = fixture()
  const { result, rerender, unmount } = await renderHook(useChatMessageFocusScroll, { initialProps: props })
  await load(loaded, result.current.handleListLoad)
  await rerender({ ...props, target: { key: 'chat:new', index: 3 } })
  await settle()
  expect(layout.mock.calls.slice(1).every(([index]) => index === 3)).toBe(true)
  await rerender({ ...props, target: { key: 'chat:third', index: 9 } })
  const count = scroll.mock.calls.length
  await unmount()
  await settle()
  expect(scroll).toHaveBeenCalledTimes(count)
})

it.each(['unmeasured', 'unstable'])('bounds %s layout corrections', async mode => {
  const { scroll, layout, loaded, props } = fixture()
  let y = 1000
  layout.mockImplementation(() => mode === 'unmeasured' ? undefined : { x: 0, y: y += 100, width: 390, height: 220 })
  const { result } = await renderHook(useChatMessageFocusScroll, { initialProps: props })
  await load(loaded, result.current.handleListLoad)
  await settle()
  expect(layout).toHaveBeenCalledTimes(10)
  expect(scroll).toHaveBeenCalledTimes(mode === 'unmeasured' ? 0 : 10)
  expect(result.current.pending()).toBe(false)
})

it('reveals a missing-message notice at the top instead of silently opening the latest reply', async () => {
  const { scroll, loaded, props } = fixture()
  const { result } = await renderHook(useChatMessageFocusScroll, { initialProps: { ...props, target: { key: 'chat:missing', index: null } } })
  await load(loaded, result.current.handleListLoad)
  await settle()
  expect(scroll).toHaveBeenLastCalledWith({ offset: 0, animated: false, skipFirstItemOffset: true })
})

it('accepts the same link again after an explicit dismissal clears the route parameter', async () => {
  const { scroll, loaded, props } = fixture()
  const { result, rerender } = await renderHook(useChatMessageFocusScroll, { initialProps: props })
  await load(loaded, result.current.handleListLoad)
  await settle()
  const count = scroll.mock.calls.length
  await rerender({ ...props, target: undefined })
  await rerender(props)
  expect(scroll).toHaveBeenCalledTimes(count + 1)
})
