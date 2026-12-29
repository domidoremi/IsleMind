export const TASK_PLAN_REPEATS = ['once', 'daily', 'weekly'] as const
export type TaskPlanRepeat = typeof TASK_PLAN_REPEATS[number]
export interface AgentTaskPlan {
  readonly id: string
  readonly conversationId: string
  readonly text: string
  readonly dueAt: number
  readonly repeat: TaskPlanRepeat
}

/** A reminder holds only user text. It cannot start a run or grant capabilities. */
export interface AgentTaskPlansPort {
  list(conversationId: string): Promise<readonly AgentTaskPlan[]>
  save(input: Omit<AgentTaskPlan, 'id'>): Promise<void>
  cancel(plan: AgentTaskPlan): Promise<void>
  load(plan: AgentTaskPlan, accept: (text: string) => boolean): Promise<void>
  subscribe(listener: () => void): () => void
}

export function formatTaskPlanTime(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (value: number) => String(value).padStart(2, '0')
  return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-')
    + ' ' + [pad(date.getHours()), pad(date.getMinutes())].join(':')
}

export function parseTaskPlanTime(value: string): number | undefined {
  const fields = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(value.trim())
  if (!fields) return undefined
  const [, year, month, day, hour, minute] = fields.map(Number)
  const timestamp = new Date(year, month - 1, day, hour, minute).getTime()
  // Reject normalized invalid dates and local times skipped by daylight saving.
  return formatTaskPlanTime(timestamp) === fields[0] ? timestamp : undefined
}

/** Advance by local calendar days, skipping missed occurrences without backfilling. */
export function nextTaskPlanTime(plan: AgentTaskPlan, now: number): number | undefined {
  if (plan.repeat === 'once') return undefined
  const days = plan.repeat === 'weekly' ? 7 : 1
  const last = new Date(plan.dueAt), today = new Date(now)
  const ordinal = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000
  const elapsed = Math.floor((ordinal(today) - ordinal(last)) / days)
  const occurrence = (index: number) => new Date(plan.dueAt).setDate(last.getDate() + days * index)
  const next = occurrence(elapsed)
  return next > now ? next : occurrence(elapsed + 1)
}

export class TaskPlansFullError extends Error {}

/** Keep this single local record bounded, including JSON escaping of user text. */
export function decodeAgentTaskPlans(value: unknown): AgentTaskPlan[] {
  if (!Array.isArray(value)) throw new TypeError('invalid_task_plans')
  const ids = new Set<string>()
  let length = 0
  if (value.length > 100) throw new TaskPlansFullError()
  return value.map(item => {
    if (!item || typeof item !== 'object') throw new TypeError('invalid_task_plan')
    const { id, conversationId, text, dueAt, repeat } = item
    if (typeof id !== 'string' || !id.trim() || id.length > 128 || ids.has(id)
      || typeof conversationId !== 'string' || !conversationId.trim() || conversationId.length > 512
      || typeof text !== 'string' || !text.trim() || text.length > 32_000
      || !Number.isSafeInteger(dueAt) || dueAt <= 0 || dueAt >= Date.UTC(10000, 0, 1)
      || !TASK_PLAN_REPEATS.includes(repeat)) throw new TypeError('invalid_task_plan')
    ids.add(id)
    length += text.length
    if (length > 200_000) throw new TaskPlansFullError()
    return { id, conversationId, text, dueAt, repeat }
  })
}

export function createAgentTaskPlans(deps: {
  now(): number
  createId(): string
  read(): Promise<AgentTaskPlan[] | null>
  write(plans: AgentTaskPlan[]): Promise<void>
  remove(): Promise<void>
  runExclusive?<T>(work: () => Promise<T>): Promise<T>
}): AgentTaskPlansPort & { clear(): Promise<void> } {
  const listeners = new Set<() => void>()
  let pending = Promise.resolve()
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = pending.then(() => deps.runExclusive ? deps.runExclusive(work) : work())
    pending = result.then(() => undefined, () => undefined)
    return result
  }
  async function persist(items: AgentTaskPlan[]) {
    if (items.length) await deps.write(decodeAgentTaskPlans(items))
    else await deps.remove()
    listeners.forEach(listener => listener())
  }
  function consume(plan: AgentTaskPlan, accept?: (text: string) => boolean) {
    return enqueue(async () => {
      const items = await deps.read() ?? []
      // Recheck the exact occurrence before accepting a potentially stale UI action.
      const index = items.findIndex(item => item.id === plan.id && item.conversationId === plan.conversationId
        && item.dueAt === plan.dueAt && item.repeat === plan.repeat && item.text === plan.text)
      if (index < 0) throw new Error('task_plan_unavailable')
      const current = items[index]
      const now = deps.now()
      if (accept && (now < current.dueAt || !accept(current.text))) throw new Error('task_plan_not_loaded')
      const dueAt = accept && nextTaskPlanTime(current, now)
      if (dueAt === undefined) items.splice(index, 1)
      else items[index] = { ...current, dueAt }
      await persist(items)
    })
  }
  return {
    list: conversationId => enqueue(async () => (await deps.read() ?? [])
      .filter(item => item.conversationId === conversationId).sort((a, b) => a.dueAt - b.dueAt)),
    save: input => enqueue(async () => {
      const items = await deps.read() ?? []
      if (input.dueAt <= deps.now()) throw new Error('task_plan_must_be_future')
      await persist([...items, { ...input, id: deps.createId() }])
    }),
    cancel: plan => consume(plan),
    load: (plan, accept) => consume(plan, accept),
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    clear: () => enqueue(() => persist([])),
  }
}
