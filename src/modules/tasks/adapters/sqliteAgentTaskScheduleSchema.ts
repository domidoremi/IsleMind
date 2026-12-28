import { applySqliteMigrations, type SqliteDatabase, type SqliteMigration } from '@/platform/storage'

export const PLAN_SCOPE = 'agent-task-execution-plans'
export const CLAIM_SCOPE = 'agent-task-schedules'

// Each repository can open first. Both access the other table when checking
// admission, so a downgrade must stop before either starts applying migrations.
export async function applyAgentTaskScheduleMigrations(database: SqliteDatabase, migrations: readonly SqliteMigration[]) {
  const marker = await database.getFirst<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'platform_schema_migrations'",
  )
  if (marker) {
    const newer = await database.getFirst<{ scope: string }>(
      `SELECT scope FROM platform_schema_migrations
       WHERE (scope = ? AND version > ?) OR (scope = ? AND version > ?) LIMIT 1`, [PLAN_SCOPE, 2, CLAIM_SCOPE, 3],
    )
    if (newer) throw new Error(`Unsupported scheduled task ${newer.scope === PLAN_SCOPE ? 'plan' : 'claim'} schema.`)
  }
  await applySqliteMigrations(database, migrations)
}
