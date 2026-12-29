import { throwIfAborted } from '@/core'
import type { SqliteDatabaseProvider, SqliteExecutor } from '@/platform/storage'
import * as v from 'valibot'
import { AgentTaskExecutionPlanConflictError, AgentTaskExecutionPlanRetiredError, AgentTaskExecutionPlansFullError, MAX_AGENT_TASK_EXECUTION_PLANS,
  type AgentTaskExecutionPlan, type AgentTaskExecutionPlanInput, type AgentTaskExecutionPlansPort,
  type AgentTaskExecutionPlanWriteOptions } from '../application/agentTaskExecutionPlans'
import { nextAgentTaskScheduleTime } from '../application/agentTaskScheduleCalendar'
import type { AgentTaskSchedulerBatchOptions, AgentTaskSchedulerOperationOptions } from '../application/agentTaskScheduler'
import type { SqliteAgentTaskScheduleOccurrence, SqliteAgentTaskSchedulePlansPort } from './sqliteAgentTaskScheduleStore'
import { applyAgentTaskScheduleMigrations, PLAN_SCOPE } from './sqliteAgentTaskScheduleSchema'

const maximumTime = Date.UTC(10000, 0, 1) - 1
const cursorValidationPageSize = 8
const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/))
const revision = v.pipe(v.number(), v.safeInteger(), v.minValue(1))
const timestamp = v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(maximumTime))
const conversationId = v.pipe(v.string(), v.minLength(1), v.maxLength(512), v.check(value => !!value.trim()))

// Both due scans and list reads decode every selected row. Reuse only the
// runtime's acceptance of an exact zone name, never a plan or a UTC offset.
const validatedTimeZones = new Set<string>()
function isValidTimeZone(value: string): boolean {
  if (value !== value.trim() || /^[+-]/.test(value)) return false
  if (validatedTimeZones.has(value)) return true
  try { new Intl.DateTimeFormat('en', { timeZone: value }) } catch { return false }
  if (validatedTimeZones.size >= MAX_AGENT_TASK_EXECUTION_PLANS) validatedTimeZones.clear()
  validatedTimeZones.add(value)
  return true
}

const inputSchema = v.strictObject({
  id: identifier, agentId: identifier, agentRevision: revision, conversationId,
  agentDefinitionDigest: v.optional(v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/))),
  text: v.pipe(v.string(), v.minLength(1), v.maxLength(32_000), v.check(value => !!value.trim())),
  firstDueAt: timestamp, repeat: v.picklist(['once', 'daily', 'weekly']),
  timeZone: v.pipe(v.string(), v.minLength(1), v.maxLength(128), v.check(isValidTimeZone)),
  analysisOnly: v.boolean(), enabled: v.boolean(),
})
const rowSchema = v.object({
  id: identifier, revision, inputJson: v.pipe(v.string(), v.maxLength(210_000)),
  enabled: v.picklist([0, 1]), nextDueAt: v.nullable(timestamp), conversationId,
})
type PlanRow = v.InferOutput<typeof rowSchema>

export class AgentTaskExecutionPlanPersistenceDataError extends Error {
  constructor() { super('A persisted scheduled task plan is invalid.'); this.name = 'AgentTaskExecutionPlanPersistenceDataError' }
}

/** A settings restore must not reuse revisions referenced by saved plans,
 * including disabled ones. Do not initialize scheduling or copy task text. */
export async function readSqliteAgentTaskRevisionPins(
  provider: SqliteDatabaseProvider, signal?: AbortSignal,
): Promise<ReadonlyMap<string, number>> {
  throwIfAborted(signal)
  const database = await provider.get()
  const pins = new Map<string, number>()
  const table = await database.getFirst("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_task_execution_plans'", [], signal)
  throwIfAborted(signal)
  if (!table) return pins
  const rows = await database.getAll(
    `SELECT json_extract(inputJson, '$.agentId') AS agentId, json_extract(inputJson, '$.agentRevision') AS agentRevision
     FROM agent_task_execution_plans LIMIT ?`, [MAX_AGENT_TASK_EXECUTION_PLANS + 1], signal)
  throwIfAborted(signal)
  if (rows.length > MAX_AGENT_TASK_EXECUTION_PLANS) throw new AgentTaskExecutionPlanPersistenceDataError()
  const pinSchema = v.pick(inputSchema, ['agentId', 'agentRevision'])
  for (const row of rows) {
    const result = v.safeParse(pinSchema, row)
    if (!result.success) throw new AgentTaskExecutionPlanPersistenceDataError()
    const { agentId, agentRevision } = result.output
    pins.set(agentId, Math.max(pins.get(agentId) ?? 0, agentRevision))
  }
  return pins
}

function decode(raw: unknown): AgentTaskExecutionPlan {
  const result = v.safeParse(rowSchema, raw)
  if (!result.success) throw new AgentTaskExecutionPlanPersistenceDataError()
  const row = result.output
  let input: AgentTaskExecutionPlanInput
  try { input = v.parse(inputSchema, JSON.parse(row.inputJson)) }
  catch { throw new AgentTaskExecutionPlanPersistenceDataError() }
  if (input.id !== row.id || input.conversationId !== row.conversationId || input.enabled !== (row.enabled === 1)
    || (row.nextDueAt !== null && row.nextDueAt < input.firstDueAt)
    || (input.repeat !== 'once' && row.nextDueAt === null)
    || (input.repeat === 'once' && row.nextDueAt !== null && row.nextDueAt !== input.firstDueAt)) {
    throw new AgentTaskExecutionPlanPersistenceDataError()
  }
  return Object.freeze({ ...input, revision: row.revision, nextDueAt: row.nextDueAt })
}

function occurrenceId(id: string, planRevision: number, dueAt: number): string {
  return `schedule:v1:${id}:${planRevision}:${dueAt}`
}

function nextDeadline({ firstDueAt, repeat, timeZone }: AgentTaskExecutionPlan, dueAt: number, now: number) {
  return nextAgentTaskScheduleTime({ firstDueAt, dueAt, repeat, timeZone }, now)
}

function correctedCursor(current: AgentTaskExecutionPlan, dueAt: number, now: number) {
  if (current.nextDueAt === null || current.nextDueAt <= now) return current.nextDueAt
  const corrected = nextDeadline(current, dueAt, now)
  return corrected !== null && corrected < current.nextDueAt ? corrected : current.nextDueAt
}

// Keep the two exclusions separate: SQLite can probe the partial unsettled
// index and the unique occurrence key instead of visiting all prior results.
const occurrenceIdSql = `'schedule:v1:' || p.id || ':' || p.revision || ':' || p.nextDueAt`
const unclaimedSql = `
  NOT EXISTS (SELECT 1 FROM agent_task_schedule_claims c WHERE c.planId = p.id
    AND c.state NOT IN ('succeeded', 'failed', 'cancelled'))
  AND NOT EXISTS (SELECT 1 FROM agent_task_schedule_claims c WHERE c.planId = p.id
    AND c.occurrenceId = ${occurrenceIdSql})`

function checkOperation(options: AgentTaskSchedulerOperationOptions): void {
  throwIfAborted(options.signal)
  v.parse(timestamp, options.now)
}

export interface SqliteAgentTaskExecutionPlanRepository extends AgentTaskExecutionPlansPort {
  /** A stable creation ID acknowledges the same intent after a lost reply.
   * It never edits, re-enables or resets the cursor of an existing plan. */
  createOnce(input: AgentTaskExecutionPlanInput, options: AgentTaskExecutionPlanWriteOptions): Promise<AgentTaskExecutionPlan>
  /** Check a lost reply without admitting a new plan, even before its deadline. */
  findCreated(input: AgentTaskExecutionPlanInput): Promise<AgentTaskExecutionPlan | null>
  /** Initialize before opening the claim transaction. All returned callbacks
   * use only its supplied executor, never nest a provider transaction. The claim
   * store and this repository must share one provider / SQLite file. */
  schedulePlans(): Promise<SqliteAgentTaskSchedulePlansPort>
}

export function createSqliteAgentTaskExecutionPlanRepository(
  provider: SqliteDatabaseProvider,
  onPlanInvalidated?: () => void,
): SqliteAgentTaskExecutionPlanRepository {
  let initialized: Promise<void> | undefined
  async function database() {
    const value = await provider.get()
    initialized ??= applyAgentTaskScheduleMigrations(value, [{ scope: PLAN_SCOPE, version: 1,
      name: 'explicit-versioned-execution-plans', async up(transaction) {
        await transaction.exec(`
          CREATE TABLE agent_task_execution_plans (
            id TEXT PRIMARY KEY NOT NULL,
            revision INTEGER NOT NULL CHECK (revision > 0),
            inputJson TEXT NOT NULL,
            enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
            nextDueAt INTEGER CHECK (nextDueAt >= 0 AND nextDueAt <= 253402300799999),
            conversationId TEXT NOT NULL
          );
          CREATE INDEX agent_task_execution_plans_due
            ON agent_task_execution_plans (nextDueAt, id) WHERE enabled = 1 AND nextDueAt IS NOT NULL;
          CREATE INDEX agent_task_execution_plans_conversation ON agent_task_execution_plans (conversationId, id);
        `)
      } }, { scope: PLAN_SCOPE, version: 2, name: 'retired-execution-plan-identities', async up(transaction) {
        // A late creation retry must not recreate a deliberately removed plan.
        // Retain only identity, never another copy of task content or history.
        await transaction.exec('CREATE TABLE agent_task_execution_plan_tombstones (id TEXT PRIMARY KEY NOT NULL)')
      } }, { scope: PLAN_SCOPE, version: 3, name: 'scheduled-agent-definition-digest', async up() {
        // Version the strict inputJson format so a downgrade stops before dispatch.
        // Never infer a missing digest from today's Agent or rewrite old plans.
      } }]).catch(error => { initialized = undefined; throw error })
    await initialized
    return value
  }

  async function planTransaction<Value>(options: AgentTaskExecutionPlanWriteOptions,
    work: (transaction: SqliteExecutor) => Promise<Value>) {
    const value = await database()
    throwIfAborted(options.signal)
    let readyToCommit = false
    try {
      return await value.transaction(async transaction => {
        checkOperation(options)
        const result = await work(transaction)
        throwIfAborted(options.signal)
        readyToCommit = true
        return result
      })
    } finally {
      // A lost COMMIT reply is indistinguishable from a rollback here. Invalidate
      // only after the transaction settles; the owner rereads, never retries the edit.
      if (readyToCommit) onPlanInvalidated?.()
    }
  }

  async function read(transaction: SqliteExecutor, id: string): Promise<AgentTaskExecutionPlan | null> {
    const row = await transaction.getFirst<PlanRow>('SELECT * FROM agent_task_execution_plans WHERE id = ?', [id])
    return row ? decode(row) : null
  }
  async function readCreation(executor: SqliteExecutor, input: AgentTaskExecutionPlanInput) {
    await requireAvailableIdentity(executor, input.id)
    const current = await read(executor, input.id)
    if (current) {
      const keys = Object.keys(inputSchema.entries) as (keyof AgentTaskExecutionPlanInput)[]
      if (keys.some(key => current[key] !== input[key])) throw new AgentTaskExecutionPlanConflictError()
    }
    return current
  }
  async function requireAvailableIdentity(executor: SqliteExecutor, id: string) {
    const removed = await executor.getFirst('SELECT id FROM agent_task_execution_plan_tombstones WHERE id = ?', [id])
    if (removed) throw new AgentTaskExecutionPlanRetiredError()
  }
  async function hasClaimStorage(transaction: SqliteExecutor) {
    return !!await transaction.getFirst<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_task_schedule_claims'",
    )
  }
  async function write(transaction: SqliteExecutor, input: AgentTaskExecutionPlanInput, nextRevision: number, nextDueAt: number | null) {
    v.parse(revision, nextRevision)
    await transaction.run(`INSERT INTO agent_task_execution_plans (id, revision, inputJson, enabled, nextDueAt, conversationId)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET revision = excluded.revision,
      inputJson = excluded.inputJson, enabled = excluded.enabled, nextDueAt = excluded.nextDueAt,
      conversationId = excluded.conversationId`,
    [input.id, nextRevision, JSON.stringify(input), input.enabled ? 1 : 0, nextDueAt, input.conversationId])
    if (nextRevision > 1) await retireRevokedReservation(transaction, input.id, nextRevision)
    return Object.freeze({ ...input, revision: nextRevision, nextDueAt })
  }

  async function retireRevokedReservation(transaction: SqliteExecutor, planId: string, planRevision: number) {
    // Plans may be edited before claim storage has ever opened. Do not migrate
    // that storage just to revoke work that cannot exist yet.
    if (!await hasClaimStorage(transaction)) return
    const pending = await transaction.getFirst<{ revision: number }>(`SELECT revision FROM agent_task_schedule_claims
      WHERE planId = ? AND planRevision < ? AND state = 'claimed'`, [planId, planRevision])
    if (!pending) return
    // The plan edit and dispatch barrier serialize in this transaction. A live
    // scheduling lease cannot make a revoked, undispatched reservation runnable.
    // Never infer cancellation for dispatching or any later run state.
    const result = await transaction.run(`UPDATE agent_task_schedule_claims
      SET revision = ?, state = 'cancelled', reason = 'plan-unavailable', leaseOwner = NULL, leaseExpiresAt = NULL
      WHERE planId = ? AND planRevision < ? AND revision = ? AND state = 'claimed'`,
    [v.parse(revision, pending.revision + 1), planId, planRevision, pending.revision])
    if (result.changes !== 1) throw new AgentTaskExecutionPlanConflictError()
  }

  async function requireCapacity(transaction: SqliteExecutor) {
    const row = await transaction.getFirst<{ count: number }>('SELECT COUNT(*) AS count FROM agent_task_execution_plans')
    if (!row || row.count >= MAX_AGENT_TASK_EXECUTION_PLANS) throw new AgentTaskExecutionPlansFullError()
  }

  async function validateNullCursors(transaction: SqliteExecutor, options: AgentTaskSchedulerOperationOptions) {
    // A NULL cursor is valid only for consumed once plans. Do not let SQL's
    // filter turn a damaged repeating plan into a successful empty observation.
    // Page the full JSON bodies within this transaction. The first page has
    // no lower bound so even a damaged empty ID must pass through decode.
    let afterId: string | undefined, inspected = 0
    while (true) {
      throwIfAborted(options.signal)
      const limit = Math.min(cursorValidationPageSize, MAX_AGENT_TASK_EXECUTION_PLANS + 1 - inspected)
      const page = await transaction.getAll<PlanRow>(`SELECT * FROM agent_task_execution_plans
        WHERE enabled = 1 AND nextDueAt IS NULL${afterId === undefined ? '' : ' AND id > ?'}
        ORDER BY id LIMIT ?`, afterId === undefined ? [limit] : [afterId, limit])
      throwIfAborted(options.signal)
      inspected += page.length
      if (inspected > MAX_AGENT_TASK_EXECUTION_PLANS) throw new AgentTaskExecutionPlanPersistenceDataError()
      for (const row of page) {
        afterId = decode(row).id
        throwIfAborted(options.signal)
      }
      if (page.length < limit) return
    }
  }

  async function admittedPlan(transaction: SqliteExecutor, occurrence: SqliteAgentTaskScheduleOccurrence,
    options: AgentTaskSchedulerOperationOptions) {
    checkOperation(options)
    const current = await read(transaction, occurrence.planId)
    throwIfAborted(options.signal)
    if (current?.enabled && current.revision === occurrence.planRevision
      && occurrence.occurrenceId === occurrenceId(current.id, current.revision, occurrence.dueAt)) return current
    return null
  }

  async function updateCursor(transaction: SqliteExecutor, current: AgentTaskExecutionPlan, nextDueAt: number | null,
    options: AgentTaskSchedulerOperationOptions) {
    const result = await transaction.run(`UPDATE agent_task_execution_plans SET nextDueAt = ?
      WHERE id = ? AND revision = ? AND enabled = 1 AND nextDueAt = ?`,
    [nextDueAt, current.id, current.revision, current.nextDueAt])
    throwIfAborted(options.signal)
    return result.changes === 1
  }

  const schedulePlans: SqliteAgentTaskSchedulePlansPort = {
    async nextDueAt(transaction, options) {
      checkOperation(options)
      await validateNullCursors(transaction, options)
      throwIfAborted(options.signal)
      const row = await transaction.getFirst<{ nextDueAt: number | null }>(`
        SELECT MIN(p.nextDueAt) AS nextDueAt FROM agent_task_execution_plans p
        WHERE p.enabled = 1 AND p.nextDueAt IS NOT NULL AND ${unclaimedSql}`)
      throwIfAborted(options.signal)
      const deadline = v.safeParse(v.nullable(timestamp), row?.nextDueAt)
      if (!deadline.success) throw new AgentTaskExecutionPlanPersistenceDataError()
      return deadline.output
    },
    async listDue(transaction, options: AgentTaskSchedulerBatchOptions) {
      checkOperation(options)
      if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 32) throw new RangeError('Invalid scheduled task batch limit.')
      await validateNullCursors(transaction, options)
      throwIfAborted(options.signal)
      const rows = await transaction.getAll<SqliteAgentTaskScheduleOccurrence>(`
        SELECT p.id AS planId, p.revision AS planRevision, p.nextDueAt AS dueAt,
          ${occurrenceIdSql} AS occurrenceId
        FROM agent_task_execution_plans p
        WHERE p.enabled = 1 AND p.nextDueAt IS NOT NULL AND p.nextDueAt <= ? AND ${unclaimedSql}
        ORDER BY p.nextDueAt, p.id LIMIT ?`, [options.now, options.limit])
      throwIfAborted(options.signal)
      return rows
    },
    async advance(transaction, occurrence, options) {
      const current = await admittedPlan(transaction, occurrence, options)
      if (!current || current.nextDueAt !== occurrence.dueAt || occurrence.dueAt > options.now) return false
      const nextDueAt = nextDeadline(current, occurrence.dueAt, options.now)
      return updateCursor(transaction, current, nextDueAt, options)
    },
    async restoreSkippedDates(transaction, occurrence, options) {
      const current = await admittedPlan(transaction, occurrence, options)
      if (!current) return false
      const corrected = correctedCursor(current, occurrence.dueAt, options.now)
      if (corrected !== current.nextDueAt
        && !await updateCursor(transaction, current, corrected, options)) throw new AgentTaskExecutionPlanConflictError()
      return true
    },
    async isAdmitted(transaction, occurrence, options) {
      const current = await admittedPlan(transaction, occurrence, options)
      return !!current && (!options.requireConsumedOnce || (current.repeat === 'once'
        && current.nextDueAt === null && current.firstDueAt === occurrence.dueAt))
    },
  }

  return {
    async createOnce(input, options) {
      checkOperation(options)
      const parsed = v.parse(inputSchema, input)
      return planTransaction(options, async transaction => {
        const current = await readCreation(transaction, parsed)
        throwIfAborted(options.signal)
        if (current) return current
        if (parsed.firstDueAt <= options.now) throw new RangeError('A scheduled task must start in the future.')
        await requireCapacity(transaction)
        throwIfAborted(options.signal)
        return write(transaction, parsed, 1, parsed.firstDueAt)
      })
    },
    async findCreated(input) {
      const parsed = v.parse(inputSchema, input)
      return readCreation(await database(), parsed)
    },
    async get(id, signal) {
      throwIfAborted(signal)
      v.parse(identifier, id)
      const value = await database()
      throwIfAborted(signal)
      const row = await value.getFirst<PlanRow>('SELECT * FROM agent_task_execution_plans WHERE id = ?', [id], signal)
      throwIfAborted(signal)
      return row ? decode(row) : null
    },
    async list({ conversationId: selectedConversation, afterId = '', limit = 20, signal }) {
      throwIfAborted(signal)
      v.parse(conversationId, selectedConversation)
      if (afterId) v.parse(identifier, afterId)
      if (!Number.isInteger(limit) || limit < 1 || limit > 51) throw new RangeError('Invalid scheduled task plan page.')
      const value = await database()
      throwIfAborted(signal)
      const rows = await value.getAll<PlanRow>(`SELECT * FROM agent_task_execution_plans
        WHERE conversationId = ? AND id > ? ORDER BY id LIMIT ?`, [selectedConversation, afterId, limit], signal)
      throwIfAborted(signal)
      return rows.map(decode)
    },
    async listAll({ afterId = '', limit = 20, signal }) {
      throwIfAborted(signal)
      if (afterId) v.parse(identifier, afterId)
      if (!Number.isInteger(limit) || limit < 1 || limit > 51) throw new RangeError('Invalid scheduled task plan page.')
      const value = await database()
      throwIfAborted(signal)
      const rows = await value.getAll<PlanRow>('SELECT * FROM agent_task_execution_plans WHERE id > ? ORDER BY id LIMIT ?',
        [afterId, limit], signal)
      throwIfAborted(signal)
      return rows.map(decode)
    },
    async save(input, expectedRevision, options: AgentTaskExecutionPlanWriteOptions) {
      checkOperation(options)
      const parsed = v.parse(inputSchema, input)
      if (parsed.firstDueAt <= options.now) throw new RangeError('A scheduled task must start in the future.')
      if (expectedRevision !== undefined) v.parse(revision, expectedRevision)
      return planTransaction(options, async transaction => {
        await requireAvailableIdentity(transaction, parsed.id)
        const current = await read(transaction, parsed.id)
        throwIfAborted(options.signal)
        if (expectedRevision === undefined ? current !== null : !current || current.revision !== expectedRevision) {
          throw new AgentTaskExecutionPlanConflictError()
        }
        if (current?.agentDefinitionDigest !== undefined && parsed.agentDefinitionDigest === undefined) {
          throw new AgentTaskExecutionPlanConflictError()
        }
        if (!current) await requireCapacity(transaction)
        throwIfAborted(options.signal)
        return write(transaction, parsed, current ? current.revision + 1 : 1, parsed.firstDueAt)
      })
    },
    async setEnabled(id, expectedRevision, enabled, options) {
      checkOperation(options)
      v.parse(identifier, id)
      v.parse(revision, expectedRevision)
      v.parse(v.boolean(), enabled)
      return planTransaction(options, async transaction => {
        const current = await read(transaction, id)
        throwIfAborted(options.signal)
        if (!current || current.revision !== expectedRevision || (options.requireNextDueAt && current.nextDueAt === null)) {
          throw new AgentTaskExecutionPlanConflictError()
        }
        if (current.enabled === enabled) return current
        const { revision: _revision, nextDueAt, ...input } = current
        let cursor = nextDueAt
        if (!enabled && nextDueAt !== null && nextDueAt > Math.max(current.firstDueAt, options.now)) {
          // A pause can win the race with foreground recovery. Once the plan
          // revision changes, the old claim can no longer correct a fast clock.
          const pending = await transaction.getFirst<{ state: string; dueAt: number; occurrenceId: string }>(`
            SELECT state, dueAt, occurrenceId FROM agent_task_schedule_claims
            WHERE planId = ? AND planRevision = ? AND state NOT IN ('succeeded', 'failed', 'cancelled')`,
          [id, current.revision])
          throwIfAborted(options.signal)
          if (pending?.state === 'claimed' && pending.occurrenceId === occurrenceId(id, current.revision, pending.dueAt)) {
            cursor = correctedCursor(current, pending.dueAt, options.now)
          }
        }
        return write(transaction, { ...input, enabled }, current.revision + 1, cursor)
      })
    },
    async remove(id, expectedRevision, options) {
      checkOperation(options)
      v.parse(identifier, id)
      v.parse(revision, expectedRevision)
      return planTransaction(options, async transaction => {
        const current = await read(transaction, id)
        if (!current || current.revision !== expectedRevision) throw new AgentTaskExecutionPlanConflictError()
        if (await hasClaimStorage(transaction)) {
          // The dispatch transaction serializes with removal. Never infer that
          // an admitted, waiting or uncertain run is safe to cancel or forget.
          const pending = await transaction.getFirst(`SELECT id FROM agent_task_schedule_claims
            WHERE planId = ? AND state NOT IN ('succeeded', 'failed', 'cancelled') LIMIT 1`, [id])
          if (pending) throw new AgentTaskExecutionPlanConflictError()
        }
        throwIfAborted(options.signal)
        await transaction.run('INSERT INTO agent_task_execution_plan_tombstones (id) VALUES (?)', [id])
        const removed = await transaction.run('DELETE FROM agent_task_execution_plans WHERE id = ? AND revision = ?', [id, expectedRevision])
        if (removed.changes !== 1) throw new AgentTaskExecutionPlanConflictError()
      })
    },
    async schedulePlans() { await database(); return schedulePlans },
  }
}
