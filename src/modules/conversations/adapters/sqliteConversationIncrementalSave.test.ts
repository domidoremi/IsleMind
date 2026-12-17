import { describe, expect, it } from '@jest/globals'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import type { Conversation, Message } from '@/types/chatContracts'
import { createSqliteConversationRepository } from './sqliteConversationRepository'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function fixture() {
  const { Database } = require('bun:sqlite')
  const native = new Database(':memory:')
  native.exec('PRAGMA foreign_keys = ON')
  let beforeOpen: (() => Promise<void>) | undefined
  let afterRun: ((sql: string, values: readonly SqliteValue[]) => Promise<void>) | undefined
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, values = []) {
      const result = native.query(sql).run(...values)
      await afterRun?.(sql, values)
      return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) }
    },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return native.query(sql).get(...values) as Row | null
    },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) {
      return native.query(sql).all(...values) as Row[]
    },
  }
  const database: SqliteDatabase = { ...executor, async transaction(work) {
    native.exec('BEGIN IMMEDIATE')
    try { const value = await work(executor); native.exec('COMMIT'); return value }
    catch (error) { native.exec('ROLLBACK'); throw error }
  } }
  const repository = createSqliteConversationRepository({ get: async () => {
    await beforeOpen?.()
    return database
  } })
  const message = (id: string): Message => ({ id, role: 'assistant', content: `Answer ${id}`, status: 'done', timestamp: 1 })
  const conversation = (size: number): Conversation => ({
    id: 'incremental-conversation', title: 'Incremental save', providerId: 'fixture', model: 'fixture',
    systemPrompt: '', temperature: 0.2, maxTokens: 100, createdAt: 1, updatedAt: 1,
    messages: Array.from({ length: size }, (_, index) => message(`m-${index}`)),
  })
  const observeMessageWrites = () => native.exec(`
    CREATE TABLE observed_message_writes (operation TEXT NOT NULL, messageId TEXT NOT NULL);
    CREATE TRIGGER observe_message_update AFTER UPDATE ON conversation_message_records
      BEGIN INSERT INTO observed_message_writes VALUES ('update', NEW.id); END;
    CREATE TRIGGER observe_message_insert AFTER INSERT ON conversation_message_records
      BEGIN INSERT INTO observed_message_writes VALUES ('insert', NEW.id); END;
    CREATE TRIGGER observe_message_delete AFTER DELETE ON conversation_message_records
      BEGIN INSERT INTO observed_message_writes VALUES ('delete', OLD.id); END;
  `)
  const expectSavedConversation = async (expected: Conversation) => {
    expect(await repository.loadRecord(expected.id)).toEqual(expected)
    expect(native.query(`SELECT record.title, record.updatedAt, state.messageCount
      FROM conversation_records AS record
      JOIN conversation_record_state AS state ON state.conversationId = record.id
      WHERE record.id = ?`).get(expected.id)).toEqual({
      title: expected.title, updatedAt: expected.updatedAt, messageCount: expected.messages.length,
    })
    expect(native.query('SELECT id, ordinal FROM conversation_message_records WHERE conversationId = ? ORDER BY ordinal')
      .all(expected.id)).toEqual(expected.messages.map((value, ordinal) => ({ id: value.id, ordinal })))
  }
  return {
    native, repository, message, conversation, observeMessageWrites, expectSavedConversation,
    beforeOpen: (hook?: typeof beforeOpen) => { beforeOpen = hook },
    afterRun: (hook?: typeof afterRun) => { afterRun = hook },
  }
}

describe('incremental conversation writes (real SQLite)', () => {
  it('captures save metadata, message objects and arrays before the first database wait', async () => {
    const f = fixture()
    const record = f.conversation(2)
    const expected: Conversation = JSON.parse(JSON.stringify(record))
    const started = deferred(), gate = deferred()
    f.beforeOpen(async () => { f.beforeOpen(); started.resolve(); await gate.promise })
    const saving = f.repository.save(record)
    try {
      await started.promise
      record.title = 'Later title'
      record.systemPrompt = 'Later prompt'
      record.updatedAt = 2
      record.messages[0].content = 'Later nested message content'
      record.messages.push(f.message('later-message'))
      record.messages.reverse()
      gate.resolve()
      await saving
      await f.expectSavedConversation(expected)
    } finally { gate.resolve(); await Promise.allSettled([saving]); f.native.close() }
  })

  it('keeps saved message rows and state consistent when the input changes during the final message write', async () => {
    const f = fixture()
    const record = f.conversation(2)
    await f.repository.save(record)
    record.messages[1].content = 'Updated final reply'
    record.updatedAt = 2
    const expected: Conversation = JSON.parse(JSON.stringify(record))
    const started = deferred(), gate = deferred()
    f.afterRun(async (sql, values) => {
      if (!sql.includes('INSERT OR REPLACE INTO conversation_message_records') || values[1] !== 'm-1') return
      f.afterRun()
      started.resolve()
      await gate.promise
    })
    const saving = f.repository.save(record)
    try {
      await started.promise
      record.messages = []
      record.title = 'Title after message dispatch'
      record.updatedAt = 3
      gate.resolve()
      await saving
      const state = f.native.query('SELECT messageCount FROM conversation_record_state WHERE conversationId = ?').get(expected.id)
      const rows = f.native.query('SELECT COUNT(*) AS count FROM conversation_message_records WHERE conversationId = ?').get(expected.id)
      expect(state.messageCount).toBe(rows.count)
      await f.expectSavedConversation(expected)
    } finally { gate.resolve(); await Promise.allSettled([saving]); f.native.close() }
  })

  it('captures the replacement list and nested messages before opening the database', async () => {
    const f = fixture()
    const record = f.conversation(2)
    const other = { ...f.conversation(1), id: 'other-conversation', title: 'Other replacement' }
    const replacements = [record, other]
    const expected: Conversation[] = JSON.parse(JSON.stringify(replacements))
    const started = deferred(), gate = deferred()
    f.beforeOpen(async () => { f.beforeOpen(); started.resolve(); await gate.promise })
    const replacing = f.repository.replaceAll(replacements)
    try {
      await started.promise
      record.messages[0].content = 'Changed replacement reply'
      record.title = 'Changed replacement title'
      record.messages.push(f.message('later-message'))
      replacements.splice(1, 1, { ...other, id: 'later-conversation' })
      gate.resolve()
      await replacing
      expect(f.native.query('SELECT id FROM conversation_records ORDER BY id').all())
        .toEqual(expected.map(value => ({ id: value.id })).sort((left, right) => left.id.localeCompare(right.id)))
      for (const value of expected) await f.expectSavedConversation(value)
    } finally { gate.resolve(); await Promise.allSettled([replacing]); f.native.close() }
  })

  it('captures compare-and-replace targets and expected baselines before the first database wait', async () => {
    const f = fixture()
    const baseline = f.conversation(2)
    await f.repository.save(baseline)
    const replacement = { ...f.conversation(1), title: 'Replacement title', updatedAt: 2 }
    const targets = [replacement]
    const expectedTargets: Conversation[] = JSON.parse(JSON.stringify(targets))
    const baselines = [[baseline]]
    const started = deferred(), gate = deferred()
    f.beforeOpen(async () => { f.beforeOpen(); started.resolve(); await gate.promise })
    let callbackCalls = 0
    const replacing = f.repository.compareAndReplaceSnapshot(targets, baselines, async () => { callbackCalls++ })
    try {
      await started.promise
      baseline.messages[0].content = 'Changed baseline reply'
      baseline.title = 'Changed baseline title'
      baselines[0].push({ ...baseline, id: 'later-baseline' })
      replacement.messages[0].content = 'Changed replacement reply'
      replacement.title = 'Changed replacement title'
      targets.push({ ...replacement, id: 'later-target' })
      gate.resolve()
      expect(await replacing).toBe(true)
      expect(callbackCalls).toBe(1)
      expect(f.native.query('SELECT id FROM conversation_records ORDER BY id').all())
        .toEqual(expectedTargets.map(value => ({ id: value.id })))
      for (const value of expectedTargets) await f.expectSavedConversation(value)
    } finally { gate.resolve(); await Promise.allSettled([replacing]); f.native.close() }
  })

  it.each([8, 256])('updates only the changed reply with %i existing messages', async size => {
    const { native, repository, conversation, observeMessageWrites } = fixture()
    try {
      const record = conversation(size)
      await repository.save(record)
      observeMessageWrites()
      record.messages[size - 1] = { ...record.messages[size - 1], content: '追加 日本語 😀', status: 'streaming' }
      record.updatedAt = 2
      await repository.save(record)
      const writes = native.query('SELECT * FROM observed_message_writes').all() as Array<{ messageId: string }>
      expect(writes).toHaveLength(1)
      expect(writes[0].messageId).toBe(`m-${size - 1}`)
      expect(await repository.loadRecord(record.id)).toEqual(record)
      native.exec('DELETE FROM observed_message_writes')
      record.title = 'Metadata only'
      await repository.save(record)
      expect(native.query('SELECT * FROM observed_message_writes').all()).toEqual([])
      expect(await repository.loadRecord(record.id)).toEqual(record)
    } finally { native.close() }
  })

  it('appends and removes the last message without touching earlier rows', async () => {
    const { native, repository, conversation, message, observeMessageWrites } = fixture()
    try {
      const record = conversation(32)
      await repository.save(record)
      observeMessageWrites()
      record.messages.push(message('appended'))
      await repository.save(record)
      expect(native.query('SELECT * FROM observed_message_writes').all()).toEqual([{ operation: 'insert', messageId: 'appended' }])
      expect(await repository.loadRecord(record.id)).toEqual(record)
      native.exec('DELETE FROM observed_message_writes')
      record.messages.pop()
      await repository.save(record)
      expect(native.query('SELECT * FROM observed_message_writes').all()).toEqual([{ operation: 'delete', messageId: 'appended' }])
      expect(await repository.loadRecord(record.id)).toEqual(record)
    } finally { native.close() }
  })

  it('preserves order through swaps, insertion, deletion and replacement with ordinal uniqueness', async () => {
    const { native, repository, conversation, message } = fixture()
    try {
      const record = conversation(5)
      await repository.save(record)
      const verify = async () => {
        await repository.save(record)
        expect(await repository.loadRecord(record.id)).toEqual(record)
        expect(native.query('SELECT id, ordinal FROM conversation_message_records ORDER BY ordinal').all())
          .toEqual(record.messages.map((value, ordinal) => ({ id: value.id, ordinal })))
        expect(native.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
      }
      ;[record.messages[0], record.messages[4]] = [record.messages[4], record.messages[0]]
      await verify()
      record.messages.splice(1, 0, message('inserted'))
      await verify()
      record.messages.splice(2, 2)
      await verify()
      record.messages[1] = message('replacement')
      await verify()
      record.messages = []
      await verify()
    } finally { native.close() }
  })

  it('rolls back a failed save after moving ordinals', async () => {
    const { native, repository, conversation } = fixture()
    try {
      const record = conversation(4)
      await repository.save(record)
      const before = await repository.loadRecord(record.id)
      native.exec(`CREATE TRIGGER fail_message_write BEFORE INSERT ON conversation_message_records
        WHEN NEW.id = 'm-2' BEGIN SELECT RAISE(ABORT, 'deliberate save failure'); END;`)
      record.messages.reverse()
      await expect(repository.save(record)).rejects.toThrow('deliberate save failure')
      expect(await repository.loadRecord(record.id)).toEqual(before)
      expect(native.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    } finally { native.close() }
  })

  it('rolls back metadata and earlier reply updates when an incremental save fails', async () => {
    const { native, repository, conversation } = fixture()
    try {
      const record = conversation(4)
      await repository.save(record)
      const before = await repository.loadRecord(record.id)
      native.exec(`CREATE TRIGGER fail_incremental_write BEFORE INSERT ON conversation_message_records
        WHEN NEW.id = 'm-3' BEGIN SELECT RAISE(ABORT, 'deliberate incremental failure'); END;`)
      record.title = 'Must roll back'
      record.updatedAt = 2
      record.messages[1].content = 'Earlier changed reply'
      record.messages[3].content = 'Failed reply'
      await expect(repository.save(record)).rejects.toThrow('deliberate incremental failure')
      expect(await repository.loadRecord(record.id)).toEqual(before)
      native.exec('DROP TRIGGER fail_incremental_write')
      await repository.save(record)
      expect(await repository.loadRecord(record.id)).toEqual(record)
      expect(native.query('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    } finally { native.close() }
  })
})
