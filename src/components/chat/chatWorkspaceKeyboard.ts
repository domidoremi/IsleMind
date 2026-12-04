import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { KeyboardState, runOnJS, useAnimatedReaction, type AnimatedKeyboardInfo } from 'react-native-reanimated'
import { useComposerKeyboardFrame } from '@/presentation/layout/useComposerKeyboardFrame'
import {
  Keyboard,
  Platform,
  type KeyboardEvent,
  type KeyboardEventEasing,
} from 'react-native'
import {
  PRODUCT_MOBILE_COMPOSER_COLLAPSED_MIN_HEIGHT,
  resolveProductMobileComposerLayout,
} from '@/presentation/layout/productMobileLayout'

export const COMPOSER_KEYBOARD_FALLBACK_DURATION_MS = 232

export interface ComposerKeyboardMotion {
  durationMs: number
  easing: KeyboardEventEasing
  phase: 'show' | 'hide'
  nativeFrame?: AnimatedKeyboardInfo
}

export function normalizeComposerKeyboardMotion(
  event: Pick<KeyboardEvent, 'duration' | 'easing'>,
  phase: ComposerKeyboardMotion['phase'],
  timing: 'will' | 'did' = 'will',
): ComposerKeyboardMotion {
  // Android emits did-events after the IME transition. Replaying another
  // animation keeps the Composer behind an already visible keyboard.
  const durationMs = timing === 'did'
    ? 0
    : Number.isFinite(event.duration) && event.duration > 0
      ? Math.round(event.duration)
      : COMPOSER_KEYBOARD_FALLBACK_DURATION_MS
  return {
    durationMs,
    easing: event.easing,
    phase,
  }
}

export function useChatWorkspaceKeyboardState({
  active,
  windowHeight,
  windowWidth,
  safeAreaBottom,
}: {
  active: boolean
  windowHeight: number
  windowWidth: number
  safeAreaBottom: number
}) {
  const nativeFrame = useComposerKeyboardFrame()
  // MainActivity uses adjustNothing even without animated IME frames. A
  // shorter window from rotation or split-screen does not clear the keyboard.
  const [keyboardLift, setKeyboardLift] = useState(0)
  const [keyboardMotion, setKeyboardMotion] =
    useState<ComposerKeyboardMotion>({
      durationMs: COMPOSER_KEYBOARD_FALLBACK_DURATION_MS,
      easing: 'keyboard',
      phase: 'hide',
    })
  const [composerFocused, setComposerFocused] = useState(false)
  const [composerHeight, setComposerHeight] =
    useState(PRODUCT_MOBILE_COMPOSER_COLLAPSED_MIN_HEIGHT)
  const activeNativeFrame = useRef<AnimatedKeyboardInfo | undefined>(undefined)

  const applyKeyboardHeight = useCallback((height: number) => {
    const nextHeight = Math.max(0, Math.ceil(height))
    setKeyboardLift(current => current > 0 && nextHeight > 0 && Math.abs(current - nextHeight) < 2
      ? current : nextHeight)
  }, [])

  const applySettledHeight = useCallback((height: number) => {
    applyKeyboardHeight(height)
    const phase = height > 0 ? 'show' : 'hide'
    setKeyboardMotion(current => current.phase === phase && current.durationMs === 0
      ? current : { durationMs: 0, easing: 'keyboard', phase })
  }, [applyKeyboardHeight])

  const reconcileNativeHeight = useCallback((observedState?: KeyboardState) => {
    if (!nativeFrame || activeNativeFrame.current !== nativeFrame) return
    // A queued UI callback may reach JS after another frame or a route change.
    const state = nativeFrame.state.value
    if (observedState !== undefined && state !== observedState) return

    let height = 0
    if (state === KeyboardState.OPEN) {
      // didHide still wins over a cancelled close that settles back at OPEN.
      if (Keyboard.isVisible()) {
        height = nativeFrame.height.value
        if (height <= 0) return
      }
    } else if (state === KeyboardState.UNKNOWN) {
      height = Keyboard.metrics()?.height ?? 0
    } else if (state !== KeyboardState.CLOSED) {
      return // Animation frames move the composer, not the resting clearance.
    }

    applySettledHeight(height)
  }, [applySettledHeight, nativeFrame])

  useLayoutEffect(() => {
    if (!active || Platform.OS !== 'android') return undefined
    // A retained route or a new subscriber may not get another did-event.
    if (!nativeFrame) {
      applySettledHeight(Keyboard.metrics()?.height ?? 0)
      return undefined
    }
    activeNativeFrame.current = nativeFrame
    reconcileNativeHeight()
    return () => { activeNativeFrame.current = undefined }
  }, [active, applySettledHeight, nativeFrame, reconcileNativeHeight])

  useAnimatedReaction(
    () => nativeFrame ? { active, state: nativeFrame.state.value, height: nativeFrame.height.value } : null,
    (next, previous) => {
      if (!next?.active) return
      const stateChanged = next.state !== previous?.state || !previous?.active
      if ((next.state === KeyboardState.CLOSED && stateChanged) ||
          (next.state === KeyboardState.OPEN && (stateChanged || next.height !== previous?.height))) {
        runOnJS(reconcileNativeHeight)(next.state)
      }
    },
  )

  const composerLayout = resolveProductMobileComposerLayout(windowWidth, {
    composerHeight,
    safeAreaBottom,
    keyboardLift,
  })
  const keyboardVisible = keyboardLift > 0 || composerFocused
  const spaceAboveKeyboard = windowHeight - keyboardLift

  useEffect(() => {
    if (!active) return undefined
    const applyEvent = (
      event: KeyboardEvent,
      phase: ComposerKeyboardMotion['phase'],
    ) => {
      if (nativeFrame && activeNativeFrame.current !== nativeFrame) return
      const timing = Platform.OS === 'ios' ? 'will' : 'did'
      if (timing === 'will') Keyboard.scheduleLayoutAnimation(event)
      // Android's completed event can combine dimensions from two orientations.
      // Once native inset animation has settled, its height owns both the
      // composer position and reading clearance. Hide events still win over
      // a cancelled native close that incorrectly finishes OPEN.
      const nativeHeight = phase === 'show' && nativeFrame?.state.value === KeyboardState.OPEN
        ? nativeFrame.height.value : 0
      const nextHeight = phase === 'hide' ? 0 : nativeHeight > 0 ? nativeHeight : event.endCoordinates.height
      setKeyboardMotion(normalizeComposerKeyboardMotion(event, phase, timing))
      applyKeyboardHeight(nextHeight)
    }

    const subscriptions = Platform.OS === 'ios'
      ? [
        Keyboard.addListener('keyboardWillShow', (event) =>
          applyEvent(event, 'show')
        ),
        Keyboard.addListener('keyboardWillHide', (event) =>
          applyEvent(event, 'hide')
        ),
        Keyboard.addListener('keyboardWillChangeFrame', (event) =>
          applyEvent(
            event,
            event.endCoordinates.height > 0 ? 'show' : 'hide',
          )
        ),
      ]
      : [
        Keyboard.addListener('keyboardDidShow', (event) =>
          applyEvent(event, 'show')
        ),
        Keyboard.addListener('keyboardDidHide', (event) =>
          applyEvent(event, 'hide')
        ),
      ]
    return () => {
      for (const subscription of subscriptions) subscription.remove()
    }
  }, [active, applyKeyboardHeight, nativeFrame])

  const motion = useMemo(() => ({ ...keyboardMotion, nativeFrame }), [keyboardMotion, nativeFrame])

  return {
    // Completed Android events can retain the old screenY after rotation.
    compactKeyboardEditing: Platform.OS === 'android'
      ? keyboardLift > 0 && spaceAboveKeyboard > 0 && spaceAboveKeyboard < 240
      : undefined,
    composerBottomInset: composerLayout.bottomInset,
    composerLayout,
    keyboardLift,
    keyboardMotion: motion,
    keyboardVisible,
    setComposerFocused,
    setComposerHeight,
  }
}
