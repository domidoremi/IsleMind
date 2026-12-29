const SCAN_SLICE_MS = 6
const SCAN_SLICE_STEPS = 512

/** One cooperative scan budget for a search, including immediately resolved pages. */
export function createSearchScheduler(signal: AbortSignal, { sliceSteps = SCAN_SLICE_STEPS }: { sliceSteps?: number } = {}) {
  let stepsLeft = sliceSteps
  let timeLeft = SCAN_SLICE_MS

  function yieldIfNeeded(): Promise<void> | undefined {
    if (signal.aborted || (stepsLeft > 0 && timeLeft > 0)) return undefined
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', cancel)
        stepsLeft = sliceSteps
        timeLeft = SCAN_SLICE_MS
        resolve()
      }, 0)

      function cancel() {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        resolve()
      }
      signal.addEventListener('abort', cancel, { once: true })
    })
  }

  async function scan<Result>(work: Generator<void, Result>): Promise<Result | undefined> {
    while (!signal.aborted) {
      const pause = yieldIfNeeded()
      if (pause) {
        await pause
        if (signal.aborted) return undefined
      }

      // Only synchronous scan work consumes this time budget; awaiting I/O does not.
      const deadline = performance.now() + timeLeft
      try {
        do {
          stepsLeft--
          const next = work.next()
          if (signal.aborted) return undefined
          if (next.done) return next.value
        } while (stepsLeft > 0 && performance.now() < deadline)
      } finally {
        timeLeft = deadline - performance.now()
      }
    }
    return undefined
  }

  return { scan, yieldIfNeeded }
}
