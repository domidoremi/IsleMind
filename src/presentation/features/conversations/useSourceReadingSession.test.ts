import { act, renderHook } from '@testing-library/react-native'
import { Platform, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent, type PointerEvent } from 'react-native'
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

it('restores a deep virtualized position as measured content grows without saving intermediate scrolls', async () => {
  const move = jest.fn()
  const view = await renderHook(({ key }: { key: string }) => {
    const { session } = useSourceReadingSession('citation')
    return { session, ...useSourceReaderPosition(session, key, true, move, { progressive: true }) }
  }, { initialProps: { key: 'long-source' } })
  await act(() => {
    view.result.current.onLayout(layout())
    view.result.current.onContentSizeChange(320, 2000)
    view.result.current.onScroll(event(900))
  })
  await view.rerender({ key: 'other-source' })
  await view.rerender({ key: 'long-source' })
  move.mockClear()

  await act(() => {
    view.result.current.onLayout(layout())
    view.result.current.onContentSizeChange(320, 650)
  })
  expect(move).toHaveBeenLastCalledWith(250)
  expect(view.result.current.session.offset('long-source')).toBe(900)
  const intermediate = event(250)
  intermediate.nativeEvent.contentSize.height = 650
  await act(() => view.result.current.onScroll(intermediate))
  expect(view.result.current.session.offset('long-source')).toBe(900)

  await act(() => view.result.current.onContentSizeChange(320, 1000))
  await act(() => view.result.current.onContentSizeChange(320, 1000))
  await act(() => view.result.current.onContentSizeChange(320, 2000))
  expect(move.mock.calls).toEqual([[250], [600], [900]])
  expect(view.result.current.session.offset('long-source')).toBe(900)
  // Earlier native scroll events can arrive after the final command; its own
  // scroll event may be throttled, so the saved target must remain intact.
  await act(() => view.result.current.onScroll(intermediate))
  expect(view.result.current.session.offset('long-source')).toBe(900)
  await act(() => view.result.current.onLayout(layout(450)))
  await act(() => view.result.current.onContentSizeChange(320, 2000))
  expect(move.mock.calls).toEqual([[250], [600], [900]])
  await act(() => view.result.current.onScroll(event(1000)))
  expect(view.result.current.session.offset('long-source')).toBe(1000)
})

it('lets a user drag take over a pending virtualized restoration', async () => {
  const move = jest.fn()
  const view = await renderHook(() => {
    const { session } = useSourceReadingSession('citation')
    return { session, ...useSourceReaderPosition(session, 'long-source', true, move, { progressive: true }) }
  })
  await act(() => {
    view.result.current.session.report('long-source', { offset: 900, contentHeight: 2000, viewportHeight: 400 })
    view.result.current.onLayout(layout())
    view.result.current.onContentSizeChange(320, 650)
  })
  expect(move).toHaveBeenLastCalledWith(250)
  await act(() => view.result.current.onScrollBeginDrag())
  expect(view.result.current.session.offset('long-source')).toBe(250)
  move.mockClear()
  await act(() => {
    view.result.current.onScroll(event(150))
    view.result.current.onContentSizeChange(320, 2000)
  })
  expect(move).not.toHaveBeenCalled()
  expect(view.result.current.session.offset('long-source')).toBe(150)
})

it('ignores a previous visit’s drag while the current list is still restoring', async () => {
  const move = jest.fn()
  const view = await renderHook(({ key }: { key: string }) => {
    const { session } = useSourceReadingSession('citation')
    return { session, ...useSourceReaderPosition(session, key, true, move, { progressive: true }) }
  }, { initialProps: { key: 'long-source' } })
  const first = view.result.current
  await act(() => first.session.report('long-source', { offset: 900, contentHeight: 2000, viewportHeight: 400 }))
  await view.rerender({ key: 'other-source' })
  await view.rerender({ key: 'long-source' })
  await act(() => {
    view.result.current.onLayout(layout())
    view.result.current.onContentSizeChange(320, 650)
    first.onScrollBeginDrag()
    first.onContentSizeChange(320, 2000)
    first.onScroll(event(150))
  })
  expect(view.result.current.session.offset('long-source')).toBe(900)
  move.mockClear()
  await act(() => view.result.current.onContentSizeChange(320, 2000))
  expect(move).toHaveBeenCalledWith(900)
})

describe('Web scroll ownership during restoration', () => {
  beforeEach(() => jest.replaceProperty(Platform, 'OS', 'web'))
  afterEach(() => jest.restoreAllMocks())

  const cases: { name: string; cancel: boolean; input: (reader: ReturnType<typeof useSourceReaderPosition>) => void }[] = [
    { name: 'vertical wheel', cancel: true, input: reader => reader.onWheel?.({ deltaY: 120, defaultPrevented: false }) },
    { name: 'PageDown', cancel: true, input: reader => reader.onKeyDown?.({ key: 'PageDown', target: null, defaultPrevented: false }) },
    { name: 'Shift+Space', cancel: true, input: reader => reader.onKeyDown?.({ key: ' ', shiftKey: true, target: null, defaultPrevented: false }) },
    { name: 'primary pointer selection', cancel: true, input: reader => reader.onPointerDown?.({ nativeEvent: { isPrimary: true, button: 0 } } as PointerEvent) },
    { name: 'wheel zoom', cancel: false, input: reader => reader.onWheel?.({ deltaY: 120, ctrlKey: true, defaultPrevented: false }) },
    { name: 'horizontal wheel', cancel: false, input: reader => reader.onWheel?.({ deltaY: 120, shiftKey: true, defaultPrevented: false }) },
    { name: 'consumed wheel', cancel: false, input: reader => reader.onWheel?.({ deltaY: 120, defaultPrevented: true }) },
    { name: 'zero vertical wheel', cancel: false, input: reader => reader.onWheel?.({ deltaY: 0, defaultPrevented: false }) },
    { name: 'keyboard shortcut', cancel: false, input: reader => reader.onKeyDown?.({ key: 'Home', ctrlKey: true, target: null, defaultPrevented: false }) },
    { name: 'unrelated key', cancel: false, input: reader => reader.onKeyDown?.({ key: 'Tab', target: null, defaultPrevented: false }) },
    { name: 'button keyboard activation', cancel: false, input: reader => reader.onKeyDown?.({ key: ' ', target: { closest: () => ({}) }, defaultPrevented: false }) },
    { name: 'secondary pointer', cancel: false, input: reader => reader.onPointerDown?.({ nativeEvent: { isPrimary: false, button: 0 } } as PointerEvent) },
    { name: 'context menu pointer', cancel: false, input: reader => reader.onPointerDown?.({ nativeEvent: { isPrimary: true, button: 2 } } as PointerEvent) },
  ]
  it.each(cases)('handles $name without confusing programmatic scrolls', async ({ input, cancel }) => {
    const move = jest.fn()
    const view = await renderHook(() => {
      const { session } = useSourceReadingSession('citation')
      return { session, ...useSourceReaderPosition(session, 'long-source', true, move, { progressive: true }) }
    })
    await act(() => {
      view.result.current.session.report('long-source', { offset: 900, contentHeight: 2000, viewportHeight: 400 })
      view.result.current.onLayout(layout())
      view.result.current.onContentSizeChange(320, 650)
      input(view.result.current)
    })
    move.mockClear()
    await act(() => view.result.current.onContentSizeChange(320, 2000))
    expect(move.mock.calls).toEqual(cancel ? [] : [[900]])
    expect(view.result.current.session.offset('long-source')).toBe(cancel ? 250 : 900)
  })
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
