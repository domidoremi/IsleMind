import { createSqliteMaintenance } from './sqliteMaintenance'
import type { SqliteCheckpointResult, SqliteDatabase } from './contracts'

test('coalesces requests, tracks unfinished frames rather than file size, and throttles maintenance', async () => {
  let now = 0
  const passiveCheckpoint = jest.fn(async () => ({ busy: 0, logFrames: 20000, checkpointedFrames: 100, pageSize: 4096 }))
  const maintenance = createSqliteMaintenance({ get: async () => ({ passiveCheckpoint } as unknown as SqliteDatabase) }, () => now)
  const first = maintenance.request()
  expect(maintenance.request()).toBe(first)
  await first
  expect(maintenance.getSnapshot().pressure).toBe('blocked')
  await maintenance.request()
  expect(passiveCheckpoint).toHaveBeenCalledTimes(1)
  now = 30_000
  passiveCheckpoint.mockResolvedValue({ busy: 0, logFrames: 20000, checkpointedFrames: 20000, pageSize: 4096 })
  await maintenance.request()
  expect(maintenance.getSnapshot().pendingBytes).toBe(0)
})

test('does not retry failures or silently report a healthy database', async () => {
  const passiveCheckpoint = jest.fn(async () => { throw new Error('busy') })
  const maintenance = createSqliteMaintenance({ get: async () => ({ passiveCheckpoint } as unknown as SqliteDatabase) })
  await maintenance.request()
  expect(maintenance.getSnapshot().pressure).toBe('unknown')
  expect(passiveCheckpoint).toHaveBeenCalledTimes(1)
})

test('a failed maintenance attempt cannot clear a known backlog barrier', async () => {
  let now = 0
  const passiveCheckpoint = jest.fn(async () => ({ busy: 0, logFrames: 20000, checkpointedFrames: 0, pageSize: 4096 }))
  const maintenance = createSqliteMaintenance({ get: async () => ({ passiveCheckpoint } as unknown as SqliteDatabase) }, () => now)
  await maintenance.request()
  now += 30_000
  passiveCheckpoint.mockRejectedValueOnce(new Error('I/O'))
  await maintenance.request()
  expect(maintenance.getSnapshot()).toMatchObject({ admissionBlocked: true, pressure: 'unknown', error: 'checkpoint_failed' })
})

test('does not treat a non-WAL backend as a healthy native checkpoint', async () => {
  const maintenance = createSqliteMaintenance({ get: async () => ({ passiveCheckpoint: async () => ({ busy: 0, logFrames: -1, checkpointedFrames: -1, pageSize: 0 }) } as unknown as SqliteDatabase) })
  await maintenance.request()
  expect(maintenance.getSnapshot()).toMatchObject({ supported: false, pressure: 'unknown' })
})

test.each([-1, 1])('keeps the default maintenance interval after a wall-clock shift of %s hour', async direction => {
  jest.useFakeTimers().setSystemTime(1_000_000_000)
  try {
    const passiveCheckpoint = jest.fn(async () => ({ busy: 0, logFrames: 20_000, checkpointedFrames: 0, pageSize: 4096 }))
    const maintenance = createSqliteMaintenance({ get: async () => ({ passiveCheckpoint } as unknown as SqliteDatabase) })
    await maintenance.request()
    expect(maintenance.getSnapshot().admissionBlocked).toBe(true)
    await jest.advanceTimersByTimeAsync(5_000)
    jest.setSystemTime(Date.now() + direction * 3_600_000)
    passiveCheckpoint.mockResolvedValue({ busy: 0, logFrames: 20_000, checkpointedFrames: 20_000, pageSize: 4096 })
    await maintenance.request()
    expect(passiveCheckpoint).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(24_999)
    await maintenance.request()
    expect(passiveCheckpoint).toHaveBeenCalledTimes(1)
    expect(maintenance.getSnapshot().admissionBlocked).toBe(true)
    await jest.advanceTimersByTimeAsync(1)
    await maintenance.request()
    expect(passiveCheckpoint).toHaveBeenCalledTimes(2)
    expect(maintenance.getSnapshot()).toMatchObject({ admissionBlocked: false, pendingBytes: 0, pressure: 'normal' })
  } finally {
    jest.useRealTimers()
  }
})

test.each([
  { direction: -1, failure: false }, { direction: 1, failure: false },
  { direction: -1, failure: true }, { direction: 1, failure: true },
])('measures elapsed maintenance and retains its throttle when the clock shifts in flight: $direction / failure=$failure', async ({ direction, failure }) => {
  jest.useFakeTimers().setSystemTime(1_000_000_000)
  try {
    const drained = { busy: 0, logFrames: 20_000, checkpointedFrames: 20_000, pageSize: 4096 }
    const passiveCheckpoint = jest.fn<Promise<SqliteCheckpointResult>, []>()
      .mockResolvedValueOnce({ ...drained, checkpointedFrames: 0 })
    const maintenance = createSqliteMaintenance({ get: async () => ({ passiveCheckpoint } as unknown as SqliteDatabase) })
    await maintenance.request()
    await jest.advanceTimersByTimeAsync(30_000)
    let finish!: () => void
    passiveCheckpoint.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => failure ? reject(new Error('Synthetic checkpoint failure')) : resolve(drained)
    }))
    const pending = maintenance.request()
    await jest.advanceTimersByTimeAsync(50)
    jest.setSystemTime(Date.now() + direction * 3_600_000)
    await jest.advanceTimersByTimeAsync(25)
    expect(maintenance.request()).toBe(pending)
    finish()
    await pending
    expect(maintenance.getSnapshot()).toMatchObject({ durationMs: 75, admissionBlocked: failure, pressure: failure ? 'unknown' : 'normal' })
    if (failure) expect(maintenance.getSnapshot().error).toBe('checkpoint_failed')
    passiveCheckpoint.mockResolvedValue(drained)
    await maintenance.request()
    expect(passiveCheckpoint).toHaveBeenCalledTimes(2)
    await jest.advanceTimersByTimeAsync(29_924)
    await maintenance.request()
    expect(passiveCheckpoint).toHaveBeenCalledTimes(2)
    await jest.advanceTimersByTimeAsync(1)
    await maintenance.request()
    expect(passiveCheckpoint).toHaveBeenCalledTimes(3)
    expect(maintenance.getSnapshot()).toMatchObject({ admissionBlocked: false, pendingBytes: 0, pressure: 'normal' })
  } finally {
    jest.useRealTimers()
  }
})
