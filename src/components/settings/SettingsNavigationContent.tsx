import { AppNavigationButton } from '@/presentation/app-shell/AppNavigationButton'
import { useAppNavigation } from '@/presentation/app-shell/AppNavigationContext'
import { AnimatedNavigationTrigger } from '@/components/navigation/AnimatedNavigationTrigger'
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Keyboard, Platform, StyleSheet, View } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { Text, type TextInput } from '@/components/ui/AppText'
import { router, type Href } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { IsleButton, IsleSearchField } from '@/components/ui/isle'
import type { AppIconName } from '@/components/ui/AppIcon'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useSettingsStore } from '@/store/settingsStore'
import { buildSettingsIndex, searchSettingsIndex, SETTINGS_DESTINATIONS, type SettingsCategory, type SettingsDestination } from '@/presentation/features/settings/settingsRegistry'
import { SettingsNavigationRow } from './SettingsNavigationRow'
import { useSettingsSearch } from './useSettingsSearch'
import { useWorkspaceLayout } from '@/presentation/layout/useWorkspaceLayout'
import { WORKSPACE_LIST_MAX_WIDTH } from '@/presentation/layout/workspaceLayout'
import { WorkspaceHeader } from '@/presentation/layout/WorkspaceHeader'

const icons: Record<SettingsCategory, AppIconName> = { models: 'bot', knowledge: 'network', tools: 'command', personalization: 'sun', privacy: 'shield', maintenance: 'settings-sliders' }
const entryIcons: Record<string, AppIconName> = { providers: 'model', scenes: 'layers', routing: 'network', generation: 'preferences-sliders', appearance: 'sun', interaction: 'toggle-on', identity: 'bot', mcp: 'mcp-network', skills: 'skills-sparkles', agents: 'reasoning', 'device-capabilities': 'device', workflow: 'workflow', knowledge: 'knowledge', memory: 'memory-brain', context: 'search', usage: 'chart', data: 'layers', governance: 'shield', notifications: 'device', help: 'source', diagnostics: 'health', updates: 'download', danger: 'delete' }
const settingGroups = [
  { id: 'general', entries: ['providers', 'appearance', 'preferences', 'notifications'] },
  { id: 'assistant', entries: ['agents', 'scenes', 'skills', 'mcp', 'device-capabilities', 'knowledge', 'memory', 'context'] },
  { id: 'connections', entries: ['routing', 'usage', 'governance'] },
  { id: 'system', entries: ['data', 'help', 'updates', 'diagnostics', 'danger'] },
]
const destinationsById = new Map(SETTINGS_DESTINATIONS.map(entry => [entry.id, entry]))
let locationSequence = 0
function isConnectionSetup(entry: SettingsDestination, hasConnections: boolean) {
  return entry.id === 'providers' && !hasConnections
}
function openSettingsDestination(entry: SettingsDestination, hasConnections: boolean) {
  Keyboard.dismiss()
  router.push({ pathname: entry.route, params: {
    ...(entry.section ? { section: entry.section, locate: String(++locationSequence) } : {}),
    ...(isConnectionSetup(entry, hasConnections) ? { setup: 'add' } : {}),
    returnTo: 'settings',
  } } as Href)
}
/** Search persistence is isolated from execution settings/store subscribers. */
const SettingsSearch = memo(function SettingsSearch({ children, hasConnections }: { children: ReactNode; hasConnections: boolean }) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const { query, setQuery, failure, retry } = useSettingsSearch()
  const searchRef = useRef<TextInput>(null)
  const [settled, setSettled] = useState(query)
  useEffect(() => { const timer = setTimeout(() => setSettled(query), 120); return () => clearTimeout(timer) }, [query])
  const index = useMemo(() => buildSettingsIndex(key => t(key)), [t, i18n.language])
  const results = useMemo(() => searchSettingsIndex(index, settled), [index, settled])
  const searching = Boolean(settled.trim())
  function clearSearch() {
    setSettled('')
    if (Platform.OS === 'web') searchRef.current?.focus()
  }
  return <View style={{ flex: 1, minHeight: 0, gap: 12 }}>
    <View testID="settings-search-commands" style={{ gap: 8 }}>
      <IsleSearchField inputRef={searchRef} value={query} onChangeText={setQuery} placeholder={t('settings.search')}
        accessibilityLabel={t('settings.search')} clearAccessibilityLabel={t('common.clearSearch')} onClear={clearSearch} />
      {failure ? <View style={{ gap: 8 }}>
      <Text accessibilityRole="alert" style={{ color: colors.ui.tone.danger.foreground }}>{t(failure === 'load' ? 'settingsSubsystem.loadFailed' : 'settingsWorkspace.saveFailed')}</Text>
      <IsleButton compact label={t('common.retry')} onPress={retry} />
      </View> : null}
    </View>
    <View testID="settings-task-view" style={searching ? styles.hidden : styles.flex}
      accessibilityElementsHidden={searching} importantForAccessibility={searching ? 'no-hide-descendants' : 'auto'}>
      {children}
    </View>
    {searching ? <ScrollView testID="settings-search-results" keyboardShouldPersistTaps="handled" contentContainerStyle={styles.searchResults}>
      <Text accessibilityLiveRegion="polite" style={[colors.design!.semantic.typography.caption, { color: colors.textSecondary }]}>
        {t(results.length === 1 ? 'taskWorkspace.settings.resultCountOne' : results.length ? 'taskWorkspace.settings.resultCount' : 'settings.controlSearchEmpty', { count: results.length })}
      </Text>
      {results.map(entry => {
        const setup = isConnectionSetup(entry, hasConnections)
        return <SettingsNavigationRow key={entry.id} id={`settings-result-${entry.id}`} title={setup ? t('settingsUx.addConnection') : entry.title}
          status={t(`settingsWorkspace.categories.${entry.category}`)} icon={setup ? 'add' : entryIcons[entry.id] ?? icons[entry.category]}
          workspace last onPress={() => openSettingsDestination(entry, hasConnections)} />
      })}
    </ScrollView> : null}
  </View>
})

export const SettingsNavigationContent = memo(function SettingsNavigationContent({ category, shellNavigation = false, onHome }: { category?: SettingsCategory; shellNavigation?: boolean; onHome?: () => void }) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const layout = useWorkspaceLayout()
  const appNavigation = useAppNavigation()
  const type = colors.design!.semantic.typography
  const hasConnections = useSettingsStore(state => state.providers.length > 0)
  const defaultProvider = useSettingsStore(state => state.providers.find(provider => provider.enabled && provider.id === state.settings.defaultProvider))
  const preferred = useSettingsStore(state => state.settings.lastPreferredModel)
  const preferredModel = defaultProvider && preferred?.providerId === defaultProvider.id ? preferred.model : undefined
  const language = useSettingsStore(state => state.settings.language)
  const summaries: Record<string, string | undefined> = {
    appearance: ({ 'zh-CN': '简体中文', en: 'English', ja: '日本語' }[language] ?? language),
    providers: defaultProvider ? [defaultProvider.name, preferredModel].filter(Boolean).join(' · ') : undefined,
  }
  const row = (entry: SettingsDestination, last: boolean) => {
    const setup = isConnectionSetup(entry, hasConnections)
    return <SettingsNavigationRow key={entry.id} id={`settings-entry-${entry.id}`} last={last} workspace
      title={t(setup ? 'settingsUx.addConnection' : entry.id === 'appearance' ? 'settings.appearance' : entry.titleKey)}
      status={summaries[entry.id]} icon={setup ? 'add' : entryIcons[entry.id] ?? icons[entry.category]}
      onPress={() => openSettingsDestination(entry, hasConnections)} />
  }
  const renderRows = (entries: readonly SettingsDestination[]) => entries.map((entry, index) => row(entry, index === entries.length - 1))
  const leading = appNavigation ? <AppNavigationButton /> : !shellNavigation ? <AnimatedNavigationTrigger variant="iconButton" label={t('common.backToChat')}
    size="md" glyph="back" onNavigate={onHome ?? (() => router.replace('/'))} color={colors.text} /> : undefined
  return <View testID="settings-workspace" style={[styles.workspace, { paddingHorizontal: layout.gutter }]}>
      {!category ? <WorkspaceHeader compact title={t('settings.title')} leading={leading} /> : null}
      <SettingsSearch hasConnections={hasConnections}>
        <ScrollView testID="settings-task-scroll" keyboardShouldPersistTaps="handled" contentContainerStyle={styles.groups}>
          {category ? renderRows(SETTINGS_DESTINATIONS.filter(entry => entry.category === category && !entry.fieldOnly))
            : settingGroups.map(group => <View key={group.id} testID={`settings-group-${group.id}`} style={styles.group}>
              <Text accessibilityRole="header" style={[type.caption, styles.groupTitle, { color: colors.textSecondary }]}>
                {t(`settingsUx.sections.${group.id}`)}
              </Text>
              {renderRows(group.entries.map(id => destinationsById.get(id)!))}
            </View>
          )}
        </ScrollView>
      </SettingsSearch>
  </View>
})

const styles = StyleSheet.create({
  workspace: { flex: 1, minHeight: 0, minWidth: 0, width: '100%', maxWidth: WORKSPACE_LIST_MAX_WIDTH, alignSelf: 'center', paddingTop: 8, gap: 8 },
  flex: { flex: 1, minHeight: 0 },
  hidden: { display: 'none' },
  groups: { paddingTop: 6, paddingBottom: 32, gap: 20 },
  group: { minWidth: 0, width: '100%' },
  groupTitle: { paddingHorizontal: 8, paddingBottom: 4, fontWeight: '600' },
  searchResults: { gap: 8, paddingBottom: 40 },
})
