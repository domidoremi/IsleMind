import { XMLParser } from 'fast-xml-parser'
import { compareAppVersions, type AppReleaseNotes } from '@/core/appVersion'
import { selectReleaseNotesRange, type ReleaseNotesBoundary } from '@/core/cumulativeReleaseNotes'

export type GithubReleaseChannelFailureReason = 'network' | 'rate_limited' | 'manifest_invalid'

export interface GithubTagVersionSnapshot {
  tagName: string
  versionName: string
  versionCode: number
  name: string
  htmlUrl: string
  publishedAt: string | null
}

export interface GithubReleaseAssetSnapshot {
  name: string
  url: string
}

export interface GithubTaggedAndroidReleaseSnapshot {
  tag: GithubTagVersionSnapshot
  manifest: unknown
  assets: GithubReleaseAssetSnapshot[]
}

export interface GithubReleaseNotesSnapshot {
  entries: AppReleaseNotes[]
  complete: boolean
}

interface ReleaseNotesCatalog {
  channel: 'stable' | 'every-release'
  records: { id: unknown; tag_name: string; body: unknown }[]
  versions: ReadonlyMap<string, GithubTagVersionSnapshot>
}

export interface GithubReleaseChannelRequestOptions {
  channel?: 'stable' | 'every-release'
  fetchImplementation?: typeof fetch
  signal?: AbortSignal
  timeoutMs?: number
  /** Shared only by discovery and notes within one APK check. */
  notesByCandidate?: WeakMap<GithubTagVersionSnapshot, ReleaseNotesCatalog>
}

export const GITHUB_TAGS_ATOM_URL = 'https://github.com/domidoremi/IsleMind/tags.atom'
export const GITHUB_RELEASE_REQUEST_TIMEOUT_MS = 10_000

const GITHUB_ORIGIN = 'https://github.com'
const RAW_GITHUB_ORIGIN = 'https://raw.githubusercontent.com'
const REPOSITORY_PATH = '/domidoremi/IsleMind'
const ATOM_RESPONSE_LIMIT_BYTES = 512 * 1024
const APP_CONFIG_RESPONSE_LIMIT_BYTES = 128 * 1024
const UPDATE_MANIFEST_RESPONSE_LIMIT_BYTES = 2 * 1024 * 1024
const RELEASE_ASSETS_RESPONSE_LIMIT_BYTES = 2 * 1024 * 1024
const RELEASE_NOTES_RESPONSE_LIMIT_BYTES = 4 * 1024 * 1024
const RELEASE_NOTES_PAGE_SIZE = 100
const RELEASE_NOTES_MAX_PAGES = 10
const RELEASE_NOTES_METADATA_CONCURRENCY = 4
const RELEASE_NOTES_TOTAL_TIMEOUT_MS = 15_000

const atomParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  processEntities: false,
  trimValues: true,
})

const githubHtmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  processEntities: false,
  trimValues: true,
  unpairedTags: [
    'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
    'param', 'source', 'track', 'wbr',
  ],
})

export class GithubReleaseChannelError extends Error {
  constructor(readonly reason: GithubReleaseChannelFailureReason, message: string, readonly retryAfterMs?: number) {
    super(message)
    this.name = 'GithubReleaseChannelError'
  }
}

export async function fetchLatestGithubTagVersionSnapshot(
  options: GithubReleaseChannelRequestOptions = {},
): Promise<GithubTagVersionSnapshot> {
  const atomText = await requestBoundedText(
    GITHUB_TAGS_ATOM_URL,
    'application/atom+xml, application/xml;q=0.9, text/xml;q=0.8',
    ATOM_RESPONSE_LIMIT_BYTES,
    options,
  )
  const entry = selectLatestStableTagEntry(parseAtomEntries(atomText))
  const appConfigUrl = `${RAW_GITHUB_ORIGIN}${REPOSITORY_PATH}/${entry.tagName}/app.json`
  const appConfig = await requestBoundedJson(
    appConfigUrl,
    APP_CONFIG_RESPONSE_LIMIT_BYTES,
    options,
  )
  const version = parseTaggedAppVersion(appConfig)

  return {
    tagName: entry.tagName,
    versionName: version.versionName,
    versionCode: version.versionCode,
    name: `IsleMind ${version.versionName}`,
    htmlUrl: `${GITHUB_ORIGIN}${REPOSITORY_PATH}/releases/tag/${entry.tagName}`,
    publishedAt: entry.updatedAt,
  }
}

export async function fetchGithubTaggedAndroidReleaseSnapshot(
  tag: GithubTagVersionSnapshot,
  options: GithubReleaseChannelRequestOptions = {},
): Promise<GithubTaggedAndroidReleaseSnapshot> {
  if (!isEligibleReleaseTag(tag.tagName, options.channel)) throw invalidChannelPayload('Invalid release tag for this channel.')
  const manifestUrl = `${RAW_GITHUB_ORIGIN}${REPOSITORY_PATH}/${tag.tagName}/updates/android.json`
  const assetsUrl = `${GITHUB_ORIGIN}${REPOSITORY_PATH}/releases/expanded_assets/${tag.tagName}`
  const assetsHtml = await requestBoundedText(
    assetsUrl,
    'text/html, application/xhtml+xml;q=0.9',
    RELEASE_ASSETS_RESPONSE_LIMIT_BYTES,
    options,
  )
  const assets = parseReleaseAssetLinks(assetsHtml, tag.tagName)
  if (!assets.length) {
    return { tag, manifest: null, assets }
  }

  const manifest = await requestBoundedJson(manifestUrl, UPDATE_MANIFEST_RESPONSE_LIMIT_BYTES, options)

  return {
    tag,
    manifest,
    assets,
  }
}

/** Source-only tags are not APK releases. Discovery still cannot bypass tagged manifest qualification. */
export async function fetchGithubApkTagVersionCandidates(
  options: GithubReleaseChannelRequestOptions = {},
): Promise<GithubTagVersionSnapshot[]> {
  if (options.signal?.aborted) throw new GithubReleaseChannelError('network', 'APK catalog request cancelled.')
  const controller = new AbortController()
  const abortFromParent = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', abortFromParent, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('APK release catalog timed out.')),
    options.timeoutMs === undefined ? RELEASE_NOTES_TOTAL_TIMEOUT_MS : normalizeTimeout(options.timeoutMs))
  const requestOptions = { ...options, signal: controller.signal }
  const records = new Map<string, { tagName: string; name: string; publishedAt: string | null }>()
  const candidates: GithubTagVersionSnapshot[] = []
  const noteRecords: ReleaseNotesCatalog['records'] = []
  try {
    for (let page = 1; page <= RELEASE_NOTES_MAX_PAGES; page += 1) {
      const payload = await readGithubReleasePage(page, requestOptions)
      for (const record of payload) {
        if (!isRecord(record)) throw invalidChannelPayload('GitHub release records must be objects.')
        if (record.draft !== false || typeof record.prerelease !== 'boolean'
          || (record.prerelease && options.channel !== 'every-release')
          || !Number.isFinite(Date.parse(readOptionalText(record.published_at) ?? ''))) continue
        const tagName = readOptionalText(record.tag_name)
        if (!tagName) throw invalidChannelPayload('GitHub release tags must be nonempty strings.')
        if (!isEligibleReleaseTag(tagName, options.channel)) continue
        // Preserve source-only changes too, without retaining entire asset and author payloads.
        if (options.notesByCandidate) noteRecords.push({ id: record.id, tag_name: tagName, body: record.body })
        if (!Array.isArray(record.assets)) throw invalidChannelPayload('GitHub release assets must be an array.')
        if (record.assets.some((asset) => !isRecord(asset) || typeof asset.name !== 'string' || !asset.name.trim())) {
          throw invalidChannelPayload('GitHub release assets must have valid names.')
        }
        const hasApk = record.assets.some((asset) => isRecord(asset)
          && typeof asset.name === 'string' && /\.apk$/i.test(asset.name)
          && (asset.state === undefined || asset.state === 'uploaded'))
        if (!hasApk || records.has(tagName)) continue
        records.set(tagName, { tagName, name: readOptionalText(record.name) ?? tagName,
          publishedAt: readOptionalText(record.published_at) ?? null })
      }
      if (payload.length < RELEASE_NOTES_PAGE_SIZE) break
      if (page === RELEASE_NOTES_MAX_PAGES) throw new GithubReleaseChannelError('network', 'APK release catalog exceeded the bounded history window.')
    }
    const releases = [...records.values()]
    let nextIndex = 0
    await Promise.all(Array.from({ length: Math.min(RELEASE_NOTES_METADATA_CONCURRENCY, releases.length) }, async () => {
      while (nextIndex < releases.length) {
        const record = releases[nextIndex++]
        const version = parseTaggedAppVersion(await requestBoundedJson(
          `${RAW_GITHUB_ORIGIN}${REPOSITORY_PATH}/${record.tagName}/app.json`,
          APP_CONFIG_RESPONSE_LIMIT_BYTES,
          requestOptions,
        ))
        candidates.push({ ...record, ...version, htmlUrl: `${GITHUB_ORIGIN}${REPOSITORY_PATH}/releases/tag/${record.tagName}` })
      }
    }))
    if (options.notesByCandidate) {
      const catalog: ReleaseNotesCatalog = {
        channel: options.channel ?? 'stable', records: noteRecords,
        versions: new Map(candidates.map(candidate => [candidate.tagName, candidate])),
      }
      for (const candidate of candidates) options.notesByCandidate.set(candidate, catalog)
    }
    return candidates.sort((a, b) => b.versionCode - a.versionCode
      || compareAppVersions(b.versionName, a.versionName) || a.tagName.localeCompare(b.tagName))
  } finally {
    controller.abort()
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abortFromParent)
  }
}

/** Notes are optional: API limits or missing history must never invalidate a verified APK. */
export async function fetchGithubReleaseNotesSnapshot(
  installedVersion: string | ReleaseNotesBoundary,
  target: GithubTagVersionSnapshot,
  options: GithubReleaseChannelRequestOptions = {},
): Promise<GithubReleaseNotesSnapshot> {
  const entries: AppReleaseNotes[] = []
  const seenSources = new Map<string, Set<string>>()
  const metadata = new Map<string, Promise<ReturnType<typeof parseTaggedAppVersion>>>()
  let metadataWork = Promise.resolve()
  let metadataRateLimited = false
  const installed = typeof installedVersion === 'string' ? { version: installedVersion } : installedVersion
  const targetBoundary = { version: target.versionName, versionCode: target.versionCode }
  const discovered = options.notesByCandidate?.get(target)
  const catalog = discovered?.channel === (options.channel ?? 'stable') ? discovered : undefined
  const controller = new AbortController()
  const abortFromParent = () => controller.abort(options.signal?.reason)
  if (options.signal?.aborted) return { entries, complete: false }
  options.signal?.addEventListener('abort', abortFromParent, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('Release notes history timed out.')),
    options.timeoutMs === undefined ? RELEASE_NOTES_TOTAL_TIMEOUT_MS : normalizeTimeout(options.timeoutMs))
  const requestOptions = { ...options, signal: controller.signal }
  let complete = true
  try {
    for (let page = 1; page <= RELEASE_NOTES_MAX_PAGES; page += 1) {
      if (controller.signal.aborted) { complete = false; break }
      const payload = catalog?.records ?? await readGithubReleasePage(page, requestOptions).catch(() => null)
      if (!payload) { complete = false; break }
      const releases = payload.flatMap((record) => {
        if (!isRecord(record)) { complete = false; return [] }
        if (record.draft === true || (record.prerelease === true && options.channel !== 'every-release')) return []
        const tagName = readOptionalText(record.tag_name)
        if (!tagName) { complete = false; return [] }
        const notes = readOptionalText(record.body) ?? ''
        if (record.body !== undefined && record.body !== null && typeof record.body !== 'string') complete = false
        if (!isEligibleReleaseTag(tagName, options.channel)) return []
        const sourceId = typeof record.id === 'number' && Number.isSafeInteger(record.id) && record.id > 0
          ? `github:${REPOSITORY_PATH}:release:${record.id}` : `github:${REPOSITORY_PATH}:tag:${tagName}`
        const snapshots = seenSources.get(sourceId) ?? new Set<string>()
        const snapshotId = JSON.stringify([tagName, notes])
        if (snapshots.has(snapshotId)) return []
        if (snapshots.size) complete = false
        snapshots.add(snapshotId)
        seenSources.set(sourceId, snapshots)
        // Keep notes for already resolved tags even if other metadata lookups time out.
        const known = tagName === target.tagName ? target : catalog?.versions.get(tagName)
        if (known) {
          entries.push({ sourceId, version: known.versionName, versionCode: known.versionCode, notes })
          return []
        }
        return [{ tagName, notes, sourceId }]
      })
      // Keep paging while older batches resolve, but run only one bounded metadata batch at a time.
      metadataWork = metadataWork.then(() => loadMetadata(releases))
      // GitHub release order is chronological, not semantic. Do not stop at an older-looking tag.
      if (catalog || payload.length < RELEASE_NOTES_PAGE_SIZE) break
      if (page === RELEASE_NOTES_MAX_PAGES) complete = false
    }
    await metadataWork
    if (controller.signal.aborted) complete = false
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abortFromParent)
  }
  return { entries: selectReleaseNotesRange(installed, targetBoundary, entries), complete }

  async function loadMetadata(releases: { tagName: string; notes: string; sourceId: string }[]): Promise<void> {
    let nextIndex = 0
    await Promise.all(Array.from({ length: Math.min(RELEASE_NOTES_METADATA_CONCURRENCY, releases.length) }, async () => {
      while (nextIndex < releases.length && !controller.signal.aborted && !metadataRateLimited) {
        const { tagName, sourceId, notes } = releases[nextIndex++]
        try {
          // Legacy tags may differ from the app's versionName; label notes using tagged app metadata.
          let versionPromise = metadata.get(tagName)
          if (!versionPromise) {
            versionPromise = requestBoundedJson(
              `${RAW_GITHUB_ORIGIN}${REPOSITORY_PATH}/${tagName}/app.json`,
              APP_CONFIG_RESPONSE_LIMIT_BYTES,
              requestOptions,
            ).then(parseTaggedAppVersion)
            metadata.set(tagName, versionPromise)
          }
          const version = await versionPromise
          entries.push({ sourceId, version: version.versionName, versionCode: version.versionCode, notes })
        } catch (error) {
          complete = false
          if (error instanceof GithubReleaseChannelError && error.reason === 'rate_limited') metadataRateLimited = true
        }
      }
    }))
  }
}

async function readGithubReleasePage(page: number, options: GithubReleaseChannelRequestOptions): Promise<unknown[]> {
  const payload = await requestBoundedJson(
    `https://api.github.com/repos${REPOSITORY_PATH}/releases?per_page=${RELEASE_NOTES_PAGE_SIZE}&page=${page}`,
    RELEASE_NOTES_RESPONSE_LIMIT_BYTES,
    options,
  )
  if (!Array.isArray(payload)) throw invalidChannelPayload('GitHub release history must be an array.')
  if (payload.length > RELEASE_NOTES_PAGE_SIZE) throw invalidChannelPayload('GitHub release history page is oversized.')
  return payload
}

interface StableTagEntry {
  tagName: string
  version: readonly [number, number, number]
  updatedAt: string | null
}

function parseAtomEntries(atomText: string): StableTagEntry[] {
  let payload: unknown
  try {
    payload = atomParser.parse(atomText)
  } catch (error) {
    throw invalidChannelPayload(`GitHub tags feed is invalid XML: ${formatError(error)}`)
  }

  const root = isRecord(payload) ? payload : null
  const feed = root && isRecord(root.feed) ? root.feed : null
  const rawEntryValue = feed?.entry
  const rawEntries = Array.isArray(rawEntryValue) ? rawEntryValue : rawEntryValue ? [rawEntryValue] : []
  const entries: StableTagEntry[] = []
  for (const rawEntry of rawEntries) {
    if (!isRecord(rawEntry)) continue
    const tagName = readTagName(rawEntry)
    if (!tagName) continue
    const version = parseStableTagVersion(tagName)
    if (!version) continue
    entries.push({
      tagName,
      version,
      updatedAt: readOptionalText(rawEntry.updated),
    })
  }
  if (!entries.length) {
    throw invalidChannelPayload('GitHub tags feed did not contain a stable semantic-version tag.')
  }
  return entries
}

function selectLatestStableTagEntry(entries: readonly StableTagEntry[]): StableTagEntry {
  return [...entries].sort((left, right) => {
    for (let index = 0; index < left.version.length; index += 1) {
      const difference = right.version[index] - left.version[index]
      if (difference !== 0) return difference
    }
    return right.tagName.localeCompare(left.tagName)
  })[0]
}

function readTagName(entry: Record<string, unknown>): string | null {
  const links = Array.isArray(entry.link) ? entry.link : entry.link ? [entry.link] : []
  for (const link of links) {
    if (!isRecord(link)) continue
    const href = readOptionalText(link['@_href'])
    const tagName = href ? tagNameFromReleaseUrl(href) : null
    if (tagName) return tagName
  }

  const id = readOptionalText(entry.id)
  if (id) {
    const tagName = decodePathSegment(id.split('/').filter(Boolean).at(-1) ?? '')
    if (tagName && parseStableTagVersion(tagName)) return tagName
  }

  const title = readOptionalText(entry.title)
  const titleMatch = title?.match(/(?:^|\s)(v?\d+\.\d+\.\d+)(?:\s|$)/i)
  return titleMatch && parseStableTagVersion(titleMatch[1]) ? titleMatch[1] : null
}

function tagNameFromReleaseUrl(value: string): string | null {
  try {
    const url = new URL(value)
    if (!isExpectedGithubUrl(url)) return null
    const prefix = `${REPOSITORY_PATH}/releases/tag/`
    if (!url.pathname.startsWith(prefix)) return null
    const tagName = decodePathSegment(url.pathname.slice(prefix.length))
    return tagName && parseStableTagVersion(tagName) ? tagName : null
  } catch {
    return null
  }
}

function parseTaggedAppVersion(payload: unknown): { versionName: string; versionCode: number } {
  const root = requireRecord(payload, 'Tagged app.json payload')
  const expo = requireRecord(root.expo, 'Tagged app.json expo configuration')
  const android = requireRecord(expo.android, 'Tagged app.json Android configuration')
  const versionName = readOptionalText(expo.version)
  const versionCode = android.versionCode
  if (!versionName || !/^\d+\.\d+\.\d+$/.test(versionName)) {
    throw invalidChannelPayload('Tagged app.json expo.version must be a stable semantic version.')
  }
  if (typeof versionCode !== 'number' || !Number.isSafeInteger(versionCode) || versionCode <= 0) {
    throw invalidChannelPayload('Tagged app.json expo.android.versionCode must be a positive integer.')
  }
  return { versionName, versionCode }
}

function parseReleaseAssetLinks(html: string, tagName: string): GithubReleaseAssetSnapshot[] {
  let payload: unknown
  try {
    payload = githubHtmlParser.parse(html)
  } catch (error) {
    throw invalidChannelPayload(`GitHub release asset page is invalid HTML: ${formatError(error)}`)
  }

  const hrefs: string[] = []
  collectHrefAttributes(payload, hrefs)
  const expectedPrefix = `${REPOSITORY_PATH}/releases/download/${tagName}/`
  const assets = new Map<string, GithubReleaseAssetSnapshot>()
  for (const href of hrefs) {
    try {
      const url = new URL(href, GITHUB_ORIGIN)
      if (!isExpectedGithubUrl(url) || !url.pathname.startsWith(expectedPrefix)) continue
      const encodedName = url.pathname.slice(expectedPrefix.length)
      if (!encodedName || encodedName.includes('/')) continue
      const name = decodePathSegment(encodedName)
      if (!name?.toLowerCase().endsWith('.apk')) continue
      url.search = ''
      url.hash = ''
      assets.set(name, { name, url: url.href })
    } catch {
      continue
    }
  }
  return [...assets.values()]
}

function collectHrefAttributes(payload: unknown, hrefs: string[]): void {
  if (Array.isArray(payload)) {
    for (const item of payload) collectHrefAttributes(item, hrefs)
    return
  }
  if (!isRecord(payload)) return
  const href = readOptionalText(payload['@_href'])
  if (href) hrefs.push(href)
  for (const [key, value] of Object.entries(payload)) {
    if (key.startsWith('@_') || key === '#text') continue
    collectHrefAttributes(value, hrefs)
  }
}

async function requestBoundedJson(
  url: string,
  maxBytes: number,
  options: GithubReleaseChannelRequestOptions,
): Promise<unknown> {
  const text = await requestBoundedText(url, 'application/json', maxBytes, options)
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw invalidChannelPayload(`GitHub tagged JSON is invalid: ${formatError(error)}`)
  }
}

async function requestBoundedText(
  url: string,
  accept: string,
  maxBytes: number,
  options: GithubReleaseChannelRequestOptions,
): Promise<string> {
  if (options.signal?.aborted) throw new GithubReleaseChannelError('network', 'GitHub release channel request was cancelled.')
  const fetchImplementation = options.fetchImplementation ?? fetch
  const timeoutMs = normalizeTimeout(options.timeoutMs)
  const controller = new AbortController()
  let timedOut = false
  let rejectAborted!: (error: Error) => void
  const aborted = new Promise<never>((_, reject) => { rejectAborted = reject })
  const abortFromParent = () => {
    controller.abort(options.signal?.reason)
    rejectAborted(new Error('GitHub release channel request was cancelled.'))
  }
  options.signal?.addEventListener('abort', abortFromParent, { once: true })

  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('GitHub release channel request timed out.'))
      reject(new Error('GitHub release channel request timed out.'))
    }, timeoutMs)
  })

  try {
    const response = await Promise.race([
      fetchImplementation(url, {
        headers: {
          Accept: accept,
          'Cache-Control': 'no-cache',
        },
        signal: controller.signal,
      }).then(arrived => {
        if (controller.signal.aborted) {
          cancelUnreadResponseBody(arrived)
          throw new Error('GitHub release channel request was cancelled.')
        }
        return arrived
      }),
      timeout,
      aborted,
    ])
    if (!response.ok) {
      cancelUnreadResponseBody(response)
      const reason: GithubReleaseChannelFailureReason = response.status === 403 || response.status === 429
        ? 'rate_limited'
        : 'network'
      throw new GithubReleaseChannelError(reason, `GitHub release channel returned HTTP ${response.status}.`,
        readRetryAfterMs(response.headers, reason === 'rate_limited'))
    }
    const declaredLength = Number.parseInt(response.headers?.get?.('content-length') ?? '', 10)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      cancelUnreadResponseBody(response)
      throw invalidChannelPayload(`GitHub release channel response exceeds ${maxBytes} bytes.`)
    }
    const text = await Promise.race([response.text(), timeout, aborted])
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw invalidChannelPayload(`GitHub release channel response exceeds ${maxBytes} bytes.`)
    }
    return text
  } catch (error) {
    if (error instanceof GithubReleaseChannelError) throw error
    const message = timedOut
      ? 'GitHub release channel request timed out.'
      : `GitHub release channel request failed: ${formatError(error)}`
    throw new GithubReleaseChannelError('network', message)
  } finally {
    if (timer) clearTimeout(timer)
    options.signal?.removeEventListener('abort', abortFromParent)
    controller.abort()
  }
}

function cancelUnreadResponseBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined)
}

function readRetryAfterMs(headers: Headers, rateLimited: boolean): number | undefined {
  // Absolute deadlines come from GitHub's clock, which may differ from the device clock.
  const serverDate = Date.parse(headers.get('date') ?? '')
  const now = Number.isFinite(serverDate) ? serverDate : Date.now()
  const retry = headers.get('retry-after')?.trim() ?? ''
  const retryMs = /^[0-9]+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now
  // GitHub also reports a reset time when the current quota is not exhausted.
  const remaining = headers.get('x-ratelimit-remaining')
  const resetMs = remaining === '0' || (rateLimited && remaining === null)
    ? Number(headers.get('x-ratelimit-reset')) * 1000 - now : 0
  const delay = Math.max(Number.isFinite(retryMs) ? retryMs : 0, Number.isFinite(resetMs) ? resetMs : 0)
  if (delay > 0) return Math.min(48 * 3_600_000, delay)
  return rateLimited ? 60_000 : undefined
}

function normalizeTimeout(value: number | undefined): number {
  if (value == null) return GITHUB_RELEASE_REQUEST_TIMEOUT_MS
  if (!Number.isFinite(value)) return GITHUB_RELEASE_REQUEST_TIMEOUT_MS
  return Math.min(60_000, Math.max(1, Math.round(value)))
}

function parseStableTagVersion(tagName: string): readonly [number, number, number] | null {
  const match = tagName.match(/^v?(\d+)\.(\d+)\.(\d+)$/i)
  if (!match) return null
  const version = match.slice(1).map((value) => Number.parseInt(value, 10))
  if (version.some((value) => !Number.isSafeInteger(value) || value < 0)) return null
  return [version[0], version[1], version[2]]
}

function assertStableTagName(tagName: string): void {
  if (!parseStableTagVersion(tagName)) {
    throw invalidChannelPayload('GitHub release tag must be a stable semantic version.')
  }
}

function isEligibleReleaseTag(tagName: string, channel?: 'stable' | 'every-release'): boolean {
  return !!parseStableTagVersion(tagName) || (channel === 'every-release' && tagName.length <= 128
    && /^v?\d+\.\d+\.\d+-[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(tagName))
}

function isExpectedGithubUrl(url: URL): boolean {
  return url.protocol === 'https:' &&
    url.hostname.toLowerCase() === 'github.com' &&
    (url.port === '' || url.port === '443') &&
    !url.username &&
    !url.password
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalidChannelPayload(`${label} must be an object.`)
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readOptionalText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null
  if (isRecord(value) && typeof value['#text'] === 'string') return value['#text'].trim() || null
  return null
}

function decodePathSegment(value: string): string | null {
  try {
    const decoded = decodeURIComponent(value).trim()
    return decoded && !decoded.includes('/') && !decoded.includes('\\') ? decoded : null
  } catch {
    return null
  }
}

function invalidChannelPayload(message: string): GithubReleaseChannelError {
  return new GithubReleaseChannelError('manifest_invalid', message)
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
