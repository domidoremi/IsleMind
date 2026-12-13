import {
  createTaskId,
  err,
  ok,
  type JsonRecord,
  type Result,
  type TaskId,
} from '@/core'
import type {
  ConfirmTaskInput,
  CreateTaskInput,
  ExecuteTaskInput,
  Task,
  TaskArtifact,
  TaskEffectIntent,
  TaskEffectReceipt,
  TaskEffectRecorder,
  TaskExecutionResult,
  TaskJournalEntry,
  TaskJournalEventType,
  TaskPersistence,
  TaskPolicyDecision,
  TaskRuntime,
  TaskRuntimeDependencies,
  TaskRuntimeErrorCode,
} from './contracts'
import { freezeTaskEffectIntent, freezeTaskEffectReceipt, MAX_TASK_EFFECTS, summarizeTaskEffects } from './application/taskEffect'

const TASK_TEXT_LIMIT = 2_000
const TASK_ARTIFACT_LIMIT = 32

interface ActiveTask {
  task: Task
  controller: AbortController
  cancellationRequested: boolean
  cancellationWrite?: Promise<Task>
  writeTail: Promise<void>
  detachExternalCancellation?: () => void
}

// Tool invocations and startup recovery use separate runtimes over one store.
// Keep the executor's own clock and journal observer when another caller cancels it.
class TaskActivity {
  readonly activeTasks = new Map<TaskId, { active: ActiveTask; dependencies: TaskRuntimeDependencies }>()
  // Reserve before the first asynchronous read. A second invocation must not
  // replace the active cancellation controller while admission is in flight.
  readonly startingTasks = new Map<TaskId, Promise<void>>()
  // A queued task has no active controller yet. Share its cancellation from
  // the first read through the terminal write, including persistence errors.
  readonly pendingCancellations = new Map<TaskId, ReturnType<TaskRuntime['cancel']>>()
}

const activityByStore = new WeakMap<TaskPersistence, TaskActivity>()

export function createTaskRuntime(dependencies: TaskRuntimeDependencies): TaskRuntime {
  let activity = activityByStore.get(dependencies.persistence)
  if (!activity) {
    activity = new TaskActivity()
    activityByStore.set(dependencies.persistence, activity)
  }
  const { activeTasks, startingTasks, pendingCancellations } = activity

  async function cancel(taskId: TaskId): ReturnType<TaskRuntime['cancel']> {
    if (!isValidTaskId(taskId)) {
      return err('invalid_request', 'The task ID is invalid.', { retryable: false })
    }
    const starting = startingTasks.get(taskId)
    if (starting) await starting
    const owner = activeTasks.get(taskId)
    if (owner) return cancelTask(owner.active, owner.dependencies)

    const pending = pendingCancellations.get(taskId)
    if (pending) return pending
    const cancellation = Promise.resolve()
      .then(() => cancelPendingTask(taskId, dependencies))
      .finally(() => pendingCancellations.delete(taskId))
    pendingCancellations.set(taskId, cancellation)
    return cancellation
  }

  return {
    async create(input) {
      const normalizedInput = normalizeCreateInput(input)
      if (!normalizedInput) {
        return err('invalid_request', 'The task request is invalid.', { retryable: false })
      }

      try {
        const existing = await dependencies.persistence.findByIdempotencyKey(normalizedInput.idempotencyKey)
        if (existing) return existingTaskResult(existing, normalizedInput)
        if (normalizedInput.legacyIdempotencyKey && await dependencies.persistence.findByIdempotencyKey(normalizedInput.legacyIdempotencyKey)) {
          return err('invalid_request', 'A legacy task may already have executed this operation. Inspect its recorded effects before starting a new request.', { retryable: false })
        }
      } catch {
        return err('persistence_failed', 'The task could not be loaded.', { retryable: true })
      }

      const policy = await evaluatePolicy(dependencies, normalizedInput)
      const task = createInitialTask(dependencies, normalizedInput, policy)
      const entry = createJournalEntry(task, dependencies.clock.now(), 'task.created', {
        status: task.status,
        policyOutcome: policy.outcome,
        policyReasonCode: policy.reasonCode,
        ...(task.runId ? { runId: task.runId } : {}),
      })
      try {
        await dependencies.persistence.appendAndSave(entry, task)
        return ok(task)
      } catch {
        try {
          const existing = await dependencies.persistence.findByIdempotencyKey(normalizedInput.idempotencyKey)
          if (existing) return existingTaskResult(existing, normalizedInput)
        } catch {
          // The original persistence failure remains the useful result.
        }
        return err('persistence_failed', 'The task could not be persisted.', { retryable: true })
      }
    },

    async confirm(taskId, input) {
      if (!isValidTaskId(taskId) || !isValidConfirmation(input)) {
        return err('invalid_request', 'The task confirmation is invalid.', { retryable: false })
      }
      const cancellation = pendingCancellations.get(taskId)
      if (cancellation) return cancelledTransition(cancellation)
      let task: Task | undefined
      try {
        task = await dependencies.persistence.get(taskId)
      } catch {
        return err('persistence_failed', 'The task could not be loaded.', { retryable: true })
      }
      if (!task) return err('task_not_found', 'The task does not exist.', { retryable: false })
      if (task.status !== 'awaiting-confirmation') {
        return err('confirmation_not_required', 'The task is not awaiting confirmation.', { retryable: false })
      }
      if (task.cancellationRequestedAt !== undefined) {
        return cancelledTransition(cancel(taskId))
      }

      const active = createPassiveTask(task)
      try {
        const confirmed = await record(active, dependencies, 'task.confirmed', {
          confirmationRecorded: true,
        }, {
          status: 'queued',
          confirmationConfirmedAt: dependencies.clock.now(),
        })
        return ok(confirmed)
      } catch {
        return err('persistence_failed', 'The task confirmation could not be recorded.', { retryable: true })
      }
    },

    async execute(taskId, executor, input = {}) {
      if (!isValidTaskId(taskId)) {
        return err('invalid_request', 'The task ID is invalid.', { retryable: false })
      }
      if (activeTasks.has(taskId) || startingTasks.has(taskId)) {
        return err('task_already_active', 'The task is already active.', { retryable: false })
      }
      const cancellation = pendingCancellations.get(taskId)
      if (cancellation) return cancelledTransition(cancellation)
      let ready!: () => void
      startingTasks.set(taskId, new Promise<void>(resolve => { ready = resolve }))
      let released = false
      const releaseStart = () => { if (!released) { released = true; startingTasks.delete(taskId); ready() } }
      let task: Task | undefined
      let active: ActiveTask
      try {
        try {
          task = await dependencies.persistence.get(taskId)
        } catch {
          return err('persistence_failed', 'The task could not be loaded.', { retryable: true })
        }
        if (!task) return err('task_not_found', 'The task does not exist.', { retryable: false })
        if (task.status === 'awaiting-confirmation') {
          return err('confirmation_required', 'The task requires confirmation before execution.', { retryable: false })
        }
        if (task.status === 'failed' && task.failure?.code === 'policy_denied') {
          return err('policy_denied', 'The task was denied by policy.', { retryable: false })
        }
        if (task.status !== 'queued') {
          return err('task_not_active', 'The task is not queued for execution.', { retryable: false })
        }
        if (task.cancellationRequestedAt !== undefined || input.cancellationSignal?.aborted) {
          releaseStart()
          return cancel(taskId)
        }

        active = createPassiveTask(task)
        activeTasks.set(taskId, { active, dependencies })
      } finally { releaseStart() }
      try {
        await record(active, dependencies, 'task.started', {}, {
          status: 'running',
          startedAt: dependencies.clock.now(),
        })
        attachExternalCancellation(active, dependencies, input)
        if (active.cancellationRequested || active.controller.signal.aborted) {
          const cancelled = await finishCancelled(active, dependencies)
          return err('cancelled', 'The task was cancelled.', { retryable: true, details: { taskId: cancelled.id } })
        }

        let execution: TaskExecutionResult
        const effects = createEffectRecorder(active, dependencies, () => activeTasks.get(taskId)?.active === active)
        try {
          try {
            execution = await executor.execute(active.task, { signal: active.controller.signal, effects: effects.recorder })
          } finally {
            // Drain even when the executor throws or forgets to await a write.
            // Closing revokes old callbacks before committing a terminal state.
            await effects.close()
          }
        } catch (error) {
          if (error instanceof TaskPersistenceFailure) throw error
          if (active.cancellationRequested) {
            const cancelled = await finishCancelled(active, dependencies)
            return err('cancelled', 'The task was cancelled.', { retryable: true, details: { taskId: cancelled.id } })
          }
          const failed = await finishFailed(active, dependencies, 'executor_failed', 'The task executor failed.')
          return err('executor_failed', failed.failure?.message ?? 'The task executor failed.', {
            retryable: true,
            details: { taskId: failed.id },
          })
        }

        if (active.cancellationRequested) {
          const cancelled = await finishCancelled(active, dependencies)
          return err('cancelled', 'The task was cancelled.', { retryable: true, details: { taskId: cancelled.id } })
        }

        const artifacts = normalizeArtifacts(execution.artifacts, active.task.artifacts, dependencies.clock.now())
        if (!artifacts) {
          const failed = await finishFailed(active, dependencies, 'executor_failed', 'The task executor returned invalid artifact metadata.')
          return err('executor_failed', failed.failure?.message ?? 'The task executor returned invalid artifact metadata.', {
            retryable: false,
            details: { taskId: failed.id },
          })
        }
        for (const artifact of artifacts) {
          await record(active, dependencies, 'task.artifact-recorded', {
            artifactId: artifact.id,
            label: artifact.label,
          }, {
            artifacts: [...active.task.artifacts, artifact],
          })
        }

        const succeeded = await record(active, dependencies, 'task.succeeded', {
          artifactCount: active.task.artifacts.length,
        }, {
          status: 'succeeded',
          completedAt: dependencies.clock.now(),
          result: {
            artifactIds: active.task.artifacts.map((artifact) => artifact.id),
            ...(normalizeSummary(execution.summary) ? { summary: normalizeSummary(execution.summary) } : {}),
          },
        })
        if (succeeded.status !== 'succeeded') {
          const cancelled = await finishCancelled(active, dependencies)
          return err('cancelled', 'The task was cancelled.', { retryable: true, details: { taskId: cancelled.id } })
        }
        return ok(succeeded)
      } catch (error) {
        if (error instanceof TaskPersistenceFailure) {
          // Best-effort terminalization must not manufacture a receipt. When
          // storage accepts a later write, the UI can immediately distinguish
          // missing evidence from an operation that is still executing.
          try {
            if (active.cancellationRequested) await finishCancelled(active, dependencies)
            else await finishFailed(active, dependencies, 'executor_failed', 'Task evidence could not be recorded; inspect local effects before retrying.')
          } catch { /* A fully unavailable journal remains fenced until recovery. */ }
          try {
            const current = await dependencies.persistence.get(taskId)
            if (current?.status === 'cancelled') {
              return err('cancelled', 'The task was cancelled.', { retryable: true, details: { taskId: current.id } })
            }
          } catch { /* Preserve the persistence failure when the durable state is unavailable. */ }
          return err('persistence_failed', 'Task evidence could not be recorded. Inspect the operation before retrying.', { retryable: false })
        }
        if (active.cancellationRequested) {
          try {
            const cancelled = await finishCancelled(active, dependencies)
            return err('cancelled', 'The task was cancelled.', { retryable: true, details: { taskId: cancelled.id } })
          } catch {
            return err('persistence_failed', 'The cancelled task could not be recorded.', { retryable: true })
          }
        }
        return err('persistence_failed', 'The task state could not be recorded.', { retryable: true })
      } finally {
        active.detachExternalCancellation?.()
        activeTasks.delete(taskId)
      }
    },

    cancel,

    async expire(taskId, reason) {
      if (!isValidTaskId(taskId)) {
        return err('invalid_request', 'The task ID is invalid.', { retryable: false })
      }
      if (activeTasks.has(taskId) || startingTasks.has(taskId)) {
        return err('task_not_active', 'An active task cannot be expired directly.', { retryable: false })
      }
      const cancellation = pendingCancellations.get(taskId)
      if (cancellation) return cancelledTransition(cancellation)
      let task: Task | undefined
      try {
        task = await dependencies.persistence.get(taskId)
      } catch {
        return err('persistence_failed', 'The task could not be loaded.', { retryable: true })
      }
      if (!task) return err('task_not_found', 'The task does not exist.', { retryable: false })
      if (task.status !== 'queued' && task.status !== 'awaiting-confirmation') {
        return err('task_not_active', 'The task cannot be expired in its current state.', { retryable: false })
      }
      if (task.cancellationRequestedAt !== undefined) {
        return cancelledTransition(cancel(taskId))
      }
      try {
        const expired = await record(createPassiveTask(task), dependencies, 'task.expired', {
          reason: truncate(reason?.trim() || 'task_expired', 256),
        }, {
          status: 'expired',
          completedAt: dependencies.clock.now(),
        })
        return ok(expired)
      } catch {
        return err('persistence_failed', 'The expired task could not be recorded.', { retryable: true })
      }
    },

    getTask(taskId) {
      return dependencies.persistence.get(taskId)
    },

    async getEffectSummary(taskId) {
      const task = await dependencies.persistence.get(taskId)
      return task ? summarizeTaskEffects(task, await dependencies.persistence.list(taskId)) : undefined
    },

    async recoverInterruptedTasks(options) {
      let tasks: readonly Task[]
      try {
        tasks = await dependencies.persistence.listRecoverable()
      } catch {
        return err('persistence_failed', 'Recoverable tasks could not be loaded.', { retryable: true })
      }
      const recovered: Task[] = []
      for (const task of tasks) {
        if (activeTasks.has(task.id) || startingTasks.has(task.id) || pendingCancellations.has(task.id)) continue
        try {
          // An acknowledged cancellation must survive death between its journal
          // commit and the executor's eventual terminal callback, including the
          // queued/confirmation cancellation path.
          if (task.cancellationRequestedAt !== undefined) {
            recovered.push(await finishCancelled(createPassiveTask(task), dependencies))
          } else if (task.status === 'awaiting-confirmation') {
            recovered.push(await record(createPassiveTask(task), dependencies, 'task.expired', {
              reason: 'confirmation_expired_after_restart',
            }, {
              status: 'expired',
              completedAt: dependencies.clock.now(),
            }))
          } else if (task.status === 'queued' && options?.staleQueuedBefore !== undefined
            && task.createdAt < options.staleQueuedBefore) {
            recovered.push(await record(createPassiveTask(task), dependencies, 'task.expired', {
              reason: 'not_started_before_restart',
            }, {
              status: 'expired',
              completedAt: dependencies.clock.now(),
            }))
          } else if (task.status === 'running') {
            recovered.push(await finishFailed(
              createPassiveTask(task),
              dependencies,
              'interrupted',
              'The task was interrupted before completion and was safely recovered.',
            ))
          }
        } catch {
          // A competing startup/retry can win the journal sequence. Re-read its
          // disposition; never overwrite newer state or turn an already-safe
          // recovery into a persistence failure. A still-pending row is retryable.
          try {
            const current = await dependencies.persistence.get(task.id)
            if (!current) continue
            if (current.status === 'cancelled' || current.status === 'expired'
              || (current.status === 'failed' && current.failure?.code === 'interrupted')) {
              recovered.push(current)
              continue
            }
            if (current.status !== 'queued' && current.status !== 'running' && current.status !== 'awaiting-confirmation') continue
          } catch {
            // Retain a failure unless the current durable disposition is known.
          }
          return err('persistence_failed', 'An interrupted task could not be safely recovered.', { retryable: true })
        }
      }
      return ok(recovered)
    },
  }
}

async function cancelledTransition(cancellation: ReturnType<TaskRuntime['cancel']>): ReturnType<TaskRuntime['cancel']> {
  const result = await cancellation
  if (!result.ok) return result
  return err('cancelled', 'The task was cancelled.', { retryable: true, details: { taskId: result.value.id } })
}

async function cancelPendingTask(taskId: TaskId, dependencies: TaskRuntimeDependencies): ReturnType<TaskRuntime['cancel']> {
  let task: Task | undefined
  try {
    task = await dependencies.persistence.get(taskId)
  } catch {
    return err('persistence_failed', 'The task could not be loaded.', { retryable: true })
  }
  if (!task) return err('task_not_found', 'The task does not exist.', { retryable: false })
  if (task.status !== 'queued' && task.status !== 'awaiting-confirmation') {
    return err('task_not_active', 'The task cannot be cancelled in its current state.', { retryable: false })
  }
  return cancelTask(createPassiveTask(task), dependencies)
}

async function cancelTask(active: ActiveTask, dependencies: TaskRuntimeDependencies): ReturnType<TaskRuntime['cancel']> {
  try {
    return ok(await requestCancellation(active, dependencies, 'caller_requested'))
  } catch {
    return err('persistence_failed', 'The task cancellation could not be recorded.', { retryable: true })
  }
}

async function evaluatePolicy(
  dependencies: TaskRuntimeDependencies,
  input: CreateTaskInput,
): Promise<TaskPolicyDecision> {
  try {
    return normalizePolicy(await dependencies.policyEvaluator.evaluate({
      toolId: input.toolId,
      idempotencyKey: input.idempotencyKey,
      ...(input.runId ? { runId: input.runId } : {}),
    }))
  } catch {
    return { outcome: 'denied', reasonCode: 'policy_evaluation_failed' }
  }
}

function createInitialTask(
  dependencies: TaskRuntimeDependencies,
  input: CreateTaskInput,
  policy: TaskPolicyDecision,
): Task {
  const createdAt = dependencies.clock.now()
  const id = input.taskId ?? createTaskId(dependencies.ids)
  if (policy.outcome === 'denied') {
    return {
      schema: 'islemind.task.v1',
      id,
      ...(input.runId ? { runId: input.runId } : {}),
      toolId: input.toolId,
      idempotencyKey: input.idempotencyKey,
      status: 'failed',
      policy,
      createdAt,
      completedAt: createdAt,
      journalSequence: 1,
      artifacts: [],
      failure: { code: 'policy_denied', message: 'The task was denied by policy.' },
    }
  }
  return {
    schema: 'islemind.task.v1',
    id,
    ...(input.runId ? { runId: input.runId } : {}),
    toolId: input.toolId,
    idempotencyKey: input.idempotencyKey,
    status: policy.outcome === 'requires-confirmation' ? 'awaiting-confirmation' : 'queued',
    policy,
    createdAt,
    ...(policy.outcome === 'requires-confirmation' ? { confirmationRequestedAt: createdAt } : {}),
    journalSequence: 1,
    artifacts: [],
  }
}

function createPassiveTask(task: Task): ActiveTask {
  return {
    task,
    controller: new AbortController(),
    cancellationRequested: task.cancellationRequestedAt !== undefined,
    writeTail: Promise.resolve(),
  }
}

async function record(
  active: ActiveTask,
  dependencies: TaskRuntimeDependencies,
  type: TaskJournalEventType,
  data: JsonRecord,
  patch: Partial<Task> = {},
): Promise<Task> {
  return enqueue(active, async () => {
    // Terminal writes and cancellation are monotonic. A delayed artifact or
    // executor result cannot resurrect a stopped task or report it as success.
    // A still-owned effect may settle after cancellation. Evidence can advance
    // the journal, but never change terminal status or grant further execution.
    const effectReceipt = type === 'task.effect-settled'
    if (isTerminalTask(active.task) && !(effectReceipt && active.task.status === 'cancelled')) {
      if (type === 'task.effect-started') throw new Error('The task no longer admits effects.')
      return active.task
    }
    if (active.cancellationRequested && type !== 'task.cancellation-requested' && type !== 'task.cancelled' && !effectReceipt) {
      throw new Error('The task was cancelled before this state transition.')
    }
    const next = {
      ...active.task,
      ...patch,
      journalSequence: active.task.journalSequence + 1,
    }
    const entry = createJournalEntry(next, dependencies.clock.now(), type, data)
    try {
      await dependencies.persistence.appendAndSave(entry, next)
      active.task = next
      try { dependencies.onRecorded?.(entry, next) } catch { /* Observation cannot change the durable outcome. */ }
      return next
    } catch {
      throw new TaskPersistenceFailure()
    }
  })
}

function createEffectRecorder(active: ActiveTask, dependencies: TaskRuntimeDependencies, current: () => boolean) {
  const effects = new Map<string, 'writing' | 'pending' | 'settled'>()
  let failure: unknown
  let accepting = true
  let nonSuccessful = false
  let tail: Promise<void> = Promise.resolve()
  const serialize = <T>(input: T, freeze: (input: T) => T, work: (input: T) => Promise<void>) => {
    if (!accepting || !current()) return Promise.reject(new Error('Task effect invocation is closed'))
    // Snapshot at admission, not after an asynchronous queue delay.
    let snapshot: T
    try { snapshot = freeze(input) } catch (error) {
      failure ??= error
      active.controller.abort()
      return Promise.reject(error)
    }
    const next = tail.then(() => work(snapshot))
    tail = next.catch(error => {
      if (!failure || error instanceof TaskPersistenceFailure) failure = error
      active.controller.abort()
    })
    return next
  }
  const recorder: TaskEffectRecorder = Object.freeze({
    begin(input: TaskEffectIntent) {
      return serialize(input, freezeTaskEffectIntent, async intent => {
        if (!current() || failure || nonSuccessful || active.controller.signal.aborted || active.task.status !== 'running'
          || effects.has(intent.id) || effects.size >= MAX_TASK_EFFECTS || [...effects.values()].some(state => state !== 'settled')) {
          throw new Error('Task effect dispatch is not admitted')
        }
        effects.set(intent.id, 'writing')
        await record(active, dependencies, 'task.effect-started', { intent: { ...intent } })
        effects.set(intent.id, 'pending')
      })
    },
    settle(input: TaskEffectReceipt) {
      return serialize(input, freezeTaskEffectReceipt, async receipt => {
        // Admission is fenced after an error, but an owned in-flight effect must
        // still be able to record its real outcome (including after cancellation).
        if (!current() || effects.get(receipt.id) !== 'pending') throw new Error('Task effect receipt has no active intent')
        await record(active, dependencies, 'task.effect-settled', { receipt: { ...receipt } })
        effects.set(receipt.id, 'settled')
        if (receipt.status !== 'succeeded') nonSuccessful = true
      })
    },
  })
  return { recorder, async close() {
    accepting = false
    await tail
    if (failure) throw failure
    if (nonSuccessful || [...effects.values()].some(state => state !== 'settled')) {
      throw new Error('Task effects did not complete successfully; inspect durable evidence before retrying.')
    }
  } }
}

function createJournalEntry(task: Task, occurredAt: number, type: TaskJournalEventType, data: JsonRecord): TaskJournalEntry {
  return {
    schema: 'islemind.task-journal-entry.v1',
    taskId: task.id,
    sequence: task.journalSequence,
    type,
    occurredAt,
    ...(Object.keys(data).length ? { data } : {}),
  }
}

async function finishFailed(
  active: ActiveTask,
  dependencies: TaskRuntimeDependencies,
  code: Extract<TaskRuntimeErrorCode, 'executor_failed' | 'interrupted'>,
  message: string,
): Promise<Task> {
  return record(active, dependencies, 'task.failed', { failureCode: code }, {
    status: 'failed',
    completedAt: dependencies.clock.now(),
    failure: { code, message },
  })
}

async function finishCancelled(active: ActiveTask, dependencies: TaskRuntimeDependencies): Promise<Task> {
  return record(active, dependencies, 'task.cancelled', {}, {
    status: 'cancelled',
    completedAt: dependencies.clock.now(),
  })
}

function attachExternalCancellation(
  active: ActiveTask,
  dependencies: TaskRuntimeDependencies,
  input: ExecuteTaskInput,
): void {
  const signal = input.cancellationSignal
  if (!signal) return
  const cancel = () => {
    void requestCancellation(active, dependencies, 'external_signal').catch(() => undefined)
  }
  signal.addEventListener('abort', cancel, { once: true })
  active.detachExternalCancellation = () => signal.removeEventListener('abort', cancel)
  if (signal.aborted) cancel()
}

async function requestCancellation(
  active: ActiveTask,
  dependencies: TaskRuntimeDependencies,
  reason: 'caller_requested' | 'external_signal',
): Promise<Task> {
  if (active.cancellationWrite) return active.cancellationWrite
  if (isTerminalTask(active.task)) return active.task
  active.cancellationRequested = true
  const requested = active.task.cancellationRequestedAt !== undefined
    ? Promise.resolve(active.task)
    : record(active, dependencies, 'task.cancellation-requested', { reason }, { cancellationRequestedAt: dependencies.clock.now() })
  // Acknowledge the durable terminal barrier without waiting for an executor
  // that ignores abort. Keep its live slot until cleanup really settles. A
  // failed write remains retryable; repeated callers await the same write.
  const write = requested.then(() => finishCancelled(active, dependencies))
  active.cancellationWrite = write
  void write.finally(() => { if (active.cancellationWrite === write) active.cancellationWrite = undefined }).catch(() => undefined)
  active.controller.abort()
  return write
}

function isTerminalTask(task: Task): boolean {
  return task.status === 'succeeded' || task.status === 'failed' || task.status === 'cancelled' || task.status === 'expired'
}

function normalizeCreateInput(input: CreateTaskInput): CreateTaskInput | undefined {
  const toolId = typeof input.toolId === 'string' ? input.toolId.trim() : ''
  const idempotencyKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : ''
  const taskId = input.taskId && isValidTaskId(input.taskId) ? input.taskId : undefined
  const runId = input.runId && typeof input.runId === 'string' && input.runId.trim() ? input.runId : undefined
  if (!toolId || toolId.length > 256 || !idempotencyKey || idempotencyKey.length > 512 || (input.taskId && !taskId)) return undefined
  const legacyKey = input.legacyIdempotencyKey
  if (legacyKey !== undefined && (typeof legacyKey !== 'string' || !legacyKey || legacyKey.length > 512
    || legacyKey.trim() !== legacyKey || legacyKey === idempotencyKey)) return undefined
  return {
    toolId,
    idempotencyKey,
    ...(taskId ? { taskId } : {}),
    ...(runId ? { runId } : {}),
    ...(legacyKey ? { legacyIdempotencyKey: legacyKey } : {}),
  }
}

function existingTaskResult(task: Task, input: CreateTaskInput): Result<Task, 'invalid_request'> {
  if (task.toolId !== input.toolId || task.runId !== input.runId || input.taskId !== undefined && task.id !== input.taskId) {
    return err('invalid_request', 'The task idempotency key belongs to a different request.', { retryable: false })
  }
  return ok(task)
}

function normalizePolicy(value: TaskPolicyDecision): TaskPolicyDecision {
  if (!value || typeof value !== 'object' ||
    (value.outcome !== 'allowed' && value.outcome !== 'requires-confirmation' && value.outcome !== 'denied')) {
    return { outcome: 'denied', reasonCode: 'policy_evaluation_invalid' }
  }
  const reasonCode = typeof value.reasonCode === 'string' ? value.reasonCode.trim() : ''
  return {
    outcome: value.outcome,
    reasonCode: truncate(reasonCode || 'policy_reason_missing', 128),
  }
}

function normalizeArtifacts(
  value: readonly TaskArtifact[] | undefined,
  existing: readonly TaskArtifact[],
  createdAt: number,
): readonly TaskArtifact[] | undefined {
  if (!value) return []
  if (!Array.isArray(value) || value.length > TASK_ARTIFACT_LIMIT) return undefined
  const knownIds = new Set(existing.map((artifact) => artifact.id))
  const artifacts: TaskArtifact[] = []
  for (const artifact of value) {
    if (!artifact || typeof artifact !== 'object') return undefined
    const id = typeof artifact.id === 'string' ? artifact.id.trim() : ''
    const label = typeof artifact.label === 'string' ? artifact.label.trim() : ''
    if (!id || !label || id.length > 256 || label.length > 512 || knownIds.has(id)) return undefined
    const uri = typeof artifact.uri === 'string' ? truncate(artifact.uri.trim(), 2_048) : undefined
    const mediaType = typeof artifact.mediaType === 'string' ? truncate(artifact.mediaType.trim(), 256) : undefined
    const checksum = typeof artifact.checksum === 'string' ? truncate(artifact.checksum.trim(), 256) : undefined
    const sizeBytes = typeof artifact.sizeBytes === 'number' && Number.isSafeInteger(artifact.sizeBytes) && artifact.sizeBytes >= 0
      ? artifact.sizeBytes
      : undefined
    artifacts.push({
      id,
      label: truncate(label, 512),
      createdAt,
      ...(uri ? { uri } : {}),
      ...(mediaType ? { mediaType } : {}),
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
      ...(checksum ? { checksum } : {}),
    })
    knownIds.add(id)
  }
  return artifacts
}

function normalizeSummary(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return normalized ? truncate(normalized, TASK_TEXT_LIMIT) : undefined
}

function isValidTaskId(value: unknown): value is TaskId {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256
}

function isValidConfirmation(input: ConfirmTaskInput): boolean {
  return typeof input?.confirmationId === 'string' && input.confirmationId.trim().length > 0 && input.confirmationId.length <= 512
}

function enqueue<Value>(active: ActiveTask, work: () => Promise<Value>): Promise<Value> {
  const next = active.writeTail.then(work, work)
  active.writeTail = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

function truncate(value: string, limit: number): string {
  return value.length <= limit ? value : value.slice(0, limit)
}

class TaskPersistenceFailure extends Error {
  constructor() {
    super('Task persistence failed.')
    this.name = 'TaskPersistenceFailure'
  }
}
