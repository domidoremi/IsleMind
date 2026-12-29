import { StyleSheet, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { AppIcon } from '@/components/ui/AppIcon'
import { ISLE_MIN_TOUCH_TARGET, IsleButton, IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { CHAT_PRESENTATION_CATALOG, type ChatStarterDefinition } from '@/presentation/features/chat/chatPresentationCatalog'
import type { ComposerDraftPresence } from './composerDraftState'

export function ChatEntryTasks({ title, ready, hasProvider, draftPresence, composing = false, showIntroDescription = true, onStarter, onConfigure }: {
  title: string
  ready: boolean
  hasProvider: boolean
  draftPresence: ComposerDraftPresence
  composing?: boolean
  showIntroDescription?: boolean
  onStarter: (starter: ChatStarterDefinition) => void
  onConfigure: () => void
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const semantic = colors.design!.semantic
  if (ready && (composing || draftPresence !== 'empty')) return null

  return <View testID="chat-entry-workspace" style={styles.workspace}>
    <Text testID="chat-entry-title" accessibilityRole="header"
      style={[semantic.typography.headline, styles.center, { color: colors.text }]}>
      {ready ? title : t(hasProvider ? 'chat.noAvailableModels' : 'chat.noProviderConnected')}
    </Text>
    {!ready && showIntroDescription && !composing && draftPresence === 'empty' ? (
      <Text style={[semantic.typography.body, styles.center, { color: colors.textSecondary, maxWidth: 400 }]}>
        {t(hasProvider ? 'chat.syncModelsBeforeChat' : 'settingsUx.startHint')}
      </Text>
    ) : null}
    {ready ? <View testID="chat-entry-task-choices" style={styles.choices}>
      {CHAT_PRESENTATION_CATALOG.starters.map(starter => <IslePressable key={starter.id} testID={`chat-entry-task-${starter.id}`}
        accessibilityRole="button" haptic onPress={() => onStarter(starter)}
        style={[styles.choice, { borderRadius: semantic.radius.medium, borderColor: colors.ui.section.divider }]}>
        <AppIcon name={starter.glyph} size={17} color={colors.ui.icon.accentForeground} />
        <Text style={[semantic.typography.label, { flexShrink: 1, color: colors.text }]}>{t(starter.titleKey)}</Text>
      </IslePressable>)}
    </View> : <IsleButton testID="chat-entry-connection" tone="primary" multiline
      label={t(hasProvider ? 'settings.providerManagement' : 'settingsUx.addConnection')} onPress={onConfigure}
      icon={color => <AppIcon name={hasProvider ? 'model' : 'add'} size={17} color={color} />}
      style={{ alignSelf: 'center' }} />}
  </View>
}

const styles = StyleSheet.create({
  workspace: { minWidth: 0, width: '100%', maxWidth: 640, alignSelf: 'center', alignItems: 'center', gap: 16 },
  center: { textAlign: 'center' },
  choices: { minWidth: 0, flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8 },
  choice: { minHeight: ISLE_MIN_TOUCH_TARGET, maxWidth: '100%', flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderWidth: StyleSheet.hairlineWidth },
})
