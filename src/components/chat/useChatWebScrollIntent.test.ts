import { act, renderHook } from '@testing-library/react-native'
import { Platform } from 'react-native'
import { useChatWebScrollIntent } from './useChatWebScrollIntent'

const originalPlatform = Platform.OS
const originalStyle = global.getComputedStyle
beforeEach(() => {
  jest.useFakeTimers()
  Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true })
  global.getComputedStyle = jest.fn(element => ({ overflowY: (element as unknown as { overflowY?: string }).overflowY ?? 'visible' })) as unknown as typeof getComputedStyle
})
afterEach(() => {
  jest.useRealTimers()
  Object.defineProperty(Platform, 'OS', { value: originalPlatform, configurable: true })
  global.getComputedStyle = originalStyle
})
function fixture() {
  const scroll = { scrollTop: 100, scrollLeft: 0, scroll: jest.fn(), contains: jest.fn(() => true), closest: jest.fn(() => null) }
  const props = { active: true, conversationId: 'one', listRef: { current: { getScrollableNode: () => scroll } }, onStart: jest.fn(), onIntent: jest.fn(), onEnd: jest.fn(), onCancel: jest.fn() }
  const wheel = { target: scroll as unknown as EventTarget, deltaY: -80, defaultPrevented: false }
  return { props, scroll, wheel }
}

it('cancels smooth scrolling at its current position and brackets a wheel burst once', async () => {
  const { props, scroll, wheel } = fixture()
  const { result } = await renderHook(useChatWebScrollIntent, { initialProps: props })
  await act(() => result.current.onWheel!(wheel))
  expect(props.onStart).toHaveBeenCalledTimes(1)
  expect(scroll.scroll).toHaveBeenCalledWith({ top: 100, left: 0, behavior: 'instant' })
  await act(() => jest.advanceTimersByTime(120))
  await act(() => result.current.onWheel!(wheel))
  await act(() => jest.advanceTimersByTime(120))
  expect(props.onStart).toHaveBeenCalledTimes(1)
  expect(props.onEnd).not.toHaveBeenCalled()
  expect(props.onIntent).toHaveBeenCalledTimes(2)
  await act(() => jest.advanceTimersByTime(61))
  expect(props.onEnd).toHaveBeenCalledTimes(1)
})

it('leaves pinch zoom, horizontal scrolling and cancelled events alone', async () => {
  const { props, wheel, scroll } = fixture()
  const { result } = await renderHook(useChatWebScrollIntent, { initialProps: props })
  for (const override of [{ ctrlKey: true }, { shiftKey: true }, { deltaY: 0 }, { defaultPrevented: true }]) await act(() => result.current.onWheel!({ ...wheel, ...override }))
  expect(props.onStart).not.toHaveBeenCalled()
  expect(scroll.scroll).not.toHaveBeenCalled()
})

it('allows a nested scroll region to consume its gesture, then respects chaining at its edge', async () => {
  const { props, wheel, scroll } = fixture()
  const nested = { parentElement: scroll, overflowY: 'auto', scrollTop: 80, scrollHeight: 300, clientHeight: 120 }
  const { result } = await renderHook(useChatWebScrollIntent, { initialProps: props })
  const event = { ...wheel, target: nested as unknown as EventTarget }
  await act(() => result.current.onWheel!(event))
  expect(props.onStart).not.toHaveBeenCalled()
  nested.scrollTop = 0
  await act(() => result.current.onWheel!(event))
  expect(props.onStart).toHaveBeenCalledTimes(1)
})

it('cancels corrections on a vertical touch pan without claiming taps, horizontal swipes or pinch', async () => {
  const { props, scroll } = fixture()
  const { result } = await renderHook(useChatWebScrollIntent, { initialProps: props })
  const touch = (x: number, y: number, count = 1) => ({ target: scroll, defaultPrevented: false,
    nativeEvent: { touches: Array.from({ length: count }, () => ({ pageX: x, pageY: y })) } })

  await act(() => {
    result.current.onTouchStart!(touch(90, 200))
    result.current.onTouchMove!(touch(92, 203))
    result.current.onTouchEnd!()
    result.current.onTouchStart!(touch(90, 200))
    result.current.onTouchMove!(touch(120, 203))
    result.current.onTouchCancel!()
    result.current.onTouchStart!(touch(90, 200, 2))
    result.current.onTouchMove!(touch(90, 242, 2))
    result.current.onTouchEnd!()
  })
  expect(props.onIntent).not.toHaveBeenCalled()

  await act(() => {
    result.current.onTouchStart!(touch(90, 200))
    result.current.onTouchMove!(touch(92, 220))
    result.current.onTouchMove!(touch(92, 242))
    result.current.onTouchEnd!()
  })
  expect(props.onIntent).toHaveBeenCalledTimes(2)
  expect(props.onStart).toHaveBeenCalledTimes(1)
  expect(scroll.scroll).toHaveBeenCalledTimes(1)
  await act(() => jest.advanceTimersByTime(181))
  expect(props.onEnd).toHaveBeenCalledTimes(1)
})

it('does not claim a vertical pan until a nested reader reaches its boundary', async () => {
  const { props, scroll } = fixture()
  const { result } = await renderHook(useChatWebScrollIntent, { initialProps: props })
  const nested = { parentElement: scroll, overflowY: 'auto', scrollTop: 80, scrollHeight: 300, clientHeight: 120 }
  const touch = (y: number) => ({ target: nested, defaultPrevented: false,
    nativeEvent: { touches: [{ pageX: 90, pageY: y }] } })
  await act(() => {
    result.current.onTouchStart!(touch(200))
    result.current.onTouchMove!(touch(220))
  })
  expect(props.onIntent).not.toHaveBeenCalled()
  nested.scrollTop = 0
  await act(() => result.current.onTouchMove!(touch(240)))
  expect(props.onIntent).toHaveBeenCalledTimes(1)
})

it('recognizes reader navigation keys without claiming text or control keystrokes', async () => {
  const { props, wheel, scroll } = fixture()
  const { result } = await renderHook(useChatWebScrollIntent, { initialProps: props })
  scroll.closest.mockReturnValue({} as never)
  await act(() => result.current.onKeyDown!({ ...wheel, key: 'ArrowUp' }))
  scroll.closest.mockReturnValue(null)
  await act(() => result.current.onKeyDown!({ ...wheel, key: 'a' }))
  expect(props.onStart).not.toHaveBeenCalled()
  await act(() => result.current.onKeyDown!({ ...wheel, key: 'PageUp' }))
  expect(props.onStart).toHaveBeenCalledTimes(1)
})

it('ends interaction on cover and discards callbacks from the previous conversation', async () => {
  const { props, wheel } = fixture()
  const { result, rerender, unmount } = await renderHook(useChatWebScrollIntent, { initialProps: props })
  const previous = result.current.onWheel!
  await act(() => previous(wheel))
  await rerender({ ...props, active: false })
  expect(props.onCancel).toHaveBeenCalledTimes(1)
  await act(() => previous(wheel))
  await rerender({ ...props, conversationId: 'two' })
  await act(() => previous(wheel))
  expect(props.onStart).toHaveBeenCalledTimes(1)
  await act(() => result.current.onWheel!(wheel))
  await unmount()
  await act(() => jest.advanceTimersByTime(1000))
  expect(props.onCancel).toHaveBeenCalledTimes(3)
  expect(props.onEnd).not.toHaveBeenCalled()
})

it('leaves native scrolling and its gesture lifecycle unchanged', async () => {
  Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true })
  const { props, scroll } = fixture()
  const { result, unmount } = await renderHook(useChatWebScrollIntent, { initialProps: props })
  expect(result.current).toEqual({})
  await unmount()
  expect(props.onCancel).not.toHaveBeenCalled()
  expect(scroll.scroll).not.toHaveBeenCalled()
})
