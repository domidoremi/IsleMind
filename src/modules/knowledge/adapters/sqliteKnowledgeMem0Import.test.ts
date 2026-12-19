import { expect, it } from '@jest/globals'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { importMem0Memories } from '@/utils/mem0Interop'
import { createPortableKnowledgeSnapshotService } from '../application/portableKnowledgeSnapshot'
import { createSqliteKnowledgeRepository } from './sqliteKnowledgeRepository'

async function fixture() {
  const { Database } = require('bun:sqlite')
  const native = new Database(':memory:')
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, parameters = []) {
      const result = native.query(sql).run(...parameters)
      return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(sql: string, parameters: readonly SqliteValue[] = []) {
      return native.query(sql).get(...parameters) as Row | null
    },
    async getAll<Row extends object>(sql: string, parameters: readonly SqliteValue[] = []) {
      return native.query(sql).all(...parameters) as Row[]
    },
  }
  const database: SqliteDatabase = {
    ...executor,
    async transaction(work) {
      native.exec('BEGIN IMMEDIATE')
      try {
        const result = await work(executor)
        native.exec('COMMIT')
        return result
      } catch (error) {
        native.exec('ROLLBACK')
        throw error
      }
    },
  }
  const clock = { now: () => 1_000 }
  const repository = createSqliteKnowledgeRepository({ get: async () => database }, { clock })
  const portable = createPortableKnowledgeSnapshotService({
    repository, clock, fallbackChunkTitle: () => 'Imported document',
    replaceSnapshot: (snapshot, options) => repository.replaceSnapshot(snapshot, options),
  })
  return { repository, portable, close: () => native.close() }
}

it.each(['plain', 'structured'] as const)(
  'keeps different no-ID %s memories and deduplicates repeated imports in SQLite',
  async kind => {
    const f = await fixture()
    try {
      const records = ['Aa', 'BB'].map(value => ({
        memory: `My preferred label is ${value}`, user_id: 'user-1',
        ...(kind === 'structured' ? { metadata: {
          islemind_subject: 'user', islemind_key: 'preferred-label', islemind_value: value,
        } } : {}),
      }))
      const first = importMem0Memories(records, { now: 1_000 })
      await f.portable.importMemoriesForReview(first)
      const stored = await f.repository.listMemories()
      const storedIds = stored.map(memory => memory.id).sort()

      expect(stored.map(memory => memory.content).sort()).toEqual(records.map(record => record.memory).sort())
      expect(stored.every(memory => memory.status === 'pending')).toBe(true)
      expect(storedIds).toEqual(first.map(memory => memory.id).sort())

      const repeated = importMem0Memories(records, { now: 2_000 })
      expect(repeated.every(memory => !storedIds.includes(memory.id))).toBe(true)
      await f.portable.importMemoriesForReview(repeated)
      const afterRepeat = await f.repository.listMemories()

      expect(afterRepeat).toHaveLength(2)
      expect(afterRepeat.map(memory => memory.id).sort()).toEqual(storedIds)
      expect(afterRepeat.map(memory => memory.content).sort()).toEqual(records.map(record => record.memory).sort())
      expect(afterRepeat.every(memory => memory.status === 'pending')).toBe(true)
    } finally { f.close() }
  },
)
