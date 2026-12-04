import type { ReactNode } from 'react'
import { View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { IsleChip } from '@/components/ui/isle'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useAppTheme } from '@/hooks/useAppTheme'
import { FeedbackGlyph } from '@/components/ui/FeedbackGlyph'
import type { AgentTone } from './agentRunPresentation'

/** The shared theme surface carries content; the chip carries actual state. */
export function AgentNotice({ tone, label, title, body, alert = false, pending = false, children, testID }: {
  tone: AgentTone; label: string; title?: string; body?: string; alert?: boolean; pending?: boolean; children?: ReactNode; testID?: string
}) {
  const { colors } = useAppTheme()
  return <WorkspaceSurface role={alert ? 'reading' : 'task'} style={{ gap: 12 }}>
    <View testID={testID} accessibilityRole={alert ? 'alert' : 'summary'} accessibilityState={{ busy: pending }} style={{ gap: 10 }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <IsleChip tone={tone}>{label}</IsleChip>
        {pending ? <FeedbackGlyph phase="pending" label={label} /> : null}
      </View>
      {title ? <Text accessibilityRole="header" style={[colors.design!.semantic.typography.title, { color: colors.text }]}>{title}</Text> : null}
      {body ? <Text style={[colors.design!.semantic.typography.body, { color: colors.textSecondary }]}>{body}</Text> : null}
    </View>
    {children}
  </WorkspaceSurface>
}
