import { useCallback, useEffect, useRef, useState } from 'react'
import { useFocusEffect } from 'expo-router'
import {
  Keyboard, Platform, TextInput,
  type KeyboardEvent, type LayoutChangeEvent, type NativeScrollEvent,
  type NativeSyntheticEvent, type ScrollView, type View,
} from 'react-native'
import { resolveFocusedInputScroll, resolveKeyboardViewportInset } from './keyboardScrollViewport'

export function useKeyboardScrollViewport(routeKey: string) {
  const frameRef = useRef<View>(null)
  const scrollRef = useRef<ScrollView>(null)
  const scrollOwner = useRef<ScrollView | null>(null)
  const active = useRef(false)
  const ownsFocus = useRef(false)
  const keyboardTop = useRef<number | null>(null)
  const scrollHeight = useRef(0)
  const offset = useRef(0)
  const beforeKeyboardOffset = useRef<number | null>(null)
  const restoreOffset = useRef<number | null>(null)
  const userScrolled = useRef(false)
  const generation = useRef(0)
  const pendingFrame = useRef<number | null>(null)
  const [bottomInset, setBottomInset] = useState(0)
  const [visibleHeight, setVisibleHeight] = useState(0)
  const [keyboardVisible, setKeyboardVisible] = useState(false)

  const bindScrollViewport = useCallback(() => {
    const scroll = scrollRef.current
    if (scroll && scroll !== scrollOwner.current) {
      // A keyed page can replace its ScrollView while the keyboard is hiding.
      // Retain offsets across refocus, but never restore them into a new view.
      if (scrollOwner.current) {
        scrollHeight.current = 0
        offset.current = 0
        beforeKeyboardOffset.current = null
        restoreOffset.current = null
        userScrolled.current = false
      }
      scrollOwner.current = scroll
    }
    return scroll
  }, [])

  const cancelMeasurement = useCallback(() => {
    generation.current += 1
    if (pendingFrame.current !== null) cancelAnimationFrame(pendingFrame.current)
    pendingFrame.current = null
  }, [])

  const measureViewport = useCallback(() => {
    if (Platform.OS !== 'android' || !active.current) return
    const scroll = bindScrollViewport()
    cancelMeasurement()
    const epoch = generation.current
    pendingFrame.current = requestAnimationFrame(() => {
      pendingFrame.current = null
      // This parent never shrinks with the inset, so overlap cannot feed back.
      frameRef.current?.measureInWindow((_x, top, _width, height) => {
        if (!active.current || generation.current !== epoch || scroll !== scrollRef.current || height <= 0) return
        const inset = resolveKeyboardViewportInset({ top, height }, keyboardTop.current)
        const available = Math.max(0, height - inset)
        setBottomInset(current => Math.abs(current - inset) < 0.5 ? current : inset)
        setVisibleHeight(current => Math.abs(current - available) < 0.5 ? current : available)
        // Wait for the native scroll viewport to resize before asking it to scroll.
        if (Math.abs(scrollHeight.current - available) > 1) return
        if (keyboardTop.current === null) {
          if (restoreOffset.current !== null) {
            const restored = restoreOffset.current
            restoreOffset.current = null
            offset.current = restored
            scroll?.scrollTo({ y: restored, animated: false })
          }
          return
        }
        if (!ownsFocus.current || available <= 0) return
        const input = TextInput.State.currentlyFocusedInput()
        input?.measureInWindow((_inputX, inputTop, _inputWidth, inputHeight) => {
          if (!active.current || generation.current !== epoch || !ownsFocus.current
            || scroll !== scrollRef.current || input !== TextInput.State.currentlyFocusedInput() || keyboardTop.current === null) return
          const next = resolveFocusedInputScroll({
            viewport: { top, height: available },
            input: { top: inputTop, height: inputHeight },
            offset: offset.current,
          })
          if (Math.abs(next - offset.current) < 1) return
          offset.current = next
          scroll?.scrollTo({ y: next, animated: false })
        })
      })
    })
  }, [bindScrollViewport, cancelMeasurement])

  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'android') return
    active.current = true
    const show = (event: Pick<KeyboardEvent, 'endCoordinates'>) => {
      if (event.endCoordinates.height <= 0 || !Number.isFinite(event.endCoordinates.screenY)) return
      bindScrollViewport()
      if (keyboardTop.current === null) {
        beforeKeyboardOffset.current = offset.current
        userScrolled.current = false
      }
      restoreOffset.current = null
      keyboardTop.current = event.endCoordinates.screenY
      setKeyboardVisible(true)
      measureViewport()
    }
    const hide = () => {
      bindScrollViewport()
      if (keyboardTop.current === null) return
      // Restore automatic reveal only; never undo the user's deliberate scroll.
      restoreOffset.current = userScrolled.current ? null : beforeKeyboardOffset.current
      beforeKeyboardOffset.current = null
      keyboardTop.current = null
      setKeyboardVisible(false)
      measureViewport()
    }
    const subscriptions = [
      Keyboard.addListener('keyboardDidShow', show),
      Keyboard.addListener('keyboardDidHide', hide),
    ]
    const metrics = Keyboard.metrics()
    if (metrics) show({ endCoordinates: metrics })
    else measureViewport()
    return () => {
      active.current = false
      ownsFocus.current = false
      keyboardTop.current = null
      beforeKeyboardOffset.current = null
      restoreOffset.current = null
      cancelMeasurement()
      for (const subscription of subscriptions) subscription.remove()
      setBottomInset(0)
      setVisibleHeight(0)
      setKeyboardVisible(false)
    }
  }, [routeKey, bindScrollViewport, cancelMeasurement, measureViewport]))

  const onInputFocus = useCallback(() => {
    ownsFocus.current = true
    measureViewport()
  }, [measureViewport])
  const onInputBlur = useCallback(() => {
    ownsFocus.current = false
    // A pending keyboard-hide measurement still owns the viewport.
  }, [])
  const onInputLayout = useCallback(() => {
    if (ownsFocus.current && keyboardTop.current !== null) measureViewport()
  }, [measureViewport])
  const onScrollLayout = useCallback((event: LayoutChangeEvent) => {
    bindScrollViewport()
    scrollHeight.current = event.nativeEvent.layout.height
    measureViewport()
  }, [bindScrollViewport, measureViewport])
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    bindScrollViewport()
    offset.current = Math.max(0, event.nativeEvent.contentOffset.y)
  }, [bindScrollViewport])
  const onScrollBeginDrag = useCallback(() => { bindScrollViewport(); userScrolled.current = true }, [bindScrollViewport])

  return {
    frameRef, scrollRef, bottomInset, visibleHeight, keyboardVisible,
    onFrameLayout: measureViewport, onScrollLayout, onScroll, onScrollBeginDrag,
    onInputFocus, onInputBlur, onInputLayout,
  }
}

/** Measures the full native frame before its content is cropped above an overlay keyboard. */
export function useKeyboardViewportInset() {
  const frameRef = useRef<View>(null)
  const active = useRef(false)
  const keyboardTop = useRef<number | null>(null)
  const generation = useRef(0)
  const pendingFrame = useRef<number | null>(null)
  const [viewport, setViewport] = useState<{ bottomInset: number; visibleHeight: number | null }>({ bottomInset: 0, visibleHeight: null })

  const cancelMeasurement = useCallback(() => {
    generation.current += 1
    if (pendingFrame.current !== null) cancelAnimationFrame(pendingFrame.current)
    pendingFrame.current = null
  }, [])

  const measureViewport = useCallback(() => {
    if (Platform.OS !== 'android' || !active.current) return
    cancelMeasurement()
    const epoch = generation.current
    pendingFrame.current = requestAnimationFrame(() => {
      pendingFrame.current = null
      const frame = frameRef.current
      frame?.measureInWindow((_x, top, _width, height) => {
        if (!active.current || generation.current !== epoch || frame !== frameRef.current
          || !Number.isFinite(top) || !Number.isFinite(height) || height <= 0) return
        const inset = resolveKeyboardViewportInset({ top, height }, keyboardTop.current)
        const available = Math.max(0, height - inset)
        setViewport(current => Math.abs(current.bottomInset - inset) < 0.5
          && current.visibleHeight !== null && Math.abs(current.visibleHeight - available) < 0.5
          ? current : { bottomInset: inset, visibleHeight: available })
      })
    })
  }, [cancelMeasurement])

  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'android') return
    active.current = true
    const show = (event: Pick<KeyboardEvent, 'endCoordinates'>) => {
      const { screenY, height } = event.endCoordinates
      if (!Number.isFinite(screenY) || !Number.isFinite(height) || height <= 0) return
      keyboardTop.current = screenY
      measureViewport()
    }
    const hide = () => { keyboardTop.current = null; measureViewport() }
    const subscriptions = [Keyboard.addListener('keyboardDidShow', show), Keyboard.addListener('keyboardDidHide', hide)]
    const metrics = Keyboard.metrics()
    if (metrics) show({ endCoordinates: metrics })
    else measureViewport()
    return () => {
      active.current = false
      keyboardTop.current = null
      cancelMeasurement()
      for (const subscription of subscriptions) subscription.remove()
      setViewport({ bottomInset: 0, visibleHeight: null })
    }
  }, [cancelMeasurement, measureViewport]))

  return { frameRef, ...viewport, onFrameLayout: measureViewport }
}
