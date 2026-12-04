import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { useAppTheme } from '@/hooks/useAppTheme'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { IslePressable } from '@/components/ui/isle'
import { AppIcon } from '@/components/ui/AppIcon'

/** Capability text and actions keep their own full-width rows on small screens. */
export function SettingsCapabilityCard({ title, description, metadata, children, selected, testID, descriptionLines }: {
  title: string; description?: string; metadata?: ReactNode; children?: ReactNode
  selected?: boolean; testID?: string; descriptionLines?: number
}) {
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  return <WorkspaceSurface role="task" selected={selected} testID={testID} style={{ gap: 12 }}>
    {metadata ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>{metadata}</View> : null}
    <Text accessibilityRole="header" style={[typography.title, { color: colors.text }]}>{title}</Text>
    {description ? <Text numberOfLines={descriptionLines} style={[typography.body, { color: colors.textSecondary }]}>{description}</Text> : null}
    {children}
  </WorkspaceSurface>
}

export function SettingsCapabilityActions({ primary, children }: { primary: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  return <View style={{ gap: 12 }}>
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
      {primary}
      <IslePressable accessibilityRole="button" accessibilityLabel={t('capabilityExperience.moreActions')}
        accessibilityState={{ expanded: open }} onPress={() => setOpen(value => !value)}
        style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Text style={[colors.design!.semantic.typography.label, { color: colors.textSecondary }]}>{t('capabilityExperience.moreActions')}</Text>
        <AppIcon name={open ? 'collapse' : 'back-next'} size={16} color={colors.textSecondary} />
      </IslePressable>
    </View>
    {open ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>{children}</View> : null}
  </View>
}
