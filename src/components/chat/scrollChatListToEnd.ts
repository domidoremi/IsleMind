import type { FlashListRef } from '@shopify/flash-list'
import type { Message } from '@/types/chatContracts'

/** FlashList 2.0.2's async scrollToEnd can enqueue a callback after unmount.
 * Scroll the current native view synchronously; the controller's existing
 * layout/content-size callbacks follow subsequent virtualized measurements. */
export function scrollChatListToEnd(list: FlashListRef<Message> | null, animated: boolean): void {
  list?.getNativeScrollRef()?.scrollToEnd({ animated })
}
