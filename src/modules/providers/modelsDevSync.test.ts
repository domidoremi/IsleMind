import { createModelsDevSync, MODELS_DEV_REFRESH_INTERVAL_MS, MODELS_DEV_RETRY_INTERVAL_MS } from './modelsDevSync'
import { createModelsDevCatalogAdapter, MODELS_DEV_TIMEOUT_MS, MODELS_DEV_MAX_RESPONSE_CHARS } from './adapters/modelsDevCatalogAdapter'
import { MODELS_DEV_API_URL, parseModelsDevCatalog } from '@/types/modelsDevCatalog'

const stamp = Date.UTC(2026, 10, 26)
const raw = { openai: { id: 'openai', models: { chat: { id: 'chat', limit: { context: 65536, output: 8192 }, tool_call: true } } } }
function fixture(initial?: unknown) {
  let time = stamp
  let elapsed = 0
  const readCache = jest.fn().mockResolvedValue(initial)
  const writeCache = jest.fn().mockResolvedValue(undefined)
  const publish = jest.fn()
  const fetcher = jest.fn().mockResolvedValue({ ok: true, status: 200,
    headers: { get: () => null }, text: async () => JSON.stringify(raw) })
  const sync = createModelsDevSync({ readCache, writeCache, publish, loadCatalog: createModelsDevCatalogAdapter(fetcher).load,
    now: () => time, elapsedNow: () => elapsed })
  return { sync, readCache, writeCache, publish, fetcher,
    advance: (ms: number) => { time += ms; elapsed += ms }, shiftWall: (ms: number) => { time += ms } }
}
afterEach(() => jest.useRealTimers())

it('hydrates fresh cache without network and shares concurrent refreshes', async () => {
  const saved = parseModelsDevCatalog(raw, stamp - 1000)
  const f = fixture(saved)
  const first = f.sync.refresh()
  expect(f.sync.refresh()).toBe(first)
  expect(await first).toBe('fresh')
  expect(f.readCache).toHaveBeenCalledTimes(1)
  expect(f.publish).toHaveBeenCalledWith(saved)
  expect(f.fetcher).not.toHaveBeenCalled()
  expect(f.sync.nextRefreshDelayMs()).toBe(MODELS_DEV_REFRESH_INTERVAL_MS - 1000)
  f.advance(MODELS_DEV_REFRESH_INTERVAL_MS)
  expect(await f.sync.refresh()).toBe('updated')
  expect(f.fetcher).toHaveBeenCalledTimes(1)
  expect(f.fetcher).toHaveBeenCalledWith(MODELS_DEV_API_URL, {
    method: 'GET', credentials: 'omit', headers: { Accept: 'application/json' }, signal: expect.any(AbortSignal),
  })
  expect(f.fetcher.mock.calls[0][1].signal.aborted).toBe(false)
  expect(f.writeCache).toHaveBeenCalledTimes(1)
  expect(f.sync.nextRefreshAt()).toBe(stamp + 2 * MODELS_DEV_REFRESH_INTERVAL_MS)
})

it('rechecks request eligibility after hydration without delaying a skipped refresh retry', async () => {
  const f = fixture()
  let finishCache!: (value: unknown) => void
  f.readCache.mockImplementationOnce(() => new Promise(resolve => { finishCache = resolve }))
  let allowed = true
  const canRefresh = jest.fn(() => allowed)
  const pending = f.sync.refresh(canRefresh)
  expect(f.sync.refresh()).toBe(pending)
  expect(canRefresh).not.toHaveBeenCalled()

  allowed = false
  finishCache(undefined)
  expect(await pending).toBe('skipped')
  expect(canRefresh).toHaveBeenCalledTimes(1)
  expect(f.fetcher).not.toHaveBeenCalled()
  expect(f.publish).not.toHaveBeenCalled()
  expect(f.writeCache).not.toHaveBeenCalled()
  expect(f.sync.nextRefreshAt()).toBe(0)
  expect(f.sync.nextRefreshDelayMs()).toBe(0)

  allowed = true
  expect(await f.sync.refresh(canRefresh)).toBe('updated')
  expect(f.fetcher).toHaveBeenCalledTimes(1)
  expect(f.publish).toHaveBeenCalledTimes(1)
  expect(f.writeCache).toHaveBeenCalledTimes(1)
})

it('keeps last-good cache on HTTP and schema failures, with bounded retries', async () => {
  const stale = parseModelsDevCatalog(raw, stamp - 2 * MODELS_DEV_REFRESH_INTERVAL_MS)
  const f = fixture(stale)
  f.fetcher.mockRejectedValueOnce(new Error('offline'))
  expect(await f.sync.refresh()).toBe('failed')
  expect(f.publish).toHaveBeenCalledTimes(1)
  expect(f.publish).toHaveBeenLastCalledWith(stale)
  expect(f.writeCache).not.toHaveBeenCalled()
  expect(f.sync.nextRefreshAt()).toBe(stamp + MODELS_DEV_RETRY_INTERVAL_MS)
  expect(await f.sync.refresh()).toBe('fresh')
  expect(f.fetcher).toHaveBeenCalledTimes(1)
  f.advance(MODELS_DEV_RETRY_INTERVAL_MS)
  f.fetcher.mockResolvedValueOnce({ ok: true, headers: { get: () => null }, text: async () => '{}' })
  expect(await f.sync.refresh()).toBe('failed')
  expect(f.publish).toHaveBeenCalledTimes(1)
  f.advance(MODELS_DEV_RETRY_INTERVAL_MS)
  expect(await f.sync.refresh()).toBe('updated')
  expect(f.publish).toHaveBeenCalledTimes(2)
})

it('recovers from invalid or unreadable cache and retains session data on failed writes', async () => {
  const f = fixture({ schema: 'broken' })
  f.readCache.mockRejectedValueOnce(new Error('storage unavailable'))
  f.writeCache.mockRejectedValueOnce(new Error('quota'))
  expect(await f.sync.refresh()).toBe('updated')
  expect(f.publish).toHaveBeenCalledTimes(1)
  expect(await f.sync.refresh()).toBe('fresh')
  expect(f.fetcher).toHaveBeenCalledTimes(1)
})

it('bounds requests including uncooperative transports and ignores late results', async () => {
  jest.useFakeTimers()
  const f = fixture()
  let resolve!: (value: unknown) => void
  f.fetcher.mockReturnValueOnce(new Promise(yes => { resolve = yes }))
  const pending = f.sync.refresh()
  await jest.advanceTimersByTimeAsync(MODELS_DEV_TIMEOUT_MS)
  expect(await pending).toBe('failed')
  expect(f.fetcher.mock.calls[0][1].signal.aborted).toBe(true)
  const text = jest.fn().mockResolvedValue(JSON.stringify(raw))
  const cancel = jest.fn(() => Promise.resolve())
  resolve({ ok: true, headers: { get: () => null }, text, body: { cancel } })
  await Promise.resolve()
  await Promise.resolve()
  expect(text).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(f.publish).not.toHaveBeenCalled()
  expect(f.writeCache).not.toHaveBeenCalled()
})

it('does not parse or publish a response body that arrives after its request timed out', async () => {
  jest.useFakeTimers()
  const f = fixture()
  let finishBody!: (value: string) => void
  const text = jest.fn(() => new Promise<string>(resolve => { finishBody = resolve }))
  f.fetcher.mockResolvedValueOnce({ ok: true, headers: { get: () => null }, text })
  const pending = f.sync.refresh()
  await jest.advanceTimersByTimeAsync(0)
  expect(text).toHaveBeenCalledTimes(1)
  await jest.advanceTimersByTimeAsync(MODELS_DEV_TIMEOUT_MS)
  expect(await pending).toBe('failed')
  expect(f.fetcher.mock.calls[0][1].signal.aborted).toBe(true)

  const lateBody = JSON.stringify(raw)
  const parse = jest.spyOn(JSON, 'parse')
  try {
    finishBody(lateBody)
    await Promise.resolve()
    await Promise.resolve()
    expect(parse).not.toHaveBeenCalledWith(lateBody)
  } finally { parse.mockRestore() }
  expect(f.publish).not.toHaveBeenCalled()
  expect(f.writeCache).not.toHaveBeenCalled()
})

it.each(['http', 'size', 'body-size', 'body', 'json'])('releases invalid %s responses without publishing reference data', async problem => {
  jest.useFakeTimers()
  const f = fixture()
  const abort = jest.fn()
  const cancel = jest.fn(() => Promise.resolve())
  const text = jest.fn().mockResolvedValue(problem === 'json' ? 'not-json'
    : problem === 'body-size' ? ' '.repeat(MODELS_DEV_MAX_RESPONSE_CHARS + 1) : JSON.stringify(raw))
  if (problem === 'body') text.mockRejectedValueOnce(new Error('body read failed'))
  f.fetcher.mockImplementationOnce(async (_url, { signal }) => {
    signal.addEventListener('abort', abort)
    return { ok: problem !== 'http', status: 503,
      headers: { get: () => problem === 'size' ? String(MODELS_DEV_MAX_RESPONSE_CHARS + 1) : null }, text, body: { cancel } }
  })
  expect(await f.sync.refresh()).toBe('failed')
  expect(f.publish).not.toHaveBeenCalled()
  expect(f.writeCache).not.toHaveBeenCalled()
  if (problem === 'http' || problem === 'size') {
    expect(text).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledTimes(1)
  } else {
    expect(text).toHaveBeenCalledTimes(1)
    expect(cancel).not.toHaveBeenCalled()
  }
  expect(f.fetcher.mock.calls[0][1].signal.aborted).toBe(true)
  expect(abort).toHaveBeenCalledTimes(1)
  expect(jest.getTimerCount()).toBe(0)
})

it.each(['transport', 'body'])('preserves the original %s error while releasing its request', async failure => {
  const error = new Error(`${failure} failed`)
  const fetcher = jest.fn().mockImplementation(async () => {
    if (failure === 'transport') throw error
    return { ok: true, headers: { get: () => null }, text: async () => { throw error } }
  })
  await expect(createModelsDevCatalogAdapter(fetcher).load()).rejects.toBe(error)
  expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true)
})

it('does not let a future cache timestamp prevent all later refreshes', async () => {
  const f = fixture(parseModelsDevCatalog(raw, stamp + MODELS_DEV_REFRESH_INTERVAL_MS))
  expect(await f.sync.refresh()).toBe('updated')
})

it.each((['failure', 'cache', 'success'] as const).flatMap(baseline => [-86_400_000, -3_000, 86_400_000]
  .map(shift => ({ baseline, shift }))))('preserves the remaining $baseline interval after a $shift-ms wall clock shift', async ({ baseline, shift }) => {
  const cacheAge = baseline === 'cache' ? 60_000 : 0
  const f = fixture(baseline === 'cache' ? parseModelsDevCatalog(raw, stamp - cacheAge) : undefined)
  if (baseline === 'failure') f.fetcher.mockRejectedValueOnce(new Error('Synthetic network failure'))
  expect(await f.sync.refresh()).toBe(baseline === 'failure' ? 'failed' : baseline === 'cache' ? 'fresh' : 'updated')
  const initialRequests = baseline === 'cache' ? 0 : 1
  const delay = baseline === 'failure' ? MODELS_DEV_RETRY_INTERVAL_MS : MODELS_DEV_REFRESH_INTERVAL_MS - cacheAge
  f.advance(5_000)
  f.shiftWall(shift)

  expect(await f.sync.refresh()).toBe('fresh')
  expect(f.fetcher).toHaveBeenCalledTimes(initialRequests)
  expect(f.sync.nextRefreshAt()).toBe(stamp + shift + delay)
  expect(f.sync.nextRefreshDelayMs()).toBe(delay - 5_000)
  f.advance(delay - 5_001)
  expect(await f.sync.refresh()).toBe('fresh')
  expect(f.sync.nextRefreshDelayMs()).toBe(1)
  expect(f.fetcher).toHaveBeenCalledTimes(initialRequests)
  f.advance(1)
  expect(await f.sync.refresh()).toBe('updated')
  expect(f.fetcher).toHaveBeenCalledTimes(initialRequests + 1)
  expect(f.publish).toHaveBeenLastCalledWith(expect.objectContaining({ fetchedAt: stamp + shift + delay }))
})

it('does not revive an ignored future cache timestamp when the wall clock catches up during retry backoff', async () => {
  const f = fixture(parseModelsDevCatalog(raw, stamp + 60_000))
  f.fetcher.mockRejectedValueOnce(new Error('Synthetic network failure'))
  await f.sync.hydrate()
  expect(f.sync.nextRefreshAt()).toBe(0)
  expect(f.sync.nextRefreshDelayMs()).toBe(0)
  expect(await f.sync.refresh()).toBe('failed')

  f.shiftWall(120_000)
  expect(await f.sync.refresh()).toBe('fresh')
  expect(f.sync.nextRefreshDelayMs()).toBe(MODELS_DEV_RETRY_INTERVAL_MS)
  f.advance(MODELS_DEV_RETRY_INTERVAL_MS - 1)
  expect(await f.sync.refresh()).toBe('fresh')
  expect(f.fetcher).toHaveBeenCalledTimes(1)
  f.advance(1)
  expect(await f.sync.refresh()).toBe('updated')
  expect(f.fetcher).toHaveBeenCalledTimes(2)
})

it.each([-86_400_000, -3_000, 86_400_000])('preserves cache age when the wall clock shifts by %i ms while reading persisted data', async shift => {
  const saved = parseModelsDevCatalog(raw, stamp - 1000)
  const f = fixture()
  let finishCache!: (value: unknown) => void
  f.readCache.mockImplementationOnce(() => new Promise(resolve => { finishCache = resolve }))
  const pending = f.sync.refresh()
  f.advance(500)
  f.shiftWall(shift)
  finishCache(saved)

  expect(await pending).toBe('fresh')
  expect(f.publish).toHaveBeenCalledWith(saved)
  expect(f.fetcher).not.toHaveBeenCalled()
  expect(f.sync.nextRefreshDelayMs()).toBe(MODELS_DEV_REFRESH_INTERVAL_MS - 1500)
  f.advance(MODELS_DEV_REFRESH_INTERVAL_MS - 1501)
  expect(await f.sync.refresh()).toBe('fresh')
  expect(f.fetcher).not.toHaveBeenCalled()
  f.advance(1)
  expect(await f.sync.refresh()).toBe('updated')
  expect(f.fetcher).toHaveBeenCalledTimes(1)
})
