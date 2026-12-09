import type { SqliteCheckpointResult, SqliteDatabase } from '@/platform/storage'

const blocked = { busy: 0, logFrames: 20_000, checkpointedFrames: 0, pageSize: 4096 }
const drained = { ...blocked, checkpointedFrames: 20_000 }

function fixture() {
  const passiveCheckpoint = jest.fn<Promise<SqliteCheckpointResult>, []>().mockResolvedValue(blocked)
  let composition!: typeof import('./executionResources')
  jest.isolateModules(() => {
    jest.doMock('@/platform/storage', () => ({
      ...jest.requireActual('@/platform/storage'),
      createExpoSqliteDatabaseProvider: () => ({
        get: async () => ({ passiveCheckpoint } as unknown as SqliteDatabase),
      }),
    }))
    composition = require('./executionResources')
  })
  return { ...composition, passiveCheckpoint }
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

test('blocked admission requests a throttled checkpoint and permits a later attempt once the backlog drains', async () => {
  const f = fixture()
  await f.executionSqliteMaintenance.request()
  f.passiveCheckpoint.mockResolvedValue(drained)
  await jest.advanceTimersByTimeAsync(29_999)
  expect(() => f.assertExecutionResourcesAvailable()).toThrow(f.SqliteMaintenanceAdmissionError)
  await jest.advanceTimersByTimeAsync(0)
  expect(f.passiveCheckpoint).toHaveBeenCalledTimes(1)
  await jest.advanceTimersByTimeAsync(1)
  expect(() => f.assertExecutionResourcesAvailable()).toThrow(f.SqliteMaintenanceAdmissionError)
  await jest.advanceTimersByTimeAsync(0)
  expect(f.passiveCheckpoint).toHaveBeenCalledTimes(2)
  expect(f.executionSqliteMaintenance.getSnapshot().admissionBlocked).toBe(false)
  expect(() => f.assertExecutionResourcesAvailable()).not.toThrow()
})

test('repeated rejected admissions share an in-flight checkpoint and remain blocked until it completes', async () => {
  const f = fixture()
  await f.executionSqliteMaintenance.request()
  await jest.advanceTimersByTimeAsync(30_000)
  let finish!: (value: SqliteCheckpointResult) => void
  f.passiveCheckpoint.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  for (let index = 0; index < 3; index++) {
    expect(() => f.assertExecutionResourcesAvailable()).toThrow(f.SqliteMaintenanceAdmissionError)
  }
  await jest.advanceTimersByTimeAsync(0)
  expect(f.passiveCheckpoint).toHaveBeenCalledTimes(2)
  expect(f.executionSqliteMaintenance.getSnapshot().admissionBlocked).toBe(true)
  finish(drained)
  await jest.advanceTimersByTimeAsync(0)
  expect(() => f.assertExecutionResourcesAvailable()).not.toThrow()
})

test.each(['failure', 'invalid', 'unsupported'] as const)('admission stays blocked after a %s observation and can request another later checkpoint', async outcome => {
  const f = fixture()
  await f.executionSqliteMaintenance.request()
  await jest.advanceTimersByTimeAsync(30_000)
  if (outcome === 'failure') f.passiveCheckpoint.mockRejectedValueOnce(new Error('Synthetic checkpoint failure'))
  else f.passiveCheckpoint.mockResolvedValueOnce(outcome === 'invalid'
    ? { ...drained, checkpointedFrames: drained.logFrames + 1 }
    : { busy: 0, logFrames: -1, checkpointedFrames: -1, pageSize: 0 })
  expect(() => f.assertExecutionResourcesAvailable()).toThrow(f.SqliteMaintenanceAdmissionError)
  await jest.advanceTimersByTimeAsync(0)
  expect(f.passiveCheckpoint).toHaveBeenCalledTimes(2)
  expect(f.executionSqliteMaintenance.getSnapshot().admissionBlocked).toBe(true)
  expect(() => f.assertExecutionResourcesAvailable()).toThrow(f.SqliteMaintenanceAdmissionError)
  await jest.advanceTimersByTimeAsync(0)
  expect(f.passiveCheckpoint).toHaveBeenCalledTimes(2)
  f.passiveCheckpoint.mockResolvedValue(drained)
  await jest.advanceTimersByTimeAsync(30_000)
  expect(() => f.assertExecutionResourcesAvailable()).toThrow(f.SqliteMaintenanceAdmissionError)
  await jest.advanceTimersByTimeAsync(0)
  expect(f.passiveCheckpoint).toHaveBeenCalledTimes(3)
  expect(() => f.assertExecutionResourcesAvailable()).not.toThrow()
})

test('healthy admission and memory pressure do not start SQLite maintenance', async () => {
  const f = fixture()
  expect(() => f.assertExecutionResourcesAvailable()).not.toThrow()
  f.executionResources.setPressure(true)
  expect(() => f.assertExecutionResourcesAvailable()).toThrow('memory_pressure')
  await jest.advanceTimersByTimeAsync(0)
  expect(f.passiveCheckpoint).not.toHaveBeenCalled()
})
