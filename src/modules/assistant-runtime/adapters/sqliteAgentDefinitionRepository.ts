import { applySqliteMigrations, type SqliteDatabaseProvider, type SqliteExecutor } from '@/platform/storage'
import { decodeAgentDefinition, parseAgentDefinition, parseAgentDefinitions, type AgentDefinition } from '../agentDefinition'
import { AgentDefinitionConflictError, type AgentDefinitionRepository, type AgentDefinitionSnapshotRepository } from '../agentDefinitionRepository'

const SCOPE = 'assistant-agent-definitions'
interface DefinitionRow { id: string; revision: number; definitionJson: string }

function assertAgentDefinitionOperationActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw Object.assign(new Error('Agent definition operation cancelled'), { name: 'AbortError' })
}

function decode(row: DefinitionRow): AgentDefinition {
  const definition = decodeAgentDefinition(row.definitionJson)
  if (definition.id !== row.id || definition.revision !== row.revision) throw new Error('Agent definition identity mismatch')
  return definition
}

/** Reuse the owning decoder inside an existing transaction after repository initialization. */
export async function readSqliteAgentDefinition(transaction: SqliteExecutor, id: string) {
  const row = await transaction.getFirst<DefinitionRow>('SELECT id, revision, definitionJson FROM assistant_agent_definitions WHERE id = ?', [id])
  return row ? decode(row) : undefined
}

export function createSqliteAgentDefinitionRepository(provider: SqliteDatabaseProvider): AgentDefinitionRepository & AgentDefinitionSnapshotRepository {
  let initialized: Promise<void> | undefined
  async function database() {
    const db = await provider.get()
    initialized ??= (async () => {
      const marker = await db.getFirst<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='platform_schema_migrations'")
      if (marker) {
        const latest = await db.getFirst<{ version: number | null }>('SELECT MAX(version) AS version FROM platform_schema_migrations WHERE scope = ?', [SCOPE])
        if ((latest?.version ?? 0) > 1) throw new Error('Unsupported agent repository schema')
      }
      await applySqliteMigrations(db, [{ scope: SCOPE, version: 1, name: 'versioned-agent-definitions', async up(tx) {
        await tx.exec(`CREATE TABLE assistant_agent_definitions (
          id TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0), definitionJson TEXT NOT NULL
        );`)
      } }])
    })().catch((error) => { initialized = undefined; throw error })
    await initialized
    return db
  }
  async function assertCurrent(tx: SqliteExecutor, id: string, expected: AgentDefinition | undefined) {
    // Restoring an absent ID can reuse its revision. Compare the parsed data inside the write transaction.
    const current = await readSqliteAgentDefinition(tx, id)
    if (JSON.stringify(current) !== JSON.stringify(expected)) throw new AgentDefinitionConflictError()
  }
  return {
    async loadSnapshot() {
      return parseAgentDefinitions((await (await database()).getAll<DefinitionRow>(
        'SELECT id, revision, definitionJson FROM assistant_agent_definitions ORDER BY id LIMIT 257',
      )).map(decode))
    },
    async replaceSnapshot(input, expected, signal) {
      assertAgentDefinitionOperationActive(signal)
      const replacement = parseAgentDefinitions(input)
      const allowed = expected.map((snapshot) => JSON.stringify(parseAgentDefinitions(snapshot)))
      const serialized = JSON.stringify(replacement)
      const db = await database()
      assertAgentDefinitionOperationActive(signal)
      await db.transaction(async (tx) => {
        if (signal?.aborted) throw signal.reason ?? new Error('Import cancelled')
        const current = JSON.stringify(parseAgentDefinitions((await tx.getAll<DefinitionRow>(
          'SELECT id, revision, definitionJson FROM assistant_agent_definitions ORDER BY id LIMIT 257',
        )).map(decode)))
        if (!allowed.includes(current)) throw new AgentDefinitionConflictError()
        if (current === serialized) return
        await tx.run('DELETE FROM assistant_agent_definitions')
        for (const definition of replacement) {
          if (signal?.aborted) throw signal.reason ?? new Error('Import cancelled')
          await tx.run('INSERT INTO assistant_agent_definitions (id, revision, definitionJson) VALUES (?, ?, ?)',
            [definition.id, definition.revision, JSON.stringify(definition)])
        }
        if (signal?.aborted) throw signal.reason ?? new Error('Import cancelled')
      })
    },
    async list({ afterId = '', limit = 20 } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 51 || afterId.length > 128) throw new TypeError('Invalid agent definition page')
      return (await (await database()).getAll<DefinitionRow>(
        'SELECT id, revision, definitionJson FROM assistant_agent_definitions WHERE id > ? ORDER BY id LIMIT ?', [afterId, limit],
      )).map(decode)
    },
    async get(id) {
      return readSqliteAgentDefinition(await database(), id)
    },
    async save(input, source, signal) {
      assertAgentDefinitionOperationActive(signal)
      const definition = parseAgentDefinition(input)
      const expected = source === undefined ? undefined : parseAgentDefinition(source)
      if (expected && (definition.id !== expected.id || definition.revision !== expected.revision)) throw new AgentDefinitionConflictError()
      return (await database()).transaction(async (tx) => {
        assertAgentDefinitionOperationActive(signal)
        await assertCurrent(tx, definition.id, expected)
        assertAgentDefinitionOperationActive(signal)
        const saved = parseAgentDefinition({ ...definition, revision: (expected?.revision ?? 0) + 1 })
        await tx.run(`INSERT INTO assistant_agent_definitions (id, revision, definitionJson) VALUES (?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, definitionJson = excluded.definitionJson`,
        [saved.id, saved.revision, JSON.stringify(saved)])
        assertAgentDefinitionOperationActive(signal)
        return saved
      })
    },
    async remove(reviewed, signal) {
      assertAgentDefinitionOperationActive(signal)
      const expected = parseAgentDefinition(reviewed)
      const db = await database()
      assertAgentDefinitionOperationActive(signal)
      await db.transaction(async tx => {
        assertAgentDefinitionOperationActive(signal)
        await assertCurrent(tx, expected.id, expected)
        assertAgentDefinitionOperationActive(signal)
        const result = await tx.run('DELETE FROM assistant_agent_definitions WHERE id = ? AND revision = ?', [expected.id, expected.revision])
        if (result.changes !== 1) throw new AgentDefinitionConflictError()
      })
    },
    async clear() { await (await database()).run('DELETE FROM assistant_agent_definitions') },
  }
}
