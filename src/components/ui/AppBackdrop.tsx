import { Platform, Pressable, View, type StyleProp, type ViewStyle } from 'react-native'

/** Pointer dismissal complements an explicit close/cancel control in the dialog. */
export function AppBackdrop({ onPress, disabled = false, style, testID }: {
  onPress: () => void
  disabled?: boolean
  style?: StyleProp<ViewStyle>
  testID?: string
}) {
  if (Platform.OS === 'web') {
    // RN Web forwards click without adding a tab stop. It runs after the
    // browser's pointer focus change, so dismissing a tap can restore focus.
    const webPointer = { onClick: disabled ? undefined : onPress }
    return <View aria-hidden testID={testID} style={style} {...webPointer} />
  }
  return <Pressable accessible={false} accessibilityRole="none" importantForAccessibility="no-hide-descendants"
    disabled={disabled} testID={testID} style={style} onPress={onPress} />
}
