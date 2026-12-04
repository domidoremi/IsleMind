import { useLocalSearchParams } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { UnavailableRouteScreen } from '@/presentation/app-shell/UnavailableRouteScreen'
import { SettingsNavigationContent } from '@/components/settings/SettingsNavigationContent'
import { SettingsPageShell } from '@/components/settings/SettingsPageShell'
import { SETTINGS_CATEGORIES, type SettingsCategory } from '@/presentation/features/settings/settingsRegistry'
export default function SettingsCategoryScreen() {
  const { category } = useLocalSearchParams<{ category: string }>()
  const { t } = useTranslation()
  const valid = SETTINGS_CATEGORIES.includes(category as SettingsCategory)
  if (!valid) return <UnavailableRouteScreen destination="settings" />
  return <SettingsPageShell title={t(`settingsWorkspace.categories.${category}`)} scrollable={false}>
    <SettingsNavigationContent category={category as SettingsCategory} />
  </SettingsPageShell>
}
