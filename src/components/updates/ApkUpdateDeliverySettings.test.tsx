import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react-native'
import { createInstance } from 'i18next'
import { appUpdateActivity } from '@/presentation/app-shell/appUpdateActivity'
import { useSettingsStore } from '@/store/settingsStore'
import { flushPersistedSettings } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import { clearAutomaticApkUpdatePromptSession } from '@/presentation/features/settings/apkUpdateInteraction'
import type { ApkReleaseInfo } from '@/platform/native/androidApkUpdates'
import { apkUpdateDeliverySession } from './apkUpdateDeliverySession'
import { ApkAutomaticDownloadConsent } from './ApkAutomaticDownloadConsent'
import { ApkUpdateDeliverySettings } from './ApkUpdateDeliverySettings'

const mockDialog = { confirm: jest.fn(), notice: jest.fn(), toast: jest.fn() }
const mockI18n = createInstance()
let mockFocused = true
jest.mock('expo-router', () => ({
  useFocusEffect: (callback: () => void | (() => void)) => {
    const React = require('react')
    React.useEffect(() => mockFocused ? callback() : undefined, [callback, mockFocused])
  },
}))
jest.mock('./ApkAutomaticDownloadConsent', () => ({ ApkAutomaticDownloadConsent: () => null }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockI18n.t }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({
  colors: { text: '#111', textSecondary: '#555', primary: '#007' },
}) }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable: MockPressable, Text: MockText, View: MockView } = require('react-native')
  return {
    useIsleDialog: () => mockDialog,
    IsleButton: ({ label, onPress, disabled }: { label: string; onPress: () => void; disabled?: boolean }) =>
      <MockPressable accessibilityRole="button" disabled={disabled} onPress={onPress}><MockText>{label}</MockText></MockPressable>,
    IsleToggle: ({ title, active, onPress }: { title: string; active: boolean; onPress: () => void }) =>
      <MockPressable accessibilityRole="switch" accessibilityState={{ checked: active }} onPress={onPress}><MockText>{title}</MockText></MockPressable>,
    IsleProgress: ({ accessibilityLabel, indeterminate, percent }: {
      accessibilityLabel: string; indeterminate: boolean; percent: number
    }) => <MockView accessible accessibilityRole="progressbar" accessibilityLabel={accessibilityLabel}
      accessibilityValue={indeterminate ? undefined : { now: percent }} />,
  }
})
jest.mock('@/platform/native/androidApkUpdates', () => ({
  getVersionSnapshot: () => ({ appVersion: '1.1.0', buildVersion: '11', updateMode: 'apk', hotUpdateMode: 'disabled' }),
}))
jest.mock('@/presentation/features/settings/settingsStorePersistenceCommand', () => ({
  flushPersistedSettings: jest.fn(async () => undefined),
}))

const target: ApkReleaseInfo = {
  version: '1.2.0', versionCode: 12, tagName: 'v1.2.0', name: 'Release',
  htmlUrl: 'https://github.com/domidoremi/IsleMind/releases/tag/v1.2.0',
  apkUrl: 'https://github.com/domidoremi/IsleMind/releases/download/v1.2.0/a.apk',
  apkName: 'a.apk', publishedAt: null, sha256: 'a'.repeat(64), sizeBytes: 100,
  releaseNotes: [{ version: '1.1.0', notes: '- Installed' }, { version: '1.2.0', notes: '- Pending' }],
  releaseNotesComplete: true,
}
const initial = useSettingsStore.getState()
let binding: ReturnType<typeof apkUpdateDeliverySession.bind>
const install = jest.fn()
const cancel = jest.fn()
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}
beforeAll(async () => {
  const { settings, updates } = require('@/i18n/resources/en.json')
  await mockI18n.init({
    lng: 'en', resources: { en: { translation: { settings, updates: { unknown: updates.unknown } } } },
    interpolation: { escapeValue: false },
  })
})
beforeEach(() => {
  jest.clearAllMocks()
  mockFocused = true
  clearAutomaticApkUpdatePromptSession()
  useSettingsStore.setState({ ...initial,
    updateSettings: async (patch) => useSettingsStore.setState({ settings: { ...useSettingsStore.getState().settings, ...patch } }),
    settings: {
    ...initial.settings, autoApkDownloadEnabled: false, apkUpdateBannerEnabled: true, ignoredApkUpdate: undefined,
  } }, true)
  mockDialog.confirm.mockReset().mockResolvedValue(false)
  install.mockReset().mockResolvedValue(true)
  cancel.mockReset().mockImplementation(() => binding.publish({ stage: 'idle', approved: false }))
  binding = apkUpdateDeliverySession.bind({ start: install, cancel })
})
afterEach(async () => {
  await cleanup()
  binding.release()
  clearAutomaticApkUpdatePromptSession()
  useSettingsStore.setState(initial, true)
})

it('requires separate consent to enable default-off preparation and persists both independent controls', async () => {
  const screen = await render(<ApkUpdateDeliverySettings />)
  const automatic = screen.getByRole('switch', { name: 'updates.autoDownload' })
  expect(automatic).not.toBeChecked()
  await fireEvent.press(automatic)
  expect(mockDialog.confirm).toHaveBeenCalledWith(expect.objectContaining({
    title: 'updates.autoDownloadTitle', message: 'updates.autoDownloadConsent',
    confirmLabel: 'updates.enableAutoDownload', cancelLabel: 'updates.notNow',
    renderBody: expect.any(Function),
  }))
  expect(mockDialog.confirm.mock.calls[0][0].renderBody().type).toBe(ApkAutomaticDownloadConsent)
  expect(useSettingsStore.getState().settings.autoApkDownloadEnabled).toBe(false)
  mockDialog.confirm.mockResolvedValueOnce(true)
  await fireEvent.press(automatic)
  await waitFor(() => expect(useSettingsStore.getState().settings.autoApkDownloadEnabled).toBe(true))
  expect(flushPersistedSettings).toHaveBeenCalled()
  expect(install).not.toHaveBeenCalled()
  await fireEvent.press(screen.getByRole('switch', { name: 'updates.progressBanner' }))
  expect(useSettingsStore.getState().settings.apkUpdateBannerEnabled).toBe(false)
  expect(useSettingsStore.getState().settings.autoApkDownloadEnabled).toBe(true)
})

it('disables automatic downloads without another consent or cancelling an already approved update', async () => {
  useSettingsStore.getState().updateSettings({ autoApkDownloadEnabled: true })
  binding.publish({ stage: 'waiting', target, approved: true })
  const screen = await render(<ApkUpdateDeliverySettings />)
  await fireEvent.press(screen.getByRole('switch', { name: 'updates.autoDownload' }))
  expect(useSettingsStore.getState().settings.autoApkDownloadEnabled).toBe(false)
  expect(flushPersistedSettings).toHaveBeenCalled()
  expect(mockDialog.confirm).not.toHaveBeenCalled()
  expect(cancel).not.toHaveBeenCalled()
  expect(install).not.toHaveBeenCalled()
  expect(apkUpdateDeliverySession.getSnapshot()).toMatchObject({ stage: 'waiting', approved: true })
})

it('fences repeated enable taps and a confirmation that resolves after Settings unmounts', async () => {
  const confirmation = deferred<boolean>()
  mockDialog.confirm.mockReturnValueOnce(confirmation.promise)
  const screen = await render(<ApkUpdateDeliverySettings />)
  const automatic = screen.getByRole('switch', { name: 'updates.autoDownload' })
  await fireEvent.press(automatic)
  await fireEvent.press(automatic)
  expect(mockDialog.confirm).toHaveBeenCalledTimes(1)
  const signal: AbortSignal = mockDialog.confirm.mock.calls[0][0].signal
  await screen.unmount()
  expect(signal.aborted).toBe(true)
  await act(() => confirmation.resolve(true))
  expect(useSettingsStore.getState().settings.autoApkDownloadEnabled).toBe(false)
})

it('lets a new download consent replace the old one on return without applying its late result', async () => {
  const old = deferred<boolean>()
  const current = deferred<boolean>()
  mockDialog.confirm.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
  const screen = await render(<ApkUpdateDeliverySettings />)
  const toggle = () => fireEvent.press(screen.getByRole('switch', { name: 'updates.autoDownload' }))
  await toggle()
  const previous = mockDialog.confirm.mock.calls[0][0]
  mockFocused = false
  await screen.rerender(<ApkUpdateDeliverySettings />)
  mockFocused = true
  await screen.rerender(<ApkUpdateDeliverySettings />)
  await toggle()
  await act(() => old.resolve(true))
  expect(useSettingsStore.getState().settings.autoApkDownloadEnabled).toBe(false)
  expect(flushPersistedSettings).not.toHaveBeenCalled()
  expect(previous.signal.aborted).toBe(true)
  await toggle()
  expect(mockDialog.confirm).toHaveBeenCalledTimes(2)
  await act(() => current.resolve(true))
  expect(useSettingsStore.getState().settings.autoApkDownloadEnabled).toBe(true)
  expect(flushPersistedSettings).toHaveBeenCalledTimes(1)
})

it.each(['blur', 'replacement'] as const)('revokes an unfinished review on %s and immediately admits a fresh review', async reason => {
  binding.publish({ stage: 'prepared', target, approved: false })
  const old = deferred<boolean>()
  const current = deferred<boolean>()
  mockDialog.confirm.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
  const screen = await render(<ApkUpdateDeliverySettings />)
  const button = () => screen.getByRole('button', { name: 'updates.reviewPrepared' })
  await fireEvent.press(button())
  const previous = mockDialog.confirm.mock.calls[0][0]
  const next = reason === 'blur' ? target : { ...target, version: '1.2.1', versionCode: 13 }
  try {
    if (reason === 'blur') {
      mockFocused = false
      await screen.rerender(<ApkUpdateDeliverySettings />)
      mockFocused = true
      await screen.rerender(<ApkUpdateDeliverySettings />)
    } else {
      await act(() => binding.publish({ stage: 'prepared', target: next, approved: false }))
    }
    expect(previous.signal.aborted).toBe(true)
    expect(appUpdateActivity.getSnapshot().blocked).toBe(false)
    expect(button()).toBeEnabled()
    await fireEvent.press(button())
    await act(() => old.resolve(true))
    expect(button()).toBeDisabled()
    expect(install).not.toHaveBeenCalled()
    await act(() => current.resolve(true))
    expect(install).toHaveBeenCalledTimes(1)
    expect(install).toHaveBeenCalledWith(expect.objectContaining({ versionCode: next.versionCode }))
    expect(cancel).not.toHaveBeenCalled()
  } finally {
    await act(() => { old.resolve(false); current.resolve(false) })
  }
})

it('prepared-review cancellation neither ignores the version nor approves installation', async () => {
  binding.publish({ stage: 'prepared', target, approved: false })
  const screen = await render(<ApkUpdateDeliverySettings />)
  await fireEvent.press(screen.getByRole('button', { name: 'updates.reviewPrepared' }))
  await waitFor(() => expect(mockDialog.confirm).toHaveBeenCalledTimes(1))
  expect(mockDialog.confirm).toHaveBeenCalledWith(expect.objectContaining({ cancelLabel: 'common.cancel' }))
  expect(useSettingsStore.getState().settings.ignoredApkUpdate).toBeUndefined()
  expect(install).not.toHaveBeenCalled()
  expect(apkUpdateDeliverySession.getSnapshot().stage).toBe('prepared')
})

it('cancels pending bytes and revokes an unfinished prepared-review request', async () => {
  binding.publish({ stage: 'prepared', target, approved: false })
  const confirmation = deferred<boolean>()
  mockDialog.confirm.mockReturnValueOnce(confirmation.promise)
  const screen = await render(<ApkUpdateDeliverySettings />)
  await fireEvent.press(screen.getByRole('button', { name: 'updates.reviewPrepared' }))
  await waitFor(() => expect(mockDialog.confirm).toHaveBeenCalledTimes(1))
  const signal: AbortSignal = mockDialog.confirm.mock.calls[0][0].signal
  await fireEvent.press(screen.getByRole('button', { name: 'updates.cancelPending' }))
  expect(signal.aborted).toBe(true)
  await act(() => confirmation.resolve(true))
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(install).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().settings.ignoredApkUpdate).toBeUndefined()
})

it('preserves captured prepared-target approval across navigation without granting approval to newer metadata', async () => {
  binding.publish({ stage: 'prepared', target, approved: false })
  const confirmation = deferred<boolean>()
  mockDialog.confirm.mockReturnValueOnce(confirmation.promise)
  const screen = await render(<ApkUpdateDeliverySettings />)
  await fireEvent.press(screen.getByRole('button', { name: 'updates.reviewPrepared' }))
  await waitFor(() => expect(mockDialog.confirm).toHaveBeenCalledTimes(1))
  const options = mockDialog.confirm.mock.calls[0][0]
  await act(() => options.onConfirm())
  await screen.unmount()
  expect(options.signal.aborted).toBe(false)
  await act(() => confirmation.resolve(true))
  expect(install).toHaveBeenCalledWith(expect.objectContaining({ apkUrl: target.apkUrl, sha256: target.sha256 }))
  expect(Object.isFrozen(install.mock.calls[0][0])).toBe(true)
})

it('offers read-only cumulative notes while waiting without another consent or delivery command', async () => {
  binding.publish({ stage: 'waiting', target, approved: true })
  const screen = await render(<ApkUpdateDeliverySettings />)
  await fireEvent.press(screen.getByRole('button', { name: 'updates.releaseNotes' }))
  await waitFor(() => expect(mockDialog.notice).toHaveBeenCalledTimes(1))
  const note = mockDialog.notice.mock.calls[0][0]
  expect(note).toMatchObject({ title: 'updates.releaseNotes', renderBody: expect.any(Function) })
  const body = await render(note.renderBody())
  expect(body.getByText('- Pending')).toBeTruthy()
  expect(body.queryByText('- Installed')).toBeNull()
  expect(mockDialog.confirm).not.toHaveBeenCalled()
  expect(install).not.toHaveBeenCalled()
  expect(useSettingsStore.getState().settings.ignoredApkUpdate).toBeUndefined()
})

it('shows the downloaded bytes and current total with the banner off, then clears them on cancellation', async () => {
  await useSettingsStore.getState().updateSettings({ apkUpdateBannerEnabled: false })
  const preparing = { stage: 'preparing', target, approved: false } as const
  binding.publish({ ...preparing, progress: { stage: 'downloading', release: target, bytesWritten: 25, percent: 25 } })
  const screen = await render(<ApkUpdateDeliverySettings />)
  const first = 'Downloading… a.apk · 25 B / 100 B'
  expect(screen.getByText(first)).toBeVisible()
  expect(screen.getByRole('progressbar', { name: first })).toHaveAccessibilityValue({ now: 25 })
  await act(() => binding.publish({ ...preparing,
    progress: { stage: 'downloading', release: target, bytesWritten: 1024, bytesExpected: 2048, percent: 50 } }))
  const latest = 'Downloading… a.apk · 1.0 KB / 2.0 KB'
  expect(screen.queryByText(first)).toBeNull()
  expect(screen.getByText(latest)).toBeVisible()
  expect(screen.getByRole('progressbar', { name: latest })).toHaveAccessibilityValue({ now: 50 })
  await fireEvent.press(screen.getByRole('button', { name: 'updates.cancelPending' }))
  expect(screen.queryByText(latest)).toBeNull()
  expect(screen.queryByRole('progressbar')).toBeNull()
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(install).not.toHaveBeenCalled()
})

it('distinguishes zero bytes downloaded from an unknown total without indicating a percentage', async () => {
  const release = { ...target, sizeBytes: undefined }
  binding.publish({ stage: 'preparing', target: release, approved: false,
    progress: { stage: 'downloading', release, bytesWritten: 0 } })
  const screen = await render(<ApkUpdateDeliverySettings />)
  const detail = 'Downloading… a.apk · 0 B / Unknown'
  expect(screen.getByText(detail)).toBeVisible()
  expect(screen.getByRole('progressbar', { name: detail }).props.accessibilityValue?.now).toBeUndefined()
})

it('replaces transfer counts with the verification and installer stages and APK size', async () => {
  const release = { ...target, sizeBytes: 1024 * 1024 }
  binding.publish({ stage: 'validating', target: release, approved: true, progress: { stage: 'verifying', release } })
  const screen = await render(<ApkUpdateDeliverySettings />)
  const verifying = 'Verifying… a.apk · 1.0 MB'
  expect(screen.getByText(verifying)).toBeVisible()
  expect(screen.getByRole('progressbar', { name: verifying }).props.accessibilityValue?.now).toBeUndefined()
  expect(screen.getByRole('button', { name: 'updates.cancelPending' })).toBeEnabled()
  await act(() => binding.publish({ stage: 'opening', target: release, approved: true,
    progress: { stage: 'opening-installer', release } }))
  const opening = 'Opening installer… a.apk · 1.0 MB'
  expect(screen.queryByText(verifying)).toBeNull()
  expect(screen.getByText(opening)).toBeVisible()
  expect(screen.getByRole('progressbar', { name: opening }).props.accessibilityValue?.now).toBeUndefined()
  expect(screen.queryByRole('button', { name: 'updates.cancelPending' })).toBeNull()
  expect(install).not.toHaveBeenCalled()
})

it('opens notes even when download progress changes during the request', async () => {
  binding.publish({ stage: 'preparing', target, approved: false })
  const screen = await render(<ApkUpdateDeliverySettings />)
  const button = screen.getByRole('button', { name: 'updates.releaseNotes' })
  await act(async () => {
    const pressed = fireEvent.press(button)
    binding.publish({ stage: 'preparing', target, approved: false,
      progress: { stage: 'downloading', release: target, percent: 25 } })
    await pressed
  })
  expect(mockDialog.notice).toHaveBeenCalledTimes(1)
  expect(mockDialog.notice.mock.calls[0][0].title).toBe('updates.releaseNotes')
})

it.each(['replacement', 'cancellation', 'blur'] as const)('retires open notes on %s without changing delivery', async reason => {
  binding.publish({ stage: 'preparing', target, approved: false })
  const screen = await render(<ApkUpdateDeliverySettings />)
  await fireEvent.press(screen.getByRole('button', { name: 'updates.releaseNotes' }))
  const signal: AbortSignal = mockDialog.notice.mock.calls[0][0].signal
  await act(() => binding.publish({ stage: 'prepared', target, approved: false }))
  expect(signal.aborted).toBe(false)
  if (reason === 'replacement') {
    const next = { ...target, version: '1.2.1', versionCode: 13 }
    await act(() => binding.publish({ stage: 'preparing', target: next, approved: false }))
    await fireEvent.press(screen.getByRole('button', { name: 'updates.releaseNotes' }))
    expect(mockDialog.notice.mock.calls[1][0].signal.aborted).toBe(false)
  } else if (reason === 'cancellation') {
    await act(() => binding.publish({ stage: 'cancelling', target, approved: false }))
  } else {
    mockFocused = false
    await screen.rerender(<ApkUpdateDeliverySettings />)
  }
  expect(signal.aborted).toBe(true)
  expect(install).not.toHaveBeenCalled()
  expect(cancel).not.toHaveBeenCalled()
  expect(mockDialog.confirm).not.toHaveBeenCalled()
})

it('keeps cancellation available during revalidation and shows the native-settlement fence', async () => {
  binding.publish({ stage: 'validating', target, approved: true })
  const screen = await render(<ApkUpdateDeliverySettings />)
  expect(screen.getByRole('button', { name: 'updates.cancelPending' })).toBeEnabled()
  await act(() => binding.publish({ stage: 'cancelling', target, approved: false }))
  expect(screen.getByRole('button', { name: 'updates.cancelling' })).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'updates.reviewPrepared' })).toBeNull()
})

it.each(['en', 'zh-CN', 'ja'])('provides the preparation, consent, cancellation and live-stage strings in %s', (language) => {
  const { updates, settings } = require(`@/i18n/resources/${language}.json`)
  for (const key of ['downloadingApk', 'verifyingApk', 'openingInstaller', 'apkUpdateDownloadProgressDetail', 'apkUpdateProgressDetail']) {
    expect(settings[key].trim()).not.toBe('')
  }
  for (const key of ['autoDownload', 'autoDownloadConsent', 'autoDownloadDescription', 'autoDownloadTitle',
    'enableAutoDownload', 'notNow', 'autoDownloadConditions', 'autoDownloadForeground', 'autoDownloadWifi',
    'autoDownloadProxyOff', 'autoDownloadInstallBoundary', 'autoDownloadInstallDetail', 'autoDownloadMeteredWarning',
    'autoDownloadDetails', 'autoDownloadNetworkDetail', 'autoDownloadControlDetail', 'progressBanner',
    'progressBannerDescription', 'preparedMessage', 'reviewPrepared', 'cancelPending', 'waitingForIdle',
    'invalidPreparation', 'preparedNotInstalled', 'cancelBeforeReplacing']) {
    expect(typeof updates[key]).toBe('string')
    expect(updates[key].trim()).not.toBe('')
    expect(updates[key]).not.toContain('\ufffd')
  }
  for (const stage of ['preparing', 'prepared', 'waiting', 'validating', 'cancelling', 'opening']) {
    expect(typeof updates.deliveryStage[stage]).toBe('string')
    expect(updates.deliveryStage[stage].trim()).not.toBe('')
  }
})
