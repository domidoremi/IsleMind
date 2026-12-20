import { SettingsTaskWorkspace } from './SettingsTaskWorkspace'
import { useSettingsDraft, useSettingsLifetime } from './SettingsEditBoundary'
import { flushPersistedSettings, resetPersistedSettings } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import { usePreferenceUndo } from './usePreferenceUndo'
import { SettingsSection, useSettingsTarget, useSettingsUndoAction } from './SettingsSection'
import { SETTINGS_DESTINATIONS } from '@/presentation/features/settings/settingsRegistry'
import { SettingsPageShell } from './SettingsPageShell'
import { RadioGroup } from 'animal-island-ui-rn'
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Platform, StyleSheet, View, type GestureResponderEvent, type ViewStyle } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { FeedbackGlyph } from '@/components/ui/FeedbackGlyph'

import { router, useFocusEffect } from 'expo-router'
import * as Application from 'expo-application'
import Constants from 'expo-constants'
import sourceAppConfig from '../../../app.json'
import { AnimatePresence, MotiView } from 'moti'
import { useTranslation } from 'react-i18next'
import { userFacingErrorDetail } from '@/core'

import { AppIcon, appIconStroke, type AppIconName } from '@/components/ui/AppIcon'
import { HighFrameSpinner } from '@/components/ui/HighFrameSpinner'
import { IslePressable } from '@/components/ui/isle'
import { IsleChip } from '@/components/ui/isle'
import { IsleButton } from '@/components/ui/isle'
import { IsleProgress } from '@/components/ui/isle'
import { IsleDisclosure, IsleField, IsleToggle } from '@/components/ui/isle'
import { type SettingsSummaryItem } from '@/components/settings/SettingsSummaryStrip'
import { SavedSettingsField, useSettingsFieldSession } from './SettingsFieldSession'
import { resolveProviderDisplayName } from '@/presentation/features/settings/providerPresentation'
import { getProviderSelectableModels } from '@/utils/providerModels'

import { type SettingsControlView } from '@/components/settings/theme-experiences/SettingsControlCatalogExperiences'
import { useAppTheme } from '@/hooks/useAppTheme'
import { glassShadowStyle } from '@/components/ui/isle/glassShadowStyle'
import { useThemeSelection } from '@/hooks/useThemeSelection'
import { useAppearanceDraft } from './useAppearanceDraft'
import { AppearancePreview } from './AppearancePreview'
import { PortableRestoreReview, PORTABLE_BACKUP_CATEGORY_OPTIONS } from './PortableRestoreReview'
import { useSettingsOperation } from './useSettingsOperation'
import { focusedWebPressTarget } from '@/hooks/useWebRevealFocus'
import { SettingsCapabilityCard } from './SettingsCapabilityCard'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { encodeConversationRouteParam } from '@/presentation/app-shell/conversationDeepLink'
import { useSettingsStore } from '@/store/settingsStore'
import { ConversationRepositoryDataError } from '@/modules/conversations'
import { UsageRecordRepositoryDataError } from '@/modules/diagnostics'
import { PortableImportRecoveryPendingError, type PortableBackupCategory, type PortableDataExportOptions, type PortableDataExportResult, type PortableDataRestorePreview } from '@/modules/data-management'
import { MAX_TAVERN_WORKSPACE_LINKS, MAX_TAVERN_WORKSPACE_SCOPES } from '@/modules/workspaces'
import {
  clearPortableApplicationData,
  exportPortableDataToJsonFile,
  importPortableDataFromJsonFile,
} from '@/presentation/features/settings/portableDataCommand'
import { formatImportSizeLimit, MAX_IMPORT_JSON_FILE_BYTES } from '@/platform/native/boundedImportFile'
import type { ApkInstallProgress, ApkInstallProgressStage, ApkReleaseInfo } from '@/platform/native/androidApkUpdates'
import { isGooglePlayDistribution, openGooglePlayListing } from '@/platform/native/appDistribution'
import { isWebClipboardWritePending, subscribeWebClipboardWrites, writeClipboardText } from '@/platform/native/clipboard'
import { useIsleDialog } from '@/components/ui/isle'
import { DeleteAllConversationsButton } from '@/components/conversations/DeleteAllConversationsButton'
import { useApkUpdatePrompt } from '@/components/updates/useApkUpdatePrompt'
import { ApkUpdateDeliverySettings } from '@/components/updates/ApkUpdateDeliverySettings'
import { apkUpdateDeliverySession } from '@/components/updates/apkUpdateDeliverySession'
import { beginManualApkUpdateCheck } from '@/presentation/features/settings/apkUpdateInteraction'


import { type SettingsControlSearchDocument } from '@/presentation/features/settings/settingsControlSearch'
import { type SettingsControlPanel } from '@/presentation/features/settings/settingsControlNavigation'

import type { RuntimeDiagnosticsSummary } from '@/bootstrap/runtimeDiagnostics'
import type { PluginManifestCatalogSnapshot } from '@/bootstrap/pluginManifest'
import { changeAppLanguage } from '@/i18n'
import type { BedrockCacheTtl, CanonicalThemeId, Language, ObservabilitySinkHighFrequencyExportMode, ObservabilitySinkMode, ObservabilitySinkTarget, PayloadPolicyMode, ProxyMode, RemoteCompactMode, Settings, ThemeBackgroundIntensity, ThemeBackgroundMotion, ThemeBackgroundVariation, ThemeMode, UpstreamTransportMode } from '@/types/settingsContracts'
import { useThemeMotion } from '@/hooks/useThemeMotion'
import { resolveThemeComponentExpression } from '@/theme/themeExpression'
import { createLazyComponent } from '@/utils/lazyLoad'
import { getColors } from '@/theme/colors'
import { SettingsThemeAccentControl, type ThemeAccentDraft } from '@/components/settings/SettingsThemeAccentControl'
import { ThemeRadioMark } from '@/components/settings/ThemeRadioMark'
import type { AndroidStatusNotificationPermissionStatus, AndroidStatusNotificationSettingsTarget } from '@/bootstrap/androidStatusNotification'

const LANGUAGE_OPTIONS: { id: Language; label: string; detail: string }[] = [
  { id: 'zh-CN', label: '简体中文', detail: '中文界面' },
  { id: 'en', label: 'English', detail: 'English UI' },
  { id: 'ja', label: '日本語', detail: '日本語 UI' },
]

function summarizeTavernExportAudit(result: PortableDataExportResult) {
  const scopedAudits = Object.values(result.tavernSnapshotAudits ?? {})
  const audits = scopedAudits
  return audits.reduce(
    (summary, audit) => ({
      hidden: summary.hidden + audit.hiddenRelationshipMemoryOmitted,
      privatePending: summary.privatePending + audit.hiddenPendingRelationshipMemoryCandidateOmitted,
      pending: summary.pending + audit.pendingWritebackOmitted,
      summaries: summary.summaries + audit.pendingSummaryDraftOmitted,
      characters: summary.characters + audit.pendingCharacterDraftOmitted,
      lore: summary.lore + audit.pendingLorebookDraftOmitted,
      memories: summary.memories + audit.pendingRelationshipMemoryCandidateOmitted,
      scenes: summary.scenes + audit.pendingSceneChangeOmitted,
    }),
    { hidden: 0, privatePending: 0, pending: 0, summaries: 0, characters: 0, lore: 0, memories: 0, scenes: 0 }
  )
}

const THEME_FAMILY_OPTIONS: { id: CanonicalThemeId; labelKey: string; detailKey: string }[] = [
  { id: 'minimal', labelKey: 'settings.themeMinimal', detailKey: 'settings.themeMinimalDescription' },
  { id: 'monet', labelKey: 'settings.themeMonet', detailKey: 'settings.themeMonetDescription' },
  { id: 'material', labelKey: 'settings.themeMaterial', detailKey: 'settings.themeMaterialDescription' },
  { id: 'liquid-glass', labelKey: 'settings.themeLiquidGlass', detailKey: 'settings.themeLiquidGlassDescription' },
  { id: 'animal-island-ui', labelKey: 'settings.themeAnimalIsland', detailKey: 'settings.themeAnimalIslandDescription' },
]

const BACKGROUND_VARIATION_OPTIONS: readonly { id: ThemeBackgroundVariation; labelKey: string }[] = [
  { id: 'fixed', labelKey: 'settings.backgroundVariationFixed' },
  { id: 'random', labelKey: 'settings.backgroundVariationRotate' },
  { id: 'startup', labelKey: 'settings.backgroundVariationStartup' },
  { id: 'daily', labelKey: 'settings.backgroundVariationDaily' },
  { id: 'preset', labelKey: 'settings.backgroundVariationPreset' },
]

const BACKGROUND_MOTION_OPTIONS: readonly { id: ThemeBackgroundMotion; labelKey: string }[] = [
  { id: 'static', labelKey: 'settings.backgroundMotionStatic' },
  { id: 'subtle', labelKey: 'settings.backgroundMotionSubtle' },
  { id: 'dynamic', labelKey: 'settings.backgroundMotionDynamic' },
  { id: 'immersive', labelKey: 'settings.backgroundMotionImmersive' },
]

const BACKGROUND_INTENSITY_OPTIONS: readonly { id: ThemeBackgroundIntensity; labelKey: string }[] = [
  { id: 'low', labelKey: 'settings.backgroundIntensityLow' },
  { id: 'medium', labelKey: 'settings.backgroundIntensityMedium' },
  { id: 'high', labelKey: 'settings.backgroundIntensityHigh' },
]

const settingsChipPressableStyle = { minWidth: 44, minHeight: 44, justifyContent: 'center' as const }
const themeModeCardHeight = 58
type ApkUpdateUiStage = 'checking' | ApkInstallProgressStage
const APK_UPDATE_BANNER_ID = 'apk-update-progress'
const APK_UPDATE_FEEDBACK_CLEAR_DELAY_MS = 12_000
let apkNotificationSequence = 0

function createApkNotificationOwner(): string {
  apkNotificationSequence = (apkNotificationSequence + 1) % 1000000
  return `apk-update:${Date.now()}:${apkNotificationSequence}`
}

const RuntimeDiagnosticsDetails = createLazyComponent(
  () => import('@/components/settings/RuntimeDiagnosticsDetails')
    .then((module) => ({ default: module.RuntimeDiagnosticsDetails })),
)

type AndroidStatusNotificationModule = typeof import('@/bootstrap/androidStatusNotification')
let androidStatusNotificationModulePromise: Promise<AndroidStatusNotificationModule> | undefined

function loadAndroidStatusNotification(): Promise<AndroidStatusNotificationModule> {
  androidStatusNotificationModulePromise ??= import('@/bootstrap/androidStatusNotification')
  return androidStatusNotificationModulePromise
}

function getSettingsVersionSnapshot(): { appVersion: string; buildVersion: string } {
  return {
    appVersion: Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? '1.0.0',
    // Expo omits the Android section from the Web manifest; keep its source
    // build label aligned without overriding an installed native identity.
    buildVersion: Application.nativeBuildVersion ?? String(Constants.expoConfig?.android?.versionCode ?? Constants.platform?.android?.versionCode ?? sourceAppConfig.expo.android.versionCode),
  }
}

function formatSettingsUpdateCheckTime(settings: Settings, language: string, t: ReturnType<typeof useTranslation>['t']): string {
  if (!settings.lastApkUpdateCheckAt) return t('updates.never')
  try {
    const date = new Date(settings.lastApkUpdateCheckAt)
    if (!Number.isFinite(date.getTime())) return t('updates.unknown')
    const time = date.toLocaleString(language)
    const checked = settings.lastApkUpdateCheckChannel ?? 'stable'
    if (checked === (settings.apkUpdateChannel ?? 'stable')) return time
    const label = t(checked === 'stable' ? 'updates.channelStable' : 'updates.channelEveryRelease')
    return `${label} · ${time}`
  } catch {
    return t('updates.unknown')
  }
}

function formatSettingsApkSizeBytes(sizeBytes: number | undefined, unknownLabel: string): string {
  if (sizeBytes == null || !Number.isFinite(sizeBytes) || sizeBytes < 0) return unknownLabel
  if (sizeBytes >= 1024 * 1024) return `${(sizeBytes / 1024 / 1024).toFixed(1)} MB`
  if (sizeBytes >= 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  return `${sizeBytes} B`
}

function normalizeBoundedIntegerDraft(value: string, fallback: number, min: number, max: number): string {
  const parsed = Number.parseInt(value, 10)
  return String(Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback)
}

function normalizeRemoteCompactThresholdDraft(value: string): string {
  const parsed = Number.parseFloat(value)
  return String(Number.isFinite(parsed) ? Math.max(0.1, Math.min(2, parsed)) : 0.8)
}

function normalizeTrimmedDraft(value: string): string {
  return value.trim()
}

function normalizeSettingsListDraft(value: string): string {
  return joinSettingsList(parseSettingsList(value))
}

function updateStageLabelKey(stage: ApkUpdateUiStage): string {
  if (stage === 'checking') return 'settings.checkingUpdate'
  if (stage === 'downloading') return 'settings.downloadingApk'
  if (stage === 'verifying') return 'settings.verifyingApk'
  return 'settings.openingInstaller'
}

const TRANSPORT_OPTIONS: { value: UpstreamTransportMode; labelKey: string }[] = [
  { value: 'auto', labelKey: 'settings.transportAuto' },
  { value: 'http', labelKey: 'settings.transportHttp' },
  { value: 'websocket', labelKey: 'settings.transportWebSocket' },
]

const REMOTE_COMPACT_OPTIONS: { value: RemoteCompactMode; labelKey: string }[] = [
  { value: 'off', labelKey: 'settings.compactOff' },
  { value: 'auto', labelKey: 'settings.compactAuto' },
  { value: 'required', labelKey: 'settings.compactRequired' },
]

const PAYLOAD_POLICY_OPTIONS: { value: PayloadPolicyMode; labelKey: string }[] = [
  { value: 'off', labelKey: 'settings.payloadOff' },
  { value: 'warn', labelKey: 'settings.payloadWarn' },
  { value: 'block', labelKey: 'settings.payloadBlock' },
]

const PROXY_OPTIONS: { value: ProxyMode; labelKey: string }[] = [
  { value: 'off', labelKey: 'settings.proxyOff' },
  { value: 'custom-base-url', labelKey: 'settings.proxyCustomBaseUrl' },
  { value: 'system-detected', labelKey: 'settings.proxySystemDetected' },
]

const OBSERVABILITY_SINK_MODE_OPTIONS: { value: ObservabilitySinkMode; labelKey: string }[] = [
  { value: 'off', labelKey: 'settings.observabilitySinkOff' },
  { value: 'local-only', labelKey: 'settings.observabilitySinkLocalOnly' },
  { value: 'external', labelKey: 'settings.observabilitySinkExternal' },
]

const OBSERVABILITY_SINK_TARGET_OPTIONS: { value: ObservabilitySinkTarget; labelKey: string }[] = [
  { value: 'opentelemetry', labelKey: 'settings.observabilitySinkTargetOpenTelemetry' },
  { value: 'langfuse', labelKey: 'settings.observabilitySinkTargetLangfuse' },
  { value: 'phoenix', labelKey: 'settings.observabilitySinkTargetPhoenix' },
]

const OBSERVABILITY_SINK_HIGH_FREQUENCY_OPTIONS: { value: ObservabilitySinkHighFrequencyExportMode; labelKey: string }[] = [
  { value: 'drop', labelKey: 'settings.observabilitySinkHighFrequencyDrop' },
  { value: 'coalesced', labelKey: 'settings.observabilitySinkHighFrequencyCoalesced' },
  { value: 'per-event', labelKey: 'settings.observabilitySinkHighFrequencyPerEvent' },
]

const CACHE_TTL_OPTIONS: { value: BedrockCacheTtl; labelKey: string }[] = [
  { value: 'default', labelKey: 'settings.cacheTtlDefault' },
  { value: '5m', labelKey: 'settings.cacheTtl5m' },
  { value: '1h', labelKey: 'settings.cacheTtl1h' },
]

function featureToggleIconColor(colors: ReturnType<typeof useAppTheme>['colors'], active: boolean): string {
  return active ? colors.ui.icon.accentForeground : colors.textTertiary
}

const describeSystemStatusNotification = (
  status: AndroidStatusNotificationPermissionStatus | null,
  t: ReturnType<typeof useTranslation>['t']
): string => {
  if (!status) return t('settings.systemStatusNotificationsStatusChecking')
  if (!status.available) return t('settings.systemStatusNotificationsStatusUnavailable')
  if (status.reason === 'native_error') return t('settings.systemStatusNotificationsStatusNativeError')
  if (!status.granted) return t('settings.systemStatusNotificationsStatusPermissionDenied')
  if (!status.promotedNotificationsAvailable) return t('settings.systemStatusNotificationsStatusStandardOnly')
  if (status.canPostPromotedNotifications === true) return t('settings.systemStatusNotificationsStatusPromotedReady')
  if (status.canPostPromotedNotifications === false) return t('settings.systemStatusNotificationsStatusPromotedBlocked')
  return t('settings.systemStatusNotificationsStatusPromotedUnknown')
}

type SettingsAdvancedGroup = SettingsControlPanel
type SettingsGovernanceGroup = 'routing' | 'workflow' | 'observability' | 'runtimeLimits' | 'requestShaping' | 'accessRules'
interface SettingsControlEntry extends SettingsControlSearchDocument {
  key: string
  icon: AppIconName
  active?: boolean
  tone?: 'default' | 'warning' | 'danger'
  onPress: () => void
}
type RuntimeRepairTask = RuntimeDiagnosticsSummary['timeline']['repairPlan']['tasks'][number]
type RuntimeRepairSettingsRoute = '/settings/providers' | '/settings/context' | '/settings/mcp' | '/settings/skills'
type SettingsChildRoute = RuntimeRepairSettingsRoute | '/settings/usage' | '/settings/preferences' | '/settings/memory' | '/settings/knowledge' | '/settings/agents'

const COLLAPSED_SYSTEM_PANELS: Readonly<Record<SettingsAdvancedGroup, boolean>> = {
  appearance: false,
  data: false,
  advanced: false,
  diagnostics: false,
  governance: false,
  updates: false,
  danger: false,
}

function pushSettingsChildRoute(pathname: SettingsChildRoute, params?: Record<string, string>) {
  router.push({
    pathname,
    params: {
      ...params,
      returnTo: 'settings',
    },
  })
}

export function SystemSettingsPanelContent({ panel }: { panel: SettingsControlPanel }) {
  const { t } = useTranslation()
  return <SettingsPageShell title={t('settingsWorkspace.' + ({ appearance: 'appearance', data: 'backup', advanced: 'notifications', diagnostics: 'diagnostics', governance: 'governance', updates: 'updates', danger: 'danger' }[panel]))}><SystemSettingsPanelBody panel={panel} /></SettingsPageShell>
}
const SystemSettingsPanelBody = memo(function SystemSettingsPanelBody({ panel }: { panel: SettingsControlPanel }) {
  const fieldSession = useSettingsFieldSession()
  const target = useSettingsTarget()
  const shellNavigation = false
  const { colors, canonicalThemeId, backgroundEnvironment } = useAppTheme()
  // Animal's primary button keeps its native paper face, including dark mode.
  const sectionMotion = useThemeMotion('section', { readable: true, direction: 'forward' })
  const motion = sectionMotion.intensity
  const { t, i18n } = useTranslation()
  const dialog = useIsleDialog()
  const promptApkUpdate = useApkUpdatePrompt()
  const { width, fontScale } = useWorkspaceViewport()
  const narrowLayout = width / fontScale < 430
  const actionCompact = width / fontScale < 360
  const settingsPageBottomPadding = shellNavigation ? 72 : 56
  const pairedFieldRowStyle = { flexDirection: narrowLayout ? 'column' : 'row', gap: 10 } as const
  const pairedFieldStyle = narrowLayout ? undefined : { flex: 1, minWidth: 0 }
  const providers = useSettingsStore((state) => state.providers)
  const settings = useSettingsStore((state) => state.settings)
  const { updateSettings, undo, canUndo } = usePreferenceUndo()
  const selectTheme = useThemeSelection(useCallback(() => undefined, []), selection => updateSettings(selection, { reportFailure: false }))
  const themeAccentDraft = useRef<ThemeAccentDraft>({})
  const [accentEditorRevision, setAccentEditorRevision] = useState(0)
  const [rawAccentDirty, setRawAccentDirty] = useState(false)
  const appearancePreviewHint = useRef<View>(null)
  const appearance = useAppearanceDraft(settings, selectTheme, () => {
    themeAccentDraft.current = {}
    setAccentEditorRevision(revision => revision + 1)
    setRawAccentDirty(false)
  })
  const appearanceFeedbackKey = useId()
  const appearanceFeedbackPending = useRef(false)
  useEffect(() => {
    if (appearance.error) {
      appearanceFeedbackPending.current = true
      dialog.toast({ title: t(`settingsWorkspace.${appearance.error}`), tone: 'danger', replaceKey: appearanceFeedbackKey })
    } else if (appearance.saved && appearanceFeedbackPending.current) {
      appearanceFeedbackPending.current = false
      dialog.toast({ title: t('settings.appearanceApplied'), tone: 'mint', replaceKey: appearanceFeedbackKey })
    }
  }, [appearance.error, appearance.saved, appearanceFeedbackKey, dialog, t])
  useSettingsUndoAction(panel === 'appearance' && canUndo, undo, appearance.busy || fieldSession.busy)
  const setLanguage = useSettingsStore((state) => state.setLanguage)
  const getObservabilitySinkApiKey = useSettingsStore((state) => state.getObservabilitySinkApiKey)
  const setObservabilitySinkApiKey = useSettingsStore((state) => state.setObservabilitySinkApiKey)
  const apkUpdateFeedbackClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const apkNotificationOwnerRef = useRef<string | null>(null)
  const apkOperationRef = useRef<AbortController | null>(null)
  const apkFocusedRef = useRef(false)
  const apkDialogRef = useRef(dialog)
  apkDialogRef.current = dialog
  const [cancellingApk, setCancellingApk] = useState(false)
  const diagnosticsOperation = useSettingsOperation(panel)
  const logOperation = useSettingsOperation(panel)
  const logClearConfirmation = useRef<AbortController | undefined>(undefined)
  const maintenanceConfirmation = useRef<AbortController | undefined>(undefined)
  const privateExportConfirmation = useRef<AbortController | undefined>(undefined)
  const restoreConfirmation = useRef<AbortController | undefined>(undefined)
  const importedMemoryConfirmation = useRef<AbortController | undefined>(undefined)
  useFocusEffect(useCallback(() => {
    const retire = () => {
      logClearConfirmation.current?.abort()
      maintenanceConfirmation.current?.abort()
      privateExportConfirmation.current?.abort()
      restoreConfirmation.current?.abort()
      importedMemoryConfirmation.current?.abort()
    }
    retire()
    return retire
  }, []))
  const clipboardWritePending = useSyncExternalStore(subscribeWebClipboardWrites, isWebClipboardWritePending, isWebClipboardWritePending)
  const logCopyPending = Platform.OS === 'web' && clipboardWritePending
  const maintenanceOperation = useSettingsOperation(panel)
  const [maintenanceOutcome, setMaintenanceOutcome] = useState<'resetDone' | 'clearDone' | 'resetRecoveryPending' | 'clearRecoveryPending' | null>(null)
  const [deletingConversations, setDeletingConversations] = useState(false)
  const maintenanceBusy = maintenanceOperation.busy || deletingConversations
  const maintenanceFailed = maintenanceOperation.failed || maintenanceOutcome === 'clearRecoveryPending' || maintenanceOutcome === 'resetRecoveryPending'
  useSettingsDraft(false, maintenanceBusy, () => undefined)
  const [apkUpdateStage, setApkUpdateStage] = useState<ApkUpdateUiStage | null>(null)
  const [activeApkRelease, setActiveApkRelease] = useState<ApkReleaseInfo | null>(null)
  const [apkInstallProgress, setApkInstallProgress] = useState<ApkInstallProgress | null>(null)
  const [diagnostics, setDiagnostics] = useState<RuntimeDiagnosticsSummary | null>(null)
  const [pluginCatalog, setPluginCatalog] = useState<PluginManifestCatalogSnapshot | null>(null)
  const refreshingDiagnostics = diagnosticsOperation.busy
  const [diagnosticsCheckedAt, setDiagnosticsCheckedAt] = useState<number | null>(null)
  const [logDetailsOpen, setLogDetailsOpen] = useState(false)
  const [diagnosticDetailsOpen, setDiagnosticDetailsOpen] = useState(false)
  const [observabilitySinkApiKeyDraft, setObservabilitySinkApiKeyDraft] = useState('')
  const latestObservabilityKeyDraft = useRef({ value: '' })
  const [savingObservabilitySinkApiKey, setSavingObservabilitySinkApiKey] = useState(false)
  const [observabilityKeyLoaded, setObservabilityKeyLoaded] = useState(false)
  const observabilityKeyBaseline = useRef('')
  const observabilityLifetime = useSettingsLifetime()
  const [observabilityKeyError, setObservabilityKeyError] = useState<'load' | 'saveFailed' | 'conflict'>()
  const [observabilityReadAttempt, setObservabilityReadAttempt] = useState(0)
  const observabilitySaveLock = useRef(false)
  function replaceObservabilityKeyDraft(value: string) {
    if (latestObservabilityKeyDraft.current.value === value) return
    latestObservabilityKeyDraft.current = { value }
    setObservabilitySinkApiKeyDraft(value)
  }
  useSettingsDraft(observabilityKeyLoaded && (observabilitySinkApiKeyDraft !== observabilityKeyBaseline.current || Boolean(observabilityKeyError)), savingObservabilitySinkApiKey,
    () => { replaceObservabilityKeyDraft(observabilityKeyBaseline.current); setObservabilityKeyError(undefined) }, latestObservabilityKeyDraft.current,
    () => latestObservabilityKeyDraft.current,
    () => observabilityKeyLoaded && (latestObservabilityKeyDraft.current.value !== observabilityKeyBaseline.current || Boolean(observabilityKeyError)))
  const [runtimeLogPath, setRuntimeLogPath] = useState<string | null>(null)
  const [systemStatusNotificationStatus, setSystemStatusNotificationStatus] = useState<AndroidStatusNotificationPermissionStatus | null>(null)
  const systemStatusNotificationScope = useRef<{ panel: typeof panel; controller: AbortController; busy: boolean } | null>(null)
  const systemStatusNotificationStatusRequest = useRef<{ signal: AbortSignal } | null>(null)
  const [systemStatusNotificationBusy, setSystemStatusNotificationBusy] = useState(false)
  const controlView = 'system'
  const [portableBackupCategories, setPortableBackupCategories] = useState<PortableBackupCategory[]>(
    () => PORTABLE_BACKUP_CATEGORY_OPTIONS.map((option) => option.id),
  )
  const expandedGroups: Record<SettingsAdvancedGroup, boolean> = { ...COLLAPSED_SYSTEM_PANELS, [panel]: true, advanced: panel !== 'appearance' && panel !== 'data' }
  const [expandedGovernanceGroups, setExpandedGovernanceGroups] = useState<Record<SettingsGovernanceGroup, boolean>>({
    routing: false,
    workflow: false,
    observability: false,
    runtimeLimits: false,
    requestShaping: false,
    accessRules: false,
  })
  useEffect(() => {
    const group = SETTINGS_DESTINATIONS.find(entry => entry.section === target)?.parentSection as SettingsGovernanceGroup | undefined
    if (group) setExpandedGovernanceGroups(current => Object.fromEntries(Object.keys(current).map(key => [key, key === group])) as typeof current)
  }, [target])
  const version = getSettingsVersionSnapshot()
  const activeThemeId = canonicalThemeId
  const subtleBorderWidth = colors.ui.monet ? 1 : StyleSheet.hairlineWidth
  const foldoutBodyStyle = { marginTop: 10, paddingHorizontal: 0, paddingVertical: 2, gap: 10 }
  const foldoutCardStyle = (gap = 10): ViewStyle => ({
    // Foldouts remain on the canvas; their actual fields own the surfaces.
    borderRadius: canonicalThemeId === 'liquid-glass' ? 12 : 0,
    padding: canonicalThemeId === 'minimal' ? 4 : 8,
    backgroundColor: 'transparent',
    borderWidth: 0,
    borderBottomWidth: canonicalThemeId === 'material' || canonicalThemeId === 'liquid-glass' ? subtleBorderWidth : 0,
    borderBottomColor: colors.ui.semantic.chrome.border,
    gap,
  })
  const foldoutMotion = sectionMotion.transition
  const systemStatusNotificationDescription = useMemo(
    () => describeSystemStatusNotification(systemStatusNotificationStatus, t),
    [systemStatusNotificationStatus, t]
  )
  const showSystemStatusNotificationSettingsAction = systemStatusNotificationStatus?.available === true && systemStatusNotificationStatus.granted === false
  const showPromotedNotificationSettingsAction =
    systemStatusNotificationStatus?.available === true &&
    systemStatusNotificationStatus.granted === true &&
    systemStatusNotificationStatus.promotedNotificationsAvailable === true &&
    systemStatusNotificationStatus.canPostPromotedNotifications === false
  const apkUpdateChannel = settings.apkUpdateChannel ?? 'stable'
  const updatingApk = apkUpdateStage != null
  const googlePlayDistribution = isGooglePlayDistribution()
  const updateActionLabel = apkUpdateStage ? t(updateStageLabelKey(apkUpdateStage)) : t('settings.checkApk')
  const updateProgressDetail = apkUpdateStage
    ? activeApkRelease
      ? formatApkUpdateProgressDetail(apkUpdateStage, activeApkRelease, apkInstallProgress, t)
      : t('settings.apkUpdateProgressChecking')
    : null
  const updateProgressPercent = apkUpdateStage === 'downloading' ? apkInstallProgress?.percent ?? 0 : 0
  const updateProgressIndeterminate = apkUpdateStage != null && (
    apkUpdateStage !== 'downloading' || apkInstallProgress?.percent == null
  )
  useFocusEffect(useCallback(() => {
    apkFocusedRef.current = true
    setCancellingApk(false)
    setApkUpdateStage(null)
    setActiveApkRelease(null)
    setApkInstallProgress(null)
    return () => {
      apkFocusedRef.current = false
      apkOperationRef.current?.abort()
      apkOperationRef.current = null
      if (apkUpdateFeedbackClearTimerRef.current) clearTimeout(apkUpdateFeedbackClearTimerRef.current)
      const owner = apkNotificationOwnerRef.current
      apkNotificationOwnerRef.current = null
      if (owner) {
        apkDialogRef.current.dismissBanner(APK_UPDATE_BANNER_ID)
        void loadAndroidStatusNotification()
          .then(({ clearAndroidStatusNotification }) => clearAndroidStatusNotification({ owner }))
          .catch(() => undefined)
      }
    }
  }, [panel, apkUpdateChannel]))
  useFocusEffect(useCallback(() => {
    const scope = { panel, controller: new AbortController(), busy: false }
    systemStatusNotificationScope.current = scope
    setSystemStatusNotificationBusy(false)
    if (panel === 'advanced') void refreshSystemStatusNotificationStatus(scope.controller.signal)
    return () => {
      scope.controller.abort()
      if (systemStatusNotificationScope.current === scope) systemStatusNotificationScope.current = null
    }
  }, [panel, settings.systemStatusNotificationsEnabled]))

  useEffect(() => {
    if (!expandedGovernanceGroups.accessRules && !expandedGroups.diagnostics) return
    let cancelled = false
    void import('@/platform/native/runtimeLog').then(({ getRuntimeLogPath }) => {
      if (!cancelled) setRuntimeLogPath(getRuntimeLogPath())
    }).catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [expandedGovernanceGroups.accessRules, expandedGroups.diagnostics])

  useEffect(() => {
    if (!expandedGroups.governance || !expandedGovernanceGroups.observability || observabilityKeyLoaded) return
    let cancelled = false
    void getObservabilitySinkApiKey().then((apiKey) => {
      if (!cancelled) { observabilityKeyBaseline.current = apiKey ?? ''; replaceObservabilityKeyDraft(apiKey ?? ''); setObservabilityKeyLoaded(true); setObservabilityKeyError(undefined) }
    }).catch(() => { if (!cancelled) setObservabilityKeyError('load') })
    return () => {
      cancelled = true
    }
  }, [expandedGovernanceGroups.observability, expandedGroups.governance, getObservabilitySinkApiKey, observabilityReadAttempt])

  const { busy: dataBusy, failed: dataFailed, run: runDataOperation } = useSettingsOperation(panel)
  const dataActionFocus = useRef<{ target: HTMLElement; lifetime: AbortSignal } | undefined>(undefined)
  const [importCancellation, setImportCancellation] = useState<{ lifetime: AbortSignal; phase: 'selecting' | 'waiting'; cancel: () => void }>()
  const cancelImport = dataBusy && importCancellation && !importCancellation.lifetime.aborted ? importCancellation : undefined
  const waitingToRestore = cancelImport?.phase === 'waiting'
  useLayoutEffect(() => { if (!dataBusy) setImportCancellation(undefined) }, [dataBusy])
  useSettingsDraft(false, dataBusy, () => undefined)
  useEffect(() => {
    const pending = dataActionFocus.current
    if (dataBusy || !pending) return
    let frame: number | undefined
    const restoreAfterDialogs = () => {
      if (dataActionFocus.current !== pending || dialog.hasPendingDialogs() || frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        if (dataActionFocus.current !== pending || dialog.hasPendingDialogs()) return
        dataActionFocus.current = undefined
        const { target, lifetime } = pending
        if (lifetime.aborted || !target.isConnected) return
        const { activeElement, body } = target.ownerDocument
        if (!activeElement || activeElement === body) target.focus()
      })
    }
    // A dialog can open while its trigger is disabled and outlive the operation.
    const unsubscribe = dialog.subscribeDialogs(restoreAfterDialogs)
    restoreAfterDialogs()
    return () => {
      unsubscribe()
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [dataBusy, dialog])

  async function exportJson(signal: AbortSignal, options: PortableDataExportOptions = {}) {
    if (signal.aborted) return
    let result: PortableDataExportResult
    try {
      result = await exportPortableDataToJsonFile({
        ...options,
        selection: options.selection ?? { mode: 'full' },
        signal,
      })
    } catch (error) {
      if (signal.aborted) return
      const message = error instanceof ConversationRepositoryDataError ? t('settings.exportUnreadableConversations')
        : error instanceof UsageRecordRepositoryDataError ? t('settings.exportUnreadableUsage') : undefined
      if (!message) throw error
      dialog.notice({ title: t('settings.exportStopped'), message, tone: 'danger' })
      return
    }
    if (signal.aborted) return
    const tavernAudit = summarizeTavernExportAudit(result)
    const tavernAuditMessage = tavernAudit.hidden || tavernAudit.privatePending || tavernAudit.pending
      ? `\n\n${t('settings.exportTavernAuditNotice', tavernAudit)}`
      : ''
    const uri = result.publicUri ?? result.uri
    const browserDownload = uri.startsWith('blob:')
    const message = browserDownload
      ? t('settings.exportBrowserReadyMessage')
      : result.sharingFailed
        ? t('settings.exportDownloadsWithoutSharing')
        : t('settings.exportDoneMessage', { uri })
    dialog.notice({
      title: t(browserDownload ? 'settings.exportReady' : 'settings.exportDone'),
      message: `${message}${tavernAuditMessage}`,
      tone: result.sharingFailed ? 'amber' : 'mint',
    })
  }

  async function exportPrivateTavernJson(signal: AbortSignal) {
    const confirmation = new AbortController()
    const abort = () => confirmation.abort(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    privateExportConfirmation.current = confirmation
    try {
      let confirmed: boolean
      try {
        confirmed = await dialog.confirm({
          title: t('settings.exportTavernPrivateTitle'),
          message: t('settings.exportTavernPrivateMessage'),
          confirmLabel: t('settings.exportTavernPrivateConfirm'),
          cancelLabel: t('common.cancel'),
          tone: 'amber',
          signal: confirmation.signal,
        })
      } catch (error) {
        if (signal.aborted || confirmation.signal.aborted) return
        throw error
      }
      if (!confirmed || signal.aborted || confirmation.signal.aborted) return
      if (privateExportConfirmation.current === confirmation) privateExportConfirmation.current = undefined
      await exportJson(signal, { tavern: { includeHiddenMemory: true, includePendingWritebacks: true } })
    } finally {
      signal.removeEventListener('abort', abort)
      if (privateExportConfirmation.current === confirmation) privateExportConfirmation.current = undefined
    }
  }

  function togglePortableBackupCategory(category: PortableBackupCategory) {
    if (dataBusy) return
    setPortableBackupCategories((current) => current.includes(category)
      ? current.filter((item) => item !== category)
      : [...current, category])
  }

  async function exportSelectedJson(signal: AbortSignal) {
    if (!portableBackupCategories.length) return
    await exportJson(signal, {
      selection: { mode: 'selective', categories: [...portableBackupCategories] },
    })
  }

  function startDataAction(event: GestureResponderEvent, action: (signal: AbortSignal) => Promise<void>) {
    const target = focusedWebPressTarget(event)
    void runDataOperation(lifetime => {
      dataActionFocus.current = target ? { target, lifetime } : undefined
      return action(lifetime)
    })
  }

  async function importJson(lifetime: AbortSignal) {
    const controller = Platform.OS === 'web' ? new AbortController() : undefined
    const signal = controller?.signal ?? lifetime
    const abort = () => controller?.abort()
    let phase: 'selecting' | 'waiting' | undefined
    let cancelledWait = false
    let reviewExpired = false
    function showCancellation(next?: typeof phase) {
      phase = next
      if (lifetime.aborted) return
      setImportCancellation(next ? { lifetime, phase: next, cancel: () => {
        if (phase !== next || lifetime.aborted || signal.aborted) return
        cancelledWait = next === 'waiting'
        if (cancelledWait) showCancellation()
        abort()
      } } : undefined)
    }
    if (controller) {
      lifetime.addEventListener('abort', abort, { once: true })
      showCancellation('selecting')
    }
    try {
      const result = await importPortableDataFromJsonFile({
        signal,
        ...(controller ? {
          onFileSelectionSettled: () => {
            if (phase === 'selecting' && !signal.aborted) showCancellation()
          },
          onRestoreAdmitted: () => showCancellation(),
        } : {}),
        confirmRestore: async (preview) => {
          if (signal.aborted) return false
          const confirmation = new AbortController()
          const abortReview = () => confirmation.abort(signal.reason)
          signal.addEventListener('abort', abortReview, { once: true })
          restoreConfirmation.current = confirmation
          try {
            let confirmed: boolean
            try {
              confirmed = await dialog.confirm({
                title: t('settings.restorePreviewTitle'),
                message: formatPortableRestorePreview(preview, t),
                confirmLabel: t('settings.restorePreviewConfirm'),
                cancelLabel: t('common.cancel'),
                tone: 'amber',
                signal: confirmation.signal,
                renderBody: () => <PortableRestoreReview preview={preview} />,
              })
            } catch (error) {
              if (signal.aborted || confirmation.signal.aborted) {
                reviewExpired = true
                return false
              }
              throw error
            }
            if (signal.aborted || confirmation.signal.aborted) {
              reviewExpired = true
              return false
            }
            if (confirmed && controller) showCancellation('waiting')
            return confirmed
          } finally {
            signal.removeEventListener('abort', abortReview)
            if (restoreConfirmation.current === confirmation) restoreConfirmation.current = undefined
          }
        },
      })
      if (lifetime.aborted || (signal.aborted && !cancelledWait) || reviewExpired) return
      if (result.ok && result.kind === 'mem0') {
        const confirmation = new AbortController()
        const abortReview = () => confirmation.abort(signal.reason)
        signal.addEventListener('abort', abortReview, { once: true })
        importedMemoryConfirmation.current = confirmation
        try {
          let reviewNow: boolean
          try {
            reviewNow = await dialog.confirm({
              title: t('settings.importDone'),
              message: importResultMessage(result, t),
              confirmLabel: t('settings.reviewImportedMemories'),
              cancelLabel: t('settings.reviewImportedMemoriesLater'),
              tone: 'mint',
              signal: confirmation.signal,
            })
          } catch (error) {
            if (signal.aborted || confirmation.signal.aborted) return
            throw error
          }
          if (!reviewNow || signal.aborted || confirmation.signal.aborted) return
          if (importedMemoryConfirmation.current === confirmation) importedMemoryConfirmation.current = undefined
          pushSettingsChildRoute('/settings/memory', { focus: 'review' })
        } finally {
          signal.removeEventListener('abort', abortReview)
          if (importedMemoryConfirmation.current === confirmation) importedMemoryConfirmation.current = undefined
        }
        return
      }
      const settingsRefreshPending = result.ok && result.kind === 'islemind' && result.settingsRefreshPending
      const title = result.ok ? 'settings.importDone'
        : result.reason === 'recovery_required' ? 'settings.importRecoveryRequiredTitle' : 'settings.importSkipped'
      dialog.notice({
        title: t(title),
        message: settingsRefreshPending ? t('settings.importSettingsRefreshPendingMessage') : importResultMessage(result, t),
        tone: result.ok && !settingsRefreshPending ? 'mint' : 'amber',
      })
    } finally {
      phase = undefined
      if (controller) lifetime.removeEventListener('abort', abort)
    }
  }

  function confirmMaintenance(kind: 'reset' | 'clear') {
    if (deletingConversations) return
    void maintenanceOperation.run(async signal => {
      setMaintenanceOutcome(null)
      const confirmation = new AbortController()
      const abort = () => confirmation.abort(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      maintenanceConfirmation.current = confirmation
      try {
        let confirmed: boolean
        try {
          confirmed = await dialog.confirm({
            title: t(kind === 'reset' ? 'settings.resetSettings' : 'settings.clearData'),
            message: t(kind === 'reset' ? 'maintenanceExperience.resetScope' : 'maintenanceExperience.clearScope'),
            tone: 'danger', signal: confirmation.signal,
            confirmLabel: t(kind === 'reset' ? 'settings.reset' : 'settings.clearData'),
            cancelLabel: t('common.cancel'),
          })
        } catch (error) {
          if (signal.aborted || confirmation.signal.aborted) return
          throw error
        }
        if (!confirmed || signal.aborted || confirmation.signal.aborted) return
        if (maintenanceConfirmation.current === confirmation) maintenanceConfirmation.current = undefined
        try {
          if (kind === 'reset') await resetPersistedSettings(signal)
          else await clearPortableApplicationData()
        } catch (error) {
          if (!(error instanceof PortableImportRecoveryPendingError)) throw error
          if (!signal.aborted) setMaintenanceOutcome(kind === 'reset' ? 'resetRecoveryPending' : 'clearRecoveryPending')
          return
        }
        if (!signal.aborted) setMaintenanceOutcome(kind === 'reset' ? 'resetDone' : 'clearDone')
      } finally {
        signal.removeEventListener('abort', abort)
        if (maintenanceConfirmation.current === confirmation) maintenanceConfirmation.current = undefined
      }
    })
  }

  async function saveObservabilitySinkApiKey(clear = false) {
    const signal = observabilityLifetime.current?.signal
    if (!observabilityKeyLoaded || observabilitySaveLock.current || !signal || signal.aborted) return
    const draft = latestObservabilityKeyDraft.current
    const next = clear ? '' : draft.value.trim()
    observabilitySaveLock.current = true
    setSavingObservabilitySinkApiKey(true)
    setObservabilityKeyError(undefined)
    try {
      const current = await getObservabilitySinkApiKey()
      if (signal.aborted) return
      // The key command can persist its value before the settings flag fails.
      // Retrying that same reviewed value is safe; a different key still conflicts.
      if ((current ?? '') !== observabilityKeyBaseline.current && (current ?? '') !== next) { setObservabilityKeyError('conflict'); return }
      await setObservabilitySinkApiKey(next)
      if (signal.aborted) return
      // A retry can follow a successful secure write but failed settings flush.
      observabilityKeyBaseline.current = next
      await flushPersistedSettings()
      const saved = await getObservabilitySinkApiKey()
      if (signal.aborted) return
      if ((saved ?? '') !== next) { setObservabilityKeyError('conflict'); return }
      if (latestObservabilityKeyDraft.current === draft) replaceObservabilityKeyDraft(next)
      setDiagnostics(null)
      dialog.toast({ title: t(next ? 'settings.observabilitySinkApiKeySaved' : 'settings.observabilitySinkApiKeyCleared'), tone: next ? 'mint' : 'amber' })
    } catch {
      if (!signal.aborted) setObservabilityKeyError('saveFailed')
    } finally {
      observabilitySaveLock.current = false
      if (!signal.aborted) setSavingObservabilitySinkApiKey(false)
    }
  }

  function cancelApkUpdateFeedbackClear() {
    if (!apkUpdateFeedbackClearTimerRef.current) return
    clearTimeout(apkUpdateFeedbackClearTimerRef.current)
    apkUpdateFeedbackClearTimerRef.current = null
  }

  function dismissApkUpdateFeedback() {
    cancelApkUpdateFeedbackClear()
    dialog.dismissBanner(APK_UPDATE_BANNER_ID)
    const owner = apkNotificationOwnerRef.current
    apkNotificationOwnerRef.current = null
    if (!owner) return
    void loadAndroidStatusNotification()
      .then(({ clearAndroidStatusNotification }) => clearAndroidStatusNotification({ owner }))
      .catch(() => undefined)
  }

  function publishApkUpdateProgress(
    stage: ApkUpdateUiStage,
    release: ApkReleaseInfo | null = null,
    progress: ApkInstallProgress | null = null,
  ) {
    cancelApkUpdateFeedbackClear()
    const owner = apkNotificationOwnerRef.current ?? createApkNotificationOwner()
    apkNotificationOwnerRef.current = owner
    const title = t(updateStageLabelKey(stage))
    const detail = release
      ? formatApkUpdateProgressDetail(stage, release, progress, t)
      : t('settings.apkUpdateProgressChecking')
    const determinate = stage === 'downloading' && progress?.percent != null
    const percent = determinate ? Math.min(100, Math.max(0, progress.percent ?? 0)) : 0
    dialog.banner({
      id: APK_UPDATE_BANNER_ID,
      title,
      message: detail,
      tone: stage === 'checking' ? 'default' : stage === 'opening-installer' ? 'mint' : 'amber',
    })
    void loadAndroidStatusNotification()
      .then(async ({ updateAndroidStatusNotification }) => {
        if (!apkFocusedRef.current || apkNotificationOwnerRef.current !== owner) return
        await updateAndroidStatusNotification({
          state: 'running',
          title,
          message: detail,
          shortText: determinate ? `${percent}%` : title,
          deepLink: 'islemind://settings',
          progress: determinate ? percent / 100 : 0,
          indeterminate: !determinate,
          ongoing: true,
          requestPromotedOngoing: stage !== 'checking',
          foregroundService: stage !== 'checking',
        }, { enabled: settings.systemStatusNotificationsEnabled === true, owner })
      })
      .catch(() => undefined)
  }

  function publishApkUpdateTerminalFeedback(options: {
    title: string
    message: string
    tone: 'mint' | 'amber' | 'danger'
    installFlow?: boolean
  }) {
    cancelApkUpdateFeedbackClear()
    const owner = apkNotificationOwnerRef.current ?? createApkNotificationOwner()
    apkNotificationOwnerRef.current = owner
    dialog.banner({
      id: APK_UPDATE_BANNER_ID,
      title: options.title,
      message: options.message,
      tone: options.tone,
    })
    void loadAndroidStatusNotification()
      .then(async ({ updateAndroidStatusNotification }) => {
        if (!apkFocusedRef.current || apkNotificationOwnerRef.current !== owner) return
        await updateAndroidStatusNotification({
          state: options.tone === 'danger' ? 'error' : 'completed',
          title: options.title,
          message: options.message,
          shortText: options.title,
          deepLink: 'islemind://settings',
          progress: options.tone === 'mint' ? 1 : undefined,
          indeterminate: false,
          ongoing: false,
          requestPromotedOngoing: false,
          foregroundService: options.installFlow === true,
        }, { enabled: settings.systemStatusNotificationsEnabled === true, owner })
      })
      .catch(() => undefined)
    apkUpdateFeedbackClearTimerRef.current = setTimeout(() => {
      if (!apkFocusedRef.current || apkNotificationOwnerRef.current !== owner) return
      apkUpdateFeedbackClearTimerRef.current = null
      dialog.dismissBanner(APK_UPDATE_BANNER_ID)
      if (apkNotificationOwnerRef.current === owner) apkNotificationOwnerRef.current = null
      void loadAndroidStatusNotification()
        .then(({ clearAndroidStatusNotification }) => clearAndroidStatusNotification({ owner }))
        .catch(() => undefined)
    }, APK_UPDATE_FEEDBACK_CLEAR_DELAY_MS)
  }

  async function checkApkUpdate() {
    if (!apkFocusedRef.current || apkOperationRef.current) return
    const controller = new AbortController()
    apkOperationRef.current = controller
    const finishManualCheck = beginManualApkUpdateCheck(controller.signal)
    const checkedChannel = useSettingsStore.getState().settings.apkUpdateChannel ?? 'stable'
    let approvalCaptured = false
    const unsubscribeChannel = useSettingsStore.subscribe((state) => {
      if (!approvalCaptured && (state.settings.apkUpdateChannel ?? 'stable') !== checkedChannel) controller.abort()
    })
    controller.signal.addEventListener('abort', unsubscribeChannel, { once: true })
    const isCurrent = () => apkFocusedRef.current && apkOperationRef.current === controller
    setCancellingApk(false)
    setApkUpdateStage('checking')
    setActiveApkRelease(null)
    setApkInstallProgress(null)
    try {
      publishApkUpdateProgress('checking')
      const { checkLatestApkRelease } = await import('@/platform/native/androidApkUpdates')
      if (!isCurrent() || controller.signal.aborted) return
      const result = await checkLatestApkRelease({ channel: checkedChannel, signal: controller.signal })
      if (!isCurrent() || controller.signal.aborted) return
      if (result.status === 'available' || result.status === 'unavailable') {
        updateSettings({ lastApkUpdateCheckAt: Date.now(), lastApkUpdateCheckChannel: checkedChannel })
      }
      if (result.status !== 'available' || !result.release) {
        const message = result.status === 'error'
          ? `${result.message}\n${t('settings.updateRetryNotSuppressed')}`
          : result.message
        dialog.notice({
          title: result.status === 'error' ? t('settings.apkCheckFailed') : t('settings.noNewApk'),
          message,
          tone: result.status === 'error' ? 'danger' : result.status === 'unsupported' ? 'amber' : 'mint',
        })
        publishApkUpdateTerminalFeedback({
          title: result.status === 'error' ? t('settings.apkCheckFailed') : t('settings.noNewApk'),
          message,
          tone: result.status === 'error' ? 'danger' : result.status === 'unsupported' ? 'amber' : 'mint',
        })
        return
      }
      setActiveApkRelease(result.release)
      dismissApkUpdateFeedback()
      const approved = await promptApkUpdate(result.release, result.currentVersion ?? getSettingsVersionSnapshot(), {
        signal: controller.signal,
        onApproved: () => { approvalCaptured = true },
      })
      // Captured approval outlives this screen; unapproved requests do not.
      if (!isCurrent() && !approvalCaptured) return
      if (!approved) {
        if (isCurrent()) dismissApkUpdateFeedback()
        return
      }
      finishManualCheck()
      if (isCurrent()) dismissApkUpdateFeedback()
      // Confirmed delivery belongs to the mounted root across route changes.
      void apkUpdateDeliverySession.install(approved).then((accepted) => {
        if (!accepted && apkFocusedRef.current) dialog.notice({ title: t('updates.installInProgress'), message: t('updates.cancelBeforeReplacing'), tone: 'amber' })
      }).catch(() => { if (apkFocusedRef.current) dialog.notice({ title: t('settings.apkUpdateFailed'), tone: 'danger' }) })
    } catch (error) {
      if (isCurrent() && !controller.signal.aborted) {
        dismissApkUpdateFeedback()
        dialog.notice({ title: t('settings.apkUpdateFailed'), message: userFacingErrorDetail(error), tone: 'danger' })
      }
    } finally {
      controller.signal.removeEventListener('abort', unsubscribeChannel)
      if (!controller.signal.aborted) unsubscribeChannel()
      finishManualCheck()
      if (isCurrent()) {
        if (controller.signal.aborted && apkNotificationOwnerRef.current) dismissApkUpdateFeedback()
        apkOperationRef.current = null
        setCancellingApk(false)
        setApkUpdateStage(null)
        setActiveApkRelease(null)
        setApkInstallProgress(null)
      }
    }
  }

  function toggleAutoCheck() {
    const next = !(settings.autoUpdateCheckEnabled ?? true)
    updateSettings({ autoUpdateCheckEnabled: next }, { savedTitle: t(next ? 'settings.autoCheckOn' : 'settings.autoCheckOff') })
  }

  function toggleNeverRemindUpdates() {
    const next = settings.neverRemindUpdates !== true
    updateSettings({ neverRemindUpdates: next }, { savedTitle: t(next ? 'updates.remindersDisabled' : 'updates.remindersEnabled') })
  }

  async function runSystemStatusNotificationAction(action: (signal: AbortSignal) => Promise<void>) {
    const scope = systemStatusNotificationScope.current
    if (!scope || scope.panel !== panel || scope.controller.signal.aborted || scope.busy) return
    scope.busy = true
    setSystemStatusNotificationBusy(true)
    try {
      await action(scope.controller.signal)
    } finally {
      scope.busy = false
      if (systemStatusNotificationScope.current === scope && !scope.controller.signal.aborted) setSystemStatusNotificationBusy(false)
    }
  }

  async function toggleSystemStatusNotifications() {
    await runSystemStatusNotificationAction(async signal => {
      const next = settings.systemStatusNotificationsEnabled !== true
      if (!next) {
        updateSettings({ systemStatusNotificationsEnabled: false })
        void loadAndroidStatusNotification()
          .then(({ clearAndroidStatusNotification }) => clearAndroidStatusNotification())
          .catch(() => undefined)
        void refreshSystemStatusNotificationStatus(signal)
        dialog.toast({ title: t('settings.systemStatusNotificationsOff'), tone: 'amber' })
        return
      }

      const androidStatusNotification = await loadAndroidStatusNotification().catch(() => null)
      if (signal.aborted) return
      if (!androidStatusNotification || !androidStatusNotification.androidStatusNotificationsAvailable()) {
        updateSettings({ systemStatusNotificationsEnabled: false })
        void refreshSystemStatusNotificationStatus(signal)
        dialog.toast({
          title: t('settings.systemStatusNotificationsUnavailable'),
          message: t('settings.systemStatusNotificationsPermissionDeniedMessage'),
          tone: 'danger',
        })
        return
      }

      const permission = await androidStatusNotification.requestAndroidStatusNotificationPermission({
        title: t('settings.systemStatusNotificationsPermissionTitle'),
        message: t('settings.systemStatusNotificationsPermissionMessage'),
        buttonPositive: t('common.confirm'),
        buttonNegative: t('common.cancel'),
      })
      if (signal.aborted) return
      // A permission result supersedes older status reads in this visit.
      systemStatusNotificationStatusRequest.current = null
      setSystemStatusNotificationStatus(permission)
      if (!permission.granted) {
        updateSettings({ systemStatusNotificationsEnabled: false })
        dialog.toast({
          title: t('settings.systemStatusNotificationsPermissionDenied'),
          message: t('settings.systemStatusNotificationsPermissionDeniedMessage'),
          tone: 'danger',
        })
        return
      }

      updateSettings({ systemStatusNotificationsEnabled: true })
      void refreshSystemStatusNotificationStatus(signal)
      dialog.toast({ title: t('settings.systemStatusNotificationsOn'), message: t('settings.systemStatusNotificationsDescription'), tone: 'mint' })
    })
  }

  async function openSystemStatusNotificationSettings(target: AndroidStatusNotificationSettingsTarget) {
    await runSystemStatusNotificationAction(async signal => {
      const androidStatusNotification = await loadAndroidStatusNotification().catch(() => null)
      if (signal.aborted) return
      const result = androidStatusNotification
        ? await androidStatusNotification.openAndroidStatusNotificationSettings(target)
        : { opened: false, target, reason: 'unavailable' as const }
      if (signal.aborted) return
      if (!result.opened) {
        dialog.toast({
          title: t('settings.systemStatusNotificationsSettingsUnavailable'),
          message: result.reason === 'unsupported_api'
            ? t('settings.systemStatusNotificationsPromotedSettingsUnsupportedMessage')
            : t('settings.systemStatusNotificationsSettingsUnavailableMessage'),
          tone: 'danger',
        })
        return
      }

      const status = await refreshSystemStatusNotificationStatus(signal)
      if (!status || signal.aborted) return
      dialog.toast({
        title: t('settings.systemStatusNotificationsSettingsReturned'),
        message: describeSystemStatusNotification(status, t),
        tone: status.granted ? 'mint' : 'amber',
      })
    })
  }

  async function refreshSystemStatusNotificationStatus(signal: AbortSignal) {
    if (signal.aborted) return
    const request = { signal }
    systemStatusNotificationStatusRequest.current = request
    const isCurrent = () => !request.signal.aborted && systemStatusNotificationStatusRequest.current === request
    const androidStatusNotification = await loadAndroidStatusNotification().catch(() => null)
    if (!isCurrent()) return
    const status = androidStatusNotification
      ? await androidStatusNotification.getAndroidStatusNotificationPermissionStatus()
      : { available: false, granted: false, backgroundReliable: false, reason: 'unavailable' as const }
    if (!isCurrent()) return
    setSystemStatusNotificationStatus(status)
    return status
  }

  function toggleExpandedGovernanceGroup(group: SettingsGovernanceGroup) {
    setExpandedGovernanceGroups((current) => ({ ...current, [group]: !current[group] }))
  }

  function openRuntimeRepairTask(task: RuntimeRepairTask) {
    switch (task.target.kind) {
      case 'provider-settings':
        openRuntimeRepairSettingsRoute('/settings/providers', task)
        return
      case 'tool-settings':
        openRuntimeRepairSettingsRoute('/settings/mcp', task)
        return
      case 'context-settings':
        openRuntimeRepairSettingsRoute('/settings/context', task)
        return
      case 'plugin-settings':
        openRuntimeRepairSettingsRoute('/settings/skills', task)
        return
      case 'agent-settings':
        openRuntimeRepairSettingsRoute('/settings/skills', task)
        return
      case 'session-affinity-settings':
      case 'compact-settings':
        router.push({ pathname: '/settings/system/governance', params: { section: task.target.kind === 'session-affinity-settings' ? 'governance.sessionAffinityTtlMs' : 'governance.remoteCompactMode' } } as never)
        dialog.toast({
          title: t('settings.runtimeRepairOpened'),
          message: formatRuntimeRepairTaskScope(task),
          tone: task.severity === 'critical' ? 'danger' : task.severity === 'warning' ? 'amber' : 'mint',
        })
        return
      case 'retry-chat':
        openRuntimeRepairChat(task)
        return
    }
  }

  function openRuntimeRepairSettingsRoute(pathname: RuntimeRepairSettingsRoute, task: RuntimeRepairTask) {
    pushSettingsChildRoute(pathname, runtimeRepairRouteParams(task))
  }

  function openRuntimeRepairChat(task: RuntimeRepairTask) {
    const conversationId = task.target.conversationId
    if (conversationId?.trim()) {
      // The focused chat route loads this exact record and handles failed or missing reads.
      router.push({ pathname: '/chat/[id]', params: { id: encodeConversationRouteParam(conversationId), returnTo: 'settings', ...runtimeRepairRouteParams(task) } })
      return
    }
    router.push('/')
    dialog.toast({
      title: t('settings.runtimeRepairChatUnavailable'),
      message: formatRuntimeRepairTaskScope(task),
      tone: 'amber',
    })
  }

  async function chooseLanguage(language: Language) {
    try {
      await setLanguage(language)
      await changeAppLanguage(language)
      dialog.toast({ title: t('settings.languageUpdated', { lng: language }), message: LANGUAGE_OPTIONS.find((item) => item.id === language)?.label, tone: 'mint' })
    } catch {
      dialog.toast({ title: t('settingsSubsystem.operationFailed'), tone: 'danger' })
    }
  }

  function updateSettingsList(key: 'providerAllowlist' | 'providerBlocklist' | 'modelAllowlist' | 'modelBlocklist', value: string) {
    const list = parseSettingsList(value)
    if (key === 'providerAllowlist') updateSettings({ providerAllowlist: list })
    if (key === 'providerBlocklist') updateSettings({ providerBlocklist: list })
    if (key === 'modelAllowlist') updateSettings({ modelAllowlist: list })
    if (key === 'modelBlocklist') updateSettings({ modelBlocklist: list })
  }

  function updatePositiveInteger(
    key: 'runtimeLogMaxBytes' | 'sessionConcurrencyLimit' | 'sessionQueueTimeoutMs' | 'upstreamRequestTimeoutMs' | 'upstreamMaxRetries' | 'upstreamCircuitBreakerFailureThreshold' | 'upstreamCircuitBreakerCooldownMs' | 'agentWorkflowMaxSteps' | 'agentWorkflowMaxToolCallsPerStep' | 'agentWorkflowOutputCharLimit' | 'remoteCompactThresholdTokens' | 'sessionAffinityTtlMs' | 'observabilitySinkAttributeLimit' | 'observabilitySinkAttributeStringLimit',
    value: string,
    fallback: number,
    min: number,
    max: number
  ) {
    const parsed = Number.parseInt(value, 10)
    const next = Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback
    if (key === 'runtimeLogMaxBytes') updateSettings({ runtimeLogMaxBytes: next })
    if (key === 'sessionConcurrencyLimit') updateSettings({ sessionConcurrencyLimit: next })
    if (key === 'sessionQueueTimeoutMs') updateSettings({ sessionQueueTimeoutMs: next })
    if (key === 'upstreamRequestTimeoutMs') updateSettings({ upstreamRequestTimeoutMs: next })
    if (key === 'upstreamMaxRetries') updateSettings({ upstreamMaxRetries: next })
    if (key === 'upstreamCircuitBreakerFailureThreshold') updateSettings({ upstreamCircuitBreakerFailureThreshold: next })
    if (key === 'upstreamCircuitBreakerCooldownMs') updateSettings({ upstreamCircuitBreakerCooldownMs: next })
    if (key === 'agentWorkflowMaxSteps') updateSettings({ agentWorkflowMaxSteps: next })
    if (key === 'agentWorkflowMaxToolCallsPerStep') updateSettings({ agentWorkflowMaxToolCallsPerStep: next })
    if (key === 'agentWorkflowOutputCharLimit') updateSettings({ agentWorkflowOutputCharLimit: next })
    if (key === 'remoteCompactThresholdTokens') updateSettings({ remoteCompactThresholdTokens: next })
    if (key === 'sessionAffinityTtlMs') updateSettings({ sessionAffinityTtlMs: next })
    if (key === 'observabilitySinkAttributeLimit') updateSettings({ observabilitySinkAttributeLimit: next })
    if (key === 'observabilitySinkAttributeStringLimit') updateSettings({ observabilitySinkAttributeStringLimit: next })
  }

  function updateRemoteCompactThreshold(value: string) {
    const parsed = Number.parseFloat(value)
    const next = Number.isFinite(parsed) ? Math.max(0.1, Math.min(2, parsed)) : 0.8
    updateSettings({ remoteCompactThreshold: next })
  }

  async function refreshRuntimeDiagnostics() {
    await diagnosticsOperation.run(async signal => {
      const { emitPluginManifestCatalogSnapshotEvent, loadPluginManifestCatalogSnapshot } = await import('@/bootstrap/pluginManifest')
      if (signal.aborted) return
      const catalog = await loadPluginManifestCatalogSnapshot()
      if (signal.aborted) return
      await emitPluginManifestCatalogSnapshotEvent(catalog, 'settings-diagnostics-refresh')
      if (signal.aborted) return
      const { buildRuntimeDiagnosticsSummary } = await import('@/bootstrap/runtimeDiagnostics')
      if (signal.aborted) return
      const summary = await buildRuntimeDiagnosticsSummary({ providers, settings })
      if (signal.aborted) return
      setDiagnostics(summary)
      setPluginCatalog(catalog)
      setDiagnosticsCheckedAt(Date.now())
    })
  }

  async function copyRuntimeLogTail(signal: AbortSignal) {
    if (signal.aborted || (Platform.OS === 'web' && isWebClipboardWritePending())) return
    try {
      const { readRuntimeLogText } = await import('@/platform/native/runtimeLog')
      if (signal.aborted) return
      const text = await readRuntimeLogText()
      if (signal.aborted || (Platform.OS === 'web' && isWebClipboardWritePending())) return
      if (await writeClipboardText(text || t('settings.runtimeLogEmpty')) !== true) throw new Error(t('chat.clipboardUnavailable'))
      if (!signal.aborted) dialog.toast({ title: t('settings.runtimeLogCopied'), tone: 'mint' })
    } catch (error) {
      if (!signal.aborted) dialog.toast({
        title: t('settings.runtimeLogCopyFailed'),
        message: userFacingErrorDetail(error),
        tone: 'danger',
      })
    }
  }

  async function shareRuntimeLogFile(signal: AbortSignal) {
    try {
      const [{ getRuntimeLogInfo }, Sharing] = await Promise.all([
        import('@/platform/native/runtimeLog'),
        import('expo-sharing'),
      ])
      if (signal.aborted) return
      const logInfo = await getRuntimeLogInfo()
      if (signal.aborted) return
      if (!logInfo.exists || logInfo.size <= 0) {
        await copyRuntimeLogTail(signal)
        return
      }
      if (await Sharing.isAvailableAsync()) {
        if (signal.aborted) return
        await Sharing.shareAsync(logInfo.path, { mimeType: 'application/json', dialogTitle: t('settings.runtimeLogShare') })
        return
      }
      await copyRuntimeLogTail(signal)
    } catch (error) {
      if (!signal.aborted) dialog.toast({
        title: t('settings.runtimeLogShareFailed'),
        message: userFacingErrorDetail(error),
        tone: 'danger',
      })
    }
  }

  async function clearRuntimeLogFile(signal: AbortSignal) {
    if (signal.aborted) return
    const confirmation = new AbortController()
    const abort = () => confirmation.abort(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    logClearConfirmation.current = confirmation
    try {
      const confirmed = await dialog.confirm({ title: t('settings.runtimeLogClear'),
        message: t('maintenanceExperience.clearLogScope'), tone: 'danger', signal: confirmation.signal,
        confirmLabel: t('settings.runtimeLogClear'), cancelLabel: t('common.cancel') })
      if (!confirmed || signal.aborted || confirmation.signal.aborted) return
      const { clearRuntimeLog } = await import('@/platform/native/runtimeLog')
      if (signal.aborted || confirmation.signal.aborted) return
      if (logClearConfirmation.current === confirmation) logClearConfirmation.current = undefined
      await clearRuntimeLog()
      if (!signal.aborted) {
        setDiagnostics(null)
        setDiagnosticsCheckedAt(null)
        dialog.toast({ title: t('settings.runtimeLogCleared'), tone: 'amber' })
      }
    } catch (error) {
      if (!signal.aborted && !confirmation.signal.aborted) dialog.toast({
        title: t('settings.runtimeLogClearFailed'),
        message: userFacingErrorDetail(error),
        tone: 'danger',
      })
    } finally {
      signal.removeEventListener('abort', abort)
      if (logClearConfirmation.current === confirmation) logClearConfirmation.current = undefined
    }
  }

  return (
    <>
        <View style={{ width: '100%', maxWidth: 860, alignSelf: 'center' }}>
        {Object.keys(fieldSession.entries).length ? <IsleButton label={t(Object.values(fieldSession.entries).some(entry => entry?.error) ? 'settingsWorkspace.error' : 'settingsWorkspace.unsaved')} onPress={() => {
          const groups = Object.keys(fieldSession.entries).map(key => SETTINGS_DESTINATIONS.find(entry => entry.section === `governance.${key}`)?.parentSection).filter(Boolean)
          setExpandedGovernanceGroups(current => Object.fromEntries(Object.keys(current).map(key => [key, key === groups[0]])) as typeof current)
        }} /> : null}
      <AnimatePresence>
      {controlView === 'system' && expandedGroups.appearance ? (
        <MotiView
          key="appearance-foldout"
          testID="settings-appearance-foldout"
          from={target ? undefined : sectionMotion.from}
          animate={sectionMotion.animate}
          exit={sectionMotion.exit}
          transition={foldoutMotion}
          style={foldoutBodyStyle}
        >
          <View testID="settings-appearance-page" style={{ gap: 24 }}>
          <View testID="settings-appearance-status" style={{ gap: 8 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Text style={{ flex: 1, minWidth: 0, color: colors.textSecondary, fontSize: 13, lineHeight: 20 }}>{t('settings.appearanceImmediateHint')}</Text>
              <FeedbackGlyph phase={appearance.busy ? 'pending' : appearance.saved ? 'success' : 'idle'}
                label={appearance.busy ? t('settingsWorkspace.saving') : appearance.saved ? t('settings.appearanceApplied') : undefined}
                testID="settings-appearance-status-glyph" />
            </View>
            {appearance.error ? <Text accessibilityRole="alert" style={{ color: colors.ui.tone.danger.foreground, fontSize: 14, lineHeight: 21 }}>{t(`settingsWorkspace.${appearance.error}`)}</Text> : null}
          </View>
          <SettingsSection id="mode" style={{ gap: 12 }}><SettingsInlineLabel
            title={t('settings.themeMode')}
            detail={t('settings.themeModeCurrent', { value: settings.theme === 'system' ? t('settings.themeSystem') : settings.theme === 'dark' ? t('settings.themeDark') : t('settings.themeLight') })}
          />
          <RadioGroup testID="settings-theme-mode-group" accessibilityLabel={t('settings.themeMode')} style={{ flexDirection: actionCompact ? 'column' : 'row', gap: 8 }}>
            {(['light', 'dark', 'system'] satisfies ThemeMode[]).map((item) => (
              <ThemeModeCard
                key={item}
                label={item === 'system' ? t('settings.themeSystem') : item === 'dark' ? t('settings.themeDark') : t('settings.themeLight')}
                active={appearance.draft.theme === item}
                disabled={appearance.busy}
                onPress={(event) => { void appearance.choose({ theme: item }, event) }}
                testID={`settings-theme-mode-${item}`}
              />
            ))}
          </RadioGroup>
          </SettingsSection>
          <SettingsSection id="theme" style={{ gap: 12 }}><SettingsInlineLabel
            title={t('settings.themeFamily')}
            detail={t('settings.themeFamilyCurrent', { value: t(THEME_FAMILY_OPTIONS.find((item) => item.id === activeThemeId)?.labelKey ?? 'settings.themeMinimal') })}
          />
          <RadioGroup testID="settings-theme-family-group" accessibilityLabel={t('settings.themeFamily')} style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
            {THEME_FAMILY_OPTIONS.map((item) => (
              <ThemeFamilyCard
                key={item.id}
                themeId={item.id}
                label={t(item.labelKey)}
                detail={t(item.detailKey)}
                active={appearance.draft.themeId === item.id}
                compact={actionCompact}
                disabled={appearance.busy}
                onPress={(event) => { void appearance.choose({ themeId: item.id }, event) }}
                testID={`settings-theme-family-${item.id}`}
              />
            ))}
          </RadioGroup>
          </SettingsSection>
          <SettingsSection id="accent" style={{ gap: 12, paddingTop: 20, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border }}><SettingsInlineLabel
            title={t('settings.themeAccent')}
            detail={settings.themeAccent ?? t('settings.themeAccentDefault')}
          />
          <SettingsThemeAccentControl
            key={accentEditorRevision}
            value={appearance.draft.themeAccent}
            draftRef={themeAccentDraft}
            disabled={appearance.busy}
            previewOnly
            onChange={(themeAccent) => appearance.edit({ themeAccent })}
            onRawDirtyChange={setRawAccentDirty}
          />
          </SettingsSection>
          <SettingsSection id="theme.preview" style={{ gap: 10 }}>
            <AppearancePreview selection={appearance.draft} />
            <View ref={appearancePreviewHint} testID="settings-appearance-preview-hint" tabIndex={Platform.OS === 'web' ? -1 : undefined}>
              <Text style={{ color: colors.textSecondary, fontSize: 13, lineHeight: 20 }}>{t('settings.appearancePreviewHint')}</Text>
            </View>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              <IsleButton testID="settings-appearance-apply" label={t('settings.applyAppearance')} busy={appearance.busy}
                feedbackPhase={appearance.busy ? 'pending' : 'idle'} icon={foreground => <AppIcon name="check" size={16} color={foreground} />}
                disabled={appearance.busy || !appearance.dirty || appearance.error === 'conflict'} onPress={(event) => { void appearance.apply(event) }} />
              {appearance.dirty || rawAccentDirty || appearance.error ? <IsleButton label={t('settingsWorkspace.reload')} disabled={appearance.busy} onPress={(event) => {
                // The reload button disappears once the draft is cleared.
                if (focusedWebPressTarget(event)) (appearancePreviewHint.current as unknown as HTMLElement | null)?.focus()
                appearance.discard()
              }} /> : null}
            </View>
          </SettingsSection>
          <SettingsSection id="background" style={{ gap: 12, paddingTop: 20, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border }}>
          {backgroundEnvironment.layerCount === 0 ? (
            <View testID="settings-background-plain">
              <SettingsInlineLabel title={t('settings.backgroundPlain')} detail={t('settings.backgroundPlainDetail')} />
            </View>
          ) : (
          <><SettingsInlineLabel
            title={t('settings.backgroundEnvironment')}
            detail={t('settings.backgroundEnvironmentDetail')}
          />
          <RadioGroup testID="settings-background-variation-group" accessibilityLabel={t('settings.backgroundVariation')} style={{ gap: 6 }}>
            <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '700' }}>{t('settings.backgroundVariation')}</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {BACKGROUND_VARIATION_OPTIONS.map((item) => (
                <IslePressable key={item.id} haptic accessibilityRole="radio" accessibilityState={{ checked: (settings.backgroundVariation ?? 'daily') === item.id }} aria-checked={(settings.backgroundVariation ?? 'daily') === item.id} onPress={() => updateSettings({ backgroundVariation: item.id })} style={settingsChipPressableStyle}>
                  <IsleChip active={(settings.backgroundVariation ?? 'daily') === item.id}>{t(item.labelKey)}</IsleChip>
                </IslePressable>
              ))}
            </View>
          </RadioGroup>
          {(settings.backgroundVariation ?? 'daily') === 'preset' ? (
            <RadioGroup testID="settings-background-preset-group" accessibilityLabel={t('settings.backgroundVariationPreset')} style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {[0, 1, 2, 3].map((preset) => (
                <IslePressable key={preset} haptic accessibilityRole="radio" accessibilityState={{ checked: (settings.backgroundPreset ?? 0) === preset }} aria-checked={(settings.backgroundPreset ?? 0) === preset} onPress={() => updateSettings({ backgroundPreset: preset })} style={settingsChipPressableStyle}>
                  <IsleChip active={(settings.backgroundPreset ?? 0) === preset}>{String(preset + 1)}</IsleChip>
                </IslePressable>
              ))}
            </RadioGroup>
          ) : null}
          <RadioGroup testID="settings-background-motion-group" accessibilityLabel={t('settings.backgroundMotion')} style={{ gap: 6 }}>
            <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '700' }}>{t('settings.backgroundMotion')}</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {BACKGROUND_MOTION_OPTIONS.map((item) => (
                <IslePressable key={item.id} haptic accessibilityRole="radio" accessibilityState={{ checked: backgroundEnvironment.motion === item.id }} aria-checked={backgroundEnvironment.motion === item.id} onPress={() => updateSettings({ backgroundMotion: item.id })} style={settingsChipPressableStyle}>
                  <IsleChip active={backgroundEnvironment.motion === item.id}>{t(item.labelKey)}</IsleChip>
                </IslePressable>
              ))}
            </View>
          </RadioGroup>
          <RadioGroup testID="settings-background-intensity-group" accessibilityLabel={t('settings.backgroundIntensity')} style={{ gap: 6 }}>
            <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '700' }}>{t('settings.backgroundIntensity')}</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {BACKGROUND_INTENSITY_OPTIONS.map((item) => (
                <IslePressable key={item.id} haptic accessibilityRole="radio" accessibilityState={{ checked: (settings.backgroundIntensity ?? 'low') === item.id }} aria-checked={(settings.backgroundIntensity ?? 'low') === item.id} onPress={() => updateSettings({ backgroundIntensity: item.id })} style={settingsChipPressableStyle}>
                  <IsleChip active={(settings.backgroundIntensity ?? 'low') === item.id}>{t(item.labelKey)}</IsleChip>
                </IslePressable>
              ))}
            </View>
          </RadioGroup>
          </>
          )}
          </SettingsSection>
          <SettingsSection id="language" style={{ gap: 12, paddingTop: 20, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border }}><SettingsInlineLabel
            title={t('settings.language')}
            detail={t('settings.languageCurrent', { value: LANGUAGE_OPTIONS.find((item) => item.id === settings.language)?.label ?? settings.language })}
          />
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {LANGUAGE_OPTIONS.map((item) => (
              <IslePressable key={item.id} haptic accessibilityLabel={item.label} accessibilityState={{ selected: settings.language === item.id }} onPress={() => void chooseLanguage(item.id)} style={settingsChipPressableStyle}>
                <IsleChip active={settings.language === item.id}>{item.label}{settings.language === item.id ? ' ✓' : ''}</IsleChip>
              </IslePressable>
            ))}
          </View>
          </SettingsSection>
          </View>
</MotiView>
      ) : null}
      </AnimatePresence>

      {controlView === 'system' ? (
      <>
      <AnimatePresence>
        {expandedGroups.data ? (
          <MotiView
            key="data-transfer-foldout"
            from={target ? undefined : sectionMotion.from}
            animate={sectionMotion.animate}
            exit={sectionMotion.exit}
            transition={foldoutMotion}
            style={foldoutBodyStyle}
          >
<View testID="settings-data-actions" style={{ gap: 20, marginBottom: 20 }}>
  <SettingsCapabilityCard title={t('maintenanceExperience.backupTitle')} description={t('maintenanceExperience.backupHint')}>
    <DataButton label={t('settings.exportJson')} icon={foreground => <AppIcon name="download" color={foreground} size={18} />} disabled={dataBusy} onPress={event => startDataAction(event, exportJson)} />
  </SettingsCapabilityCard>
  <SettingsCapabilityCard title={t('maintenanceExperience.restoreTitle')} description={t('maintenanceExperience.restoreHint')}>
    <IsleButton testID="portable-import-action" block tone="soft" label={t(waitingToRestore ? 'settings.cancelRestoreWait' : cancelImport ? 'common.cancel' : 'settings.importJson')}
      icon={foreground => <AppIcon name={cancelImport ? 'close' : 'upload'} color={foreground} size={18} />}
      disabled={dataBusy && !cancelImport} onPress={cancelImport?.cancel ?? (event => startDataAction(event, importJson))} />
  </SettingsCapabilityCard>
</View>
{dataBusy || dataFailed ? <Text testID="portable-import-status" accessibilityLiveRegion="polite" style={{ color: dataFailed ? colors.ui.tone.danger.foreground : colors.textSecondary }}>{t(dataFailed ? 'settingsSubsystem.operationFailed' : waitingToRestore ? 'settings.waitingToRestore' : 'common.loading')}</Text> : null}
<SettingsTaskWorkspace inline tasks={[
 { id: 'selected-export', title: t('settings.exportSelectedJson'), description: t('settingsUx.selectedExportHint'), icon: 'list-check', content: <><SettingsInlineLabel
              title={t('settings.backupCategories')}
              detail={t('settings.backupCategoryCount', { count: portableBackupCategories.length })}
            />
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {PORTABLE_BACKUP_CATEGORY_OPTIONS.map((option) => {
                const active = portableBackupCategories.includes(option.id)
                const toggle = () => togglePortableBackupCategory(option.id)
                return (
                  <IslePressable
                    key={option.id}
                    haptic
                    accessibilityRole="checkbox"
                    accessibilityLabel={t(option.labelKey)}
                    disabled={dataBusy}
                    accessibilityState={{ checked: active, disabled: dataBusy }}
                    onPress={toggle}
                    // React Native Web's press handler only activates buttons with Space.
                    {...(Platform.OS === 'web' ? { onKeyDown: (event: { key: string; repeat: boolean; preventDefault: () => void }) => {
                      if (event.key !== ' ') return
                      event.preventDefault()
                      if (!event.repeat) toggle()
                    } } : {})}
                    style={settingsChipPressableStyle}
                  >
                    <IsleChip active={active}>{t(option.labelKey)}</IsleChip>
                  </IslePressable>
                )
              })}
            </View>
            {dataFailed ? <Text accessibilityRole="alert" style={{ color: colors.ui.tone.danger.foreground, fontSize: 14, lineHeight: 22 }}>{t('settingsSubsystem.operationFailed')}</Text> : null}
            <DataButton
              label={t('settings.exportSelectedJson')}
              icon={foreground => <AppIcon name="download" color={foreground} size={18} />}
              disabled={dataBusy || !portableBackupCategories.length}
              onPress={event => startDataAction(event, exportSelectedJson)}
            />
            <Text style={{ color: colors.textTertiary, fontSize: 14, fontWeight: '700', lineHeight: 20 }}>
              {t('settings.importExportDescription')}
            </Text>
          </> },
 { id: 'private-export', title: t('settings.exportTavernPrivateJson'), description: t('settings.exportTavernPrivateMessage'), icon: 'shield', content: <IsleButton label={t('settings.exportTavernPrivateJson')} disabled={dataBusy} onPress={event => startDataAction(event, exportPrivateTavernJson)} /> },
]} />
</MotiView>
        ) : null}
      </AnimatePresence>

      <AnimatePresence>
        {expandedGroups.advanced ? (
          <MotiView
            key="advanced-settings-foldout"
            from={target ? undefined : sectionMotion.from}
            animate={sectionMotion.animate}
            exit={sectionMotion.exit}
            transition={foldoutMotion}
            style={{ gap: 8 }}
          >
        {!expandedGroups.diagnostics && !expandedGroups.governance && !expandedGroups.updates && !expandedGroups.danger ? (
        <View style={foldoutBodyStyle}>
          <SettingsToggleRow
            icon={<AppIcon name="activity" color={featureToggleIconColor(colors, settings.systemStatusNotificationsEnabled === true)} size={18} strokeWidth={appIconStroke.bold} />}
            title={t('settings.systemStatusNotifications')}
            description={systemStatusNotificationDescription}
            active={settings.systemStatusNotificationsEnabled === true}
            busy={systemStatusNotificationBusy}
            onPress={() => void toggleSystemStatusNotifications()}
            first
          />
          {showSystemStatusNotificationSettingsAction || showPromotedNotificationSettingsAction ? (
            <View style={{ flexDirection: actionCompact ? 'column' : 'row', flexWrap: actionCompact ? 'nowrap' : 'wrap', gap: 8, paddingTop: 2, alignItems: actionCompact ? 'stretch' : 'center' }}>
              {showSystemStatusNotificationSettingsAction ? (
                <IsleButton
                  compact
                  label={t('settings.systemStatusNotificationsOpenSettings')}
                  disabled={systemStatusNotificationBusy}
                  icon={foreground => <AppIcon name="settings" color={foreground} size={14} />}
                  onPress={() => void openSystemStatusNotificationSettings('notifications')}
                  style={actionCompact ? { alignSelf: 'stretch' } : { alignSelf: 'flex-start', minWidth: 0 }}
                />
              ) : null}
              {showPromotedNotificationSettingsAction ? (
                <IsleButton
                  compact
                  label={t('settings.systemStatusNotificationsOpenPromotedSettings')}
                  disabled={systemStatusNotificationBusy}
                  icon={foreground => <AppIcon name="settings" color={foreground} size={14} />}
                  onPress={() => void openSystemStatusNotificationSettings('promoted')}
                  style={actionCompact ? { alignSelf: 'stretch' } : { alignSelf: 'flex-start', minWidth: 0 }}
                />
              ) : null}
            </View>
          ) : null}
        </View>
        ) : null}
        <AnimatePresence>
        {expandedGroups.diagnostics ? (
          <MotiView
            key="diagnostics-foldout"
            from={target ? undefined : sectionMotion.from}
            animate={sectionMotion.animate}
            exit={sectionMotion.exit}
            transition={foldoutMotion}
            style={foldoutBodyStyle}
          >
            <SettingsCapabilityCard title={t('maintenanceExperience.diagnosticsTitle')} description={t('maintenanceExperience.diagnosticsHint')}
              metadata={<IsleChip tone={diagnosticsOperation.failed ? 'amber' : 'default'}>{t(refreshingDiagnostics ? 'settings.runtimeDiagnosticsRefreshing' : diagnostics ? 'settings.runtimeDiagnosticsReady' : 'settings.runtimeDiagnosticsIdle')}</IsleChip>}>
              {diagnosticsCheckedAt ? <Text style={{ color: colors.textSecondary, fontSize: 13, lineHeight: 21 }}>{t('maintenanceExperience.checkedAt', { time: new Date(diagnosticsCheckedAt).toLocaleString(i18n.language) })}</Text> : null}
              {diagnosticsOperation.failed ? <Text accessibilityRole="alert" style={{ color: colors.ui.tone.danger.foreground, fontSize: 14, lineHeight: 22 }}>{t(diagnostics ? 'maintenanceExperience.diagnosticsStale' : 'settings.runtimeDiagnosticsRefreshFailed')}</Text> : null}
              <IsleButton testID="settings-diagnostics-run" label={t(refreshingDiagnostics ? 'settings.runtimeDiagnosticsRefreshing' : diagnostics ? 'settings.runtimeDiagnosticsRefresh' : 'settings.runtimeDiagnosticsRun')}
                busy={refreshingDiagnostics} disabled={refreshingDiagnostics || logOperation.busy} onPress={() => void refreshRuntimeDiagnostics()}
                icon={foreground => <AppIcon name="activity" color={foreground} size={18} />} />
            </SettingsCapabilityCard>
            {diagnostics?.timeline.repairPlan.tasks.length ? (
              <RuntimeRepairTaskActions repairPlan={diagnostics.timeline.repairPlan} onOpenTask={openRuntimeRepairTask} />
            ) : null}
            {diagnostics ? <View style={{ gap: 12 }}>
              <IsleDisclosure title={t('settings.runtimeDiagnosticDetails')} summary={t('settings.runtimeDiagnosticsReady')}
                expanded={diagnosticDetailsOpen} onPress={() => setDiagnosticDetailsOpen(open => !open)} />
              {diagnosticDetailsOpen ? <RuntimeDiagnosticsDetails diagnostics={diagnostics} pluginCatalog={pluginCatalog} /> : null}
            </View> : null}
            <WorkspaceSurface role="task" testID="settings-runtime-log" style={{ gap: 12, marginTop: 12 }}>
              <Text accessibilityRole="header" style={[colors.design!.semantic.typography.title, { color: colors.text }]}>{t('settings.runtimeLogFile')}</Text>
              <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 22 }}>{diagnostics
                ? t('settings.runtimeLogState', { size: diagnostics.log.size, max: diagnostics.log.maxBytes })
                : t('maintenanceExperience.logUnknown')}</Text>
              <IsleButton label={t('settings.runtimeLogCopy')} busy={logCopyPending} disabled={logOperation.busy || refreshingDiagnostics || logCopyPending}
                icon={foreground => <AppIcon name="json" color={foreground} size={16} />} onPress={() => void logOperation.run(copyRuntimeLogTail)} />
              <IsleDisclosure title={t('maintenanceExperience.logDetails')} expanded={logDetailsOpen} onPress={() => setLogDetailsOpen(open => !open)} />
              {logDetailsOpen ? <View style={{ gap: 12 }}>
                <Text selectable style={{ color: colors.textSecondary, fontSize: 13, lineHeight: 21 }}>{diagnostics?.log.path ?? runtimeLogPath ?? '—'}</Text>
                <View style={{ flexDirection: narrowLayout ? 'column' : 'row', flexWrap: 'wrap', gap: 8 }}>
                  <IsleButton label={t('settings.runtimeLogShare')} disabled={logOperation.busy || refreshingDiagnostics}
                    icon={foreground => <AppIcon name="upload" color={foreground} size={16} />} onPress={() => void logOperation.run(shareRuntimeLogFile)} />
                  <IsleButton label={t('settings.runtimeLogClear')} tone="danger" disabled={logOperation.busy || refreshingDiagnostics}
                    icon={foreground => <AppIcon name="delete" color={foreground} size={16} />} onPress={() => void logOperation.run(clearRuntimeLogFile)} />
                </View>
              </View> : null}
            </WorkspaceSurface>
          </MotiView>
        ) : null}
        </AnimatePresence>

        <AnimatePresence>
        {expandedGroups.governance ? (
          <MotiView
            key="governance-foldout"
            from={target ? undefined : sectionMotion.from}
            animate={sectionMotion.animate}
            exit={sectionMotion.exit}
            transition={foldoutMotion}
            style={foldoutBodyStyle}
          >
<Text style={[colors.design!.semantic.typography.body, { color: colors.textSecondary, marginBottom: 16 }]}>{t('maintenanceExperience.governanceHint')}</Text>
<SettingsTaskWorkspace inline value={Object.entries(expandedGovernanceGroups).find(([, open]) => open)?.[0] ?? null} onTaskChange={id => setExpandedGovernanceGroups({ routing: id === 'routing', workflow: id === 'workflow', observability: id === 'observability', runtimeLimits: id === 'runtimeLimits', requestShaping: id === 'requestShaping', accessRules: id === 'accessRules' })} tasks={[{ id: 'routing', title: t('settingsUx.governance.routing'), description: t('settingsUx.governanceHints.routing'), icon: 'shield', targets: SETTINGS_DESTINATIONS.filter(entry => entry.parentSection === 'routing').map(entry => entry.section!), content: <>
            <SettingsSection id="governance.transportMode"><SegmentedSetting
              label={t('settings.transportMode')}
              options={TRANSPORT_OPTIONS}
              value={settings.transportMode ?? 'auto'}
              onChange={(transportMode) => updateSettings({ transportMode })}
            /></SettingsSection>
            <SettingsSection id="governance.remoteCompactMode"><SegmentedSetting
              label={t('settings.remoteCompactMode')}
              options={REMOTE_COMPACT_OPTIONS}
              value={settings.remoteCompactMode ?? 'auto'}
              onChange={(remoteCompactMode) => updateSettings({ remoteCompactMode })}
            /></SettingsSection>
            <View style={pairedFieldRowStyle}>
              <SettingsSection id="governance.remoteCompactThreshold" style={pairedFieldStyle}><SavedSettingsField session={fieldSession} settingKey="remoteCompactThreshold"
                label={t('settings.remoteCompactThreshold')}
                note={t('settings.remoteCompactThresholdNote')}
                value={String(settings.remoteCompactThreshold ?? 0.8)}
                normalize={normalizeRemoteCompactThresholdDraft}
                onCommit={updateRemoteCompactThreshold}
                inputProps={{ keyboardType: 'decimal-pad' }}
              /></SettingsSection>
              <SettingsSection id="governance.remoteCompactThresholdTokens" style={pairedFieldStyle}><SavedSettingsField session={fieldSession} settingKey="remoteCompactThresholdTokens"
                label={t('settings.remoteCompactThresholdTokens')}
                note={t('settings.remoteCompactThresholdTokensNote')}
                value={String(settings.remoteCompactThresholdTokens ?? 200000)}
                normalize={(value) => normalizeBoundedIntegerDraft(value, 200000, 1024, 4000000)}
                onCommit={(value) => updatePositiveInteger('remoteCompactThresholdTokens', value, 200000, 1024, 4000000)}
                inputProps={{ keyboardType: 'number-pad' }}
              /></SettingsSection>
            </View>
            <SettingsSection id="governance.payloadPolicyMode"><SegmentedSetting
              label={t('settings.payloadPolicyMode')}
              options={PAYLOAD_POLICY_OPTIONS}
              value={settings.payloadPolicyMode ?? 'warn'}
              onChange={(payloadPolicyMode) => updateSettings({ payloadPolicyMode })}
            /></SettingsSection>
            <View style={foldoutCardStyle(8)}>
              <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800' }}>{t('settings.policySummary')}</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7 }}>
                <IsleChip tone={(settings.payloadPolicyMode ?? 'warn') === 'block' ? 'amber' : 'default'}>
                  {t('settings.policyPayloadSummary', { mode: t(`settings.payload${(settings.payloadPolicyMode ?? 'warn') === 'off' ? 'Off' : (settings.payloadPolicyMode ?? 'warn') === 'warn' ? 'Warn' : 'Block'}`) })}
                </IsleChip>
                <IsleChip tone="default">{t('settings.policyBuiltInRules', { count: 4 })}</IsleChip>
                <IsleChip tone={(settings.providerBlocklist?.length ?? 0) || (settings.modelBlocklist?.length ?? 0) ? 'amber' : 'default'}>
                  {t('settings.policyBlockRules', { count: (settings.providerBlocklist?.length ?? 0) + (settings.modelBlocklist?.length ?? 0) })}
                </IsleChip>
                <IsleChip tone={(settings.providerAllowlist?.length ?? 0) || (settings.modelAllowlist?.length ?? 0) ? 'mint' : 'default'}>
                  {t('settings.policyAllowRules', { count: (settings.providerAllowlist?.length ?? 0) + (settings.modelAllowlist?.length ?? 0) })}
                </IsleChip>
              </View>
              <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>{t('settings.policySummaryNote')}</Text>
            </View>
            <SettingsSection id="governance.proxyMode"><SegmentedSetting
              label={t('settings.proxyMode')}
              options={PROXY_OPTIONS}
              value={settings.proxyMode ?? 'off'}
              onChange={(proxyMode) => updateSettings({ proxyMode })}
            /></SettingsSection>
            <SettingsSection id="governance.proxyBaseUrl"><SavedSettingsField session={fieldSession} settingKey="proxyBaseUrl"
              label={t('settings.proxyBaseUrl')}
              note={t('settings.proxyBaseUrlNote')}
              value={settings.proxyBaseUrl ?? ''}
              normalize={normalizeTrimmedDraft}
              onCommit={(proxyBaseUrl) => updateSettings({ proxyBaseUrl })}
              inputProps={{
                placeholder: 'https://proxy.example/upstream',
                autoCapitalize: 'none',
                autoCorrect: false,
              }}
            /></SettingsSection>
            <View style={foldoutCardStyle(6)}>
              <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800' }}>{t('settings.compactExecutionPolicy')}</Text>
              <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>
                {t('settings.compactExecutionPolicyNote')}
              </Text>
            </View>
          </> },
{ id: 'observability', title: t('settingsUx.governance.observability'), description: t('settingsUx.governanceHints.observability'), icon: 'shield', targets: SETTINGS_DESTINATIONS.filter(entry => entry.parentSection === 'observability').map(entry => entry.section!), content: <>
            <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800' }}>{t('settings.observabilitySinkSettings')}</Text>
            <SettingsSection id="governance.observabilitySinkMode"><SegmentedSetting
              label={t('settings.observabilitySinkMode')}
              options={OBSERVABILITY_SINK_MODE_OPTIONS}
              value={settings.observabilitySinkMode ?? 'off'}
              onChange={(observabilitySinkMode) => updateSettings({ observabilitySinkMode })}
            /></SettingsSection>
            <SettingsSection id="governance.observabilitySinkTarget"><SegmentedSetting
              label={t('settings.observabilitySinkTarget')}
              options={OBSERVABILITY_SINK_TARGET_OPTIONS}
              value={settings.observabilitySinkTarget ?? 'opentelemetry'}
              onChange={(observabilitySinkTarget) => updateSettings({ observabilitySinkTarget })}
            /></SettingsSection>
            <SettingsSection id="governance.observabilitySinkEndpointUrl"><SavedSettingsField session={fieldSession} settingKey="observabilitySinkEndpointUrl"
              label={t('settings.observabilitySinkEndpointUrl')}
              note={t('settings.observabilitySinkEndpointUrlNote')}
              value={settings.observabilitySinkEndpointUrl ?? ''}
              normalize={normalizeTrimmedDraft}
              onCommit={(observabilitySinkEndpointUrl) => updateSettings({ observabilitySinkEndpointUrl })}
              inputProps={{
                placeholder: 'https://otel.example/v1/traces',
                autoCapitalize: 'none',
                autoCorrect: false,
              }}
            /></SettingsSection>
            <SettingsSection id="governance.observabilitySinkHighFrequencyMode"><SegmentedSetting
              label={t('settings.observabilitySinkHighFrequencyMode')}
              options={OBSERVABILITY_SINK_HIGH_FREQUENCY_OPTIONS}
              value={settings.observabilitySinkHighFrequencyExportMode ?? 'coalesced'}
              onChange={(observabilitySinkHighFrequencyExportMode) => updateSettings({ observabilitySinkHighFrequencyExportMode })}
            /></SettingsSection>
            <View style={pairedFieldRowStyle}>
              <SettingsSection id="governance.observabilitySinkAttributeLimit" style={pairedFieldStyle}><SavedSettingsField session={fieldSession} settingKey="observabilitySinkAttributeLimit"
                label={t('settings.observabilitySinkAttributeLimit')}
                value={String(settings.observabilitySinkAttributeLimit ?? 48)}
                normalize={(value) => normalizeBoundedIntegerDraft(value, 48, 1, 64)}
                onCommit={(value) => updatePositiveInteger('observabilitySinkAttributeLimit', value, 48, 1, 64)}
                inputProps={{ keyboardType: 'number-pad' }}
              /></SettingsSection>
              <SettingsSection id="governance.observabilitySinkAttributeStringLimit" style={pairedFieldStyle}><SavedSettingsField session={fieldSession} settingKey="observabilitySinkAttributeStringLimit"
                label={t('settings.observabilitySinkAttributeStringLimit')}
                value={String(settings.observabilitySinkAttributeStringLimit ?? 160)}
                normalize={(value) => normalizeBoundedIntegerDraft(value, 160, 1, 512)}
                onCommit={(value) => updatePositiveInteger('observabilitySinkAttributeStringLimit', value, 160, 1, 512)}
                inputProps={{ keyboardType: 'number-pad' }}
              /></SettingsSection>
            </View>
            {observabilityKeyError ? <View style={{ gap: 8 }}>
              <Text accessibilityRole="alert" style={{ color: colors.ui.tone.danger.foreground, fontSize: 14, lineHeight: 22 }}>{t(observabilityKeyError === 'load' ? 'maintenanceExperience.keyLoadFailed' : `settingsWorkspace.${observabilityKeyError}`)}</Text>
              <IsleButton label={t(observabilityKeyError === 'load' ? 'maintenanceExperience.retryKeyLoad' : 'settingsWorkspace.reload')} disabled={savingObservabilitySinkApiKey} onPress={() => {
                setObservabilityKeyLoaded(false); setObservabilityReadAttempt(value => value + 1)
              }} />
            </View> : null}
            <SettingsSection id="governance.observabilitySinkApiKey"><IsleField
              label={t('settings.observabilitySinkApiKey')}
              note={t('settings.observabilitySinkApiKeyNote')}
              inputProps={{
                value: observabilitySinkApiKeyDraft,
                editable: observabilityKeyLoaded && !savingObservabilitySinkApiKey,
                onChangeText: replaceObservabilityKeyDraft,
                secureTextEntry: true,
                autoCapitalize: 'none',
                autoCorrect: false,
                placeholder: t('settings.observabilitySinkApiKeyPlaceholder'),
              }}
            /></SettingsSection>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
              <IsleButton
                label={savingObservabilitySinkApiKey ? t('settings.observabilitySinkApiKeySaving') : t('settings.observabilitySinkApiKeySave')}
                compact
                icon={foreground => <AppIcon name="provider-key" color={foreground} size={15} />}
                onPress={() => void saveObservabilitySinkApiKey()}
                disabled={!observabilityKeyLoaded || savingObservabilitySinkApiKey || observabilityKeyError === 'conflict'}
              />
              <IsleButton
                label={t('settings.observabilitySinkApiKeyClear')}
                compact
                tone="danger"
                icon={foreground => <AppIcon name="delete" color={foreground} size={15} />}
                onPress={() => void saveObservabilitySinkApiKey(true)}
                disabled={!observabilityKeyLoaded || savingObservabilitySinkApiKey || observabilityKeyError === 'conflict' || (!observabilitySinkApiKeyDraft && settings.observabilitySinkApiKeyConfigured !== true)}
              />
              <IsleChip tone={settings.observabilitySinkApiKeyConfigured === true ? 'mint' : 'default'}>
                {settings.observabilitySinkApiKeyConfigured === true ? t('settings.observabilitySinkApiKeyConfigured') : t('settings.observabilitySinkApiKeyMissing')}
              </IsleChip>
            </View>
            <View style={{ gap: 10 }}>
              <IsleToggle
                title={t('settings.observabilitySinkUserOptIn')}
                active={settings.observabilitySinkUserOptIn === true}
                onPress={() => updateSettings({ observabilitySinkUserOptIn: settings.observabilitySinkUserOptIn !== true })}
              />
              <IsleToggle
                title={t('settings.observabilitySinkWorkspaceConsent')}
                active={settings.observabilitySinkWorkspaceConsent === true}
                onPress={() => updateSettings({ observabilitySinkWorkspaceConsent: settings.observabilitySinkWorkspaceConsent !== true })}
              />
              <IsleToggle
                title={t('settings.observabilitySinkDevelopmentOnly')}
                active={settings.observabilitySinkDevelopmentOnly === true}
                onPress={() => updateSettings({ observabilitySinkDevelopmentOnly: settings.observabilitySinkDevelopmentOnly !== true })}
              />
            </View>
          </> },
{ id: 'runtimeLimits', title: t('settingsUx.governance.runtimeLimits'), description: t('settingsUx.governanceHints.runtimeLimits'), icon: 'shield', targets: SETTINGS_DESTINATIONS.filter(entry => entry.parentSection === 'runtimeLimits').map(entry => entry.section!), content: <>
            <View style={pairedFieldRowStyle}>
              <SettingsSection id="governance.sessionConcurrencyLimit" style={pairedFieldStyle}><SavedSettingsField session={fieldSession} settingKey="sessionConcurrencyLimit"
                label={t('settings.sessionConcurrencyLimit')}
                value={String(settings.sessionConcurrencyLimit ?? 1)}
                normalize={(value) => normalizeBoundedIntegerDraft(value, 1, 1, 8)}
                onCommit={(value) => updatePositiveInteger('sessionConcurrencyLimit', value, 1, 1, 8)}
                inputProps={{ keyboardType: 'number-pad' }}
              /></SettingsSection>
              <SettingsSection id="governance.sessionQueueTimeoutMs" style={pairedFieldStyle}><SavedSettingsField session={fieldSession} settingKey="sessionQueueTimeoutMs"
                label={t('settings.sessionQueueTimeoutMs')}
                value={String(settings.sessionQueueTimeoutMs ?? 1500)}
                normalize={(value) => normalizeBoundedIntegerDraft(value, 1500, 0, 30000)}
                onCommit={(value) => updatePositiveInteger('sessionQueueTimeoutMs', value, 1500, 0, 30000)}
                inputProps={{ keyboardType: 'number-pad' }}
              /></SettingsSection>
            </View>
            <View style={foldoutCardStyle()}>
              <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800' }}>{t('settings.sessionAffinitySettings')}</Text>
              <IsleToggle
                icon={foreground => <AppIcon name="provider-key" color={foreground} size={18} />}
                title={t('settings.sessionAffinityEnabled')}
                description={t('settings.sessionAffinityEnabledDescription')}
                active={settings.sessionAffinityEnabled === true}
                onPress={() => updateSettings({ sessionAffinityEnabled: settings.sessionAffinityEnabled !== true })}
              />
              <SettingsSection id="governance.sessionAffinityTtlMs"><SavedSettingsField session={fieldSession} settingKey="sessionAffinityTtlMs"
                label={t('settings.sessionAffinityTtlMs')}
                note={t('settings.sessionAffinityTtlMsNote')}
                value={String(settings.sessionAffinityTtlMs ?? 1800000)}
                normalize={(value) => normalizeBoundedIntegerDraft(value, 1800000, 60000, 86400000)}
                onCommit={(value) => updatePositiveInteger('sessionAffinityTtlMs', value, 1800000, 60000, 86400000)}
                inputProps={{ keyboardType: 'number-pad' }}
              /></SettingsSection>
            </View>
            <View style={foldoutCardStyle()}>
              <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800' }}>{t('settings.retryTimeoutSettings')}</Text>
              <View style={pairedFieldRowStyle}>
                <SettingsSection id="governance.upstreamRequestTimeoutMs" style={pairedFieldStyle}><SavedSettingsField session={fieldSession} settingKey="upstreamRequestTimeoutMs"
                  label={t('settings.upstreamRequestTimeoutMs')}
                  value={String(settings.upstreamRequestTimeoutMs ?? 60000)}
                  normalize={(value) => normalizeBoundedIntegerDraft(value, 60000, 5000, 300000)}
                  onCommit={(value) => updatePositiveInteger('upstreamRequestTimeoutMs', value, 60000, 5000, 300000)}
                  inputProps={{ keyboardType: 'number-pad' }}
                /></SettingsSection>
                <SettingsSection id="governance.upstreamMaxRetries" style={pairedFieldStyle}><SavedSettingsField session={fieldSession} settingKey="upstreamMaxRetries"
                  label={t('settings.upstreamMaxRetries')}
                  value={String(settings.upstreamMaxRetries ?? 1)}
                  normalize={(value) => normalizeBoundedIntegerDraft(value, 1, 0, 5)}
                  onCommit={(value) => updatePositiveInteger('upstreamMaxRetries', value, 1, 0, 5)}
                  inputProps={{ keyboardType: 'number-pad' }}
                /></SettingsSection>
              </View>
              <IsleToggle
                title={t('settings.upstreamCircuitBreakerEnabled')}
                active={settings.upstreamCircuitBreakerEnabled !== false}
                onPress={() => updateSettings({ upstreamCircuitBreakerEnabled: settings.upstreamCircuitBreakerEnabled === false })}
              />
              <View style={pairedFieldRowStyle}>
                <SettingsSection id="governance.upstreamCircuitBreakerFailureThreshold" style={pairedFieldStyle}><SavedSettingsField session={fieldSession} settingKey="upstreamCircuitBreakerFailureThreshold"
                  label={t('settings.upstreamCircuitBreakerFailureThreshold')}
                  value={String(settings.upstreamCircuitBreakerFailureThreshold ?? 3)}
                  normalize={(value) => normalizeBoundedIntegerDraft(value, 3, 1, 20)}
                  onCommit={(value) => updatePositiveInteger('upstreamCircuitBreakerFailureThreshold', value, 3, 1, 20)}
                  inputProps={{ keyboardType: 'number-pad' }}
                /></SettingsSection>
                <SettingsSection id="governance.upstreamCircuitBreakerCooldownMs" style={pairedFieldStyle}><SavedSettingsField session={fieldSession} settingKey="upstreamCircuitBreakerCooldownMs"
                  label={t('settings.upstreamCircuitBreakerCooldownMs')}
                  value={String(settings.upstreamCircuitBreakerCooldownMs ?? 60000)}
                  normalize={(value) => normalizeBoundedIntegerDraft(value, 60000, 1000, 3600000)}
                  onCommit={(value) => updatePositiveInteger('upstreamCircuitBreakerCooldownMs', value, 60000, 1000, 3600000)}
                  inputProps={{ keyboardType: 'number-pad' }}
                /></SettingsSection>
              </View>
            </View>
          </> },
{ id: 'requestShaping', title: t('settingsUx.governance.requestShaping'), description: t('settingsUx.governanceHints.requestShaping'), icon: 'shield', targets: SETTINGS_DESTINATIONS.filter(entry => entry.parentSection === 'requestShaping').map(entry => entry.section!), content: <>
            <View style={foldoutCardStyle()}>
              <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800' }}>{t('settings.rectificationSettings')}</Text>
              <IsleToggle title={t('settings.requestRectificationEnabled')} active={settings.requestRectificationEnabled !== false} onPress={() => updateSettings({ requestRectificationEnabled: settings.requestRectificationEnabled === false })} />
              <IsleToggle title={t('settings.anthropicThinkingSignatureRectificationEnabled')} active={settings.anthropicThinkingSignatureRectificationEnabled !== false} onPress={() => updateSettings({ anthropicThinkingSignatureRectificationEnabled: settings.anthropicThinkingSignatureRectificationEnabled === false })} />
              <IsleToggle title={t('settings.anthropicThinkingBudgetRectificationEnabled')} active={settings.anthropicThinkingBudgetRectificationEnabled !== false} onPress={() => updateSettings({ anthropicThinkingBudgetRectificationEnabled: settings.anthropicThinkingBudgetRectificationEnabled === false })} />
            </View>
            <View style={foldoutCardStyle()}>
              <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800' }}>{t('settings.bedrockOptimizerSettings')}</Text>
              <IsleToggle title={t('settings.bedrockRequestOptimizerEnabled')} active={settings.bedrockRequestOptimizerEnabled === true} onPress={() => updateSettings({ bedrockRequestOptimizerEnabled: settings.bedrockRequestOptimizerEnabled !== true })} />
              <IsleToggle title={t('settings.thinkingOptimizerEnabled')} active={settings.thinkingOptimizerEnabled === true} onPress={() => updateSettings({ thinkingOptimizerEnabled: settings.thinkingOptimizerEnabled !== true })} />
              <IsleToggle title={t('settings.cacheInjectionEnabled')} active={settings.cacheInjectionEnabled === true} onPress={() => updateSettings({ cacheInjectionEnabled: settings.cacheInjectionEnabled !== true })} />
              <SettingsSection id="governance.cacheTtl"><SegmentedSetting label={t('settings.cacheTtl')} options={CACHE_TTL_OPTIONS} value={settings.cacheTtl ?? 'default'} onChange={(cacheTtl) => updateSettings({ cacheTtl })} /></SettingsSection>
            </View>
          </> },
{ id: 'accessRules', title: t('settingsUx.governance.accessRules'), description: t('settingsUx.governanceHints.accessRules'), icon: 'shield', targets: SETTINGS_DESTINATIONS.filter(entry => entry.parentSection === 'accessRules').map(entry => entry.section!), content: <>
            <IsleToggle
              title={t('settings.runtimeLogEnabled')}
              description={t('settings.runtimeLogDescription', { path: runtimeLogPath ?? '—' })}
              active={settings.runtimeLogEnabled === true}
              onPress={() => updateSettings({ runtimeLogEnabled: settings.runtimeLogEnabled !== true })}
            />
            <SettingsSection id="governance.runtimeLogMaxBytes"><SavedSettingsField session={fieldSession} settingKey="runtimeLogMaxBytes"
              label={t('settings.runtimeLogMaxBytes')}
              note={t('settings.runtimeLogMaxBytesNote')}
              value={String(settings.runtimeLogMaxBytes ?? 1048576)}
              normalize={(value) => normalizeBoundedIntegerDraft(value, 1048576, 4096, 10485760)}
              onCommit={(value) => updatePositiveInteger('runtimeLogMaxBytes', value, 1048576, 4096, 10485760)}
              inputProps={{ keyboardType: 'number-pad' }}
            /></SettingsSection>
            <SettingsSection id="governance.providerAllowlist"><SavedSettingsField session={fieldSession} settingKey="providerAllowlist"
              label={t('settings.providerAllowlist')}
              referenceOptions={providers.map(provider => ({ value: provider.id, label: resolveProviderDisplayName(provider, t('providerSettings.customProvider')) }))}
              note={t('settings.listRuleNote')}
              value={joinSettingsList(settings.providerAllowlist)}
              normalize={normalizeSettingsListDraft}
              onCommit={(value) => updateSettingsList('providerAllowlist', value)}
              commitOnSubmit={false}
              inputProps={{ autoCapitalize: 'none', autoCorrect: false, multiline: true, style: { minHeight: 48, maxHeight: 88 } }}
            /></SettingsSection>
            <SettingsSection id="governance.providerBlocklist"><SavedSettingsField session={fieldSession} settingKey="providerBlocklist"
              label={t('settings.providerBlocklist')}
              referenceOptions={providers.map(provider => ({ value: provider.id, label: resolveProviderDisplayName(provider, t('providerSettings.customProvider')) }))}
              note={t('settings.blocklistNote')}
              value={joinSettingsList(settings.providerBlocklist)}
              normalize={normalizeSettingsListDraft}
              onCommit={(value) => updateSettingsList('providerBlocklist', value)}
              commitOnSubmit={false}
              inputProps={{ autoCapitalize: 'none', autoCorrect: false, multiline: true, style: { minHeight: 48, maxHeight: 88 } }}
            /></SettingsSection>
            <SettingsSection id="governance.modelAllowlist"><SavedSettingsField session={fieldSession} settingKey="modelAllowlist"
              label={t('settings.modelAllowlist')}
              referenceOptions={providers.flatMap(provider => getProviderSelectableModels(provider).map(model => ({ value: model, label: model })))}
              note={t('settings.listRuleNote')}
              value={joinSettingsList(settings.modelAllowlist)}
              normalize={normalizeSettingsListDraft}
              onCommit={(value) => updateSettingsList('modelAllowlist', value)}
              commitOnSubmit={false}
              inputProps={{ autoCapitalize: 'none', autoCorrect: false, multiline: true, style: { minHeight: 48, maxHeight: 88 } }}
            /></SettingsSection>
            <SettingsSection id="governance.modelBlocklist"><SavedSettingsField session={fieldSession} settingKey="modelBlocklist"
              label={t('settings.modelBlocklist')}
              referenceOptions={providers.flatMap(provider => getProviderSelectableModels(provider).map(model => ({ value: model, label: model })))}
              note={t('settings.blocklistNote')}
              value={joinSettingsList(settings.modelBlocklist)}
              normalize={normalizeSettingsListDraft}
              onCommit={(value) => updateSettingsList('modelBlocklist', value)}
              commitOnSubmit={false}
              inputProps={{ autoCapitalize: 'none', autoCorrect: false, multiline: true, style: { minHeight: 48, maxHeight: 88 } }}
            /></SettingsSection>
          </> }, { id: 'workflow', title: t('preferences.agentWorkflow'), description: t('settingsUx.workflowHint'), icon: 'workflow', content: <IsleButton label={t('preferences.agentWorkflow')} onPress={() => pushSettingsChildRoute('/settings/preferences', { section: 'workflow' })} /> }]} />
</MotiView>
        ) : null}
        </AnimatePresence>

        <AnimatePresence>
        {expandedGroups.updates ? (
          <MotiView
            key="updates-foldout"
            from={target ? undefined : sectionMotion.from}
            animate={sectionMotion.animate}
            exit={sectionMotion.exit}
            transition={foldoutMotion}
            style={foldoutBodyStyle}
          >
            <WorkspaceSurface role="support" style={{ gap: 10 }}>
              <VersionRow label={t('settings.appVersion')} value={`${version.appVersion} (${version.buildVersion})`} />
              {!googlePlayDistribution ? <VersionRow label={t('settings.lastCheck')} value={formatSettingsUpdateCheckTime(settings, i18n.language, t)} /> : null}
            </WorkspaceSurface>
            {googlePlayDistribution ? (
              <>
                <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20 }}>{t('updates.googlePlayManaged')}</Text>
                <DataButton label={t('updates.openGooglePlay')} icon={foreground => <AppIcon name="external-link" color={foreground} size={18} />} onPress={() => {
                  void openGooglePlayListing().catch(() => dialog.toast({ title: t('updates.storeOpenFailed'), tone: 'danger' }))
                }} />
              </>
            ) : (
            <>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'stretch', gap: 10 }}>
              <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: narrowLayout ? '100%' : '45%', minWidth: 0 }}>
                <DataButton
                  label={updateActionLabel}
                  icon={foreground => updatingApk ? <HighFrameSpinner color={foreground} size={16} /> : <AppIcon name="device" color={foreground} size={18} />}
                  onPress={() => void checkApkUpdate()}
                  disabled={updatingApk}
                />
              </View>
            </View>
            {updateProgressDetail ? (
              <WorkspaceSurface role="task" style={{ gap: 8 }}>
                <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>{updateActionLabel}</Text>
                <IsleProgress
                  percent={updateProgressPercent}
                  size="small"
                  showInfo={!updateProgressIndeterminate}
                  infoPosition="right"
                  indeterminate={updateProgressIndeterminate}
                  accessibilityLabel={updateActionLabel}
                  style={{ marginTop: 8 }}
                />
                <Text style={{ marginTop: 4, color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '700' }}>{updateProgressDetail}</Text>
                {apkUpdateStage === 'downloading' || apkUpdateStage === 'verifying' ? (
                  <IsleButton label={t(cancellingApk ? 'updates.cancelling' : 'updates.cancelDownload')} tone="soft" disabled={cancellingApk} onPress={() => {
                    setCancellingApk(true)
                    apkOperationRef.current?.abort()
                  }} style={{ marginTop: 8 }} />
                ) : null}
              </WorkspaceSurface>
            ) : null}
            <SettingsSection id="apk-update-delivery">
              <ApkUpdateDeliverySettings />
            </SettingsSection>
            <WorkspaceSurface role="support" testID="settings-update-preferences" style={{ gap: 18, marginTop: 12 }}>
              <Text accessibilityRole="header" style={[colors.design!.semantic.typography.title, { color: colors.text }]}>{t('maintenanceExperience.updatePreferences')}</Text>
                <IsleToggle
                  icon={foreground => <AppIcon name="retry" color={foreground} size={18} />}
                  title={t('settings.autoCheck')}
                  active={settings.autoUpdateCheckEnabled ?? true}
                  onPress={toggleAutoCheck}
                />
            <SettingsSection id="apk-update-interval">
              <Text accessibilityRole="header" style={{ color: colors.text, fontSize: 14, fontWeight: '700' }}>{t('updates.checkInterval')}</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {([30, 60, 360, 1440] as const).map((minutes) => (
                  <IsleButton key={minutes} label={t(`updates.interval${minutes}`)}
                    tone={(settings.apkUpdateCheckIntervalMinutes ?? 1440) === minutes ? 'primary' : 'soft'}
                    onPress={() => updateSettings({ apkUpdateCheckIntervalMinutes: minutes })} />
                ))}
              </View>
            </SettingsSection>
            <SettingsSection id="apk-update-channel">
              <Text accessibilityRole="header" style={{ color: colors.text, fontSize: 14, fontWeight: '700' }}>{t('updates.channel')}</Text>
              <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20 }}>{t('updates.channelDescription')}</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {(['stable', 'every-release'] as const).map((channel) => (
                  <IsleButton key={channel} label={t(`updates.channel${channel === 'stable' ? 'Stable' : 'EveryRelease'}`)}
                    tone={apkUpdateChannel === channel ? 'primary' : 'soft'}
                    onPress={() => updateSettings({ apkUpdateChannel: channel })} />
                ))}
              </View>
            </SettingsSection>
            <IsleToggle
              icon={foreground => <AppIcon name="stop" color={foreground} size={18} />}
              title={t('settings.neverRemindUpdates')}
              description={t('settings.neverRemindUpdatesDescription')}
              active={settings.neverRemindUpdates === true}
              onPress={() => void toggleNeverRemindUpdates()}
            />
            </WorkspaceSurface>
            </>
            )}
          </MotiView>
        ) : null}
        </AnimatePresence>

        <AnimatePresence>
        {expandedGroups.danger ? (
          <MotiView
            key="danger-foldout"
            from={target ? undefined : sectionMotion.from}
            animate={sectionMotion.animate}
            exit={sectionMotion.exit}
            transition={foldoutMotion}
            style={foldoutBodyStyle}
          >
            <View testID="settings-maintenance-actions" style={{ gap: 20 }}>
              <Text style={[colors.design!.semantic.typography.body, { color: colors.textSecondary }]}>{t('maintenanceExperience.dangerHint')}</Text>
              <SettingsCapabilityCard title={t('conversation.deleteAll.title')} description={t('maintenanceExperience.conversationsScope')}>
                <DeleteAllConversationsButton disabled={maintenanceOperation.busy} onBusyChange={setDeletingConversations} />
              </SettingsCapabilityCard>
              <SettingsCapabilityCard title={t('settings.resetSettings')} description={t('maintenanceExperience.resetScope')}>
                <IsleButton label={t('settings.resetSettings')} tone="danger" disabled={maintenanceBusy} onPress={() => confirmMaintenance('reset')} />
              </SettingsCapabilityCard>
              <SettingsCapabilityCard title={t('settings.clearData')} description={t('maintenanceExperience.clearScope')}>
                <IsleButton label={t('settings.clearData')} tone="danger" disabled={maintenanceBusy} onPress={() => confirmMaintenance('clear')} />
              </SettingsCapabilityCard>
              {maintenanceBusy || maintenanceOperation.failed || maintenanceOutcome ? <Text accessibilityLiveRegion="polite"
                style={{ color: maintenanceFailed ? colors.ui.tone.danger.foreground : colors.textSecondary, fontSize: 14, lineHeight: 22 }}>
                {maintenanceOperation.failed ? t('maintenanceExperience.maintenanceFailed') : maintenanceBusy ? t('common.loading') : maintenanceOutcome && t(`maintenanceExperience.${maintenanceOutcome}`)}
              </Text> : null}
            </View>
          </MotiView>
        ) : null}
        </AnimatePresence>
          </MotiView>
        ) : null}
        </AnimatePresence>
      </>
      ) : null}
      </View>
    </>
  )
})

function SettingsInlineLabel({ title, detail }: { title: string; detail: string }) {
  const { colors } = useAppTheme()
  return (
    <View style={{ paddingTop: 2 }}>
      <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '700', includeFontPadding: false, textAlignVertical: 'center' }}>{title}</Text>
      <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 2, fontWeight: '500', includeFontPadding: false, textAlignVertical: 'center' }}>{detail}</Text>
    </View>
  )
}

function RuntimeRepairTaskActions({
  repairPlan,
  onOpenTask,
}: {
  repairPlan: RuntimeDiagnosticsSummary['timeline']['repairPlan']
  onOpenTask: (task: RuntimeRepairTask) => void
}) {
  const { colors } = useAppTheme()
  const { width, fontScale } = useWorkspaceViewport()
  const { t } = useTranslation()
  const actionCompact = width / fontScale < 360
  const visibleTasks = repairPlan.tasks.slice(0, 4)
  return (
    <WorkspaceSurface role="task" style={{ gap: 12 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <AppIcon name="tools" color={colors.textSecondary} size={16} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false, textAlignVertical: 'center' }}>{t('settings.runtimeRepairTasks')}</Text>
          <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '800', marginTop: 2, includeFontPadding: false, textAlignVertical: 'center' }}>
            {t('settings.runtimeRepairTasksValue', {
              count: repairPlan.taskCount,
              critical: repairPlan.bySeverity.critical,
              warning: repairPlan.bySeverity.warning,
            })}
          </Text>
        </View>
      </View>
      <View style={{ flexDirection: actionCompact ? 'column' : 'row', flexWrap: actionCompact ? 'nowrap' : 'wrap', gap: 8, alignItems: actionCompact ? 'stretch' : 'center' }}>
        {visibleTasks.map((task) => {
          const tone = runtimeRepairTaskButtonTone(task)
          return (
            <IsleButton
              key={task.id}
              label={formatRuntimeRepairTaskButtonLabel(task, t)}
              compact
              tone={tone}
              icon={foreground => <AppIcon name={runtimeRepairTaskIconName(task.target.kind)} color={foreground} size={14} />}
              onPress={() => onOpenTask(task)}
              style={{ flexGrow: actionCompact ? 0 : 1, flexShrink: 1, flexBasis: actionCompact ? undefined : '47%', minWidth: 0, alignSelf: 'stretch' }}
              textStyle={{ textAlign: 'center' }}
            />
          )
        })}
      </View>
    </WorkspaceSurface>
  )
}

function SettingsToggleRow({
  title,
  description,
  active,
  icon,
  onPress,
  busy,
  first = false,
}: {
  title: string
  description?: string
  active: boolean
  icon?: ReactNode
  onPress: () => void
  busy?: boolean
  first?: boolean
}) {
  const { colors } = useAppTheme()
  const accentMotion = useThemeMotion('accent')
  const dividerColor = colors.ui.monet ? colors.material.stroke : colors.ui.semantic.chrome.border
  return (
    <IslePressable haptic accessibilityRole="switch" accessibilityLabel={description ? `${title}. ${description}` : title} accessibilityState={{ checked: active, ...(busy === undefined ? {} : { busy, disabled: busy }) }} disabled={busy} onPress={onPress} style={{ borderRadius: Math.min(colors.ui.radius.controlMiddle, 8) }}>
      <MotiView
        animate={{ backgroundColor: 'transparent' }}
        transition={accentMotion.transition}
        style={{
          minHeight: description ? 60 : 50,
          paddingVertical: description ? 9 : 7,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 10,
          borderTopWidth: first ? 0 : StyleSheet.hairlineWidth,
          borderTopColor: dividerColor,
        }}
      >
        {icon ? (
          <View style={{ width: 28, height: 34, alignItems: 'center', justifyContent: 'center' }}>
            {icon}
          </View>
        ) : null}
        <View style={{ flex: 1, minWidth: 0, justifyContent: 'center' }}>
          <Text style={{ color: colors.text, fontSize: 15, lineHeight: 21, fontWeight: '700', includeFontPadding: false, textAlignVertical: 'center' }}>
            {title}
          </Text>
          {description ? (
            <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 3, fontWeight: '500', includeFontPadding: false, textAlignVertical: 'center' }}>
              {description}
            </Text>
          ) : null}
        </View>
        <View accessible={false} pointerEvents="none" style={{ height: 34, justifyContent: 'center' }}>
          <SettingsMiniSwitch active={active} />
        </View>
      </MotiView>
    </IslePressable>
  )
}

function SettingsMiniSwitch({ active }: { active: boolean }) {
  const { colors } = useAppTheme()
  const accentMotion = useThemeMotion('accent')
  const switchTokens = colors.ui.switch
  const width = 48
  const height = 28
  const thumbInset = 3
  const knob = height - thumbInset * 2
  const thumbTravel = width - knob - thumbInset * 2
  return (
    <MotiView
      accessible={false}
      style={{
        width,
        height,
        borderRadius: height / 2,
        alignItems: 'flex-start',
        justifyContent: 'center',
      }}
    >
      <MotiView
        animate={{
          backgroundColor: active ? switchTokens.trackOn : switchTokens.trackOff,
          borderColor: active ? switchTokens.trackOnBorder : switchTokens.trackOffBorder,
        }}
        transition={accentMotion.transition}
        style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, borderRadius: height / 2, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth }}
      />
      <MotiView
        animate={{ translateX: active ? thumbTravel : 0 }}
        transition={accentMotion.intensity === 'full' ? accentMotion.transition : { type: 'timing', duration: 1 }}
        style={{
          position: 'absolute',
          top: thumbInset,
          left: thumbInset,
          width: knob,
          height: knob,
          borderRadius: knob / 2,
          backgroundColor: switchTokens.thumb,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: active ? switchTokens.thumbOnBorder : switchTokens.thumbOffBorder,
        }}
      />
    </MotiView>
  )
}

function ThemeFamilyCard({
  themeId,
  label,
  detail,
  active,
  compact,
  disabled = false,
  onPress,
  testID,
}: {
  themeId: CanonicalThemeId
  label: string
  detail: string
  active: boolean
  compact: boolean
  disabled?: boolean
  onPress: (event: GestureResponderEvent) => void
  testID: string
}) {
  const { colors, mode, themeAccent, canonicalThemeId } = useAppTheme()
  const accentMotion = useThemeMotion('accent')
  const previewColors = getColors(mode, themeId, undefined, themeAccent)
  const radioExpression = resolveThemeComponentExpression(canonicalThemeId, 'radio')
  const activeBorder = colors.ui.control.primaryBackground
  const inactiveBackground = radioExpression.surface === 'boundary'
    ? 'transparent'
    : radioExpression.surface === 'atmosphere'
      ? colors.ui.semantic.surface.base
      : radioExpression.surface === 'tonal'
        ? colors.ui.semantic.surface.muted
        : colors.ui.semantic.chrome.background
  const inactiveBorder = radioExpression.surface === 'atmosphere'
    ? colors.ui.control.focus
    : radioExpression.surface === 'lens'
      ? colors.ui.actionBar.itemBorder
      : colors.ui.semantic.chrome.border
  const cardRadius = radioExpression.shape === 'angular'
    ? 2
    : radioExpression.shape === 'soft'
      ? 18
      : radioExpression.shape === 'material'
        ? 12
        : 22
  return (
    <IslePressable haptic testID={testID} disabled={disabled} accessibilityRole="radio" accessibilityLabel={`${label}. ${detail}`} accessibilityState={{ checked: active, disabled }} aria-checked={active} onPress={onPress} style={{ flexGrow: 1, flexShrink: 1, flexBasis: compact ? '100%' : '47%', minWidth: 0, minHeight: 144 }}>
      <MotiView
        animate={{
          backgroundColor: active && radioExpression.surface !== 'boundary' ? colors.ui.semantic.surface.raised : inactiveBackground,
          borderColor: active ? activeBorder : inactiveBorder,
        }}
        transition={accentMotion.transition}
        style={{
          flex: 1,
          minHeight: 144,
          borderRadius: cardRadius,
          // The appearance picker is an anchor while the rest of the UI changes.
          // Reserve the selected border and two description lines in every theme.
          padding: 10,
          borderWidth: 2,
          gap: 7,
          shadowColor: colors.shadowTint,
          // Selector options should read as one control group. Keep lift only
          // on the selected option where it communicates state.
          shadowOpacity: active && radioExpression.elevation === 'layered' ? 0.06 : 0,
          shadowRadius: active && radioExpression.elevation === 'layered' ? 8 : 0,
          shadowOffset: { width: 0, height: active && radioExpression.elevation === 'layered' ? 2 : 0 },
          elevation: active && radioExpression.elevation === 'layered' ? 1 : 0,
          ...(colors.ui.liquidGlass ? glassShadowStyle(colors, active ? 'control' : 'none') : {}),
        }}
      >
        <ThemeFamilyPreview themeId={themeId} colors={previewColors} />
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Text style={{ flex: 1, minWidth: 0, color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>
            {label}
          </Text>
          <ThemeRadioMark active={active} disabled={disabled} />
        </View>
        <Text numberOfLines={2} style={{ minHeight: 40, color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '600' }}>
          {detail}
        </Text>
      </MotiView>
    </IslePressable>
  )
}

function ThemeFamilyPreview({ themeId, colors }: { themeId: CanonicalThemeId; colors: ReturnType<typeof getColors> }) {
  const editorial = colors.ui.experience.layout === 'editorial'
  const material = colors.ui.experience.layout === 'structured'
  const glass = colors.ui.experience.layout === 'layered'

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{
        height: 58,
        overflow: 'hidden',
        position: 'relative',
        borderRadius: Math.min(colors.ui.radius.panel, glass ? 8 : 6),
        backgroundColor: colors.background.canvas,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: colors.ui.semantic.chrome.border,
      }}
    >
      {editorial ? <View style={{ position: 'absolute', top: 0, right: 0, left: 0, height: 20, backgroundColor: colors.ui.tone.info.background }} /> : null}
      {material ? <View style={{ position: 'absolute', top: 7, right: 7, bottom: 7, left: 7, borderRadius: 6, backgroundColor: colors.ui.semantic.surface.muted }} /> : null}
      {glass ? <View style={{ position: 'absolute', top: 5, right: 5, bottom: 5, left: 5, borderRadius: 8, backgroundColor: colors.ui.semantic.surface.overlay, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.ui.semantic.chrome.border }} /> : null}
      <View style={{ height: 15, paddingHorizontal: 7, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <View style={{ width: editorial ? 26 : 20, height: 3, backgroundColor: colors.ui.section.title }} />
        <View style={{ flexDirection: 'row', gap: 3 }}>
          <View style={{ width: 5, height: 5, borderRadius: material ? 3 : 2, backgroundColor: colors.ui.icon.accentForeground }} />
          <View style={{ width: 5, height: 5, borderRadius: material ? 3 : 2, backgroundColor: colors.ui.tone.warning.foreground }} />
        </View>
      </View>
      <View style={{ flex: 1, paddingHorizontal: glass ? 12 : 8, paddingTop: 4, gap: 4 }}>
        <View style={{ width: '66%', height: 4, backgroundColor: colors.text, opacity: 0.78 }} />
        <View style={{ width: '88%', height: 3, backgroundColor: colors.textSecondary, opacity: 0.4 }} />
        <View style={{ width: '52%', height: 3, backgroundColor: colors.textSecondary, opacity: 0.28 }} />
      </View>
      {editorial ? (
        <View style={{ position: 'absolute', right: 8, bottom: 8, left: 8, height: 2, backgroundColor: colors.primary }}>
          <View style={{ position: 'absolute', right: 18, top: -4, width: 10, height: 10, borderRadius: 5, backgroundColor: colors.tertiary, borderWidth: 2, borderColor: colors.primary }} />
        </View>
      ) : null}
      <View style={{ position: 'absolute', right: 7, bottom: 6, width: material ? 26 : 32, height: 9, borderRadius: material ? 5 : glass ? 7 : 4, backgroundColor: colors.ui.control.primaryBackground }} />
      <View style={{ position: 'absolute', left: 7, bottom: 6, width: themeId === 'minimal' ? 18 : 10, height: 9, borderRadius: material ? 5 : glass ? 7 : 4, backgroundColor: colors.ui.semantic.surface.muted }} />
    </View>
  )
}

function ThemeModeCard({ label, active, onPress, testID, disabled = false }: { label: string; active: boolean; onPress: (event: GestureResponderEvent) => void; testID: string; disabled?: boolean }) {
  const { colors, canonicalThemeId } = useAppTheme()
  const accentMotion = useThemeMotion('accent')
  const radioExpression = resolveThemeComponentExpression(canonicalThemeId, 'radio')
  const subtleBorderWidth = radioExpression.border === 'outline' || radioExpression.border === 'edge-highlight' ? 1 : StyleSheet.hairlineWidth
  const inactiveBackground = radioExpression.surface === 'boundary'
    ? 'transparent'
    : radioExpression.surface === 'atmosphere'
      ? colors.ui.semantic.surface.base
      : radioExpression.surface === 'tonal'
        ? colors.ui.semantic.surface.muted
        : colors.ui.semantic.chrome.background
  const inactiveBorder = radioExpression.surface === 'atmosphere'
    ? colors.ui.control.focus
    : radioExpression.surface === 'lens'
      ? colors.ui.actionBar.itemBorder
      : colors.ui.semantic.chrome.border
  const cardRadius = radioExpression.shape === 'angular'
    ? 2
    : radioExpression.shape === 'soft'
      ? 16
      : radioExpression.shape === 'material'
        ? 12
        : 20
  return (
    <IslePressable haptic testID={testID} disabled={disabled} accessibilityRole="radio" accessibilityLabel={label} accessibilityState={{ checked: active, disabled }} aria-checked={active} onPress={onPress} style={{ flex: 1, minWidth: 0, minHeight: themeModeCardHeight }}>
      <MotiView
        animate={{
          backgroundColor: active && radioExpression.surface === 'boundary' ? colors.ui.semantic.surface.base : active ? colors.ui.control.primaryBackground : inactiveBackground,
          borderColor: active ? colors.ui.control.primaryBorder : inactiveBorder,
        }}
        transition={accentMotion.transition}
        style={{
          minHeight: themeModeCardHeight,
          borderRadius: cardRadius,
          alignItems: 'center',
          justifyContent: 'center',
          borderWidth: subtleBorderWidth,
          paddingHorizontal: 10,
          gap: 6,
          overflow: 'hidden',
        }}
      >
        <View style={{ position: 'absolute', top: 8, right: 8 }}>
          <ThemeRadioMark active={active} disabled={disabled} size={18} surface={active && radioExpression.surface !== 'boundary' ? 'primary' : 'default'} />
        </View>
        <View style={{ width: 38, height: 16, borderRadius: 8, overflow: 'hidden', borderWidth: subtleBorderWidth, borderColor: active ? colors.ui.control.primaryBorder : inactiveBorder }}>
          <View style={{ flex: 1, flexDirection: 'row' }}>
            <View style={{ flex: 1, backgroundColor: active ? colors.ui.control.primaryForeground : colors.ui.input.background }} />
            <View style={{ flex: 1, backgroundColor: active ? colors.design?.semantic.color.selection ?? colors.ui.semantic.surface.muted : colors.ui.liquidGlass ? colors.ui.semantic.surface.overlay : colors.ui.semantic.surface.muted }} />
          </View>
        </View>
        <Text style={{ maxWidth: '100%', flexShrink: 1, textAlign: 'center', color: active ? radioExpression.surface === 'boundary' ? colors.text : colors.ui.control.primaryForeground : colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '700', includeFontPadding: false, textAlignVertical: 'center' }}>
          {label}
        </Text>
      </MotiView>
    </IslePressable>
  )
}

function SegmentedSetting<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: { value: T; labelKey: string }[]
  value: T
  onChange: (value: T) => void
}) {
  const { colors, canonicalThemeId } = useAppTheme()
  const { t } = useTranslation()
  const radioExpression = resolveThemeComponentExpression(canonicalThemeId, 'radio')
  const optionGap = radioExpression.density === 'airy' ? 9 : 6
  const chipRadius = radioExpression.shape === 'angular'
    ? 2
    : radioExpression.shape === 'soft'
      ? 14
      : radioExpression.shape === 'material'
        ? colors.ui.radius.controlMiddle
        : colors.ui.radius.chip
  return (
    <RadioGroup accessibilityLabel={label}>
      <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '700', marginBottom: 7, includeFontPadding: false, textAlignVertical: 'center' }}>{label}</Text>
      <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
        {options.map((option) => (
          <IslePressable key={option.value} haptic accessibilityRole="radio" accessibilityLabel={t(option.labelKey)} accessibilityState={{ checked: option.value === value }} onPress={() => onChange(option.value)} style={[settingsChipPressableStyle, { flexDirection: 'row', alignItems: 'center', gap: optionGap }]}>
            <ThemeRadioMark active={option.value === value} size={16} />
            <IsleChip active={option.value === value} style={{ borderRadius: chipRadius }}>{t(option.labelKey)}</IsleChip>
          </IslePressable>
        ))}
      </View>
    </RadioGroup>
  )
}

function parseSettingsList(value: string): string[] {
  return Array.from(new Set(
    value
      .split(/[\n,，]/)
      .map((item) => item.trim())
      .filter(Boolean)
  ))
}

function joinSettingsList(value: string[] | undefined): string {
  return (value ?? []).join('\n')
}

function formatApkUpdateProgressDetail(
  stage: ApkUpdateUiStage,
  release: ApkReleaseInfo,
  progress: ApkInstallProgress | null,
  t: ReturnType<typeof useTranslation>['t']
): string {
  const stageLabel = t(updateStageLabelKey(stage))
  const releaseSize = release.sizeBytes ? formatSettingsApkSizeBytes(release.sizeBytes, t('updates.unknown')) : t('updates.unknown')
  if (stage === 'downloading' && progress?.bytesWritten != null) {
    const written = formatSettingsApkSizeBytes(progress.bytesWritten, t('updates.unknown'))
    const expected = progress.bytesExpected ? formatSettingsApkSizeBytes(progress.bytesExpected, t('updates.unknown')) : releaseSize
    const percent = progress.percent != null ? `${progress.percent}% · ` : ''
    return t('settings.apkUpdateDownloadProgressDetail', {
      stage: stageLabel,
      name: release.apkName,
      progress: `${percent}${written} / ${expected}`,
    })
  }
  return t('settings.apkUpdateProgressDetail', {
    stage: stageLabel,
    name: release.apkName,
    size: releaseSize,
  })
}

function formatRuntimeRepairTaskButtonLabel(
  task: RuntimeRepairTask,
  t: ReturnType<typeof useTranslation>['t']
): string {
  const action = t(`settings.runtimeDiagnosticTimelineNextAction.${task.action}`)
  const target = t(`settings.runtimeDiagnosticTimelineActionTarget.${task.target.kind}`)
  return t('settings.runtimeRepairTaskButton', { action, target })
}

function formatRuntimeRepairTaskScope(task: RuntimeRepairTask): string {
  return [task.target.providerId, task.target.model].filter(Boolean).join('/') || task.target.conversationId || task.target.event
}

function runtimeRepairRouteParams(task: RuntimeRepairTask): Record<string, string> {
  return Object.fromEntries(
    Object.entries({
      source: 'runtime-repair',
      action: task.action,
      target: task.target.kind,
      event: task.target.event,
      providerId: task.target.providerId,
      credentialGroupId: task.target.credentialGroupId,
      model: task.target.model,
      conversationId: task.target.conversationId,
      severity: task.severity,
      issueCodes: task.issueCodes.join(','),
      sourceEventIds: task.sourceEventIds.join(','),
      latestEventId: task.latestEventId,
      eventCount: String(task.eventCount),
      summary: task.summary,
    }).flatMap(([key, value]) => typeof value === 'string' && value.trim() ? [[key, encodeURIComponent(value)] as const] : []),
  )
}

function runtimeRepairTaskButtonTone(task: RuntimeRepairTask): 'danger' | 'amber' | 'soft' {
  if (task.severity === 'critical') return 'danger'
  if (task.severity === 'warning') return 'amber'
  return 'soft'
}

function runtimeRepairTaskIconName(kind: RuntimeRepairTask['target']['kind']) {
  switch (kind) {
    case 'provider-settings':
      return 'provider-key'
    case 'tool-settings':
      return 'mcp-network'
    case 'context-settings':
      return 'context-globe'
    case 'plugin-settings':
    case 'agent-settings':
      return 'skills-sparkles'
    case 'session-affinity-settings':
    case 'compact-settings':
      return 'settings'
    case 'retry-chat':
      return 'message'
  }
}

function importResultMessage(
  result: Awaited<ReturnType<typeof importPortableDataFromJsonFile>>,
  t: ReturnType<typeof useTranslation>['t']
): string {
  if (!result.ok && result.reason === 'file_too_large') {
    return `${t('error.fileTooLarge')} (${formatImportSizeLimit(MAX_IMPORT_JSON_FILE_BYTES)})`
  }
  if (!result.ok && result.reason === 'picker_failed') return t('settings.importPickerFailedMessage')
  if (!result.ok && result.reason === 'read_failed') return t('settings.importReadFailedMessage')
  if (!result.ok && result.reason === 'invalid_json') return t('settings.importInvalidJsonMessage')
  if (!result.ok && result.reason === 'persistence_failed') return t('settings.importPersistenceFailedMessage')
  if (!result.ok && result.reason === 'usage_unreadable') return t('settings.importUnreadableUsage')
  if (!result.ok && result.reason === 'recovery_required') return t('settings.importRecoveryRequiredMessage')
  if (!result.ok && result.reason === 'preview_changed') return t('settings.importPreviewChangedMessage')
  if (!result.ok && result.reason === 'workspace_limit_exceeded') {
    return t('settings.importWorkspaceLimitMessage', { limit: MAX_TAVERN_WORKSPACE_SCOPES })
  }
  if (!result.ok && result.reason === 'workspace_link_limit_exceeded') {
    return t('settings.importWorkspaceLinkLimitMessage', { limit: MAX_TAVERN_WORKSPACE_LINKS })
  }
  if (!result.ok && result.reason === 'chat_reply_active') return t('settings.importChatReplyActiveMessage')
  if (!result.ok && result.reason === 'protected_storage_required') return t('settings.importProtectedStorageRequiredMessage')
  if (!result.ok && (result.reason === 'selection_cancelled' || result.reason === 'operation_cancelled')) return t('settings.importCancelledMessage')
  if (!result.ok) return t('settings.importSkippedMessage')
  if (result.kind === 'mem0') return t('settings.importMem0DoneMessage', { count: result.memories })
  return t('settings.importDoneMessage')
}

function formatPortableRestorePreview(
  preview: PortableDataRestorePreview,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  return t('maintenanceExperience.restoreSummary', {
    mode: t(preview.selection.mode === 'full' ? 'settings.restorePreviewModeFull' : 'settings.restorePreviewModeSelective'),
    count: preview.selectedCategories.reduce((sum, category) => sum + preview.counts[category], 0),
  })
}

function VersionRow({ label, value }: { label: string; value: string }) {
  const { colors } = useAppTheme()
  return (
    <View style={{ minHeight: 28, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
      <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '700', flexBasis: '34%', minWidth: 0, maxWidth: '42%', flexShrink: 1, includeFontPadding: false, textAlignVertical: 'center' }}>{label}</Text>
      <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '800', flex: 1, minWidth: 0, includeFontPadding: false, textAlignVertical: 'center' }}>{value}</Text>
    </View>
  )
}

function DataButton({ label, icon, onPress, disabled = false }: { label: string; icon: Parameters<typeof IsleButton>[0]['icon']; onPress: (event: GestureResponderEvent) => void; disabled?: boolean }) {
  return (
    <IsleButton
      label={label}
      icon={icon}
      tone="primary"
      block
      onPress={onPress}
      disabled={disabled}
      style={{ minWidth: 0, alignSelf: 'stretch', minHeight: 48, justifyContent: 'center', paddingHorizontal: 14 }}
      textStyle={{ textAlign: 'center', textAlignVertical: 'center' }}
    />
  )
}
