interface VersionMessage {
  id: string
  role: 'user' | 'assistant'
  status?: 'sending' | 'streaming' | 'done' | 'error' | 'cancelled'
  answerVersionOf?: string
}
type VersionConversation<T extends VersionMessage> = {
  messages: readonly T[]
  answerVersionSelections?: Record<string, string>
}

export interface ConversationAnswerGroup<T extends VersionMessage = VersionMessage> {
  rootId: string
  messages: T[]
  selected: T
}

/** Groups only explicitly related, adjacent attempts. Legacy assistant rows stay independent. */
export function conversationAnswerGroups<T extends VersionMessage>(
  conversation: VersionConversation<T>,
): ConversationAnswerGroup<T>[] {
  const groups: ConversationAnswerGroup<T>[] = []
  for (const message of conversation.messages) {
    const previous = groups.at(-1)
    if (message.role === 'assistant' && message.answerVersionOf && previous?.rootId === message.answerVersionOf) {
      previous.messages.push(message)
    } else {
      groups.push({ rootId: message.id, messages: [message], selected: message })
    }
  }
  for (const group of groups) {
    if (group.messages.length === 1) continue
    const completed = group.messages.filter(message => message.status === 'done' || message.status === undefined)
    const selectedId = conversation.answerVersionSelections?.[group.rootId]
    group.selected = completed.find(message => message.id === selectedId)
      ?? completed.at(-1) ?? group.messages.at(-1)!
  }
  return groups
}

/** Validation at persistence/import boundaries: no dangling, cross-turn or chained references. */
export function hasValidConversationAnswerVersions(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { messages, answerVersionSelections: selections } = value as Record<string, unknown>
  if (!Array.isArray(messages)) return false
  if (selections === undefined && !messages.some(message => message?.answerVersionOf !== undefined)) return true
  const groups = new Map<string, Map<string, unknown>>()
  const ids = new Set<string>()
  let previousRoot: string | undefined
  for (const candidate of messages) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false
    const message = candidate as Record<string, unknown>
    if (typeof message.id !== 'string' || !message.id.trim() || ids.has(message.id)) return false
    ids.add(message.id)
    if (message.answerVersionOf !== undefined) {
      if (message.role !== 'assistant' || typeof message.answerVersionOf !== 'string'
        || message.answerVersionOf !== previousRoot || !groups.has(previousRoot)) return false
      groups.get(previousRoot)!.set(message.id, message.status)
    } else if (message.role === 'assistant') {
      previousRoot = message.id
      groups.set(previousRoot, new Map([[message.id, message.status]]))
    } else {
      previousRoot = undefined
    }
  }
  if (selections === undefined) return true
  if (!selections || typeof selections !== 'object' || Array.isArray(selections)) return false
  return Object.entries(selections).every(([rootId, selectedId]) => {
    const group = groups.get(rootId)
    return typeof selectedId === 'string' && group?.has(selectedId) === true
      && (group.get(selectedId) === 'done' || group.get(selectedId) === undefined)
  })
}

/** A branch keeps earlier selections and the exact attempt chosen at its endpoint. */
export function selectConversationBranchMessages<T extends VersionMessage>(
  conversation: VersionConversation<T>, throughMessageId: string,
): T[] | null {
  const prefix: T[] = []
  for (const group of conversationAnswerGroups(conversation)) {
    const endpoint = group.messages.find(message => message.id === throughMessageId)
    prefix.push(endpoint ?? group.selected)
    if (endpoint) return prefix
  }
  return null
}

/** A response uses the prefix before its whole answer group, never its earlier alternatives. */
export function selectConversationRequestMessages<T extends VersionMessage>(
  conversation: VersionConversation<T>, responseMessageId?: string,
): T[] {
  const result: T[] = []
  for (const group of conversationAnswerGroups(conversation)) {
    if (responseMessageId && group.messages.some(message => message.id === responseMessageId)) break
    if (group.messages.some(message => message.status === 'streaming' || message.status === 'sending')) continue
    result.push(group.selected)
  }
  return result
}

export interface ConversationDisplay<T extends VersionMessage> {
  messages: T[]
  /** Only rows with alternatives own a version picker. */
  groupsBySelectedId: ReadonlyMap<string, ConversationAnswerGroup<T>>
  latestGroup: ConversationAnswerGroup<T> | undefined
}

/** One render projection for the list, navigation, reading count and latest answer. */
export function projectConversationDisplay<T extends VersionMessage>(conversation: VersionConversation<T>): ConversationDisplay<T> {
  const groupsBySelectedId = new Map<string, ConversationAnswerGroup<T>>()
  if (!conversation.messages.some(message => message.answerVersionOf)) {
    const last = conversation.messages.at(-1)
    return {
      messages: conversation.messages.slice(), groupsBySelectedId,
      latestGroup: last && { rootId: last.id, selected: last, messages: [last] },
    }
  }
  const groups = conversationAnswerGroups(conversation)
  const messages: T[] = []
  for (const group of groups) {
    messages.push(group.selected)
    if (group.messages.length === 1) continue
    groupsBySelectedId.set(group.selected.id, group)
    // Keep the completed answer readable while running. Stopped attempts stay in its history.
    const latest = group.messages.at(-1)!
    if (latest !== group.selected && (latest.status === 'streaming' || latest.status === 'sending')) messages.push(latest)
  }
  return { messages, groupsBySelectedId, latestGroup: groups.at(-1) }
}

export function selectConversationDisplayMessages<T extends VersionMessage>(conversation: VersionConversation<T>): T[] {
  return projectConversationDisplay(conversation).messages
}
