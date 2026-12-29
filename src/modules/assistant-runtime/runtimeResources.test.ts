import { describe, expect, it } from '@jest/globals'
import { asAssistantRunId, asContextSnapshotId, CHAT_REQUEST_SCHEMA, type ChatRequest, type StreamEvent } from '@/core'
import type { ProviderGateway } from '@/modules/providers'
import { createExecutionResources, ExecutionResourceError } from '@/modules/tasks'
import type { AssistantModelOperationSession, AssistantRunGovernance, AssistantRunProjection } from './contracts'
import { createAssistantRuntime } from './runtime'
import { createInMemoryRunStore } from './testing/inMemoryRunStore'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}

const request: ChatRequest = { schema: CHAT_REQUEST_SCHEMA, conversationId: 'conversation', providerId: 'provider', model: 'model',
  messages: [{ id: 'user', role: 'user', text: 'work' }], generationParameterSources: {} }
const context = { schema: 'islemind.context-snapshot.v1' as const, id: asContextSnapshotId('context'), createdAt: 1,
  conversationMessageIds: [], memoryIds: [], knowledgeSourceIds: [], attachmentIds: [], approvedToolContextIds: [] }
const id = asAssistantRunId('resource-run')

function fixture(gateway: ProviderGateway, maxTextBytes = 8 * 1024 * 1024, maxOutputChars?: number) {
  const resources = createExecutionResources({ maxTextBytes })
  const persistence = createInMemoryRunStore()
  const governance: AssistantRunGovernance = {
    reserveText: resources.reserveText,
    reserveStopText: resources.reserveStopText,
    async created() {}, async lifecycle() {}, async beforeAttempt() {},
    admissionPauseReason: (error) => error instanceof ExecutionResourceError ? 'memory_pressure' : undefined,
  }
  const runtime = createAssistantRuntime({ persistence, governance, providerGateway: gateway,
    clock: { now: () => 1 }, ids: { next: () => 'unused' }, options: { maxOutputChars } })
  return { resources, persistence, governance, runtime }
}

describe('Harness run ID admission', () => {
  it('rejects steering as soon as cancellation starts, before the request is persisted', async () => {
    const entered = deferred(); const finish = deferred()
    const fx = fixture({ describe: () => undefined, async *stream() { entered.resolve(); await finish.promise } })
    const execution = fx.runtime.execute({ runId: id, request, context })
    await entered.promise
    const cancellation = fx.runtime.cancel(id)
    const steering = fx.runtime.steer(id, 'Too late')
    finish.resolve()

    expect(await cancellation).toMatchObject({ ok: true, value: { status: 'cancelled' } })
    expect(await execution).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(await steering).toMatchObject({ ok: false, error: { code: 'run_not_active' } })
    expect((await fx.persistence.list(id)).map(entry => entry.type)).not.toContain('run.steered')
  })

  it('rejects steering on a stored run whose cancellation has not finished', async () => {
    const entered = deferred(); const finish = deferred()
    const fx = fixture({ describe: () => undefined, async *stream() { entered.resolve(); await finish.promise } })
    const execution = fx.runtime.execute({ runId: id, request, context })
    await entered.promise
    await fx.runtime.pause(id)
    finish.resolve(); await execution
    const paused = await fx.persistence.get(id)
    if (!paused || paused.status !== 'paused') throw new Error('Expected a paused run')
    await fx.persistence.save({ ...paused, cancellationRequestedAt: 0 })

    expect(await fx.runtime.steer(id, 'Too late')).toMatchObject({ ok: false, error: { code: 'run_not_active' } })
    expect((await fx.persistence.list(id)).map(entry => entry.type)).not.toContain('run.steered')
    expect(await fx.runtime.cancel(id)).toMatchObject({ ok: true, value: { status: 'cancelled', cancellationRequestedAt: 0 } })
  })

  it('finishes a paused cancellation during recovery even when its saved timestamp is zero', async () => {
    const entered = deferred(); const finish = deferred()
    let dispatched = 0
    const fx = fixture({ describe: () => undefined, async *stream() { dispatched++; entered.resolve(); await finish.promise } })
    const append = fx.persistence.appendAndSave.bind(fx.persistence)
    const execution = fx.runtime.execute({ runId: id, request, context })
    try {
      await entered.promise
      await fx.runtime.pause(id)
      finish.resolve(); await execution
      const paused = await fx.persistence.get(id)
      if (!paused || paused.status !== 'paused') throw new Error('Expected a paused run')
      expect(await fx.runtime.recoverInterruptedRuns()).toMatchObject({ ok: true, value: [] })
      await fx.persistence.save({ ...paused, cancellationRequestedAt: 0 })
      fx.persistence.appendAndSave = async (...args) => {
        if (args[0].type === 'run.cancelled') throw new Error('Recovery persistence failed')
        return append(...args)
      }
      expect(await fx.runtime.recoverInterruptedRuns()).toMatchObject({ ok: false, error: { code: 'persistence_failed', retryable: true } })
      expect(await fx.persistence.get(id)).toEqual({ ...paused, cancellationRequestedAt: 0 })
      fx.persistence.appendAndSave = append

      expect(await fx.runtime.recoverInterruptedRuns()).toMatchObject({ ok: true, value: [{ id, status: 'cancelled', cancellationRequestedAt: 0 }] })
      expect((await fx.persistence.list(id)).at(-1)?.type).toBe('run.cancelled')
      expect(await fx.runtime.recoverInterruptedRuns()).toMatchObject({ ok: true, value: [] })
      expect(dispatched).toBe(1)
    } finally { fx.persistence.appendAndSave = append; finish.resolve(); await execution }
  })

  it('rejects a cross-entry duplicate before persistence lookup and keeps cancellation attached to the admitted run', async () => {
    const lookupStarted = deferred(); const finishLookup = deferred(); const providerStarted = deferred()
    const fx = fixture({ describe: () => undefined, async *stream(_request, { signal }) {
      providerStarted.resolve()
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => resolve(), { once: true })
      })
    } })
    const get = fx.persistence.get
    fx.persistence.get = async (runId) => {
      lookupStarted.resolve()
      await finishLookup.promise
      return get(runId)
    }

    const execution = fx.runtime.execute({ runId: id, request, context })
    await lookupStarted.promise
    const duplicate = await fx.runtime.executeActivity({ runId: id, kind: 'chat', conversationId: request.conversationId,
      providerId: request.providerId, model: request.model, request, context,
      executor: { async execute() { throw new Error('Duplicate activity must not execute') } } })
    expect(duplicate).toMatchObject({ ok: false, error: { code: 'run_already_exists' } })

    finishLookup.resolve()
    await providerStarted.promise
    const cancellation = await fx.runtime.cancel(id)
    expect(cancellation.ok && cancellation.value.status).toBe('cancelled')
    expect(await execution).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect((await fx.persistence.get(id))?.status).toBe('cancelled')
    expect((await fx.persistence.list(id)).map((entry) => entry.type)).toEqual([
      'run.created', 'run.started', 'run.checkpointed', 'run.cancellation-requested', 'run.cancelled',
    ])
  })

  it.each(['execute', 'executeActivity'] as const)(
    'keeps a persisted run created by %s active during ordinary and governance recovery', async entryPoint => {
      const created = deferred()
      const continueStarting = deferred()
      const fx = fixture({ describe: () => undefined, async *stream() {} })
      const governanceRecoveryStates: boolean[] = []
      fx.governance.recoverInterrupted = async isActiveRoot => {
        governanceRecoveryStates.push(isActiveRoot(id))
      }
      const onPersisted: AssistantRunProjection = async ({ journalEntry }) => {
        if (journalEntry.type !== 'run.created') return
        created.resolve()
        await continueStarting.promise
      }

      const execution = entryPoint === 'execute'
        ? fx.runtime.execute({ runId: id, request, context, onPersisted })
        : fx.runtime.executeActivity({ runId: id, kind: 'chat', conversationId: request.conversationId,
          providerId: request.providerId, model: request.model, request, context, onPersisted,
          executor: { async execute() { return { outputText: 'activity result' } } } })

      await created.promise
      const recovery = await fx.runtime.recoverInterruptedRuns()
      expect(governanceRecoveryStates).toEqual([true])
      expect(recovery).toMatchObject({ ok: true, value: [] })
      expect(await fx.persistence.get(id)).toMatchObject({ status: 'queued' })

      continueStarting.resolve()
      expect(await execution).toMatchObject({ ok: true, value: { status: 'succeeded' } })
      expect((await fx.persistence.list(id)).map(entry => entry.type)).toEqual([
        'run.created', 'run.started', ...(entryPoint === 'execute' ? ['run.checkpointed'] : []), 'run.succeeded',
      ])
    },
  )

  it.each(['execute', 'executeActivity'] as const)(
    'defers %s control until its persisted creation is published as active', async entryPoint => {
      for (const action of ['cancel', 'pause', 'steer'] as const) {
        const created = deferred()
        const continueStarting = deferred()
        const fx = fixture({ describe: () => undefined, async *stream() {} })
        const onPersisted: AssistantRunProjection = async ({ journalEntry }) => {
          if (journalEntry.type !== 'run.created') return
          created.resolve()
          await continueStarting.promise
        }
        const execution = entryPoint === 'execute'
          ? fx.runtime.execute({ runId: id, request, context, onPersisted })
          : fx.runtime.executeActivity({ runId: id, kind: 'chat', conversationId: request.conversationId,
            providerId: request.providerId, model: request.model, request, context, onPersisted,
            executor: { async execute() { return { outputText: 'activity result' } } } })

        await created.promise
        const control = action === 'cancel'
          ? await fx.runtime.cancel(id)
          : action === 'pause'
            ? await fx.runtime.pause(id)
            : await fx.runtime.steer(id, 'Change direction after startup.')
        expect(control).toMatchObject({ ok: false, error: { code: 'run_already_exists', retryable: true } })
        expect(await fx.persistence.get(id)).toMatchObject({ status: 'queued' })

        continueStarting.resolve()
        expect(await execution).toMatchObject({ ok: true, value: { status: 'succeeded' } })
      }
    },
  )

  it('does not accept steering on a self-contained external activity that can finish without another dispatch', async () => {
    const fx = fixture({ describe: () => undefined, async *stream() {} })
    const entered = deferred(); const release = deferred()
    const execution = fx.runtime.executeActivity({ runId: id, kind: 'chat', conversationId: request.conversationId,
      providerId: request.providerId, model: request.model, request, context,
      executor: { async execute() { entered.resolve(); await release.promise; return { outputText: 'original' } } } })
    await entered.promise
    try {
      expect(fx.runtime.canSteerLiveRun?.(id)).toBe(false)
      expect(await fx.runtime.steer(id, 'do not lose this')).toMatchObject({ ok: false, error: { code: 'run_not_active' } })
    } finally { release.resolve() }
    expect(await execution).toMatchObject({ ok: true, value: { status: 'succeeded' } })
  })

  it('releases the reserved ID when persistence lookup fails so the same ID can be retried', async () => {
    const fx = fixture({ describe: () => undefined, async *stream() {} })
    const get = fx.persistence.get
    let failLookup = true
    fx.persistence.get = async (runId) => {
      if (failLookup) {
        failLookup = false
        throw new Error('Temporary persistence failure')
      }
      return get(runId)
    }

    expect(await fx.runtime.execute({ runId: id, request, context })).toMatchObject({
      ok: false, error: { code: 'persistence_failed' },
    })
    expect((await fx.runtime.execute({ runId: id, request, context })).ok).toBe(true)
    expect((await fx.persistence.get(id))?.status).toBe('succeeded')
  })
})

describe('Harness managed text lifecycle', () => {
  it('refuses an oversized raw provider delta before output truncation or checkpoint retention', async () => {
    const fx = fixture({ describe: () => undefined, async *stream() {
      yield { type: 'text-delta', text: 'x'.repeat(5 * 1024 * 1024) }
    } })
    const result = await fx.runtime.execute({ runId: id, request, context })
    expect(result.ok && result.value.status).toBe('paused')
    expect((await fx.persistence.get(id))?.lifecycleCheckpoint?.waitingReason).toBe('memory_pressure')
    expect((await fx.persistence.list(id)).some((entry) => entry.type === 'stream.event')).toBe(false)
    expect((await fx.persistence.get(id))?.checkpoint?.outputText ?? '').toBe('')
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it('holds the full raw event reservation across the checkpoint persistence await', async () => {
    const entered = deferred(); const saved = deferred()
    const size = 50_000
    const fx = fixture({ describe: () => undefined, async *stream() {
      yield { type: 'text-delta', text: 'x'.repeat(size) }
    } })
    const append = fx.persistence.appendAndSave
    fx.persistence.appendAndSave = async (...args) => {
      if (args[0].type === 'stream.event') { entered.resolve(); await saved.promise }
      return append(...args)
    }
    const execution = fx.runtime.execute({ runId: id, request, context })
    await entered.promise
    // Raw event copies and retained output are independent simultaneous slots.
    expect(fx.resources.retainedTextBytes).toBeGreaterThanOrEqual(size * (6 + 8))
    saved.resolve()
    expect((await execution).ok).toBe(true)
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it('can cancel a fully exited paused run under critical pressure without admitting steer, resume or new work', async () => {
    const entered = deferred(); const finish = deferred()
    let attempts = 0
    const fx = fixture({ describe: () => undefined, async *stream() {
      attempts++; entered.resolve(); await finish.promise
    } })
    const execution = fx.runtime.execute({ runId: id, request, context })
    await entered.promise
    expect((await fx.runtime.pause(id)).ok).toBe(true)
    finish.resolve(); await execution
    // Drain the async iterator's queued return after its outstanding next.
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(fx.resources.retainedTextBytes).toBe(0)
    fx.resources.setPressure(true)
    expect((await fx.runtime.steer(id, 'new instruction')).ok).toBe(false)
    expect((await fx.runtime.resume({ runId: id })).ok).toBe(false)
    expect((await fx.runtime.execute({ runId: asAssistantRunId('new-run'), request, context })).ok).toBe(false)
    const result = await fx.runtime.cancel(id)
    expect(result.ok && result.value.status).toBe('cancelled')
    expect(attempts).toBe(1)
    expect((await fx.persistence.get(id))?.status).toBe('cancelled')
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it('reports a stop persistence failure rather than bypassing an exhausted shared text cap', async () => {
    const entered = deferred(); const finish = deferred()
    const maxBytes = 64_000
    const fx = fixture({ describe: () => undefined, async *stream() { entered.resolve(); await finish.promise } }, maxBytes)
    const execution = fx.runtime.execute({ runId: id, request, context })
    await entered.promise
    await fx.runtime.pause(id)
    finish.resolve(); await execution
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(fx.resources.retainedTextBytes).toBe(0)
    const full = fx.resources.reserveText(maxBytes)
    fx.resources.setPressure(true)
    const result = await fx.runtime.cancel(id)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('persistence_failed')
    expect((await fx.persistence.get(id))?.status).toBe('paused')
    expect(fx.resources.retainedTextBytes).toBe(maxBytes)
    full()
    expect((await fx.runtime.cancel(id)).ok).toBe(true)
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it('does not impose managed-text limits when the optional reserveText hook is absent', async () => {
    const fx = fixture({ describe: () => undefined, async *stream() {} }, undefined, 10_000_000)
    fx.governance.reserveText = undefined
    const output = 'x'.repeat(9 * 1024 * 1024)
    const result = await fx.runtime.executeActivity({ runId: id, kind: 'chat', conversationId: request.conversationId,
      providerId: request.providerId, model: request.model, request, context,
      executor: { async execute() { return { outputText: output } } } })
    expect(result.ok && result.value.result?.outputText).toBe(output)
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it.each([false, true])('persists reported cancellation and releases retained output before first dispatch is deferred=%s', async deferredDispatch => {
    const stream = jest.fn(async function* () { throw new Error('Cancelled activity must not dispatch a provider') })
    const fx = fixture({ describe: () => undefined, stream })
    const controller = new AbortController()
    const outputText = 'Tool cancelled; retain the completed work.'
    const result = await fx.runtime.executeActivity({
      runId: id, kind: 'chat', conversationId: request.conversationId, context,
      providerId: request.providerId, model: request.model, cancellationSignal: controller.signal,
      ...(deferredDispatch ? { deferFirstRequestCapture: true } : { request }),
      executor: { async execute() { return { outcome: 'cancelled', outputText, eventCount: 2 } } },
    })
    expect(result).toMatchObject({ ok: false, error: { code: 'cancelled' } })
    expect(controller.signal.aborted).toBe(false)
    expect(await fx.persistence.get(id)).toMatchObject({
      status: 'cancelled', checkpoint: { outputText, streamEventCount: 2 },
    })
    expect((await fx.persistence.list(id)).map(entry => entry.type)).toEqual(['run.created', 'run.started', 'run.cancelled'])
    expect(stream).not.toHaveBeenCalled()
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it('does not acknowledge reported cancellation when its terminal write fails', async () => {
    const fx = fixture({ describe: () => undefined, async *stream() {} })
    const append = fx.persistence.appendAndSave
    fx.persistence.appendAndSave = async (...args) => {
      if (args[0].type === 'run.cancelled') throw new Error('Cancellation persistence failed')
      return append(...args)
    }
    const result = await fx.runtime.executeActivity({
      runId: id, kind: 'chat', conversationId: request.conversationId, context,
      executor: { async execute() { return { outcome: 'cancelled', outputText: 'Stopped' } } },
    })
    expect(result).toMatchObject({ ok: false, error: { code: 'persistence_failed' } })
    expect((await fx.persistence.get(id))?.status).toBe('running')
    expect((await fx.persistence.list(id)).map(entry => entry.type)).toEqual(['run.created', 'run.started'])
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it('keeps reported cancellation subject to the activity output limit', async () => {
    const fx = fixture({ describe: () => undefined, async *stream() {} }, undefined, 8)
    const result = await fx.runtime.executeActivity({
      runId: id, kind: 'chat', conversationId: request.conversationId, context,
      executor: { async execute() { return { outcome: 'cancelled', outputText: '123456789' } } },
    })
    expect(result).toMatchObject({ ok: false, error: { code: 'output_limit_exceeded' } })
    expect((await fx.persistence.get(id))?.status).toBe('failed')
    expect((await fx.persistence.list(id)).some(entry => entry.type === 'run.cancelled')).toBe(false)
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it('refuses an oversized original request before freezing or dispatching and releases failed admission', async () => {
    let dispatched = false
    const fx = fixture({ describe: () => undefined, async *stream() { dispatched = true } }, 24_000)
    const result = await fx.runtime.execute({ runId: id, request: { ...request,
      messages: [{ id: 'user', role: 'user', text: 'x'.repeat(6_000) }] }, context })
    expect(result.ok).toBe(false)
    expect(dispatched).toBe(false)
    expect(await fx.persistence.get(id)).toBeUndefined()
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it('accounts for retained request, output and serialized checkpoints, then releases on success', async () => {
    const entered = deferred(); const finish = deferred()
    const fx = fixture({ describe: () => undefined, async *stream() {
      yield { type: 'text-delta', text: 'result'.repeat(1000) }
      entered.resolve(); await finish.promise
    } })
    const execution = fx.runtime.execute({ runId: id, request, context })
    await entered.promise
    expect(fx.resources.retainedTextBytes).toBeGreaterThan(6_000 * 8)
    expect((await fx.persistence.get(id))?.checkpoint?.outputText).toHaveLength(6_000)
    finish.resolve()
    expect((await execution).ok).toBe(true)
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it('durably pauses on output exhaustion without accepting the unreserved delta', async () => {
    const fx = fixture({ describe: () => undefined, async *stream() {
      yield { type: 'text-delta', text: 'x'.repeat(20_000) }
    } }, 64_000)
    const result = await fx.runtime.execute({ runId: id, request, context })
    expect(result.ok && result.value.status).toBe('paused')
    expect((await fx.persistence.get(id))?.lifecycleCheckpoint?.waitingReason).toBe('memory_pressure')
    expect((await fx.persistence.get(id))?.checkpoint?.outputText ?? '').toBe('')
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it('does not dispatch under critical pressure and can still persist the stop barrier', async () => {
    let dispatched = false
    const fx = fixture({ describe: () => undefined, async *stream() { dispatched = true } })
    fx.governance.lifecycle = async (run) => { if (run.status === 'running') fx.resources.setPressure(true) }
    const result = await fx.runtime.execute({ runId: id, request, context })
    expect(result.ok && result.value.status).toBe('paused')
    expect(dispatched).toBe(false)
    expect((await fx.persistence.get(id))?.lifecycleCheckpoint?.waitingReason).toBe('memory_pressure')
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it('retains cancelled stream reservations until both native next and cleanup settle, ignoring late text', async () => {
    const entered = deferred(); const next = deferred<IteratorResult<StreamEvent>>()
    const cleaned = deferred<IteratorResult<StreamEvent>>()
    const fx = fixture({ describe: () => undefined, stream() {
      return { [Symbol.asyncIterator]() { return {
        next() { entered.resolve(); return next.promise }, return() { return cleaned.promise },
      } } }
    } })
    const execution = fx.runtime.execute({ runId: id, request, context })
    await entered.promise
    fx.resources.setPressure(true)
    expect((await fx.runtime.cancel(id)).ok).toBe(true)
    expect((await execution).ok).toBe(false)
    expect(fx.resources.retainedTextBytes).toBeGreaterThan(0)
    next.resolve({ done: false, value: { type: 'text-delta', text: 'late result' } })
    await Promise.resolve(); await Promise.resolve()
    expect(fx.resources.retainedTextBytes).toBeGreaterThan(0)
    cleaned.resolve({ done: true, value: undefined })
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    expect(fx.resources.retainedTextBytes).toBe(0)
    expect((await fx.persistence.get(id))?.status).toBe('cancelled')
    expect((await fx.persistence.list(id)).some((entry) => entry.type === 'stream.event')).toBe(false)
  })

  it('retains a cancelled uninterruptible tool and does not accept its late receipt', async () => {
    const entered = deferred(); const finish = deferred()
    const fx = fixture({ describe: () => undefined, async *stream() {
      yield { type: 'tool-call', toolCallId: 'call', toolName: 'work', arguments: { text: 'argument'.repeat(500) } }
    } })
    const session: AssistantModelOperationSession = {
      prepareRequest: (value) => value, validatePending: () => true,
      async resume() { throw new Error('unexpected resume') },
      async evaluateTurn() {
        entered.resolve(); await finish.promise
        return { kind: 'continue', request, receipt: { text: 'late receipt' } }
      },
    }
    const execution = fx.runtime.execute({ runId: id, request, context, modelOperationSession: session })
    await entered.promise
    expect(fx.resources.retainedTextBytes).toBeGreaterThan(3500 * 6)
    fx.resources.setPressure(true)
    expect((await fx.runtime.cancel(id)).ok).toBe(true)
    expect(fx.resources.retainedTextBytes).toBeGreaterThan(0)
    finish.resolve(); await execution
    expect(fx.resources.retainedTextBytes).toBe(0)
    expect((await fx.persistence.list(id)).some((entry) => entry.type === 'model-operation.selected')).toBe(false)
  })

  it('refuses an oversized tool receipt before another provider turn and preserves the uncertain-effect fence', async () => {
    let attempts = 0
    const fx = fixture({ describe: () => undefined, async *stream() { attempts++ } }, 64_000)
    const session: AssistantModelOperationSession = {
      prepareRequest: (value) => value, validatePending: () => true,
      async resume() { throw new Error('unexpected resume') },
      async evaluateTurn() { return { kind: 'continue', request, receipt: { text: 'x'.repeat(20_000) } } },
    }
    const result = await fx.runtime.execute({ runId: id, request, context, modelOperationSession: session })
    expect(result.ok && result.value.status).toBe('paused')
    expect(attempts).toBe(1)
    expect((await fx.persistence.get(id))?.lifecycleCheckpoint?.recovery).toBe('reconciliation-required')
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it('settles a completed in-flight tool receipt during critical memory pressure without re-entering provider execution', async () => {
    const entered = deferred(); const finish = deferred()
    let attempts = 0
    const fx = fixture({ describe: () => undefined, async *stream() {
      attempts++
      yield { type: 'tool-call', toolCallId: 'call', toolName: 'work', arguments: { text: 'input' } }
    } })
    const session: AssistantModelOperationSession = {
      prepareRequest: (value) => value, validatePending: () => true,
      async resume() { throw new Error('unexpected resume') },
      async evaluateTurn() {
        entered.resolve(); await finish.promise
        return { kind: 'continue', request: { ...request, messages: [...request.messages,
          { id: 'tool-receipt', role: 'user', text: 'settled'.repeat(800) }] }, receipt: { status: 'succeeded', output: 'settled'.repeat(400) } }
      },
    }
    const execution = fx.runtime.execute({ runId: id, request, context, modelOperationSession: session })
    await entered.promise
    fx.resources.setPressure(true)
    expect((await fx.runtime.pause(id, 'memory_pressure')).ok).toBe(true)
    finish.resolve()
    const result = await execution
    expect(result.ok && result.value.status).toBe('paused')
    expect(attempts).toBe(1)
    const saved = await fx.persistence.get(id)
    expect(saved?.lifecycleCheckpoint).toMatchObject({
      phase: 'ready',
      effectCertainty: 'settled',
      recovery: 'resumable',
      waitingReason: 'memory_pressure',
    })
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it('accounts for coalesced activity callbacks until their shared checkpoint receipt settles', async () => {
    const fx = fixture({ describe: () => undefined, async *stream() { throw new Error('unexpected provider') } })
    const result = await fx.runtime.executeActivity({ runId: id, kind: 'chat', conversationId: request.conversationId,
      providerId: request.providerId, model: request.model, request, context, executor: { async execute(input) {
        const before = fx.resources.retainedTextBytes
        const first = input.checkpointTextDelta!('a'.repeat(4000))
        const second = input.checkpointTextDelta!('b'.repeat(4000))
        expect(first).toBe(second)
        expect(fx.resources.retainedTextBytes - before).toBeGreaterThanOrEqual(8000 * 6)
        await Promise.all([first, second])
        expect((await fx.persistence.get(id))?.checkpoint?.outputText).toHaveLength(8000)
        return {}
      } } })
    expect(result.ok && result.value.result?.outputText.length).toBe(8000)
    expect(fx.resources.retainedTextBytes).toBe(0)
  })

  it('accounts for nonstreaming activity output and pauses rather than serializing an over-budget result', async () => {
    const fx = fixture({ describe: () => undefined, async *stream() {} }, 64_000)
    const result = await fx.runtime.executeActivity({ runId: id, kind: 'chat', conversationId: request.conversationId,
      providerId: request.providerId, model: request.model, request, context,
      executor: { async execute() { return { outputText: 'x'.repeat(20_000) } } } })
    expect(result.ok && result.value.status).toBe('paused')
    expect((await fx.persistence.get(id))?.lifecycleCheckpoint?.waitingReason).toBe('memory_pressure')
    expect((await fx.persistence.get(id))?.result).toBeUndefined()
    expect(fx.resources.retainedTextBytes).toBe(0)
  })
})
