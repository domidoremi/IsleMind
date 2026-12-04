import type { AnimatedKeyboardInfo } from 'react-native-reanimated'

/** Platforms without native inset frames keep the existing keyboard-event motion. */
export function useComposerKeyboardFrame(): AnimatedKeyboardInfo | undefined {
  return undefined
}
