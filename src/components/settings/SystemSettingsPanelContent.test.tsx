import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react-native'
import { createContext } from 'react'
import { Dimensions, Linking, Platform, Pressable, ScrollView, Text, View } from 'react-native'
import Constants from 'expo-constants'
import { router } from 'expo-router'
import { renderRouter } from 'expo-router/testing-library'
import { AnimatePresence, MotiView } from 'moti'
import { THEME_MOTION_DURATIONS } from '@/theme/themeTokens'
import { SystemSettingsPanelContent } from './SystemSettingsPanelContent'
import { SettingsEditBoundary } from './SettingsEditBoundary'
import { checkLatestApkRelease, prepareApkRelease, openPreparedApkInstaller, downloadAndOpenApkInstaller,
  type ApkReleaseInfo, type ApkUpdateResult } from '@/platform/native/androidApkUpdates'
import { useAutomaticApkUpdateInstall } from '@/components/updates/useAutomaticApkUpdateInstall'
import * as scheduledApkUpdateCheck from '@/hooks/useScheduledApkUpdateCheck'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'
import {
  androidStatusNotificationsAvailable, clearAndroidStatusNotification, getAndroidStatusNotificationPermissionStatus,
  openAndroidStatusNotificationSettings, requestAndroidStatusNotificationPermission, updateAndroidStatusNotification,
} from '@/bootstrap/androidStatusNotification'
import { flushPersistedSettings } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import { resolveProviderModelAccess, type ProviderModelAccessSettings } from '@/bootstrap/providerModelAccess'
import { IsleButton } from '@/components/ui/isle'
import { ConversationRepositoryDataError } from '@/modules/conversations'
import { UsageRecordRepositoryDataError } from '@/modules/diagnostics'
import { createPortableDataApplication, PortableImportRecoveryPendingError, PortableUsagePreservationError, type PortableDataRestorePreview } from '@/modules/data-management'
import { createAsyncStoragePortableImportRecoveryStore } from '@/platform/storage/portableImportRecoveryStore'
import { changeAppLanguage } from '@/i18n'
import type { ApkUpdateIgnoreState, ThemeBackgroundMotion } from '@/types/settingsContracts'
import { CANONICAL_THEME_IDS } from '@/types/settingsContracts'
import { IsleThemeProvider } from '@/components/ui/isle/IsleThemeProvider'
import { isWebClipboardWritePending, writeClipboardText } from '@/platform/native/clipboard'

const mockExportData = jest.fn()
const mockImportData = jest.fn()
const mockClearData = jest.fn()
const mockResetSettings = jest.fn()
const mockReadObservabilityKey = jest.fn()
const mockWriteObservabilityKey = jest.fn()
const mockSettingsDispatch = jest.fn()
let mockUseRealSettingsDraft = false
let mockSettingsRemove: Parameters<typeof import('expo-router/react-navigation')['usePreventRemove']>[1]
const mockBuildDiagnostics = jest.fn()
const mockLoadCatalog = jest.fn()
const mockEmitCatalog = jest.fn()
const mockClearLog = jest.fn()
const mockRuntimeLogRead = jest.fn()
const mockClipboardWrite = jest.fn()
const mockRuntimeLogInfo = jest.fn()
const mockRuntimeLogSharingAvailable = jest.fn()
const mockRuntimeLogShare = jest.fn()
const mockSetLanguage = jest.fn()
jest.mock('expo-clipboard', () => ({ setStringAsync: (text: string) => mockClipboardWrite(text) }))
jest.mock('expo-sharing', () => ({
  isAvailableAsync: () => mockRuntimeLogSharingAvailable(),
  shareAsync: (...args: unknown[]) => mockRuntimeLogShare(...args),
}))
jest.mock('@/platform/native/runtimeLog', () => ({
  readRuntimeLogText: (...args: unknown[]) => mockRuntimeLogRead(...args),
  getRuntimeLogPath: () => 'file:///runtime-fixture.json',
  getRuntimeLogInfo: () => mockRuntimeLogInfo(),
  clearRuntimeLog: () => mockClearLog(),
}))
jest.mock('@/bootstrap/pluginManifest', () => ({ loadPluginManifestCatalogSnapshot: () => mockLoadCatalog(), emitPluginManifestCatalogSnapshotEvent: (...args: unknown[]) => mockEmitCatalog(...args) }))
jest.mock('@/bootstrap/runtimeDiagnostics', () => ({ buildRuntimeDiagnosticsSummary: (...args: unknown[]) => mockBuildDiagnostics(...args) }))
jest.mock('@/components/conversations/DeleteAllConversationsButton', () => ({ DeleteAllConversationsButton: () => null }))
const mockAppLanguageContext = createContext('zh-CN')
const mockFocusContext = createContext(true)
let mockShowLocalizedTime = false
const mockTranslate = (key: string, values?: {
  time?: string; limit?: string; count?: number; stage?: string; name?: string; progress?: string; size?: string
}) => {
  if (key === 'settings.apkUpdateProgressDetail' || key === 'settings.apkUpdateDownloadProgressDetail') {
    return [values?.stage, values?.name, values?.progress ?? values?.size].join(' ')
  }
  if (key === 'settings.backupOverImportLimit') return `${key}: ${values?.limit}`
  if (key === 'settings.importMem0DoneMessage') return `${key}: ${values?.count}`
  return mockShowLocalizedTime && values?.time ? `${key}: ${values.time}` : key
}
const mockState = { providers: [], setLanguage: mockSetLanguage, getObservabilitySinkApiKey: mockReadObservabilityKey, setObservabilitySinkApiKey: mockWriteObservabilityKey, settings: {
  theme: 'dark', themeId: 'material', language: 'zh-CN', backgroundMotion: undefined as ThemeBackgroundMotion | undefined,
  neverRemindUpdates: false, ignoredApkUpdate: undefined as ApkUpdateIgnoreState | undefined, autoUpdateCheckEnabled: true,
  autoApkDownloadEnabled: false, apkUpdateBannerEnabled: true,
  lastApkUpdateCheckAt: undefined as number | undefined,
  lastApkUpdateCheckChannel: undefined as 'stable' | 'every-release' | undefined,
  apkUpdateChannel: 'stable' as 'stable' | 'every-release',
  apkUpdateCheckIntervalMinutes: undefined as number | undefined,
  systemStatusNotificationsEnabled: false,
} }
let mockMotion = 'full'
let mockFocused = true
const mockDialog = { toast: jest.fn(), confirm: jest.fn(), notice: jest.fn(), banner: jest.fn(), dismissBanner: jest.fn(),
  hasPendingDialogs: () => false, subscribeDialogs: (_listener: () => void): (() => void) => () => undefined }
const mockSettingsListeners = new Set<(state: typeof mockState) => void>()
const mockUpdateSettings = jest.fn()
const release: ApkReleaseInfo = {
  version: '1.1.3', tagName: 'v1.1.3', name: 'IsleMind 1.1.3', htmlUrl: 'https://example.test/release',
  apkName: 'update.apk', apkUrl: 'https://example.test/update.apk', publishedAt: null, sizeBytes: 100,
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function runtimeLogCopyProps() {
  const props = jest.mocked(IsleButton).mock.calls.filter(([props]) => props.label === 'settings.runtimeLogCopy').at(-1)?.[0]
  if (!props?.onPress) throw new Error('Runtime-log copy handler is unavailable')
  return props
}

function observabilityKeyAction(action: 'Save' | 'Clear') {
  const props = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === `settings.observabilitySinkApiKey${action}`)?.[0]
  if (!props?.onPress) throw new Error('Observability key action is unavailable')
  return props.onPress
}

async function openObservabilityKeyEditor(guarded = false) {
  mockUseRealSettingsDraft = guarded
  const content = <SystemSettingsPanelContent panel="governance" />
  const screen = await render(guarded ? <SettingsEditBoundary>{content}</SettingsEditBoundary> : content)
  await fireEvent.press(screen.getByTestId('settings-task-observability'))
  await waitFor(() => expect(screen.getByRole('button', { name: 'settings.observabilitySinkApiKeySave' })).toBeEnabled())
  return screen
}

async function openRuntimeLogDetails(screen: Awaited<ReturnType<typeof render>>) {
  await fireEvent.press(screen.container.queryAll(node => node.props.title === 'maintenanceExperience.logDetails')[0])
}

jest.mock('@/store/settingsStore', () => {
  const { useSyncExternalStore } = jest.requireActual<typeof import('react')>('react')
  const subscribe = (listener: (state: typeof mockState) => void) => {
    mockSettingsListeners.add(listener)
    return () => { mockSettingsListeners.delete(listener) }
  }
  return { useSettingsStore: Object.assign((select: (state: typeof mockState) => unknown) =>
    useSyncExternalStore(subscribe, () => select(mockState)), {
    getState: () => ({ ...mockState, updateSettings: mockUpdateSettings }), subscribe,
  }) }
})
jest.mock('@/presentation/features/settings/settingsStorePersistenceCommand', () => ({
  ...jest.requireActual('@/presentation/features/settings/settingsStorePersistenceCommand'),
  flushPersistedSettings: jest.fn().mockResolvedValue(undefined),
  resetPersistedSettings: (signal: AbortSignal) => mockResetSettings(signal),
}))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => {
  const family = mockState.settings.themeId
  const colors = require('@/theme/colors').getColors('dark', family)
  const backgroundEnvironment = require('@/theme/backgroundEnvironment').resolveBackgroundEnvironment({ family, mode: 'dark', motion: mockState.settings.backgroundMotion })
  return { colors, design: colors.design, canonicalThemeId: family, backgroundEnvironment, mode: 'dark', isDark: true }
} }))
jest.mock('@/hooks/useMotionPreference', () => ({ useMotionPreference: () => mockMotion }))
jest.mock('@/hooks/useThemeSelection', () => ({ useThemeSelection: () => jest.fn() }))
jest.mock('./usePreferenceUndo', () => ({ usePreferenceUndo: () => ({ updateSettings: mockUpdateSettings, canUndo: false, undo: jest.fn() }) }))
jest.mock('./SettingsEditBoundary', () => {
  const actual = jest.requireActual<typeof import('./SettingsEditBoundary')>('./SettingsEditBoundary')
  return { ...actual,
    useSettingsDraft: (...args: Parameters<typeof actual.useSettingsDraft>) => mockUseRealSettingsDraft ? actual.useSettingsDraft(...args) : jest.fn(),
    useSettingsLeave: () => mockUseRealSettingsDraft ? actual.useSettingsLeave() : async (action: () => void) => action(),
  }
})
jest.mock('expo-router/react-navigation', () => {
  const actual = jest.requireActual<typeof import('expo-router/react-navigation')>('expo-router/react-navigation')
  return { ...actual, usePreventRemove: (...args: Parameters<typeof actual.usePreventRemove>) => {
    if (mockUseRealSettingsDraft) mockSettingsRemove = args[1]
    else actual.usePreventRemove(...args)
  } }
})
jest.mock('./SettingsPageShell', () => ({ SettingsPageShell: ({ children }: { children: React.ReactNode }) => children }))
jest.mock('@/core', () => ({ userFacingErrorDetail: String }))
jest.mock('@/i18n', () => ({ changeAppLanguage: jest.fn() }))
jest.mock('@/modules/integrations', () => ({ resolveSearchProvider: () => 'off' }))
jest.mock('@/presentation/features/settings/portableDataCommand', () => ({ clearPortableApplicationData: () => mockClearData(), exportPortableDataToJsonFile: (...args: unknown[]) => mockExportData(...args), importPortableDataFromJsonFile: (...args: unknown[]) => mockImportData(...args) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockTranslate, i18n: { language: require('react').useContext(mockAppLanguageContext) } }) }))
jest.mock('expo-router', () => ({
  router: { push: jest.fn(), replace: jest.fn() },
  useNavigation: () => ({ dispatch: mockSettingsDispatch, addListener: () => () => undefined }),
  useFocusEffect: (callback: () => void | (() => void)) => {
    const React = require('react')
    const focused = React.useContext(mockFocusContext)
    React.useEffect(() => focused ? callback() : undefined, [callback, focused])
  },
}))
jest.mock('expo-application', () => ({ nativeApplicationVersion: '1.0.0', nativeBuildVersion: '1' }))
jest.mock('expo-constants', () => ({ expoConfig: {} }))
jest.mock('@/platform/native/androidApkUpdates', () => ({
  checkLatestApkRelease: jest.fn(), prepareApkRelease: jest.fn(), openPreparedApkInstaller: jest.fn(),
  discardPreparedApk: jest.fn(async () => undefined), downloadAndOpenApkInstaller: jest.fn(),
  getVersionSnapshot: () => ({ appVersion: '1.0.0', buildVersion: '1', updateMode: 'apk', hotUpdateMode: 'disabled' }),
  formatApkSizeBytes: (size: number) => `${size} B`,
}))
// Root progress is exercised across themes; production five-second timing has its own integration suite.
jest.mock('@/core/appUpdateIdle', () => ({
  ...jest.requireActual('@/core/appUpdateIdle'), APP_UPDATE_QUIET_PERIOD_MS: 1,
  scheduleIdleAppUpdate: (input: Parameters<typeof import('@/core/appUpdateIdle')['scheduleIdleAppUpdate']>[0]) =>
    jest.requireActual('@/core/appUpdateIdle').scheduleIdleAppUpdate({ ...input, quietPeriodMs: 1 }),
}))
jest.mock('@/bootstrap/androidStatusNotification', () => ({
  androidStatusNotificationsAvailable: jest.fn(), clearAndroidStatusNotification: jest.fn(), updateAndroidStatusNotification: jest.fn(),
  getAndroidStatusNotificationPermissionStatus: jest.fn(), requestAndroidStatusNotificationPermission: jest.fn(), openAndroidStatusNotificationSettings: jest.fn(),
}))
jest.mock('animal-island-ui-rn', () => ({ ...jest.requireActual('animal-island-ui-rn'), RadioGroup: require('react-native').View }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: {} }))
jest.mock('@/components/ui/HighFrameSpinner', () => ({ HighFrameSpinner: () => null }))
jest.mock('@/components/navigation/AnimatedNavigationTrigger', () => ({ AnimatedNavigationTrigger: () => null }))
jest.mock('@/components/settings/SettingsThemeAccentControl', () => ({ SettingsThemeAccentControl: () => null }))
jest.mock('@/components/ui/isle/GlassSurface', () => ({ GlassSurface: require('react-native').View }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, TextInput, View } = require('react-native')
  const React = require('react')
  return {
    IslePressable: Pressable, IsleSearchField: TextInput, IsleInput: TextInput, IsleSelect: () => null,
    IsleField: ({ label, inputProps }: any) => React.createElement(TextInput, { accessibilityLabel: label, ...inputProps }),
    IsleChip: Text, IsleButton: jest.fn(({ label, ...props }: { label: string }) => React.createElement(Pressable, { accessibilityRole: 'button', ...props }, React.createElement(Text, null, label))),
    IsleProgress: jest.requireActual('@/components/ui/isle/IsleKit').IsleProgress, IsleDisclosure: View, IsleToggle: View,
    ISLE_MIN_TOUCH_TARGET: 44, useIsleDialog: () => mockDialog,
  }
})
jest.mock('moti', () => ({
  MotiView: jest.fn((props) => require('react').createElement(require('react-native').View, props)),
  AnimatePresence: jest.fn(({ children }) => children),
}))

// Load the real router as part of fixture setup before timing navigation.
const { router: actualRouter, Stack, useLocalSearchParams } = jest.requireActual<typeof import('expo-router')>('expo-router')

function UpdateRoot(props: Parameters<typeof SystemSettingsPanelContent>[0]) {
  useAutomaticApkUpdateInstall()
  return <SystemSettingsPanelContent {...props} />
}

beforeEach(() => {
  jest.clearAllMocks()
  mockUseRealSettingsDraft = false
  mockRuntimeLogRead.mockReset().mockResolvedValue('runtime fixture')
  mockClipboardWrite.mockReset().mockResolvedValue(true)
  mockRuntimeLogInfo.mockReset().mockResolvedValue({ path: 'file:///runtime-fixture.json', exists: false, size: 0, maxBytes: 1048576 })
  mockRuntimeLogSharingAvailable.mockReset().mockResolvedValue(false)
  mockRuntimeLogShare.mockReset().mockResolvedValue(undefined)
  mockClearData.mockReset().mockResolvedValue(undefined)
  mockResetSettings.mockReset().mockResolvedValue(undefined)
  mockReadObservabilityKey.mockReset().mockResolvedValue('')
  mockWriteObservabilityKey.mockReset().mockResolvedValue(undefined)
  mockSetLanguage.mockReset().mockResolvedValue(undefined)
  mockBuildDiagnostics.mockReset()
  mockLoadCatalog.mockReset().mockResolvedValue({})
  mockEmitCatalog.mockReset().mockResolvedValue(undefined)
  mockClearLog.mockReset().mockResolvedValue(undefined)
  mockMotion = 'full'
  mockFocused = true
  mockShowLocalizedTime = false
  mockState.settings.themeId = 'material'
  mockState.settings.backgroundMotion = undefined
  mockState.settings.neverRemindUpdates = false
  mockState.settings.autoUpdateCheckEnabled = true
  mockState.settings.ignoredApkUpdate = undefined
  mockState.settings.autoApkDownloadEnabled = false
  mockState.settings.apkUpdateBannerEnabled = true
  mockState.settings.apkUpdateChannel = 'stable'
  mockState.settings.apkUpdateCheckIntervalMinutes = undefined
  mockState.settings.lastApkUpdateCheckAt = undefined
  mockState.settings.lastApkUpdateCheckChannel = undefined
  mockState.settings.systemStatusNotificationsEnabled = false
  jest.mocked(androidStatusNotificationsAvailable).mockReset().mockReturnValue(true)
  jest.mocked(getAndroidStatusNotificationPermissionStatus).mockReset().mockResolvedValue({ available: true, granted: false, backgroundReliable: false })
  jest.mocked(requestAndroidStatusNotificationPermission).mockReset().mockResolvedValue({ available: true, granted: true, backgroundReliable: false })
  jest.mocked(openAndroidStatusNotificationSettings).mockReset().mockResolvedValue({ opened: true, target: 'notifications', reason: 'opened' })
  mockSettingsListeners.clear()
  appUpdateActivity.setForeground(true)
  mockUpdateSettings.mockImplementation((patch) => {
    mockState.settings = { ...mockState.settings, ...patch }
    for (const listener of mockSettingsListeners) listener(mockState)
  })
  Constants.expoConfig!.extra = { distributionChannel: 'github' }
  mockDialog.confirm.mockReset().mockResolvedValue(true)
  jest.mocked(checkLatestApkRelease).mockReset().mockResolvedValue({ status: 'available', message: 'available', release })
  jest.mocked(prepareApkRelease).mockReset().mockImplementation(async (target) => ({
    status: 'prepared', message: 'prepared', release: target,
    prepared: { release: target, localUri: 'file:///cache/update.apk' },
  }))
  jest.mocked(openPreparedApkInstaller).mockReset().mockResolvedValue({ status: 'downloaded', message: 'opened' })
  jest.mocked(flushPersistedSettings).mockReset().mockResolvedValue(undefined)
})

it('keeps manual checks usable with never-remind enabled and the target previously ignored', async () => {
  mockState.settings.neverRemindUpdates = true
  mockState.settings.ignoredApkUpdate = {
    installedVersion: '1.0.0', installedBuildVersion: '1', targetVersion: release.version,
  }
  const screen = await render(<UpdateRoot panel="updates" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  expect(mockDialog.confirm).toHaveBeenCalledWith(expect.objectContaining({
    confirmLabel: 'updates.updateNow', cancelLabel: 'updates.ignoreVersion', renderBody: expect.any(Function),
  }))
  expect(prepareApkRelease).toHaveBeenCalledTimes(1)
  expect(mockUpdateSettings).not.toHaveBeenCalledWith(expect.objectContaining({ neverRemindUpdates: false }))
})

it('persists the ignored target with the actual native installed baseline without starting an installer', async () => {
  mockDialog.confirm.mockResolvedValueOnce(false)
  const screen = await render(<UpdateRoot panel="updates" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  expect(mockUpdateSettings).toHaveBeenCalledWith({ ignoredApkUpdate: {
    installedVersion: '1.0.0', installedBuildVersion: '1', targetVersion: release.version,
  } })
  expect(flushPersistedSettings).toHaveBeenCalled()
  expect(prepareApkRelease).not.toHaveBeenCalled()
})

it.each([false, true])('lets shared save feedback report the persisted reminder state from %s', async disabled => {
  mockState.settings.neverRemindUpdates = disabled
  const screen = await render(<UpdateRoot panel="updates" />)
  const toggle = screen.container.queryAll(node => node.props.title === 'settings.neverRemindUpdates')[0]
  expect(toggle.props.active).toBe(disabled)
  await fireEvent.press(toggle)
  expect(mockUpdateSettings).toHaveBeenCalledWith({ neverRemindUpdates: !disabled }, { savedTitle: disabled ? 'updates.remindersEnabled' : 'updates.remindersDisabled' })
  expect(flushPersistedSettings).not.toHaveBeenCalled()
  expect(mockDialog.toast).not.toHaveBeenCalled()
})

it.each([false, true])('lets shared save feedback report the persisted automatic-check state from %s', async enabled => {
  mockState.settings.autoUpdateCheckEnabled = enabled
  const screen = await render(<UpdateRoot panel="updates" />)
  const toggle = screen.container.queryAll(node => node.props.title === 'settings.autoCheck')[0]
  await fireEvent.press(toggle)
  expect(mockUpdateSettings).toHaveBeenCalledWith({ autoUpdateCheckEnabled: !enabled }, { savedTitle: enabled ? 'settings.autoCheckOff' : 'settings.autoCheckOn' })
  expect(mockDialog.toast).not.toHaveBeenCalled()
})

it.each(CANONICAL_THEME_IDS)('names actual %s APK progress, retires a percentage during verification and ignores cancelled callbacks', async family => {
  mockState.settings.themeId = family
  mockMotion = 'none'
  const check = deferred<ApkUpdateResult>()
  const install = deferred<ApkUpdateResult>()
  jest.mocked(checkLatestApkRelease).mockReturnValueOnce(check.promise)
  jest.mocked(prepareApkRelease).mockReturnValueOnce(install.promise)
  const screen = await render(<IsleThemeProvider><UpdateRoot panel="updates" /></IsleThemeProvider>)
  try {
    expect(screen.queryByRole('progressbar')).toBeNull()
    await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
    const currentValue = (name: string) => {
      const bar = screen.getByRole('progressbar', { name })
      return bar.props['aria-valuenow'] ?? bar.props.accessibilityValue?.now
    }
    expect(currentValue('settings.checkingUpdate')).toBeUndefined()
    await act(async () => { check.resolve({ status: 'available', message: 'available', release }); await check.promise })
    const options = jest.mocked(prepareApkRelease).mock.calls[0][1]!
    await act(() => options.onProgress?.({ stage: 'downloading', release, bytesWritten: 25, percent: 25 }))
    const downloading = 'settings.downloadingApk update.apk 25 B / 100 B'
    expect(currentValue(downloading)).toBe(25)
    await act(() => options.onProgress?.({ stage: 'verifying', release }))
    expect(currentValue('settings.verifyingApk update.apk 100 B')).toBeUndefined()
    expect(screen.queryByRole('progressbar', { name: downloading })).toBeNull()
    expect(screen.queryByText('25%')).toBeNull()
    await fireEvent.press(screen.getByRole('button', { name: 'updates.cancelPending' }))
    expect(options.signal?.aborted).toBe(true)
    await act(() => options.onProgress?.({ stage: 'downloading', release, percent: 90 }))
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.queryByText('90%')).toBeNull()
    await act(async () => { install.resolve({ status: 'cancelled', message: 'cancelled' }); await install.promise })
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(mockDialog.notice).not.toHaveBeenCalled()
  } finally {
    await screen.unmount()
    await act(async () => {
      check.resolve({ status: 'unsupported', message: 'fixture cleanup' })
      install.resolve({ status: 'cancelled', message: 'fixture cleanup' })
      await Promise.all([check.promise, install.promise])
    })
  }
})

it.each([
  ['monet', 'Subtle'],
  ['liquid-glass', 'Subtle'],
])('shows the resolved %s motion default without writing over an explicit choice', async (family, expected) => {
  mockState.settings.themeId = family
  const screen = await render(<SystemSettingsPanelContent panel="appearance" />)
  expect(screen.getByRole('radio', { name: `settings.backgroundMotion${expected}` })).toBeChecked()
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  mockState.settings.backgroundMotion = 'immersive'
  await screen.rerender(<SystemSettingsPanelContent key="explicit-choice" panel="appearance" />)
  expect(screen.getByRole('radio', { name: 'settings.backgroundMotionImmersive' })).toBeChecked()
  expect(mockUpdateSettings).not.toHaveBeenCalled()
})

it.each(['minimal', 'material', 'animal-island-ui'])('explains the %s plain canvas without exposing ineffective background controls', async (family) => {
  mockState.settings.themeId = family
  mockState.settings.backgroundMotion = 'immersive'
  const screen = await render(<SystemSettingsPanelContent panel="appearance" />)
  expect(screen.getByTestId('settings-background-plain')).toBeOnTheScreen()
  expect(screen.getByText('settings.backgroundPlainDetail')).toBeOnTheScreen()
  for (const group of ['variation', 'preset', 'motion', 'intensity']) {
    expect(screen.queryByTestId(`settings-background-${group}-group`)).toBeNull()
  }
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  mockState.settings.themeId = 'monet'
  await screen.rerender(<SystemSettingsPanelContent key="decorative-theme" panel="appearance" />)
  expect(screen.queryByTestId('settings-background-plain')).toBeNull()
  expect(screen.getByRole('radio', { name: 'settings.backgroundMotionImmersive' })).toBeChecked()
  expect(mockState.settings.backgroundMotion).toBe('immersive')
  expect(mockUpdateSettings).not.toHaveBeenCalled()
})

it('opens Google Play only on a user click and reports opening errors', async () => {
  Constants.expoConfig!.extra = { distributionChannel: 'google-play' }
  const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined)
  const screen = await render(<UpdateRoot panel="updates" />)
  expect(openURL).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'updates.openGooglePlay' }))
  expect(openURL).toHaveBeenCalledWith('https://play.google.com/store/apps/details?id=com.islemind.app')
  openURL.mockRejectedValueOnce(new Error('no handler'))
  await fireEvent.press(screen.getByRole('button', { name: 'updates.openGooglePlay' }))
  expect(mockDialog.toast).toHaveBeenCalledWith({ title: 'updates.storeOpenFailed', tone: 'danger' })
  expect(checkLatestApkRelease).not.toHaveBeenCalled()
  expect(prepareApkRelease).not.toHaveBeenCalled()
})

it('guards immediate repeated clicks before React can disable the check button', async () => {
  const pending = deferred<ApkUpdateResult>()
  jest.mocked(checkLatestApkRelease).mockReturnValueOnce(pending.promise)
  const screen = await render(<UpdateRoot panel="updates" />)
  const button = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === 'settings.checkApk')![0]
  const event = {} as Parameters<NonNullable<typeof button.onPress>>[0]
  await act(() => { button.onPress?.(event); button.onPress?.(event) })
  expect(checkLatestApkRelease).toHaveBeenCalledTimes(1)
  await act(() => pending.resolve({ status: 'available', message: 'available', release }))
  expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
  expect(prepareApkRelease).toHaveBeenCalledTimes(1)
  expect(mockUpdateSettings).toHaveBeenCalledWith({ lastApkUpdateCheckAt: expect.any(Number), lastApkUpdateCheckChannel: 'stable' })
  expect(screen.getByRole('button', { name: 'settings.checkApk' })).toBeEnabled()
})

it('cancels download, ignores stale progress and allows retry without an error dialog', async () => {
  const pending = deferred<ApkUpdateResult>()
  jest.mocked(prepareApkRelease).mockImplementationOnce(async (_release, options) => {
    options?.onProgress?.({ stage: 'downloading', release, percent: 10 })
    return pending.promise
  })
  const screen = await render(<UpdateRoot panel="updates" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  const options = jest.mocked(prepareApkRelease).mock.calls[0][1]!
  await fireEvent.press(screen.getByRole('button', { name: 'updates.cancelPending' }))
  expect(options.signal?.aborted).toBe(true)
  expect(screen.getByRole('button', { name: 'updates.cancelling' })).toBeDisabled()
  const banners = mockDialog.banner.mock.calls.length
  await act(() => options.onProgress?.({ stage: 'verifying', release }))
  expect(mockDialog.banner).toHaveBeenCalledTimes(banners)
  await act(() => pending.resolve({ status: 'cancelled', message: 'cancelled' }))
  expect(mockDialog.notice).not.toHaveBeenCalled()
  expect(mockDialog.toast).toHaveBeenCalledWith({ title: 'updates.cancelled', tone: 'amber' })
  expect(clearAndroidStatusNotification).toHaveBeenCalledWith({ owner: expect.stringMatching(/^apk-update:/) })
  expect(screen.queryByRole('button', { name: 'updates.cancelling' })).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  expect(checkLatestApkRelease).toHaveBeenCalledTimes(2)
})

it('cancels a slow manual check and can retry before the previous request settles', async () => {
  const first = deferred<ApkUpdateResult>()
  const second = deferred<ApkUpdateResult>()
  jest.mocked(checkLatestApkRelease).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const screen = await render(<UpdateRoot panel="updates" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  const signal = jest.mocked(checkLatestApkRelease).mock.calls[0][0]?.signal
  const owner = jest.mocked(updateAndroidStatusNotification).mock.calls[0][1]?.owner
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'updates.cancelCheck' }))
    expect(signal?.aborted).toBe(true)
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(mockDialog.dismissBanner).toHaveBeenCalledWith('apk-update-progress')
    expect(clearAndroidStatusNotification).toHaveBeenCalledWith({ owner })
    await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
    expect(checkLatestApkRelease).toHaveBeenCalledTimes(2)
    await act(() => first.resolve({ status: 'available', message: 'Old result', release }))
    expect(screen.getByRole('progressbar', { name: 'settings.checkingUpdate' })).toBeVisible()
    expect(mockUpdateSettings).not.toHaveBeenCalled()
    expect(mockDialog.confirm).not.toHaveBeenCalled()
    expect(mockDialog.notice).not.toHaveBeenCalled()
    expect(prepareApkRelease).not.toHaveBeenCalled()
    await act(() => second.resolve({ status: 'unavailable', message: 'Current result' }))
    expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ message: 'Current result' }))
    expect(mockUpdateSettings).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: 'updates.cancelCheck' })).toBeNull()
  } finally {
    await act(() => {
      first.resolve({ status: 'cancelled', message: '' })
      second.resolve({ status: 'cancelled', message: '' })
    })
  }
})

it('keeps an approved download running when cancelling a separate manual check', async () => {
  const download = deferred<ApkUpdateResult>()
  const check = deferred<ApkUpdateResult>()
  jest.mocked(prepareApkRelease).mockReturnValueOnce(download.promise)
  const screen = await render(<UpdateRoot panel="updates" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  const downloadSignal = jest.mocked(prepareApkRelease).mock.calls[0][1]?.signal
  jest.mocked(checkLatestApkRelease).mockReturnValueOnce(check.promise)
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
    await fireEvent.press(screen.getByRole('button', { name: 'updates.cancelCheck' }))
    expect(jest.mocked(checkLatestApkRelease).mock.calls[1][0]?.signal?.aborted).toBe(true)
    expect(downloadSignal?.aborted).toBe(false)
    expect(screen.getByRole('button', { name: 'updates.cancelPending' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'settings.checkApk' })).toBeEnabled()
    await act(() => check.reject(new Error('Cancelled check')))
    expect(mockDialog.notice).not.toHaveBeenCalled()
  } finally {
    await act(() => {
      check.resolve({ status: 'cancelled', message: '' })
      download.resolve({ status: 'cancelled', message: '' })
    })
  }
})

it('releases a manual update check on blur and isolates the next check from its late result', async () => {
  const first = deferred<ApkUpdateResult>()
  const second = deferred<ApkUpdateResult>()
  jest.mocked(checkLatestApkRelease).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const page = (focused: boolean) => <mockFocusContext.Provider value={focused}><UpdateRoot panel="updates" /></mockFocusContext.Provider>
  const screen = await render(page(true))
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  const signal = jest.mocked(checkLatestApkRelease).mock.calls[0][0]?.signal
  try {
    await screen.rerender(page(false))
    expect(signal?.aborted).toBe(true)
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
    expect(clearAndroidStatusNotification).toHaveBeenCalledWith({ owner: expect.stringMatching(/^apk-update:/) })
    await screen.rerender(page(true))
    await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
    expect(checkLatestApkRelease).toHaveBeenCalledTimes(2)
    await act(() => first.resolve({ status: 'available', message: 'Old result', release }))
    expect(mockUpdateSettings).not.toHaveBeenCalled()
    expect(mockDialog.confirm).not.toHaveBeenCalled()
    expect(mockDialog.notice).not.toHaveBeenCalled()
    expect(appUpdateActivity.getSnapshot().blocked).toBe(true)
    await act(() => second.resolve({ status: 'unavailable', message: 'Current result' }))
    expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ message: 'Current result' }))
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
  } finally {
    await act(() => {
      first.resolve({ status: 'cancelled', message: '' })
      second.resolve({ status: 'cancelled', message: '' })
    })
  }
})

it.each([true, false])('drops a late manual update confirmation after a focus round trip (result %s)', async confirmed => {
  const confirmation = deferred<boolean>()
  mockDialog.confirm.mockReturnValueOnce(confirmation.promise)
  const page = (focused: boolean) => <mockFocusContext.Provider value={focused}><UpdateRoot panel="updates" /></mockFocusContext.Provider>
  const screen = await render(page(true))
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  const signal = mockDialog.confirm.mock.calls[0][0].signal as AbortSignal
  await screen.rerender(page(false))
  await screen.rerender(page(true))
  await act(() => confirmation.resolve(confirmed))
  expect(signal.aborted).toBe(true)
  expect(prepareApkRelease).not.toHaveBeenCalled()
  expect(mockState.settings.ignoredApkUpdate).toBeUndefined()
  expect(screen.getByRole('button', { name: 'settings.checkApk' })).toBeEnabled()
})

it.each(['unmount', 'panel-change'] as const)('never starts an installer after leaving a pending confirmation: %s', async exit => {
  const confirmation = deferred<boolean>()
  mockDialog.confirm.mockReturnValueOnce(confirmation.promise)
  const screen = await render(<UpdateRoot panel="updates" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
  if (exit === 'unmount') await screen.unmount()
  else await screen.rerender(<UpdateRoot panel="appearance" />)
  await act(() => confirmation.resolve(true))
  expect(prepareApkRelease).not.toHaveBeenCalled()
  if (exit === 'panel-change') {
    await screen.rerender(<UpdateRoot panel="updates" />)
    expect(screen.getByRole('button', { name: 'settings.checkApk' })).toBeEnabled()
  }
})

it('aborts on unmount and does not publish late native progress or terminal feedback', async () => {
  const pending = deferred<ApkUpdateResult>()
  jest.mocked(prepareApkRelease).mockReturnValueOnce(pending.promise)
  const screen = await render(<UpdateRoot panel="updates" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  const options = jest.mocked(prepareApkRelease).mock.calls[0][1]!
  await screen.unmount()
  expect(options.signal?.aborted).toBe(true)
  const notifications = jest.mocked(updateAndroidStatusNotification).mock.calls.length
  await act(() => {
    options.onProgress?.({ stage: 'downloading', release, percent: 50 })
    pending.resolve({ status: 'cancelled', message: 'cancelled' })
  })
  expect(updateAndroidStatusNotification).toHaveBeenCalledTimes(notifications)
  expect(mockDialog.notice).not.toHaveBeenCalled()
  expect(mockDialog.toast).not.toHaveBeenCalled()
})

it('keeps confirmed preparation owned by the root after navigating away from Settings', async () => {
  const pending = deferred<ApkUpdateResult>()
  jest.mocked(prepareApkRelease).mockReturnValueOnce(pending.promise)
  const screen = await render(<UpdateRoot panel="updates" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  const options = jest.mocked(prepareApkRelease).mock.calls[0][1]!
  await screen.rerender(<UpdateRoot panel="appearance" />)
  expect(options.signal?.aborted).toBe(false)
  await act(() => pending.resolve({
    status: 'prepared', message: 'Ready', prepared: { release, localUri: 'file:///cache/update.apk' },
  }))
  await waitFor(() => expect(openPreparedApkInstaller).toHaveBeenCalledTimes(1))
})

it('preserves synchronous consent when the panel changes before the confirmation promise settles', async () => {
  const confirmation = deferred<boolean>()
  const candidate = { ...release }
  jest.mocked(checkLatestApkRelease).mockResolvedValueOnce({ status: 'available', message: 'Available', release: candidate })
  mockDialog.confirm.mockReturnValueOnce(confirmation.promise)
  const screen = await render(<UpdateRoot panel="updates" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  const options = mockDialog.confirm.mock.calls[0][0]
  await act(() => options.onConfirm())
  candidate.apkUrl = 'https://example.test/replaced-after-consent.apk'
  await screen.rerender(<UpdateRoot panel="appearance" />)
  await act(() => confirmation.resolve(true))
  await waitFor(() => expect(prepareApkRelease).toHaveBeenCalledTimes(1))
  expect(jest.mocked(prepareApkRelease).mock.calls[0][0].apkUrl).toBe(release.apkUrl)
})

it.each(['channel-change', 'panel-change', 'unmount'] as const)('cancels a manual check interrupted by %s', async interruption => {
  const pending = deferred<ApkUpdateResult>()
  jest.mocked(checkLatestApkRelease).mockReturnValueOnce(pending.promise)
  const screen = await render(<UpdateRoot panel="updates" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  const signal = jest.mocked(checkLatestApkRelease).mock.calls[0]?.[0]?.signal
  expect(signal?.aborted).toBe(false)

  if (interruption === 'channel-change') {
    await act(() => {
      mockState.settings = { ...mockState.settings, apkUpdateChannel: 'every-release' }
      for (const listener of mockSettingsListeners) listener(mockState)
    })
  } else if (interruption === 'panel-change') {
    await screen.rerender(<UpdateRoot panel="appearance" />)
  } else {
    await screen.unmount()
  }
  expect(signal?.aborted).toBe(true)
  await act(() => pending.resolve({ status: 'available', message: 'Cancelled request', release }))

  expect(mockDialog.dismissBanner).toHaveBeenCalledWith('apk-update-progress')
  expect(clearAndroidStatusNotification).toHaveBeenCalledWith({ owner: expect.stringMatching(/^apk-update:/) })
  expect(mockDialog.notice).not.toHaveBeenCalled()
  expect(mockDialog.confirm).not.toHaveBeenCalled()
  expect(prepareApkRelease).not.toHaveBeenCalled()
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  if (interruption === 'channel-change') {
    expect(screen.getByRole('button', { name: 'settings.checkApk' })).toBeEnabled()
  }
})

it.each(['web', 'android'] as const)('identifies preview eligibility and the selected update preferences on %s without checking', async os => {
  jest.replaceProperty(Platform, 'OS', os)
  const screen = await render(<SystemSettingsPanelContent panel="updates" />)
  const option = (name: string) => screen.getByRole('button', { name })
  const expectSelected = (name: string, selected: boolean) => {
    if (os === 'web') expect(option(name)).toHaveProp('aria-pressed', selected)
    else expect(option(name)).toHaveProp('accessibilityState', expect.objectContaining({ selected }))
  }

  expect(screen.getByText('updates.channelEveryRelease · updates.channelDescription')).toBeVisible()
  expectSelected('updates.channelStable', true)
  expectSelected('updates.channelEveryRelease', false)
  expectSelected('updates.interval1440', true)
  expectSelected('updates.interval60', false)
  await fireEvent.press(option('updates.channelEveryRelease'))
  await fireEvent.press(option('updates.interval60'))
  expectSelected('updates.channelStable', false)
  expectSelected('updates.channelEveryRelease', true)
  expectSelected('updates.interval1440', false)
  expectSelected('updates.interval60', true)
  expect(checkLatestApkRelease).not.toHaveBeenCalled()
  expect(prepareApkRelease).not.toHaveBeenCalled()
})

it('clears completed manual feedback when the selected update channel changes', async () => {
  mockState.settings.systemStatusNotificationsEnabled = true
  jest.mocked(checkLatestApkRelease).mockResolvedValueOnce({ status: 'unavailable', message: 'Stable is current' })
  const screen = await render(<UpdateRoot panel="updates" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  const completed = jest.mocked(updateAndroidStatusNotification).mock.calls.find(([payload]) => payload.state === 'completed')
  expect(completed?.[1]?.owner).toMatch(/^apk-update:/)
  expect(mockDialog.banner).toHaveBeenCalledWith(expect.objectContaining({ id: 'apk-update-progress', message: 'Stable is current' }))
  await fireEvent.press(screen.getByRole('button', { name: 'updates.channelEveryRelease' }))
  expect(mockDialog.dismissBanner).toHaveBeenCalledWith('apk-update-progress')
  expect(clearAndroidStatusNotification).toHaveBeenCalledWith({ owner: completed?.[1]?.owner })
  expect(checkLatestApkRelease).toHaveBeenCalledTimes(1)
})

it('syncs authoritative manual update check outcomes without publishing errors', async () => {
  const publishSpy = jest.spyOn(scheduledApkUpdateCheck, 'publishManualApkUpdateCheckResult')
  mockDialog.confirm.mockResolvedValueOnce(false)
  const screen = await render(<UpdateRoot panel="updates" />)

  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  expect(publishSpy).toHaveBeenCalledTimes(1)
  expect(publishSpy).toHaveBeenLastCalledWith('stable', expect.objectContaining({
    status: 'available',
    release,
    currentVersion: expect.objectContaining({ appVersion: '1.0.0', buildVersion: '1', updateMode: 'apk' }),
  }))

  jest.mocked(checkLatestApkRelease).mockResolvedValueOnce({ status: 'unavailable', message: 'Current' })
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  expect(publishSpy).toHaveBeenCalledTimes(2)
  expect(publishSpy).toHaveBeenLastCalledWith('stable', null)

  jest.mocked(checkLatestApkRelease).mockResolvedValueOnce({ status: 'error', reason: 'manifest_invalid', message: 'Bad manifest' })
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  expect(publishSpy).toHaveBeenCalledTimes(2)
  publishSpy.mockRestore()
})

it.each([
  [undefined, 'every-release', 'updates.channelStable'],
  ['stable', 'every-release', 'updates.channelStable'],
  ['every-release', 'stable', 'updates.channelEveryRelease'],
] as const)('identifies a previous %s check after switching to %s', async (checked, selected, label) => {
  const checkedAt = Date.UTC(2026, 4, 17, 13, 42, 18)
  mockState.settings.lastApkUpdateCheckAt = checkedAt
  mockState.settings.lastApkUpdateCheckChannel = checked
  mockState.settings.apkUpdateChannel = selected
  const time = new Date(checkedAt).toLocaleString('zh-CN')
  const screen = await render(<SystemSettingsPanelContent panel="updates" />)
  expect(screen.getByText(label + ' · ' + time)).toBeVisible()
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: label }))
  expect(screen.getByText(time)).toBeVisible()
  expect(mockUpdateSettings).toHaveBeenCalledTimes(1)
  expect(mockUpdateSettings).toHaveBeenCalledWith({ apkUpdateChannel: checked ?? 'stable' })
  expect(checkLatestApkRelease).not.toHaveBeenCalled()
})

it('recovers from unexpected check exceptions without recording a successful check', async () => {
  jest.mocked(checkLatestApkRelease).mockRejectedValueOnce(new Error('unexpected failure'))
  const screen = await render(<UpdateRoot panel="updates" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.apkUpdateFailed', tone: 'danger' }))
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'settings.checkApk' })).toBeEnabled()
  await fireEvent.press(screen.getByRole('button', { name: 'settings.checkApk' }))
  expect(prepareApkRelease).toHaveBeenCalledTimes(1)
})
afterEach(async () => {
  await cleanup()
  expect(downloadAndOpenApkInstaller).not.toHaveBeenCalled()
  appUpdateActivity.setForeground(false)
  jest.restoreAllMocks()
})

it.each(['github', 'google-play'])('renders channel-appropriate update controls for %s', async channel => {
  Constants.expoConfig!.extra = { distributionChannel: channel }
  const screen = await render(<UpdateRoot panel="updates" />)
  if (channel === 'google-play') {
    expect(screen.getByText('updates.googlePlayManaged')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'settings.checkApk' })).toBeNull()
    expect(screen.queryByText('settings.lastCheck')).toBeNull()
    expect(screen.container.queryAll(node => node.props.title === 'settings.autoCheck')).toHaveLength(0)
  } else {
    expect(screen.queryByText('updates.googlePlayManaged')).toBeNull()
    expect(screen.getByRole('button', { name: 'settings.checkApk' })).toBeTruthy()
    expect(screen.getByText('settings.lastCheck')).toBeTruthy()
    expect(screen.container.queryAll(node => node.props.title === 'settings.autoCheck')).not.toHaveLength(0)
  }
})

it.each(['full', 'reduced'])('uses a visible %s transition instead of a one-millisecond swap', async (motion) => {
  mockMotion = motion
  await render(<SystemSettingsPanelContent panel="appearance" />)
  const props = jest.mocked(MotiView).mock.calls.findLast(([props]) => props.testID === 'settings-appearance-foldout')![0]
  expect(props.transition).toMatchObject({ type: 'timing', duration: motion === 'full' ? THEME_MOTION_DURATIONS.material.panel : 120 })
  const readableFrame = motion === 'full'
    ? { opacity: 0.65, translateX: 6, translateY: 0, scale: 0.99 }
    : { opacity: 0.65, translateX: 0, translateY: 0, scale: 1 }
  expect(props.from).toEqual(readableFrame)
  const catalog = jest.mocked(MotiView).mock.calls.findLast(([props]) => typeof props.from === 'object' && props.from.opacity === 0.65)![0]
  expect(catalog.from).toEqual(readableFrame)
})

it('keeps the appearance controls on parent-only renders', async () => {
  const screen = await render(<SystemSettingsPanelContent panel="appearance" />)
  const scrollTo = jest.spyOn(ScrollView.prototype, 'scrollTo')
  scrollTo.mockClear()
  await screen.rerender(<SystemSettingsPanelContent panel="appearance" />)
  expect(screen.getByTestId('settings-appearance-foldout')).toBeTruthy()
  expect(scrollTo).not.toHaveBeenCalled()
})

it.each([[1, '47%'], [2, '100%']] as const)('sizes theme previews for %sx system text', async (fontScale, flexBasis) => {
  jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 390, height: 844, scale: 1, fontScale })
  const screen = await render(<SystemSettingsPanelContent panel="appearance" />)
  expect(screen.getByTestId('settings-theme-family-minimal')).toHaveStyle({ flexBasis })
})

it('shows all five appearance sections on one page without task navigation', async () => {
  const screen = await render(<SystemSettingsPanelContent panel="appearance" />)
  for (const id of ['theme', 'mode', 'accent', 'background', 'language']) {
    expect(screen.getByTestId(`settings-section-${id}`)).toBeTruthy()
    expect(screen.queryByTestId(`settings-task-${id}`)).toBeNull()
  }
  expect(screen.getByTestId('settings-theme-family-group')).toBeTruthy()
  expect(screen.getByTestId('settings-theme-mode-group')).toBeTruthy()
  expect(screen.getByTestId('settings-background-plain')).toBeTruthy()
  expect(screen.queryByTestId('settings-background-motion-group')).toBeNull()
  expect(screen.getByLabelText('English')).toBeTruthy()
  expect(mockUpdateSettings).not.toHaveBeenCalled()
})

it('keeps the current language when saving is refused and switches after a successful retry', async () => {
  mockSetLanguage.mockRejectedValueOnce(new PortableImportRecoveryPendingError())
  const retry = deferred<void>()
  mockSetLanguage.mockReturnValueOnce(retry.promise)
  const screen = await render(<SystemSettingsPanelContent panel="appearance" />)

  await fireEvent.press(screen.getByLabelText('English'))
  expect(mockSetLanguage).toHaveBeenCalledWith('en')
  expect(changeAppLanguage).not.toHaveBeenCalled()
  expect(mockDialog.toast).toHaveBeenCalledTimes(1)
  expect(mockDialog.toast).toHaveBeenLastCalledWith({ title: 'settingsSubsystem.operationFailed', tone: 'danger' })

  await fireEvent.press(screen.getByLabelText('English'))
  expect(changeAppLanguage).not.toHaveBeenCalled()
  expect(mockDialog.toast).toHaveBeenCalledTimes(1)
  await act(async () => { retry.resolve() })
  expect(changeAppLanguage).toHaveBeenCalledWith('en')
  expect(mockDialog.toast).toHaveBeenLastCalledWith({ title: 'settings.languageUpdated', message: 'English', tone: 'mint' })
})


it('serializes data operations and exposes a retryable export failure', async () => {
  let fail!: (error: Error) => void
  mockExportData.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
  const screen = await render(<SystemSettingsPanelContent panel="data" />)
  await fireEvent.press(screen.getByText('settings.exportJson'))
  expect(screen.getByRole('button', { name: 'settings.exportJson' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'settings.importJson' })).toBeDisabled()
  await fireEvent.press(screen.getByText('settings.importJson'))
  expect(mockImportData).not.toHaveBeenCalled()
  await act(async () => { fail(new Error('disk unavailable')) })
  expect(screen.getByText('settingsSubsystem.operationFailed')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'settings.exportJson' })).not.toBeDisabled()
})

it.each(['web', 'android', 'ios'] as const)('cancels a waiting %s picker and keeps file-selection cancellation out of restore review', async os => {
  mockImportData.mockReset()
  const platform = jest.replaceProperty(Platform, 'OS', os)
  const abortedResult = { ok: false, kind: 'invalid', reason: 'operation_cancelled' }
  const read = deferred<void>()
  const review = deferred<boolean>()
  mockDialog.confirm.mockReturnValueOnce(review.promise)
  const preview = { selection: { mode: 'selective' }, selectedCategories: ['documents'], counts: { documents: 0 }, conflicts: [], actions: [], missingDependencies: [], preserveSecureState: true }
  mockImportData.mockImplementationOnce(options => new Promise(resolve => {
    options.signal.addEventListener('abort', () => resolve(abortedResult), { once: true })
  })).mockImplementationOnce(async options => {
    await read.promise
    options.onFileSelectionSettled()
    await options.confirmRestore(preview)
    return abortedResult
  })
  try {
    const screen = await render(<SystemSettingsPanelContent panel="data" />)
    const importButton = () => screen.getByRole('button', { name: 'settings.importJson' })
    const cancel = () => screen.queryByRole('button', { name: 'common.cancel' })
    const control = importButton()
    await fireEvent.press(control)
    expect(cancel() === control).toBe(true)
    expect(cancel()).toBeEnabled()
    await fireEvent.press(cancel()!)
    expect(importButton() === control).toBe(true)
    expect(importButton()).toBeEnabled()
    expect(cancel()).toBeNull()
    expect(mockDialog.notice).not.toHaveBeenCalled()

    await fireEvent.press(importButton())
    expect(cancel()).toBeEnabled()
    await act(() => read.resolve())
    expect(mockDialog.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.restorePreviewTitle' }))
    expect(cancel()).toBeNull()
    expect(screen.queryByRole('button', { name: 'settings.cancelRestoreWait' })).toBeNull()
    expect(importButton()).toBeDisabled()
    await act(() => review.resolve(false))
    expect(importButton()).toBeEnabled()
  } finally {
    read.resolve()
    review.resolve(false)
    mockImportData.mockReset()
    platform.restore()
  }
})

it.each([
  ['current', true], ['current', false], ['away', true], ['returned', true],
] as const)('returns Web import focus only to the same visit (%s, focus lost: %s)', async (visit, focusLost) => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const body = {}, outside = {}
  const ownerDocument = { body, activeElement: body }
  const target = { ownerDocument, isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = target }) }
  let closeResult!: () => void
  const unsubscribe = jest.fn()
  const result = deferred<{ ok: false; kind: 'invalid'; reason: 'operation_cancelled' }>()
  const pending = jest.spyOn(mockDialog, 'hasPendingDialogs').mockReturnValue(true)
  const subscribe = jest.spyOn(mockDialog, 'subscribeDialogs').mockImplementation((handler: () => void) => {
    closeResult = handler
    return unsubscribe
  })
  mockImportData.mockReturnValueOnce(result.promise)
  try {
    const element = (focused: boolean) => <mockFocusContext.Provider value={focused}><SystemSettingsPanelContent panel="data" /></mockFocusContext.Provider>
    const screen = await render(element(true))
    const importButton = () => screen.getByRole('button', { name: 'settings.importJson' })
    ownerDocument.activeElement = target
    await fireEvent(importButton(), 'press', { target, currentTarget: ownerDocument })
    ownerDocument.activeElement = focusLost ? body : outside
    await act(() => result.resolve({ ok: false, kind: 'invalid', reason: 'operation_cancelled' }))
    expect(importButton()).toBeEnabled()
    expect(target.focus).not.toHaveBeenCalled()
    if (visit !== 'current') await screen.rerender(element(false))
    if (visit === 'returned') await screen.rerender(element(true))
    pending.mockReturnValue(false)
    await act(async () => {
      closeResult()
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    })
    const restore = visit === 'current' && focusLost
    expect(ownerDocument.activeElement).toBe(restore ? target : focusLost ? body : outside)
    expect(target.focus).toHaveBeenCalledTimes(restore ? 1 : 0)
    await screen.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  } finally {
    subscribe.mockRestore()
    pending.mockRestore()
    platform.restore()
  }
})

it.each(['web', 'android', 'ios'] as const)('cancels a confirmed %s restore only while the recovery lock is waiting', async os => {
  mockImportData.mockReset()
  const platform = jest.replaceProperty(Platform, 'OS', os)
  const store = createAsyncStoragePortableImportRecoveryStore()
  const holderEntered = deferred<void>()
  const releaseHolder = deferred<void>()
  const finishApply = deferred<void>()
  const active = store.runExclusive(async () => { holderEntered.resolve(); await releaseHolder.promise })
  const apply = jest.fn()
  let pressStaleCancel = () => {}
  const preview: PortableDataRestorePreview = {
    schema: 'islemind.portable-backup.v2', selection: { mode: 'selective', categories: ['documents'] },
    selectedCategories: ['documents'], conflictMode: 'merge',
    counts: { settings: 0, providers: 0, models: 0, conversations: 0, workspaces: 0, knowledge: 0, skills: 0, mcp: 0, usage: 0, documents: 1 },
    conflicts: [], actions: [], missingDependencies: [], safeRollbackRequired: true, secretsIncluded: false, preserveSecureState: true,
  }
  const application = createPortableDataApplication({
    transfer: {
      selectJsonFile: async () => ({ ok: true, json: '{}' }),
      exportJsonFile: jest.fn(),
    },
    payload: {
      exportJson: jest.fn(),
      clearAllData: jest.fn(),
      async importJson(_json, options = {}) {
        if (!await options.confirmRestore?.(preview)) return { ok: false, kind: 'invalid', reason: 'operation_cancelled' }
        try {
          return await store.runExclusive(async () => {
            options.onRestoreAdmitted?.()
            pressStaleCancel()
            apply(options.signal?.aborted)
            await finishApply.promise
            return { ok: false as const, kind: 'invalid' as const, reason: 'recovery_required' as const }
          }, options.signal)
        } catch (error) {
          if (!options.signal?.aborted) throw error
          return { ok: false, kind: 'invalid', reason: 'operation_cancelled' }
        }
      },
    },
  })
  mockImportData.mockImplementationOnce(options => application.importFromJsonFileDetailed(options))
    .mockImplementationOnce(options => application.importFromJsonFileDetailed(options))

  try {
    await holderEntered.promise
    const screen = await render(<SystemSettingsPanelContent panel="data" />)
    const importButton = () => screen.getByRole('button', { name: 'settings.importJson' })
    const cancelWaiting = () => screen.getByRole('button', { name: 'settings.cancelRestoreWait' })
    await fireEvent.press(importButton())
    expect(screen.getByTestId('portable-import-status')).toHaveTextContent('settings.waitingToRestore')
    expect(cancelWaiting()).toBeEnabled()
    await fireEvent.press(cancelWaiting())
    expect(importButton()).toBeEnabled()
    expect(screen.queryByTestId('portable-import-status')).toBeNull()
    expect(apply).not.toHaveBeenCalled()
    expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({
      title: 'settings.importSkipped', message: 'settings.importCancelledMessage',
    }))

    await fireEvent.press(importButton())
    expect(cancelWaiting()).toBeEnabled()
    const stale = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === 'settings.cancelRestoreWait')?.[0].onPress
    expect(stale).toBeDefined()
    pressStaleCancel = () => stale?.({} as Parameters<NonNullable<typeof stale>>[0])
    await act(async () => { releaseHolder.resolve(); await active })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply).toHaveBeenCalledWith(false)
    expect(screen.queryByRole('button', { name: 'settings.cancelRestoreWait' })).toBeNull()
    expect(importButton()).toBeDisabled()
    expect(screen.getByTestId('portable-import-status')).toHaveTextContent('common.loading')

    await act(() => finishApply.resolve())
    expect(mockDialog.notice).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'settings.importRecoveryRequiredTitle' }))
    expect(importButton()).toBeEnabled()
  } finally {
    releaseHolder.resolve()
    finishApply.resolve()
    await active
    mockImportData.mockReset()
    platform.restore()
  }
})

describe('restore confirmation focus lifetime', () => {
  const imported = { ok: true, kind: 'islemind', conversations: 1 } as const
  const cancelled = { ok: false, kind: 'invalid', reason: 'operation_cancelled' } as const
  const failed = { ok: false, kind: 'invalid', reason: 'persistence_failed' } as const
  const preview: PortableDataRestorePreview = {
    schema: 'islemind.portable-backup.v2', selection: { mode: 'selective', categories: ['documents'] },
    selectedCategories: ['documents'], conflictMode: 'merge',
    counts: { settings: 0, providers: 0, models: 0, conversations: 0, workspaces: 0, knowledge: 0, skills: 0, mcp: 0, usage: 0, documents: 1 },
    conflicts: [], actions: [], missingDependencies: [], safeRollbackRequired: true, secretsIncluded: false, preserveSecureState: true,
  }

  beforeEach(() => { mockImportData.mockReset() })
  afterEach(() => { mockImportData.mockReset() })

  async function restoreScreen(loadingPreview?: Promise<void>) {
    const apply = jest.fn(async (_signal: AbortSignal) => imported)
    mockImportData.mockImplementation(async options => {
      options.onFileSelectionSettled?.()
      if (loadingPreview) await loadingPreview
      let confirmed: boolean
      try { confirmed = await options.confirmRestore(preview) }
      catch { return failed }
      if (!confirmed) return cancelled
      options.onRestoreAdmitted?.()
      return apply(options.signal)
    })
    const element = () => <mockFocusContext.Provider value={mockFocused}><SystemSettingsPanelContent panel="data" /></mockFocusContext.Provider>
    const screen = await render(element())
    return {
      screen,
      apply,
      button: () => screen.getByRole('button', { name: 'settings.importJson' }),
      press: () => fireEvent.press(screen.getByRole('button', { name: 'settings.importJson' })),
      focus: async (focused: boolean) => { mockFocused = focused; await screen.rerender(element()) },
    }
  }

  function expectNoRestoreFeedback(screen: Awaited<ReturnType<typeof render>>) {
    expect(screen.queryByText('settingsSubsystem.operationFailed')).toBeNull()
    expect(mockDialog.notice).not.toHaveBeenCalled()
    expect(mockDialog.toast).not.toHaveBeenCalled()
  }

  it.each([
    ['web', false], ['web', true], ['android', false], ['android', true],
  ] as const)('drops a %s restore preview loaded after blur (refocused: %s) without applying it', async (os, refocused) => {
    const platform = jest.replaceProperty(Platform, 'OS', os)
    const loading = deferred<void>()
    const { screen, apply, button, press, focus } = await restoreScreen(loading.promise)
    try {
      await press()
      expect(mockDialog.confirm).not.toHaveBeenCalled()
      await focus(false)
      if (refocused) await focus(true)
      expect(button()).toBeDisabled()
      await act(async () => { loading.resolve(); await loading.promise })
      expect(mockDialog.confirm).not.toHaveBeenCalled()
      expect(apply).not.toHaveBeenCalled()
      expectNoRestoreFeedback(screen)
      if (!refocused) await focus(true)
      expect(button()).toBeEnabled()
      await press()
      expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
      expect(apply).toHaveBeenCalledTimes(1)
      expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.importDone' }))
    } finally {
      await act(async () => { loading.resolve(); await loading.promise })
      await screen.unmount()
      platform.restore()
    }
  })

  it.each(['web', 'android'] as const)('retires a pending %s review on blur, keeps its lock and ignores late approval after refocus', async os => {
    const platform = jest.replaceProperty(Platform, 'OS', os)
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, apply, button, press, focus } = await restoreScreen()
    try {
      await press()
      const signal = mockDialog.confirm.mock.calls[0][0].signal as AbortSignal
      await focus(false)
      const abortedOnBlur = signal.aborted
      expect(button()).toBeDisabled()
      expect(screen.getByRole('button', { name: 'settings.exportJson' })).toBeDisabled()
      await focus(true)
      expect(button()).toBeDisabled()
      const props = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === 'settings.importJson')![0]
      await act(() => { props.onPress?.({} as any) })
      expect(mockImportData).toHaveBeenCalledTimes(1)
      expect(apply).not.toHaveBeenCalled()
      await act(async () => { review.resolve(true); await review.promise })
      expect({ abortedOnBlur, applied: apply.mock.calls.length }).toEqual({ abortedOnBlur: true, applied: 0 })
      expectNoRestoreFeedback(screen)
      expect(button()).toBeEnabled()
      await press()
      expect(mockDialog.confirm).toHaveBeenCalledTimes(2)
      expect(mockImportData).toHaveBeenCalledTimes(2)
      expect(apply).toHaveBeenCalledTimes(1)
      expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.importDone', tone: 'mint' }))
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
      platform.restore()
    }
  })

  it.each(['web', 'android'] as const)('suppresses an expired %s review rejection after refocus and permits a fresh restore', async os => {
    const platform = jest.replaceProperty(Platform, 'OS', os)
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, apply, button, press, focus } = await restoreScreen()
    try {
      await press()
      await focus(false)
      await focus(true)
      await act(async () => { review.reject(new Error('Restore review rejected after blur')); await review.promise.catch(() => undefined) })
      expect(apply).not.toHaveBeenCalled()
      expectNoRestoreFeedback(screen)
      expect(button()).toBeEnabled()
      await press()
      expect(mockDialog.confirm).toHaveBeenCalledTimes(2)
      expect(mockImportData).toHaveBeenCalledTimes(2)
      expect(apply).toHaveBeenCalledTimes(1)
      expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.importDone', tone: 'mint' }))
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
      platform.restore()
    }
  })

  it.each(['web', 'android'] as const)('preserves an active %s review failure result and permits retry', async os => {
    const platform = jest.replaceProperty(Platform, 'OS', os)
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, apply, button, press } = await restoreScreen()
    try {
      await press()
      expect((mockDialog.confirm.mock.calls[0][0].signal as AbortSignal).aborted).toBe(false)
      await act(async () => { review.reject(new Error('Active restore review failed')); await review.promise.catch(() => undefined) })
      expect(apply).not.toHaveBeenCalled()
      expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.importSkipped', tone: 'amber' }))
      expect(screen.queryByText('settingsSubsystem.operationFailed')).toBeNull()
      expect(button()).toBeEnabled()
      await press()
      expect(apply).toHaveBeenCalledTimes(1)
      expect(mockDialog.notice).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'settings.importDone', tone: 'mint' }))
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
      platform.restore()
    }
  })

  it.each([
    ['web', 'success'], ['web', 'failure'], ['android', 'success'], ['android', 'failure'],
  ] as const)('keeps an admitted %s restore active and locked across blur until its real promise settles: %s', async (os, outcome) => {
    const platform = jest.replaceProperty(Platform, 'OS', os)
    const commit = deferred<typeof imported>()
    const { screen, apply, button, press, focus } = await restoreScreen()
    apply.mockReturnValueOnce(commit.promise)
    try {
      await press()
      expect(apply).toHaveBeenCalledTimes(1)
      const signal = apply.mock.calls[0][0]
      expect(signal).toBe(mockImportData.mock.calls[0][0].signal)
      await focus(false)
      expect(signal.aborted).toBe(false)
      expect(button()).toBeDisabled()
      expect(screen.getByRole('button', { name: 'settings.exportJson' })).toBeDisabled()
      await focus(true)
      expect(signal.aborted).toBe(false)
      expect(button()).toBeDisabled()
      expect(screen.queryByRole('button', { name: 'settings.cancelRestoreWait' })).toBeNull()
      const props = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === 'settings.importJson')![0]
      await act(() => { props.onPress?.({} as any) })
      expect(mockImportData).toHaveBeenCalledTimes(1)
      expect(apply).toHaveBeenCalledTimes(1)
      expectNoRestoreFeedback(screen)
      await act(async () => {
        if (outcome === 'success') commit.resolve(imported)
        else commit.reject(new Error('Admitted restore failed after blur'))
        await commit.promise.catch(() => undefined)
      })
      expect(button()).toBeEnabled()
      expect(screen.getByRole('button', { name: 'settings.exportJson' })).toBeEnabled()
      if (outcome === 'success') {
        expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.importDone', tone: 'mint' }))
        expect(screen.queryByText('settingsSubsystem.operationFailed')).toBeNull()
      } else {
        expect(screen.getByTestId('portable-import-status')).toHaveTextContent('settingsSubsystem.operationFailed')
        expect(mockDialog.notice).not.toHaveBeenCalled()
        await press()
        expect(apply).toHaveBeenCalledTimes(2)
        expect(screen.queryByText('settingsSubsystem.operationFailed')).toBeNull()
        expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.importDone', tone: 'mint' }))
      }
    } finally {
      await act(async () => { commit.resolve(imported); await commit.promise.catch(() => undefined) })
      await screen.unmount()
      platform.restore()
    }
  })
})

describe('imported memory review focus lifetime', () => {
  const imported = { ok: true, kind: 'mem0', memories: 2 } as const

  beforeEach(() => {
    mockImportData.mockReset().mockImplementation(async options => {
      options.onFileSelectionSettled?.()
      return imported
    })
  })
  afterEach(() => { mockImportData.mockReset() })

  async function importedMemoryScreen() {
    const element = () => <mockFocusContext.Provider value={mockFocused}><SystemSettingsPanelContent panel="data" /></mockFocusContext.Provider>
    const screen = await render(element())
    return {
      screen,
      button: () => screen.getByRole('button', { name: 'settings.importJson' }),
      press: () => fireEvent.press(screen.getByRole('button', { name: 'settings.importJson' })),
      focus: async (focused: boolean) => { mockFocused = focused; await screen.rerender(element()) },
    }
  }

  function expectNoMemoryReviewFeedback(screen: Awaited<ReturnType<typeof render>>) {
    expect(screen.queryByText('settingsSubsystem.operationFailed')).toBeNull()
    expect(screen.queryByRole('button', { name: 'settings.reviewImportedMemories' })).toBeNull()
    expect(mockDialog.notice).not.toHaveBeenCalled()
    expect(mockDialog.toast).not.toHaveBeenCalled()
  }

  it('does not open a late memory review or navigate when the import finishes after refocus', async () => {
    const saving = deferred<typeof imported>()
    mockImportData.mockImplementationOnce(async options => {
      options.onFileSelectionSettled?.()
      return saving.promise
    })
    const { screen, button, press, focus } = await importedMemoryScreen()
    try {
      await press()
      const signal = mockImportData.mock.calls[0][0].signal as AbortSignal
      await focus(false)
      await focus(true)
      expect(signal.aborted).toBe(false)
      expect(button()).toBeDisabled()
      await act(async () => { saving.resolve(imported); await saving.promise })
      expect(mockDialog.confirm).not.toHaveBeenCalled()
      expect(router.push).not.toHaveBeenCalled()
      expectNoMemoryReviewFeedback(screen)
      expect(button()).toBeEnabled()
      await press()
      expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
      expect(router.push).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => { saving.resolve(imported); await saving.promise })
      await screen.unmount()
    }
  })

  it('retires a pending review on blur and keeps the data command lock until its promise settles', async () => {
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, button, press, focus } = await importedMemoryScreen()
    try {
      await press()
      const reviewSignal = mockDialog.confirm.mock.calls[0][0].signal as AbortSignal
      const importSignal = mockImportData.mock.calls[0][0].signal as AbortSignal
      await focus(false)
      const abortedOnBlur = reviewSignal.aborted
      expect(importSignal.aborted).toBe(false)
      expect(button()).toBeDisabled()
      expect(screen.getByRole('button', { name: 'settings.exportJson' })).toBeDisabled()
      const props = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === 'settings.importJson')![0]
      await act(() => { props.onPress?.({} as any) })
      expect(mockImportData).toHaveBeenCalledTimes(1)
      expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
      expect(router.push).not.toHaveBeenCalled()
      expectNoMemoryReviewFeedback(screen)
      await act(async () => { review.resolve(false); await review.promise })
      expect(abortedOnBlur).toBe(true)
      expect(button()).toBeEnabled()
      expect(screen.getByRole('button', { name: 'settings.exportJson' })).toBeEnabled()
      expectNoMemoryReviewFeedback(screen)
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it('ignores stale approval after refocus and permits a fresh import review', async () => {
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, button, press, focus } = await importedMemoryScreen()
    try {
      await press()
      await focus(false)
      await focus(true)
      expect(button()).toBeDisabled()
      await act(async () => { review.resolve(true); await review.promise })
      expect(router.push).not.toHaveBeenCalled()
      expectNoMemoryReviewFeedback(screen)
      expect(button()).toBeEnabled()
      await press()
      expect(mockImportData).toHaveBeenCalledTimes(2)
      expect(mockDialog.confirm).toHaveBeenCalledTimes(2)
      expect(router.push).toHaveBeenCalledTimes(1)
      expect(router.push).toHaveBeenCalledWith({ pathname: '/settings/memory', params: { focus: 'review', returnTo: 'settings' } })
      expectNoMemoryReviewFeedback(screen)
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it('suppresses an expired review rejection after refocus and permits a fresh import review', async () => {
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, button, press, focus } = await importedMemoryScreen()
    try {
      await press()
      await focus(false)
      await focus(true)
      await act(async () => { review.reject(new Error('Imported memory review rejected after blur')); await review.promise.catch(() => undefined) })
      expect(router.push).not.toHaveBeenCalled()
      expectNoMemoryReviewFeedback(screen)
      expect(button()).toBeEnabled()
      await press()
      expect(mockImportData).toHaveBeenCalledTimes(2)
      expect(mockDialog.confirm).toHaveBeenCalledTimes(2)
      expect(router.push).toHaveBeenCalledTimes(1)
      expectNoMemoryReviewFeedback(screen)
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it('keeps the successful import prompt and navigates once when its active review is approved', async () => {
    const { screen, button, press } = await importedMemoryScreen()
    await press()
    expect(mockImportData).toHaveBeenCalledTimes(1)
    expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
    expect(mockDialog.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: 'settings.importDone', message: 'settings.importMem0DoneMessage: 2',
      confirmLabel: 'settings.reviewImportedMemories', cancelLabel: 'settings.reviewImportedMemoriesLater',
      tone: 'mint', signal: expect.any(AbortSignal),
    }))
    expect(router.push).toHaveBeenCalledTimes(1)
    expect(router.push).toHaveBeenCalledWith({ pathname: '/settings/memory', params: { focus: 'review', returnTo: 'settings' } })
    expect(button()).toBeEnabled()
    expectNoMemoryReviewFeedback(screen)
  })

  it('keeps a successful import when its active review is deferred without extra feedback or navigation', async () => {
    mockDialog.confirm.mockResolvedValueOnce(false)
    const { screen, button, press } = await importedMemoryScreen()
    await press()
    expect(mockImportData).toHaveBeenCalledTimes(1)
    expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
    expect(router.push).not.toHaveBeenCalled()
    expect(button()).toBeEnabled()
    expectNoMemoryReviewFeedback(screen)
  })

  it.each(['prompt', 'navigation'])('keeps the imported count and retries only review after a %s failure', async failure => {
    if (failure === 'prompt') mockDialog.confirm.mockRejectedValueOnce(new Error('Review unavailable'))
    else jest.mocked(router.push).mockImplementationOnce(() => { throw new Error('Navigation unavailable') })
    const { screen, button, press } = await importedMemoryScreen()
    await press()
    expect(screen.queryByText('settingsSubsystem.operationFailed')).toBeNull()
    expect(screen.getByText('settings.importMem0DoneMessage: 2')).toBeTruthy()
    expect(button()).toBeEnabled()
    expect(mockDialog.toast).not.toHaveBeenCalled()
    expect(router.push).toHaveBeenCalledTimes(failure === 'prompt' ? 0 : 1)
    const retry = () => fireEvent.press(screen.getByRole('button', { name: 'settings.reviewImportedMemories' }))
    jest.mocked(router.push).mockImplementationOnce(() => { throw new Error('Still unavailable') })
    await retry()
    expect(mockDialog.toast).toHaveBeenCalledWith({ title: 'settings.reviewImportedMemories', message: 'settingsSubsystem.operationFailed', tone: 'danger' })
    expect(screen.getByText('settings.importMem0DoneMessage: 2')).toBeTruthy()
    await retry()
    expect(mockImportData).toHaveBeenCalledTimes(1)
    expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
    expect(router.push).toHaveBeenLastCalledWith({ pathname: '/settings/memory', params: { focus: 'review', returnTo: 'settings' } })
    expect(mockDialog.toast).toHaveBeenCalledTimes(1)
    expect(mockDialog.notice).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'settings.reviewImportedMemories' })).toBeNull()
  })

  it('clears the previous review when a new import fails and allows retrying the import', async () => {
    mockDialog.confirm.mockRejectedValueOnce(new Error('Review unavailable'))
    const { screen, press } = await importedMemoryScreen()
    await press()
    expect(screen.getByRole('button', { name: 'settings.reviewImportedMemories' })).toBeEnabled()
    mockImportData.mockRejectedValueOnce(new Error('Read failed'))
    await press()
    expect(screen.queryByText('settings.importMem0DoneMessage: 2')).toBeNull()
    expect(screen.queryByRole('button', { name: 'settings.reviewImportedMemories' })).toBeNull()
    expect(screen.getByTestId('portable-import-status')).toHaveTextContent('settingsSubsystem.operationFailed')
    await press()
    expect(mockImportData).toHaveBeenCalledTimes(3)
    expect(router.push).toHaveBeenCalledTimes(1)
    expectNoMemoryReviewFeedback(screen)
  })
})

it.each([
  ['selection_cancelled', 'settings.importCancelledMessage'],
  ['operation_cancelled', 'settings.importCancelledMessage'],
  ['invalid_json', 'settings.importInvalidJsonMessage'],
  ['file_too_large', 'settings.backupOverImportLimit: 64 MiB'],
  ['preview_changed', 'settings.importPreviewChangedMessage'],
  ['workspace_limit_exceeded', 'settings.importWorkspaceLimitMessage'],
  ['workspace_link_limit_exceeded', 'settings.importWorkspaceLinkLimitMessage'],
  ['usage_unreadable', 'settings.importUnreadableUsage'],
  ['chat_reply_active', 'settings.importChatReplyActiveMessage'],
  ['protected_storage_required', 'settings.importProtectedStorageRequiredMessage'],
])('reports %s accurately and releases the import controls', async (reason, message) => {
  mockImportData.mockResolvedValueOnce({ ok: false, kind: 'invalid', reason })
  const screen = await render(<SystemSettingsPanelContent panel="data" />)
  await fireEvent.press(screen.getByText('settings.importJson'))
  expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ message }))
  expect(screen.getByRole('button', { name: 'settings.importJson' })).toBeEnabled()
})

it('reports incomplete import recovery instead of saying the import was skipped', async () => {
  mockImportData.mockResolvedValueOnce({ ok: false, kind: 'invalid', reason: 'recovery_required' })
  const screen = await render(<SystemSettingsPanelContent panel="data" />)
  await fireEvent.press(screen.getByText('settings.importJson'))
  expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({
    title: 'settings.importRecoveryRequiredTitle',
    message: 'settings.importRecoveryRequiredMessage',
  }))
})

it.each([
  { settingsRefreshPending: undefined, message: 'settings.importDoneMessage', tone: 'mint' },
  { settingsRefreshPending: true, message: 'settings.importSettingsRefreshPendingMessage', tone: 'amber' },
] as const)('reports a committed import with $tone feedback and releases the import controls', async ({ settingsRefreshPending, message, tone }) => {
  mockImportData.mockResolvedValueOnce({ ok: true, kind: 'islemind', conversations: 0, settingsRefreshPending })
  const screen = await render(<SystemSettingsPanelContent panel="data" />)
  const importButton = screen.getByRole('button', { name: 'settings.importJson' })

  await fireEvent.press(importButton)

  expect(mockDialog.notice).toHaveBeenCalledWith({ title: 'settings.importDone', message, tone })
  expect(importButton).not.toBeDisabled()
})

it.each([
  [new ConversationRepositoryDataError(), 'settings.exportUnreadableConversations'],
  [new UsageRecordRepositoryDataError(), 'settings.exportUnreadableUsage'],
] as const)('explains when %s prevents a backup and releases the controls', async (error, message) => {
  mockExportData.mockRejectedValueOnce(error)
  const screen = await render(<SystemSettingsPanelContent panel="data" />)
  const exportButton = screen.getByRole('button', { name: 'settings.exportJson' })
  await fireEvent.press(exportButton)
  expect(mockDialog.notice).toHaveBeenCalledTimes(1)
  expect(mockDialog.notice).toHaveBeenCalledWith({
    title: 'settings.exportStopped', message, tone: 'danger',
  })
  expect(screen.queryByText('settingsSubsystem.operationFailed')).toBeNull()
  expect(exportButton).toBeEnabled()
})

it('reports a browser backup as generated without presenting an expiring blob URL as a saved file', async () => {
  mockExportData.mockResolvedValueOnce({ uri: 'blob:http://localhost/temporary-backup' })
  const screen = await render(<SystemSettingsPanelContent panel="data" />)
  await fireEvent.press(screen.getByText('settings.exportJson'))
  expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({
    title: 'settings.exportReady', message: 'settings.exportBrowserReadyMessage',
  }))
  expect(screen.getByRole('button', { name: 'settings.exportJson' })).toBeEnabled()
})

it('asks to verify a shared backup and reports completion only after a retry saves to Downloads', async () => {
  const uri = 'file:///app-private/backup.json'
  mockExportData.mockResolvedValueOnce({ uri })
  const screen = await render(<SystemSettingsPanelContent panel="data" />)
  const exportButton = screen.getByRole('button', { name: 'settings.exportJson' })
  await fireEvent.press(exportButton)
  expect(mockDialog.notice).toHaveBeenCalledWith({
    title: 'settings.exportReady', message: 'settings.exportShareReadyMessage', tone: 'amber',
  })
  expect(exportButton).toBeEnabled()
  expect(mockExportData).toHaveBeenCalledTimes(1)

  mockExportData.mockResolvedValueOnce({ uri, publicUri: 'content://media/downloads/42' })
  await fireEvent.press(exportButton)
  expect(mockExportData).toHaveBeenCalledTimes(2)
  expect(mockDialog.notice).toHaveBeenLastCalledWith({
    title: 'settings.exportDone', message: 'settings.exportDoneMessage', tone: 'mint',
  })
  expect(exportButton).toBeEnabled()
})

it.each([
  [{ uri: 'blob:http://localhost/oversized' }, 'settings.exportBrowserReadyMessage'],
  [{ uri: 'file:///app-private/backup.json' }, 'settings.exportShareReadyMessage'],
  [{ uri: 'file:///app/backups.json', publicUri: 'content://media/downloads/42', sharingFailed: true }, 'settings.exportDownloadsWithoutSharing'],
] as const)('warns before reporting delivery and privacy details for an oversized backup: %j', async (file, message) => {
  mockExportData.mockResolvedValueOnce({ ...file, importLimitExceeded: true,
    tavernSnapshotAudits: { review: { hiddenRelationshipMemoryOmitted: 1 } },
  })
  const screen = await render(<SystemSettingsPanelContent panel="data" />)
  const exportButton = screen.getByRole('button', { name: 'settings.exportJson' })
  await fireEvent.press(exportButton)
  expect(mockDialog.notice).toHaveBeenCalledWith({
    title: 'settings.exportArchiveOnly', tone: 'amber',
    message: ['settings.backupOverImportLimit: 64 MiB', 'settings.exportFewerCategories', message, 'settings.exportTavernAuditNotice'].join('\n\n'),
  })
  expect(exportButton).toBeEnabled()
})

it('returns keyboard focus to the browser export action after its result closes', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const pendingDialogs = jest.spyOn(mockDialog, 'hasPendingDialogs').mockReturnValue(true)
  let onDialogChange: (() => void) | undefined
  const subscription = jest.spyOn(mockDialog, 'subscribeDialogs').mockImplementation(listener => {
    onDialogChange = listener
    return () => { onDialogChange = undefined }
  })
  const body = {}
  const ownerDocument = { body, activeElement: body }
  const target = { ownerDocument, isConnected: true, focus: jest.fn() }
  ownerDocument.activeElement = target
  const publishing = deferred<{ uri: string }>()
  mockExportData.mockReturnValueOnce(publishing.promise)
  try {
    const screen = await render(<SystemSettingsPanelContent panel="data" />)
    const exportButton = screen.getByRole('button', { name: 'settings.exportJson' })
    await fireEvent(exportButton, 'press', { target, currentTarget: ownerDocument })
    expect(exportButton).toBeDisabled()
    ownerDocument.activeElement = body
    await act(() => publishing.resolve({ uri: 'blob:http://localhost/backup' }))
    expect(onDialogChange).toBeDefined()
    expect(target.focus).not.toHaveBeenCalled()

    pendingDialogs.mockReturnValue(false)
    onDialogChange?.()
    await waitFor(() => expect(target.focus).toHaveBeenCalledTimes(1))
  } finally {
    subscription.mockRestore()
    pendingDialogs.mockRestore()
    platform.restore()
  }
})

it('presents independently checked backup categories and exports only the checked categories', async () => {
  mockExportData.mockResolvedValueOnce({ uri: 'blob:http://localhost/selected-backup', importLimitExceeded: true })
  const screen = await render(<SystemSettingsPanelContent panel="data" />)
  await fireEvent.press(screen.getByTestId('settings-task-selected-export'))
  const editor = within(screen.getByTestId('settings-task-editor-selected-export'))
  const categories = editor.getAllByRole('checkbox', { checked: true })
  const documents = editor.getByRole('checkbox', { name: 'documents.title', checked: true })
  expect(categories).toHaveLength(10)
  for (const category of categories) await fireEvent.press(category)
  const exportButton = editor.getByRole('button', { name: 'settings.exportSelectedJson' })
  expect(exportButton).toBeDisabled()
  expect(editor.getAllByRole('checkbox', { checked: false })).toHaveLength(10)

  await fireEvent.press(documents)
  expect(editor.getAllByRole('checkbox', { checked: true })).toHaveLength(1)
  await fireEvent.press(exportButton)
  expect(mockExportData).toHaveBeenCalledWith(expect.objectContaining({ selection: { mode: 'selective', categories: ['documents'] } }))
  expect(mockDialog.notice).toHaveBeenCalledWith({
    title: 'settings.exportArchiveOnly', tone: 'amber',
    message: 'settings.backupOverImportLimit: 64 MiB\n\nsettings.exportBrowserReadyMessage',
  })
})

it('reports each export failure once at its own action with the category editor open', async () => {
  const screen = await render(<SystemSettingsPanelContent panel="data" />)
  await fireEvent.press(screen.getByTestId('settings-task-selected-export'))
  const editor = within(screen.getByTestId('settings-task-editor-selected-export'))
  mockExportData.mockRejectedValueOnce(new Error('Download unavailable'))
  await fireEvent.press(editor.getByRole('button', { name: 'settings.exportSelectedJson' }))
  expect(screen.getAllByText('settingsSubsystem.operationFailed')).toHaveLength(1)
  expect(editor.getByTestId('portable-import-status')).toHaveTextContent('settingsSubsystem.operationFailed')
  mockExportData.mockRejectedValueOnce(new Error('Download unavailable'))
  await fireEvent.press(screen.getByRole('button', { name: 'settings.exportJson' }))
  expect(screen.getAllByText('settingsSubsystem.operationFailed')).toHaveLength(1)
  expect(editor.queryByTestId('portable-import-status')).toBeNull()
  expect(within(screen.getByTestId('settings-data-actions')).getByTestId('portable-import-status')).toHaveTextContent('settingsSubsystem.operationFailed')
})

it('reports the saved Downloads backup even when the system share sheet did not open', async () => {
  mockExportData.mockResolvedValueOnce({ uri: 'file:///app-private/backup.json', publicUri: 'content://media/downloads/fixture', sharingFailed: true })
  const screen = await render(<SystemSettingsPanelContent panel="data" />)
  const exportButton = screen.getByRole('button', { name: 'settings.exportJson' })

  await fireEvent.press(exportButton)

  expect(mockDialog.notice).toHaveBeenCalledWith({
    title: 'settings.exportDone', message: 'settings.exportDownloadsWithoutSharing', tone: 'amber',
  })
  expect(exportButton).toBeEnabled()
})

it.each(['web', 'android'] as const)('does not dispatch a %s backup export after the page closes during preparation', async os => {
  const platform = jest.replaceProperty(Platform, 'OS', os)
  const prepared = deferred<{ json: string }>()
  const exportJson = jest.fn(() => prepared.promise)
  const exportJsonFile = jest.fn(async (_json: string, _options?: { signal?: AbortSignal }) => ({ uri: os === 'web' ? 'blob:synthetic-backup' : 'file:///app-private/backup.json' }))
  const application = createPortableDataApplication({
    payload: { exportJson, importJson: jest.fn(), clearAllData: jest.fn() },
    transfer: { exportJsonFile, selectJsonFile: jest.fn() },
  })
  mockExportData.mockImplementation(options => application.exportToJsonFileDetailed(options))
  try {
    const screen = await render(<SystemSettingsPanelContent panel="data" />)
    await fireEvent.press(screen.getByRole('button', { name: 'settings.exportJson' }))
    expect(exportJson).toHaveBeenCalledTimes(1)
    await screen.unmount()
    await act(() => prepared.resolve({ json: '{"synthetic":true}' }))

    expect(exportJsonFile).not.toHaveBeenCalled()
    expect(mockDialog.notice).not.toHaveBeenCalled()

    const reopened = await render(<SystemSettingsPanelContent panel="data" />)
    await fireEvent.press(reopened.getByRole('button', { name: 'settings.exportJson' }))
    expect(exportJsonFile).toHaveBeenCalledTimes(1)
    expect(exportJsonFile).toHaveBeenCalledWith('{"synthetic":true}', { signal: expect.objectContaining({ aborted: false }) })
  } finally {
    mockExportData.mockReset()
    platform.restore()
  }
})

it.each(['success', 'false', 'reject'] as const)('confirms a runtime-log copy only after a verified clipboard result: %s', async outcome => {
  if (outcome === 'reject') mockClipboardWrite.mockRejectedValueOnce(new Error('clipboard denied'))
  else mockClipboardWrite.mockResolvedValueOnce(outcome === 'success')
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogCopy' }))
  expect(mockClipboardWrite).toHaveBeenCalledWith('runtime fixture')
  expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({
    title: outcome === 'success' ? 'settings.runtimeLogCopied' : 'settings.runtimeLogCopyFailed',
    tone: outcome === 'success' ? 'mint' : 'danger',
  }))
  if (outcome !== 'success') expect(mockDialog.toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.runtimeLogCopied' }))
})

it.each(['', '  \n'])('does not copy an empty runtime log or its placeholder: %j', async text => {
  mockRuntimeLogRead.mockResolvedValueOnce(text)
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  const copy = screen.getByRole('button', { name: 'settings.runtimeLogCopy' })
  await fireEvent.press(copy)
  expect(mockClipboardWrite).not.toHaveBeenCalled()
  expect(mockDialog.toast.mock.calls).toEqual([[{ title: 'settings.runtimeLogEmpty', tone: 'amber' }]])
  await fireEvent.press(copy)
  expect(mockClipboardWrite).toHaveBeenCalledWith('runtime fixture')
})

it.each(['missing', 'empty', 'unavailable', 'rejected', 'unreadable'] as const)('never copies a runtime log when sharing is %s', async reason => {
  const empty = reason === 'missing' || reason === 'empty'
  if (reason === 'unreadable') mockRuntimeLogInfo.mockRejectedValueOnce(new Error('Unable to inspect the runtime log'))
  else mockRuntimeLogInfo.mockResolvedValueOnce({ exists: reason !== 'missing', path: 'file:///runtime-fixture.json', size: empty ? 0 : 100 })
  if (reason === 'rejected') {
    mockRuntimeLogSharingAvailable.mockResolvedValueOnce(true)
    mockRuntimeLogShare.mockRejectedValueOnce(new Error('share unavailable'))
  }
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  await openRuntimeLogDetails(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogShare' }))
  expect(mockRuntimeLogRead).not.toHaveBeenCalled()
  expect(mockClipboardWrite).not.toHaveBeenCalled()
  expect(mockRuntimeLogSharingAvailable).toHaveBeenCalledTimes(empty || reason === 'unreadable' ? 0 : 1)
  expect(mockRuntimeLogShare).toHaveBeenCalledTimes(reason === 'rejected' ? 1 : 0)
  expect(mockDialog.toast).toHaveBeenCalledTimes(1)
  expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({
    title: empty ? 'settings.runtimeLogEmpty' : 'settings.runtimeLogShareFailed', tone: empty ? 'amber' : 'danger',
  }))
  expect(screen.getByRole('button', { name: 'settings.runtimeLogCopy' })).toBeEnabled()
})

it.each([false, true])('ignores a late runtime-log share capability after leaving: %s', async available => {
  const sharing = deferred<boolean>()
  mockRuntimeLogInfo.mockResolvedValueOnce({ exists: true, path: 'file:///runtime-fixture.json', size: 100 })
  mockRuntimeLogSharingAvailable.mockReturnValueOnce(sharing.promise)
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  await openRuntimeLogDetails(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogShare' }))
  await waitFor(() => expect(mockRuntimeLogSharingAvailable).toHaveBeenCalledTimes(1))
  await screen.unmount()
  await act(() => sharing.resolve(available))
  expect(mockRuntimeLogShare).not.toHaveBeenCalled()
  expect(mockRuntimeLogRead).not.toHaveBeenCalled()
  expect(mockClipboardWrite).not.toHaveBeenCalled()
  expect(mockDialog.toast).not.toHaveBeenCalled()
})

it('reports runtime-log reading failure before clipboard access and lets the user retry', async () => {
  mockRuntimeLogRead.mockRejectedValueOnce(new Error('log storage unavailable'))
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogCopy' }))
  expect(mockRuntimeLogRead).toHaveBeenCalledWith(undefined, { throwOnError: true })
  expect(mockClipboardWrite).not.toHaveBeenCalled()
  expect(mockDialog.toast).toHaveBeenCalledWith({ title: 'settings.runtimeLogCopyFailed', tone: 'danger' })
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogCopy' }))
  expect(mockClipboardWrite).toHaveBeenCalledWith('runtime fixture')
  expect(mockClipboardWrite).toHaveBeenCalledTimes(1)
  expect(mockDialog.toast).toHaveBeenLastCalledWith({ title: 'settings.runtimeLogCopied', tone: 'mint' })
})

it.each(['copy', 'missing file'] as const)('preserves the clipboard when there is no log text: %s', async action => {
  if (action === 'copy') mockRuntimeLogRead.mockResolvedValueOnce('  \n')
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  if (action !== 'copy') await openRuntimeLogDetails(screen)
  const name = action === 'copy' ? 'settings.runtimeLogCopy' : 'settings.runtimeLogShare'
  await fireEvent.press(screen.getByRole('button', { name }))

  expect(mockClipboardWrite).not.toHaveBeenCalled()
  expect(mockRuntimeLogShare).not.toHaveBeenCalled()
  expect(mockDialog.toast).toHaveBeenCalledTimes(1)
  expect(mockDialog.toast).toHaveBeenCalledWith({ title: 'settings.runtimeLogEmpty', tone: 'amber' })

  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogCopy' }))
  expect(mockClipboardWrite).toHaveBeenCalledWith('runtime fixture')
  expect(mockDialog.toast).toHaveBeenLastCalledWith({ title: 'settings.runtimeLogCopied', tone: 'mint' })
})

it('reports a failed file inspection instead of copying a log the user asked to share', async () => {
  mockRuntimeLogInfo.mockResolvedValueOnce({ exists: false, size: 0, path: 'local', unavailable: true })
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  await openRuntimeLogDetails(screen)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogShare' }))

  expect(mockRuntimeLogRead).not.toHaveBeenCalled()
  expect(mockRuntimeLogShare).not.toHaveBeenCalled()
  expect(mockClipboardWrite).not.toHaveBeenCalled()
  expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.runtimeLogShareFailed', tone: 'danger' }))
})

it('owns the shared Web writer through a pending log copy and ignores same-tick repeats', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferred<boolean>()
  mockClipboardWrite.mockReturnValueOnce(pending.promise)
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  try {
    const copy = runtimeLogCopyProps().onPress as () => void
    await act(() => { copy(); copy() })
    await waitFor(() => expect(mockClipboardWrite).toHaveBeenCalledTimes(1))
    expect(mockRuntimeLogRead).toHaveBeenCalledTimes(1)
    expect(isWebClipboardWritePending()).toBe(true)
    expect(screen.getByRole('button', { name: 'settings.runtimeLogCopy' })).toBeDisabled()
    expect(runtimeLogCopyProps().busy).toBe(true)
    await expect(writeClipboardText('another source')).resolves.toBe(false)
    expect(mockClipboardWrite).toHaveBeenCalledTimes(1)
    expect(mockDialog.toast).not.toHaveBeenCalled()

    await act(async () => { pending.resolve(true); await pending.promise })
    await waitFor(() => expect(screen.getByRole('button', { name: 'settings.runtimeLogCopy' })).toBeEnabled())
    expect(runtimeLogCopyProps().busy).toBe(false)
    expect(isWebClipboardWritePending()).toBe(false)
    expect(mockClipboardWrite).toHaveBeenCalledTimes(1)
    expect(mockDialog.toast).toHaveBeenCalledTimes(1)
    expect(mockDialog.toast).toHaveBeenCalledWith({ title: 'settings.runtimeLogCopied', tone: 'mint' })
  } finally {
    await act(async () => { pending.resolve(true); await pending.promise })
    await screen.unmount()
  }
})

it('silently ignores stale log-copy callbacks while an external Web writer owns the clipboard across remounts', async () => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferred<boolean>()
  mockClipboardWrite.mockReturnValueOnce(pending.promise)
  let screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  let external: Promise<boolean> | undefined
  try {
    const copy = runtimeLogCopyProps().onPress as () => void
    await act(() => { external = writeClipboardText('another source'); copy() })
    expect(mockClipboardWrite).toHaveBeenCalledTimes(1)
    expect(mockRuntimeLogRead).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'settings.runtimeLogCopy' })).toBeDisabled()
    expect(runtimeLogCopyProps().busy).toBe(true)
    expect(mockDialog.toast).not.toHaveBeenCalled()

    await screen.unmount()
    screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
    expect(screen.getByRole('button', { name: 'settings.runtimeLogCopy' })).toBeDisabled()
    await act(() => (runtimeLogCopyProps().onPress as () => void)())
    expect(mockClipboardWrite).toHaveBeenCalledTimes(1)
    expect(mockRuntimeLogRead).not.toHaveBeenCalled()

    await act(async () => { pending.resolve(true); await external })
    expect(screen.getByRole('button', { name: 'settings.runtimeLogCopy' })).toBeEnabled()
    expect(mockDialog.toast).not.toHaveBeenCalled()
    expect(mockClipboardWrite).toHaveBeenCalledTimes(1)
    await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogCopy' }))
    await waitFor(() => expect(mockDialog.toast).toHaveBeenCalledWith({ title: 'settings.runtimeLogCopied', tone: 'mint' }))
    expect(mockClipboardWrite).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => { pending.resolve(true); await external })
    await screen.unmount()
  }
})

it.each(['log read', 'empty-file share', 'unavailable sharing'] as const)(
  'keeps Web clipboard ownership independent of feedback after awaiting %s', async stage => {
    jest.replaceProperty(Platform, 'OS', 'web')
    const read = deferred<string>(), info = deferred<{ exists: boolean; path: string; size: number }>()
    const sharing = deferred<boolean>(), pending = deferred<boolean>()
    mockClipboardWrite.mockReturnValueOnce(pending.promise)
    if (stage === 'log read') mockRuntimeLogRead.mockReturnValueOnce(read.promise)
    else if (stage === 'empty-file share') mockRuntimeLogInfo.mockReturnValueOnce(info.promise)
    else {
      mockRuntimeLogInfo.mockResolvedValueOnce({ exists: true, path: 'file:///runtime-fixture.json', size: 100 })
      mockRuntimeLogSharingAvailable.mockReturnValueOnce(sharing.promise)
    }
    const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
    let external: Promise<boolean> | undefined
    try {
      if (stage === 'log read') {
        await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogCopy' }))
        await waitFor(() => expect(mockRuntimeLogRead).toHaveBeenCalledTimes(1))
      } else {
        await openRuntimeLogDetails(screen)
        await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogShare' }))
        await waitFor(() => expect(stage === 'empty-file share' ? mockRuntimeLogInfo : mockRuntimeLogSharingAvailable).toHaveBeenCalledTimes(1))
      }
      await act(() => { external = writeClipboardText('another source') })
      await act(async () => {
        read.resolve('runtime fixture')
        info.resolve({ exists: false, path: 'file:///runtime-fixture.json', size: 0 })
        sharing.resolve(false)
      })
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.runtimeDiagnosticsRun' })).toBeEnabled())
      expect(mockClipboardWrite).toHaveBeenCalledTimes(1)
      expect(mockRuntimeLogRead).toHaveBeenCalledTimes(stage === 'log read' ? 1 : 0)
      expect(mockRuntimeLogShare).not.toHaveBeenCalled()
      expect(isWebClipboardWritePending()).toBe(true)
      if (stage === 'log read') expect(mockDialog.toast).not.toHaveBeenCalled()
      else expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({
        title: stage === 'empty-file share' ? 'settings.runtimeLogEmpty' : 'settings.runtimeLogShareFailed',
      }))
      expect(screen.getByRole('button', { name: 'settings.runtimeLogCopy' })).toBeDisabled()

      await act(async () => { pending.resolve(true); await external })
      expect(screen.getByRole('button', { name: 'settings.runtimeLogCopy' })).toBeEnabled()
      expect(mockClipboardWrite).toHaveBeenCalledTimes(1)
      expect(mockDialog.toast).toHaveBeenCalledTimes(stage === 'log read' ? 0 : 1)
      await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogCopy' }))
      await waitFor(() => expect(mockClipboardWrite).toHaveBeenCalledTimes(2))
      expect(mockDialog.toast).toHaveBeenCalledWith({ title: 'settings.runtimeLogCopied', tone: 'mint' })
    } finally {
      await act(async () => {
        read.resolve('runtime fixture')
        info.resolve({ exists: false, path: 'file:///runtime-fixture.json', size: 0 })
        sharing.resolve(false)
        pending.resolve(true)
        await external
      })
      await screen.unmount()
    }
  },
)

it.each(['unmount', 'panel replacement'] as const)('retains an active Web log write after %s without stale feedback', async navigation => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferred<boolean>()
  mockClipboardWrite.mockReturnValueOnce(pending.promise)
  let screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogCopy' }))
    await waitFor(() => expect(mockClipboardWrite).toHaveBeenCalledTimes(1))
    if (navigation === 'unmount') {
      await screen.unmount()
      screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
    } else {
      await screen.rerender(<SystemSettingsPanelContent panel="appearance" />)
      await screen.rerender(<SystemSettingsPanelContent panel="diagnostics" />)
    }
    expect(isWebClipboardWritePending()).toBe(true)
    expect(screen.getByRole('button', { name: 'settings.runtimeLogCopy' })).toBeDisabled()
    expect(runtimeLogCopyProps().busy).toBe(true)
    await act(() => (runtimeLogCopyProps().onPress as () => void)())
    expect(mockClipboardWrite).toHaveBeenCalledTimes(1)

    await act(async () => { pending.resolve(true); await pending.promise })
    await waitFor(() => expect(screen.getByRole('button', { name: 'settings.runtimeLogCopy' })).toBeEnabled())
    expect(isWebClipboardWritePending()).toBe(false)
    expect(mockDialog.toast).not.toHaveBeenCalled()
    expect(mockClipboardWrite).toHaveBeenCalledTimes(1)
    await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogCopy' }))
    await waitFor(() => expect(mockDialog.toast).toHaveBeenCalledWith({ title: 'settings.runtimeLogCopied', tone: 'mint' }))
    expect(mockClipboardWrite).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => { pending.resolve(true); await pending.promise })
    await screen.unmount()
  }
})

it.each(['false', 'reject'] as const)('releases a failed Web log write and permits a fresh retry after %s', async outcome => {
  jest.replaceProperty(Platform, 'OS', 'web')
  const pending = deferred<boolean>()
  mockClipboardWrite.mockReturnValueOnce(pending.promise)
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogCopy' }))
    await waitFor(() => expect(mockClipboardWrite).toHaveBeenCalledTimes(1))
    expect(isWebClipboardWritePending()).toBe(true)
    expect(runtimeLogCopyProps().busy).toBe(true)
    await act(async () => {
      if (outcome === 'reject') pending.reject(new Error('Clipboard unavailable'))
      else pending.resolve(false)
      await pending.promise.catch(() => undefined)
    })
    await waitFor(() => expect(screen.getByRole('button', { name: 'settings.runtimeLogCopy' })).toBeEnabled())
    expect(isWebClipboardWritePending()).toBe(false)
    expect(runtimeLogCopyProps().busy).toBe(false)
    expect(mockDialog.toast).toHaveBeenCalledTimes(1)
    expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.runtimeLogCopyFailed', tone: 'danger' }))

    await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogCopy' }))
    await waitFor(() => expect(mockDialog.toast).toHaveBeenCalledTimes(2))
    expect(mockDialog.toast).toHaveBeenLastCalledWith({ title: 'settings.runtimeLogCopied', tone: 'mint' })
    expect(mockClipboardWrite).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => { pending.resolve(true); await pending.promise.catch(() => undefined) })
    await screen.unmount()
  }
})

it.each(['web', 'android', 'ios'] as const)('preserves independent %s file sharing and native log copying during another clipboard write', async os => {
  jest.replaceProperty(Platform, 'OS', os)
  const pending = deferred<boolean>()
  mockClipboardWrite.mockReturnValueOnce(pending.promise)
  mockRuntimeLogInfo.mockResolvedValueOnce({ exists: true, path: 'file:///runtime-fixture.json', size: 100 })
  mockRuntimeLogSharingAvailable.mockResolvedValueOnce(true)
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  let external: Promise<boolean> | undefined
  try {
    await openRuntimeLogDetails(screen)
    await act(() => { external = writeClipboardText('another source') })
    const copy = screen.getByRole('button', { name: 'settings.runtimeLogCopy' })
    expect(isWebClipboardWritePending()).toBe(os === 'web')
    if (os === 'web') expect(copy).toBeDisabled()
    else {
      expect(copy).toBeEnabled()
      expect(runtimeLogCopyProps().busy).toBeFalsy()
      await fireEvent.press(copy)
      await waitFor(() => expect(mockDialog.toast).toHaveBeenCalledWith({ title: 'settings.runtimeLogCopied', tone: 'mint' }))
    }
    const share = screen.getByRole('button', { name: 'settings.runtimeLogShare' })
    expect(share).toBeEnabled()
    await fireEvent.press(share)
    await waitFor(() => expect(mockRuntimeLogShare).toHaveBeenCalledTimes(1))
    expect(mockRuntimeLogShare).toHaveBeenCalledWith('file:///runtime-fixture.json', {
      mimeType: 'application/json', dialogTitle: 'settings.runtimeLogShare',
    })
    expect(mockRuntimeLogRead).toHaveBeenCalledTimes(os === 'web' ? 0 : 1)
    expect(mockClipboardWrite).toHaveBeenCalledTimes(os === 'web' ? 1 : 2)
    expect(mockDialog.toast).not.toHaveBeenCalledWith(expect.objectContaining({ tone: 'danger' }))
  } finally {
    await act(async () => { pending.resolve(true); await external })
    await screen.unmount()
  }
})


it('cancels import and suppresses its completion after the page unmounts', async () => {
  const pending = deferred<any>()
  mockImportData.mockReturnValueOnce(pending.promise)
  const screen = await render(<SystemSettingsPanelContent panel="data" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.importJson' }))
  const options = mockImportData.mock.calls.at(-1)[0]
  await screen.unmount()
  expect(options.signal.aborted).toBe(true)
  expect(await options.confirmRestore({})).toBe(false)
  await act(() => pending.resolve({ ok: true, kind: 'islemind', conversations: 1 }))
  expect(mockDialog.notice).not.toHaveBeenCalled()
})

it('does not export private workspace contents after a late confirmation', async () => {
  const pending = deferred<boolean>()
  mockDialog.confirm.mockReturnValueOnce(pending.promise)
  const screen = await render(<SystemSettingsPanelContent panel="data" />)
  await fireEvent.press(screen.getByTestId('settings-task-private-export'))
  await fireEvent.press(screen.getAllByRole('button', { name: 'settings.exportTavernPrivateJson' }).at(-1)!)
  await screen.unmount()
  await act(() => pending.resolve(true))
  expect(mockExportData).not.toHaveBeenCalled()
})

describe('private export confirmation focus lifetime', () => {
  const exported = { uri: 'file:///synthetic-private-backup.json', publicUri: 'content://media/downloads/43' }

  beforeEach(() => { mockExportData.mockReset().mockResolvedValue(exported) })
  afterEach(() => { mockExportData.mockReset() })

  async function privateExportScreen() {
    const element = () => <mockFocusContext.Provider value={mockFocused}><SystemSettingsPanelContent panel="data" /></mockFocusContext.Provider>
    const screen = await render(element())
    await fireEvent.press(screen.getByTestId('settings-task-private-export'))
    const button = () => screen.getAllByRole('button', { name: 'settings.exportTavernPrivateJson' }).at(-1)!
    return {
      screen,
      button,
      press: () => fireEvent.press(button()),
      focus: async (focused: boolean) => { mockFocused = focused; await screen.rerender(element()) },
    }
  }

  function expectNoDataFeedback(screen: Awaited<ReturnType<typeof render>>) {
    expect(screen.queryByText('settingsSubsystem.operationFailed')).toBeNull()
    expect(mockDialog.toast).not.toHaveBeenCalled()
    expect(mockDialog.notice).not.toHaveBeenCalled()
  }

  it('does not suggest a category backup as a substitute for an oversized private export', async () => {
    mockDialog.confirm.mockResolvedValueOnce(true)
    mockExportData.mockResolvedValueOnce({ ...exported, importLimitExceeded: true })
    const { press } = await privateExportScreen()
    await press()
    expect(mockDialog.notice).toHaveBeenCalledWith({
      title: 'settings.exportArchiveOnly', tone: 'amber',
      message: 'settings.backupOverImportLimit: 64 MiB\n\nsettings.exportDoneMessage',
    })
  })

  it('aborts a pending review on blur and keeps the command locked until its promise settles', async () => {
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, button, press, focus } = await privateExportScreen()
    try {
      await press()
      const signal = mockDialog.confirm.mock.calls[0][0].signal as AbortSignal
      await focus(false)
      expect(signal.aborted).toBe(true)
      expect(button()).toBeDisabled()
      expect(screen.getByRole('button', { name: 'settings.exportJson' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'settings.importJson' })).toBeDisabled()
      const props = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === 'settings.exportTavernPrivateJson')![0]
      await act(() => { props.onPress?.({} as any) })
      expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
      expect(mockExportData).not.toHaveBeenCalled()
      expectNoDataFeedback(screen)
      await act(async () => { review.resolve(true); await review.promise })
      expect(mockExportData).not.toHaveBeenCalled()
      expect(button()).toBeEnabled()
      expectNoDataFeedback(screen)
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it('ignores stale approval after refocus and accepts fresh consent', async () => {
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, button, press, focus } = await privateExportScreen()
    try {
      await press()
      await focus(false)
      await focus(true)
      expect(button()).toBeDisabled()
      await act(async () => { review.resolve(true); await review.promise })
      expect(mockExportData).not.toHaveBeenCalled()
      expectNoDataFeedback(screen)
      expect(button()).toBeEnabled()
      await press()
      expect(mockDialog.confirm).toHaveBeenCalledTimes(2)
      expect(mockExportData).toHaveBeenCalledTimes(1)
      expect(mockExportData).toHaveBeenCalledWith(expect.objectContaining({
        tavern: { includeHiddenMemory: true, includePendingWritebacks: true },
        signal: expect.objectContaining({ aborted: false }),
      }))
      expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.exportDone', tone: 'mint' }))
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it('suppresses an expired review rejection after refocus and accepts fresh consent', async () => {
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, button, press, focus } = await privateExportScreen()
    try {
      await press()
      await focus(false)
      await focus(true)
      await act(async () => { review.reject(new Error('Private export review rejected after blur')); await review.promise.catch(() => undefined) })
      expect(mockExportData).not.toHaveBeenCalled()
      expectNoDataFeedback(screen)
      expect(button()).toBeEnabled()
      await press()
      expect(mockDialog.confirm).toHaveBeenCalledTimes(2)
      expect(mockExportData).toHaveBeenCalledTimes(1)
      expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.exportDone', tone: 'mint' }))
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it('reports an active review rejection as a data operation failure and permits retry', async () => {
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, button, press } = await privateExportScreen()
    const editor = within(screen.getByTestId('settings-task-editor-private-export'))
    expect(editor.getByText('settings.exportTavernPrivateMessage')).toBeTruthy()
    try {
      await press()
      const signal = mockDialog.confirm.mock.calls[0][0].signal as AbortSignal
      expect(signal.aborted).toBe(false)
      await act(async () => { review.reject(new Error('Active private export review failed')); await review.promise.catch(() => undefined) })
      expect(mockExportData).not.toHaveBeenCalled()
      expect(editor.getByTestId('portable-import-status')).toHaveTextContent('settingsSubsystem.operationFailed')
      expect(mockDialog.notice).not.toHaveBeenCalled()
      expect(button()).toBeEnabled()
      await press()
      expect(mockDialog.confirm).toHaveBeenCalledTimes(2)
      expect(mockExportData).toHaveBeenCalledTimes(1)
      expect(screen.queryByText('settingsSubsystem.operationFailed')).toBeNull()
      expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.exportDone', tone: 'mint' }))
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it.each(['success', 'failure'] as const)('keeps an invoked export active and locked across blur until its real promise settles: %s', async outcome => {
    const commit = deferred<typeof exported>()
    mockExportData.mockReturnValueOnce(commit.promise)
    const { screen, button, press, focus } = await privateExportScreen()
    try {
      await press()
      expect(mockExportData).toHaveBeenCalledTimes(1)
      const writeSignal = mockExportData.mock.calls[0][0].signal as AbortSignal
      await focus(false)
      expect(writeSignal.aborted).toBe(false)
      expect(button()).toBeDisabled()
      expect(screen.getByRole('button', { name: 'settings.exportJson' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'settings.importJson' })).toBeDisabled()
      await focus(true)
      expect(writeSignal.aborted).toBe(false)
      expect(button()).toBeDisabled()
      const props = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === 'settings.exportTavernPrivateJson')![0]
      await act(() => { props.onPress?.({} as any) })
      expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
      expect(mockExportData).toHaveBeenCalledTimes(1)
      expectNoDataFeedback(screen)
      await act(async () => {
        if (outcome === 'success') commit.resolve(exported)
        else commit.reject(new Error('Invoked private export failed after blur'))
        await commit.promise.catch(() => undefined)
      })
      expect(button()).toBeEnabled()
      expect(screen.getByRole('button', { name: 'settings.exportJson' })).toBeEnabled()
      expect(screen.getByRole('button', { name: 'settings.importJson' })).toBeEnabled()
      if (outcome === 'success') {
        expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.exportDone', tone: 'mint' }))
        expect(screen.queryByText('settingsSubsystem.operationFailed')).toBeNull()
      } else {
        expect(screen.getByTestId('portable-import-status')).toHaveTextContent('settingsSubsystem.operationFailed')
        expect(mockDialog.notice).not.toHaveBeenCalled()
        await press()
        expect(mockExportData).toHaveBeenCalledTimes(2)
        expect(screen.queryByText('settingsSubsystem.operationFailed')).toBeNull()
        expect(mockDialog.notice).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.exportDone', tone: 'mint' }))
      }
    } finally {
      await act(async () => { commit.resolve(exported); await commit.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })
})

it('passes the reviewed restore plan and cancellation signal to the confirmation', async () => {
  const preview = { selection: { mode: 'selective' }, selectedCategories: ['documents'], counts: { documents: 2 }, conflicts: [], actions: [], missingDependencies: [], preserveSecureState: true }
  mockImportData.mockImplementationOnce(async options => {
    await options.confirmRestore(preview)
    return { ok: false, kind: 'invalid', reason: 'operation_cancelled' }
  })
  const screen = await render(<SystemSettingsPanelContent panel="data" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.importJson' }))
  const confirm = mockDialog.confirm.mock.calls.at(-1)[0]
  expect(confirm).toMatchObject({ title: 'settings.restorePreviewTitle', signal: expect.any(AbortSignal) })
  expect(confirm.renderBody().props.preview).toBe(preview)
})

it.each(['reset', 'clear'] as const)('serializes %s confirmation and waits for durable completion', async kind => {
  const confirm = deferred<boolean>(), commit = deferred<void>()
  mockDialog.confirm.mockReturnValueOnce(confirm.promise)
  const command = kind === 'reset' ? mockResetSettings : mockClearData
  command.mockReturnValueOnce(commit.promise)
  const label = kind === 'reset' ? 'settings.resetSettings' : 'settings.clearData'
  const screen = await render(<SystemSettingsPanelContent panel="danger" />)
  const props = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === label)![0]
  await act(() => { props.onPress?.({} as any); props.onPress?.({} as any) })
  expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
  expect(command).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: label })).toBeDisabled()
  await act(() => confirm.resolve(true))
  expect(command).toHaveBeenCalledTimes(1)
  if (kind === 'reset') {
    expect(command).toHaveBeenCalledWith(expect.any(AbortSignal))
    expect((command.mock.calls[0][0] as AbortSignal).aborted).toBe(false)
  }
  expect(screen.queryByText(`maintenanceExperience.${kind}Done`)).toBeNull()
  await act(() => commit.resolve())
  expect(screen.getByText(`maintenanceExperience.${kind}Done`)).toBeTruthy()
  expect(screen.getByRole('button', { name: label })).toBeEnabled()
})

it.each(['reset', 'clear'] as const)('rejects late %s confirmation after leaving and reports failures without success', async kind => {
  const confirm = deferred<boolean>()
  mockDialog.confirm.mockReturnValueOnce(confirm.promise)
  const command = kind === 'reset' ? mockResetSettings : mockClearData
  const label = kind === 'reset' ? 'settings.resetSettings' : 'settings.clearData'
  const screen = await render(<SystemSettingsPanelContent panel="danger" />)
  await fireEvent.press(screen.getByRole('button', { name: label }))
  await screen.unmount()
  await act(() => confirm.resolve(true))
  expect(command).not.toHaveBeenCalled()
  command.mockRejectedValueOnce(new Error('persistence failed'))
  const retry = await render(<SystemSettingsPanelContent panel="danger" />)
  await fireEvent.press(retry.getByRole('button', { name: label }))
  expect(retry.getByText('maintenanceExperience.maintenanceFailed')).toBeTruthy()
  expect(retry.queryByText(`maintenanceExperience.${kind}Done`)).toBeNull()
  expect(retry.getByRole('button', { name: label })).toBeEnabled()
})

it.each(['reset', 'clear'] as const)('reports that pending import recovery prevented %s and clears the notice after a successful retry', async kind => {
  const command = kind === 'reset' ? mockResetSettings : mockClearData
  command.mockRejectedValueOnce(new PortableImportRecoveryPendingError())
  const screen = await render(<SystemSettingsPanelContent panel="danger" />)
  const button = () => screen.getByRole('button', { name: kind === 'reset' ? 'settings.resetSettings' : 'settings.clearData' })
  await fireEvent.press(button())
  expect(screen.getByText(`maintenanceExperience.${kind}RecoveryPending`)).toHaveProp('accessibilityLiveRegion', 'polite')
  expect(screen.queryByText(`maintenanceExperience.${kind}Done`)).toBeNull()
  expect(screen.queryByText('maintenanceExperience.maintenanceFailed')).toBeNull()
  expect(button()).toBeEnabled()

  await fireEvent.press(button())
  expect(command).toHaveBeenCalledTimes(2)
  expect(screen.queryByText(`maintenanceExperience.${kind}RecoveryPending`)).toBeNull()
  expect(screen.getByText(`maintenanceExperience.${kind}Done`)).toBeTruthy()
})

it('distinguishes a stopped usage migration from a partial cleanup and requires confirmation again', async () => {
  mockClearData.mockRejectedValueOnce(new PortableUsagePreservationError())
  const screen = await render(<SystemSettingsPanelContent panel="danger" />)
  const button = () => screen.getByRole('button', { name: 'settings.clearData' })
  await fireEvent.press(button())
  expect(screen.getByText('maintenanceExperience.clearUsagePending')).toHaveProp('accessibilityLiveRegion', 'polite')
  expect(screen.queryByText('maintenanceExperience.clearDone')).toBeNull()
  expect(screen.queryByText('maintenanceExperience.maintenanceFailed')).toBeNull()
  expect(button()).toBeEnabled()
  await fireEvent.press(button())
  expect(mockDialog.confirm).toHaveBeenCalledTimes(2)
  expect(mockClearData).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('maintenanceExperience.clearUsagePending')).toBeNull()
  expect(screen.getByText('maintenanceExperience.clearDone')).toBeTruthy()
})

describe('maintenance confirmation focus lifetime', () => {
  async function maintenanceScreen(kind: 'reset' | 'clear') {
    const label = kind === 'reset' ? 'settings.resetSettings' : 'settings.clearData'
    const element = () => <mockFocusContext.Provider value={mockFocused}><SystemSettingsPanelContent panel="danger" /></mockFocusContext.Provider>
    const screen = await render(element())
    return {
      screen,
      label,
      command: kind === 'reset' ? mockResetSettings : mockClearData,
      press: () => fireEvent.press(screen.getByRole('button', { name: label })),
      focus: async (focused: boolean) => { mockFocused = focused; await screen.rerender(element()) },
    }
  }

  function expectNoMaintenanceOutcome(screen: Awaited<ReturnType<typeof render>>) {
    for (const outcome of ['resetDone', 'clearDone', 'resetRecoveryPending', 'clearRecoveryPending', 'clearUsagePending', 'maintenanceFailed']) {
      expect(screen.queryByText(`maintenanceExperience.${outcome}`)).toBeNull()
    }
    expect(mockDialog.toast).not.toHaveBeenCalled()
    expect(mockDialog.notice).not.toHaveBeenCalled()
  }

  it.each(['reset', 'clear'] as const)('cancels pending %s review on blur without releasing its command lock', async kind => {
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, command, press, focus } = await maintenanceScreen(kind)
    try {
      await press()
      const signal = mockDialog.confirm.mock.calls[0][0].signal as AbortSignal
      await focus(false)
      expect(signal.aborted).toBe(true)
      expect(screen.getByRole('button', { name: 'settings.resetSettings' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'settings.clearData' })).toBeDisabled()
      expect(command).not.toHaveBeenCalled()
      expectNoMaintenanceOutcome(screen)
      await act(async () => { review.resolve(true); await review.promise })
      expect(command).not.toHaveBeenCalled()
      expectNoMaintenanceOutcome(screen)
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it.each(['reset', 'clear'] as const)('ignores stale %s approval after refocus and accepts fresh consent', async kind => {
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, label, command, press, focus } = await maintenanceScreen(kind)
    try {
      await press()
      await focus(false)
      await focus(true)
      expect(screen.getByRole('button', { name: label })).toBeDisabled()
      await act(async () => { review.resolve(true); await review.promise })
      expect(command).not.toHaveBeenCalled()
      expectNoMaintenanceOutcome(screen)
      expect(screen.getByRole('button', { name: label })).toBeEnabled()
      await press()
      expect(mockDialog.confirm).toHaveBeenCalledTimes(2)
      expect(command).toHaveBeenCalledTimes(1)
      expect(screen.getByText(`maintenanceExperience.${kind}Done`)).toBeTruthy()
      expect(screen.queryByText('maintenanceExperience.maintenanceFailed')).toBeNull()
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it.each(['reset', 'clear'] as const)('suppresses expired %s review rejection after refocus and accepts fresh consent', async kind => {
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, label, command, press, focus } = await maintenanceScreen(kind)
    try {
      await press()
      await focus(false)
      await focus(true)
      await act(async () => { review.reject(new Error('Maintenance review rejected after blur')); await review.promise.catch(() => undefined) })
      expect(command).not.toHaveBeenCalled()
      expectNoMaintenanceOutcome(screen)
      expect(screen.getByRole('button', { name: label })).toBeEnabled()
      await press()
      expect(mockDialog.confirm).toHaveBeenCalledTimes(2)
      expect(command).toHaveBeenCalledTimes(1)
      expect(screen.getByText(`maintenanceExperience.${kind}Done`)).toBeTruthy()
      expect(screen.queryByText('maintenanceExperience.maintenanceFailed')).toBeNull()
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it.each([
    ['reset', 'success'], ['reset', 'failure'], ['clear', 'success'], ['clear', 'failure'],
  ] as const)('keeps invoked %s locked across blur until its real promise settles: %s', async (kind, outcome) => {
    const commit = deferred<void>()
    const { screen, label, command, press, focus } = await maintenanceScreen(kind)
    command.mockReturnValueOnce(commit.promise)
    try {
      await press()
      expect(command).toHaveBeenCalledTimes(1)
      const writeSignal = kind === 'reset' ? command.mock.calls[0][0] as AbortSignal : undefined
      await focus(false)
      expect(writeSignal?.aborted).not.toBe(true)
      expect(screen.getByRole('button', { name: 'settings.resetSettings' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'settings.clearData' })).toBeDisabled()
      await focus(true)
      expect(writeSignal?.aborted).not.toBe(true)
      expect(screen.getByRole('button', { name: 'settings.resetSettings' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'settings.clearData' })).toBeDisabled()
      const props = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === label)![0]
      await act(() => { props.onPress?.({} as any) })
      expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
      expect(command).toHaveBeenCalledTimes(1)
      expectNoMaintenanceOutcome(screen)
      await act(async () => {
        if (outcome === 'success') commit.resolve()
        else commit.reject(new Error('Invoked maintenance command failed after blur'))
        await commit.promise.catch(() => undefined)
      })
      expect(screen.getByRole('button', { name: 'settings.resetSettings' })).toBeEnabled()
      expect(screen.getByRole('button', { name: 'settings.clearData' })).toBeEnabled()
      if (outcome === 'success') {
        expect(screen.getByText(`maintenanceExperience.${kind}Done`)).toBeTruthy()
        expect(screen.queryByText('maintenanceExperience.maintenanceFailed')).toBeNull()
      } else {
        expect(screen.getByText('maintenanceExperience.maintenanceFailed')).toBeTruthy()
        expect(screen.queryByText(`maintenanceExperience.${kind}Done`)).toBeNull()
        await press()
        expect(command).toHaveBeenCalledTimes(2)
        expect(screen.getByText(`maintenanceExperience.${kind}Done`)).toBeTruthy()
        expect(screen.queryByText('maintenanceExperience.maintenanceFailed')).toBeNull()
      }
    } finally {
      await act(async () => { commit.resolve(); await commit.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })
})

it('does not treat unread logs as empty or offer duplicate diagnostic commands', async () => {
  mockBuildDiagnostics.mockRejectedValueOnce(new Error('read failed'))
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  expect(screen.getByText('maintenanceExperience.logUnknown')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'settings.runtimeDiagnosticsRefresh' })).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeDiagnosticsRun' }))
  expect(screen.getByText('settings.runtimeDiagnosticsRefreshFailed')).toBeTruthy()
  expect(screen.queryByText('settings.runtimeDiagnosticsIdle')).toBeNull()
  expect(screen.getByRole('button', { name: 'settings.runtimeDiagnosticsRun' })).toBeEnabled()
})

it('does not show zero usage when the log file could not be inspected', async () => {
  mockBuildDiagnostics.mockResolvedValueOnce({ timeline: { repairPlan: { tasks: [] } }, log: { size: 0, maxBytes: 500, path: 'local', unavailable: true } })
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  await fireEvent.press(screen.getByTestId('settings-diagnostics-run'))
  expect(screen.getByText('maintenanceExperience.checkedAt')).toBeTruthy()
  expect(screen.getByText('maintenanceExperience.logUnknown')).toBeTruthy()
  expect(screen.queryByText('settings.runtimeLogState')).toBeNull()
})

it.each(['catalog', 'summary'] as const)('shows the earlier snapshot without a ready label after a failed %s refresh and while retrying', async stage => {
  mockBuildDiagnostics.mockResolvedValue({ timeline: { repairPlan: { tasks: [] } }, log: { size: 100, maxBytes: 500, path: 'local' } })
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  const detailsSummary = () => screen.container.queryAll(node => node.props.title === 'settings.runtimeDiagnosticDetails')[0].props.summary
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeDiagnosticsRun' }))
  expect(screen.getByText('settings.runtimeDiagnosticsReady')).toBeTruthy()
  expect(detailsSummary()).toBe('settings.runtimeDiagnosticsReady')
  const failingStep = stage === 'catalog' ? mockLoadCatalog : mockBuildDiagnostics
  failingStep.mockRejectedValueOnce(new Error('read failed'))
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeDiagnosticsRefresh' }))
  expect(screen.getByText('maintenanceExperience.diagnosticsStale')).toBeTruthy()
  expect(screen.queryByText('settings.runtimeDiagnosticsReady')).toBeNull()
  expect(detailsSummary()).not.toBe('settings.runtimeDiagnosticsReady')
  expect(screen.getByText('maintenanceExperience.checkedAt')).toBeTruthy()
  expect(screen.getByText('settings.runtimeLogState')).toBeTruthy()

  const pending = deferred<void>()
  mockLoadCatalog.mockReturnValueOnce(pending.promise.then(() => ({})))
  try {
    await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeDiagnosticsRefresh' }))
    expect(screen.getByRole('button', { name: 'settings.runtimeDiagnosticsRefreshing' })).toBeDisabled()
    expect(screen.queryByText('settings.runtimeDiagnosticsReady')).toBeNull()
    expect(detailsSummary()).not.toBe('settings.runtimeDiagnosticsReady')
    expect(screen.getByText('settings.runtimeLogState')).toBeTruthy()
  } finally {
    await act(async () => { pending.resolve(); await pending.promise })
  }
  expect(screen.queryByText('maintenanceExperience.diagnosticsStale')).toBeNull()
  expect(screen.getByText('settings.runtimeDiagnosticsReady')).toBeTruthy()
  expect(detailsSummary()).toBe('settings.runtimeDiagnosticsReady')
})

it('preserves and labels an earlier diagnostic snapshot until refresh succeeds', async () => {
  mockBuildDiagnostics.mockResolvedValueOnce({ timeline: { repairPlan: { tasks: [] } }, log: { size: 100, maxBytes: 500, path: 'local' } })
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeDiagnosticsRun' }))
  await openRuntimeLogDetails(screen)
  expect(screen.getByText('maintenanceExperience.checkedAt')).toBeTruthy()
  mockBuildDiagnostics.mockRejectedValueOnce(new Error('read failed'))
  const refresh = () => fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeDiagnosticsRefresh' }))
  await refresh()
  expect(screen.getByText('maintenanceExperience.diagnosticsStale')).toBeTruthy()
  expect(screen.getByText('local')).toBeTruthy()
  mockBuildDiagnostics.mockResolvedValueOnce({ timeline: { repairPlan: { tasks: [] } }, log: { size: 200, maxBytes: 500, path: 'new-log' } })
  await refresh()
  expect(screen.queryByText('maintenanceExperience.diagnosticsStale')).toBeNull()
  expect(screen.queryByText('local')).toBeNull()
  expect(screen.getByText('new-log')).toBeTruthy()
})

it.each(['unmounted', 'replaced'] as const)('does not start diagnostic construction after a pending catalog event is canceled by %s', async lifecycle => {
  const emitted = deferred<void>()
  mockEmitCatalog.mockReturnValueOnce(emitted.promise)
  mockBuildDiagnostics.mockResolvedValue({ timeline: { repairPlan: { tasks: [] } }, log: { size: 100, maxBytes: 500, path: 'synthetic-log' } })
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  let closed = false
  try {
    await fireEvent.press(screen.getByTestId('settings-diagnostics-run'))
    await waitFor(() => expect(mockEmitCatalog).toHaveBeenCalledTimes(1))
    expect(mockLoadCatalog).toHaveBeenCalledTimes(1)
    expect(mockBuildDiagnostics).not.toHaveBeenCalled()
    if (lifecycle === 'unmounted') { await screen.unmount(); closed = true }
    else await screen.rerender(<SystemSettingsPanelContent panel="appearance" />)
    await act(async () => { emitted.resolve(); await emitted.promise })
    expect(mockBuildDiagnostics).not.toHaveBeenCalled()
  } finally {
    if (!closed) await screen.unmount()
    await act(async () => { emitted.resolve(); await emitted.promise })
  }
})

it.each([
  ['an unrepresentable stored timestamp', Number.MAX_SAFE_INTEGER, 'zh-CN'],
  ['an unsupported locale', Date.UTC(2026, 4, 17, 13, 42, 18), 'invalid_locale'],
] as const)('shows an unknown update-check time for %s', async (_case, timestamp, language) => {
  mockState.settings.lastApkUpdateCheckAt = timestamp
  const screen = await render(<mockAppLanguageContext.Provider value={language}>
    <SystemSettingsPanelContent panel="updates" />
  </mockAppLanguageContext.Provider>)

  expect(screen.queryByText('Invalid Date')).toBeNull()
  expect(screen.getByText('updates.unknown')).toBeVisible()
  expect(checkLatestApkRelease).not.toHaveBeenCalled()
  expect(mockUpdateSettings).not.toHaveBeenCalled()
})

it.each(['updates', 'diagnostics'] as const)('formats the %s check time in the app language without repeating its operation', async panel => {
  const checkedAt = new Date(2026, 4, 17, 13, 42, 18).getTime()
  jest.spyOn(Date, 'now').mockReturnValue(checkedAt)
  mockShowLocalizedTime = true
  mockState.settings.lastApkUpdateCheckAt = checkedAt
  const settingsBefore = JSON.stringify(mockState.settings)
  const diagnostics = { timeline: { repairPlan: { tasks: [] } }, log: { size: 100, maxBytes: 500, path: 'synthetic-log' } }
  const diagnosticsBefore = JSON.stringify(diagnostics)
  mockBuildDiagnostics.mockResolvedValueOnce(diagnostics)
  const page = (language: string) => <mockAppLanguageContext.Provider value={language}><SystemSettingsPanelContent panel={panel} /></mockAppLanguageContext.Provider>
  const screen = await render(page('zh-CN'))
  if (panel === 'diagnostics') await fireEvent.press(screen.getByTestId('settings-diagnostics-run'))
  const button = screen.getByRole('button', { name: panel === 'updates' ? 'settings.checkApk' : 'settings.runtimeDiagnosticsRefresh' })
  for (const language of ['zh-CN', 'en', 'ja', 'zh-CN']) {
    await screen.rerender(page(language))
    const time = new Date(checkedAt).toLocaleString(language)
    expect(screen.getByText(panel === 'updates' ? time : `maintenanceExperience.checkedAt: ${time}`)).toBeVisible()
    expect(screen.getByRole('button', { name: panel === 'updates' ? 'settings.checkApk' : 'settings.runtimeDiagnosticsRefresh' })).toBe(button)
  }
  expect(mockBuildDiagnostics).toHaveBeenCalledTimes(panel === 'diagnostics' ? 1 : 0)
  expect(mockLoadCatalog).toHaveBeenCalledTimes(panel === 'diagnostics' ? 1 : 0)
  expect(checkLatestApkRelease).not.toHaveBeenCalled()
  expect(prepareApkRelease).not.toHaveBeenCalled()
  expect(mockUpdateSettings).not.toHaveBeenCalled()
  expect(JSON.stringify(mockState.settings)).toBe(settingsBefore)
  expect(JSON.stringify(diagnostics)).toBe(diagnosticsBefore)
})

it('opens a runtime repair for an older saved chat by exact route ID without selecting from the cache', async () => {
  const target = { kind: 'retry-chat', event: 'provider-request', conversationId: 'older-chat' }
  mockBuildDiagnostics.mockResolvedValueOnce({ timeline: { repairPlan: {
    tasks: [{ id: 'repair-older', action: 'retry-chat', target, severity: 'warning', issueCodes: ['temporary'],
      sourceEventIds: ['event-1'], latestEventId: 'event-1', eventCount: 1, summary: 'Retry after review' }],
    taskCount: 1, bySeverity: { critical: 0, warning: 1 },
  } }, log: { size: 100, maxBytes: 500, path: 'local' } })
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  await fireEvent.press(screen.getByTestId('settings-diagnostics-run'))
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeRepairTaskButton' }))
  expect(router.push).toHaveBeenCalledTimes(1)
  expect(router.push).toHaveBeenCalledWith({ pathname: '/chat/[id]', params: expect.objectContaining({
    id: target.conversationId, returnTo: 'settings', source: 'runtime-repair', target: target.kind, latestEventId: 'event-1',
  }) })
  expect(mockDialog.toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.runtimeRepairChatUnavailable' }))
})

it('opens the exact saved chat and preserves replay fields through Expo Router', async () => {
  const target = { kind: 'retry-chat', event: 'provider-request', conversationId: 'saved%2Fchat',
    providerId: 'connection%2Fone', credentialGroupId: 'group%2Fone', model: 'model%2Fone' }
  const evidence = { latestEventId: 'event%2Fone', summary: 'Rejected %2F in the route' }
  mockBuildDiagnostics.mockResolvedValueOnce({ timeline: { repairPlan: {
    tasks: [{ ...evidence, id: 'repair-saved', action: 'retry-chat', target, severity: 'warning', issueCodes: ['temporary'],
      sourceEventIds: [evidence.latestEventId], eventCount: 1 }],
    taskCount: 1, bySeverity: { critical: 0, warning: 1 },
  } }, log: { size: 100, maxBytes: 500, path: 'local' } })
  const chats = new Map([[target.conversationId, 'Selected saved chat'], ['saved/chat', 'Different saved chat']])
  function ChatProbe() {
    const { id, source, conversationId, providerId, credentialGroupId, model, latestEventId, summary, returnTo } = useLocalSearchParams<{
      id: string; source?: string; conversationId?: string; providerId?: string; credentialGroupId?: string; model?: string;
      latestEventId?: string; summary?: string; returnTo?: string;
    }>()
    return <View>
      <Text testID="diagnostic-chat-hit">{chats.get(id) ?? 'Missing saved chat'}</Text>
      <Text testID="diagnostic-chat-fields">{JSON.stringify({ source, conversationId, providerId, credentialGroupId, model, latestEventId, summary, returnTo })}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Return to diagnostics" onPress={() => actualRouter.back()} />
    </View>
  }
  const importMode = process.env.EXPO_ROUTER_IMPORT_MODE
  try {
    const screen = await renderRouter({
      _layout: () => <Stack screenOptions={{ animation: 'none' }} />,
      'settings/system/diagnostics': () => <SystemSettingsPanelContent panel="diagnostics" />,
      'chat/[id]': ChatProbe,
    }, { initialUrl: '/settings/system/diagnostics' })
    await fireEvent.press(screen.getByTestId('settings-diagnostics-run'))
    jest.mocked(router.push).mockImplementationOnce(href => actualRouter.push(href))
    await fireEvent.press(await screen.findByRole('button', { name: 'settings.runtimeRepairTaskButton' }))

    expect(await screen.findByTestId('diagnostic-chat-hit')).toHaveTextContent(/^Selected saved chat$/)
    expect(screen.getByTestId('diagnostic-chat-fields')).toHaveTextContent(JSON.stringify({
      source: 'runtime-repair', conversationId: target.conversationId, providerId: target.providerId,
      credentialGroupId: target.credentialGroupId, model: target.model, ...evidence, returnTo: 'settings',
    }))
    await fireEvent.press(screen.getByRole('button', { name: 'Return to diagnostics' }))
    expect(await screen.findByRole('button', { name: 'settings.runtimeRepairTaskButton' })).toBeVisible()
  } finally {
    // renderRouter enables fake timers and changes the import mode for the whole environment.
    try {
      await cleanup()
    } finally {
      jest.useRealTimers()
      if (importMode === undefined) delete process.env.EXPO_ROUTER_IMPORT_MODE
      else process.env.EXPO_ROUTER_IMPORT_MODE = importMode
    }
  }
})

it('stops late log reads from writing the clipboard after leaving', async () => {
  const read = deferred<string>()
  mockRuntimeLogRead.mockReturnValueOnce(read.promise)
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogCopy' }))
  await screen.unmount()
  await act(() => read.resolve('late log'))
  expect(mockClipboardWrite).not.toHaveBeenCalled()
})

it.each(['', 'synthetic-old'])('saves the latest live observability input in the same batch as Save (baseline: %s)', async baseline => {
  let stored = baseline
  mockReadObservabilityKey.mockImplementation(async () => stored)
  mockWriteObservabilityKey.mockImplementation(async (value: string) => { stored = value })
  const screen = await openObservabilityKeyEditor()
  const save = observabilityKeyAction('Save')
  await act(async () => {
    screen.getByLabelText('settings.observabilitySinkApiKey').props.onChangeText(' synthetic-new ')
    save({} as never)
  })
  expect(mockWriteObservabilityKey).toHaveBeenCalledTimes(1)
  expect(mockWriteObservabilityKey).toHaveBeenCalledWith('synthetic-new')
  expect(stored).toBe('synthetic-new')
  expect(screen.getByLabelText('settings.observabilitySinkApiKey')).toHaveProp('value', 'synthetic-new')
  expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.observabilitySinkApiKeySaved' }))
})

it('reviews the first live observability input before same-batch navigation and releases a restored baseline', async () => {
  mockReadObservabilityKey.mockResolvedValue('synthetic-old')
  const screen = await openObservabilityKeyEditor(true)
  mockDialog.confirm.mockResolvedValue(false)
  const request = () => mockSettingsRemove({ data: { action: { type: 'GO_BACK' } } })
  await act(async () => {
    screen.getByLabelText('settings.observabilitySinkApiKey').props.onChangeText('synthetic-new')
    request()
  })
  expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
  expect(mockSettingsDispatch).not.toHaveBeenCalled()
  expect(screen.getByLabelText('settings.observabilitySinkApiKey')).toHaveProp('value', 'synthetic-new')
  expect(mockWriteObservabilityKey).not.toHaveBeenCalled()
  mockDialog.confirm.mockClear()
  await act(async () => {
    screen.getByLabelText('settings.observabilitySinkApiKey').props.onChangeText('synthetic-old')
    request()
  })
  expect(mockDialog.confirm).not.toHaveBeenCalled()
  expect(mockSettingsDispatch).toHaveBeenCalledTimes(1)
})

it.each([false, true])('rejects stale live observability navigation approval after further input (restored: %s)', async restored => {
  mockReadObservabilityKey.mockResolvedValue('synthetic-old')
  const screen = await openObservabilityKeyEditor(true)
  await fireEvent.changeText(screen.getByLabelText('settings.observabilitySinkApiKey'), 'synthetic-reviewed')
  const review = deferred<boolean>()
  mockDialog.confirm.mockReturnValueOnce(review.promise)
  const request = () => mockSettingsRemove({ data: { action: { type: 'GO_BACK' } } })
  await act(async () => { request() })
  expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
  await act(async () => {
    const change = screen.getByLabelText('settings.observabilitySinkApiKey').props.onChangeText
    change('synthetic-new')
    if (restored) change('synthetic-reviewed')
    review.resolve(true)
  })
  expect(mockSettingsDispatch).not.toHaveBeenCalled()
  expect(screen.getByLabelText('settings.observabilitySinkApiKey')).toHaveProp('value', restored ? 'synthetic-reviewed' : 'synthetic-new')
  await act(async () => { request() })
  expect(mockDialog.confirm).toHaveBeenCalledTimes(2)
  expect(mockSettingsDispatch).toHaveBeenCalledTimes(1)
  expect(screen.getByLabelText('settings.observabilitySinkApiKey')).toHaveProp('value', 'synthetic-old')
  expect(mockWriteObservabilityKey).not.toHaveBeenCalled()
})

it.each([['Save', false], ['Save', true], ['Clear', false], ['Clear', true]] as const)('preserves live observability input and dirty state after a late %s (restored: %s)', async (action, restored) => {
  let stored = 'synthetic-old'
  const write = deferred<void>()
  mockReadObservabilityKey.mockImplementation(async () => stored)
  mockWriteObservabilityKey.mockImplementation(async (value: string) => { await write.promise; stored = value })
  const screen = await openObservabilityKeyEditor(true)
  await fireEvent.changeText(screen.getByLabelText('settings.observabilitySinkApiKey'), ' synthetic-reviewed ')
  const change = screen.getByLabelText('settings.observabilitySinkApiKey').props.onChangeText
  await fireEvent.press(screen.getByRole('button', { name: `settings.observabilitySinkApiKey${action}` }))
  expect(screen.getByLabelText('settings.observabilitySinkApiKey')).toHaveProp('editable', false)
  await act(async () => {
    change('synthetic-new')
    if (restored) change(' synthetic-reviewed ')
    write.resolve(undefined)
  })
  expect(mockWriteObservabilityKey).toHaveBeenCalledTimes(1)
  expect(stored).toBe(action === 'Save' ? 'synthetic-reviewed' : '')
  expect(screen.getByLabelText('settings.observabilitySinkApiKey')).toHaveProp('value', restored ? ' synthetic-reviewed ' : 'synthetic-new')
  mockDialog.confirm.mockResolvedValue(false)
  await act(async () => { mockSettingsRemove({ data: { action: { type: 'GO_BACK' } } }) })
  expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
  expect(mockSettingsDispatch).not.toHaveBeenCalled()
})

it('recovers from a key read failure and refuses to clear an externally changed key', async () => {
  mockReadObservabilityKey.mockRejectedValueOnce(new Error('read unavailable'))
  const screen = await render(<SystemSettingsPanelContent panel="governance" />)
  await fireEvent.press(screen.getByTestId('settings-task-observability'))
  await waitFor(() => expect(screen.getByText('maintenanceExperience.keyLoadFailed')).toBeTruthy())
  expect(screen.getByRole('button', { name: 'settings.observabilitySinkApiKeySave' })).toBeDisabled()
  mockReadObservabilityKey.mockResolvedValueOnce('initial-local-key')
  await fireEvent.press(screen.getByRole('button', { name: 'maintenanceExperience.retryKeyLoad' }))
  await waitFor(() => expect(screen.getByLabelText('settings.observabilitySinkApiKey').props.value).toBe('initial-local-key'))
  mockReadObservabilityKey.mockResolvedValueOnce('changed-local-key')
  await fireEvent.press(screen.getByRole('button', { name: 'settings.observabilitySinkApiKeyClear' }))
  expect(mockWriteObservabilityKey).not.toHaveBeenCalled()
  expect(screen.getByText('settingsWorkspace.conflict')).toBeTruthy()
  expect(screen.getByLabelText('settings.observabilitySinkApiKey').props.value).toBe('initial-local-key')
})

it('retains a key draft on persistence failure and accepts a verified retry', async () => {
  const screen = await render(<SystemSettingsPanelContent panel="governance" />)
  await fireEvent.press(screen.getByTestId('settings-task-observability'))
  await waitFor(() => expect(screen.getByRole('button', { name: 'settings.observabilitySinkApiKeySave' })).toBeEnabled())
  await fireEvent.changeText(screen.getByLabelText('settings.observabilitySinkApiKey'), 'new-local-key')
  jest.mocked(flushPersistedSettings).mockRejectedValueOnce(new Error('flush failed'))
  await fireEvent.press(screen.getByRole('button', { name: 'settings.observabilitySinkApiKeySave' }))
  expect(screen.getByText('settingsWorkspace.saveFailed')).toBeTruthy()
  expect(screen.getByLabelText('settings.observabilitySinkApiKey').props.value).toBe('new-local-key')
  mockReadObservabilityKey.mockResolvedValue('new-local-key')
  await fireEvent.press(screen.getByRole('button', { name: 'settings.observabilitySinkApiKeySave' }))
  expect(screen.queryByText('settingsWorkspace.saveFailed')).toBeNull()
  expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.observabilitySinkApiKeySaved' }))
})

it('retries a key whose secure value committed before the combined settings command rejected', async () => {
  let stored = '', configured = false, writes = 0
  mockReadObservabilityKey.mockImplementation(async () => stored)
  mockWriteObservabilityKey.mockImplementation(async value => {
    stored = value
    if (++writes === 1) throw new Error('settings flag write failed')
    configured = Boolean(value)
  })
  const screen = await render(<SystemSettingsPanelContent panel="governance" />)
  await fireEvent.press(screen.getByTestId('settings-task-observability'))
  await waitFor(() => expect(screen.getByRole('button', { name: 'settings.observabilitySinkApiKeySave' })).toBeEnabled())
  await fireEvent.changeText(screen.getByLabelText('settings.observabilitySinkApiKey'), 'synthetic-retry-value')
  await fireEvent.press(screen.getByRole('button', { name: 'settings.observabilitySinkApiKeySave' }))
  expect(stored).toBe('synthetic-retry-value')
  expect(configured).toBe(false)
  expect(screen.getByText('settingsWorkspace.saveFailed')).toBeTruthy()
  await fireEvent.press(screen.getByRole('button', { name: 'settings.observabilitySinkApiKeySave' }))
  expect(writes).toBe(2)
  expect(configured).toBe(true)
  expect(screen.queryByText('settingsWorkspace.conflict')).toBeNull()
  expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.observabilitySinkApiKeySaved' }))
})


it('opens the workflow shortcut in the controlled governance workspace', async () => {
  const screen = await render(<SystemSettingsPanelContent panel="governance" />)
  await fireEvent.press(screen.getByTestId('settings-task-workflow'))
  expect(screen.getByTestId('settings-task-editor-workflow')).toBeTruthy()
})

it.each(['providerAllowlist', 'providerBlocklist', 'modelAllowlist', 'modelBlocklist'] as const)(
  'saves full-width commas in %s as the displayed access rules', async key => {
    const original = Object.getOwnPropertyDescriptor(mockState.settings, key)
    let screen: Awaited<ReturnType<typeof render>> | undefined
    try {
      Reflect.deleteProperty(mockState.settings, key)
      screen = await render(<SystemSettingsPanelContent panel="governance" />)
      await fireEvent.press(screen.getByTestId('settings-task-accessRules'))
      await fireEvent.press(screen.getByRole('button', { name: `settingsReferences.manual settings.${key}` }))
      await fireEvent.changeText(screen.getByLabelText(`settings.${key}`), 'one，two')
      expect(screen.getByText('one · agents.unresolved')).toBeTruthy()
      expect(screen.getByText('two · agents.unresolved')).toBeTruthy()
      await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.save' }))
      await waitFor(() => expect(mockUpdateSettings).toHaveBeenCalled())
      const settings = mockUpdateSettings.mock.calls.at(-1)![0] as ProviderModelAccessSettings
      for (const value of ['one', 'two']) {
        expect(resolveProviderModelAccess({ provider: { id: value, type: 'openai-compatible' }, model: value, settings }).allowed)
          .toBe(!key.endsWith('Blocklist'))
      }
      expect(mockUpdateSettings).toHaveBeenCalledWith({ [key]: ['one', 'two'] })
      expect(flushPersistedSettings).toHaveBeenCalledTimes(1)
    } finally {
      await screen?.unmount()
      if (original) Object.defineProperty(mockState.settings, key, original)
      else Reflect.deleteProperty(mockState.settings, key)
    }
  },
)

it('opens the actual group containing an unsaved field', async () => {
  const screen = await render(<SystemSettingsPanelContent panel="governance" />)
  await fireEvent.press(screen.getByTestId('settings-task-runtimeLimits'))
  await fireEvent.changeText(screen.getByLabelText('settings.upstreamRequestTimeoutMs'), '54321')
  await fireEvent.press(screen.getByTestId('settings-task-routing'))
  expect(screen.queryByTestId('settings-task-editor-runtimeLimits')).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'settingsWorkspace.unsaved' }))
  expect(screen.getByTestId('settings-task-editor-runtimeLimits')).toBeTruthy()
  expect(screen.getByLabelText('settings.upstreamRequestTimeoutMs').props.value).toBe('54321')
})

it('cancels a pending log-clear confirmation when the panel changes', async () => {
  const confirmation = deferred<boolean>()
  mockDialog.confirm.mockReturnValueOnce(confirmation.promise)
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  await fireEvent.press(screen.container.queryAll(node => node.props.title === 'maintenanceExperience.logDetails')[0])
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogClear' }))
  const signal = mockDialog.confirm.mock.calls[0][0].signal
  await screen.rerender(<SystemSettingsPanelContent panel="appearance" />)
  await act(() => confirmation.resolve(true))
  expect(signal.aborted).toBe(true)
  expect(mockClearLog).not.toHaveBeenCalled()
})

describe('runtime-log clear focus lifetime', () => {
  async function logClearScreen() {
    mockBuildDiagnostics.mockResolvedValueOnce({
      timeline: { repairPlan: { tasks: [] } },
      log: { size: 100, maxBytes: 500, path: 'file:///focused-runtime-log.json' },
    })
    const element = () => <mockFocusContext.Provider value={mockFocused}><SystemSettingsPanelContent panel="diagnostics" /></mockFocusContext.Provider>
    const screen = await render(element())
    await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeDiagnosticsRun' }))
    await openRuntimeLogDetails(screen)
    return {
      screen,
      clear: () => fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogClear' })),
      focus: async (focused: boolean) => { mockFocused = focused; await screen.rerender(element()) },
    }
  }

  function expectRetainedSnapshot(screen: Awaited<ReturnType<typeof render>>) {
    expect(screen.getByText('settings.runtimeLogState')).toBeTruthy()
    expect(screen.getByText('maintenanceExperience.checkedAt')).toBeTruthy()
    expect(screen.getByText('file:///focused-runtime-log.json')).toBeTruthy()
    expect(screen.queryByText('maintenanceExperience.logUnknown')).toBeNull()
    expect(mockBuildDiagnostics).toHaveBeenCalledTimes(1)
  }

  it('cancels a pending review on blur while keeping the page mounted and the command locked', async () => {
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, clear, focus } = await logClearScreen()
    try {
      await clear()
      const signal = mockDialog.confirm.mock.calls[0][0].signal as AbortSignal
      await focus(false)
      expect(signal.aborted).toBe(true)
      expect(screen.getByRole('button', { name: 'settings.runtimeLogClear' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'settings.runtimeLogCopy' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'settings.runtimeDiagnosticsRefresh' })).toBeDisabled()
      expectRetainedSnapshot(screen)
      expect(mockClearLog).not.toHaveBeenCalled()
      expect(mockDialog.toast).not.toHaveBeenCalled()
      await act(async () => { review.resolve(true); await review.promise })
      expect(mockClearLog).not.toHaveBeenCalled()
      expectRetainedSnapshot(screen)
      expect(mockDialog.toast).not.toHaveBeenCalled()
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it('ignores stale approval after refocus, retains diagnostics and accepts fresh consent', async () => {
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, clear, focus } = await logClearScreen()
    try {
      await clear()
      await focus(false)
      await focus(true)
      expect(screen.getByRole('button', { name: 'settings.runtimeLogClear' })).toBeDisabled()
      await act(async () => { review.resolve(true); await review.promise })
      expect(mockClearLog).not.toHaveBeenCalled()
      expectRetainedSnapshot(screen)
      expect(mockDialog.toast).not.toHaveBeenCalled()
      expect(mockDialog.notice).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'settings.runtimeLogClear' })).toBeEnabled()
      await clear()
      expect(mockDialog.confirm).toHaveBeenCalledTimes(2)
      expect(mockClearLog).toHaveBeenCalledTimes(1)
      expect(mockDialog.toast).toHaveBeenCalledWith({ title: 'settings.runtimeLogCleared', tone: 'amber' })
      expect(screen.getByText('maintenanceExperience.logUnknown')).toBeTruthy()
      expect(screen.queryByText('maintenanceExperience.checkedAt')).toBeNull()
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it('suppresses an expired review rejection after refocus and accepts fresh consent', async () => {
    const review = deferred<boolean>()
    mockDialog.confirm.mockReturnValueOnce(review.promise)
    const { screen, clear, focus } = await logClearScreen()
    try {
      await clear()
      await focus(false)
      await focus(true)
      await act(async () => { review.reject(new Error('Review rejected after blur')); await review.promise.catch(() => undefined) })
      expect(mockClearLog).not.toHaveBeenCalled()
      expectRetainedSnapshot(screen)
      expect(mockDialog.toast).not.toHaveBeenCalled()
      expect(mockDialog.notice).not.toHaveBeenCalled()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByRole('button', { name: 'settings.runtimeLogClear' })).toBeEnabled()
      await clear()
      expect(mockDialog.confirm).toHaveBeenCalledTimes(2)
      expect(mockClearLog).toHaveBeenCalledTimes(1)
      expect(mockDialog.toast).toHaveBeenCalledWith({ title: 'settings.runtimeLogCleared', tone: 'amber' })
    } finally {
      await act(async () => { review.resolve(false); await review.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })

  it.each(['success', 'failure'] as const)('keeps an invoked clear locked across blur until its real promise settles: %s', async outcome => {
    const commit = deferred<void>()
    mockClearLog.mockReturnValueOnce(commit.promise)
    const { screen, clear, focus } = await logClearScreen()
    try {
      await clear()
      expect(mockClearLog).toHaveBeenCalledTimes(1)
      await focus(false)
      await focus(true)
      expect(screen.getByRole('button', { name: 'settings.runtimeLogClear' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'settings.runtimeLogCopy' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'settings.runtimeDiagnosticsRefresh' })).toBeDisabled()
      const clearProps = jest.mocked(IsleButton).mock.calls.findLast(([props]) => props.label === 'settings.runtimeLogClear')![0]
      await act(() => { clearProps.onPress?.({} as any) })
      expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
      expect(mockClearLog).toHaveBeenCalledTimes(1)
      expectRetainedSnapshot(screen)
      expect(mockDialog.toast).not.toHaveBeenCalled()
      await act(async () => {
        if (outcome === 'success') commit.resolve()
        else commit.reject(new Error('Invoked clear failed after blur'))
        await commit.promise.catch(() => undefined)
      })
      expect(screen.getByRole('button', { name: 'settings.runtimeLogClear' })).toBeEnabled()
      if (outcome === 'success') {
        expect(mockDialog.toast).toHaveBeenCalledWith({ title: 'settings.runtimeLogCleared', tone: 'amber' })
        expect(screen.getByText('maintenanceExperience.logUnknown')).toBeTruthy()
        expect(screen.queryByText('maintenanceExperience.checkedAt')).toBeNull()
      } else {
        expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.runtimeLogClearFailed', tone: 'danger' }))
        expectRetainedSnapshot(screen)
      }
    } finally {
      await act(async () => { commit.resolve(); await commit.promise.catch(() => undefined) })
      await screen.unmount()
    }
  })
})

it('keeps log clearing a separate command and invalidates its previous snapshot', async () => {
  mockBuildDiagnostics.mockResolvedValueOnce({ timeline: { repairPlan: { tasks: [] } }, log: { size: 100, maxBytes: 500, path: 'local' } })
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeDiagnosticsRun' }))
  await fireEvent.press(screen.container.queryAll(node => node.props.title === 'maintenanceExperience.logDetails')[0])
  mockDialog.confirm.mockResolvedValueOnce(false)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogClear' }))
  expect(mockClearLog).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogClear' }))
  expect(mockClearLog).toHaveBeenCalledTimes(1)
  expect(mockBuildDiagnostics).toHaveBeenCalledTimes(1)
  expect(screen.getByText('maintenanceExperience.logUnknown')).toBeTruthy()
  expect(screen.queryByText('maintenanceExperience.checkedAt')).toBeNull()
})

it('retains the diagnostic snapshot when log clearing fails and permits a successful retry', async () => {
  mockBuildDiagnostics.mockResolvedValueOnce({
    timeline: { repairPlan: { tasks: [] } },
    log: { size: 100, maxBytes: 500, path: 'file:///retained-runtime-log.json' },
  })
  mockClearLog.mockRejectedValueOnce(new Error('Log deletion failed'))
  const screen = await render(<SystemSettingsPanelContent panel="diagnostics" />)
  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeDiagnosticsRun' }))
  await fireEvent.press(screen.container.queryAll(node => node.props.title === 'maintenanceExperience.logDetails')[0])

  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogClear' }))

  expect(mockClearLog).toHaveBeenCalledTimes(1)
  expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({
    title: 'settings.runtimeLogClearFailed',
    tone: 'danger',
  }))
  expect(mockDialog.toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.runtimeLogCleared' }))
  expect(screen.getByText('settings.runtimeLogState')).toBeTruthy()
  expect(screen.getByText('maintenanceExperience.checkedAt')).toBeTruthy()
  expect(screen.getByText('file:///retained-runtime-log.json')).toBeTruthy()
  expect(screen.queryByText('maintenanceExperience.logUnknown')).toBeNull()
  expect(screen.getByRole('button', { name: 'settings.runtimeLogClear' })).toBeEnabled()

  await fireEvent.press(screen.getByRole('button', { name: 'settings.runtimeLogClear' }))

  expect(mockClearLog).toHaveBeenCalledTimes(2)
  expect(mockBuildDiagnostics).toHaveBeenCalledTimes(1)
  expect(mockDialog.toast).toHaveBeenLastCalledWith({ title: 'settings.runtimeLogCleared', tone: 'amber' })
  expect(screen.getByText('maintenanceExperience.logUnknown')).toBeTruthy()
  expect(screen.queryByText('settings.runtimeLogState')).toBeNull()
  expect(screen.queryByText('maintenanceExperience.checkedAt')).toBeNull()
  expect(screen.queryByText('file:///retained-runtime-log.json')).toBeNull()
})

it.each(['monet', 'liquid-glass'])(
  'keeps every %s background option at least 44 dp wide and high',
  async family => {
    mockState.settings.themeId = family
    const originalVariation = Object.getOwnPropertyDescriptor(mockState.settings, 'backgroundVariation')
    Object.assign(mockState.settings, { backgroundVariation: 'preset' })
    try {
      const screen = await render(<SystemSettingsPanelContent panel="appearance" />)
      for (const id of ['variation', 'preset', 'motion', 'intensity']) {
        const groupId = `settings-background-${id}-group`
        expect(screen.getByTestId(groupId)).toBeTruthy()
        const radios = screen.getAllByRole('radio').filter(radio => {
          for (let node = radio.parent; node; node = node.parent) {
            if (node.props.testID === groupId) return true
          }
          return false
        })
        expect(radios.length).toBeGreaterThan(0)
        for (const radio of radios) expect(radio).toHaveStyle({ minWidth: 44, minHeight: 44 })
      }
    } finally {
      if (originalVariation) Object.defineProperty(mockState.settings, 'backgroundVariation', originalVariation)
      else Reflect.deleteProperty(mockState.settings, 'backgroundVariation')
    }
  },
)

const disabledAppearanceCases = CANONICAL_THEME_IDS.flatMap(family => (['light', 'dark'] as const).flatMap(mode =>
  (['en', 'ja', 'zh-CN'] as const).map(language => ({ family, mode, language }))))

it.each(disabledAppearanceCases)('projects disabled appearance radio marks through a pending save in $family/$mode/$language', async appearance => {
  mockState.settings.themeId = appearance.family
  mockState.settings.theme = appearance.mode
  mockMotion = 'none'
  const themeSpy = jest.spyOn(require('@/hooks/useAppTheme'), 'useAppTheme').mockImplementation(() => {
    const family = mockState.settings.themeId
    const mode = mockState.settings.theme === 'light' ? 'light' : 'dark'
    const colors = require('@/theme/colors').getColors(mode, family)
    const backgroundEnvironment = require('@/theme/backgroundEnvironment').resolveBackgroundEnvironment({ family, mode, motion: 'none' })
    return { colors, design: colors.design, canonicalThemeId: family, backgroundEnvironment, mode, isDark: mode === 'dark' }
  })
  const select = jest.fn(async selection => { mockUpdateSettings(selection); return true })
  const selectionSpy = jest.spyOn(require('@/hooks/useThemeSelection'), 'useThemeSelection').mockReturnValue(select)
  const translationSpy = jest.spyOn(require('react-i18next'), 'useTranslation').mockReturnValue({
    i18n: { language: appearance.language }, t: (key: string) => {
      const resources = appearance.language === 'en' ? require('@/i18n/resources/en.json')
        : appearance.language === 'ja' ? require('@/i18n/resources/ja.json') : require('@/i18n/resources/zh-CN.json')
      return key.split('.').reduce((current: any, part) => current?.[part], resources) ?? key
    },
  })
  const disk = deferred<void>()
  jest.mocked(flushPersistedSettings).mockReturnValueOnce(disk.promise)
  let screen: Awaited<ReturnType<typeof render>> | undefined
  try {
    screen = await render(<IsleThemeProvider><SystemSettingsPanelContent panel="appearance" /></IsleThemeProvider>)
    const owner = screen.getByTestId('settings-appearance-page')
    const nextMode = appearance.mode === 'light' ? 'dark' : 'light'
    await fireEvent.press(screen.getByTestId(`settings-theme-mode-${nextMode}`))
    await waitFor(() => expect(flushPersistedSettings).toHaveBeenCalledTimes(1))
    const colors = require('@/theme/colors').getColors(nextMode, appearance.family)
    for (const [id, size] of [
      ...CANONICAL_THEME_IDS.map(family => [`settings-theme-family-${family}`, 20] as const),
      ...(['light', 'dark', 'system'] as const).map(mode => [`settings-theme-mode-${mode}`, 18] as const),
    ]) {
      const radio = screen.getByTestId(id)
      expect(radio).toBeDisabled()
      const marks = screen.container.queryAll(node => {
        if (typeof node.type !== 'string' || node.props.style?.width !== size || !node.props.animate?.borderColor) return false
        for (let parent = node.parent; parent; parent = parent.parent) if (parent === radio) return true
        return false
      })
      expect(marks).toHaveLength(1)
      expect(marks[0].props.animate).toEqual(expect.objectContaining({
        backgroundColor: colors.ui.control.disabledBackground, borderColor: colors.ui.control.disabledBorder,
      }))
      await fireEvent.press(radio)
    }
    expect(select).toHaveBeenCalledTimes(1)
    expect(mockUpdateSettings).toHaveBeenCalledTimes(1)
    await act(async () => { disk.resolve(); await disk.promise })
    expect(screen.getByTestId('settings-appearance-page')).toBe(owner)
    expect(screen.getByTestId(`settings-theme-mode-${appearance.mode}`)).not.toBeDisabled()
    await fireEvent.press(screen.getByTestId(`settings-theme-mode-${appearance.mode}`))
    await waitFor(() => expect(flushPersistedSettings).toHaveBeenCalledTimes(2))
    expect(select).toHaveBeenCalledTimes(2)
    expect(mockState.settings.theme).toBe(appearance.mode)
  } finally {
    await screen?.unmount()
    await act(async () => { disk.resolve(); await disk.promise })
    themeSpy.mockRestore(); selectionSpy.mockRestore(); translationSpy.mockRestore()
    mockState.settings.theme = 'dark'
  }
})


describe('system status notification lifecycle', () => {
  type Permission = Awaited<ReturnType<typeof getAndroidStatusNotificationPermissionStatus>>
  const denied: Permission = { available: true, granted: false, backgroundReliable: false }
  const granted: Permission = { available: true, granted: true, backgroundReliable: false }
  const unavailable: Permission = { ...denied, available: false, reason: 'unavailable' }
  const notificationSwitchName = /^settings.systemStatusNotifications(?:\.|$)/
  const element = (focused = true, panel: Parameters<typeof SystemSettingsPanelContent>[0]['panel'] = 'advanced') =>
    <mockFocusContext.Provider value={focused}><SystemSettingsPanelContent panel={panel} /></mockFocusContext.Provider>

  it.each([
    ['unmounted', false], ['unmounted', true],
    ['blurred', false], ['blurred', true],
    ['replaced', false], ['replaced', true],
  ] as const)('ignores a permission result after the page is %s (granted: %s)', async (lifecycle, allowed) => {
    const permission = deferred<Permission>()
    jest.mocked(requestAndroidStatusNotificationPermission).mockReturnValueOnce(permission.promise)
    const screen = await render(element())
    let closed = false
    try {
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeTruthy())
      await fireEvent.press(screen.getByText('settings.systemStatusNotifications'))
      await waitFor(() => expect(requestAndroidStatusNotificationPermission).toHaveBeenCalledTimes(1))
      const reads = jest.mocked(getAndroidStatusNotificationPermissionStatus).mock.calls.length
      if (lifecycle === 'unmounted') { await screen.unmount(); closed = true }
      else await screen.rerender(element(lifecycle !== 'blurred', lifecycle === 'replaced' ? 'appearance' : 'advanced'))
      mockDialog.toast.mockClear()
      mockUpdateSettings.mockClear()
      await act(async () => { permission.resolve(allowed ? granted : denied); await permission.promise })
      expect(mockDialog.toast).not.toHaveBeenCalled()
      expect(mockUpdateSettings).not.toHaveBeenCalled()
      expect(getAndroidStatusNotificationPermissionStatus).toHaveBeenCalledTimes(reads)
      if (lifecycle === 'blurred') expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeTruthy()
    } finally {
      if (!closed) await screen.unmount()
      await act(async () => { permission.resolve(denied); await permission.promise })
    }
  })

  it('ignores a permission-status read after the page loses focus', async () => {
    const status = deferred<Permission>()
    jest.mocked(getAndroidStatusNotificationPermissionStatus).mockReturnValueOnce(status.promise)
    const screen = await render(element())
    try {
      await waitFor(() => expect(getAndroidStatusNotificationPermissionStatus).toHaveBeenCalledTimes(1))
      await screen.rerender(element(false))
      await act(async () => { status.resolve(denied); await status.promise })
      expect(screen.queryByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeNull()
    } finally {
      await screen.unmount()
      await act(async () => { status.resolve(denied); await status.promise })
    }
  })

  it('does not reuse a retired status read when returning to the notification page', async () => {
    const old = deferred<Permission>()
    const current = deferred<Permission>()
    jest.mocked(getAndroidStatusNotificationPermissionStatus).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const screen = await render(element())
    try {
      await waitFor(() => expect(getAndroidStatusNotificationPermissionStatus).toHaveBeenCalledTimes(1))
      await screen.rerender(element(true, 'appearance'))
      await act(async () => { old.resolve(denied); await old.promise })
      await screen.rerender(element())
      await waitFor(() => expect(getAndroidStatusNotificationPermissionStatus).toHaveBeenCalledTimes(2))
      expect(screen.queryByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeNull()
      await act(async () => { current.resolve(granted); await current.promise })
      expect(screen.queryByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeNull()
    } finally {
      await screen.unmount()
      await act(async () => { old.resolve(denied); current.resolve(granted); await Promise.all([old.promise, current.promise]) })
    }
  })

  it('keeps the current permission flow usable', async () => {
    const screen = await render(element())
    try {
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeTruthy())
      jest.mocked(getAndroidStatusNotificationPermissionStatus).mockResolvedValue(granted)
      await fireEvent.press(screen.getByText('settings.systemStatusNotifications'))
      await waitFor(() => expect(mockUpdateSettings).toHaveBeenCalledWith({ systemStatusNotificationsEnabled: true }))
      expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.systemStatusNotificationsOn' }))
      expect(screen.queryByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeNull()
    } finally { await screen.unmount() }
  })

  it('waits for the first capability read before offering to enable notifications', async () => {
    const status = deferred<Permission>()
    jest.mocked(getAndroidStatusNotificationPermissionStatus).mockReturnValueOnce(status.promise)
    const screen = await render(element())
    try {
      const toggle = screen.getByRole('switch', { name: notificationSwitchName })
      expect(toggle.props.accessibilityState).toMatchObject({ checked: false, disabled: true, busy: true })
      await fireEvent.press(toggle)
      expect(requestAndroidStatusNotificationPermission).not.toHaveBeenCalled()
      expect(mockUpdateSettings).not.toHaveBeenCalled()
      await act(async () => { status.resolve(denied); await status.promise })
      expect(screen.getByRole('switch', { name: notificationSwitchName }).props.accessibilityState)
        .toMatchObject({ checked: false, disabled: false, busy: false })
    } finally {
      await screen.unmount()
      status.resolve(denied)
    }
  })

  it('disables enabling status notifications when the current platform does not support them', async () => {
    jest.mocked(getAndroidStatusNotificationPermissionStatus).mockResolvedValue(unavailable)
    const screen = await render(element())
    try {
      await screen.findByText('settings.systemStatusNotificationsStatusUnavailable')
      const toggle = screen.getByRole('switch', { name: notificationSwitchName })
      expect(toggle.props.accessibilityState).toMatchObject({ checked: false, disabled: true, busy: false })
      expect(screen.queryByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeNull()
      await fireEvent.press(toggle)
      expect(mockUpdateSettings).not.toHaveBeenCalled()
      expect(requestAndroidStatusNotificationPermission).not.toHaveBeenCalled()
      expect(mockDialog.toast).not.toHaveBeenCalled()
    } finally { await screen.unmount() }
  })

  it('still lets an existing status-notification preference be turned off when unsupported', async () => {
    mockState.settings.systemStatusNotificationsEnabled = true
    jest.mocked(getAndroidStatusNotificationPermissionStatus).mockResolvedValue(unavailable)
    const screen = await render(element())
    try {
      await screen.findByText('settings.systemStatusNotificationsStatusUnavailable')
      const toggle = screen.getByRole('switch', { name: notificationSwitchName })
      expect(toggle.props.accessibilityState).toMatchObject({ checked: true, disabled: false })
      await fireEvent.press(toggle)
      expect(mockUpdateSettings).toHaveBeenCalledWith({ systemStatusNotificationsEnabled: false })
      expect(requestAndroidStatusNotificationPermission).not.toHaveBeenCalled()
      expect(screen.getByRole('switch', { name: notificationSwitchName }).props.accessibilityState)
        .toMatchObject({ checked: false, disabled: true, busy: false })
    } finally { await screen.unmount() }
  })

  it.each([
    ['adapter unavailable', false, unavailable],
    ['permission unavailable', true, unavailable],
    ['native error', true, { ...denied, reason: 'native_error' }],
  ] as const)('does not report a denial or write a preference on %s', async (_, adapter, result) => {
    const screen = await render(element())
    try {
      await screen.findByText('settings.systemStatusNotificationsStatusPermissionDenied')
      jest.mocked(androidStatusNotificationsAvailable).mockReturnValue(adapter)
      jest.mocked(requestAndroidStatusNotificationPermission).mockResolvedValueOnce(result)
      await fireEvent.press(screen.getByRole('switch', { name: notificationSwitchName }))
      const message = result.available ? 'settings.systemStatusNotificationsStatusNativeError' : 'settings.systemStatusNotificationsStatusUnavailable'
      await screen.findByText(message)
      expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({ message }))
      expect(mockUpdateSettings).not.toHaveBeenCalled()
      expect(requestAndroidStatusNotificationPermission).toHaveBeenCalledTimes(adapter ? 1 : 0)
      expect(screen.queryByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeNull()
      expect(screen.getByRole('switch', { name: notificationSwitchName }).props.accessibilityState)
        .toMatchObject({ checked: false, disabled: !result.available, busy: false })
    } finally { await screen.unmount() }
  })

  it('refreshes the current status after returning from notification settings', async () => {
    const screen = await render(element())
    try {
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeTruthy())
      jest.mocked(getAndroidStatusNotificationPermissionStatus).mockResolvedValue(granted)
      await fireEvent.press(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' }))
      await waitFor(() => expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.systemStatusNotificationsSettingsReturned' })))
      expect(openAndroidStatusNotificationSettings).toHaveBeenCalledWith('notifications')
      expect(screen.queryByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeNull()
    } finally { await screen.unmount() }
  })

  it('keeps the settings-return status when an earlier query in the same visit settles', async () => {
    const initial = deferred<Permission>()
    jest.mocked(getAndroidStatusNotificationPermissionStatus)
      .mockResolvedValueOnce(denied)
      .mockReturnValueOnce(initial.promise)
      .mockResolvedValueOnce(granted)
    const screen = await render(element())
    try {
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeTruthy())
      await screen.rerender(element(false))
      await screen.rerender(element())
      await waitFor(() => expect(getAndroidStatusNotificationPermissionStatus).toHaveBeenCalledTimes(2))
      mockDialog.toast.mockClear()
      await fireEvent.press(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' }))
      await waitFor(() => expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'settings.systemStatusNotificationsSettingsReturned', tone: 'mint',
      })))
      expect(getAndroidStatusNotificationPermissionStatus).toHaveBeenCalledTimes(3)
      expect(screen.queryByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeNull()
      await act(async () => { initial.resolve(denied); await initial.promise })
      expect(screen.queryByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeNull()
      expect(mockDialog.toast).toHaveBeenCalledTimes(1)
    } finally {
      await screen.unmount()
      await act(async () => { initial.resolve(denied); await initial.promise })
    }
  })

  it('keeps the current permission result when an earlier query in the same visit settles', async () => {
    const initial = deferred<Permission>()
    jest.mocked(getAndroidStatusNotificationPermissionStatus)
      .mockResolvedValueOnce(denied)
      .mockReturnValueOnce(initial.promise)
    jest.mocked(requestAndroidStatusNotificationPermission).mockResolvedValueOnce(denied)
    const screen = await render(element())
    try {
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeTruthy())
      await screen.rerender(element(false))
      await screen.rerender(element())
      await waitFor(() => expect(getAndroidStatusNotificationPermissionStatus).toHaveBeenCalledTimes(2))
      mockDialog.toast.mockClear()
      await fireEvent.press(screen.getByRole('switch', { name: notificationSwitchName }))
      await waitFor(() => expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'settings.systemStatusNotificationsPermissionDenied',
      })))
      expect(screen.queryByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).not.toBeNull()
      await act(async () => { initial.resolve(granted); await initial.promise })
      expect(screen.queryByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).not.toBeNull()
      expect(getAndroidStatusNotificationPermissionStatus).toHaveBeenCalledTimes(2)
      expect(mockDialog.toast).toHaveBeenCalledTimes(1)
    } finally {
      await screen.unmount()
      await act(async () => { initial.resolve(denied); await initial.promise })
    }
  })

  it.each(['unmounted', 'blurred'] as const)('ignores a native settings return after the page is %s', async lifecycle => {
    const returned = deferred<Awaited<ReturnType<typeof openAndroidStatusNotificationSettings>>>()
    jest.mocked(openAndroidStatusNotificationSettings).mockReturnValueOnce(returned.promise)
    const screen = await render(element())
    let closed = false
    try {
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeTruthy())
      await fireEvent.press(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' }))
      await waitFor(() => expect(openAndroidStatusNotificationSettings).toHaveBeenCalledTimes(1))
      const reads = jest.mocked(getAndroidStatusNotificationPermissionStatus).mock.calls.length
      if (lifecycle === 'unmounted') { await screen.unmount(); closed = true }
      else await screen.rerender(element(false))
      mockDialog.toast.mockClear()
      await act(async () => { returned.resolve({ opened: true, target: 'notifications', reason: 'opened' }); await returned.promise })
      expect(mockDialog.toast).not.toHaveBeenCalled()
      expect(getAndroidStatusNotificationPermissionStatus).toHaveBeenCalledTimes(reads)
    } finally {
      if (!closed) await screen.unmount()
      await act(async () => { returned.resolve({ opened: true, target: 'notifications', reason: 'opened' }); await returned.promise })
    }
  })

  it.each([false, true])('admits one pending permission action and restores its controls (granted: %s)', async allowed => {
    const permission = deferred<Permission>()
    jest.mocked(requestAndroidStatusNotificationPermission).mockReturnValue(permission.promise)
    const screen = await render(element())
    try {
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeTruthy())
      mockDialog.toast.mockClear()
      mockUpdateSettings.mockClear()
      await act(async () => {
        await fireEvent.press(screen.getByRole('switch', { name: notificationSwitchName }))
        await fireEvent.press(screen.getByRole('switch', { name: notificationSwitchName }))
      })
      await waitFor(() => expect(requestAndroidStatusNotificationPermission).toHaveBeenCalled())
      expect(requestAndroidStatusNotificationPermission).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('switch', { name: notificationSwitchName })).toBeDisabled()
      expect(screen.getByRole('switch', { name: notificationSwitchName })).toHaveProp('accessibilityState', expect.objectContaining({ busy: true }))
      expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeDisabled()
      const outcome = allowed ? granted : denied
      jest.mocked(getAndroidStatusNotificationPermissionStatus).mockResolvedValue(outcome)
      await act(async () => { permission.resolve(outcome); await permission.promise })
      expect(mockUpdateSettings).toHaveBeenCalledTimes(1)
      expect(mockUpdateSettings).toHaveBeenCalledWith({ systemStatusNotificationsEnabled: allowed })
      expect(mockDialog.toast).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('switch', { name: notificationSwitchName })).not.toBeDisabled()
      if (!allowed) {
        jest.mocked(requestAndroidStatusNotificationPermission).mockResolvedValueOnce(granted)
        jest.mocked(getAndroidStatusNotificationPermissionStatus).mockResolvedValue(granted)
        await fireEvent.press(screen.getByRole('switch', { name: notificationSwitchName }))
        await waitFor(() => expect(mockState.settings.systemStatusNotificationsEnabled).toBe(true))
        expect(requestAndroidStatusNotificationPermission).toHaveBeenCalledTimes(2)
      }
    } finally {
      await screen.unmount()
      await act(async () => { permission.resolve(denied); await permission.promise })
    }
  })

  it('keeps native settings actions unavailable while permission is pending', async () => {
    const permission = deferred<Permission>()
    jest.mocked(requestAndroidStatusNotificationPermission).mockReturnValue(permission.promise)
    const screen = await render(element())
    try {
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeTruthy())
      await fireEvent.press(screen.getByRole('switch', { name: notificationSwitchName }))
      await waitFor(() => expect(requestAndroidStatusNotificationPermission).toHaveBeenCalledTimes(1))
      await fireEvent.press(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' }))
      expect(openAndroidStatusNotificationSettings).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeDisabled()
      await act(async () => { permission.resolve(denied); await permission.promise })
      expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).not.toBeDisabled()
      await fireEvent.press(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' }))
      await waitFor(() => expect(openAndroidStatusNotificationSettings).toHaveBeenCalledTimes(1))
    } finally {
      await screen.unmount()
      await act(async () => { permission.resolve(denied); await permission.promise })
    }
  })

  it('admits one pending native settings action and publishes one return receipt', async () => {
    const returned = deferred<Awaited<ReturnType<typeof openAndroidStatusNotificationSettings>>>()
    jest.mocked(openAndroidStatusNotificationSettings).mockReturnValue(returned.promise)
    const screen = await render(element())
    try {
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeTruthy())
      mockDialog.toast.mockClear()
      await act(async () => {
        await fireEvent.press(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' }))
        await fireEvent.press(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' }))
      })
      await waitFor(() => expect(openAndroidStatusNotificationSettings).toHaveBeenCalled())
      expect(openAndroidStatusNotificationSettings).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('switch', { name: notificationSwitchName })).toBeDisabled()
      await act(async () => { returned.resolve({ opened: true, target: 'notifications', reason: 'opened' }); await returned.promise })
      expect(mockDialog.toast).toHaveBeenCalledTimes(1)
      expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.systemStatusNotificationsSettingsReturned' }))
      expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).not.toBeDisabled()
    } finally {
      await screen.unmount()
      await act(async () => { returned.resolve({ opened: true, target: 'notifications', reason: 'opened' }); await returned.promise })
    }
  })

  it('restores native settings controls after a failed open so the user can retry', async () => {
    const returned = deferred<Awaited<ReturnType<typeof openAndroidStatusNotificationSettings>>>()
    jest.mocked(openAndroidStatusNotificationSettings).mockReturnValueOnce(returned.promise)
    const screen = await render(element())
    try {
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeTruthy())
      await fireEvent.press(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' }))
      await waitFor(() => expect(openAndroidStatusNotificationSettings).toHaveBeenCalledTimes(1))
      await act(async () => { returned.resolve({ opened: false, target: 'notifications', reason: 'failed' }); await returned.promise })
      expect(mockDialog.toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.systemStatusNotificationsSettingsUnavailable' }))
      expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).not.toBeDisabled()
      await fireEvent.press(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' }))
      await waitFor(() => expect(openAndroidStatusNotificationSettings).toHaveBeenCalledTimes(2))
    } finally {
      await screen.unmount()
      await act(async () => { returned.resolve({ opened: false, target: 'notifications', reason: 'failed' }); await returned.promise })
    }
  })

  it('does not release the current permission controls when a retired request settles', async () => {
    const old = deferred<Permission>()
    const current = deferred<Permission>()
    jest.mocked(requestAndroidStatusNotificationPermission).mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const screen = await render(element())
    try {
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeTruthy())
      await fireEvent.press(screen.getByRole('switch', { name: notificationSwitchName }))
      await waitFor(() => expect(requestAndroidStatusNotificationPermission).toHaveBeenCalledTimes(1))
      await screen.rerender(element(false))
      await screen.rerender(element())
      await fireEvent.press(screen.getByRole('switch', { name: notificationSwitchName }))
      await waitFor(() => expect(requestAndroidStatusNotificationPermission).toHaveBeenCalledTimes(2))
      await act(async () => { old.resolve(denied); await old.promise })
      await fireEvent.press(screen.getByRole('switch', { name: notificationSwitchName }))
      expect(requestAndroidStatusNotificationPermission).toHaveBeenCalledTimes(2)
      expect(screen.getByRole('switch', { name: notificationSwitchName })).toBeDisabled()
      await act(async () => { current.resolve(denied); await current.promise })
      expect(screen.getByRole('switch', { name: notificationSwitchName })).not.toBeDisabled()
    } finally {
      await screen.unmount()
      await act(async () => { old.resolve(denied); current.resolve(denied); await Promise.all([old.promise, current.promise]) })
    }
  })

  it('ignores a settings-return status refresh after the page loses focus', async () => {
    const status = deferred<Permission>()
    const screen = await render(element())
    try {
      await waitFor(() => expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeTruthy())
      jest.mocked(getAndroidStatusNotificationPermissionStatus).mockReturnValueOnce(status.promise)
      await fireEvent.press(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' }))
      await waitFor(() => expect(getAndroidStatusNotificationPermissionStatus).toHaveBeenCalledTimes(2))
      await screen.rerender(element(false))
      mockDialog.toast.mockClear()
      await act(async () => { status.resolve(granted); await status.promise })
      expect(mockDialog.toast).not.toHaveBeenCalled()
      expect(screen.getByRole('button', { name: 'settings.systemStatusNotificationsOpenSettings' })).toBeTruthy()
    } finally {
      await screen.unmount()
      await act(async () => { status.resolve(denied); await status.promise })
    }
  })
})
