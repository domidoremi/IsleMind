import * as clipboard from '@/platform/native/clipboard'
import { bindClipboardRuntime } from '@/presentation/app-shell/clipboardRuntime'

export function initializeClipboardRuntime(): void {
  bindClipboardRuntime(clipboard)
}
