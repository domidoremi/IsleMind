import { Platform } from 'react-native'
import Constants from 'expo-constants'
import sourceAppConfig from '../../../app.json'
import * as Application from 'expo-application'
import * as FileSystem from 'expo-file-system/legacy'
import * as IntentLauncher from 'expo-intent-launcher'
import { st } from '@/i18n/service'
import { compareAppVersions, parseAppVersion, type AppReleaseNotes } from '@/core/appVersion'
import { createExpoLocalModelFileIntegrityPort } from '@/platform/localModels'
import {
  fetchGithubTaggedAndroidReleaseSnapshot,
  fetchLatestGithubTagVersionSnapshot,
  fetchGithubReleaseNotesSnapshot,
  fetchGithubApkTagVersionCandidates,
  GithubReleaseChannelError,
  type GithubTagVersionSnapshot,
  type GithubTaggedAndroidReleaseSnapshot,
  type GithubReleaseChannelRequestOptions,
} from '@/platform/native/githubReleaseChannel'
import { appendRuntimeLog, readStoredRuntimeLogOptions } from '@/platform/native/runtimeLog'
import { discardDownloadedApk, markDownloadedApkForCleanup } from '@/services/apkInstallCache'
import { safeHttpUrl } from '@/utils/networkUrlSafety'
import { isGooglePlayDistribution } from './appDistribution'
export type ApkUpdateStatus = 'available' | 'unavailable' | 'prepared' | 'downloaded' | 'unsupported' | 'cancelled' | 'busy' | 'error'
export type ApkUpdateReason = 'network' | 'rate_limited' | 'manifest_invalid' | 'checksum_mismatch' | 'installer_failed'
export type ApkAssetVariant = 'no-model' | 'with-model-small' | 'universal'
export type ApkInstallProgressStage = 'downloading' | 'verifying' | 'opening-installer'

export interface VersionSnapshot {
  appVersion: string
  buildVersion: string
  updateMode: 'apk' | 'google-play'
  hotUpdateMode: 'disabled'
}

export interface ApkReleaseInfo {
  version: string
  versionCode?: number
  tagName: string
  name: string
  htmlUrl: string
  apkUrl: string
  apkName: string
  publishedAt: string | null
  sha256?: string
  sizeBytes?: number
  abi?: string
  variant?: ApkAssetVariant
  releaseNotes?: readonly AppReleaseNotes[]
  releaseNotesComplete?: boolean
}

export interface ApkUpdateResult {
  status: ApkUpdateStatus
  message: string
  release?: ApkReleaseInfo
  localUri?: string
  reason?: ApkUpdateReason
  currentVersion?: VersionSnapshot
  retryAfterMs?: number
  prepared?: PreparedApkUpdate
}

export interface ApkManifestAsset {
  abi: string
  variant: ApkAssetVariant
  name: string
  url: string
  sha256?: string
  sizeBytes?: number
}

interface ApkUpdateManifest {
  versionName: string
  versionCode?: number
  publishedAt: string | null
  releaseUrl: string
  assets: ApkManifestAsset[]
}

export interface ApkInstallProgress {
  stage: ApkInstallProgressStage
  release: ApkReleaseInfo
  localUri?: string
  bytesWritten?: number
  bytesExpected?: number
  percent?: number
}

export interface ApkInstallOptions {
  onProgress?: (progress: ApkInstallProgress) => void
  signal?: AbortSignal
  canOpenInstaller?: () => boolean
}

export interface PreparedApkUpdate {
  readonly release: ApkReleaseInfo
  readonly localUri: string
}

const APK_MIME_TYPE = 'application/vnd.android.package-archive'
const ANDROID_GRANT_READ_URI_PERMISSION = 1
const localModelFileIntegrityPort = createExpoLocalModelFileIntegrityPort()
export const APK_AUTO_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
const APK_PROGRESS_INTERVAL_MS = 250

interface PendingUpdateCheck {
  channel: 'stable' | 'every-release'
  controller: AbortController
  promise: Promise<ApkUpdateResult>
  waiters: number
}

const pendingUpdateChecks = new Map<PendingUpdateCheck['channel'], PendingUpdateCheck>()
let installInProgress = false
let preparationSequence = 0
const preparedUpdates = new WeakMap<PreparedApkUpdate, VersionSnapshot>()

class ApkUpdateCancelledError extends Error {}

function cancelledUpdateCheck(): ApkUpdateResult {
  return { status: 'cancelled', message: st('updates.cancelled') }
}

function assertInstallActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ApkUpdateCancelledError('APK update cancelled')
}

class ApkUpdateError extends Error {
  constructor(readonly reason: ApkUpdateReason, message: string) {
    super(message)
    this.name = 'ApkUpdateError'
  }
}

export function getVersionSnapshot(): VersionSnapshot {
  return {
    appVersion: Application.nativeApplicationVersion ?? Constants.expoConfig?.version ?? '1.0.0',
    buildVersion: Application.nativeBuildVersion ?? String(Constants.expoConfig?.android?.versionCode ?? Constants.platform?.android?.versionCode ?? sourceAppConfig.expo.android.versionCode),
    updateMode: isGooglePlayDistribution() ? 'google-play' : 'apk',
    hotUpdateMode: 'disabled',
  }
}

export function shouldAutoCheckApkUpdate(lastCheckedAt: number | undefined, now = Date.now()): boolean {
  if (isGooglePlayDistribution()) return false
  if (!lastCheckedAt) return true
  return now - lastCheckedAt >= APK_AUTO_CHECK_INTERVAL_MS
}

export function shouldRecordApkUpdateCheck(result: ApkUpdateResult): boolean {
  return result.status === 'available' || result.status === 'unavailable'
}

export async function checkLatestApkReleaseSilently(options: GithubReleaseChannelRequestOptions = {}): Promise<ApkUpdateResult> {
  const result = await checkLatestApkRelease(options)
  if (result.status === 'available') return result
  return { ...result, release: undefined }
}

export function formatUpdateCheckTime(value: number | undefined): string {
  if (!value) return st('updates.never')
  try {
    return new Date(value).toLocaleString()
  } catch {
    return st('updates.unknown')
  }
}

export async function checkLatestApkRelease(options: GithubReleaseChannelRequestOptions = {}): Promise<ApkUpdateResult> {
  if (isGooglePlayDistribution()) {
    return { status: 'unsupported', message: st('updates.googlePlayManaged') }
  }
  if (Platform.OS !== 'android') {
    const result = { status: 'unsupported', message: st('updates.androidOnly') } satisfies ApkUpdateResult
    await logAppUpdateEvent('check', result)
    return result
  }
  if (options.signal?.aborted) return cancelledUpdateCheck()

  // Keep the request alive while either automatic or manual callers are waiting.
  const channel = options.channel === 'every-release' ? 'every-release' : 'stable'
  let pending = pendingUpdateChecks.get(channel)
  if (!pending) {
    const controller = new AbortController()
    const created: PendingUpdateCheck = {
      channel,
      controller,
      waiters: 0,
      promise: performApkUpdateCheck(channel, controller.signal).finally(() => {
        if (pendingUpdateChecks.get(channel) === created) pendingUpdateChecks.delete(channel)
      }),
    }
    pending = created
    pendingUpdateChecks.set(channel, pending)
  }
  return waitForUpdateCheck(pending, options.signal)
}

async function waitForUpdateCheck(pending: PendingUpdateCheck, signal?: AbortSignal): Promise<ApkUpdateResult> {
  pending.waiters += 1
  let removeAbortListener: (() => void) | undefined
  try {
    if (!signal) return await pending.promise
    const cancelled = new Promise<ApkUpdateResult>((resolve) => {
      const abort = () => resolve(cancelledUpdateCheck())
      removeAbortListener = () => signal.removeEventListener('abort', abort)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
    return await Promise.race([pending.promise, cancelled])
  } finally {
    removeAbortListener?.()
    pending.waiters -= 1
    if (pending.waiters === 0 && pendingUpdateChecks.get(pending.channel) === pending) {
      pendingUpdateChecks.delete(pending.channel)
      pending.controller.abort()
    }
  }
}

async function performApkUpdateCheck(
  channel: 'stable' | 'every-release',
  signal: AbortSignal,
): Promise<ApkUpdateResult> {
  try {
    const snapshot = getVersionSnapshot()
    const requestOptions: GithubReleaseChannelRequestOptions = { channel, signal, notesByCandidate: new WeakMap() }
    const allReleases = await fetchGithubApkTagVersionCandidates(requestOptions)
    if (signal.aborted) return cancelledUpdateCheck()
    const tag = allReleases[0]
    if (!tag) return { status: 'unavailable', message: st('updates.noInstallableApk') }
    if (compareReleaseToSnapshot({ version: tag.versionName, versionCode: tag.versionCode }, snapshot) <= 0) {
      const currentVersion = normalizeVersion(snapshot.appVersion)
      const result = {
        status: 'unavailable',
        message: st('updates.alreadyLatest', { version: currentVersion }),
      } satisfies ApkUpdateResult
      await logAppUpdateEvent('check', result)
      return result
    }

    let targetTag = tag
    let release = await fetchLatestRelease(tag, requestOptions)
    if (signal.aborted) return cancelledUpdateCheck()
    if (!release) {
      const controller = new AbortController()
      const abortFromRequest = () => controller.abort(signal.reason)
      signal.addEventListener('abort', abortFromRequest, { once: true })
      const timer = setTimeout(() => controller.abort(new Error('APK fallback discovery timed out.')), 15_000)
      try {
        for (const candidate of allReleases) {
          if (candidate.tagName === tag.tagName || compareReleaseToSnapshot({
            version: candidate.versionName, versionCode: candidate.versionCode,
          }, snapshot) <= 0) continue
          release = await fetchLatestRelease(candidate, { ...requestOptions, signal: controller.signal })
          if (signal.aborted) return cancelledUpdateCheck()
          if (release) { targetTag = candidate; break }
        }
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', abortFromRequest)
        controller.abort()
      }
    }
    if (!release) {
      const result = { status: 'unavailable', message: st('updates.noInstallableApk') } satisfies ApkUpdateResult
      await logAppUpdateEvent('check', result)
      return result
    }

    const boundary = { version: snapshot.appVersion, versionCode: Number(snapshot.buildVersion) }
    const history = await fetchGithubReleaseNotesSnapshot(boundary, targetTag, requestOptions)
      .catch(() => ({ entries: [] as AppReleaseNotes[], complete: false }))
    if (signal.aborted) return cancelledUpdateCheck()
    release = { ...release, releaseNotes: history.entries, releaseNotesComplete: history.complete }
    const result = {
      status: 'available',
      message: st('updates.available', { version: release.version, build: release.versionCode ?? '' }),
      release,
      currentVersion: snapshot,
    } satisfies ApkUpdateResult
    await logAppUpdateEvent('check', result)
    return result
  } catch (error) {
    if (signal.aborted) return cancelledUpdateCheck()
    const reason = getUpdateReason(error) ?? 'network'
    const result = {
      status: 'error',
      reason,
      ...(error instanceof GithubReleaseChannelError ? { retryAfterMs: error.retryAfterMs } : {}),
      message: formatUpdateErrorMessage(reason, error),
    } satisfies ApkUpdateResult
    await logAppUpdateEvent('check', result, error)
    return result
  }
}

export async function downloadAndOpenApkInstaller(release: ApkReleaseInfo, options: ApkInstallOptions = {}): Promise<ApkUpdateResult> {
  const result = await prepareApkRelease(release, options)
  return result.prepared ? openPreparedApkInstaller(result.prepared, {
    ...options, canOpenInstaller: options.canOpenInstaller ?? (() => true),
  }) : result
}

/** Preparation has no installer authority. Its in-memory capability cannot be reconstructed from a URI. */
export async function prepareApkRelease(release: ApkReleaseInfo, options: ApkInstallOptions = {}): Promise<ApkUpdateResult> {
  if (isGooglePlayDistribution()) {
    return { status: 'unsupported', message: st('updates.googlePlayManaged') }
  }
  if (Platform.OS !== 'android') {
    const result = { status: 'unsupported', message: st('updates.androidOnly'), release } satisfies ApkUpdateResult
    await logAppUpdateEvent('install', result)
    return result
  }

  if (options.signal?.aborted) return { status: 'cancelled', message: st('updates.cancelled'), release }
  // A second screen/caller must not overwrite the active file or launch another installer.
  if (installInProgress) return { status: 'busy', message: st('updates.installInProgress'), release }
  installInProgress = true
  try {
    return await prepareApkFile(Object.freeze({ ...release }), options)
  } finally {
    installInProgress = false
  }
}

async function prepareApkFile(release: ApkReleaseInfo, options: ApkInstallOptions): Promise<ApkUpdateResult> {
  const cacheDirectory = FileSystem.cacheDirectory
  if (!cacheDirectory) {
    const result = { status: 'error', message: st('updates.cacheUnavailable'), release } satisfies ApkUpdateResult
    await logAppUpdateEvent('install', result)
    return result
  }

  let localUri: string | undefined
  try {
    assertInstallActive(options.signal)
    // Revalidate at the effect boundary, not only when parsing remote metadata.
    readRequiredSha256({ sha256: release.sha256 }, 'sha256')
    readRequiredPositiveInteger({ sizeBytes: release.sizeBytes }, 'sizeBytes')
    const apkUrl = safeHttpUrl(release.apkUrl)
    const source = apkUrl ? new URL(apkUrl) : undefined
    if (!source || source.protocol !== 'https:' || source.hostname !== 'github.com'
      || source.username || source.password || source.port
      || !/^v?\d+\.\d+\.\d+(?:-[a-z0-9]+(?:[.-][a-z0-9]+)*)?$/i.test(release.tagName)
      || !source.pathname.startsWith(`/domidoremi/IsleMind/releases/download/${release.tagName}/`)) {
      const result = {
        status: 'error',
        reason: 'manifest_invalid',
        message: st('updates.releaseManifestInvalid', { error: 'APK source must be the selected official GitHub release' }),
        release,
      } satisfies ApkUpdateResult
      await logAppUpdateEvent('install', result)
      return result
    }
    const safeName = readRequiredString({ apkName: release.apkName }, 'apkName').replace(/[^\w.-]+/g, '-')
    if (!/^[\w][\w.-]*\.apk$/i.test(safeName)) throw createUpdateError('manifest_invalid', 'Invalid APK filename')
    localUri = `${cacheDirectory}islemind-${Date.now().toString(36)}-${++preparationSequence}-${safeName}`
    options.onProgress?.({ stage: 'downloading', release, localUri })
    const download = await downloadApkWithProgress(source.href, localUri, release, options)
    assertInstallActive(options.signal)
    if (download.status < 200 || download.status >= 300) {
      await discardDownloadedApk(localUri)
      const result = {
        status: 'error',
        reason: 'network',
        message: st('updates.downloadFailedHttp', { status: download.status }),
        release,
      } satisfies ApkUpdateResult
      await logAppUpdateEvent('install', result)
      return result
    }
    if (download.uri !== localUri) throw createUpdateError('manifest_invalid', 'Download changed the prepared cache identity')

    options.onProgress?.({ stage: 'verifying', release, localUri: download.uri })
    const verificationFailure = await verifyDownloadedApk(release, download.uri, options.signal)
    assertInstallActive(options.signal)
    if (verificationFailure) {
      await logAppUpdateEvent('install', verificationFailure)
      return verificationFailure
    }

    const prepared = Object.freeze({ release, localUri: download.uri })
    preparedUpdates.set(prepared, Object.freeze(getVersionSnapshot()))
    await markDownloadedApkForCleanup(download.uri)
    assertInstallActive(options.signal)
    return { status: 'prepared', message: st('updates.preparedMessage'), release, localUri: download.uri, prepared }
  } catch (error) {
    if (localUri) {
      await discardDownloadedApk(localUri)
    }
    if (options.signal?.aborted || error instanceof ApkUpdateCancelledError) {
      return { status: 'cancelled', message: st('updates.cancelled'), release }
    }
    const reason = getUpdateReason(error) ?? 'network'
    const result = {
      status: 'error',
      reason,
      message: reason === 'manifest_invalid' ? formatUpdateErrorMessage(reason, error)
        : st('updates.downloadOrOpenFailed', { error: formatError(error) }),
      release,
    } satisfies ApkUpdateResult
    await logAppUpdateEvent('install', result, error)
    return result
  }
}

export async function discardPreparedApk(prepared: PreparedApkUpdate): Promise<void> {
  if (!preparedUpdates.has(prepared)) return
  preparedUpdates.delete(prepared)
  await discardDownloadedApk(prepared.localUri)
}

/** Recheck bytes and live eligibility immediately before the irreversible OS handoff. */
export async function openPreparedApkInstaller(prepared: PreparedApkUpdate, options: ApkInstallOptions = {}): Promise<ApkUpdateResult> {
  const release = prepared.release
  const baseline = preparedUpdates.get(prepared)
  if (!baseline || isGooglePlayDistribution() || Platform.OS !== 'android') {
    return { status: 'error', reason: 'manifest_invalid', message: st('updates.invalidPreparation'), release }
  }
  if (installInProgress) return { status: 'busy', message: st('updates.installInProgress'), release }
  installInProgress = true
  let handedOff = false
  try {
    assertInstallActive(options.signal)
    const current = getVersionSnapshot()
    if (current.appVersion !== baseline.appVersion || current.buildVersion !== baseline.buildVersion
      || compareReleaseToSnapshot(release, current) <= 0) throw createUpdateError('manifest_invalid', 'Installed baseline changed')
    options.onProgress?.({ stage: 'verifying', release, localUri: prepared.localUri })
    const failure = await verifyDownloadedApk(release, prepared.localUri, options.signal)
    if (failure) { preparedUpdates.delete(prepared); return failure }
    const contentUri = await FileSystem.getContentUriAsync(prepared.localUri)
    assertInstallActive(options.signal)
    if (!preparedUpdates.has(prepared)) throw new ApkUpdateCancelledError('Preparation revoked')
    if (options.canOpenInstaller?.() !== true) {
      return { status: 'prepared', message: st('updates.waitingForIdle'), release, prepared, localUri: prepared.localUri }
    }
    options.onProgress?.({ stage: 'opening-installer', release, localUri: prepared.localUri })
    assertInstallActive(options.signal)
    if (!preparedUpdates.has(prepared)) throw new ApkUpdateCancelledError('Preparation revoked')
    if (options.canOpenInstaller?.() !== true) {
      return { status: 'prepared', message: st('updates.waitingForIdle'), release, prepared, localUri: prepared.localUri }
    }
    handedOff = true
    preparedUpdates.delete(prepared)
    await IntentLauncher.startActivityAsync('android.intent.action.INSTALL_PACKAGE', {
      data: contentUri, type: APK_MIME_TYPE, flags: ANDROID_GRANT_READ_URI_PERMISSION,
    })
    const result = { status: 'downloaded', message: st('updates.installerOpenedMessage'), release, localUri: prepared.localUri } satisfies ApkUpdateResult
    await logAppUpdateEvent('install', result)
    return result
  } catch (error) {
    if (!handedOff && (options.signal?.aborted || error instanceof ApkUpdateCancelledError)) {
      await discardPreparedApk(prepared)
      return { status: 'cancelled', message: st('updates.cancelled'), release }
    }
    await discardPreparedApk(prepared)
    const reason = getUpdateReason(error) ?? 'installer_failed'
    if (handedOff) await discardDownloadedApk(prepared.localUri)
    const result = { status: 'error', reason, message: reason === 'installer_failed'
      ? st('updates.installerFailed', { error: formatError(error) }) : formatUpdateErrorMessage(reason, error), release } satisfies ApkUpdateResult
    await logAppUpdateEvent('install', result, error)
    return result
  } finally { installInProgress = false }
}

// Compatibility orchestration only. The GitHub transport lives in platform/native;
// delete this bridge when the update use case moves behind a Settings-owned port.
async function fetchLatestRelease(tag: GithubTagVersionSnapshot, options?: GithubReleaseChannelRequestOptions): Promise<ApkReleaseInfo | null> {
  const taggedRelease = await fetchGithubTaggedAndroidReleaseSnapshot(tag, options)
  return normalizeGithubTaggedRelease(taggedRelease, getSupportedCpuArchitectures())
}

function normalizeGithubTaggedRelease(
  taggedRelease: GithubTaggedAndroidReleaseSnapshot,
  supportedCpuArchitectures: readonly string[],
): ApkReleaseInfo | null {
  if (!taggedRelease.assets.length) return null

  const manifest = parseApkUpdateManifest(taggedRelease.manifest)
  const manifestVersion = normalizeVersion(manifest.versionName)
  const taggedVersion = normalizeVersion(taggedRelease.tag.versionName)
  if (manifestVersion !== taggedVersion) {
    throw createUpdateError('manifest_invalid', `Tagged app version ${taggedVersion} does not match update manifest ${manifestVersion}`)
  }
  if (manifest.versionCode !== taggedRelease.tag.versionCode) {
    throw createUpdateError(
      'manifest_invalid',
      `Tagged app versionCode ${taggedRelease.tag.versionCode} does not match update manifest ${manifest.versionCode}`,
    )
  }

  const releaseAssets = new Map(
    taggedRelease.assets
      .map((asset) => {
        const url = safeHttpUrl(asset.url)
        return url ? [asset.name, url] as const : null
      })
      .filter((asset): asset is readonly [string, string] => Boolean(asset)),
  )
  const installableAssets = manifest.assets.flatMap((asset) => {
    const releaseUrl = releaseAssets.get(asset.name)
    return releaseUrl ? [{ ...asset, url: releaseUrl }] : []
  })
  const asset = selectApkAsset(installableAssets, supportedCpuArchitectures)
  if (!asset) return null

  return {
    version: taggedVersion,
    versionCode: taggedRelease.tag.versionCode,
    tagName: taggedRelease.tag.tagName,
    name: taggedRelease.tag.name,
    htmlUrl: taggedRelease.tag.htmlUrl,
    apkUrl: asset.url,
    apkName: asset.name,
    publishedAt: manifest.publishedAt ?? taggedRelease.tag.publishedAt,
    sha256: asset.sha256,
    sizeBytes: asset.sizeBytes,
    abi: asset.abi,
    variant: asset.variant,
  }
}

function normalizeApkUpdateManifest(payload: unknown, supportedCpuArchitectures: readonly string[]): ApkReleaseInfo | null {
  const manifest = parseApkUpdateManifest(payload)
  const asset = selectApkAsset(manifest.assets, supportedCpuArchitectures)
  if (!asset) return null
  return {
    version: normalizeVersion(manifest.versionName),
    versionCode: manifest.versionCode,
    tagName: `v${normalizeVersion(manifest.versionName)}`,
    name: `IsleMind ${normalizeVersion(manifest.versionName)}`,
    htmlUrl: manifest.releaseUrl,
    apkUrl: asset.url,
    apkName: asset.name,
    publishedAt: manifest.publishedAt,
    sha256: asset.sha256,
    sizeBytes: asset.sizeBytes,
    abi: asset.abi,
    variant: asset.variant,
  }
}

function parseApkUpdateManifest(payload: unknown): ApkUpdateManifest {
  const record = asRecord(payload)
  if (record.status === 'quarantined' || record.status === 'revoked') {
    throw createUpdateError('manifest_invalid', 'APK release is quarantined or revoked')
  }
  const versionName = readRequiredString(record, 'versionName')
  const releaseUrl = readRequiredWebUrl(record, 'releaseUrl')
  const versionCode = readRequiredPositiveInteger(record, 'versionCode')
  const publishedAt = typeof record.publishedAt === 'string' ? record.publishedAt : null
  if (!Array.isArray(record.assets)) {
    throw createUpdateError('manifest_invalid', 'assets must be an array')
  }
  const assets = record.assets.map((asset) => parseManifestAsset(asset))
  if (record.status === 'prerelease-qualification') {
    if (assets.length > 0 || publishedAt !== null) {
      throw createUpdateError('manifest_invalid', 'qualification metadata must not advertise published APK assets')
    }
  } else if (assets.length === 0) {
    throw createUpdateError('manifest_invalid', 'assets must include at least one APK')
  }
  return { versionName, versionCode, publishedAt, releaseUrl, assets }
}

function parseManifestAsset(payload: unknown): ApkManifestAsset {
  const record = asRecord(payload)
  const abi = readRequiredString(record, 'abi')
  const variant = readVariant(record.variant)
  const url = readRequiredWebUrl(record, 'url')
  const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : apkNameFromUrl(url)
  const sha256 = readRequiredSha256(record, 'sha256')
  const sizeBytes = readRequiredPositiveInteger(record, 'sizeBytes')
  return { abi, variant, name, url, sha256, sizeBytes }
}

function selectApkAsset(assets: readonly ApkManifestAsset[], supportedCpuArchitectures: readonly string[]): ApkManifestAsset | null {
  const candidates = assets.filter((asset) => asset.url && asset.name)
  if (!candidates.length) return null

  const preferredAbis = normalizeSupportedAbis(supportedCpuArchitectures)
  const preferredVariant: ApkAssetVariant = 'no-model'
  for (const abi of preferredAbis) {
    const match = candidates.find((asset) => asset.abi === abi && asset.variant === preferredVariant)
    if (match) return match
  }

  const supportsUniversal64 = preferredAbis.some(abi => abi === 'arm64-v8a' || abi === 'x86_64')
  const universalNoModel = supportsUniversal64 && candidates.find((asset) => asset.abi === 'universal-64' && asset.variant === preferredVariant)
  if (universalNoModel) return universalNoModel

  for (const abi of preferredAbis) {
    const match = candidates.find((asset) => asset.abi === abi)
    if (match) return match
  }

  const universal = supportsUniversal64 && candidates.find((asset) => asset.abi === 'universal-64')
  if (universal) return universal

  return null
}

function normalizeSupportedAbis(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => String(value).trim()).filter(Boolean))]
}

function getSupportedCpuArchitectures(): string[] {
  let architectures: string[] | null | undefined
  try {
    architectures = (require('expo-device') as { supportedCpuArchitectures?: string[] | null }).supportedCpuArchitectures
  } catch {
    architectures = null
  }
  return Array.isArray(architectures) ? normalizeSupportedAbis(architectures.map((item) => String(item))) : []
}

function compareReleaseToSnapshot(release: Pick<ApkReleaseInfo, 'version' | 'versionCode'>, snapshot: VersionSnapshot): number {
  const releaseCode = readOptionalPositiveInteger(release.versionCode)
  const currentCode = readOptionalPositiveInteger(Number.parseInt(snapshot.buildVersion, 10))
  if (releaseCode != null && currentCode != null) return releaseCode - currentCode
  return compareVersions(normalizeVersion(release.version), normalizeVersion(snapshot.appVersion))
}

async function verifyDownloadedApk(release: ApkReleaseInfo, uri: string, signal?: AbortSignal): Promise<ApkUpdateResult | null> {
  assertInstallActive(signal)
  const info = await FileSystem.getInfoAsync(uri)
  assertInstallActive(signal)
  if (!info.exists) {
    await discardDownloadedApk(uri)
    return {
      status: 'error',
      reason: 'checksum_mismatch',
      message: st('updates.downloadedFileMissing'),
      release,
    }
  }

  if (release.sizeBytes != null && info.size !== release.sizeBytes) {
    await discardDownloadedApk(uri)
    return {
      status: 'error',
      reason: 'checksum_mismatch',
      message: st('updates.apkSizeMismatch', {
        expected: formatApkSizeBytes(release.sizeBytes),
        actual: formatApkSizeBytes(info.size),
      }),
      release,
    }
  }

  if (release.sha256) {
    const actualSha256 = await localModelFileIntegrityPort.sha256File(uri, signal)
    assertInstallActive(signal)
    if (actualSha256.toLowerCase() !== release.sha256.toLowerCase()) {
      await discardDownloadedApk(uri)
      return {
        status: 'error',
        reason: 'checksum_mismatch',
        message: st('updates.checksumMismatch'),
        release,
      }
    }
  }

  return null
}

async function downloadApkWithProgress(
  apkUrl: string,
  localUri: string,
  release: ApkReleaseInfo,
  options: ApkInstallOptions
): Promise<FileSystem.FileSystemDownloadResult> {
  assertInstallActive(options.signal)
  if (typeof FileSystem.createDownloadResumable === 'function') {
    let acceptingProgress = true
    let lastProgressAt = -Infinity
    let lastBytes = -1
    let lastExpected: number | undefined
    const download = FileSystem.createDownloadResumable(apkUrl, localUri, {}, (progress) => {
      if (!acceptingProgress || options.signal?.aborted) return
      const bytesWritten = Math.max(0, progress.totalBytesWritten)
      const bytesExpected = progress.totalBytesExpectedToWrite > 0 ? progress.totalBytesExpectedToWrite : release.sizeBytes
      if (bytesWritten === lastBytes && bytesExpected === lastExpected) return
      const now = globalThis.performance.now()
      if (now - lastProgressAt < APK_PROGRESS_INTERVAL_MS && !(bytesExpected && bytesWritten >= bytesExpected)) return
      lastProgressAt = now
      lastBytes = bytesWritten
      lastExpected = bytesExpected
      options.onProgress?.({
        stage: 'downloading',
        release,
        localUri,
        bytesWritten,
        bytesExpected,
        percent: bytesExpected ? Math.min(100, Math.max(0, Math.round((bytesWritten / bytesExpected) * 100))) : undefined,
      })
    })
    let cancellation: Promise<void> | undefined
    const cancel = () => { cancellation ??= download.cancelAsync().catch(() => undefined) }
    assertInstallActive(options.signal)
    const pending = download.downloadAsync()
    options.signal?.addEventListener('abort', cancel, { once: true })
    if (options.signal?.aborted) cancel()
    try {
      const result = await pending
      assertInstallActive(options.signal)
      // Expo returns undefined for a cancelled task; never silently redownload it.
      if (!result) throw new ApkUpdateCancelledError('Native APK download cancelled')
      return result
    } finally {
      acceptingProgress = false
      options.signal?.removeEventListener('abort', cancel)
      // Also release Expo's progress subscription after success or failure.
      cancel()
      await cancellation
    }
  }
  const result = await FileSystem.downloadAsync(apkUrl, localUri)
  assertInstallActive(options.signal)
  if (result.status >= 200 && result.status < 300 && release.sizeBytes != null) {
    options.onProgress?.({
      stage: 'downloading',
      release,
      localUri,
      bytesWritten: release.sizeBytes,
      bytesExpected: release.sizeBytes,
      percent: 100,
    })
  }
  return result
}

function createUpdateError(reason: ApkUpdateReason, message: string): ApkUpdateError {
  return new ApkUpdateError(reason, message)
}

function getUpdateReason(error: unknown): ApkUpdateReason | undefined {
  if (error instanceof GithubReleaseChannelError) return error.reason
  return error instanceof ApkUpdateError ? error.reason : undefined
}

function formatUpdateErrorMessage(reason: ApkUpdateReason, error: unknown): string {
  if (reason === 'rate_limited') return st('updates.releaseCheckRateLimited')
  if (reason === 'manifest_invalid') return st('updates.releaseManifestInvalid', { error: formatError(error) })
  if (reason === 'network') return st('updates.releaseCheckNetworkFailed', { error: formatError(error) })
  return st('updates.releaseCheckFailed', { error: formatError(error) })
}

export function formatApkSizeBytes(sizeBytes: number | undefined): string {
  if (sizeBytes == null || !Number.isFinite(sizeBytes) || sizeBytes < 0) return st('updates.unknown')
  if (sizeBytes >= 1024 * 1024) return `${(sizeBytes / 1024 / 1024).toFixed(1)} MB`
  if (sizeBytes >= 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  return `${sizeBytes} B`
}

export function normalizeApkUpdateManifestForTest(payload: unknown, supportedCpuArchitectures: readonly string[] = []): ApkReleaseInfo | null {
  return normalizeApkUpdateManifest(payload, supportedCpuArchitectures)
}

export function selectApkAssetForTest(assets: readonly ApkManifestAsset[], supportedCpuArchitectures: readonly string[] = []): ApkManifestAsset | null {
  return selectApkAsset(assets, supportedCpuArchitectures)
}

export function compareReleaseToSnapshotForTest(release: ApkReleaseInfo, snapshot: VersionSnapshot): number {
  return compareReleaseToSnapshot(release, snapshot)
}

function normalizeVersion(version: string): string {
  return parseAppVersion(version)?.version ?? '0.0.0'
}

function compareVersions(a: string, b: string): number {
  return compareAppVersions(a, b)
}

function asRecord(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw createUpdateError('manifest_invalid', 'payload must be an object')
  }
  return payload as Record<string, unknown>
}

function readRequiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw createUpdateError('manifest_invalid', `${key} must be a non-empty string`)
  }
  return value.trim()
}

function readRequiredWebUrl(record: Record<string, unknown>, key: string): string {
  const value = readRequiredString(record, key)
  const url = safeHttpUrl(value)
  if (!url) {
    throw createUpdateError('manifest_invalid', `${key} must be an explicit HTTP(S) URL`)
  }
  return url
}

function readOptionalPositiveInteger(value: unknown): number | undefined {
  if (value == null || value === '') return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined
  return value
}

function readRequiredPositiveInteger(record: Record<string, unknown>, key: string): number {
  const value = readOptionalPositiveInteger(record[key])
  if (value == null) {
    throw createUpdateError('manifest_invalid', `${key} must be a positive integer`)
  }
  return value
}

function readOptionalSha256(value: unknown): string | undefined {
  if (value == null || value === '') return undefined
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value.trim())) {
    throw createUpdateError('manifest_invalid', 'sha256 must be a 64-character hex string')
  }
  return value.trim().toLowerCase()
}

function readRequiredSha256(record: Record<string, unknown>, key: string): string {
  const value = readOptionalSha256(record[key])
  if (!value) {
    throw createUpdateError('manifest_invalid', `${key} must be a 64-character hex string`)
  }
  return value
}

function readVariant(value: unknown): ApkAssetVariant {
  if (value === 'no-model' || value === 'with-model-small' || value === 'universal') return value
  throw createUpdateError('manifest_invalid', 'variant must be no-model, with-model-small, or universal')
}

function apkNameFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname
    const name = pathname.split('/').filter(Boolean).at(-1)
    return name ? decodeURIComponent(name) : 'IsleMind.apk'
  } catch {
    return 'IsleMind.apk'
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function logAppUpdateEvent(phase: 'check' | 'install', result: ApkUpdateResult, error?: unknown): Promise<void> {
  try {
    const options = await readStoredRuntimeLogOptions()
    await appendRuntimeLog('app.update', {
      phase,
      status: result.status,
      reason: result.reason,
      message: result.message,
      release: summarizeReleaseForLog(result.release),
      localUri: result.localUri,
      errorName: error instanceof Error ? error.name : undefined,
      errorText: error instanceof Error ? error.message : undefined,
    }, options)
  } catch {
    // Optional diagnostics must not turn a verified download/installer handoff into failure.
  }
}

function summarizeReleaseForLog(release: ApkReleaseInfo | undefined): Record<string, unknown> | undefined {
  if (!release) return undefined
  return {
    version: release.version,
    versionCode: release.versionCode,
    tagName: release.tagName,
    apkName: release.apkName,
    apkUrl: release.apkUrl,
    htmlUrl: release.htmlUrl,
    abi: release.abi,
    variant: release.variant,
    sizeBytes: release.sizeBytes,
  }
}
