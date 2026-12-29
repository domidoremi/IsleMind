import { createAgentTaskScheduleRunPort } from './agentTaskScheduleRunPort'
import type { AgentTaskRuntime } from './agentTaskRuntime'
import type { AssistantRun } from '@/modules/assistant-runtime'
import type { AgentTaskExecutionPlan, SqliteAgentTaskScheduleStore } from '@/modules/tasks'

const identity = { id: 'claim-a', planId: 'plan-a', occurrenceId: 'schedule:v1:plan-a:1:1000', runId: 'run-a' }
const plan: AgentTaskExecutionPlan = { id: 'plan-a', revision: 1, nextDueAt: null, agentId: 'agent-a', agentRevision: 3,
  conversationId: 'conversation-a', text: 'Synthetic task', firstDueAt: 1_000, repeat: 'once', timeZone: 'UTC',
  analysisOnly: true, enabled: true }
type Recorded = NonNullable<Awaited<ReturnType<SqliteAgentTaskScheduleStore['readOccurrence']>>>
const recorded: Recorded = { claim: { ...identity, revision: 2, state: 'dispatching' },
  occurrence: { planId: identity.planId, planRevision: 1, occurrenceId: identity.occurrenceId, dueAt: 1_000 }, reason: null }
// The port observes identity/status only. Run validity and execution belong to
// the owning Harness; these unit fixtures do not execute a model or application.
const run = { id: identity.runId, status: 'running' } as AssistantRun

function fixture() {
  const state = { active: true, foreground: true, now: 1_000 }
  const readOccurrence = jest.fn<ReturnType<SqliteAgentTaskScheduleStore['readOccurrence']>, [string]>(async () => recorded)
  const getPlan = jest.fn<Promise<AgentTaskExecutionPlan | null>, [string, AbortSignal?]>(async () => plan)
  const get = jest.fn<ReturnType<AgentTaskRuntime['get']>, [string]>(async () => run)
  const start = jest.fn<ReturnType<AgentTaskRuntime['start']>, Parameters<AgentTaskRuntime['start']>>(async (_input, scheduled) => {
    await scheduled?.assertCurrent()
    scheduled?.onAdmissionStarted?.()
    return run
  })
  const port = createAgentTaskScheduleRunPort({ claims: { readOccurrence }, plans: { get: getPlan }, tasks: { get, start },
    clock: { now: () => state.now }, isActive: () => state.active, isForeground: () => state.foreground })
  return { state, readOccurrence, getPlan, get, start, port }
}

test('launches the persisted explicit binding with its fixed run ID and rechecks it after preparation', async () => {
  const f = fixture(), signal = new AbortController().signal
  expect(await f.port.launch(identity, { signal })).toEqual({ runId: identity.runId })
  expect(f.start).toHaveBeenCalledTimes(1)
  expect(f.start).toHaveBeenCalledWith({ conversationId: plan.conversationId, agentId: plan.agentId, text: plan.text },
    { runId: identity.runId, agentRevision: 3, analysisOnly: true, signal,
      assertCurrent: expect.any(Function), onAdmissionStarted: expect.any(Function), onPreparationRejected: expect.any(Function) })
  expect(f.readOccurrence).toHaveBeenCalledTimes(2)
  expect(f.getPlan).toHaveBeenNthCalledWith(2, plan.id, signal)
})

test('a rollback during binding reads defers preparation before calling the public starter', async () => {
  const f = fixture()
  f.getPlan.mockImplementationOnce(async () => { f.state.now = 999; return plan })
  await expect(f.port.launch(identity, {})).resolves.toEqual({ runId: identity.runId, kind: 'not-started' })
  expect(f.start).not.toHaveBeenCalled()
})

test('preserves a different admitted run identity for the coordinator to reject', async () => {
  const f = fixture()
  f.start.mockResolvedValueOnce({ ...run, id: 'another-run' as AssistantRun['id'] })
  expect(await f.port.launch(identity, {})).toEqual({ runId: 'another-run' })
})

test.each([
  null,
  { ...recorded, claim: { ...recorded.claim, id: 'another-claim' } },
  { ...recorded, claim: { ...recorded.claim, planId: 'another-plan' } },
  { ...recorded, claim: { ...recorded.claim, occurrenceId: 'another-occurrence' } },
  { ...recorded, claim: { ...recorded.claim, runId: 'another-run' } },
  { ...recorded, claim: { ...recorded.claim, state: 'accepted' as const } },
])('does not launch an absent, replaced or already admitted claim (%j)', async value => {
  const f = fixture()
  f.readOccurrence.mockResolvedValueOnce(value)
  await expect(f.port.launch(identity, {})).resolves.toEqual({ runId: identity.runId, kind: 'preparation-failed' })
  expect(f.getPlan).not.toHaveBeenCalled()
  expect(f.start).not.toHaveBeenCalled()
})

test.each([null, { ...plan, enabled: false }, { ...plan, revision: 2 }])(
  'does not launch an absent, disabled or revised plan (%j)', async value => {
    const f = fixture()
    f.getPlan.mockResolvedValueOnce(value)
    await expect(f.port.launch(identity, {})).resolves.toEqual({ runId: identity.runId, kind: 'preparation-failed' })
    expect(f.start).not.toHaveBeenCalled()
  },
)

test('rejects a changed claim revision before the shared starter can call Harness', async () => {
  const f = fixture()
  f.readOccurrence.mockResolvedValueOnce(recorded).mockResolvedValueOnce({ ...recorded,
    claim: { ...recorded.claim, revision: recorded.claim.revision + 1 } })
  await expect(f.port.launch(identity, {})).resolves.toEqual({ runId: identity.runId, kind: 'preparation-failed' })
  expect(f.start).toHaveBeenCalledTimes(1)
})

test.each([{ ...plan, enabled: false }, { ...plan, revision: 2 }])('rechecks an edited plan after preparation (%j)', async value => {
  const f = fixture()
  f.getPlan.mockResolvedValueOnce(plan).mockResolvedValueOnce(value)
  await expect(f.port.launch(identity, {})).resolves.toEqual({ runId: identity.runId, kind: 'preparation-failed' })
  expect(f.start).toHaveBeenCalledTimes(1)
})

test.each(['claim', 'plan'] as const)('reports a %s preparation read failure without starting or fabricating run absence', async stage => {
  const f = fixture(), error = new Error('Synthetic binding read failure')
  if (stage === 'claim') f.readOccurrence.mockRejectedValueOnce(error)
  else f.getPlan.mockRejectedValueOnce(error)
  await expect(f.port.launch(identity, {})).resolves.toEqual({ runId: identity.runId, kind: 'preparation-failed' })
  expect(f.start).not.toHaveBeenCalled()
})

test.each(['active', 'foreground'] as const)('returns an unstarted receipt without reading when %s ownership is absent', async field => {
  const f = fixture()
  f.state[field] = false
  await expect(f.port.launch(identity, {})).resolves.toEqual({ runId: identity.runId, kind: 'not-started' })
  expect(f.readOccurrence).not.toHaveBeenCalled()
  expect(f.start).not.toHaveBeenCalled()
})

test.each(['claim', 'plan'] as const)('does not start after cancellation while reading the %s', async stage => {
  const f = fixture(), controller = new AbortController(), error = new Error('Synthetic admission cancellation')
  if (stage === 'claim') f.readOccurrence.mockImplementationOnce(async () => { controller.abort(error); return recorded })
  else f.getPlan.mockImplementationOnce(async () => { controller.abort(error); return plan })
  await expect(f.port.launch(identity, { signal: controller.signal })).resolves.toEqual({ runId: identity.runId, kind: 'not-started' })
  expect(f.start).not.toHaveBeenCalled()
})

test('returns an unstarted receipt when preparation loses foreground before the final binding check', async () => {
  const f = fixture()
  f.start.mockImplementationOnce(async (_input, scheduled) => {
    f.state.foreground = false
    await scheduled?.assertCurrent()
    return run
  })
  await expect(f.port.launch(identity, {})).resolves.toEqual({ runId: identity.runId, kind: 'not-started' })
  expect(f.readOccurrence).toHaveBeenCalledTimes(1)
})

test('reports a rejected preparation before the Harness boundary without retrying it', async () => {
  const f = fixture(), error = new Error('Agent definition is unavailable')
  f.start.mockRejectedValueOnce(error)
  await expect(f.port.launch(identity, {})).resolves.toEqual({ runId: identity.runId, kind: 'preparation-failed' })
  expect(f.start).toHaveBeenCalledTimes(1)
})

test.each(['agent-unavailable', 'conversation-unavailable', 'conversation-scope-changed'] as const)('retains %s when backgrounding interrupts preparation', async reason => {
  const f = fixture(), controller = new AbortController()
  f.start.mockImplementationOnce(async (_input, scheduled) => {
    scheduled?.onPreparationRejected?.(reason)
    controller.abort()
    f.state.foreground = false
    throw new Error('Synthetic binding mismatch')
  })
  expect(await f.port.launch(identity, { signal: controller.signal })).toEqual({
    runId: identity.runId, kind: 'preparation-failed', reason,
  })
})

test.each(['agent-unavailable', 'conversation-unavailable', 'conversation-scope-changed'] as const)('a late %s cannot prove non-admission once Harness was invoked', async reason => {
  const f = fixture(), error = new Error('Synthetic lost reply')
  f.start.mockImplementationOnce(async (_input, scheduled) => {
    await scheduled?.assertCurrent()
    scheduled?.onAdmissionStarted?.()
    scheduled?.onPreparationRejected?.(reason)
    throw error
  })
  await expect(f.port.launch(identity, {})).rejects.toBe(error)
})

test.each(['active', 'foreground', 'cancelled', 'none'] as const)(
  'never reports unstarted after the Harness invocation boundary even when %s interrupts a lost reply', async interruption => {
    const f = fixture(), controller = new AbortController(), error = new Error('Synthetic lost admission reply')
    f.start.mockImplementationOnce(async (_input, scheduled) => {
      await scheduled?.assertCurrent()
      scheduled?.onAdmissionStarted?.()
      if (interruption === 'cancelled') controller.abort(error)
      else if (interruption !== 'none') f.state[interruption] = false
      throw error
    })
    await expect(f.port.launch(identity, { signal: controller.signal })).rejects.toBe(error)
    expect(f.start).toHaveBeenCalledTimes(1)
  },
)

test('a confirmed pre-creation refusal after admission started is never requeued on backgrounding', async () => {
  const f = fixture(), controller = new AbortController()
  f.start.mockImplementationOnce(async (_input, scheduled) => {
    await scheduled?.assertCurrent()
    scheduled?.onAdmissionStarted?.()
    controller.abort()
    scheduled?.onPreparationRejected?.()
    throw new Error('Synthetic request preparation failure')
  })
  expect(await f.port.launch(identity, { signal: controller.signal })).toEqual({ runId: identity.runId, kind: 'preparation-failed' })
})

test('tracks admission per invocation rather than attaching proof to a reused error', async () => {
  const f = fixture(), controller = new AbortController(), error = new Error('Synthetic reused interruption')
  f.start.mockImplementationOnce(async (_input, scheduled) => {
    scheduled?.onAdmissionStarted?.()
    f.state.foreground = false
    throw error
  })
  await expect(f.port.launch(identity, {})).rejects.toBe(error)
  f.state.foreground = true
  f.start.mockImplementationOnce(async () => { controller.abort(error); throw error })
  await expect(f.port.launch(identity, { signal: controller.signal })).resolves.toEqual({ runId: identity.runId, kind: 'not-started' })
  expect(f.start).toHaveBeenCalledTimes(2)
})

test('reads durable status without granting launch authority and only maps successful absence to null', async () => {
  const f = fixture()
  f.state.active = false
  f.state.foreground = false
  expect(await f.port.read(identity.runId, {})).toEqual({ runId: identity.runId, status: 'running' })
  f.get.mockResolvedValueOnce(undefined)
  expect(await f.port.read('missing', {})).toBeNull()
  f.get.mockResolvedValueOnce({ ...run, id: 'different-run' as AssistantRun['id'], status: 'failed' })
  expect(await f.port.read(identity.runId, {})).toEqual({ runId: 'different-run', status: 'failed' })
  expect(f.start).not.toHaveBeenCalled()
})

test('propagates an unreadable durable run and cancellation during observation', async () => {
  const f = fixture(), error = new Error('Synthetic unreadable run')
  f.get.mockRejectedValueOnce(error)
  await expect(f.port.read(identity.runId, {})).rejects.toBe(error)
  const controller = new AbortController()
  f.get.mockImplementationOnce(async () => { controller.abort(error); return run })
  await expect(f.port.read(identity.runId, { signal: controller.signal })).rejects.toBe(error)
})

test('pre-cancellation prevents both lookup and preparation', async () => {
  const f = fixture(), controller = new AbortController(), error = new Error('Synthetic pre-cancellation')
  controller.abort(error)
  await expect(f.port.launch(identity, { signal: controller.signal })).resolves.toEqual({ runId: identity.runId, kind: 'not-started' })
  await expect(f.port.read(identity.runId, { signal: controller.signal })).rejects.toBe(error)
  expect(f.get).not.toHaveBeenCalled()
  expect(f.readOccurrence).not.toHaveBeenCalled()
  expect(f.start).not.toHaveBeenCalled()
})
