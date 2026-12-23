import type { Conversation, Message } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { UserFacingErrorTranslate } from '@/core'
import { getProviderDisplayModel, scanProviderModelDisplay } from '@/utils/providerModels'
import { toConversationRowData, type ConversationRowData } from '@/components/conversations/conversationRowData'
import { scanHistoryMessageText } from './historyAssistantText'
import { scanHistoryTextMatch } from './historyTextSearch'

const FIELD_WEIGHT = { title: 520, model: 320, provider: 280, message: 180, systemPrompt: 140 }
const FIRST_MESSAGE_COUNT = 2
const RECENT_MESSAGE_COUNT = 8
const EXACT_BOOST = 240
const PREFIX_BOOST = 120
const POSITION_BOOST = 90

type SearchField = keyof typeof FIELD_WEIGHT
type SearchFieldReader = [Exclude<SearchField, 'message'>, () => string | undefined]
  | ['model', Generator<void, string>] | ['message', Message]
type SearchMatch = { preview: string; score: number } & (
  | { field: 'message'; messageId: string }
  | { field: Exclude<SearchField, 'message'>; messageId?: never }
)
export type HistorySearchResult = SearchMatch & { conversation: ConversationRowData }
type SearchProvider = Pick<AIProvider, 'name' | 'type' | 'modelAliases' | 'modelConfigs'>

const FIELD_LABEL: Record<SearchField, string> = {
  title: 'conversation.searchMatchTitle',
  provider: 'conversation.searchMatchProvider',
  model: 'conversation.searchMatchModel',
  systemPrompt: 'conversation.searchMatchSystemPrompt',
  message: 'conversation.searchMatchMessage',
}

export function historySearchFieldLabel(field: SearchField) {
  return FIELD_LABEL[field]
}

/** Keep the scan alive across health updates without indexing model catalogs on the UI path. */
export function createHistoryProviderSelector() {
  let index = new Map<string, SearchProvider>()
  return (providers: readonly AIProvider[]): ReadonlyMap<string, SearchProvider> => {
    if (providers.length === index.size && providers.every(provider => {
      const current = index.get(provider.id)
      return current && current.name === provider.name && current.type === provider.type &&
        current.modelAliases === provider.modelAliases && current.modelConfigs === provider.modelConfigs
    })) return index

    index = new Map(providers.map(({ id, name, type, modelAliases, modelConfigs }) =>
      [id, { name, type, modelAliases, modelConfigs }]))
    return index
  }
}

/** Share the model display lookups across all pages in one history search. */
export function createHistoryConversationScanner(query: string, providers: ReadonlyMap<string, SearchProvider>,
  translate: UserFacingErrorTranslate,
) {
  const modelDisplays = new Map<SearchProvider, (model: string) => string>()

  function* modelDisplay(provider: SearchProvider | undefined, model: string | null): Generator<void, string> {
    if (!provider || model === null) return getProviderDisplayModel(provider, model)
    let lookup = modelDisplays.get(provider)
    if (!lookup) {
      lookup = yield* scanProviderModelDisplay(provider)
      modelDisplays.set(provider, lookup)
    }
    return lookup(model)
  }

  return function* scan(conversations: readonly Conversation[]): Generator<void, HistorySearchResult[]> {
    const results: HistorySearchResult[] = []
    for (const conversation of conversations) {
      const provider = conversation.providerId ? providers.get(conversation.providerId) : undefined
      const fields = conversationFields(conversation, provider, modelDisplay(provider, conversation.model))
      const match = yield* scanConversation(fields, query, translate)
      if (match) {
        results.push({ ...match, conversation: toConversationRowData(conversation, match.preview) })
      }
      yield
    }
    return results
  }
}

export function compareHistorySearchResults(a: HistorySearchResult, b: HistorySearchResult): number {
  return b.score - a.score || b.conversation.updatedAt - a.conversation.updatedAt
}

function* scanConversation(fields: Iterable<SearchFieldReader>, query: string,
  translate: UserFacingErrorTranslate,
): Generator<void, SearchMatch | undefined> {
  let best: SearchMatch | undefined
  for (const [field, source] of fields) {
    const weight = FIELD_WEIGHT[field]
    if (best && best.score >= weight + EXACT_BOOST + PREFIX_BOOST + POSITION_BOOST) {
      // All message fields share a weight and come last. Once none can outrank the winner, stop.
      if (field === 'message') break
      continue
    }
    const text = field === 'message' ? (yield* scanHistoryMessageText(source, translate))
      : typeof source === 'function' ? source() : (yield* source)
    const match = yield* scanHistoryTextMatch(text, query)
    if (match) {
      const score = weight + (match.exact ? EXACT_BOOST : 0) + (match.offset === 0 ? PREFIX_BOOST : 0)
        + Math.max(0, POSITION_BOOST - match.offset)
      if (!best || score > best.score) {
        best = field === 'message'
          ? { field, score, preview: match.preview, messageId: source.id }
          : { field, score, preview: match.preview }
      }
    }
    // A single chat can contain many short fields that finish within one text slice.
    yield
  }
  return best
}

function* conversationFields(conversation: Conversation, provider: SearchProvider | undefined, modelDisplay: Generator<void, string>): Generator<SearchFieldReader> {
  yield ['title', () => conversation.title]
  yield ['provider', () => provider?.name]
  yield ['provider', () => conversation.providerId ?? undefined]
  yield ['model', modelDisplay]
  yield ['model', () => conversation.model ?? undefined]
  yield ['systemPrompt', () => conversation.systemPrompt]

  // Keep the earlier tie order for excerpts, without limiting which messages may match.
  const { messages } = conversation
  const firstEnd = Math.min(FIRST_MESSAGE_COUNT, messages.length)
  const recentStart = Math.max(firstEnd, messages.length - RECENT_MESSAGE_COUNT)
  for (let index = 0; index < firstEnd; index++) yield ['message', messages[index]]
  for (let index = recentStart; index < messages.length; index++) yield ['message', messages[index]]
  for (let index = recentStart - 1; index >= firstEnd; index--) yield ['message', messages[index]]
}
