import {
  fetchGithubReleaseNotesSnapshot,
  fetchLatestGithubTagVersionSnapshot,
  fetchGithubApkTagVersionCandidates,
  type GithubTagVersionSnapshot,
  type GithubReleaseChannelRequestOptions,
} from './githubReleaseChannel'

const target: GithubTagVersionSnapshot = {
  tagName: 'v1.10.0', versionName: '1.10.0', versionCode: 130, name: 'IsleMind 1.10.0',
  htmlUrl: 'https://github.com/domidoremi/IsleMind/releases/tag/v1.10.0', publishedAt: null,
}
const historyUrl = (page: number) => `https://api.github.com/repos/domidoremi/IsleMind/releases?per_page=100&page=${page}`
const configUrl = (tag: string) => `https://raw.githubusercontent.com/domidoremi/IsleMind/${tag}/app.json`
const config = (version: string, versionCode = 129) => ({ expo: { version, android: { versionCode } } })
const sourceId = (tag: string) => `github:/domidoremi/IsleMind:tag:${tag}`
const release = (tag_name: string, body: string | null, extra: Record<string, unknown> = {}) => ({
  tag_name, body, draft: false, prerelease: false, published_at: '2026-10-27T00:00:00Z', assets: [], ...extra,
})

function response(body: unknown, status = 200): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: (name: string) => name === 'content-length' ? String(new TextEncoder().encode(text).byteLength) : null },
    text: async () => text,
  } as Response
}

function fixtureFetch(fixtures: Record<string, unknown>) {
  return jest.fn(async (url: string | URL | Request) => {
    const key = String(url)
    if (!(key in fixtures)) throw new Error(`Unexpected URL: ${key}`)
    return response(fixtures[key])
  }) as jest.MockedFunction<typeof fetch>
}

afterEach(() => jest.useRealTimers())

it('discovers actual APK releases independently of newer source-only tags and publication order', async () => {
  const fetchImplementation = fixtureFetch({
    [historyUrl(1)]: [
      release('v2.0.0', '- source only'),
      release('v1.10.0', '- uploaded', { assets: [{ name: 'app.apk', state: 'uploaded' }] }),
      release('v0.0.9', '- older tag, newer app', { assets: [{ name: 'app.apk', state: 'uploaded' }] }),
      release('v1.11.0', '- preview', { prerelease: true, assets: [{ name: 'app.apk' }] }),
      release('v1.12.0', '- still uploading', { assets: [{ name: 'app.apk', state: 'starter' }] }),
    ],
    [configUrl('v1.10.0')]: config('1.10.0', 130),
    [configUrl('v0.0.9')]: config('1.11.0', 131),
  })
  const candidates = await fetchGithubApkTagVersionCandidates({ fetchImplementation })
  expect(candidates.map(candidate => [candidate.tagName, candidate.versionName, candidate.versionCode])).toEqual([
    ['v0.0.9', '1.11.0', 131], ['v1.10.0', '1.10.0', 130],
  ])
  expect(fetchImplementation.mock.calls.map(([url]) => String(url))).not.toContain(configUrl('v2.0.0'))
})

function sourceOnlyPage(page: number) {
  return Array.from({ length: 100 }, (_, index) => release(`v2.${page}.${index}`, '- newer source'))
}

it('finds the APK on page four without requesting app metadata for newer source-only pages', async () => {
  const fetchImplementation = fixtureFetch({
    [historyUrl(1)]: sourceOnlyPage(1),
    [historyUrl(2)]: sourceOnlyPage(2),
    [historyUrl(3)]: sourceOnlyPage(3),
    [historyUrl(4)]: [release(target.tagName, '- delivered', { assets: [{ name: 'app.apk', state: 'uploaded' }] })],
    [configUrl(target.tagName)]: config(target.versionName, target.versionCode),
  })
  const candidates = await fetchGithubApkTagVersionCandidates({ fetchImplementation })
  expect(candidates.map(candidate => candidate.tagName)).toEqual([target.tagName])
  expect(fetchImplementation).toHaveBeenCalledTimes(5)
})

it('keeps page-four target notes when earlier source metadata stalls until the history deadline', async () => {
  jest.useFakeTimers()
  const requests: AbortSignal[] = []
  const fetchImplementation = jest.fn(async (url: string | URL | Request, options?: RequestInit) => {
    for (const page of [1, 2, 3]) if (String(url) === historyUrl(page)) return response(sourceOnlyPage(page))
    if (String(url) === historyUrl(4)) return response([release(target.tagName, '- delivered', { id: 90 })])
    if (options?.signal) requests.push(options.signal)
    return new Promise<Response>(() => undefined)
  })
  const pending = fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation, timeoutMs: 50 })
  await jest.advanceTimersByTimeAsync(50)
  expect(await pending).toEqual({
    complete: false,
    entries: [{ sourceId: 'github:/domidoremi/IsleMind:release:90', version: '1.10.0', versionCode: 130, notes: '- delivered' }],
  })
  expect(requests).toHaveLength(4)
  expect(requests.every(signal => signal.aborted)).toBe(true)
  expect(jest.getTimerCount()).toBe(0)
})

it('keeps earlier resolved notes when a later release page stalls', async () => {
  jest.useFakeTimers()
  const fetchImplementation = jest.fn(async (url: string | URL | Request) => {
    if (String(url) === historyUrl(1)) return response(Array.from({ length: 100 }, () => release('v0.0.9', '- earlier')))
    if (String(url) === configUrl('v0.0.9')) return response(config('1.9.0'))
    return new Promise<Response>(() => undefined)
  })
  const pending = fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation, timeoutMs: 50 })
  await jest.advanceTimersByTimeAsync(50)
  expect(await pending).toEqual({
    complete: false,
    entries: [{ sourceId: sourceId('v0.0.9'), version: '1.9.0', versionCode: 129, notes: '- earlier' }],
  })
  expect(jest.getTimerCount()).toBe(0)
})

it('every-release admits published previews but never drafts, unpublished or unsafe tag paths', async () => {
  const fetchImplementation = fixtureFetch({
    [historyUrl(1)]: [
      release('v1.11.0-rc.1', '- Preview', { prerelease: true, published_at: '2026-10-28T00:00:00Z', assets: [{ name: 'app.apk' }] }),
      release('v1.12.0-beta.1', '- Draft', { draft: true, prerelease: true, published_at: '2026-10-28T00:00:00Z', assets: [{ name: 'app.apk' }] }),
      release('v1.13.0-rc.1', '- Unpublished', { prerelease: true, published_at: null, assets: [{ name: 'app.apk' }] }),
      release('../v1.14.0', '- Unsafe', { published_at: '2026-10-28T00:00:00Z', assets: [{ name: 'app.apk' }] }),
      release('v1.10.0', '- Stable', { published_at: '2026-10-28T00:00:00Z', assets: [{ name: 'app.apk' }] }),
    ],
    [configUrl('v1.11.0-rc.1')]: config('1.11.0', 131),
    [configUrl('v1.10.0')]: config('1.10.0', 130),
  })
  const candidates = await fetchGithubApkTagVersionCandidates({ channel: 'every-release', fetchImplementation })
  expect(candidates.map((candidate) => candidate.tagName)).toEqual(['v1.11.0-rc.1', 'v1.10.0'])
})

it('fails closed on an incomplete or malformed APK discovery catalog instead of claiming latest', async () => {
  const fetchImplementation = fixtureFetch({ [historyUrl(1)]: [release('v1.10.0', 'notes', { assets: 'invalid' })] })
  await expect(fetchGithubApkTagVersionCandidates({ fetchImplementation })).rejects.toThrow('assets must be an array')
  const oversized = jest.fn(async () => response(Array.from({ length: 101 }, () => release('v1', null))))
  await expect(fetchGithubApkTagVersionCandidates({ fetchImplementation: oversized })).rejects.toThrow('oversized')
  await expect(fetchGithubApkTagVersionCandidates({
    fetchImplementation: fixtureFetch({ [historyUrl(1)]: [null] }),
  })).rejects.toThrow('records must be objects')
})

it('bounds APK catalog pages and cancellation even when a transport ignores AbortSignal', async () => {
  const pages = jest.fn(async () => response(Array.from({ length: 100 }, () => release('v1', null))))
  await expect(fetchGithubApkTagVersionCandidates({ fetchImplementation: pages })).rejects.toThrow('bounded history window')
  expect(pages).toHaveBeenCalledTimes(10)
  const controller = new AbortController()
  const pending = fetchGithubApkTagVersionCandidates({
    fetchImplementation: jest.fn(() => new Promise<Response>(() => undefined)), signal: controller.signal,
  })
  controller.abort()
  await expect(pending).rejects.toThrow()
})

it('keeps source-only notes for a fallback APK without reusing discovery across channels', async () => {
  const assets = [{ name: 'app.apk' }]
  const fetchImplementation = fixtureFetch({
    [historyUrl(1)]: [
      release('v1.11.0', '- newer APK', { assets }),
      release(target.tagName, '- fallback APK', { assets }),
      release('v0.0.9', '- intermediate source'),
      release('v1.9.1-rc.1', '- preview', { prerelease: true }),
      release('v1.9.2', '- draft', { draft: true }),
    ],
    [configUrl('v1.11.0')]: config('1.11.0', 131),
    [configUrl(target.tagName)]: config(target.versionName, target.versionCode),
    [configUrl('v0.0.9')]: config('1.9.0'),
    [configUrl('v1.9.1-rc.1')]: config('1.9.1'),
  })
  const options: GithubReleaseChannelRequestOptions = { channel: 'every-release', fetchImplementation, notesByCandidate: new WeakMap() }
  const [, fallback] = await fetchGithubApkTagVersionCandidates(options)
  const preview = await fetchGithubReleaseNotesSnapshot('1.8.0', fallback, options)
  expect(preview.complete).toBe(true)
  expect(preview.entries.map(entry => entry.notes)).toEqual(['- intermediate source', '- preview', '- fallback APK'])
  expect(fetchImplementation).toHaveBeenCalledTimes(5)

  const stable = await fetchGithubReleaseNotesSnapshot('1.8.0', fallback, { ...options, channel: 'stable' })
  expect(stable.complete).toBe(true)
  expect(stable.entries.map(entry => entry.notes)).toEqual(['- intermediate source', '- fallback APK'])
  expect(fetchImplementation.mock.calls.filter(([url]) => url === historyUrl(1))).toHaveLength(2)
})

it('retains conflicting note snapshots under stable release identities and reuses tagged metadata', async () => {
  const fetchImplementation = fixtureFetch({
    [historyUrl(1)]: [
      release(target.tagName, '- latest', { id: 30 }),
      release('v1.9.0', '- first', { id: 20 }),
      release('v1.9.0', '- revised', { id: 20 }),
      release('v1.9.0', '- first', { id: 20 }),
    ],
    [configUrl('v1.9.0')]: config('1.9.0', 129),
  })
  const result = await fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation })
  expect(result.complete).toBe(false)
  expect(result.entries.map(entry => entry.notes)).toEqual(['- first', '- revised', '- latest'])
  expect(result.entries[0].sourceId).toBe('github:/domidoremi/IsleMind:release:20')
  expect(fetchImplementation.mock.calls.filter(([url]) => String(url) === configUrl('v1.9.0'))).toHaveLength(1)
})

it('reports malformed historical records rather than silently claiming complete notes', async () => {
  const result = await fetchGithubReleaseNotesSnapshot('1.8.0', target, {
    fetchImplementation: fixtureFetch({ [historyUrl(1)]: [release(target.tagName, '- Target'), null, { body: '- No tag' }] }),
  })
  expect(result.complete).toBe(false)
  expect(result.entries.map(entry => entry.notes)).toEqual(['- Target'])
})

it('labels history by immutable app metadata and retains empty release records in the exact range', async () => {
  const fetchImplementation = fixtureFetch({
    [historyUrl(1)]: [
      release(target.tagName, '- latest'),
      release('v0.0.9', '  - intermediate  '),
      release('v1.8.0', '- installed'),
      release('v1.7.0', '- older'),
      release('v1.11.0', '- future'),
      release('v1.9.1', null),
      release('v1.9.2', '  '),
      release('v2.0.0', '- draft', { draft: true }),
      release('v2.1.0', '- preview', { prerelease: true }),
      release('../../main', '- unsafe'),
    ],
    [configUrl('v0.0.9')]: config('1.9.0'),
    [configUrl('v1.8.0')]: config('1.8.0', 128),
    [configUrl('v1.7.0')]: config('1.7.0', 127),
    [configUrl('v1.11.0')]: config('1.11.0', 131),
    [configUrl('v1.9.1')]: config('1.9.1', 129),
    [configUrl('v1.9.2')]: config('1.9.2', 129),
  })
  expect(await fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation })).toEqual({
    complete: true,
    entries: [
      { sourceId: sourceId('v0.0.9'), version: '1.9.0', versionCode: 129, notes: '- intermediate' },
      { sourceId: sourceId('v1.9.1'), version: '1.9.1', versionCode: 129, notes: '' },
      { sourceId: sourceId('v1.9.2'), version: '1.9.2', versionCode: 129, notes: '' },
      { sourceId: sourceId(target.tagName), version: '1.10.0', versionCode: 130, notes: '- latest' },
    ],
  })
  expect(fetchImplementation.mock.calls.map(([url]) => String(url))).toContain(configUrl('v1.9.1'))
  expect(fetchImplementation.mock.calls.map(([url]) => String(url))).not.toContain(configUrl(target.tagName))
})

it('reads subsequent history pages even when an earlier page contains the installed version', async () => {
  const fetchImplementation = fixtureFetch({
    [historyUrl(1)]: [
      release('v1.8.0', '- installed'),
      ...Array.from({ length: 99 }, () => release('v0.0.1', null)),
    ],
    [historyUrl(2)]: [release(target.tagName, 'c'), release('v1.9.0', 'b')],
    [configUrl('v1.8.0')]: config('1.8.0', 128),
    [configUrl('v1.9.0')]: config('1.9.0', 129),
    [configUrl('v0.0.1')]: config('1.0.0', 1),
  })
  const result = await fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation })
  expect(result.complete).toBe(true)
  expect(result.entries.map((entry) => entry.notes)).toEqual(['b', 'c'])
  expect(fetchImplementation).toHaveBeenCalledWith(historyUrl(2), expect.anything())
})

it('recomputes the range after upgrading and deduplicates repeated tags', async () => {
  const fetchImplementation = fixtureFetch({
    [historyUrl(1)]: [release(target.tagName, 'c'), release(target.tagName, 'c'), release('v1.9.0', 'b')],
    [configUrl('v1.9.0')]: config('1.9.0'),
  })
  expect((await fetchGithubReleaseNotesSnapshot('1.9.0', target, { fetchImplementation })).entries).toEqual([
    { sourceId: sourceId(target.tagName), version: '1.10.0', versionCode: 130, notes: 'c' },
  ])
  expect((await fetchGithubReleaseNotesSnapshot('1.10.0', target, { fetchImplementation })).entries).toEqual([])
})

it.each([403, 429, 503])('degrades optional history on HTTP %s without inventing notes', async status => {
  const aborted = jest.fn()
  const cancelBody = jest.fn(async () => undefined)
  const text = jest.fn(async () => '')
  const fetchImplementation = jest.fn(async (_url: string | URL | Request, options?: RequestInit) => {
    options?.signal?.addEventListener('abort', aborted, { once: true })
    return { ...response('', status), body: { cancel: cancelBody }, text } as unknown as Response
  })
  expect(await fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation })).toEqual({
    entries: [], complete: false,
  })
  expect(cancelBody).toHaveBeenCalledTimes(1)
  expect(text).not.toHaveBeenCalled()
  expect(aborted).toHaveBeenCalledTimes(1)
})

it('stops dispatching metadata after rate limiting while keeping in-flight and later target notes', async () => {
  const fetchImplementation = jest.fn(async (url: string | URL | Request) => {
    if (String(url) === historyUrl(1)) return response(sourceOnlyPage(1))
    if (String(url) === historyUrl(2)) return response([release('v1.9.1', '- queued'), release(target.tagName, '- target')])
    if (String(url) === configUrl('v2.1.1')) return response(config('1.9.0'))
    return response('', 429)
  })
  const result = await fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation })
  expect(result.complete).toBe(false)
  expect(result.entries.map(entry => entry.notes)).toEqual(['- newer source', '- target'])
  expect(fetchImplementation.mock.calls.filter(([url]) => String(url).endsWith('/app.json'))).toHaveLength(4)
})

it.each([
  { status: 429, remaining: '0', retry: '15', expected: 120_000 },
  { status: 403, remaining: '0', retry: 'invalid', expected: 120_000 },
  { status: 429, remaining: '8', retry: '', expected: 60_000 },
  { status: 429, remaining: '8', retry: '75', expected: 75_000 },
  { status: 503, remaining: '8', retry: '', expected: undefined },
  { status: 503, remaining: '8', retry: 'Wed, 21 Oct 2026 12:03:00 GMT', expected: 180_000 },
  { status: 429, remaining: '0', retry: '999999', expected: 48 * 3_600_000 },
])('uses server retry timing for HTTP $status with quota $remaining and Retry-After "$retry"', async ({ status, remaining, retry, expected }) => {
  const serverTime = Date.UTC(2026, 9, 21, 12)
  jest.useFakeTimers().setSystemTime(serverTime + 86_400_000)
  const headers = new Headers({ date: new Date(serverTime).toUTCString(),
    'x-ratelimit-remaining': remaining, 'x-ratelimit-reset': String(serverTime / 1000 + 120) })
  if (retry) headers.set('retry-after', retry)
  await expect(fetchGithubApkTagVersionCandidates({
    fetchImplementation: async () => new Response(null, { status, headers }),
  })).rejects.toMatchObject({ reason: status === 503 ? 'network' : 'rate_limited', retryAfterMs: expected })
  expect(jest.getTimerCount()).toBe(0)
})

it('retains available notes when one historical metadata request fails', async () => {
  const fetchImplementation = fixtureFetch({
    [historyUrl(1)]: [release(target.tagName, 'c'), release('v1.9.0', 'b'), release('v1.9.1', '- unknown version')],
    [configUrl('v1.9.0')]: config('1.9.0'),
  })
  const result = await fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation })
  expect(result.complete).toBe(false)
  expect(result.entries.map(entry => entry.notes)).toEqual(['b', 'c'])
})

it.each(['not json', { unexpected: 'record' }])('rejects malformed history %j gracefully', async payload => {
  const fetchImplementation = fixtureFetch({ [historyUrl(1)]: payload })
  expect(await fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation })).toEqual({
    entries: [], complete: false,
  })
})

it('bounds history page count and explicitly reports incomplete history', async () => {
  const fetchImplementation = jest.fn(async (url) => String(url).includes('/app.json')
    ? response(config('1.0.0', 1)) : response(Array.from({ length: 100 }, () => release('v1.0.0', null))))
  expect(await fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation })).toEqual({
    entries: [], complete: false,
  })
  expect(fetchImplementation.mock.calls.filter(([url]) => String(url).includes('/releases?'))).toHaveLength(10)
})

it('does not parse or fetch metadata from a page exceeding the requested item bound', async () => {
  const fetchImplementation = jest.fn(async () => response(Array.from({ length: 101 }, () => release(target.tagName, 'c'))))
  expect(await fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation })).toEqual({
    entries: [], complete: false,
  })
  expect(fetchImplementation).toHaveBeenCalledTimes(1)
})

it('rejects an oversized declared history response before reading its body', async () => {
  const aborted = jest.fn()
  const cancelBody = jest.fn(async () => undefined)
  const text = jest.fn(async () => '[]')
  const fetchImplementation = jest.fn(async (_url: string | URL | Request, options?: RequestInit) => {
    options?.signal?.addEventListener('abort', aborted, { once: true })
    const headers = new Headers({ 'content-length': String(4 * 1024 * 1024 + 1) })
    return { ...response([]), headers, body: { cancel: cancelBody }, text } as unknown as Response
  })
  expect(await fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation })).toEqual({
    entries: [], complete: false,
  })
  expect(cancelBody).toHaveBeenCalledTimes(1)
  expect(text).not.toHaveBeenCalled()
  expect(aborted).toHaveBeenCalledTimes(1)
})

it('keeps the request active until a successful response body has finished reading', async () => {
  const controller = new AbortController()
  let finishBody!: (text: string) => void
  const body = new Promise<string>(resolve => { finishBody = resolve })
  let beginBody!: () => void
  const started = new Promise<void>(resolve => { beginBody = resolve })
  const aborted = jest.fn()
  const fetchImplementation = jest.fn(async (_url: string | URL | Request, options?: RequestInit) => {
    options?.signal?.addEventListener('abort', aborted, { once: true })
    return { ...response([]), text: () => { beginBody(); return body } } as Response
  })
  const pending = fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation, signal: controller.signal })
  try {
    await started
    expect(aborted).not.toHaveBeenCalled()
    finishBody('[]')
    await expect(pending).resolves.toEqual({ entries: [], complete: true })
    expect(aborted).toHaveBeenCalledTimes(1)
    expect(controller.signal.aborted).toBe(false)
  } finally {
    finishBody('[]')
    await pending
  }
})

it('bounds parallel historical metadata requests and sorts notes independently of completion order', async () => {
  let active = 0
  let maxActive = 0
  const waiting: Array<() => void> = []
  const fetchImplementation = jest.fn(async (url: string | URL | Request) => {
    if (String(url) === historyUrl(1)) return response(Array.from({ length: 8 }, (_, index) => release(`v1.9.${index}`, `note ${index}`)))
    const version = String(url).match(/\/v(1\.9\.\d)\/app\.json$/)![1]
    active += 1
    maxActive = Math.max(maxActive, active)
    return new Promise<Response>(resolve => {
      waiting.push(() => { active -= 1; resolve(response(config(version))) })
    })
  })
  const pending = fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation })
  for (let wave = 0; wave < 3; wave += 1) {
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve()
    waiting.splice(0).reverse().forEach(finish => finish())
  }
  const result = await pending
  expect(maxActive).toBe(4)
  expect(active).toBe(0)
  expect(result.complete).toBe(true)
  expect(result.entries.map(entry => entry.notes)).toEqual(Array.from({ length: 8 }, (_, index) => `note ${index}`))
})

it('does not fetch for an already cancelled history request', async () => {
  const controller = new AbortController()
  controller.abort()
  const fetchImplementation = jest.fn()
  expect(await fetchGithubReleaseNotesSnapshot('1.8.0', target, {
    fetchImplementation, signal: controller.signal,
  })).toEqual({ entries: [], complete: false })
  expect(fetchImplementation).not.toHaveBeenCalled()
})

it('settles cancellation even if a fetch implementation ignores AbortSignal', async () => {
  const controller = new AbortController()
  const fetchImplementation = jest.fn(() => new Promise<Response>(() => undefined))
  const pending = fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation, signal: controller.signal })
  controller.abort()
  expect(await pending).toEqual({ entries: [], complete: false })
  expect(fetchImplementation).toHaveBeenCalledTimes(1)
})

it.each(['timeout', 'cancellation'] as const)('cancels a response that arrives after request %s', async trigger => {
  jest.useFakeTimers()
  const controller = new AbortController()
  let resolveResponse!: (value: Response) => void
  const fetchImplementation = jest.fn(() => new Promise<Response>(resolve => { resolveResponse = resolve }))
  const pending = fetchGithubReleaseNotesSnapshot('1.8.0', target, {
    fetchImplementation, signal: trigger === 'cancellation' ? controller.signal : undefined, timeoutMs: 20,
  })
  if (trigger === 'timeout') await jest.advanceTimersByTimeAsync(20)
  else controller.abort()
  expect(await pending).toEqual({ entries: [], complete: false })

  const cancelBody = jest.fn(async () => undefined)
  const readBody = jest.fn(async () => '[]')
  resolveResponse({ ...response([]), body: { cancel: cancelBody }, text: readBody } as unknown as Response)
  await Promise.resolve()
  expect(cancelBody).toHaveBeenCalledTimes(1)
  expect(readBody).not.toHaveBeenCalled()
})

it('bounds a stalled response body, not only response headers', async () => {
  jest.useFakeTimers()
  const fetchImplementation = jest.fn(async () => ({
    ...response([]), text: () => new Promise<string>(() => undefined),
  }) as Response)
  const pending = fetchGithubReleaseNotesSnapshot('1.8.0', target, { fetchImplementation, timeoutMs: 20 })
  await jest.advanceTimersByTimeAsync(20)
  expect(await pending).toEqual({ entries: [], complete: false })
  expect(jest.getTimerCount()).toBe(0)
})

it('keeps numeric stable-tag selection for multi-digit versions', async () => {
  const fetchImplementation = fixtureFetch({
    'https://github.com/domidoremi/IsleMind/tags.atom': `<feed>
      <entry><title>v1.9.0</title></entry><entry><title>v1.10.0</title></entry>
    </feed>`,
    [configUrl(target.tagName)]: config(target.versionName, target.versionCode),
  })
  expect(await fetchLatestGithubTagVersionSnapshot({ fetchImplementation })).toMatchObject({
    tagName: target.tagName, versionName: '1.10.0',
  })
})
