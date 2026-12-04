import { useState, type ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { AppIcon } from '@/components/ui/AppIcon'
import { IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'

/** Optional information stays behind an explicit disclosure; urgent notices do not. */
export function AgentSection({ title, summary, children, collapsedFeedback, testID }: { title: string; summary?: string; children: ReactNode; collapsedFeedback?: ReactNode; testID: string }) {
  const [open, setOpen] = useState(false)
  const { colors } = useAppTheme()
  const collapsedSummary = !open ? summary : undefined
  return <View style={{ gap: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.ui.section.divider }}>
    <IslePressable testID={`${testID}-toggle`} accessibilityRole="button" accessibilityLabel={title} accessibilityValue={{ text: collapsedSummary ?? '' }}
      accessibilityState={{ expanded: open }} onPress={() => setOpen(value => !value)}
      style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={[colors.design!.semantic.typography.label, { color: colors.textSecondary }]}>{title}</Text>
        {collapsedSummary ? <Text style={[colors.design!.semantic.typography.caption, { color: colors.textSecondary }]}>{collapsedSummary}</Text> : null}
      </View>
      <AppIcon name={open ? 'collapse' : 'back-next'} size={18} color={colors.textSecondary} />
    </IslePressable>
    {open ? <View testID={testID} style={{ gap: 16 }}>{children}</View> : collapsedFeedback}
  </View>
}
