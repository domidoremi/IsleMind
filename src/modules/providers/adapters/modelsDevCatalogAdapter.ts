import { throwIfAborted } from '@/core/abortSignal'
import { MODELS_DEV_API_URL } from '@/types/modelsDevCatalog'

export const MODELS_DEV_TIMEOUT_MS = 20_000
export const MODELS_DEV_MAX_RESPONSE_CHARS = 16 * 1024 * 1024

/** Public metadata only. Never reuse provider auth, headers, cookies or transport wrappers. */
export function createModelsDevCatalogAdapter(fetcher: typeof fetch = fetch) {
  return Object.freeze({
    async load(): Promise<unknown> {
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        // Bound the body read too, including transports which ignore abort.
        return await Promise.race([
          (async () => {
            const response = await fetcher(MODELS_DEV_API_URL, {
              method: 'GET', credentials: 'omit', headers: { Accept: 'application/json' }, signal: controller.signal,
            })
            const contentLength = Number(response.headers.get('content-length'))
            if (controller.signal.aborted || !response.ok || contentLength > MODELS_DEV_MAX_RESPONSE_CHARS) {
              cancelUnreadResponseBody(response)
            }
            throwIfAborted(controller.signal)
            if (!response.ok) throw new Error('models.dev catalog request failed.')
            if (contentLength > MODELS_DEV_MAX_RESPONSE_CHARS) throw new Error('models.dev catalog is too large.')
            const text = await response.text()
            throwIfAborted(controller.signal)
            if (text.length > MODELS_DEV_MAX_RESPONSE_CHARS) throw new Error('models.dev catalog is too large.')
            return JSON.parse(text) as unknown
          })(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => { controller.abort(); reject(new Error('models.dev catalog request timed out.')) }, MODELS_DEV_TIMEOUT_MS)
          }),
        ])
      } catch (error) {
        controller.abort()
        throw error
      } finally { if (timer !== undefined) clearTimeout(timer) }
    },
  })
}

function cancelUnreadResponseBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined)
}
