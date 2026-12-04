type DeleteAllConversations = (signal: AbortSignal) => Promise<void>

let deleteAll: DeleteAllConversations | undefined

export function bindDeleteAllConversations(command: DeleteAllConversations): void {
  if (deleteAll && deleteAll !== command) throw new Error('delete_all_conversations_already_bound')
  deleteAll = command
}

export function releaseDeleteAllConversations(command: DeleteAllConversations): void {
  if (deleteAll === command) deleteAll = undefined
}

export async function deleteAllConversations(signal: AbortSignal): Promise<void> {
  if (!deleteAll) throw new Error('delete_all_conversations_uninitialized')
  await deleteAll(signal)
}
