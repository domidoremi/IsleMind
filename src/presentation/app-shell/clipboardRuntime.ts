interface ClipboardRuntime {
  writeClipboardText(text: string): Promise<boolean>
  isWebClipboardWritePending(): boolean
  subscribeWebClipboardWrites(listener: () => void): () => void
}

let runtime: ClipboardRuntime | undefined

export function bindClipboardRuntime(next: ClipboardRuntime): void {
  runtime = next
}

export function writeClipboardText(text: string): Promise<boolean> {
  return runtime?.writeClipboardText(text) ?? Promise.resolve(false)
}

export function isWebClipboardWritePending(): boolean {
  return runtime?.isWebClipboardWritePending() ?? false
}

export function subscribeWebClipboardWrites(listener: () => void): () => void {
  return runtime?.subscribeWebClipboardWrites(listener) ?? (() => {})
}
