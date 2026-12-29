import { Platform, StyleSheet, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { listDeviceToolCapabilities } from '@/bootstrap/deviceToolCapabilities'
import { Text } from '@/components/ui/AppText'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { Settings } from '@/types/settingsContracts'

export function DeviceToolCapabilities({ settings }: { settings: Settings }) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  const groups = new Map<string, Map<string, string[]>>()
  for (const { name, access } of listDeviceToolCapabilities(settings)) {
    // Both events and reminders open the system calendar. Keep different permission states separate.
    const domain = name.split('.')[1]
    const group = domain === 'reminder' ? 'calendar' : domain
    const rows = groups.get(group) ?? new Map<string, string[]>()
    rows.set(access, [...(rows.get(access) ?? []), t(`deviceCapabilities.${name}`)])
    groups.set(group, rows)
  }
  return <View style={{ gap: 14 }}>
    <Text style={[typography.body, { color: colors.textSecondary }]}>
      {t(Platform.OS === 'android' ? 'deviceCapabilities.scope' : 'deviceCapabilities.androidOnly')}
    </Text>
    {Array.from(groups, ([group, rows]) => <View key={group} testID={`device-tools-${group}`}
      style={{ gap: 6, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.ui.section.divider }}>
      <Text accessibilityRole="header" style={[typography.label, { color: colors.text }]}>{t(`deviceCapabilities.${group}.title`)}</Text>
      {Array.from(rows, ([access, labels]) => <View key={access} accessible
        style={{ flexDirection: 'row', flexWrap: 'wrap', columnGap: 12, rowGap: 2, alignItems: 'baseline' }}>
        <Text style={[typography.body, { color: colors.text, flexGrow: 1, maxWidth: '100%' }]}>{labels.join(' · ')}</Text>
        <Text style={[typography.label, { color: colors.textSecondary, maxWidth: '100%' }]}>{t(`deviceCapabilities.status.${access}`)}</Text>
      </View>)}
      <Text style={[typography.caption, { color: colors.textSecondary }]}>{t(`deviceCapabilities.${group}.hint`)}</Text>
    </View>)}
  </View>
}
