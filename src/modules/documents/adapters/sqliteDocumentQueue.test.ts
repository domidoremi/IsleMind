/** @jest-environment node */
import { createExpoSqliteDatabaseProvider, type SqliteDatabase } from '@/platform/storage'
import { createSqliteDocumentRepository } from './sqliteDocumentRepository'

const mockGetFirst = jest.fn(async (sql: string) => sql.includes('platform_schema_migrations') ? { version: 1 } : null)
const mockGetAll = jest.fn(async (): Promise<object[]> => [])
jest.mock('expo-sqlite', () => ({
  openDatabaseAsync: async () => ({
    execAsync: async () => undefined,
    getFirstAsync: mockGetFirst,
    getAllAsync: mockGetAll,
  }),
}))

async function fixture() {
  const db = await createExpoSqliteDatabaseProvider({ databaseName: 'document-queue.db' }).get()
  let cancel: AbortController | undefined
  // Abort after the real adapter has enqueued the read, before its dispatch microtask.
  function queued<T>(pending: Promise<T>) {
    cancel?.abort()
    return pending
  }
  const observed: SqliteDatabase = {
    ...db,
    getFirst: (...args) => queued(db.getFirst(...args)),
    getAll: (...args) => queued(db.getAll(...args)),
  }
  const repository = createSqliteDocumentRepository({
    databaseProvider: { get: async () => observed }, createId: () => 'test', now: () => 10,
  })
  await repository.list()
  mockGetFirst.mockClear()
  mockGetAll.mockClear()
  return { repository, cancelQueuedRead: (controller: AbortController) => { cancel = controller } }
}

it.each(['list', 'get', 'loadSnapshot'] as const)('skips cancelled %s reads and lets the next read through', async operation => {
  const { repository, cancelQueuedRead } = await fixture()
  const controller = new AbortController()
  const read = (signal: AbortSignal) => operation === 'get'
    ? repository.get('saved', { signal })
    : repository[operation]({ signal })
  cancelQueuedRead(controller)
  await expect(read(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(mockGetFirst).not.toHaveBeenCalled()
  expect(mockGetAll).not.toHaveBeenCalled()

  await expect(read(new AbortController().signal)).resolves.toEqual(operation === 'get' ? undefined : [])
  expect(operation === 'get' ? mockGetFirst : mockGetAll).toHaveBeenCalledTimes(1)
})

it('skips decoding a snapshot cancelled during the native read', async () => {
  const { repository } = await fixture()
  const controller = new AbortController()
  mockGetAll.mockImplementationOnce(async () => {
    controller.abort()
    return [{ payloadJson: 'not JSON' }]
  })
  await expect(repository.loadSnapshot({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  expect(mockGetAll).toHaveBeenCalledTimes(1)
})
