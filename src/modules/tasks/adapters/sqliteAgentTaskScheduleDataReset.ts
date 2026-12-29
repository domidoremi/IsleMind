import type { SqliteDatabaseProvider } from '@/platform/storage'

/** The caller must stop scheduling before clearing its persisted data. This
 * boundary never initializes tables or grants execution/recovery authority. */
export function createSqliteAgentTaskScheduleDataReset(
  provider: SqliteDatabaseProvider,
): { clear(): Promise<void> } {
  return {
    async clear() {
      const database = await provider.get()
      await database.transaction(async transaction => {
        for (const table of ['agent_task_schedule_claims', 'agent_task_execution_plans', 'agent_task_execution_plan_tombstones'] as const) {
          const existing = await transaction.getFirst<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", [table],
          )
          if (existing) await transaction.run(`DELETE FROM ${table}`)
        }
      })
    },
  }
}
