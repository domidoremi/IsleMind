/** Reset stopped before deleting drafts or starting any destructive participant. */
export class PortableDataResetPreparationError extends Error {}

export class PortableUsagePreservationError extends PortableDataResetPreparationError {
  constructor() {
    super('Could not preserve usage history before clearing local data.')
    this.name = 'PortableUsagePreservationError'
  }
}

export interface PortableDataResetParticipant<Snapshot> {
  readonly id: string
  clear(snapshot: Snapshot): Promise<void>
}

export interface PortableDataResetRuntimeDependencies<Snapshot> {
  runGuarded?(clear: () => Promise<void>): Promise<void>
  prepare(): Promise<Snapshot>
  beforeClear?(snapshot: Snapshot): Promise<void>
  readonly participants: readonly PortableDataResetParticipant<Snapshot>[]
  reportFailure(error: unknown): void | Promise<void>
}

export interface PortableDataResetRuntime {
  clearAllData(): Promise<void>
}

export function createPortableDataResetRuntime<Snapshot>(
  dependencies: PortableDataResetRuntimeDependencies<Snapshot>,
): PortableDataResetRuntime {
  const participantIds = dependencies.participants.map((participant) => participant.id)
  if (
    participantIds.length === 0 ||
    participantIds.some((id) => !id.trim()) ||
    new Set(participantIds).size !== participantIds.length
  ) {
    throw new TypeError('Portable data reset participants must have unique identities.')
  }

  let inFlight: Promise<void> | undefined

  async function clear(): Promise<void> {
    let prepared = false
    try {
      const snapshot = await dependencies.prepare()
      prepared = true
      await dependencies.beforeClear?.(snapshot)
      // Settle every participant before surfacing a failure, including synchronous throws.
      const failures: unknown[] = []
      await Promise.all(dependencies.participants.map(async (participant) => {
        try { await participant.clear(snapshot) }
        catch (error) { failures.push(error) }
      }))
      if (failures.length > 0) throw failures[0]
    } catch (error) {
      try {
        // Diagnostics must not retain the reset/import guards or prevent a retry.
        void Promise.resolve(dependencies.reportFailure(error)).catch(() => undefined)
      } catch {
        // Diagnostics cannot replace the reset failure.
      }
      const message = 'Application data could not be cleared completely.'
      // Once beforeClear starts, even a preservation error may follow a deletion.
      if (prepared) throw new Error(message)
      if (error instanceof PortableUsagePreservationError) throw error
      throw new PortableDataResetPreparationError(message)
    }
  }

  return Object.freeze({
    clearAllData() {
      return inFlight ??= Promise.resolve()
        .then(() => dependencies.runGuarded ? dependencies.runGuarded(clear) : clear())
        .finally(() => { inFlight = undefined })
    },
  })
}
