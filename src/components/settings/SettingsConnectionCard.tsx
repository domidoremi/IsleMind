import { View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { SettingsNavigationRow } from './SettingsNavigationRow'

export function SettingsConnectionCard({ name, model, hasConnections, onOpen }: {
  name?: string
  model?: string
  hasConnections: boolean
  onOpen: () => void
}) {
  const { t } = useTranslation()
  return <View testID="settings-connection-card">
    <SettingsNavigationRow id="settings-entry-providers" workspace last icon={hasConnections ? 'model' : 'add'}
      title={t(hasConnections ? 'settings.providerManagement' : 'settingsUx.addConnection')}
      status={name ? [name, model].filter(Boolean).join(' · ') : undefined} onPress={onOpen} />
  </View>
}
