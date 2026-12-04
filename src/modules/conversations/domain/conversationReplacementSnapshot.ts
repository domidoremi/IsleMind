type SnapshotRecord = { readonly id: string }

/** Compare persisted content regardless of the order of conversation records. */
export function sameConversationReplacementSnapshot(
  left: readonly SnapshotRecord[],
  right: readonly SnapshotRecord[],
): boolean {
  if (left.length !== right.length) return false
  const rightById = new Map(right.map(conversation => [conversation.id, conversation]))
  if (rightById.size !== right.length) return false
  for (const conversation of left) {
    const other = rightById.get(conversation.id)
    if (!other || stableConversationJson(conversation) !== stableConversationJson(other)) return false
    rightById.delete(conversation.id)
  }
  return true
}

function stableConversationJson(conversation: SnapshotRecord): string {
  // Match persisted JSON semantics, keeping the order of messages and other arrays.
  return JSON.stringify(conversation, (_key, value: unknown) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
    const record = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]))
  })
}
