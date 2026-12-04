/** Call directly from the browser gesture that opens the file chooser. */
export function pickBrowserFile(accept: readonly string[], signal: AbortSignal): Promise<File | undefined> {
  if (signal.aborted) return Promise.resolve(undefined)

  return new Promise((resolve, reject) => {
    let input: HTMLInputElement | undefined
    let settled = false

    function cleanup() {
      if (settled) return false
      settled = true
      signal.removeEventListener('abort', cancel)
      input?.removeEventListener('cancel', cancel)
      input?.removeEventListener('change', select)
      input?.remove()
      return true
    }
    function finish(file?: File) {
      if (cleanup()) resolve(file)
    }
    function cancel() {
      finish()
    }
    function fail(error: unknown) {
      if (cleanup()) reject(error)
    }
    function select() {
      try {
        finish(signal.aborted ? undefined : input?.files?.[0])
      } catch (error) {
        fail(error)
      }
    }

    try {
      input = document.createElement('input')
      input.type = 'file'
      input.accept = accept.join(',')
      input.hidden = true
      signal.addEventListener('abort', cancel)
      input.addEventListener('cancel', cancel)
      input.addEventListener('change', select)
      document.body.appendChild(input)
      if (signal.aborted) cancel()
      else if (typeof input.showPicker === 'function') input.showPicker()
      else input.click()
    } catch (error) {
      fail(error)
    }
  })
}
