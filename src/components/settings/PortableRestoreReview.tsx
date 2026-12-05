import { useState } from 'react'
import { View, type GestureResponderEvent } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useWebRevealFocus } from '@/hooks/useWebRevealFocus'
import type { PortableBackupCategory, PortableDataRestorePreview } from '@/modules/data-management'

export const PORTABLE_BACKUP_CATEGORY_OPTIONS: readonly { id: PortableBackupCategory; labelKey: string }[] = [
  { id: 'settings', labelKey: 'settings.backupSettings' },
  { id: 'providers', labelKey: 'settings.providers' },
  { id: 'models', labelKey: 'settings.backupModelConfiguration' },
  { id: 'conversations', labelKey: 'settings.backupConversations' },
  { id: 'workspaces', labelKey: 'settings.backupWorkspaces' },
  { id: 'knowledge', labelKey: 'settings.knowledge' },
  { id: 'skills', labelKey: 'settings.skills' },
  { id: 'mcp', labelKey: 'settings.mcp' },
  { id: 'usage', labelKey: 'usage.title' },
  { id: 'documents', labelKey: 'documents.title' },
]

/** Read-only projection of the data owner's plan, never a second restore policy. */
export function PortableRestoreReview({ preview }: { preview: PortableDataRestorePreview }) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const [visibleConflicts, setVisibleConflicts] = useState(0)
  const revealFocus = useWebRevealFocus()
  const body = { color: colors.textSecondary, fontSize: 14, lineHeight: 22 }
  const categoryLabel = (category: PortableBackupCategory) => t(PORTABLE_BACKUP_CATEGORY_OPTIONS.find(option => option.id === category)!.labelKey)
  const selective = preview.selection.mode === 'selective'
  function showMoreConflicts(event: GestureResponderEvent) {
    revealFocus.focusAfterReveal(event, String(visibleConflicts))
    setVisibleConflicts(count => count + 20)
  }
  return <View testID="portable-restore-review" style={{ gap: 16 }}>
    <Text style={body}>{t(selective ? 'maintenanceExperience.restoreSelective' : 'maintenanceExperience.restoreFull')}</Text>
    <View style={{ gap: 12 }}>
      {preview.selectedCategories.map(category => {
        const actions = [...new Set(preview.actions.filter(action => action.category === category).map(action => action.action))]
        return <View key={category} testID={`restore-category-${category}`} style={{ gap: 4 }}>
          <Text style={{ color: colors.text, fontSize: 15, lineHeight: 23, fontWeight: '700' }}>
            {t('maintenanceExperience.restoreCategory', { category: categoryLabel(category), count: preview.counts[category] })}
          </Text>
          {actions.length ? <Text style={body}>{actions.map(action => t(`maintenanceExperience.restoreActions.${action}`)).join(' · ')}</Text> : null}
          {category === 'workspaces' && preview.hasWorkspaceLinkCandidates ? <Text style={body}>{t('maintenanceExperience.restoreWorkspaceLinksMayChange')}</Text> : null}
        </View>
      })}
    </View>
    <Text style={body}>{t(preview.preserveSecureState ? 'settings.restorePreviewCredentialsPreserved' : 'settings.restorePreviewCredentialsReconnect')}</Text>
    {selective && preview.selectedCategories.includes('providers') ? <Text style={body}>{t('maintenanceExperience.restoreProviderConnectionsPreserved')}</Text> : null}
    {selective && preview.selectedCategories.includes('models') ? <Text style={body}>{t('maintenanceExperience.restoreModelConfigurationOnly')}</Text> : null}
    {selective && preview.selectedCategories.includes('settings') ? <Text style={body}>{t('maintenanceExperience.restoreNetworkDestinationsPreserved')}</Text> : null}
    {preview.missingDependencies.length ? <View testID="restore-dependencies" style={{ gap: 6 }}>
      <Text style={[body, { color: colors.ui.tone.warning.foreground }]}>{t('maintenanceExperience.restoreDependencies')}</Text>
      {preview.missingDependencies.map((dependency, index) => <Text selectable key={index} style={body}>{
        dependency.startsWith('conversations→providers') ? t('maintenanceExperience.restoreConversationProvider')
          : dependency.startsWith('models→providers') ? t('maintenanceExperience.restoreModelProvider') : dependency
      }</Text>)}
    </View> : null}
    {preview.conflicts.length ? <View style={{ gap: 8 }}>
      <Text style={body}>{t('maintenanceExperience.restoreConflicts', { count: preview.conflicts.length })}</Text>
      {preview.conflicts.slice(0, visibleConflicts).map((conflict, index) => {
        const label = `${categoryLabel(conflict.category)} · ${conflict.id}`
        const focusTarget = revealFocus.targetId === String(index)
        return <View key={index} {...(focusTarget ? {
          ref: revealFocus.targetRef, role: 'group', accessibilityLabel: label, tabIndex: -1,
        } : {})}>
          <Text selectable style={body}>{label}</Text>
        </View>
      })}
      {visibleConflicts < preview.conflicts.length ? <IsleButton multiline tone="soft"
        label={t('maintenanceExperience.restoreShowConflicts')}
        onPress={showMoreConflicts} /> : null}
    </View> : null}
  </View>
}
