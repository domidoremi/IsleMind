import { Platform } from 'react-native'
import { useAnimatedKeyboard, type AnimatedKeyboardInfo } from 'react-native-reanimated'

function useAndroidKeyboardFrame(): AnimatedKeyboardInfo {
  // Reanimated detects the installed edge-to-edge root and preserves its
  // system-bar ownership. Explicit translucent options conflict with that mode.
  return useAnimatedKeyboard()
}

function useLegacyKeyboardFrame(): undefined {
  return undefined
}

// Android 11 introduced native IME inset animation. Older versions retain the
// settled Keyboard events; subscribing there would require resize-mode changes.
export const useComposerKeyboardFrame: () => AnimatedKeyboardInfo | undefined =
  Number(Platform.Version) >= 30 ? useAndroidKeyboardFrame : useLegacyKeyboardFrame
