import { SettingsTaskWorkspace } from './SettingsTaskWorkspace'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { useSettingsStore } from '@/store/settingsStore'
import { useCallback, useId, useRef } from 'react'
import { useFocusEffect } from 'expo-router'
import { SettingsSection, SettingsSectionContext } from './SettingsSection'
import { useSettingsDraft, useSettingsLifetime } from './SettingsEditBoundary'
import { SettingsHelpButton } from './SettingsHelp'
import { useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { StyleSheet, View, type TextInput } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { MotiView } from 'moti'
import { useTranslation } from 'react-i18next'
import { AppIcon } from '@/components/ui/AppIcon'
import { userFacingErrorDetail } from '@/core'
import { ISLE_MIN_TOUCH_TARGET, IsleButton, IsleChip, IsleField, IsleListItem, IslePressable, IsleToggle, useIsleDialog } from '@/components/ui/isle'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { SettingsCapabilityCard } from './SettingsCapabilityCard'
import { useAppTheme } from '@/hooks/useAppTheme'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { listMcpServersForSettings, refreshMcpManifest, removeMcpServer, upsertMcpServer } from '@/bootstrap/mcpCatalog'
import {
  listMcpRemotePresets,
  McpCatalogConflictError,
  normalizeMcpServerUrl,
  type McpRemotePreset,
} from '@/modules/integrations'
import { createPluginManifestFromMcpServer, validatePluginManifest } from '@/bootstrap/pluginManifest'
import type { McpPromptManifest, McpResourceManifest, McpServerConfig, McpToolManifest } from '@/types/mcpContracts'
import {
  LiquidGlassMcpSettingsExperience,
  MaterialMcpSettingsExperience,
  MinimalMcpSettingsExperience,
  MonetMcpSettingsExperience,
} from '@/components/settings/theme-experiences/McpSettingsExperiences'

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000
type McpConfigurationDraft = { name: string; url: string; editingServer: McpServerConfig | null; activeTask: string | null; visit: object }

function hostFromUrl(value: string): string {
  try {
    return new URL(value).host || value
  } catch {
    return value
  }
}

export function McpSettingsContent() {
  const { colors, canonicalThemeId } = useAppTheme()
  const motion = useMotionPreference(true)
  const { t } = useTranslation()
  const dialog = useIsleDialog()
  const configurationFeedbackKey = useId()
  const { width, fontScale } = useWorkspaceViewport()
  const compact = width / fontScale < 430
  const actionCompact = width / fontScale < 360
  const enabled = useSettingsStore(state => state.settings.mcpEnabled ?? true)
  const updateSettings = useSettingsStore(state => state.updateSettings)
  const [servers, setServers] = useState<McpServerConfig[]>([])
  const [draft, setDraft] = useState<McpConfigurationDraft>(() => ({ name: '', url: '', editingServer: null, activeTask: null, visit: {} }))
  const { name, url, editingServer, activeTask } = draft
  const liveDraft = useRef(draft)
  const urlInput = useRef<TextInput>(null)
  const [draftError, setDraftError] = useState<'mcp.urlRequired' | 'settingsWorkspace.saveFailed'>()
  const [saving, setSaving] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [operationError, setOperationError] = useState<string>()
  const operationLock = useRef(false)
  const saveLock = useRef(false)
  const lifetime = useSettingsLifetime()
  const removalConfirmation = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => removalConfirmation.current?.abort(), [])
  useFocusEffect(useCallback(() => {
    const retire = () => removalConfirmation.current?.abort()
    retire()
    return retire
  }, []))
  const readGeneration = useRef(0)
  const draftServerId = useRef<string | null>(null)
  const { resetScroll } = useContext(SettingsSectionContext)
  const [query, setQuery] = useState('')
  const [selectedServerId, setSelectedServerId] = useState<string | null>(null)
  const [pendingServerId, setPendingServerId] = useState<string | null>(null)
  const [installingPresetId, setInstallingPresetId] = useState<string | null>(null)
  function replaceDraft(next: McpConfigurationDraft) {
    if (next.activeTask !== liveDraft.current.activeTask) next = { ...next, visit: {} }
    if (next.visit !== liveDraft.current.visit) setDraftError(undefined)
    liveDraft.current = next
    setDraft(next)
  }
  const isCurrentDraftVisit = () => liveDraft.current.visit === draft.visit
  function changeDraftField(key: 'name' | 'url', value: string) {
    if (!isCurrentDraftVisit() || liveDraft.current[key] === value) return
    replaceDraft({ ...liveDraft.current, [key]: value })
    if (key === 'url') {
      setDraftError(error => error === 'mcp.urlRequired' && normalizeMcpServerUrl({ id: '', url: value }) ? undefined : error)
    }
  }
  function openDraft(server: McpServerConfig) {
    draftServerId.current = server.id
    setSelectedServerId(null)
    replaceDraft({ editingServer: server, name: server.name, url: server.url, activeTask: 'mcp-add', visit: {} })
  }
  function configureServer(server: McpServerConfig) {
    if (lifetime.current?.signal.aborted || operationLock.current || saveLock.current) return
    openDraft(server)
  }
  const readDirty = () => {
    const current = liveDraft.current
    return current.editingServer ? current.name !== current.editingServer.name || current.url !== current.editingServer.url : Boolean(current.name || current.url)
  }
  const discardDraft = () => {
    draftServerId.current = null
    setSelectedServerId(liveDraft.current.editingServer?.id ?? null)
    replaceDraft({ name: '', url: '', editingServer: null, activeTask: null, visit: {} })
  }
  useSettingsDraft(false, installingPresetId !== null || pendingServerId !== null, () => undefined,
    undefined, undefined, undefined, () => operationLock.current)
  const requestCloseDraft = useSettingsDraft(readDirty(), saving, discardDraft, draft, () => liveDraft.current, readDirty,
    () => saveLock.current || operationLock.current)
  const remotePresets = useMemo(() => listMcpRemotePresets(), [])
  const userServers = useMemo(() => servers.filter((server) => server.id !== 'islemind-builtins'), [servers])
  const hasRemoteServers = userServers.length > 0
  useEffect(() => {
    if (!hasRemoteServers) setQuery('')
  }, [hasRemoteServers])
  const installedPresetIds = useMemo(() => new Set(remotePresets.flatMap((preset) => (
    userServers.some((server) => normalizeMcpServerUrl(server) === preset.url) ? [preset.id] : []
  ))), [remotePresets, userServers])
  const builtInServer = servers.find((server) => server.id === 'islemind-builtins')
  const selectedServer = servers.find((server) => server.id === selectedServerId)
  const search = query.trim().toLocaleLowerCase()
  const visibleServers = userServers.filter(server => [server.name, endpointOrigin(server.url)].some(value => value.toLocaleLowerCase().includes(search)))
  const subtleBorderWidth = colors.ui.monet ? 1 : StyleSheet.hairlineWidth
  const foldoutPanelStyle = {
    borderRadius: Math.min(colors.ui.radius.card, 8),
    padding: compact ? 10 : 11,
    backgroundColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted,
    borderWidth: subtleBorderWidth,
    borderColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.semantic.chrome.border,
  } as const

  useEffect(() => {
    void refresh()
  }, [])

  async function refresh() {
    const signal = lifetime.current?.signal
    if (signal?.aborted) return false
    const generation = ++readGeneration.current
    try {
      const nextServers = await listMcpServersForSettings({ signal })
      if (signal?.aborted || generation !== readGeneration.current) return false
      setServers(nextServers)
      setLoaded(true)
      setLoadFailed(false)
      return true
    } catch {
      if (!signal?.aborted && generation === readGeneration.current) setLoadFailed(true)
      return false
    }
  }

  async function reloadConfiguration() {
    const editingId = liveDraft.current.editingServer?.id
    if (!isCurrentDraftVisit() || operationLock.current || saveLock.current) return
    const reload = () => {
      const signal = lifetime.current?.signal
      if (signal?.aborted || operationLock.current || saveLock.current) return
      operationLock.current = true
      const generation = ++readGeneration.current
      setPendingServerId(editingId ?? selectedServerId ?? 'mcp-reload')
      void (async () => {
        try {
          const current = await listMcpServersForSettings({ signal })
          if (signal?.aborted || generation !== readGeneration.current) return
          setServers(current)
          setLoaded(true)
          setLoadFailed(false)
          setOperationError(undefined)
          const saved = current.find(item => item.id === editingId)
          if (saved) openDraft(saved)
        } catch { if (!signal?.aborted) setLoadFailed(true) }
        finally { operationLock.current = false; if (!signal?.aborted) setPendingServerId(null) }
      })()
    }
    if (activeTask === 'mcp-presets' && !readDirty()) reload()
    else await requestCloseDraft(reload)
  }

  async function addServer() {
    const signal = lifetime.current?.signal
    if (!isCurrentDraftVisit() || signal?.aborted || saveLock.current || operationLock.current) return
    const reviewed = liveDraft.current
    const reviewedServer = reviewed.editingServer
    setOperationError(undefined)
    const endpoint = normalizeMcpServerUrl({ id: '', url: reviewed.url })
    if (!endpoint) {
      setDraftError('mcp.urlRequired')
      urlInput.current?.focus()
      return
    }
    setDraftError(undefined)
    saveLock.current = true
    readGeneration.current += 1
    setSaving(true)
    try {
    const now = Date.now()
    draftServerId.current ??= `mcp-${now}-${Math.random().toString(36).slice(2, 8)}`
    const endpointChanged = reviewedServer && normalizeMcpServerUrl(reviewedServer) !== endpoint
    const server = await upsertMcpServer({
      id: draftServerId.current,
      transport: 'streamable-http',
      enabled: true,
      status: 'disconnected',
      manifestTtlMs: DEFAULT_TTL_MS,
      tools: [],
      resources: [],
      prompts: [],
      approvedToolNames: [],
      createdAt: now,
      ...reviewedServer,
      name: reviewed.name.trim() || hostFromUrl(endpoint),
      url: endpoint,
      ...(endpointChanged ? { status: 'disconnected' as const, tools: [], resources: [], prompts: [], approvedToolNames: [], manifestCachedAt: undefined, manifestExpiresAt: undefined, lastError: undefined } : {}),
      updatedAt: now,
    }, { expectedServer: reviewedServer, signal })
    if (signal?.aborted) return
    setServers(current => [...current.filter(item => item.id !== server.id), server])
    await refresh()
    if (signal?.aborted) return
    const current = liveDraft.current
    if (current.visit !== reviewed.visit) return
    if (current !== reviewed) {
      if (current.editingServer === reviewedServer && current.activeTask === reviewed.activeTask) {
        draftServerId.current = server.id
        replaceDraft({ ...current, editingServer: server })
      }
      return
    }
    discardDraft()
    setSelectedServerId(server.id)
    dialog.toast({ title: t(reviewedServer ? 'settingsWorkspace.saved' : 'mcp.added'), message: endpointChanged ? t('settingsSubsystem.configurationChanged') : server.name, tone: 'mint', replaceKey: configurationFeedbackKey })
    } catch (error) {
      if (signal?.aborted || liveDraft.current.visit !== reviewed.visit) return
      // Catalog conflicts still need a reload even after the draft is closed.
      if (error instanceof McpCatalogConflictError) setOperationError('settingsWorkspace.conflict')
      else setDraftError('settingsWorkspace.saveFailed')
    } finally { saveLock.current = false; if (!signal?.aborted) setSaving(false) }
  }

  async function installPreset(preset: McpRemotePreset) {
    const signal = lifetime.current?.signal
    if (!isCurrentDraftVisit() || signal?.aborted || operationLock.current || saveLock.current || installedPresetIds.has(preset.id)) return
    operationLock.current = true
    readGeneration.current += 1
    setInstallingPresetId(preset.id)
    setOperationError(undefined)
    try {
      const now = Date.now()
      const server = await upsertMcpServer({
        id: `mcp-preset-${preset.id}`,
        name: preset.name,
        url: preset.url,
        transport: preset.transport,
        enabled: preset.enabledOnInstall,
        status: 'disconnected',
        manifestTtlMs: DEFAULT_TTL_MS,
        tools: [],
        resources: [],
        prompts: [],
        approvedToolNames: [],
        createdAt: now,
        updatedAt: now,
      }, { expectedServer: null, installPreset: true, signal })
      if (signal?.aborted) return
      // Installing records configuration only. Connection is a separate explicit action.
      setServers(current => [...current.filter(item => item.id !== server.id), server])
      await refresh()
      if (signal?.aborted) return
      replaceDraft({ ...liveDraft.current, activeTask: null })
      setSelectedServerId(server.id)
      dialog.toast({ title: t('mcp.presetInstalled'), message: t('settingsSubsystem.savedNotVerified'), tone: 'mint' })
    } catch (error) {
      if (signal?.aborted) return
      const key = error instanceof McpCatalogConflictError ? 'settingsWorkspace.conflict' : 'settingsWorkspace.saveFailed'
      setOperationError(key)
      dialog.toast({ title: t(key), tone: 'danger' })
    } finally {
      operationLock.current = false
      if (!signal?.aborted) setInstallingPresetId(null)
    }
  }

  async function refreshServer(server: McpServerConfig) {
    const signal = lifetime.current?.signal
    if (signal?.aborted || operationLock.current || saveLock.current) return
    operationLock.current = true
    readGeneration.current += 1
    setPendingServerId(server.id)
    setOperationError(undefined)
    try {
    dialog.toast({ title: t('mcp.refreshing'), message: server.name, tone: 'mint' })
    const next = await refreshMcpManifest(server, { signal })
    if (signal?.aborted) return
    setServers(current => current.map(item => item.id === next.id ? next : item))
    await refresh()
    if (signal?.aborted) return
    dialog.notice({
      title: next.status === 'connected' ? t('mcp.connected') : t('mcp.refreshFailed'),
      message: next.status === 'connected'
        ? t('mcp.refreshSummary', { tools: next.tools.length, resources: next.resources.length, prompts: next.prompts.length })
        : userFacingErrorDetail(next.lastError) || t('error.unknownError'),
      tone: next.status === 'connected' ? 'mint' : 'danger',
    })
    } catch (error) {
      if (signal?.aborted) return
      const key = error instanceof McpCatalogConflictError ? 'settingsWorkspace.conflict' : 'mcp.refreshFailed'
      setOperationError(key)
      dialog.toast({ title: t(key), tone: 'danger' })
    }
    finally { operationLock.current = false; if (!signal?.aborted) setPendingServerId(null) }
  }

  async function toggleServer(server: McpServerConfig) {
    const signal = lifetime.current?.signal
    if (signal?.aborted || operationLock.current || saveLock.current) return
    operationLock.current = true
    readGeneration.current += 1
    setPendingServerId(server.id)
    setOperationError(undefined)
    try {
      const saved = await upsertMcpServer({ ...server, enabled: !server.enabled, updatedAt: Date.now() }, { expectedServer: server, signal })
      if (signal?.aborted) return
      setServers(current => current.map(item => item.id === saved.id ? saved : item))
      await refresh()
      if (signal?.aborted) return
      dialog.toast({ title: server.enabled ? t('mcp.disabled') : t('mcp.enabled'), message: server.name, tone: server.enabled ? 'amber' : 'mint' })
    } catch (error) {
      if (signal?.aborted) return
      const key = error instanceof McpCatalogConflictError ? 'settingsWorkspace.conflict' : 'settingsWorkspace.saveFailed'
      setOperationError(key)
      dialog.toast({ title: t(key), tone: 'danger' })
    } finally {
      operationLock.current = false
      if (!signal?.aborted) setPendingServerId(null)
    }
  }

  async function toggleTool(server: McpServerConfig, tool: McpToolManifest) {
    const signal = lifetime.current?.signal
    if (signal?.aborted || operationLock.current || saveLock.current) return
    operationLock.current = true
    readGeneration.current += 1
    setPendingServerId(server.id)
    setOperationError(undefined)
    try {
    const enabled = !(tool.enabled && server.approvedToolNames.includes(tool.name))
    const tools = server.tools.map((item) => item.name === tool.name ? { ...item, enabled } : item)
    // Legacy/imported enabled flags are not approval. Change only the chosen tool.
    const approvedToolNames = new Set(server.approvedToolNames)
    if (enabled) approvedToolNames.add(tool.name)
    else approvedToolNames.delete(tool.name)
    const saved = await upsertMcpServer({ ...server, tools, approvedToolNames: [...approvedToolNames], updatedAt: Date.now() }, { expectedServer: server, signal })
    if (signal?.aborted) return
    setServers(current => current.map(item => item.id === saved.id ? saved : item))
    await refresh()
    } catch (error) {
      if (signal?.aborted) return
      const key = error instanceof McpCatalogConflictError ? 'settingsWorkspace.conflict' : 'settingsWorkspace.saveFailed'
      setOperationError(key)
      dialog.toast({ title: t(key), tone: 'danger' })
    }
    finally { operationLock.current = false; if (!signal?.aborted) setPendingServerId(null) }
  }

  async function deleteServer(server: McpServerConfig) {
    const signal = lifetime.current?.signal
    if (signal?.aborted || operationLock.current || saveLock.current) return
    operationLock.current = true
    setPendingServerId(server.id)
    try {
      const controller = new AbortController()
      removalConfirmation.current = controller
      try {
        const confirmed = await dialog.confirm({
          title: t('mcp.deleteTitle'),
          message: server.name,
          confirmLabel: t('common.delete'),
          cancelLabel: t('common.cancel'),
          tone: 'danger',
          signal: controller.signal,
        }).catch(() => false)
        if (!confirmed || controller.signal.aborted || signal?.aborted || saveLock.current) return
      } finally { if (removalConfirmation.current === controller) removalConfirmation.current = undefined }
      readGeneration.current += 1
      setOperationError(undefined)
      const removed = await removeMcpServer(server.id, { expectedServer: server, signal })
      if (signal?.aborted) return
      if (removed) {
        setServers(current => current.filter(item => item.id !== server.id))
        setSelectedServerId(current => current === server.id ? null : current)
      }
      await refresh()
      if (signal?.aborted || !removed) return
      dialog.toast({ title: t('mcp.deleted'), message: server.name, tone: 'mint' })
    } catch (error) {
      if (signal?.aborted) return
      const key = error instanceof McpCatalogConflictError ? 'settingsWorkspace.conflict' : 'settingsWorkspace.saveFailed'
      setOperationError(key)
      dialog.toast({ title: t(key), tone: 'danger' })
    }
    finally { operationLock.current = false; if (!signal?.aborted) setPendingServerId(null) }
  }

  const summary = !loaded ? t('common.loading') : !hasRemoteServers ? t('settingsUx.noRemoteTools') : t('settingsSubsystem.remoteSummary', {
    enabled: userServers.filter(server => server.enabled).length,
    disabled: userServers.filter(server => !server.enabled).length,
  })
  const urlRequired = draftError === 'mcp.urlRequired'
  return <View style={{ gap: 12 }}>
    {operationError ? <Text accessibilityRole="alert" style={{ color: colors.ui.tone.danger.foreground }}>{t(operationError)}</Text> : null}
    {operationError === 'settingsWorkspace.conflict' ? <IsleButton label={t('settingsWorkspace.reload')} disabled={saving || pendingServerId !== null} onPress={() => void reloadConfiguration()} /> : null}
    {loadFailed ? <View style={{ gap: 8 }}><Text accessibilityRole="alert" style={{ color: colors.ui.tone.danger.foreground }}>{t('settingsSubsystem.loadFailed')}</Text><IsleButton label={t('common.retry')} disabled={saving || pendingServerId !== null || installingPresetId !== null} onPress={() => void refresh()} /></View> : null}
    {!enabled ? <Text style={{ color: colors.ui.tone.warning.foreground }}>{t('settingsSubsystem.paused')}</Text> : null}
    {!activeTask && !selectedServer ? <IsleToggle title={t('settings.mcp')} active={enabled} onPress={() => updateSettings({ mcpEnabled: !enabled })} /> : null}
    {!activeTask && !selectedServer ? <>
      {!loadFailed ? <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 22 }}>{summary}</Text> : null}
      <Text style={[colors.design!.semantic.typography.body, { color: colors.textSecondary }]}>{t('capabilityExperience.connectionScope')}</Text>
      {hasRemoteServers ? <IsleField label={t('capabilityExperience.searchServers')} inputProps={{ testID: 'mcp-search', value: query, onChangeText: setQuery, autoCorrect: false }} /> : null}
      {hasRemoteServers ? <View style={{ marginTop: 20, gap: 8 }}>
      <Text accessibilityRole="header" style={{ color: colors.textSecondary, fontSize: 13, fontWeight: '700' }}>{t('settingsUx.configuredTools')}</Text>
      {visibleServers.map(server => <IslePressable key={server.id} testID={`mcp-connection-${server.id}`} accessibilityRole="button" accessibilityLabel={server.name} onPress={() => { resetScroll?.(false); setSelectedServerId(server.id) }}
        style={{ minHeight: 68, flexDirection: 'row', alignItems: 'center', gap: 10, borderBottomWidth: 0.5, borderBottomColor: colors.ui.section.divider }}>
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}><Text style={{ color: colors.text, fontSize: 16 }}>{server.name}</Text>
          <Text numberOfLines={1} style={{ color: colors.textSecondary, fontSize: 13 }}>{endpointOrigin(server.url)}</Text>
          <Text style={{ color: colors.textSecondary, fontSize: 13 }}>{t(server.enabled ? 'settings.enabled' : 'settings.disabled')} · {t('settingsSubsystem.lastConnection', { status: t(`mcp.status.${server.status}`) })}</Text>
          <Text style={{ color: colors.textSecondary, fontSize: 13 }}>{t('settingsSubsystem.approvedTools', { count: server.tools.filter(tool => tool.enabled && server.approvedToolNames.includes(tool.name)).length, total: server.tools.length })}</Text></View>
        <AppIcon name="back-next" color={colors.textSecondary} size={18} />
      </IslePressable>)}
      {loaded && !visibleServers.length ? <Text style={{ color: colors.textSecondary }}>{t('capabilityExperience.noResults')}</Text> : null}
      </View> : null}
    </> : null}
    {selectedServer ? <SettingsTaskWorkspace value={selectedServer.id} onTaskChange={id => setSelectedServerId(id ?? null)} tasks={[{
      id: selectedServer.id, title: selectedServer.name, description: t('mcp.showDetails'), icon: 'mcp-network', content:
        <McpServerDetails key={selectedServer.id} busy={pendingServerId !== null} configurationDisabled={saving || pendingServerId !== null || installingPresetId !== null} server={selectedServer} onConfigure={configureServer} onRefresh={refreshServer} onToggleServer={toggleServer} onToggleTool={toggleTool} onDelete={deleteServer} />,
    }]} /> : <SettingsTaskWorkspace value={activeTask} onTaskChange={id => { if (id !== 'mcp-add' && liveDraft.current.editingServer) discardDraft(); replaceDraft({ ...liveDraft.current, activeTask: id ?? null }) }} tasks={[
      { id: 'mcp-add', title: t(editingServer ? 'settingsSubsystem.configuration' : 'mcp.addServer'), description: t('settingsUx.mcpAddHint'), icon: 'add', content: <SettingsSection id="mcp-add"><WorkspaceSurface role="reading" style={{ gap: 16 }}>
          <Text style={[colors.design!.semantic.typography.body, { color: colors.textSecondary }]}>{t('capabilityExperience.connectionHint')}</Text>
          <View style={{ gap: 10 }}>
            <IsleField label={t('mcp.name')} inputProps={{ editable: !saving, value: name, onChangeText: value => changeDraftField('name', value), placeholder: 'Local tools' }} />
            <IsleField label={t('mcp.url')} inputRef={urlInput} status={urlRequired ? 'warning' : undefined}
              inputProps={{ editable: !saving, value: url, onChangeText: value => changeDraftField('url', value), placeholder: 'https://example.com/mcp', keyboardType: 'url', autoCapitalize: 'none', autoCorrect: false,
                accessibilityHint: urlRequired ? t('mcp.urlRequired') : undefined }} />
            {draftError ? <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={{ color: urlRequired ? colors.ui.tone.warning.foreground : colors.ui.tone.danger.foreground }}>{t(draftError)}</Text> : null}
            {editingServer && normalizeMcpServerUrl(editingServer) !== normalizeMcpServerUrl({ id: '', url }) ? <Text accessibilityLiveRegion="polite" style={{ color: colors.ui.tone.warning.foreground }}>{t('capabilityExperience.endpointChanged')}</Text> : null}
            <IsleButton label={t(saving ? 'settingsWorkspace.saving' : 'settingsWorkspace.save')} disabled={saving || pendingServerId !== null || installingPresetId !== null} icon={foreground => <AppIcon name="add" color={foreground} size={16} />} tone="primary" onPress={() => void addServer()} style={actionCompact ? { alignSelf: 'stretch' } : { alignSelf: 'flex-start', minWidth: 0 }} />
            <IsleButton label={t('settingsWorkspace.cancel')} disabled={saving} onPress={() => { if (isCurrentDraftVisit()) void requestCloseDraft(() => undefined) }} />
          </View>
        </WorkspaceSurface></SettingsSection> },
      { id: 'mcp-presets', title: t('mcp.presetsTitle'), description: t('mcp.presetsSubtitle'), icon: 'mcp-network', content: <MotiView from={motion === 'full' ? { opacity: 0, translateY: -6 } : undefined} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }} style={foldoutPanelStyle}>
                  <View style={{ gap: 8 }}>
                    {remotePresets.map((preset) => {
                      const installed = installedPresetIds.has(preset.id)
                      const installing = installingPresetId === preset.id
                      const actionLabel = t(installed ? 'mcp.presetInstalledState' : installing ? 'mcp.presetInstalling' : 'mcp.installPreset')
                      return (
                        <SettingsCapabilityCard
                          key={preset.id}
                          title={preset.name}
                          description={[t(`mcp.presets.${preset.id}.useCase`), t(`mcp.presetSource.${preset.source}`), t(`mcp.presetAuthentication.${preset.authentication}`)].join(' · ')}
                          metadata={<IsleChip active={installed}>{t(installed ? 'mcp.presetInstalledState' : 'mcp.presetAvailable')}</IsleChip>}
                          children={
                            <IsleButton
                              label={actionLabel}
                              accessibilityLabel={`${actionLabel} · ${preset.name}`}
                              compact
                              disabled={installed || saving || pendingServerId !== null || installingPresetId !== null}
                              icon={foreground => <AppIcon name={installed ? 'check' : 'add'} color={foreground} size={14} />}
                              onPress={() => void installPreset(preset)}
                              style={actionCompact ? { alignSelf: 'stretch' } : undefined}
                            />
                          }
                        />
                      )
                    })}
                  </View>
                </MotiView> },
      ...(builtInServer ? [{ id: 'mcp-builtins', title: t('mcp.builtIn'), description: t('settingsUx.builtinsHint'), icon: 'tools' as const, content: <McpServerDetails server={builtInServer} busy={pendingServerId !== null} readonly onRefresh={refreshServer} onToggleServer={toggleServer} onToggleTool={toggleTool} onDelete={deleteServer} /> }] : []),
    ]} />}
  </View>
}

function McpFoldoutHeader({ title, description }: { title: string; description?: string }) {
  const { colors } = useAppTheme()
  return (
    <View style={{ marginBottom: 10 }}>
      <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>
        {title}
      </Text>
      {description ? (
        <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 2, fontWeight: '700', includeFontPadding: false }}>
          {description}
        </Text>
      ) : null}
    </View>
  )
}

function McpEmptyRow({ icon, label, detail }: { icon: ReactNode; label: string; detail?: string }) {
  const { colors } = useAppTheme()
  const borderColor = colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.monet ? colors.material.stroke : colors.ui.semantic.chrome.border
  return (
    <View style={{ minHeight: detail ? 60 : 44, borderRadius: Math.min(colors.ui.radius.card, 8), paddingHorizontal: 10, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor }}>
      {icon}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>
          {label}
        </Text>
        {detail ? (
          <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 2, fontWeight: '700', includeFontPadding: false }}>
            {detail}
          </Text>
        ) : null}
      </View>
    </View>
  )
}

function McpServerDetails({
  server,
  readonly = false,
  busy = false,
  configurationDisabled = false,
  onConfigure,
  onRefresh,
  onToggleServer,
  onToggleTool,
  onDelete,
}: {
  server: McpServerConfig
  readonly?: boolean
  busy?: boolean
  configurationDisabled?: boolean
  onConfigure?: (server: McpServerConfig) => void
  onRefresh: (server: McpServerConfig) => Promise<void>
  onToggleServer: (server: McpServerConfig) => Promise<void>
  onToggleTool: (server: McpServerConfig, tool: McpToolManifest) => Promise<void>
  onDelete: (server: McpServerConfig) => Promise<void>
}) {
  // Retire the controls with this view; admitted operations remain owned by the page.
  const activeServer = useRef<McpServerConfig | null>(null)
  useLayoutEffect(() => {
    activeServer.current = server
    return () => { activeServer.current = null }
  }, [server])
  function runServerAction(action: (current: McpServerConfig) => void) {
    const current = activeServer.current
    if (current) void action(current)
  }
  const motion = useMotionPreference(true)
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const { width, fontScale } = useWorkspaceViewport()
  const compact = width / fontScale < 430
  const actionCompact = width / fontScale < 360
  const [toolsOpen, setToolsOpen] = useState(true)
  const [toolQuery, setToolQuery] = useState('')
  const visibleTools = useMemo(() => {
    const search = toolQuery.trim().toLocaleLowerCase()
    return server.tools.filter(tool => tool.name.toLocaleLowerCase().includes(search)
      || tool.description?.toLocaleLowerCase().includes(search))
  }, [server.tools, toolQuery])
  const [informationOpen, setInformationOpen] = useState(false)
  const [resourcesOpen, setResourcesOpen] = useState(false)
  const [promptsOpen, setPromptsOpen] = useState(false)
  const mutedSurface = colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted
  const resourceItems = server.resources.map((resource) => ({
    key: resource.uri,
    title: resource.name ?? resource.uri,
    description: formatResourceDescription(resource),
  }))
  const pluginManifest = createPluginManifestFromMcpServer(server)
  const pluginValidation = validatePluginManifest(pluginManifest)
  const pluginPermission = pluginManifest.mcp[0]?.permission ?? pluginManifest.permissions[0] ?? 'read-only'
  const pluginCapabilities = pluginManifest.requiredCapabilities.length ? pluginManifest.requiredCapabilities.join(', ') : t('common.none')
  const pluginPreview = t('mcp.pluginManifestPreview', {
    state: t(`mcp.pluginManifestReviewState.${pluginManifest.review.state}`),
    permission: pluginPermission,
    capabilities: pluginCapabilities,
    errors: pluginValidation.errors.length,
    warnings: pluginValidation.warnings.length,
  })
  const promptItems = server.prompts.map((prompt) => ({
    key: prompt.name,
    title: prompt.name,
    description: formatPromptDescription(prompt, t),
  }))
  const actionButtonStyle = actionCompact ? { alignSelf: 'stretch' as const } : { flexGrow: 1, flexShrink: 1, flexBasis: '47%' as const, minWidth: 0 }
  const actions = (
    <View style={{ flexDirection: actionCompact ? 'column' : 'row', flexWrap: actionCompact ? 'nowrap' : 'wrap', gap: 8, justifyContent: 'flex-end', alignItems: actionCompact ? 'stretch' : 'center' }}>
      {!readonly ? <IsleButton label={t(server.enabled ? 'mcp.disableServer' : 'mcp.enableServer')} disabled={busy} compact tone={server.enabled ? 'mint' : 'soft'} onPress={() => runServerAction(onToggleServer)} style={actionButtonStyle} /> : null}
      <IsleButton label={t(busy ? 'mcp.refreshing' : 'settingsSubsystem.refreshManifest')} disabled={busy || !server.enabled} compact icon={foreground => <AppIcon name="refresh" color={foreground} size={14} />} onPress={() => runServerAction(onRefresh)} style={actionButtonStyle} />
    </View>
  )
  return (
    <>
    {onConfigure && !readonly ? <IsleButton label={t('settingsSubsystem.configuration')} disabled={configurationDisabled} onPress={() => runServerAction(current => onConfigure(current))} /> : null}
    <WorkspaceSurface role="reading" testID={`mcp-server-detail-${server.id}`} style={{ padding: 12, gap: 12 }}>
      <View style={{ gap: 10 }}>
        <IsleChip active={server.enabled} style={{ alignSelf: 'flex-start' }}>{t(server.enabled ? 'settings.enabled' : 'settings.disabled')}</IsleChip>
        {!readonly ? <Text selectable style={[colors.design!.semantic.typography.body, { color: colors.textSecondary }]}>{endpointOrigin(server.url)}</Text> : null}
        <Text style={[colors.design!.semantic.typography.body, { color: colors.textSecondary }]}>{t(readonly ? 'capabilityExperience.builtinScope' : 'capabilityExperience.approvedOnly')}</Text>
      </View>
      <Text style={{ color: colors.textSecondary }}>{t('settingsSubsystem.lastConnection', { status: t(`mcp.status.${server.status}`) })}</Text>
      {server.status === 'error' ? <Text accessibilityRole="alert" selectable style={{ color: colors.ui.tone.danger.foreground }}>{t('mcp.refreshFailed')}{userFacingErrorDetail(server.lastError)}</Text> : null}
      {actions}
      <View style={{ gap: 8 }}>
          <McpDisclosureRow
            title={t('mcp.toolsTitle', { count: server.tools.length })}
            detail={t('mcp.toolsCollapsedDetail', { approved: server.tools.filter((tool) => tool.enabled && server.approvedToolNames.includes(tool.name)).length, total: server.tools.length })}
            icon={<AppIcon name="shield" color={colors.textTertiary} size={16} />}
            open={toolsOpen}
            onPress={() => setToolsOpen((value) => !value)}
          />
          {toolsOpen ? (
            <MotiView from={motion === 'full' ? { opacity: 0, translateY: -6 } : undefined} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }} style={{ gap: 8 }}>
              {server.tools.length || toolQuery ? <View style={{ gap: 8 }}>
                <IsleField label={`${t('common.search')} · ${t('mcp.toolsTitle', { count: server.tools.length })}`} inputProps={{ testID: 'mcp-tool-search', value: toolQuery,
                  onChangeText: setToolQuery, autoCapitalize: 'none', autoCorrect: false, returnKeyType: 'search' }} />
                {toolQuery ? <IsleButton compact label={t('common.clear')} accessibilityLabel={`${t('common.clear')} · ${t('mcp.toolsTitle', { count: server.tools.length })}`}
                  onPress={() => setToolQuery('')} style={{ alignSelf: 'flex-start' }} /> : null}
              </View> : null}
              {visibleTools.map((tool) => (
                <IsleToggle
                  key={tool.name}
                  title={tool.name}
                  description={[t(`capabilityExperience.toolScope.${['read-only', 'read-write', 'destructive'].includes(tool.permission) ? tool.permission : 'unknown'}`), tool.description ?? t('mcp.noDescription')].join(' · ')}
                  active={tool.enabled && server.approvedToolNames.includes(tool.name)}
                  disabled={readonly || busy}
                  icon={foreground => <AppIcon name="shield" color={foreground} size={18} />}
                  onPress={() => readonly || busy ? undefined : runServerAction(current => {
                    const currentTool = current.tools.find(item => item.name === tool.name)
                    if (currentTool) void onToggleTool(current, currentTool)
                  })}
                />
              ))}
              {server.tools.length > 0 && !visibleTools.length ? <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>{t('capabilityExperience.noResults')}</Text> : null}
              {!server.tools.length ? <McpEmptyRow icon={<AppIcon name="shield" color={colors.textTertiary} size={15} />} label={t(server.status === 'disconnected' ? 'capabilityExperience.noToolsYet' : 'mcp.noTools')} /> : null}
            </MotiView>
          ) : null}
          <McpDisclosureRow
            title={t('mcp.resourcesTitle', { count: server.resources.length })}
            detail={t('mcp.resourcesCollapsedDetail', { count: server.resources.length })}
            icon={<AppIcon name="knowledge-database" color={colors.textTertiary} size={16} />}
            open={resourcesOpen}
            onPress={() => setResourcesOpen((value) => !value)}
          />
          {resourcesOpen ? (
            <MotiView from={motion === 'full' ? { opacity: 0, translateY: -6 } : undefined} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }} style={{ gap: 8 }}>
              {resourceItems.map((resource) => (
                <IsleListItem
                  key={resource.key}
                  title={resource.title}
                  description={resource.description}
                  leading={<IsleChip>{t('mcp.resourceChip')}</IsleChip>}
                />
              ))}
              {!resourceItems.length ? <McpEmptyRow icon={<AppIcon name="knowledge-database" color={colors.textTertiary} size={15} />} label={t('mcp.noResources')} /> : null}
            </MotiView>
          ) : null}
          <McpDisclosureRow
            title={t('mcp.promptsTitle', { count: server.prompts.length })}
            detail={t('mcp.promptsCollapsedDetail', { count: server.prompts.length })}
            icon={<AppIcon name="message" color={colors.textTertiary} size={16} />}
            open={promptsOpen}
            onPress={() => setPromptsOpen((value) => !value)}
          />
          {promptsOpen ? (
            <MotiView from={motion === 'full' ? { opacity: 0, translateY: -6 } : undefined} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }} style={{ gap: 8 }}>
              {promptItems.map((prompt) => (
                <IsleListItem
                  key={prompt.key}
                  title={prompt.title}
                  description={prompt.description}
                  leading={<IsleChip>{t('mcp.promptChip')}</IsleChip>}
                />
              ))}
              {!promptItems.length ? <McpEmptyRow icon={<AppIcon name="message" color={colors.textTertiary} size={15} />} label={t('mcp.noPrompts')} /> : null}
            </MotiView>
          ) : null}
      </View>
      <McpDisclosureRow title={t('capabilityExperience.connectionDetails')} detail={t('capabilityExperience.moreInformation')}
        icon={<AppIcon name="info" color={colors.textSecondary} size={16} />} open={informationOpen} onPress={() => setInformationOpen(value => !value)} />
      {informationOpen ? <View testID="mcp-connection-information" style={{ gap: 12 }}>
        <Text selectable style={{ color: colors.textSecondary }}>{server.url}</Text>
        <Text style={{ color: colors.textSecondary }}>{server.transport}</Text>
        <View style={{ padding: 12, gap: 6, backgroundColor: mutedSurface }}>
          <Text style={{ color: colors.textSecondary }}>{t('mcp.pluginManifest')}</Text>
          <Text style={{ color: pluginValidation.ok ? colors.textSecondary : colors.ui.tone.warning.foreground }}>{pluginPreview}</Text>
        </View>
      </View> : null}
      {!pluginValidation.ok && !informationOpen ? <Text accessibilityRole="alert" style={{ color: colors.ui.tone.warning.foreground }}>{pluginPreview}</Text> : null}
      {!readonly ? <IsleButton label={t('common.delete')} disabled={busy} compact tone="danger" icon={foreground => <AppIcon name="delete" color={foreground} size={14} />} onPress={() => runServerAction(onDelete)} style={{ alignSelf: 'flex-start' }} /> : null}
    </WorkspaceSurface>
    </>
  )
}

function endpointOrigin(value: string): string {
  try { const origin = new URL(value).origin; return origin === 'null' ? '' : origin } catch { return '' }
}

function McpDisclosureRow({ title, detail, icon, open, onPress }: { title: string; detail: string; icon: ReactNode; open: boolean; onPress: () => void }) {
  const motion = useMotionPreference(true)
  const { colors } = useAppTheme()
  return (
    <IslePressable
      haptic
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${detail}`}
      accessibilityState={{ expanded: open }}
      onPress={onPress}
      style={{ minHeight: ISLE_MIN_TOUCH_TARGET, borderRadius: Math.min(colors.ui.radius.controlLarge, 8), paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.semantic.chrome.border }}
    >
      {icon}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>{title}</Text>
        <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 1 }}>{detail}</Text>
      </View>
      <MotiView animate={{ rotate: open ? '180deg' : '0deg' }} transition={{ type: 'timing', duration: motion === 'full' ? 160 : 0 }}>
        <AppIcon name="collapse" color={colors.textTertiary} size={16} />
      </MotiView>
    </IslePressable>
  )
}

function formatResourceDescription(resource: McpResourceManifest): string | undefined {
  const parts = [resource.description, resource.mimeType, resource.uri].filter(Boolean)
  return parts.length ? parts.join(' · ') : undefined
}

function formatPromptDescription(prompt: McpPromptManifest, t: (key: string, options?: Record<string, unknown>) => string): string | undefined {
  const argumentNames = (prompt.arguments ?? [])
    .map((argument) => (argument && typeof argument.name === 'string' ? argument.name : ''))
    .filter(Boolean)
  const argumentSummary = argumentNames.length
    ? `${t('mcp.promptArguments', { count: argumentNames.length })}: ${argumentNames.slice(0, 4).join(', ')}${argumentNames.length > 4 ? '…' : ''}`
    : undefined
  const parts = [prompt.description, argumentSummary].filter(Boolean)
  return parts.length ? parts.join(' · ') : undefined
}
