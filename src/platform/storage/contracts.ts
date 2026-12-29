export type SqliteValue = string | number | boolean | null | Uint8Array

export interface SqliteRunResult {
  changes: number
  lastInsertRowId: number
}

export interface SqliteExecutor {
  exec(source: string): Promise<void>
  run(source: string, parameters?: readonly SqliteValue[]): Promise<SqliteRunResult>
  getFirst<Row extends object>(source: string, parameters?: readonly SqliteValue[]): Promise<Row | null>
  getAll<Row extends object>(source: string, parameters?: readonly SqliteValue[]): Promise<readonly Row[]>
}

export interface SqliteDatabase extends SqliteExecutor {
  /** Skip a cancelled standalone write before dispatch. Never interrupt an in-flight write or transaction. */
  run(source: string, parameters?: readonly SqliteValue[], signal?: AbortSignal): Promise<SqliteRunResult>
  /** Skips a cancelled read at the head of the queue. Does not interrupt SQLite once dispatched. */
  getFirst<Row extends object>(source: string, parameters?: readonly SqliteValue[], signal?: AbortSignal): Promise<Row | null>
  /** Skips a cancelled read at the head of the queue. Does not interrupt SQLite once dispatched. */
  getAll<Row extends object>(source: string, parameters?: readonly SqliteValue[], signal?: AbortSignal): Promise<readonly Row[]>
  transaction<Value>(work: (transaction: SqliteExecutor) => Promise<Value>): Promise<Value>
  /** Native-only, outside transactions, serialized with this file's operations. */
  passiveCheckpoint?(): Promise<SqliteCheckpointResult>
}

export interface SqliteCheckpointResult {
  busy: number
  logFrames: number
  checkpointedFrames: number
  pageSize: number
}

export interface SqliteDatabaseProvider {
  get(): Promise<SqliteDatabase>
}

export interface SqliteMigration {
  scope: string
  version: number
  name: string
  up(database: SqliteExecutor): Promise<void>
}
