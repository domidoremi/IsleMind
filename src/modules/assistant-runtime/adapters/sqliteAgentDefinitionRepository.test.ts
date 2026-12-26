import { expect, test } from '@jest/globals'
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from '@/platform/storage'
import { createAgentDefinition } from '../agentDefinition'
import { createSqliteAgentDefinitionRepository } from './sqliteAgentDefinitionRepository'

function fixture() {
  const { Database } = require('bun:sqlite')
  const native = new Database(':memory:')
  const executor: SqliteExecutor = {
    async exec(sql) { native.exec(sql) },
    async run(sql, values = []) { const result = native.query(sql).run(...values); return { changes: result.changes, lastInsertRowId: Number(result.lastInsertRowid) } },
    async getFirst<Row extends object>(sql: string, values: readonly SqliteValue[] = []) { return native.query(sql).get(...values) as Row | null },
    async getAll<Row extends object>(sql: string, values: readonly SqliteValue[] = []) { return native.query(sql).all(...values) as Row[] },
  }
  let tail = Promise.resolve()
  const database: SqliteDatabase = { ...executor, transaction(work) {
    const result = tail.then(async () => {
      native.exec('BEGIN IMMEDIATE')
      try { const value = await work(executor); native.exec('COMMIT'); return value }
      catch (error) { native.exec('ROLLBACK'); throw error }
    })
    tail = result.then(() => undefined, () => undefined)
    return result
  } }
  return { native, executor, provider: { get: async () => database } }
}
const agent = (id = 'agent-1') => createAgentDefinition({ id, name: 'Research', providerId: 'provider', modelId: 'model' })

test('transactional portable compare-and-replace is repeatable and refuses concurrent edits or aborted import', async () => {
  const { native, provider } = fixture()
  try {
    const store = createSqliteAgentDefinitionRepository(provider)
    await store.save(agent())
    const source = await store.loadSnapshot()
    const target = [agent('imported')]
    await store.replaceSnapshot(target, [source, target])
    await store.replaceSnapshot(target, [source, target])
    expect(await store.loadSnapshot()).toEqual(target)
    await store.replaceSnapshot(source, [source, target])
    await store.save({ ...source[0], name: 'concurrent edit' }, source[0])
    await expect(store.replaceSnapshot(target, [source, target])).rejects.toThrow()
    expect((await store.loadSnapshot())[0].name).toBe('concurrent edit')
    const cancelled = new AbortController(); cancelled.abort()
    await expect(store.replaceSnapshot([], [await store.loadSnapshot()], cancelled.signal)).rejects.toThrow()
    expect((await store.loadSnapshot()).length).toBe(1)
  } finally { native.close() }
})

test('cancelled snapshot replacement does not initialize the database', async () => {
  const { native, provider } = fixture()
  const getDatabase = provider.get
  let databaseLookups = 0
  provider.get = async () => { databaseLookups++; return getDatabase() }
  try {
    const store = createSqliteAgentDefinitionRepository(provider)
    const cancelled = new AbortController()
    cancelled.abort()

    await expect(store.replaceSnapshot([], [], cancelled.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(databaseLookups).toBe(0)
    expect(native.query("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([])
  } finally { native.close() }
})

test('fails the current operation but allows a fresh attempt after transient initialization failure', async () => {
  const { native, provider } = fixture()
  try {
    const db = await provider.get()
    const getFirst = db.getFirst.bind(db)
    let fail = true
    db.getFirst = async (...args) => { if (fail) { fail = false; throw new Error('temporary storage failure') }; return getFirst(...args) }
    const store = createSqliteAgentDefinitionRepository(provider)
    await expect(store.list()).rejects.toThrow('temporary storage failure')
    expect(await store.list()).toEqual([])
    await store.save(agent())
    expect((await store.list()).length).toBe(1)
  } finally { native.close() }
})

test('persists, reopens, pages, detects concurrent edits and deletes only the reviewed definition in real SQLite', async () => {
  const { native, provider } = fixture()
  try {
    const store = createSqliteAgentDefinitionRepository(provider)
    const original = await store.save(agent())
    await store.save(agent('agent-2'))
    expect(await createSqliteAgentDefinitionRepository(provider).get(original.id)).toEqual(original)
    expect((await store.list({ limit: 1 }))[0].id).toBe('agent-1')
    expect((await store.list({ afterId: 'agent-1', limit: 1 }))[0].id).toBe('agent-2')
    const outcomes = await Promise.allSettled([store.save({ ...original, name: 'First' }, original), store.save({ ...original, name: 'Stale' }, original)])
    expect(outcomes.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
    const updated = await store.get(original.id)
    expect(updated).toEqual({ ...original, name: 'First', revision: 2 })
    await expect(store.save(original)).rejects.toThrow()
    await expect(store.remove(original)).rejects.toThrow()
    await store.remove(updated!)
    expect(await store.get(original.id)).toBeUndefined()
    await store.clear()
    expect(await createSqliteAgentDefinitionRepository(provider).list()).toEqual([])
  } finally { native.close() }
})

test('reads a 50-definition page plus one lookahead row without consuming the next page', async () => {
  const { native, provider } = fixture()
  try {
    const store = createSqliteAgentDefinitionRepository(provider)
    const ids = Array.from({ length: 52 }, (_, index) => `agent-${String(index + 1).padStart(2, '0')}`)
    for (const id of ids) await store.save(agent(id))
    expect((await store.list({ limit: 51 })).map(item => item.id)).toEqual(ids.slice(0, 51))
    expect((await store.list({ afterId: 'agent-50', limit: 51 })).map(item => item.id)).toEqual(ids.slice(50))
  } finally { native.close() }
})

test('rejects untrusted definitions, oversized pages and corrupt storage without rewriting data', async () => {
  const { native, provider } = fixture()
  try {
    const store = createSqliteAgentDefinitionRepository(provider)
    await expect(store.save({ ...agent(), grants: ['network'] } as ReturnType<typeof agent>)).rejects.toThrow()
    await store.save(agent())
    await expect(store.list({ limit: 52 })).rejects.toThrow('Invalid agent definition page')
    native.query('UPDATE assistant_agent_definitions SET definitionJson = ?').run('{broken')
    await expect(store.get('agent-1')).rejects.toThrow()
    await expect(store.list()).rejects.toThrow()
    await expect(store.save(agent(), agent())).rejects.toThrow()
    await expect(store.remove(agent())).rejects.toThrow()
    expect(native.query('SELECT definitionJson FROM assistant_agent_definitions').get().definitionJson).toBe('{broken')
  } finally { native.close() }
})

test('future repository migrations fail closed', async () => {
  const { native, provider } = fixture()
  try {
    await createSqliteAgentDefinitionRepository(provider).save(agent())
    native.query('INSERT INTO platform_schema_migrations VALUES (?, ?, ?, ?)').run('assistant-agent-definitions', 2, 'future', 0)
    await expect(createSqliteAgentDefinitionRepository(provider).get('agent-1')).rejects.toThrow('Unsupported agent repository schema')
  } finally { native.close() }
})

test('cancelled editor deletion rechecks its signal after a pending database lookup', async () => {
  const { native, provider } = fixture()
  try {
    const store = createSqliteAgentDefinitionRepository(provider)
    const original = await store.save(agent())
    const database = await provider.get()
    const get = provider.get
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    provider.get = async () => { await gate; return database }
    const controller = new AbortController()
    const pending = store.remove(original, controller.signal)
    controller.abort()
    release()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    provider.get = get
    expect(await store.get(original.id)).toEqual(original)
  } finally { native.close() }
})

test.each(['save', 'delete'])('cancelled editor %s rolls back when cancellation arrives during its transactional target read', async action => {
  const { native, provider, executor } = fixture()
  try {
    const store = createSqliteAgentDefinitionRepository(provider)
    const original = await store.save(agent())
    const getFirst = executor.getFirst.bind(executor)
    let started!: () => void
    const reading = new Promise<void>(resolve => { started = resolve })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    executor.getFirst = async (...args) => {
      if (args[0].includes('FROM assistant_agent_definitions')) { started(); await gate }
      return getFirst(...args)
    }
    const controller = new AbortController()
    const pending = action === 'save'
      ? store.save({ ...original, name: 'Late draft' }, original, controller.signal)
      : store.remove(original, controller.signal)
    await reading
    controller.abort()
    release()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    executor.getFirst = getFirst
    expect(await store.get(original.id)).toEqual(original)
  } finally { native.close() }
})
