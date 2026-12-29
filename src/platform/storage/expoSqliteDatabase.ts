import type * as SQLite from 'expo-sqlite'
import type {
  SqliteDatabase,
  SqliteDatabaseProvider,
  SqliteExecutor,
  SqliteMigration,
  SqliteRunResult,
  SqliteValue,
} from './contracts'

export const ISLEMIND_DATABASE_NAME = 'islemind-context.db'

export interface ExpoSqliteDatabaseProviderOptions {
  databaseName?: string
}

interface MigrationRow {
  version: number
}

const databaseOperationQueues = new Map<string, Promise<void>>()

function enqueueDatabaseOperation<Value>(
  databaseName: string,
  operation: () => Promise<Value>,
  signal?: AbortSignal,
): Promise<Value> {
  const previous = databaseOperationQueues.get(databaseName) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  databaseOperationQueues.set(databaseName, current)

  return previous
    .catch(() => undefined)
    .then(() => {
      if (signal?.aborted) throw Object.assign(new Error('SQLite operation was aborted.'), { name: 'AbortError' })
      return operation()
    })
    .finally(() => {
      release()
      if (databaseOperationQueues.get(databaseName) === current) {
        databaseOperationQueues.delete(databaseName)
      }
    })
}

export function createExpoSqliteDatabaseProvider(
  options: ExpoSqliteDatabaseProviderOptions = {},
): SqliteDatabaseProvider {
  let databasePromise: Promise<SqliteDatabase> | undefined
  const databaseName = options.databaseName ?? ISLEMIND_DATABASE_NAME

  return {
    get() {
      databasePromise ??= openDatabase(databaseName).catch((error) => {
        databasePromise = undefined
        throw error
      })
      return databasePromise
    },
  }
}

export async function applySqliteMigrations(
  database: SqliteDatabase,
  migrations: readonly SqliteMigration[],
): Promise<void> {
  await database.exec(`
    CREATE TABLE IF NOT EXISTS platform_schema_migrations (
      scope TEXT NOT NULL,
      version INTEGER NOT NULL,
      name TEXT NOT NULL,
      appliedAt INTEGER NOT NULL,
      PRIMARY KEY (scope, version)
    );
  `)

  const ordered = [...migrations].sort((left, right) =>
    left.scope.localeCompare(right.scope) || left.version - right.version,
  )

  for (const migration of ordered) {
    const applied = await database.getFirst<MigrationRow>(
      'SELECT version FROM platform_schema_migrations WHERE scope = ? AND version = ?',
      [migration.scope, migration.version],
    )
    if (applied) continue

    await database.transaction(async (transaction) => {
      const alreadyApplied = await transaction.getFirst<MigrationRow>(
        'SELECT version FROM platform_schema_migrations WHERE scope = ? AND version = ?',
        [migration.scope, migration.version],
      )
      if (alreadyApplied) return
      await migration.up(transaction)
      await transaction.run(
        'INSERT INTO platform_schema_migrations (scope, version, name, appliedAt) VALUES (?, ?, ?, ?)',
        [migration.scope, migration.version, migration.name, Date.now()],
      )
    })
  }
}

async function openDatabase(name: string): Promise<SqliteDatabase> {
  return enqueueDatabaseOperation(name, async () => {
    const SQLite = require('expo-sqlite') as typeof import('expo-sqlite')
    // Each provider owns its connection. The adapter exposes no raw prepared
    // statements, so Expo's close-time sweep is redundant and unsafe for FTS5.
    const database = await retryWebSqliteOpen(() => SQLite.openDatabaseAsync(name, {
      useNewConnection: true,
      finalizeUnusedStatementsBeforeClosing: false,
    }))
    try {
      await database.execAsync(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA synchronous = FULL;
      `)
      return createSqliteDatabase(database, name)
    } catch (error) {
      // A retry must not leave the failed connection holding native resources.
      await database.closeAsync().catch(() => undefined)
      throw error
    }
  })
}

export function isWebSqliteAccessHandleConflict(error: unknown): boolean {
  if (typeof document === 'undefined' || !(error instanceof Error)) return false
  // Expo wraps the worker's DOMException in an Error on the main thread.
  return (error.name === 'NoModificationAllowedError' || error.message.startsWith('NoModificationAllowedError:'))
    && error.message.includes('createSyncAccessHandle')
}

/** A previous page's SQLite worker can briefly retain its OPFS file handles. */
export async function retryWebSqliteOpen<Value>(open: () => Promise<Value>): Promise<Value> {
  const delays = [100, 250]
  for (let attempt = 0; ; attempt++) {
    try {
      return await open()
    } catch (error) {
      const wait = delays[attempt]
      if (wait === undefined || !isWebSqliteAccessHandleConflict(error)) throw error
      await new Promise<void>(resolve => setTimeout(resolve, wait))
    }
  }
}

/**
 * Shares the native-operation queue with bootstrap-owned adapters that keep
 * an independently-created Expo connection for the same database file.
 */
export function scheduleSqliteDatabaseOperation<Value>(
  databaseName: string,
  operation: () => Promise<Value>,
): Promise<Value> {
  return enqueueDatabaseOperation(databaseName, operation)
}

function createSqliteDatabase(
  database: SQLite.SQLiteDatabase,
  databaseName: string,
): SqliteDatabase {
  const executor = createExecutor(database)
  return {
    passiveCheckpoint() {
      return enqueueDatabaseOperation(databaseName, async () => {
        const mode = await executor.getFirst<{ journal_mode: string }>('PRAGMA journal_mode')
        // OPFS/Web and other backends must not inherit native WAL assumptions.
        if (mode?.journal_mode.toLowerCase() !== 'wal') {
          return { busy: 0, logFrames: -1, checkpointedFrames: -1, pageSize: 0 }
        }
        const page = await executor.getFirst<{ page_size: number }>('PRAGMA page_size')
        const result = await executor.getFirst<{ busy: number; log: number; checkpointed: number }>('PRAGMA wal_checkpoint(PASSIVE)')
        if (!result || !page || page.page_size <= 0) throw new Error('Invalid SQLite checkpoint result')
        return { busy: result.busy, logFrames: result.log, checkpointedFrames: result.checkpointed, pageSize: page.page_size }
      })
    },
    exec(source) {
      return enqueueDatabaseOperation(databaseName, () => executor.exec(source))
    },

    run(source, parameters = [], signal) {
      return enqueueDatabaseOperation(databaseName, () => executor.run(source, parameters), signal)
    },

    getFirst<Row extends object>(source: string, parameters: readonly SqliteValue[] = [], signal?: AbortSignal) {
      return enqueueDatabaseOperation(databaseName, () => executor.getFirst<Row>(source, parameters), signal)
    },

    getAll<Row extends object>(source: string, parameters: readonly SqliteValue[] = [], signal?: AbortSignal) {
      return enqueueDatabaseOperation(databaseName, () => executor.getAll<Row>(source, parameters), signal)
    },

    async transaction<Value>(work: (transaction: SqliteExecutor) => Promise<Value>): Promise<Value> {
      return enqueueDatabaseOperation(databaseName, async () => {
        let value: Value | undefined
        // The file queue excludes other adapter operations until commit/rollback,
        // and this provider never exposes its raw connection. Keep the configured
        // connection: Expo's exclusive helper opens another one without our
        // foreign_keys/synchronous PRAGMAs (foreign_keys cannot change after BEGIN).
        await database.withTransactionAsync(async () => {
          value = await work(executor)
        })
        return value as Value
      })
    },
  }
}

function createExecutor(database: SQLite.SQLiteDatabase): SqliteExecutor {
  return {
    exec(source) {
      return database.execAsync(source)
    },

    async run(source, parameters = []): Promise<SqliteRunResult> {
      const result = await database.runAsync(source, ...(parameters as SQLite.SQLiteVariadicBindParams))
      return {
        changes: result?.changes ?? 0,
        lastInsertRowId: result?.lastInsertRowId ?? 0,
      }
    },

    getFirst<Row extends object>(source: string, parameters: readonly SqliteValue[] = []): Promise<Row | null> {
      return database.getFirstAsync<Row>(source, ...(parameters as SQLite.SQLiteVariadicBindParams))
    },

    getAll<Row extends object>(source: string, parameters: readonly SqliteValue[] = []): Promise<readonly Row[]> {
      return database.getAllAsync<Row>(source, ...(parameters as SQLite.SQLiteVariadicBindParams))
    },
  }
}
