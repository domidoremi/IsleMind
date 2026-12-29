import {
  createPortableDataResetRuntime,
  PortableDataResetPreparationError,
  PortableUsagePreservationError,
} from './portableDataReset'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(finish => { resolve = finish })
  return { promise, resolve }
}

const nextTurn = () => new Promise<void>(resolve => setTimeout(resolve, 0))

it.each(['preparation', 'usage-preservation', 'draft-removal', 'participant'] as const)(
  'releases a failed %s reset for retry without waiting for diagnostics', async phase => {
    const diagnostics = deferred()
    const reporting = deferred()
    const failure = phase === 'usage-preservation' ? new PortableUsagePreservationError() : new Error('storage unavailable')
    let guarded = false
    const prepare = jest.fn(async () => ({}))
    const beforeClear = jest.fn(async () => undefined)
    const clear = jest.fn(async () => undefined)
    if (phase === 'preparation' || phase === 'usage-preservation') prepare.mockRejectedValueOnce(failure)
    else if (phase === 'draft-removal') beforeClear.mockRejectedValueOnce(failure)
    else clear.mockRejectedValueOnce(failure)
    const reportFailure = jest.fn(() => { reporting.resolve(); return diagnostics.promise })
    const runtime = createPortableDataResetRuntime({
      async runGuarded(work) {
        guarded = true
        try { await work() } finally { guarded = false }
      },
      prepare, beforeClear, participants: [{ id: 'records', clear }], reportFailure,
    })
    const outcomes: unknown[] = []
    const first = runtime.clearAllData()
    expect(runtime.clearAllData()).toBe(first)
    const observed = first.catch(error => { outcomes.push(error) })
    try {
      await reporting.promise
      await nextTurn()
      expect(outcomes).toHaveLength(1)
      if (phase === 'usage-preservation') expect(outcomes[0]).toBe(failure)
      else if (phase === 'preparation') expect(outcomes[0]).toBeInstanceOf(PortableDataResetPreparationError)
      else expect(outcomes[0]).toEqual(new Error('Application data could not be cleared completely.'))
      expect(reportFailure).toHaveBeenCalledWith(failure)
      expect(guarded).toBe(false)
      expect(clear).toHaveBeenCalledTimes(phase === 'participant' ? 1 : 0)

      await runtime.clearAllData()
      expect(prepare).toHaveBeenCalledTimes(2)
      expect(clear).toHaveBeenCalledTimes(phase === 'participant' ? 2 : 1)
      expect(reportFailure).toHaveBeenCalledTimes(1)
    } finally {
      diagnostics.resolve()
      await observed
    }
  },
)

it('keeps the reset guard and single flight until all real participants have settled', async () => {
  const slowCleanup = deferred()
  const diagnostics = deferred()
  const failure = new Error('records failed')
  let guarded = false
  const reportFailure = jest.fn(() => diagnostics.promise)
  const clear = jest.fn(async () => { throw failure })
  const runtime = createPortableDataResetRuntime({
    async runGuarded(work) {
      guarded = true
      try { await work() } finally { guarded = false }
    },
    prepare: async () => ({}),
    participants: [
      { id: 'records', clear },
      { id: 'slow-cleanup', clear: () => slowCleanup.promise },
    ],
    reportFailure,
  })
  const outcomes: unknown[] = []
  const first = runtime.clearAllData()
  const observed = first.catch(error => { outcomes.push(error) })
  try {
    await nextTurn()
    expect(guarded).toBe(true)
    expect(outcomes).toEqual([])
    expect(reportFailure).not.toHaveBeenCalled()
    expect(runtime.clearAllData()).toBe(first)
    expect(clear).toHaveBeenCalledTimes(1)

    slowCleanup.resolve()
    await nextTurn()
    expect(outcomes).toHaveLength(1)
    expect(guarded).toBe(false)
    expect(reportFailure).toHaveBeenCalledWith(failure)
  } finally {
    slowCleanup.resolve()
    diagnostics.resolve()
    await observed
  }
})

it.each(['throw', 'reject'] as const)('keeps the reset failure when diagnostics %s', async mode => {
  const failure = new PortableUsagePreservationError()
  const diagnosticFailure = new Error('diagnostics unavailable')
  const runtime = createPortableDataResetRuntime({
    prepare: async () => { throw failure },
    participants: [{ id: 'records', clear: async () => undefined }],
    reportFailure: () => {
      if (mode === 'throw') throw diagnosticFailure
      return Promise.reject(diagnosticFailure)
    },
  })
  await expect(runtime.clearAllData()).rejects.toBe(failure)
  await nextTurn()
})
