import { act, renderHook } from '@testing-library/react-native'
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from 'react-native'
import { useSourceReaderPosition, useSourceReadingSession } from './useSourceReadingSession'

const layout = (height = 400) => ({ nativeEvent: { layout: { width: 320, height, x: 0, y: 0 } } }) as LayoutChangeEvent
const event = (y: number) => ({ nativeEvent: {
  contentOffset: { x: 0, y }, contentSize: { width: 320, height: 2000 }, layoutMeasurement: { width: 320, height: 400 },
} }) as NativeSyntheticEvent<NativeScrollEvent>
type Props = { identity: string; revision: string; ready: boolean }

it('ignores a late WebView scroll from the first visit after returning to the same source', async () => {
  const view = await renderHook(({ identity }: { identity: string }) => useSourceReadingSession(identity), {
    initialProps: { identity: 'source-a' },
  })
  const position = (offset: number) => ({ offset, contentHeight: 2000, viewportHeight: 400 })
  const firstReport = view.result.current.session.report
  await act(() => firstReport('web', position(600)))
  await view.rerender({ identity: 'source-b' })
  await view.rerender({ identity: 'source-a' })

  await act(() => firstReport('web', position(900)))
  expect(view.result.current.session.offset('web')).toBe(600)
  expect(view.result.current.chrome.progress).toBe(0)

  await act(() => view.result.current.session.report('web', position(800)))
  expect(view.result.current.session.offset('web')).toBe(800)
  expect(view.result.current.chrome.progress).toBe(0.5)
})

it('keeps independent source positions, rejects late scrolls, and restores only after a read is ready', async () => {
  const move = jest.fn()
  const view = await renderHook(({ identity, revision, ready }: Props) => {
    const { session, chrome } = useSourceReadingSession(identity)
    return { chrome, ...useSourceReaderPosition(session, revision, ready, move) }
  }, { initialProps: { identity: 'source-a', revision: 'saved-1', ready: true } })
  const measure = async () => act(() => {
    view.result.current.onLayout(layout())
    view.result.current.onContentSizeChange(320, 2000)
  })
  await measure()
  await act(() => view.result.current.onScroll(event(600)))
  expect(view.result.current.chrome.progress).toBe(0.38)
  const oldScroll = view.result.current.onScroll
  move.mockClear()
  await view.rerender({ identity: 'source-b', revision: 'saved-1', ready: false })
  await act(() => {
    view.result.current.onLayout(layout())
    view.result.current.onContentSizeChange(320, 120)
  })
  await act(() => oldScroll(event(1000)))
  expect(move).not.toHaveBeenCalled()
  expect(view.result.current.chrome.progress).toBe(0)
  await view.rerender({ identity: 'source-b', revision: 'saved-1', ready: true })
  await measure()
  expect(move).toHaveBeenLastCalledWith(0)
  await act(() => view.result.current.onScroll(event(120)))
  await view.rerender({ identity: 'source-a', revision: 'saved-1', ready: true })
  await measure()
  expect(move).toHaveBeenLastCalledWith(600)
  expect(view.result.current.chrome.progress).toBe(0.38)
  await view.rerender({ identity: 'source-b', revision: 'saved-1', ready: true })
  await measure()
  expect(move).toHaveBeenLastCalledWith(120)
})

it('starts a changed saved revision at the beginning and keeps the prior revision position separate', async () => {
  const move = jest.fn()
  const view = await renderHook(({ revision }: { revision: string }) => {
    const { session } = useSourceReadingSession('citation')
    return useSourceReaderPosition(session, revision, true, move)
  }, { initialProps: { revision: 'v1-cited' } })
  const measure = async (content = 2000) => act(() => {
    view.result.current.onLayout(layout())
    view.result.current.onContentSizeChange(320, content)
  })
  await measure()
  await act(() => view.result.current.onScroll(event(900)))
  await view.rerender({ revision: 'v2-cited' })
  await measure()
  expect(move).toHaveBeenLastCalledWith(0)
  await view.rerender({ revision: 'v1-cited' })
  await measure()
  expect(move).toHaveBeenLastCalledWith(900)
  // A narrower reading area or fewer visible sections cannot scroll beyond the content.
  await view.rerender({ revision: 'v2-cited' })
  await measure()
  await view.rerender({ revision: 'v1-cited' })
  await measure(650)
  expect(move).toHaveBeenLastCalledWith(250)
})

it('ignores the first list’s measurements and scrolls after returning to the same reading key', async () => {
  const move = jest.fn()
  const view = await renderHook(({ key }: { key: string }) => {
    const { session } = useSourceReadingSession('citation')
    return { session, ...useSourceReaderPosition(session, key, true, move) }
  }, { initialProps: { key: 'excerpt' } })
  const first = view.result.current
  await act(() => {
    first.onLayout(layout())
    first.onContentSizeChange(320, 2000)
    first.onScroll(event(600))
  })
  expect(first.session.offset('excerpt')).toBe(600)

  await view.rerender({ key: 'all' })
  await view.rerender({ key: 'excerpt' })
  const current = view.result.current
  move.mockClear()

  await act(() => {
    first.onContentSizeChange(320, 500)
    current.onLayout(layout())
  })
  const beforeCurrentContent = move.mock.calls.slice()
  await act(() => {
    first.onLayout(layout(1850))
    current.onContentSizeChange(320, 2000)
  })
  await act(() => current.onScroll(event(850)))
  expect(current.session.offset('excerpt')).toBe(850)
  await act(() => first.onScroll(event(1100)))

  expect({
    beforeCurrentContent,
    restores: move.mock.calls,
    savedOffset: current.session.offset('excerpt'),
  }).toEqual({ beforeCurrentContent: [], restores: [[600]], savedOffset: 850 })
})

it('ignores zero viewport scroll events from a hidden stack route', async () => {
  const move = jest.fn()
  const view = await renderHook(({ revision }: { revision: string }) => {
    const { session } = useSourceReadingSession('citation')
    return useSourceReaderPosition(session, revision, true, move)
  }, { initialProps: { revision: 'saved' } })
  await act(() => {
    view.result.current.onLayout(layout())
    view.result.current.onContentSizeChange(320, 2000)
    view.result.current.onScroll(event(600))
  })
  const hidden = event(0)
  hidden.nativeEvent.layoutMeasurement.height = 0
  await act(() => view.result.current.onScroll(hidden))
  await view.rerender({ revision: 'another' })
  await view.rerender({ revision: 'saved' })
  await act(() => {
    view.result.current.onLayout(layout())
    view.result.current.onContentSizeChange(320, 2000)
  })
  expect(move).toHaveBeenLastCalledWith(600)
})
