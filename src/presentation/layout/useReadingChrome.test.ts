import { act, renderHook } from '@testing-library/react-native'
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native'
import { useReadingChrome } from './useReadingChrome'

const scroll = (offset: number, content = 1400, viewport = 400) => ({
  nativeEvent: { contentOffset: { x: 0, y: offset }, contentSize: { width: 320, height: content }, layoutMeasurement: { width: 320, height: viewport } },
}) as NativeSyntheticEvent<NativeScrollEvent>

it('follows reading, clamps native overscroll and removes feedback at the top', async () => {
  const view = await renderHook(() => useReadingChrome('chapter-a'))
  const onScroll = view.result.current.onScroll
  await act(() => onScroll(scroll(500)))
  expect(view.result.current).toMatchObject({ scrolled: true, progress: 0.5 })
  await act(() => onScroll(scroll(1200)))
  expect(view.result.current.progress).toBe(1)
  await act(() => onScroll(scroll(-50)))
  expect(view.result.current).toMatchObject({ scrolled: false, progress: 0 })
  expect(view.result.current.onScroll).toBe(onScroll)
})

it('resets a new reader identity without inheriting the previous chapter progress', async () => {
  const view = await renderHook<ReturnType<typeof useReadingChrome>, { identity: string }>(
    ({ identity }) => useReadingChrome(identity), { initialProps: { identity: 'chapter-a' } },
  )
  await act(() => view.result.current.onScroll(scroll(700)))
  await view.rerender({ identity: 'chapter-b' })
  expect(view.result.current).toMatchObject({ scrolled: false, progress: 0 })
  await act(() => view.result.current.onScroll(scroll(100, 300, 600)))
  expect(view.result.current.progress).toBe(0)
})

it('does not repaint the reader for sub-percent scroll changes', async () => {
  const rendered = jest.fn()
  const view = await renderHook(() => { rendered(); return useReadingChrome('document') })
  await act(() => view.result.current.onScroll(scroll(500)))
  await act(() => view.result.current.onScroll(scroll(501)))
  const count = rendered.mock.calls.length
  await act(() => view.result.current.onScroll(scroll(502)))
  expect(rendered).toHaveBeenCalledTimes(count)
})
