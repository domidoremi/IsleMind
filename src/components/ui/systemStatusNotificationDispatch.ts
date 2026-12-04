import {
  buildAndroidStatusNotificationMutationKey,
  type AndroidStatusNotificationClearOptions,
  type AndroidStatusNotificationPayload,
  type AndroidStatusNotificationResult,
  type AndroidStatusNotificationUpdateOptions,
} from '@/platform/native/androidStatusNotification'

interface SystemStatusNotificationPort {
  update: (payload: AndroidStatusNotificationPayload, options?: AndroidStatusNotificationUpdateOptions) => Promise<AndroidStatusNotificationResult>
  clear: (options?: AndroidStatusNotificationClearOptions) => Promise<AndroidStatusNotificationResult>
}

export interface SystemStatusNotificationDispatcher {
  update: (payload: AndroidStatusNotificationPayload, options?: AndroidStatusNotificationUpdateOptions) => Promise<boolean>
  clear: (options?: AndroidStatusNotificationClearOptions) => Promise<boolean>
}

/** Keeps semantically identical stream frames off the native bridge and preserves mutation order. */
export function createSystemStatusNotificationDispatcher(
  port: SystemStatusNotificationPort,
): SystemStatusNotificationDispatcher {
  let lastMutation: { key: string } | null = null
  let mutationTail: Promise<void> = Promise.resolve()

  const dispatch = (mutationKey: string, operation: () => Promise<AndroidStatusNotificationResult>): Promise<boolean> => {
    if (mutationKey === lastMutation?.key) return Promise.resolve(false)
    const mutation = { key: mutationKey }
    lastMutation = mutation

    const execute = async () => {
      const result = await operation()
      const applied = result.shown || result.reason === 'cleared'
      if (!applied && lastMutation === mutation) lastMutation = null
      return applied
    }
    const result = mutationTail.then(execute, execute)
    const guardedResult = result.catch((error: unknown) => {
      if (lastMutation === mutation) lastMutation = null
      throw error
    })
    mutationTail = guardedResult.then(() => undefined, () => undefined)
    return guardedResult
  }

  return {
    update: (payload, options = {}) => dispatch(
      JSON.stringify([options.owner ?? null, buildSystemStatusNotificationMutationKey(payload)]),
      () => port.update(payload, options),
    ),
    clear: (options = {}) => dispatch(
      `clear\u001f${options.owner?.trim() || '*'}`,
      () => port.clear(options),
    ),
  }
}

export function buildSystemStatusNotificationMutationKey(
  payload: AndroidStatusNotificationPayload,
): string {
  return buildAndroidStatusNotificationMutationKey(payload)
}
