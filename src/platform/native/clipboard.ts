import * as Clipboard from 'expo-clipboard'
import { Platform } from 'react-native'

let webClipboardWritePending = false
const clipboardWriteListeners = new Set<() => void>()

export function subscribeWebClipboardWrites(listener: () => void): () => void {
  clipboardWriteListeners.add(listener)
  return () => { clipboardWriteListeners.delete(listener) }
}

export function isWebClipboardWritePending(): boolean {
  return webClipboardWritePending
}

function setWebClipboardWritePending(pending: boolean): void {
  webClipboardWritePending = pending
  for (const listener of clipboardWriteListeners) listener()
}

export async function writeClipboardText(text: string): Promise<boolean> {
  if (Platform.OS !== 'web') return Clipboard.setStringAsync(text)
  if (webClipboardWritePending) return false
  try {
    setWebClipboardWritePending(true)
    // Keep the browser activation and hold ownership through Expo's legacy fallback.
    return await Clipboard.setStringAsync(text)
  } finally {
    setWebClipboardWritePending(false)
  }
}
