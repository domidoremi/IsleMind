import { act, renderHook } from '@testing-library/react-native'
import { Keyboard, Platform, type KeyboardEvent } from 'react-native'
import { useComposerKeyboardFrame } from '@/presentation/layout/useComposerKeyboardFrame'
import { KeyboardState } from 'react-native-reanimated'

jest.mock('@/presentation/layout/useComposerKeyboardFrame', () => ({
  useComposerKeyboardFrame: jest.fn(() => undefined),
}))
jest.mock('react-native-reanimated', () => {
  const runtime = jest.requireActual('react-native-reanimated')
  return { ...runtime, useAnimatedReaction: jest.fn(runtime.useAnimatedReaction) }
})
import {
  COMPOSER_KEYBOARD_FALLBACK_DURATION_MS,
  normalizeComposerKeyboardMotion,
  useChatWorkspaceKeyboardState,
} from './chatWorkspaceKeyboard'

describe('composer keyboard motion', () => {
  it.each(['android', 'ios'] as const)(
    'uses %s event timing without replaying a completed keyboard animation',
    async (platform) => {
      const descriptor = Object.getOwnPropertyDescriptor(Platform, 'OS')!
      Object.defineProperty(Platform, 'OS', { configurable: true, value: platform })
      const events = new Map<string, (event: KeyboardEvent) => void>()
      const remove = jest.fn()
      jest.spyOn(Keyboard, 'addListener').mockImplementation((name, callback) => {
        events.set(name, callback)
        return { remove } as unknown as ReturnType<typeof Keyboard.addListener>
      })
      const schedule = jest.spyOn(Keyboard, 'scheduleLayoutAnimation').mockImplementation(() => {})
      const event: KeyboardEvent = {
        duration: 280, easing: 'easeOut',
        endCoordinates: { height: 320, width: 400, screenX: 0, screenY: 480 },
      }
      try {
        const hook = await renderHook(() => useChatWorkspaceKeyboardState({
          active: true, windowWidth: 400, windowHeight: 800, safeAreaBottom: 0,
        }))
        const prefix = platform === 'android' ? 'keyboardDid' : 'keyboardWill'
        await act(() => events.get(prefix + 'Show')!(event))
        expect(hook.result.current.keyboardLift).toBe(320)
        expect(hook.result.current.keyboardVisible).toBe(true)
        expect(hook.result.current.keyboardMotion.durationMs).toBe(platform === 'android' ? 0 : 280)
        await act(() => events.get(prefix + 'Hide')!({ ...event, duration: 0 }))
        expect(hook.result.current.keyboardLift).toBe(0)
        expect(hook.result.current.keyboardVisible).toBe(false)
        expect(hook.result.current.keyboardMotion.durationMs).toBe(
          platform === 'android' ? 0 : COMPOSER_KEYBOARD_FALLBACK_DURATION_MS,
        )
        expect(schedule).toHaveBeenCalledTimes(platform === 'android' ? 0 : 2)
        await hook.unmount()
        expect(remove).toHaveBeenCalledTimes(platform === 'android' ? 2 : 3)
      } finally {
        jest.restoreAllMocks()
        Object.defineProperty(Platform, 'OS', descriptor)
      }
    },
  )

  it('preserves a valid system duration and easing', () => {
    expect(normalizeComposerKeyboardMotion(
      { duration: 280, easing: 'easeOut' },
      'show',
    )).toEqual({
      durationMs: 280,
      easing: 'easeOut',
      phase: 'show',
    })
  })

  it('uses a fallback when a pre-animation event omits its duration', () => {
    expect(normalizeComposerKeyboardMotion(
      { duration: 0, easing: 'keyboard' },
      'hide',
    )).toEqual({
      durationMs: COMPOSER_KEYBOARD_FALLBACK_DURATION_MS,
      easing: 'keyboard',
      phase: 'hide',
    })
  })
})

describe('Android keyboard reading clearance', () => {
  const descriptor = Object.getOwnPropertyDescriptor(Platform, 'OS')!
  const events = new Map<string, (event: KeyboardEvent) => void>()
  const frame = { height: { value: 0 }, state: { value: 0 } } as ReturnType<typeof useComposerKeyboardFrame>
  const shown = (height: number, width = 400): KeyboardEvent => ({
    duration: 0, easing: 'keyboard',
    endCoordinates: { height, width, screenX: 0, screenY: 800 - height },
  })
  const render = (initialProps: { width: number; height: number; active?: boolean } = { width: 400, height: 800 }) => renderHook(
    ({ width, height, active = true }: typeof initialProps) => useChatWorkspaceKeyboardState({
      active, windowWidth: width, windowHeight: height, safeAreaBottom: 0,
    }),
    { initialProps },
  )

  function mockNativeFrame(state: KeyboardState, height: number) {
    const frame = { height: { value: height }, state: { value: state } }
    jest.mocked(useComposerKeyboardFrame).mockReturnValue(frame as NonNullable<ReturnType<typeof useComposerKeyboardFrame>>)
    let reactToFrame = () => {}
    let previous: unknown = null
    const reanimated = require('react-native-reanimated') as typeof import('react-native-reanimated')
    jest.spyOn(reanimated, 'useAnimatedReaction').mockImplementation((prepare, react) => {
      reactToFrame = () => { const next = prepare(); react(next, previous as typeof next | null); previous = next }
    })
    return {
      frame,
      publish: (state = frame.state.value, height = frame.height.value) => {
        frame.state.value = state
        frame.height.value = height
        reactToFrame()
      },
    }
  }

  beforeEach(() => {
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' })
    events.clear()
    jest.spyOn(Keyboard, 'addListener').mockImplementation((name, callback) => {
      events.set(name, callback)
      return { remove: jest.fn() } as unknown as ReturnType<typeof Keyboard.addListener>
    })
  })
  afterEach(() => {
    jest.mocked(useComposerKeyboardFrame).mockReturnValue(undefined)
    jest.restoreAllMocks()
    Object.defineProperty(Platform, 'OS', descriptor)
  })

  it.each(['event-first', 'layout-first'] as const)(
    'keeps the full native inset through rotation with the keyboard open (%s)',
    async order => {
      jest.mocked(useComposerKeyboardFrame).mockReturnValue(frame)
      const hook = await render()
      const restingPadding = hook.result.current.composerLayout.messageListBottomPadding
      await act(() => events.get('keyboardDidShow')!(shown(320)))
      for (const viewport of [
        { width: 800, height: 400, keyboard: 220 },
        { width: 400, height: 800, keyboard: 320 },
        { width: 800, height: 400, keyboard: 220 },
      ]) {
        const event = { ...shown(viewport.keyboard, viewport.width), endCoordinates: {
          ...shown(viewport.keyboard, viewport.width).endCoordinates,
          screenY: viewport.height - viewport.keyboard,
        } }
        if (order === 'event-first') await act(() => events.get('keyboardDidShow')!(event))
        await hook.rerender({ width: viewport.width, height: viewport.height })
        if (order === 'layout-first') await act(() => events.get('keyboardDidShow')!(event))
        expect(hook.result.current.keyboardLift).toBe(viewport.keyboard)
        expect(hook.result.current.composerLayout.messageListBottomPadding - restingPadding)
          .toBe(viewport.keyboard)
      }
      await act(() => events.get('keyboardDidHide')!(shown(0)))
      expect(hook.result.current.keyboardLift).toBe(0)
      await hook.rerender({ width: 400, height: 800 })
      await act(() => events.get('keyboardDidShow')!(shown(320)))
      expect(hook.result.current.keyboardLift).toBe(320)
      await hook.unmount()
    },
  )

  it.each(['event-first', 'layout-first'] as const)('keeps the full legacy IME inset after rotating an adjustNothing window (%s)', async order => {
    const hook = await render()
    const restingPadding = hook.result.current.composerLayout.messageListBottomPadding
    const portrait = shown(320)
    await act(() => events.get('keyboardDidShow')!(portrait))
    const landscape = { width: 800, height: 400 }
    const event = { ...shown(220, landscape.width), endCoordinates: {
      // The IME height has changed, but the visible frame can still use portrait coordinates.
      height: 220, width: landscape.width, screenX: 0, screenY: portrait.endCoordinates.screenY,
    } }
    if (order === 'event-first') await act(() => events.get('keyboardDidShow')!(event))
    await hook.rerender(landscape)
    if (order === 'layout-first') await act(() => events.get('keyboardDidShow')!(event))

    expect(hook.result.current).toMatchObject({
      keyboardLift: 220, compactKeyboardEditing: true,
      composerLayout: { floatingBottomOffset: 220, messageListBottomPadding: restingPadding + 220 },
    })
    await hook.unmount()
  })

  it('keeps the full legacy IME inset when split-screen shortens the same-width adjustNothing window', async () => {
    const hook = await render()
    const restingPadding = hook.result.current.composerLayout.messageListBottomPadding
    await act(() => events.get('keyboardDidShow')!(shown(320)))
    await hook.rerender({ width: 400, height: 480 })
    // The keyboard did not change height, so RN need not emit another show event.
    expect(hook.result.current).toMatchObject({
      keyboardLift: 320, compactKeyboardEditing: true,
      composerLayout: { floatingBottomOffset: 320, messageListBottomPadding: restingPadding + 320 },
    })
    await hook.unmount()
  })

  it('clears stale legacy IME clearance when returning to chat with no cached keyboard metrics', async () => {
    const viewport = { width: 400, height: 800 }
    const event = shown(320)
    const metrics = jest.spyOn(Keyboard, 'metrics').mockReturnValue(undefined)
    jest.spyOn(Keyboard, 'isVisible').mockImplementation(() => Boolean(Keyboard.metrics()))
    const hook = await render(viewport)
    const restingPadding = hook.result.current.composerLayout.messageListBottomPadding
    await act(() => {
      metrics.mockReturnValue(event.endCoordinates)
      events.get('keyboardDidShow')!(event)
    })
    expect(hook.result.current.keyboardLift).toBe(320)

    await hook.rerender({ ...viewport, active: false })
    // RN has seen the hide, but the covered chat did not receive its didHide callback.
    metrics.mockReturnValue(undefined)
    await hook.rerender(viewport)
    expect(hook.result.current).toMatchObject({
      keyboardLift: 0, keyboardVisible: false, compactKeyboardEditing: false,
      composerLayout: { floatingBottomOffset: 0, messageListBottomPadding: restingPadding },
    })
    await hook.unmount()
  })

  it('uses the settled native inset when a rotation event mixes viewport coordinates', async () => {
    const nativeFrame = { height: { value: 337 }, state: { value: KeyboardState.OPEN } } as ReturnType<typeof useComposerKeyboardFrame>
    jest.mocked(useComposerKeyboardFrame).mockReturnValue(nativeFrame)
    // The mocked emitter bypasses Keyboard's own visibility listener.
    jest.spyOn(Keyboard, 'isVisible').mockReturnValue(true)
    const hook = await render()
    // Captured on the device: a portrait event reported 737.8dp while the
    // settled IME inset was 337dp. The next completed event can be delayed.
    await act(() => events.get('keyboardDidShow')!(shown(738)))
    expect(hook.result.current.keyboardLift).toBe(337)
    await hook.unmount()
  })

  it.each(['active', 'covered'] as const)('clears a native close without didHide while the chat is %s', async activity => {
    const viewport = { width: 800, height: 400 }
    const native = mockNativeFrame(KeyboardState.UNKNOWN, 0)
    const hook = await render(viewport)
    const restingPadding = hook.result.current.composerLayout.messageListBottomPadding
    const cached = shown(258, viewport.width)
    jest.spyOn(Keyboard, 'isVisible').mockReturnValue(true)
    jest.spyOn(Keyboard, 'metrics').mockReturnValue(cached.endCoordinates)
    await act(() => {
      native.publish(KeyboardState.OPEN, 258)
      events.get('keyboardDidShow')!(cached)
    })
    expect(hook.result.current).toMatchObject({
      keyboardLift: 258, compactKeyboardEditing: true,
      composerLayout: { messageListBottomPadding: restingPadding + 258 },
    })

    if (activity === 'covered') await hook.rerender({ ...viewport, active: false })
    await act(() => native.publish(KeyboardState.CLOSING, 120))
    await act(() => native.publish(KeyboardState.CLOSED, 0))
    if (activity === 'covered') {
      await hook.rerender(viewport)
      await act(() => native.publish())
    }
    // RN never sent didHide, so its visibility cache still describes the previous frame.
    expect(hook.result.current).toMatchObject({
      keyboardLift: 0, compactKeyboardEditing: false, keyboardVisible: false,
      composerLayout: { messageListBottomPadding: restingPadding },
    })
    await hook.unmount()
  })

  it('keeps the reopened keyboard height when an older native CLOSED callback arrives late', async () => {
    const viewport = { width: 800, height: 400 }
    const native = mockNativeFrame(KeyboardState.UNKNOWN, 0)
    const callbacks: (() => void)[] = []
    const reanimated = require('react-native-reanimated') as typeof import('react-native-reanimated')
    jest.spyOn(reanimated, 'runOnJS').mockImplementation(callback => (...args) => {
      callbacks.push(() => { if (typeof callback === 'function') callback(...args) })
    })
    const flush = () => callbacks.splice(0).forEach(callback => callback())
    const metrics = jest.spyOn(Keyboard, 'metrics').mockReturnValue(undefined)
    jest.spyOn(Keyboard, 'isVisible').mockImplementation(() => Boolean(Keyboard.metrics()))
    const hook = await render(viewport)
    const restingPadding = hook.result.current.composerLayout.messageListBottomPadding

    const show = (height: number) => {
      const event = shown(height, viewport.width)
      metrics.mockReturnValue(event.endCoordinates)
      events.get('keyboardDidShow')!(event)
      native.publish(KeyboardState.OPEN, height)
      flush()
    }
    await act(() => show(258))
    await act(() => { native.publish(KeyboardState.CLOSING, 120); flush() })
    await act(() => native.publish(KeyboardState.CLOSED, 0))
    const delayedClose = callbacks.splice(0)
    expect(delayedClose.length).toBeGreaterThan(0)

    await act(() => show(286))
    expect(hook.result.current.keyboardLift).toBe(286)
    await act(() => delayedClose.forEach(callback => callback()))
    expect(hook.result.current).toMatchObject({
      keyboardLift: 286, keyboardVisible: true, keyboardMotion: { phase: 'show' },
      composerLayout: { messageListBottomPadding: restingPadding + 286 },
    })
    await hook.unmount()
  })

  it.each([
    { mode: 'UNKNOWN frame', entry: 'mount' },
    { mode: 'UNKNOWN frame', entry: 'reactivation' },
    { mode: 'no frame', entry: 'mount' },
    { mode: 'no frame', entry: 'reactivation' },
  ] as const)('uses the cached RN inset on $entry with $mode', async ({ mode, entry }) => {
    const viewport = { width: 800, height: 400 }
    if (mode === 'UNKNOWN frame') mockNativeFrame(KeyboardState.UNKNOWN, 0)
    const cached = shown(258, viewport.width).endCoordinates
    const metrics = jest.spyOn(Keyboard, 'metrics').mockReturnValue(entry === 'mount' ? cached : undefined)
    jest.spyOn(Keyboard, 'isVisible').mockImplementation(() => Boolean(Keyboard.metrics()))
    const hook = await render({ ...viewport, active: entry === 'mount' })
    if (entry === 'reactivation') {
      metrics.mockReturnValue(cached)
      await hook.rerender({ ...viewport, active: true })
    }

    expect(hook.result.current).toMatchObject({
      keyboardLift: cached.height, compactKeyboardEditing: true, keyboardVisible: true,
      keyboardMotion: { phase: 'show', durationMs: 0 },
    })
    await hook.unmount()
  })

  it('updates a changed resting native inset without waiting for another show event', async () => {
    const native = mockNativeFrame(KeyboardState.OPEN, 337)
    jest.spyOn(Keyboard, 'isVisible').mockReturnValue(true)
    const hook = await render()
    await act(() => events.get('keyboardDidShow')!(shown(337)))
    await act(() => native.publish())
    await hook.rerender({ width: 800, height: 400 })
    await act(() => native.publish(KeyboardState.OPEN, 257))
    expect(hook.result.current.keyboardLift).toBe(257)
    // A cancelled close may return OPEN even though the IME is hidden.
    await act(() => events.get('keyboardDidHide')!(shown(0)))
    jest.mocked(Keyboard.isVisible).mockReturnValue(false)
    await act(() => native.publish(KeyboardState.CLOSING, 257))
    await act(() => native.publish(KeyboardState.OPEN, 257))
    expect(hook.result.current.keyboardLift).toBe(0)
    await hook.unmount()
  })

  it('restores portrait editing from the live inset while Android reports old landscape coordinates', async () => {
    const nativeFrame = { height: { value: 258 }, state: { value: KeyboardState.OPEN } } as ReturnType<typeof useComposerKeyboardFrame>
    jest.mocked(useComposerKeyboardFrame).mockReturnValue(nativeFrame)
    jest.spyOn(Keyboard, 'isVisible').mockReturnValue(true)
    const hook = await render()
    await hook.rerender({ width: 873, height: 393 })
    await act(() => events.get('keyboardDidShow')!(shown(258, 873)))
    expect(hook.result.current.compactKeyboardEditing).toBe(true)
    // Device trace: screenY is still 135dp after the portrait window is 873dp tall.
    nativeFrame!.height.value = 338
    await act(() => events.get('keyboardDidShow')!(shown(738, 393)))
    await hook.rerender({ width: 393, height: 873 })
    expect(hook.result.current.keyboardLift).toBe(338)
    expect(hook.result.current.compactKeyboardEditing).toBe(false)
    await hook.rerender({ width: 873, height: 393 })
    nativeFrame!.height.value = 258
    await act(() => events.get('keyboardDidShow')!(shown(258, 873)))
    expect(hook.result.current.compactKeyboardEditing).toBe(true)
    await act(() => events.get('keyboardDidHide')!(shown(0)))
    expect(hook.result.current.compactKeyboardEditing).toBe(false)
    await hook.unmount()
  })
})
