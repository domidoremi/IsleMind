import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'

import type { useAppTheme } from '@/hooks/useAppTheme'
import type { CanonicalThemeId } from '@/types/settingsContracts'

type ChatThemeColors = ReturnType<typeof useAppTheme>['colors']

export interface ChatActiveThemeExperienceProps {
  /** Canonical family shared by settings, tokens, and presentation. */
  themeId: CanonicalThemeId
  colors: ChatThemeColors
  compactViewport: boolean
  documentMetadata: string
  documentTitle: string
  chrome: ReactNode
  status: ReactNode
  messageList: ReactNode
  controls: ReactNode
  composer: ReactNode
}

export function ChatActiveThemeExperience({ themeId, chrome, status, messageList, controls, composer }: ChatActiveThemeExperienceProps) {
  // Materials may change; retained messages, reader state and the live input
  // keep the same hosts, including when this route sits behind Settings.
  return <View testID={`chat-active-experience-${themeId}`} style={styles.root}>
    {chrome}
    <View pointerEvents="box-none" style={styles.statusLayer}>{status}</View>
    <View testID="chat-active-canvas" style={[styles.canvas, { marginHorizontal: themeId === 'liquid-glass' ? 4 : 0 }]}>
      {messageList}
    </View>
    {controls}
    <View pointerEvents="box-none" style={styles.composerLayer}>{composer}</View>
  </View>
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0 },
  canvas: { flex: 1, minHeight: 0, minWidth: 0, overflow: 'hidden' },
  statusLayer: { ...StyleSheet.absoluteFill, zIndex: 3 },
  composerLayer: { ...StyleSheet.absoluteFill, zIndex: 2 },
})
