import { createProviderSessionLeasePool } from './providerSessionLeasePool'

beforeEach(() => {
  jest.useFakeTimers().setSystemTime(0)
})

afterEach(() => {
  jest.clearAllTimers()
  jest.restoreAllMocks()
  jest.useRealTimers()
})

it('immediately acquires a free slot with a zero queue timeout', async () => {
  const pool = createProviderSessionLeasePool()
  const lease = await pool.acquire({ key: 'session', timeoutMs: 0 })

  expect(pool.activeCount('session')).toBe(1)
  expect(jest.getTimerCount()).toBe(0)
  lease.release()
  expect(pool.activeCount('session')).toBe(0)
})

it('immediately rejects an occupied slot with a zero queue timeout', async () => {
  const pool = createProviderSessionLeasePool()
  const held = await pool.acquire({ key: 'session' })

  await expect(pool.acquire({ key: 'session', timeoutMs: 0 })).rejects.toThrow('session_queue_timeout')
  expect(pool.activeCount('session')).toBe(1)
  expect(jest.getTimerCount()).toBe(0)
  held.release()
})

it('acquires a queued slot released before its deadline', async () => {
  const pool = createProviderSessionLeasePool()
  const held = await pool.acquire({ key: 'session' })
  const queued = pool.acquire({ key: 'session', timeoutMs: 50 })

  await jest.advanceTimersByTimeAsync(24)
  held.release()
  await jest.advanceTimersByTimeAsync(1)

  const lease = await queued
  expect(pool.activeCount('session')).toBe(1)
  expect(jest.getTimerCount()).toBe(0)
  lease.release()
  expect(pool.activeCount('session')).toBe(0)
})

it.each([10, 15])('rejects a slot released at %ims when a wait resumes after its 10ms deadline', async releasedAt => {
  const pool = createProviderSessionLeasePool({
    wait: () => new Promise(resolve => setTimeout(resolve, 25)),
  })
  const held = await pool.acquire({ key: 'session' })
  const outcome = pool.acquire({ key: 'session', timeoutMs: 10 }).then(
    lease => {
      lease.release()
      return lease
    },
    (error: unknown) => error,
  )

  await jest.advanceTimersByTimeAsync(releasedAt)
  held.release()
  await jest.advanceTimersByTimeAsync(25 - releasedAt)

  expect(await outcome).toEqual(new Error('session_queue_timeout'))
  expect(pool.activeCount('session')).toBe(0)
  expect(jest.getTimerCount()).toBe(0)
})

it('times out an occupied slot after 10ms without waiting for a full poll interval', async () => {
  const pool = createProviderSessionLeasePool()
  const held = await pool.acquire({ key: 'session' })
  const acquired = jest.fn()
  const rejected = jest.fn()
  const queued = pool.acquire({ key: 'session', timeoutMs: 10 }).then(acquired, rejected)

  await jest.advanceTimersByTimeAsync(9)
  expect(rejected).not.toHaveBeenCalled()
  await jest.advanceTimersByTimeAsync(1)

  expect(rejected).toHaveBeenCalledWith(new Error('session_queue_timeout'))
  expect(acquired).not.toHaveBeenCalled()
  expect(pool.activeCount('session')).toBe(1)
  expect(jest.getTimerCount()).toBe(0)
  await queued
  held.release()
})

it('limits later polls to the remaining queue timeout', async () => {
  const pool = createProviderSessionLeasePool()
  const held = await pool.acquire({ key: 'session' })
  const acquired = jest.fn()
  const rejected = jest.fn()
  const queued = pool.acquire({ key: 'session', timeoutMs: 40 }).then(acquired, rejected)

  await jest.advanceTimersByTimeAsync(39)
  expect(rejected).not.toHaveBeenCalled()
  await jest.advanceTimersByTimeAsync(1)

  expect(rejected).toHaveBeenCalledWith(new Error('session_queue_timeout'))
  expect(acquired).not.toHaveBeenCalled()
  expect(pool.activeCount('session')).toBe(1)
  expect(jest.getTimerCount()).toBe(0)
  await queued
  held.release()
})

it.each([-1, 1])('keeps the elapsed queue deadline when the wall clock shifts by %i day', async direction => {
  const pool = createProviderSessionLeasePool()
  const held = await pool.acquire({ key: 'session' })
  const acquired = jest.fn()
  const rejected = jest.fn()
  const queued = pool.acquire({ key: 'session', timeoutMs: 40 }).then(acquired, rejected)

  await jest.advanceTimersByTimeAsync(5)
  jest.setSystemTime(Date.now() + direction * 86_400_000)
  expect(globalThis.performance.now()).toBe(5)
  await jest.advanceTimersByTimeAsync(20)
  expect(rejected).not.toHaveBeenCalled()
  await jest.advanceTimersByTimeAsync(14)
  expect(rejected).not.toHaveBeenCalled()
  await jest.advanceTimersByTimeAsync(1)

  expect(rejected).toHaveBeenCalledWith(new Error('session_queue_timeout'))
  expect(acquired).not.toHaveBeenCalled()
  expect(pool.activeCount('session')).toBe(1)
  expect(jest.getTimerCount()).toBe(0)
  await queued
  held.release()
})

it('uses the injected queue clock when provided', async () => {
  const pool = createProviderSessionLeasePool()
  const held = await pool.acquire({ key: 'session' })
  let injectedNow = 100
  const queued = pool.acquire({ key: 'session', timeoutMs: 50, now: () => injectedNow })
  const rejected = expect(queued).rejects.toThrow('session_queue_timeout')

  await jest.advanceTimersByTimeAsync(5)
  injectedNow += 50
  await jest.advanceTimersByTimeAsync(20)

  await rejected
  expect(globalThis.performance.now()).toBe(25)
  expect(pool.activeCount('session')).toBe(1)
  expect(jest.getTimerCount()).toBe(0)
  held.release()
})

it('cancels queued work without taking a slot or leaving its wait resources behind', async () => {
  const pool = createProviderSessionLeasePool()
  const held = await pool.acquire({ key: 'session' })
  const controller = new AbortController()
  const addListener = jest.spyOn(controller.signal, 'addEventListener')
  const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
  const queued = pool.acquire({ key: 'session', signal: controller.signal })
  const rejected = expect(queued).rejects.toMatchObject({ name: 'AbortError' })

  expect(jest.getTimerCount()).toBe(1)
  controller.abort()
  await rejected

  expect(pool.activeCount('session')).toBe(1)
  expect(jest.getTimerCount()).toBe(0)
  expect(removeListener).toHaveBeenCalledWith('abort', addListener.mock.calls[0]?.[1])
  held.release()
  const next = await pool.acquire({ key: 'session', timeoutMs: 0 })
  expect(pool.activeCount('session')).toBe(1)
  next.release()
  expect(pool.activeCount('session')).toBe(0)
})

it('releases each lease once without releasing a subsequent lease', async () => {
  const pool = createProviderSessionLeasePool()
  const first = await pool.acquire({ key: 'session' })
  first.release()
  const second = await pool.acquire({ key: 'session', timeoutMs: 0 })

  first.release()
  expect(pool.activeCount('session')).toBe(1)
  second.release()
  second.release()
  expect(pool.activeCount('session')).toBe(0)
})
