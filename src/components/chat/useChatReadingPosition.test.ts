import { act, renderHook } from '@testing-library/react-native'
import type { FlashListRef } from '@shopify/flash-list'
import type { Message } from '@/types/chatContracts'
import { useChatReadingPosition } from './useChatReadingPosition'

function fixture() {
  const scrollToOffset = jest.fn()
  const getLayout = jest.fn(() => ({ x: 0, y: 1000, width: 390, height: 240 }))
  const props: Parameters<typeof useChatReadingPosition>[0] = { active: true, conversationId: 'c', focusKey: 'linked:a',
    messages: [{ id: 'a', role: 'assistant', content: 'A retained answer', timestamp: 0 } as Message],
    listRef: { current: { getFirstVisibleIndex: () => 0, getFirstItemOffset: () => 64,
      getLayout, scrollToOffset } as unknown as FlashListRef<Message> },
    autoStickToBottom: { current: false }, onBegin: jest.fn() }
  return { props, list: props.listRef.current, scrollToOffset, getLayout }
}
beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())
async function settle() { for (let i = 0; i < 12; i++) await act(() => jest.runOnlyPendingTimers()) }

it('restores the visible message and within-message position after a hidden route changes theme measurements', async () => {
  const { props, getLayout, scrollToOffset } = fixture()
  const { result, rerender } = await renderHook(useChatReadingPosition, { initialProps: props })
  await act(() => result.current.record(1104))
  await rerender({ ...props, active: false })
  getLayout.mockReturnValue({ x: 0, y: 0, width: 0, height: 0 })
  await act(() => result.current.record(0))
  await rerender(props)
  expect(result.current.pending()).toBe(true)
  getLayout.mockReturnValue({ x: 0, y: 1200, width: 390, height: 300 })
  await settle()
  expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 1304, animated: false, skipFirstItemOffset: true })
  expect(result.current.pending()).toBe(false)
  expect(props.onBegin).toHaveBeenCalledTimes(1)
})

it('leaves new message links and other conversations to their own navigation', async () => {
  const { props, scrollToOffset } = fixture()
  const { result, rerender } = await renderHook(useChatReadingPosition, { initialProps: props })
  await act(() => result.current.record(1104))
  await rerender({ ...props, active: false })
  await rerender({ ...props, focusKey: 'linked:b' })
  await settle()
  expect(scrollToOffset).not.toHaveBeenCalled()
  await act(() => result.current.record(1104))
  await rerender({ ...props, active: false })
  await rerender({ ...props, conversationId: 'another' })
  await settle()
  expect(scrollToOffset).not.toHaveBeenCalled()
})

it('cancels restoration on reader interaction, hiding and unmounting', async () => {
  const { props, scrollToOffset } = fixture()
  const { result, rerender, unmount } = await renderHook(useChatReadingPosition, { initialProps: props })
  await act(() => result.current.record(1104))
  await rerender({ ...props, active: false }); await rerender(props)
  await act(result.current.cancel); await settle()
  expect(scrollToOffset).not.toHaveBeenCalled()
  await rerender({ ...props, active: false }); await rerender(props)
  await act(() => jest.advanceTimersByTime(80))
  expect(scrollToOffset).toHaveBeenCalledTimes(1)
  await rerender({ ...props, active: false }); await settle()
  expect(scrollToOffset).toHaveBeenCalledTimes(1)
  await rerender(props); await unmount(); await settle()
  expect(scrollToOffset).toHaveBeenCalledTimes(1)
})

it('bounds corrections, tolerates removed messages and does not pin an auto-following conversation', async () => {
  const { props, getLayout, scrollToOffset } = fixture()
  const { result, rerender } = await renderHook(useChatReadingPosition, { initialProps: props })
  await act(() => result.current.record(1104))
  await rerender({ ...props, active: false }); await rerender(props)
  let y = 1000
  getLayout.mockImplementation(() => ({ x: 0, y: y += 100, width: 390, height: 240 }))
  await settle()
  expect(scrollToOffset).toHaveBeenCalledTimes(10)
  await rerender({ ...props, active: false }); await rerender({ ...props, messages: [] }); await settle()
  expect(scrollToOffset).toHaveBeenCalledTimes(10)
  await rerender(props)
  props.autoStickToBottom.current = true
  await act(() => result.current.record(1104))
  await rerender({ ...props, active: false }); await rerender(props); await settle()
  expect(scrollToOffset).toHaveBeenCalledTimes(10)
})

it('retries restoration when the retained list is temporarily unavailable', async () => {
  const { props, list, getLayout, scrollToOffset } = fixture()
  const { result, rerender } = await renderHook(useChatReadingPosition, { initialProps: props })
  await act(() => result.current.record(1104))
  await rerender({ ...props, active: false })
  props.listRef.current = null
  await rerender(props)
  await act(() => jest.advanceTimersByTime(80))
  expect(scrollToOffset).not.toHaveBeenCalled()

  getLayout.mockReturnValue({ x: 0, y: 1200, width: 390, height: 300 })
  props.listRef.current = list
  await settle()
  expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 1304, animated: false, skipFirstItemOffset: true })
  expect(result.current.pending()).toBe(false)
})

it('records a new position after the previous restoration times out without a list', async () => {
  const { props, list, scrollToOffset } = fixture()
  const { result, rerender } = await renderHook(useChatReadingPosition, { initialProps: props })
  await act(() => result.current.record(1104))
  await rerender({ ...props, active: false })
  props.listRef.current = null
  await rerender(props)
  await settle()
  expect(scrollToOffset).not.toHaveBeenCalled()
  expect(result.current.pending()).toBe(false)

  props.listRef.current = list
  await act(() => result.current.record(1200))
  await rerender({ ...props, active: false })
  await rerender(props)
  await settle()
  expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 1200, animated: false, skipFirstItemOffset: true })
})
