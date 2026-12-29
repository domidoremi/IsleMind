/** @jest-environment node */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { openDatabaseAsync } from 'expo-sqlite'
import { asContextSnapshotId } from '@/core'
import { createExpoSqliteDatabaseProvider, type SqliteDatabase } from '@/platform/storage'
import { createContextSnapshotAssembler } from '../application/contextSnapshotAssembler'
import { createSqliteContextSnapshotRepository } from './sqliteContextSnapshotRepository'

jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }))

it.each(['opening', 'migrating', 'queued', 'dispatched', 'failed'] as const)(
  'cancelling context preparation while the snapshot write is %s preserves the real SQLite outcome', async stage => {
    const native = new DatabaseSync(':memory:')
    const controller = new AbortController()
    const inserts: SQLInputValue[] = []
    jest.mocked(openDatabaseAsync).mockResolvedValueOnce({
      async execAsync(sql: string) { native.exec(sql) },
      async getFirstAsync(sql: string, ...values: SQLInputValue[]) { return native.prepare(sql).get(...values) ?? null },
      async runAsync(sql: string, ...values: SQLInputValue[]) {
        if (stage === 'migrating' && sql.includes('INSERT INTO platform_schema_migrations')) controller.abort()
        if (sql.includes('INSERT INTO knowledge_context_snapshots')) {
          inserts.push(values[0])
          if (values[0] === 'snapshot-1' && (stage === 'dispatched' || stage === 'failed')) {
            controller.abort()
            if (stage === 'failed') throw new Error('Synthetic write failure')
          }
        }
        return native.prepare(sql).run(...values)
      },
      async withTransactionAsync(work: () => Promise<void>) {
        native.exec('BEGIN')
        try { await work(); native.exec('COMMIT') }
        catch (error) { native.exec('ROLLBACK'); throw error }
      },
    } as never)
    try {
      const db = await createExpoSqliteDatabaseProvider({ databaseName: 'snapshot-queue-' + stage }).get()
      const observed: SqliteDatabase = { ...db, run(...args) {
        const pending = db.run(...args)
        // The production file queue has accepted the write but not dispatched it to SQLite yet.
        if (stage === 'queued') controller.abort()
        return pending
      } }
      const repository = createSqliteContextSnapshotRepository({ get: async () => {
        if (stage === 'opening') controller.abort(new Error('Left foreground'))
        return observed
      } })
      let sequence = 0
      const assembler = createContextSnapshotAssembler({ repository, clock: { now: () => 1 },
        ids: { next: () => 'snapshot-' + ++sequence } })
      const input = { conversationId: 'scheduled-fixture', conversationMessageIds: [], requestText: 'Synthetic task' }
      const first = await assembler.assemble({ ...input, cancellationSignal: controller.signal })
      expect(controller.signal.aborted).toBe(true)
      if (stage === 'dispatched') expect(first).toMatchObject({ ok: true, value: { snapshot: { id: 'snapshot-1' } } })
      else expect(first).toMatchObject({ ok: false, error: { code: stage === 'failed' ? 'persistence_failed' : 'cancelled' } })
      expect(inserts).toEqual(stage === 'dispatched' || stage === 'failed' ? ['snapshot-1'] : [])
      const stored = await repository.get(asContextSnapshotId('snapshot-1'))
      expect(stored?.snapshot.id).toBe(stage === 'dispatched' ? 'snapshot-1' : undefined)

      // A cancelled write must not poison the queue or the next foreground attempt.
      expect(await assembler.assemble({ ...input, cancellationSignal: new AbortController().signal })).toMatchObject({ ok: true })
      expect(await repository.get(asContextSnapshotId('snapshot-2'))).toMatchObject({ conversationId: input.conversationId })
    } finally { native.close() }
  },
)
