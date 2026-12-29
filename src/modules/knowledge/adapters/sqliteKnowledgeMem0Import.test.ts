import { expect, it } from '@jest/globals'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { importMem0Memories } from '@/utils/mem0Interop'
import { createPortableKnowledgeSnapshotService, selectiveKnowledgeRestoreTargets } from '../application/portableKnowledgeSnapshot'
import { createSqliteKnowledgeRepository } from './sqliteKnowledgeRepository'

async function fixture(clock = { now: () => 1_000 }) {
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
  const repository = createSqliteKnowledgeRepository({ get: async () => database }, { clock })
  const portable = createPortableKnowledgeSnapshotService({
    repository, clock, fallbackChunkTitle: () => 'Imported document',
    replaceSnapshot: (snapshot, options) => repository.replaceSnapshot(snapshot, options),
  })
  return { repository, portable, close: () => native.close() }
}

it('keeps the reviewed duplicate when time advances between preview, recheck and preparation', async () => {
  let now = 1_000
  const { repository, portable, close } = await fixture({ now: () => now })
  try {
    const first = { id: 'first', content: 'City', subject: 'User', key: 'City', value: 'Kyoto',
      status: 'active', sourceKind: 'manual', createdAt: 1, updatedAt: 1 } as const
    await repository.saveMemory({ ...first, id: 'second', status: 'superseded', updatedAt: 1_500 })
    await repository.saveMemory(first)
    const snapshot = { memories: [
      { ...first, id: 'new', value: 'Tokyo', supersedesId: first.id },
      { ...first, id: 'pending', status: 'pending' as const },
    ] }
    const selective = selectiveKnowledgeRestoreTargets(snapshot, now)
    const revision = await repository.loadRestoreRevision({ selective })
    now = 2_000
    expect(await repository.loadRestoreRevision({ selective })).toBe(revision)
    const current = await repository.loadSnapshot()
    const target = portable.prepareImportSnapshot(snapshot, { ...current, reviewedAt: selective.reviewedAt })
    expect(target.memories).toContainEqual(expect.objectContaining({ id: 'first', status: 'superseded', updatedAt: 1_000 }))
    expect(target.memories).toContainEqual(expect.objectContaining({ id: 'second', status: 'pending' }))
    await repository.deleteMemory('second')
    expect(await repository.loadRestoreRevision({ selective })).not.toBe(revision)
  } finally { close() }
})

it('rejects a same-ID memory from another scope before asking to merge it', async () => {
  const { repository, portable, close } = await fixture()
  try {
    const memory = { id: 'local', content: 'Notes', status: 'active', sourceKind: 'manual', createdAt: 1, updatedAt: 1 } as const
    await repository.saveMemory({ ...memory, conversationId: 'private-chat' })
    const snapshot = { memories: [memory] }
    const selective = selectiveKnowledgeRestoreTargets(snapshot, 1_000)
    await expect(repository.loadRestoreRevision({ selective })).rejects.toThrow('different scope')
    const current = await repository.loadSnapshot()
    expect(() => portable.prepareImportSnapshot(snapshot, current)).toThrow('different scope')
  } finally { close() }
})

it('checks only the last memory for each imported ID when picking local duplicates', async () => {
  const { repository, close } = await fixture()
  try {
    const memory = { id: 'incoming', content: 'Earlier', status: 'pending', sourceKind: 'manual', createdAt: 1, updatedAt: 1 } as const
    const last = { ...memory, content: 'Later' }
    const selective = selectiveKnowledgeRestoreTargets({ memories: [memory, last] }, 1_000)
    const before = await repository.loadRestoreRevision({ selective })
    await repository.saveMemory({ ...memory, id: 'first' })
    expect(await repository.loadRestoreRevision({ selective })).toBe(before)
    await repository.saveMemory({ ...last, id: 'second' })
    expect(await repository.loadRestoreRevision({ selective })).not.toBe(before)
  } finally { close() }
})

it('reviews only the local duplicate the selective memory merge would update', async () => {
  const { repository, portable, close } = await fixture()
  try {
    const incoming = { id: 'incoming', content: 'Same text', status: 'pending', sourceKind: 'manual', createdAt: 1, updatedAt: 1 } as const
    const selective = selectiveKnowledgeRestoreTargets({ memories: [incoming] }, 1_000)
    const revision = () => repository.loadRestoreRevision({ selective })
    const preferred = await repository.saveMemory({ ...incoming, id: 'first', status: 'active' })
    const reviewed = await revision()
    const other = await repository.saveMemory({ ...incoming, id: 'second', status: 'disabled', updatedAt: 10 })
    expect(await revision()).toBe(reviewed)

    const target = portable.prepareImportSnapshot({ memories: [incoming] }, await repository.loadSnapshot())
    expect(target.memories).toContainEqual(other)
    expect(target.memories).toContainEqual(expect.objectContaining({ id: preferred.id, updatedAt: 1_000 }))
    await repository.saveMemory({ ...preferred, sourceDetail: 'Updated without changing the timestamp' })
    expect(await revision()).not.toBe(reviewed)
  } finally { close() }
})

it('distinguishes a pending conflict from an explicit replacement of the same fact', async () => {
  const { repository, portable, close } = await fixture()
  try {
    const fact = { id: 'local', content: 'City', subject: 'User', key: 'Home-city', value: 'Kyoto',
      status: 'active', sourceKind: 'manual', createdAt: 1, updatedAt: 1 } as const
    const incoming = { ...fact, id: 'incoming', value: 'Tokyo' }
    const replacement = { ...incoming, supersedesId: fact.id }
    const revision = (memory: typeof incoming) => repository.loadRestoreRevision({
      selective: selectiveKnowledgeRestoreTargets({ memories: [memory] }, 1_000),
    })
    const before = await revision(incoming)
    const beforeReplacement = await revision(replacement)
    const local = await repository.saveMemory(fact)
    expect(await revision(incoming)).toBe(before)
    expect(await revision(replacement)).not.toBe(beforeReplacement)
    const target = portable.prepareImportSnapshot({ memories: [incoming] }, await repository.loadSnapshot())
    expect(target.memories).toContainEqual(local)
    expect(target.memories).toContainEqual(expect.objectContaining({ id: incoming.id, status: 'pending', conflictWithId: fact.id }))
  } finally { close() }
})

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
