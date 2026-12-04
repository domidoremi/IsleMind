import { useLocalSearchParams } from 'expo-router'
import { createLazyComponent } from '@/utils/lazyLoad'
import type { SettingsControlPanel } from '@/presentation/features/settings/settingsControlNavigation'
import { UnavailableRouteScreen } from '@/presentation/app-shell/UnavailableRouteScreen'
const Content = createLazyComponent(() => import('@/components/settings/SystemSettingsPanelContent').then(module => ({ default: module.SystemSettingsPanelContent })))
const panels = ['appearance', 'data', 'advanced', 'diagnostics', 'governance', 'updates', 'danger']
export default function SystemSettingsScreen() {
  const { panel } = useLocalSearchParams<{ panel: string }>()
  if (!panels.includes(panel)) return <UnavailableRouteScreen destination="settings" />
  return <Content key={panel} panel={panel as SettingsControlPanel} />
}
