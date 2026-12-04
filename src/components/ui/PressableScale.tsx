import { useEffect, useState, type Ref } from 'react'
import { Platform, Pressable, type PressableProps, type View } from 'react-native'
import * as Haptics from 'expo-haptics'
import Animated, { cancelAnimation, Easing, useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated'
import { useSettingsStore } from '@/store/settingsStore'
import { useMotionPreference } from '@/hooks/useMotionPreference'

interface PressableScaleProps extends PressableProps {
  ref?: Ref<View>
  children?: PressableProps['children']
  scaleTo?: number
  haptic?: boolean
  interactionProfile?: PressableInteractionProfile
  pressedOpacity?: number
  hoverScaleTo?: number
  hoverOpacity?: number
  focusScaleTo?: number
  focusOpacity?: number
  disabledOpacity?: number
}

export type PressableInteractionProfile = 'default' | 'precision' | 'organic' | 'material' | 'fluid'

interface PressableInteractionTokens {
  scaleTo: number
  pressedOpacity: number
  hoverScaleTo: number
  hoverOpacity: number
  focusScaleTo: number
  focusOpacity: number
  disabledOpacity: number
  pressInDuration: number
  pressOutDuration: number
  hoverDuration: number
  focusDuration: number
}

const PRESSABLE_INTERACTION_TOKENS: Record<PressableInteractionProfile, PressableInteractionTokens> = {
  default: {
    scaleTo: 0.982,
    pressedOpacity: 0.96,
    hoverScaleTo: 1,
    hoverOpacity: 1,
    focusScaleTo: 1,
    focusOpacity: 1,
    disabledOpacity: 0.56,
    pressInDuration: 64,
    pressOutDuration: 96,
    hoverDuration: 96,
    focusDuration: 96,
  },
  precision: {
    scaleTo: 0.988,
    pressedOpacity: 0.92,
    hoverScaleTo: 1.004,
    hoverOpacity: 0.98,
    focusScaleTo: 1,
    focusOpacity: 1,
    disabledOpacity: 0.48,
    pressInDuration: 72,
    pressOutDuration: 88,
    hoverDuration: 80,
    focusDuration: 80,
  },
  organic: {
    scaleTo: 0.992,
    pressedOpacity: 0.98,
    hoverScaleTo: 1.008,
    hoverOpacity: 1,
    focusScaleTo: 1,
    focusOpacity: 1,
    disabledOpacity: 0.58,
    pressInDuration: 96,
    pressOutDuration: 240,
    hoverDuration: 180,
    focusDuration: 260,
  },
  material: {
    scaleTo: 0.998,
    pressedOpacity: 0.82,
    hoverScaleTo: 1,
    hoverOpacity: 0.9,
    focusScaleTo: 1,
    focusOpacity: 0.88,
    disabledOpacity: 0.38,
    pressInDuration: 80,
    pressOutDuration: 160,
    hoverDuration: 100,
    focusDuration: 100,
  },
  fluid: {
    scaleTo: 0.968,
    pressedOpacity: 0.98,
    hoverScaleTo: 1.012,
    hoverOpacity: 1,
    focusScaleTo: 1.006,
    focusOpacity: 1,
    disabledOpacity: 0.5,
    pressInDuration: 140,
    pressOutDuration: 220,
    hoverDuration: 180,
    focusDuration: 160,
  },
}

const AnimatedPressable = Animated.createAnimatedComponent(Pressable)

export function PressableScale({
  children,
  scaleTo,
  haptic = false,
  interactionProfile = 'default',
  pressedOpacity,
  hoverScaleTo,
  hoverOpacity,
  focusScaleTo,
  focusOpacity,
  disabledOpacity,
  onPress,
  onPressIn,
  onPressOut,
  onHoverIn,
  onHoverOut,
  onFocus,
  onBlur,
  style,
  ...props
}: PressableScaleProps) {
  const hapticsEnabled = useSettingsStore((state) => state.settings.hapticsEnabled)
  const motion = useMotionPreference(true)
  const profile = PRESSABLE_INTERACTION_TOKENS[interactionProfile]
  const resolvedScaleTo = scaleTo ?? profile.scaleTo
  const resolvedPressedOpacity = pressedOpacity ?? profile.pressedOpacity
  const resolvedHoverScaleTo = hoverScaleTo ?? profile.hoverScaleTo
  const resolvedHoverOpacity = hoverOpacity ?? profile.hoverOpacity
  const resolvedFocusScaleTo = focusScaleTo ?? profile.focusScaleTo
  const resolvedFocusOpacity = focusOpacity ?? profile.focusOpacity
  const resolvedDisabledOpacity = disabledOpacity ?? profile.disabledOpacity
  const disabled = !!props.disabled
  const [pressed, setPressedStyle] = useState(false)
  // Android retains enabled=false when a transient accessibility disabled flag is omitted.
  const accessibilityState = {
    ...props.accessibilityState,
    disabled: props.disabled ?? props.accessibilityState?.disabled ?? false,
  }
  const pressProgress = useSharedValue(0)
  const hoverProgress = useSharedValue(0)
  const focusProgress = useSharedValue(0)
  useEffect(() => () => {
    // Navigation can unmount a pressed control before its release animation ends.
    cancelAnimation(pressProgress)
    cancelAnimation(hoverProgress)
    cancelAnimation(focusProgress)
  }, [pressProgress, hoverProgress, focusProgress])
  useEffect(() => {
    if (disabled) setPressedStyle(false)
    if (!disabled && motion === 'full') return
    // A loading/disabled transition or OS preference change can interrupt a
    // press before onPressOut arrives. Never leave a recycled control depressed.
    for (const progress of [pressProgress, hoverProgress, focusProgress]) {
      cancelAnimation(progress)
      progress.value = 0
    }
  }, [disabled, motion, pressProgress, hoverProgress, focusProgress])
  const animatedStyle = useAnimatedStyle(() => {
    const transformEnabled = motion === 'full'
    const hoverScale = transformEnabled ? 1 + (resolvedHoverScaleTo - 1) * hoverProgress.value : 1
    const focusScale = transformEnabled ? 1 + (resolvedFocusScaleTo - 1) * focusProgress.value : 1
    // A held press reaches its own target even when hover/focus would enlarge
    // the control. Releasing blends back into those still-active states.
    const scale = transformEnabled
      ? hoverScale * focusScale * (1 - pressProgress.value) + resolvedScaleTo * pressProgress.value
      : 1
    const interactionOpacity = motion === 'none'
      ? 1
      : Math.min(
          1 - (1 - resolvedPressedOpacity) * pressProgress.value,
          1 - (1 - resolvedHoverOpacity) * hoverProgress.value,
          1 - (1 - resolvedFocusOpacity) * focusProgress.value,
        )
    return {
      transform: [{ scale }],
      opacity: disabled ? resolvedDisabledOpacity : interactionOpacity,
    }
  }, [
    disabled,
    motion,
    resolvedDisabledOpacity,
    resolvedFocusOpacity,
    resolvedFocusScaleTo,
    resolvedHoverOpacity,
    resolvedHoverScaleTo,
    resolvedPressedOpacity,
    resolvedScaleTo,
  ])

  function interactionEasing() {
    if (interactionProfile === 'organic') return Easing.inOut(Easing.sin)
    if (interactionProfile === 'material') return Easing.bezier(0.2, 0, 0, 1)
    if (interactionProfile === 'fluid') return Easing.out(Easing.quad)
    return Easing.out(Easing.cubic)
  }

  function feedbackTransition(active: boolean, duration: number) {
    if (motion === 'none') return 0
    if (motion === 'reduced') return withTiming(active ? 1 : 0, { duration: 1 })
    if (interactionProfile === 'fluid' && !active) {
      return withSpring(0, {
        damping: 18,
        stiffness: 240,
        mass: 0.55,
        overshootClamping: true,
      })
    }
    return withTiming(active ? 1 : 0, {
      duration,
      easing: interactionEasing(),
    })
  }

  function setPressed(pressed: boolean) {
    if (disabled) return
    if (typeof style === 'function') setPressedStyle(pressed)
    pressProgress.value = feedbackTransition(pressed, pressed ? profile.pressInDuration : profile.pressOutDuration)
  }

  function setHovered(hovered: boolean) {
    if (disabled) return
    hoverProgress.value = feedbackTransition(hovered, profile.hoverDuration)
  }

  function setFocused(focused: boolean) {
    if (disabled) return
    focusProgress.value = feedbackTransition(focused, profile.focusDuration)
  }
  // Reanimated's Web wrapper filters a function-valued style before RN Web's
  // Pressable can evaluate it. Resolve it here so menu rows keep their geometry.
  const pressableStyle = [typeof style === 'function' ? style({ pressed: !disabled && pressed }) : style, animatedStyle]

  return (
    <AnimatedPressable
      accessibilityRole="button"
      {...props}
      accessibilityState={accessibilityState}
      // RN Web accepts ARIA state props, but does not expand accessibilityState.
      {...(Platform.OS === 'web' ? {
        'aria-busy': props['aria-busy'] ?? accessibilityState?.busy,
        'aria-checked': props['aria-checked'] ?? accessibilityState?.checked,
        'aria-expanded': props['aria-expanded'] ?? accessibilityState?.expanded,
        'aria-selected': props['aria-selected'] ?? accessibilityState?.selected,
      } : {})}
      onPressIn={(event) => {
        if (disabled) return
        setPressed(true)
        onPressIn?.(event)
      }}
      onPressOut={(event) => {
        if (disabled) return
        setPressed(false)
        onPressOut?.(event)
      }}
      onHoverIn={(event) => {
        if (disabled) return
        setHovered(true)
        onHoverIn?.(event)
      }}
      onHoverOut={(event) => {
        if (disabled) return
        setHovered(false)
        onHoverOut?.(event)
      }}
      onFocus={(event) => {
        setFocused(true)
        onFocus?.(event)
      }}
      onBlur={(event) => {
        setFocused(false)
        onBlur?.(event)
      }}
      onPress={(event) => {
        if (disabled) return
        if (haptic && hapticsEnabled) {
          void Haptics.selectionAsync()
        }
        onPress?.(event)
      }}
      style={pressableStyle}
    >
      {children}
    </AnimatedPressable>
  )
}
