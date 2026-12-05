/** @jest-environment node */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { openDatabaseAsync } from 'expo-sqlite'
import { createExpoSqliteDatabaseProvider, scheduleSqliteDatabaseOperation } from '@/platform/storage/expoSqliteDatabase'
import type { SqliteDatabase } from '@/platform/storage/contracts'
import type { Conversation } from '@/types/chatContracts'
import { createSqliteConversationRepository } from './sqliteConversationRepository'

jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

it.each([true, false])('skips a queued history search continuation only when cancelled (cancel: %s)', async cancelled => {
  const native = new DatabaseSync(':memory:')
  const databaseName = 'conversation-queue-fixture.db'
  const release = deferred<void>()
  const continuationQueued = deferred<string>()
  const getAllAsync = jest.fn(async (sql: string, ...values: SQLInputValue[]) => native.prepare(sql).all(...values))
  let pauseAfterTransaction = false
  jest.mocked(openDatabaseAsync).mockResolvedValueOnce({
    async execAsync(sql: string) { native.exec(sql) },
    async runAsync(sql: string, ...values: SQLInputValue[]) { return native.prepare(sql).run(...values) },
    async getFirstAsync(sql: string, ...values: SQLInputValue[]) { return native.prepare(sql).get(...values) ?? null },
    getAllAsync,
    async withTransactionAsync(work: () => Promise<void>) {
      native.exec('BEGIN')
      try { await work(); native.exec('COMMIT') }
      catch (error) { native.exec('ROLLBACK'); throw error }
      if (pauseAfterTransaction) {
        pauseAfterTransaction = false
        void scheduleSqliteDatabaseOperation(databaseName, () => release.promise)
      }
    },
  } as never)

  const record: Conversation = {
    id: 'queue-fixture', title: 'Queue fixture', providerId: 'fixture', model: 'Fixture model',
    systemPrompt: '', temperature: 0, maxTokens: 10, createdAt: 1, updatedAt: 1,
    messages: Array.from({ length: 2_049 }, (_, i) => ({
      id: `message-${i}`, role: 'user', status: 'done', timestamp: i, content: 'Fixture message',
    })),
  }
  try {
    const database = await createExpoSqliteDatabaseProvider({ databaseName }).get()
    let observeContinuation = false
    const repository = createSqliteConversationRepository({ get: async () => ({
      ...database,
      getAll<Row extends object>(...args: Parameters<SqliteDatabase['getAll']>) {
        const pending = database.getAll<Row>(...args)
        // The initial batch reads inside its transaction. Observe the next standalone read after adapter enqueueing.
        if (observeContinuation) {
          observeContinuation = false
          continuationQueued.resolve(args[0])
        }
        return pending
      },
    }) })
    await repository.save(record)

    pauseAfterTransaction = observeContinuation = true
    const controller = new AbortController()
    const outcome = Promise.allSettled([repository.loadSearchPage({ signal: controller.signal })])
    try {
      const continuation = await Promise.race([
        continuationQueued.promise,
        outcome.then(() => { throw new Error('Fixture search settled before queueing the continuation') }),
      ])
      const continuationReads = () => getAllAsync.mock.calls.filter(([sql]) => sql === continuation).length
      expect(continuationReads()).toBe(0)
      if (cancelled) controller.abort()
      const following = repository.loadConversationTitles([record.id])
      release.resolve()
      const [[result], titles] = await Promise.all([outcome, following])

      expect(titles.get(record.id)).toBe(record.title)
      if (cancelled) {
        expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } })
        expect(continuationReads()).toBe(0)
      } else {
        expect(result).toEqual({ status: 'fulfilled', value: { conversations: [record], unreadable: 0, hasMore: false } })
        expect(continuationReads()).toBe(1)
      }
    } finally {
      release.resolve()
      await outcome
    }
  } finally { native.close() }
})
