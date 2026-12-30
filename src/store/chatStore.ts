import { appendConversationAnswerAttempt, ConversationRepositoryDataError, retainConversationMessages, selectConversationAnswerVersion } from '@/modules/conversations'
import { create } from 'zustand'
import { normalizeModelRoutingPlan, isModelRoutingPlanTarget, type ModelRoutingPlan } from '@/core/modelRoutingPlan'
import { applyConversationResourceSelectionUpdates, normalizeConversationGenerationPreferences } from '@/modules/conversations'
import type { ConversationHistoryRow } from '@/modules/conversations'
import type { Conversation, ConversationGenerationParameterKey, ConversationGenerationParameterOverrides, ConversationSkillUpdates, Message, MessageResponseLifecycle, ResponseLifecycleStage } from '@/types/chatContracts'
import type { ProcessTrace } from '@/core'
import { getModelConfig } from '@/types/modelCatalog'
import {
  CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR,
  getActiveConversationSelectionRevision,
  getConversationStoreRestoreRevision,
  hasPendingConversationUserTurn,
  isConversationStoreRestoreBlocked,
  isConversationStoreRestorePending,
  loadConversationHistoryPage,
  loadConversationRecord,
  deleteConversationRecord,
  persistConversationWorkspaceWritebackTrace,
  readActiveConversationSelection,
  renameConversationRecord,
  replaceConversationRecords,
  saveConversationRecord,
  saveConversationUserTurn,
  setConversationHistoryPin,
  subscribeConversationRecordMutation,
  subscribeConversationRecordRemoval,
  writeActiveConversationSelection,
} from '@/presentation/features/conversations/conversationStorePersistenceCommand'
import {
  cancelAllConversationAssistantDetachedWork,
  cancelConversationAssistantDetachedWork,
} from '@/bootstrap/conversationAssistantDetachedWorkRegistry'
import { st } from '@/i18n/service'
import { resolveProviderModelAliasAccess } from '@/bootstrap/providerModelAccess'
import { resolveProviderModelAlias } from '@/utils/providerModels'
import {
  clampTraceText,
  extractUserFacingErrorDetail,
  redactSensitiveText,
  sanitizeProcessTraceForBoundary,
  sanitizeProcessTracesForBoundary,
} from '@/core'
import { abortAllStreams, abortStream, hasActiveStream } from '@/services/chatStreamLifecycle'
import { isConversationLocked, lockConversation } from '@/services/conversationLock'
import { sanitizeMessageInternalOutput } from '@/services/chatInternalOutputGuard'
import { PROVIDER_PLATFORM_DEFAULT_TEMPERATURE } from '@/modules/providers'
import {
  clampConversationGenerationParameter,
  resolveConversationGenerationParameterDefault,
  resolveConversationGenerationParameterRanges,
  resolveConversationReasoningEffort,
} from '@/bootstrap/providerConversationGeneration'
import type { ConversationGenerationParameterRanges } from '@/modules/providers'
import { useSettingsStore } from './settingsStore'
import {
  createResponseLifecycle,
  createConversationBranchDraft,
  applyConversationModelPreference,
  isMessageResponseActive,
  isTerminalResponseLifecycleStage,
  lifecycleStageForMessageStatus,
  lifecycleStageForTrace,
  normalizeResponseLifecycle,
  normalizeMessageUsageExecution,
  responseLifecycleTraceTimestamp,
  safeResponseLifecycleSummary,
  safeResponseLifecycleTraceSummary,
  sanitizeAttachmentsForPersistence,
  transitionResponseLifecycle,
} from '@/modules/conversations'

function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

export function generateTitle(content: string): string {
  return content.slice(0, 50).replace(/\n/g, ' ') + (content.length > 50 ? '...' : '')
}

function resolveConversationDefaultTemperature(
  settings: ReturnType<typeof useSettingsStore.getState>['settings'],
  ranges: ConversationGenerationParameterRanges
): number {
  return resolveConversationGenerationParameterDefault('temperature', ranges, { temperature: settings.defaultTemperature }) ?? DEFAULT_CONVERSATION_TEMPERATURE
}

function resolveConversationDefaultMaxTokens(
  settings: ReturnType<typeof useSettingsStore.getState>['settings'],
  ranges: ConversationGenerationParameterRanges
): number {
  return resolveConversationGenerationParameterDefault('maxTokens', ranges, { maxTokens: settings.defaultMaxTokens }) ?? ranges.maxTokens.max
}

// A configured global preference is a user decision, so the seeded value must reach the
// provider request instead of being dropped as an unset provider default.
function resolveConfiguredGenerationParameterOverrides(
  settings: ReturnType<typeof useSettingsStore.getState>['settings']
): ConversationGenerationParameterOverrides {
  const overrides: ConversationGenerationParameterOverrides = {}
  if (typeof settings.defaultTemperature === 'number' && Number.isFinite(settings.defaultTemperature)) overrides.temperature = true
  if (typeof settings.defaultMaxTokens === 'number' && Number.isFinite(settings.defaultMaxTokens)) overrides.maxTokens = true
  return overrides
}

function hasOwnProperty(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function compactGenerationParameterOverrides(
  overrides: ConversationGenerationParameterOverrides | undefined,
  preserveEmpty = false
): ConversationGenerationParameterOverrides | undefined {
  if (!overrides || typeof overrides !== 'object') return preserveEmpty ? {} : undefined
  const next: ConversationGenerationParameterOverrides = {}
  for (const key of GENERATION_PARAMETER_KEYS) {
    if (overrides[key] === true) next[key] = true
  }
  return Object.keys(next).length || preserveEmpty ? next : undefined
}

function resolveConversationParameterRanges(
  conversation: Conversation,
  providers: ReturnType<typeof useSettingsStore.getState>['providers']
): ConversationGenerationParameterRanges {
  const provider = providers.find((item) => item.id === conversation.providerId)
  const upstreamModel = provider ? resolveProviderModelAlias(provider, conversation.model ?? '') : conversation.model ?? ''
  const modelConfig = getModelConfig(upstreamModel, provider?.type, provider)
  return resolveConversationGenerationParameterRanges({
    provider,
    model: upstreamModel,
    reasoningEffort: conversation.reasoningEffort,
    temperature: conversation.temperature,
    topP: conversation.topP,
    topK: conversation.topK,
    maxTokens: conversation.maxTokens,
    modelConfig,
  })
}

function getConversationGenerationParameterValue(
  conversation: Pick<Conversation, ConversationGenerationParameterKey>,
  key: ConversationGenerationParameterKey
): number | undefined {
  const value = conversation[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function inferGenerationParameterOverrides(
  conversation: Conversation,
): ConversationGenerationParameterOverrides | undefined {
  const inferred: ConversationGenerationParameterOverrides = {}
  for (const key of GENERATION_PARAMETER_KEYS) {
    if (getConversationGenerationParameterValue(conversation, key) !== undefined) inferred[key] = true
  }
  return compactGenerationParameterOverrides(inferred)
}

function resolveStoredGenerationParameterOverrides(
  conversation: Conversation,
): ConversationGenerationParameterOverrides | undefined {
  if (hasOwnProperty(conversation, 'generationParameterOverrides')) {
    return compactGenerationParameterOverrides(conversation.generationParameterOverrides, true)
  }
  return inferGenerationParameterOverrides(conversation)
}

function mergeGenerationParameterOverrides(
  conversation: Conversation,
  updates: Partial<Conversation>,
): ConversationGenerationParameterOverrides | undefined {
  const explicitOverrides = updates.generationParameterOverrides
  const merged: ConversationGenerationParameterOverrides = {
    ...(resolveStoredGenerationParameterOverrides(conversation) ?? {}),
  }

  for (const key of GENERATION_PARAMETER_KEYS) {
    if (explicitOverrides && hasOwnProperty(explicitOverrides, key)) {
      if (explicitOverrides[key] === true) {
        merged[key] = true
      } else {
        delete merged[key]
      }
      continue
    }
    if (hasOwnProperty(updates, key)) {
      const value = getConversationGenerationParameterValue(updates as Pick<Conversation, ConversationGenerationParameterKey>, key)
      if (value !== undefined) merged[key] = true
    }
  }

  return compactGenerationParameterOverrides(merged, true)
}

function updateContainsGenerationParameterPatch(updates: Partial<Conversation>): boolean {
  return hasOwnProperty(updates, 'generationParameterOverrides') ||
    GENERATION_PARAMETER_KEYS.some((key) => hasOwnProperty(updates, key))
}

function applyConversationUpdates(conversation: Conversation, updates: Partial<Conversation>): Conversation {
  const next = { ...conversation, ...applyConversationResourceSelectionUpdates(conversation, updates) }
  if (updates.messages) Object.assign(next, retainConversationMessages(conversation, updates.messages))
  if (updateContainsGenerationParameterPatch(updates)) {
    const overrides = mergeGenerationParameterOverrides(conversation, updates)
    if (overrides) next.generationParameterOverrides = overrides
    else delete next.generationParameterOverrides
  }
  return next
}

export function buildConversationRecord(providerId: string, model: string): Conversation {
  const { settings, providers } = useSettingsStore.getState()
  const provider = providers.find((item) => item.id === providerId)
  const upstreamModel = provider ? resolveProviderModelAlias(provider, model) : model
  const modelConfig = getModelConfig(upstreamModel, provider?.type, provider)
  const defaultReasoningEffort = resolveConversationReasoningEffort(provider, model, DEFAULT_CONVERSATION_REASONING_EFFORT)
  const parameterRanges = resolveConversationGenerationParameterRanges({
    provider,
    model: upstreamModel,
    reasoningEffort: defaultReasoningEffort,
    modelConfig,
  })
  const now = Date.now()
  return {
    id: generateId(),
    title: '',
    providerId,
    model,
    providerModelMode: 'inherited',
    systemPrompt: '',
    temperature: resolveConversationDefaultTemperature(settings, parameterRanges),
    topP: resolveConversationGenerationParameterDefault('topP', parameterRanges) ?? 1,
    reasoningEffort: defaultReasoningEffort,
    maxTokens: resolveConversationDefaultMaxTokens(settings, parameterRanges),
    generationParameterOverrides: resolveConfiguredGenerationParameterOverrides(settings),
    messages: [],
    createdAt: now,
    updatedAt: now,
  }
}

interface ConversationModelSwitchOptions {
  rememberPreference?: boolean
  routingPlan?: ModelRoutingPlan
  skillUpdates?: ConversationSkillUpdates
}

export interface ChatErrorOwner {
  readonly conversationId: string
  readonly restoreRevision: number
}

interface ChatState {
  conversations: Conversation[]
  draftConversationIds: ReadonlySet<string>
  currentId: string | null
  isLoading: boolean
  error: string | null
  errorOwner?: ChatErrorOwner
  historyRows: ConversationHistoryRow[]
  pinnedConversationIds: ReadonlySet<string>
  hasLoadedHistoryPage: boolean
  historyCursor: string | null
  historyHasMore: boolean
  historyLoadingMore: boolean
  historyPageFailed: boolean

  load: (options?: { afterReplacement?: boolean }) => Promise<void>
  loadMore: (options?: { retry: boolean }) => Promise<boolean>
  ensureLoaded: (id: string, signal?: AbortSignal) => Promise<boolean>
  create: (providerId: string, model: string) => string
  /** Only the latest first-send handoff can share the new-chat editor while still a draft. */
  setupDraftId?: string
  /** First-write failures kept until their editor is reopened. Never part of history. */
  failedDraftIds: readonly string[]
  createDraft: (providerId: string, model: string) => string
  createBranchDraft: (conversationId: string, throughMessageId: string) => string | null
  createLocalSetupConversation: () => string
  select: (id: string | null) => void
  delete: (id: string) => Promise<boolean>
  getPendingHistoryRemoval: (id: string) => Promise<unknown> | undefined
  rename: (id: string, title: string) => Promise<boolean>
  setPinned: (id: string, pinned: boolean) => Promise<'saved' | 'limit' | 'failed'>
  /** Reports whether the in-memory edit was accepted. Persistence runs separately. */
  updateConversation: (id: string, updates: Partial<Conversation>) => boolean
  switchConversationModel: (id: string, providerId: string, model: string, options?: ConversationModelSwitchOptions) => boolean
  removeMessage: (convId: string, msgId: string) => void
  removeMessages: (convId: string, messageIds: ReadonlySet<string>) => number
  selectAnswerVersion: (convId: string, msgId: string) => Promise<void>
  trimAfterMessage: (convId: string, msgId: string) => void
  addMessage: (
    convId: string,
    message: Message,
    options?: { readonly persist?: boolean; readonly answerVersionOf?: string },
  ) => Promise<void>
  commitUserMessage: (convId: string, message: Message) => Promise<Conversation>
  updateMessage: (convId: string, msgId: string, updates: Partial<Message>) => void
  transitionMessageLifecycle: (
    convId: string,
    msgId: string,
    stage: ResponseLifecycleStage,
    options?: { readonly at?: number; readonly summary?: string; readonly traceId?: string },
  ) => void
  upsertMessageTrace: (convId: string, msgId: string, trace: ProcessTrace) => void
  persistRecoveredWorkspaceWritebackTrace: (
    convId: string, msgId: string, trace: ProcessTrace, signal: AbortSignal,
  ) => Promise<'projected' | 'unchanged' | 'missing'>
  appendContent: (convId: string, msgId: string, content: string) => void
  commitStreamingContent: (convId: string, msgId: string, content: string) => void
  commitStreamingTraceSnapshot: (
    convId: string,
    msgId: string,
    traces: Pick<Message, 'reasoning' | 'toolCalls' | 'retrievalTrace'>
  ) => void
  persistStreamingContentSnapshot: (convId: string, msgId: string, content: string) => void
  flushStreamingMessage: (convId: string, msgId: string) => Promise<void>
  setError: (error: string | null, owner?: ChatErrorOwner) => void
  clearAll: (mode?: 'local-data-reset') => Promise<void>
  importData: (conversations: Conversation[]) => void
  getCurrent: () => Conversation | null
}

const DEFAULT_CONVERSATION_TEMPERATURE = PROVIDER_PLATFORM_DEFAULT_TEMPERATURE
const DEFAULT_CONVERSATION_REASONING_EFFORT: Conversation['reasoningEffort'] = 'low'
const HISTORY_PAGE_SIZE = 40
const MAX_ADDRESSED_LOAD_ATTEMPTS = 3
const MAX_HISTORY_READ_ATTEMPTS = 3
const GENERATION_PARAMETER_KEYS = ['temperature', 'topP', 'topK', 'maxTokens'] as const satisfies readonly ConversationGenerationParameterKey[]
let pendingChatHydration: Promise<void> | undefined
let conversationReadRevision = 0
let historyReadGeneration = 0
let historyRowRevision = 0
let userTurnProjectionRevision = 0
const pendingConversationProjectionWrites = new Set<Promise<unknown>>()
const pendingAnswerSelections = new WeakMap<Conversation, { committed: Conversation }>()
const pendingConversationRemovals = new Map<string, Promise<boolean>>()
let pendingConversationClear: Promise<void> | undefined
// Only trust immutable lifecycle snapshots already normalized by a transition.
// An initial assistant message can supply its own, as yet unnormalized, history.
const normalizedGeneratingLifecycles = new WeakSet<MessageResponseLifecycle>()

export const useChatStore = create<ChatState>((set, get) => ({
  conversations: [],
  draftConversationIds: new Set<string>(),
  failedDraftIds: [],
  currentId: null,
  isLoading: false,
  error: null,
  historyRows: [],
  pinnedConversationIds: new Set<string>(),
  hasLoadedHistoryPage: false,
  historyCursor: null,
  historyHasMore: false,
  historyLoadingMore: false,
  historyPageFailed: false,

  getPendingHistoryRemoval: (id) => pendingConversationClear ?? pendingConversationRemovals.get(id),

  load: (options) => {
    const afterReplacement = options?.afterReplacement === true
    if (!afterReplacement && isConversationStoreRestoreBlocked()) return Promise.resolve()
    // Clear supplies the new projection or restores the old one. Do not let an
    // overlapping refresh overwrite it or discard a draft created in the meantime.
    if (pendingConversationClear) return afterReplacement
      ? pendingConversationClear.then(() => get().load(options)) : pendingConversationClear
    if (pendingChatHydration && !afterReplacement) return pendingChatHydration
    if (afterReplacement) conversationReadRevision++
    const readRevision = conversationReadRevision
    const restoreRevision = getConversationStoreRestoreRevision()
    const generation = ++historyReadGeneration
    const isCurrent = () => readRevision === conversationReadRevision && generation === historyReadGeneration &&
      restoreRevision === getConversationStoreRestoreRevision() && (afterReplacement || !isConversationStoreRestoreBlocked())
    set({
      isLoading: true,
      historyLoadingMore: false,
      historyPageFailed: false,
      ...(afterReplacement ? {
        // Durable restore can reuse the same ID with entirely different messages.
        // Never let an old cached record be used to write over the replacement.
        conversations: [], draftConversationIds: new Set<string>(), failedDraftIds: [], currentId: null,
        historyRows: [], pinnedConversationIds: new Set<string>(), hasLoadedHistoryPage: false, historyCursor: null, historyHasMore: false,
      } : {}),
    })
    if (afterReplacement) stopConversationWork()
    const initialState = get()
    const selectionRevision = getActiveConversationSelectionRevision()
    const turnRevision = userTurnProjectionRevision
    const hydration = (async () => {
      await readCurrentHistory(isCurrent, async () => {
        const page = await loadConversationHistoryPage({ limit: HISTORY_PAGE_SIZE })
        if (!isCurrent()) return { page, active: undefined }
        const savedId = await readActiveConversationSelection()
        const active = await readFirstOpenableConversation([savedId, ...page.rows.map(row => row.id)], isCurrent)
        return { page, active }
      }, ({ page, active }) => {
        const current = get()
        const selectionChanged = current.failedDraftIds.length > 0 || selectionRevision !== getActiveConversationSelectionRevision() ||
          turnRevision !== userTurnProjectionRevision ||
          current.currentId !== initialState.currentId || current.draftConversationIds !== initialState.draftConversationIds
        const selectedId = active?.id ?? null
        set({
          ...projectHistoryPage(page),
          ...(selectionChanged ? {} : {
            conversations: active ? prepareConversationsForStore([active]) : [],
            currentId: selectedId,
            draftConversationIds: new Set<string>(),
          }),
        })
        // A rollback may bring back the saved chat. Do not persist a fallback from provisional rows.
        if (!selectionChanged && isCurrent() && !isConversationStoreRestorePending() &&
            selectionRevision === getActiveConversationSelectionRevision()) {
          return trackConversationPersistence(writeActiveConversationSelection(selectedId))
        }
      })
    })().catch(error => {
      if (!isCurrent()) return
      if (!get().hasLoadedHistoryPage) set({ historyPageFailed: true })
      throw error
    }).finally(() => {
      if (pendingChatHydration !== hydration) return
      pendingChatHydration = undefined
      if (get().isLoading) set({ isLoading: false })
    })
    pendingChatHydration = hydration
    return hydration
  },

  loadMore: async (options) => {
    const restoreRevision = getConversationStoreRestoreRevision()
    while (pendingConversationClear) await pendingConversationClear
    if (isConversationStoreRestoreBlocked() || restoreRevision !== getConversationStoreRestoreRevision()) return false
    const state = get()
    if (state.isLoading || state.historyLoadingMore || (state.historyPageFailed && !options?.retry) ||
      (state.hasLoadedHistoryPage && !state.historyHasMore)) return false
    const readRevision = conversationReadRevision
    const generation = historyReadGeneration
    const isCurrent = () => readRevision === conversationReadRevision && generation === historyReadGeneration &&
      restoreRevision === getConversationStoreRestoreRevision() && !isConversationStoreRestoreBlocked()
    set({ historyLoadingMore: true, historyPageFailed: false })
    try {
      return await readCurrentHistory(isCurrent, () => loadConversationHistoryPage({
        ...(state.historyCursor ? { cursor: state.historyCursor } : {}),
        limit: HISTORY_PAGE_SIZE,
      }), (page) => set(current => ({ ...projectHistoryPage(page, current), historyLoadingMore: false })))
    } catch {
      if (!isCurrent()) return false
      set({ historyLoadingMore: false, historyPageFailed: true })
      return false
    } finally {
      if (!isCurrent() && readRevision === conversationReadRevision && generation === historyReadGeneration) {
        set({ historyLoadingMore: false })
      }
    }
  },

  ensureLoaded: async (id, signal) => {
    const restoreRevision = getConversationStoreRestoreRevision()
    const canPublish = () => !signal?.aborted && !isConversationStoreRestoreBlocked() &&
      restoreRevision === getConversationStoreRestoreRevision()
    if (!id || !canPublish()) return false
    while (pendingConversationClear || pendingChatHydration) {
      await (pendingConversationClear ?? pendingChatHydration)
      if (!canPublish()) return false
    }
    if (get().conversations.some(conversation => conversation.id === id)) return true
    const readRevision = conversationReadRevision
    let mutationRevision = 0
    const unsubscribe = subscribeConversationRecordMutation(id, () => { mutationRevision++ })
    try {
      for (let attempt = 0; attempt < MAX_ADDRESSED_LOAD_ATTEMPTS; attempt++) {
        const observedRevision = mutationRevision
        const record = await loadConversationRecord(id, signal)
        if (!canPublish() || readRevision !== conversationReadRevision) return false
        if (get().conversations.some(conversation => conversation.id === id)) return true
        // Reload behind the queued write before publishing a record that future edits can save.
        if (observedRevision !== mutationRevision) continue
        if (!record || record.id !== id) return false
        const [conversation] = prepareConversationsForStore([record])
        set(state => ({ conversations: [...state.conversations, conversation] }))
        return true
      }
      throw new Error('The conversation changed repeatedly while opening.')
    } catch (error) {
      if (!canPublish()) return false
      throw error
    } finally {
      unsubscribe()
    }
  },

  create: (providerId: string, model: string) => {
    assertConversationRestoreAllowsWrites()
    const conversation = buildConversationRecord(providerId, model)
    const id = conversation.id
    set((state) => {
      const updated = [conversation, ...state.conversations]
      void persistConversationRecord(updated, id)
      void writeActiveConversationSelection(id)
      return { conversations: updated, currentId: id }
    })
    return id
  },

  createDraft: (providerId: string, model: string) => {
    assertConversationRestoreAllowsWrites()
    const conversation = buildConversationRecord(providerId, model)
    const id = conversation.id
    set((state) => {
      const updatedDraftConversationIds = new Set(state.draftConversationIds)
      updatedDraftConversationIds.add(id)
      const updated = [conversation, ...state.conversations]
      return {
        conversations: updated,
        draftConversationIds: updatedDraftConversationIds,
        setupDraftId: id,
        currentId: id,
      }
    })
    return id
  },

  createBranchDraft: (conversationId: string, throughMessageId: string) => {
    const state = get()
    if (isConversationStoreRestoreBlocked() || isConversationLocked(conversationId) || state.draftConversationIds.has(conversationId)) return null
    const source = state.conversations.find(conversation => conversation.id === conversationId)
    if (!source) return null
    const branch = createConversationBranchDraft(source, throughMessageId, {
      id: generateId(),
      title: st('messageBubble.branchChatTitle', { title: source.title || st('conversation.untitled') }),
      now: Date.now(),
    })
    if (!branch) return null
    set({
      conversations: [branch, ...state.conversations],
      draftConversationIds: new Set([...state.draftConversationIds, branch.id]),
      currentId: branch.id,
    })
    return branch.id
  },

  createLocalSetupConversation: () => {
    assertConversationRestoreAllowsWrites()
    const id = generateId()
    const conversation: Conversation = {
      id,
      title: st('chatRunner.setup.guideTitle'),
      providerId: 'local-setup',
      model: 'local-guide',
      providerModelMode: 'inherited',
      systemPrompt: '',
      temperature: DEFAULT_CONVERSATION_TEMPERATURE,
      maxTokens: 1024,
      generationParameterOverrides: {},
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    set((state) => {
      const updated = [conversation, ...state.conversations]
      void persistConversationRecord(updated, id)
      void writeActiveConversationSelection(id)
      return { conversations: updated, currentId: id }
    })
    return id
  },

  select: (id: string | null) => {
    if (isConversationStoreRestoreBlocked()) return
    set((state) => {
      if (id !== null && state.failedDraftIds.includes(id)) {
        return { currentId: id, failedDraftIds: state.failedDraftIds.filter(key => key !== id) }
      }
      if (!state.draftConversationIds.size || (id !== null && state.draftConversationIds.has(id))) {
        return { currentId: id }
      }
      const pendingDrafts = new Set([...state.draftConversationIds].filter(key =>
        state.failedDraftIds.includes(key) || hasPendingConversationUserTurn(key)))
      const conversations = state.conversations.filter(conversation =>
        !state.draftConversationIds.has(conversation.id) || pendingDrafts.has(conversation.id))
      return {
        conversations,
        draftConversationIds: pendingDrafts,
        currentId: id,
      }
    })
    if (id === null || !get().draftConversationIds.has(id)) void writeActiveConversationSelection(id)
  },

  delete: (id: string) => {
    if (isConversationStoreRestoreBlocked() || pendingConversationClear || isConversationLocked(id)) return Promise.resolve(false)
    const removeLoadedConversation = () => {
      set((state) => {
        const updated = state.conversations.some(c => c.id === id)
          ? state.conversations.filter(c => c.id !== id) : state.conversations
        const draftConversationIds = state.draftConversationIds.has(id)
          ? new Set([...state.draftConversationIds].filter(draftId => draftId !== id)) : state.draftConversationIds
        const nextCurrentId = state.currentId === id ? updated[0]?.id ?? null : state.currentId
        if (nextCurrentId !== state.currentId && (nextCurrentId === null || !draftConversationIds.has(nextCurrentId))) {
          void trackConversationPersistence(writeActiveConversationSelection(nextCurrentId))
        }
        return {
          conversations: updated,
          draftConversationIds,
          failedDraftIds: state.failedDraftIds.filter(key => key !== id),
          currentId: nextCurrentId,
          pinnedConversationIds: withHistoryPin(state.pinnedConversationIds, id, false),
          historyRows: state.historyRows.some(row => row.id === id)
            ? state.historyRows.filter(row => row.id !== id) : state.historyRows,
        }
      })
    }
    // Stop drains the active stream and writes its terminal status before the
    // lock blocks new turns. Those writes must survive a failed deletion.
    cancelConversationAssistantDetachedWork(id)
    abortStream(id)
    if (get().draftConversationIds.has(id) && !hasPendingConversationUserTurn(id)) {
      removeLoadedConversation()
      return Promise.resolve(true)
    }
    const unlock = lockConversation(id)
    const unsubscribe = subscribeConversationRecordRemoval(event => {
      if (event.kind === 'deleted' && event.conversationId === id) {
        historyRowRevision++
        removeLoadedConversation()
      }
    })
    const deletion = (async () => {
      try {
        await trackConversationPersistence(deleteConversationRecord(id))
        return true
      } catch {
        return false
      } finally {
        unsubscribe()
        unlock()
      }
    })()
    pendingConversationRemovals.set(id, deletion)
    const releasePendingRemoval = () => {
      if (pendingConversationRemovals.get(id) === deletion) pendingConversationRemovals.delete(id)
    }
    void deletion.then(releasePendingRemoval, releasePendingRemoval)
    return deletion
  },

  rename: async (id: string, title: string) => {
    if (isConversationStoreRestoreBlocked() || pendingConversationClear || isConversationLocked(id)) return false
    const state = get()
    const readRevision = conversationReadRevision
    const updatedAt = Date.now()
    if (state.draftConversationIds.has(id)) {
      if (!state.conversations.some(conversation => conversation.id === id)) return false
      set(current => ({ conversations: current.conversations.map(conversation => conversation.id === id ? { ...conversation, title, updatedAt } : conversation) }))
      if (hasPendingConversationUserTurn(id)) {
        return persistConversationRecord(get().conversations, id, { draft: true }).then(() => true, () => false)
      }
      return true
    }
    // Keep the last saved title until this metadata-only write commits.
    const previousUpdatedAt = state.conversations.find(conversation => conversation.id === id)?.updatedAt
    const write = trackConversationPersistence(renameConversationRecord(id, title, updatedAt, row => {
      // A page started before this commit can contain the old title even if
      // the affected chat was never opened. Retry that read against storage.
      historyRowRevision++
      if (readRevision !== conversationReadRevision) return
      set(current => {
        const existing = row ?? current.historyRows.find(item => item.id === id)
        return {
          conversations: current.conversations.some(conversation => conversation.id === id)
            ? current.conversations.map(conversation => conversation.id === id ? {
                ...conversation, title,
                updatedAt: conversation.updatedAt === previousUpdatedAt ? updatedAt : Math.max(conversation.updatedAt, updatedAt),
              } : conversation)
            : current.conversations,
          historyRows: existing
            ? mergeOrderedHistoryRows(current.historyRows.filter(item => item.id !== id), [row ?? { ...existing, title, updatedAt }])
            : current.historyRows,
        }
      })
    }))
    pendingConversationProjectionWrites.add(write)
    try { return await write } catch { return false }
    finally { pendingConversationProjectionWrites.delete(write) }
  },

  setPinned: async (id, pinned) => {
    if (isConversationStoreRestoreBlocked() || pendingConversationClear || isConversationLocked(id) ||
        get().draftConversationIds.has(id)) return 'failed'
    const readRevision = conversationReadRevision
    const write = trackConversationPersistence(setConversationHistoryPin(id, pinned, row => {
      historyRowRevision++
      if (readRevision !== conversationReadRevision) return
      set(current => ({
        pinnedConversationIds: withHistoryPin(current.pinnedConversationIds, id, pinned),
        // A search result may be far beyond the browse cursor. Keep its lightweight row
        // in chronological order even after unpinning; later pages deduplicate it.
        historyRows: current.historyRows.some(item => item.id === id)
          ? current.historyRows : mergeOrderedHistoryRows(current.historyRows, [row]),
      }))
    }))
    pendingConversationProjectionWrites.add(write)
    try {
      const result = await write
      return result === 'limit' ? 'limit' : result ? 'saved' : 'failed'
    } catch {
      return 'failed'
    } finally {
      pendingConversationProjectionWrites.delete(write)
    }
  },

  updateConversation: (id: string, updates: Partial<Conversation>) => {
    if (isConversationStoreRestoreBlocked() || isConversationLocked(id)) return false
    const state = get()
    const index = state.conversations.findIndex((conversation) => conversation.id === id)
    if (index < 0) return false
    const updated = state.conversations.slice()
    updated[index] = applyConversationUpdates(updated[index], updates)
    updated[index].updatedAt = Date.now()
    persistEditedConversation(updated, id, state.draftConversationIds.has(id), updates.messages ? true : undefined)
    set({ conversations: updated })
    return true
  },

  switchConversationModel: (id, providerId, model, options) => {
    if (isConversationStoreRestoreBlocked() || isConversationLocked(id) || hasActiveStream(id)) return false
    if (!get().conversations.some((conversation) => conversation.id === id)) return false
    const nextModel = model.trim()
    if (!nextModel) return false
    const routingPlan = normalizeModelRoutingPlan(options?.routingPlan)
    if (options?.routingPlan && (!routingPlan || !isModelRoutingPlanTarget(routingPlan, { providerId, model: nextModel }))) return false
    const { providers, settings } = useSettingsStore.getState()
    const provider = providers.find((item) => item.id === providerId)
    if (!provider) {
      get().setError(st('chat.providerMissingDescription', { providerId }))
      return false
    }
    const access = resolveProviderModelAliasAccess({ provider, model: nextModel, settings })
    if (!access.allowed) {
      get().setError(st('chat.modelSwitchBlockedMessage', { model: nextModel, provider: provider.name }))
      return false
    }
    const upstreamModel = resolveProviderModelAlias(provider, nextModel)
    const modelConfig = getModelConfig(upstreamModel, provider.type, provider)
    set((state) => {
      const updated = state.conversations.map((conversation) => {
        if (conversation.id !== id) return conversation
        // Apply the skill only after the switch is allowed, before clamping to the target model.
        const c = options?.skillUpdates ? applyConversationUpdates(conversation, options.skillUpdates) : conversation
        const currentOverrides = resolveStoredGenerationParameterOverrides(c)
        const nextReasoningEffort = resolveConversationReasoningEffort(provider, nextModel, c.reasoningEffort)
        const nextRanges = resolveConversationGenerationParameterRanges({
          provider,
          model: upstreamModel,
          reasoningEffort: nextReasoningEffort,
          temperature: c.temperature,
          topP: c.topP,
          topK: c.topK,
          maxTokens: c.maxTokens,
          modelConfig,
        })
        const nextMaxTokens = currentOverrides?.maxTokens === true
          ? clampConversationGenerationParameter('maxTokens', c.maxTokens, nextRanges) ?? resolveConversationDefaultMaxTokens(settings, nextRanges)
          : resolveConversationDefaultMaxTokens(settings, nextRanges)
        const nextTemperature = currentOverrides?.temperature === true
          ? clampConversationGenerationParameter('temperature', c.temperature, nextRanges) ?? resolveConversationDefaultTemperature(settings, nextRanges)
          : resolveConversationDefaultTemperature(settings, nextRanges)
        const nextTopP = currentOverrides?.topP === true
          ? clampConversationGenerationParameter('topP', c.topP, nextRanges) ?? resolveConversationGenerationParameterDefault('topP', nextRanges) ?? 1
          : resolveConversationGenerationParameterDefault('topP', nextRanges) ?? 1
        const nextTopK = currentOverrides?.topK === true
          ? clampConversationGenerationParameter('topK', c.topK, nextRanges)
          : undefined
        const nextGenerationParameterOverrides = compactGenerationParameterOverrides({
          temperature: currentOverrides?.temperature === true,
          topP: currentOverrides?.topP === true,
          topK: currentOverrides?.topK === true,
          maxTokens: currentOverrides?.maxTokens === true,
        }, true)
        const nextConversation: Conversation = {
          ...applyConversationModelPreference(c, { providerId, model: nextModel, routingPlan }, Date.now()),
          maxTokens: nextMaxTokens || resolveConversationDefaultMaxTokens(settings, nextRanges),
          temperature: nextTemperature,
          topP: nextTopP,
          topK: nextTopK,
          reasoningEffort: nextReasoningEffort,
          updatedAt: Date.now(),
        }
        if (nextGenerationParameterOverrides) {
          nextConversation.generationParameterOverrides = nextGenerationParameterOverrides
        } else {
          delete nextConversation.generationParameterOverrides
        }
        return nextConversation
      })
      persistEditedConversation(updated, id, state.draftConversationIds.has(id))
      return { conversations: updated }
    })
    // Separate stores, not an atomic commit. A global save failure must not
    // undo the explicit Conversation selection or bypass its full-save barrier.
    if (options?.rememberPreference !== false) {
      void useSettingsStore.getState().rememberPreferredModel(providerId, nextModel).catch(() => {
        get().setError(st('chat.preferredModelSaveFailed'))
      })
    }
    return true
  },

  removeMessage: (convId: string, msgId: string) => {
    get().removeMessages(convId, new Set([msgId]))
  },

  removeMessages: (convId, messageIds) => {
    if (!messageIds.size || isConversationStoreRestoreBlocked() || isConversationLocked(convId)) return 0
    let removed = 0
    set((state) => {
      const updated = state.conversations.map((c) => {
        if (c.id !== convId) return c
        const messages = c.messages.filter((message) => !messageIds.has(message.id))
        removed = c.messages.length - messages.length
        if (!removed) return c
        return {
          ...c,
          ...retainConversationMessages(c, messages),
          updatedAt: Date.now(),
        }
      })
      if (!removed) return state
      persistEditedConversation(updated, convId, state.draftConversationIds.has(convId), messageIds)
      return { conversations: updated }
    })
    return removed
  },

  trimAfterMessage: (convId: string, msgId: string) => {
    if (isConversationStoreRestoreBlocked() || isConversationLocked(convId)) return
    set((state) => {
      let changed = false
      const updated = state.conversations.map((c) => {
        if (c.id !== convId) return c
        const index = c.messages.findIndex((m) => m.id === msgId)
        if (index < 0) return c
        // A pending send is already after the visible tail, even before it appears on screen.
        if (index === c.messages.length - 1 && !hasPendingConversationUserTurn(convId)) return c
        changed = true
        return {
          ...c,
          ...retainConversationMessages(c, c.messages.slice(0, index + 1)),
          updatedAt: Date.now(),
        }
      })
      if (!changed) return state
      persistEditedConversation(updated, convId, state.draftConversationIds.has(convId), true)
      return { conversations: updated }
    })
  },

  addMessage: (
    convId: string,
    message: Message,
    options: { readonly persist?: boolean; readonly answerVersionOf?: string } = {},
  ) => {
    if (isConversationStoreRestoreBlocked() || isConversationLocked(convId)) return Promise.resolve()
    let durability = Promise.resolve()
    set((state) => {
      const draftConversationIds = new Set(state.draftConversationIds)
      const wasDraft = draftConversationIds.delete(convId)
      const updated = state.conversations.map((c) => {
        if (c.id !== convId) return c
        const firstUserMsg = c.messages.length === 0 && message.role === 'user'
        const nextMessage = message.role === 'assistant'
          ? {
              ...message,
              // Render a real placeholder immediately. Runtime admission will
              // advance this from preparing to sending/waiting.
              responseLifecycle: message.responseLifecycle
                ?? createInitialAssistantResponseLifecycle(message),
            }
          : message
        return {
          ...c,
          title: c.title || (firstUserMsg ? generateTitle(message.content) : c.title),
          ...appendConversationAnswerAttempt(c, nextMessage, options.answerVersionOf),
          updatedAt: Date.now(),
        }
      })
      durability = options.persist === false
        ? Promise.resolve()
        : persistConversationRecord(updated, convId)
      if (wasDraft) {
        void durability
          .then(() => {
            if (get().currentId !== convId) return
            return writeActiveConversationSelection(convId)
          })
          .catch(() => undefined)
      }
      return { conversations: updated, ...(wasDraft ? {
        draftConversationIds, failedDraftIds: state.failedDraftIds.filter(key => key !== convId),
      } : {}) }
    })
    return durability
  },

  commitUserMessage: async (convId, message) => {
    assertConversationRestoreAllowsWrites()
    const source = get().conversations.find(conversation => conversation.id === convId)
    const setupHandoff = get().setupDraftId === convId
    if (!source || message.role !== 'user' || pendingConversationClear || isConversationLocked(convId)) {
      throw new Error('conversation_user_projection_missing')
    }
    const readRevision = conversationReadRevision
    const updatedAt = Date.now()
    userTurnProjectionRevision++
    const writing = trackConversationPersistence(saveConversationUserTurn(source, message.id, (conversation, before) => {
      if (conversation.messages.some(item => item.id === message.id)) return conversation
      let index = conversation.messages.length
      while (index > 0 && !before.has(conversation.messages[index - 1].id)) index--
      const messages = [...conversation.messages]
      messages.splice(index, 0, message)
      return {
        ...conversation,
        messages,
        title: conversation.title || (index === 0 ? generateTitle(message.content) : ''),
        updatedAt: Math.max(updatedAt, conversation.updatedAt),
      }
    }, sanitizeConversationRecord, project => {
      if (readRevision !== conversationReadRevision) return
      let persistSelection = false
      userTurnProjectionRevision++
      set(state => {
        if (!state.conversations.some(conversation => conversation.id === convId)) return state
        const draftConversationIds = new Set(state.draftConversationIds)
        persistSelection = draftConversationIds.delete(convId) && state.currentId === convId
        return {
          conversations: project ? state.conversations.map(conversation =>
            conversation.id === convId ? project(conversation) : conversation) : state.conversations,
          draftConversationIds: draftConversationIds.size === state.draftConversationIds.size
            ? state.draftConversationIds : draftConversationIds,
          ...(state.failedDraftIds.includes(convId) ? { failedDraftIds: state.failedDraftIds.filter(id => id !== convId) } : {}),
        }
      })
      if (persistSelection && get().currentId === convId) void trackConversationPersistence(writeActiveConversationSelection(convId))
    }))
    pendingConversationProjectionWrites.add(writing)
    try {
      return await writing
    } finally {
      pendingConversationProjectionWrites.delete(writing)
      // A hidden home tab can still have this chat selected. Keep a failed
      // independent editor reachable until it is reopened or saved.
      if (!hasPendingConversationUserTurn(convId)) set(state => {
        if (!state.draftConversationIds.has(convId)) return state
        if (!setupHandoff) return state.failedDraftIds.includes(convId)
          ? state : { failedDraftIds: [...state.failedDraftIds, convId] }
        if (state.currentId === convId) return state
        const draftConversationIds = new Set(state.draftConversationIds)
        draftConversationIds.delete(convId)
        return { draftConversationIds, conversations: state.conversations.filter(item => item.id !== convId) }
      })
    }
  },

  selectAnswerVersion: async (convId, msgId) => {
    if (isConversationStoreRestoreBlocked() || pendingConversationClear || isConversationLocked(convId) || hasActiveStream(convId)) return
    const state = get()
    const previous = state.conversations.find(item => item.id === convId)
    if (!previous) return
    const next = selectConversationAnswerVersion(previous, msgId)
    if (next === previous) return
    const selected = { ...next, updatedAt: Date.now() }
    const conversations = state.conversations.map(item => item === previous ? selected : item)
    const draft = state.draftConversationIds.has(convId)
    if (draft && !hasPendingConversationUserTurn(convId)) {
      set({ conversations })
      return
    }

    // Consecutive optimistic choices share a checkpoint. The write queue settles in
    // order, so only a successful save can advance the rollback target.
    const checkpoint = pendingAnswerSelections.get(previous) ?? { committed: previous }
    const writing = persistConversationRecord(conversations, convId, { draft })
    pendingAnswerSelections.set(selected, checkpoint)
    pendingConversationProjectionWrites.add(writing)
    set({ conversations })
    try {
      await writing
      checkpoint.committed = selected
    } catch (error) {
      // A newer choice, message or restored record owns a different snapshot.
      set(current => current.conversations.includes(selected) ? {
        conversations: current.conversations.map(item => item === selected ? checkpoint.committed : item),
      } : current)
      throw error
    } finally {
      pendingAnswerSelections.delete(selected)
      pendingConversationProjectionWrites.delete(writing)
    }
  },

  updateMessage: (convId: string, msgId: string, updates: Partial<Message>) => {
    if (isConversationStoreRestoreBlocked()) return
    set((state) => {
      let found = false
      const updated = state.conversations.map((c) => {
        if (c.id !== convId) return c
        const index = c.messages.findIndex(message => message.id === msgId)
        if (index < 0) return c
        found = true
        const safeUpdates = sanitizeMessageTraceUpdates(updates)
        const messages = c.messages.slice()
        messages[index] = applyMessageUpdateWithLifecycle(c.messages[index], safeUpdates)
        const next = { ...c, messages, updatedAt: Date.now() }
        const previous = c.messages.at(-1)
        // Keep the selected old answer throughout preparation/cancellation.
        // Only the exact newest attempt becoming complete adopts its version.
        return safeUpdates.status === 'done' && previous?.id === msgId && previous.answerVersionOf && previous.status !== 'done'
          ? selectConversationAnswerVersion(next, msgId) : next
      })
      if (!found) return state
      persistEditedConversation(updated, convId, state.draftConversationIds.has(convId))
      return { conversations: updated }
    })
  },

  transitionMessageLifecycle: (convId, msgId, stage, options = {}) => {
    if (isConversationStoreRestoreBlocked()) return
    if (stage === 'generating' && options.summary === undefined && options.traceId === undefined) {
      const tail = get().conversations.find(conversation => conversation.id === convId)?.messages.at(-1)
      if (tail?.id === msgId && tail.role === 'assistant' && tail.status === 'streaming'
        && tail.responseLifecycle?.stage === 'generating' && normalizedGeneratingLifecycles.has(tail.responseLifecycle)) return
    }
    let shouldDebouncePersist = false
    set((state) => {
      let changed = false
      const updated = state.conversations.map((conversation) => {
        if (conversation.id !== convId) return conversation
        const messages = conversation.messages.map((message) => {
          if (message.id !== msgId || message.role !== 'assistant') return message
          shouldDebouncePersist = message.status === 'streaming'
          const nextLifecycle = transitionResponseLifecycle(
            message.responseLifecycle,
            stage,
            options.at ?? Date.now(),
            {
              summary: safeResponseLifecycleSummary(options.summary),
              traceId: options.traceId,
            },
          )
          const equivalent = areResponseLifecyclesEquivalent(message.responseLifecycle, nextLifecycle)
          const lifecycle = equivalent ? message.responseLifecycle : nextLifecycle
          if (lifecycle?.stage === 'generating') normalizedGeneratingLifecycles.add(lifecycle)
          if (equivalent) return message
          changed = true
          return { ...message, responseLifecycle: nextLifecycle }
        })
        return messages.some((message, index) => message !== conversation.messages[index])
          ? { ...conversation, messages, updatedAt: Date.now() }
          : conversation
      })
      if (changed) {
        if (shouldDebouncePersist) scheduleStreamingPersist(get, convId, msgId)
        else void persistConversationRecord(updated, convId)
      }
      return changed ? { conversations: updated } : state
    })
  },

  upsertMessageTrace: (convId: string, msgId: string, trace: ProcessTrace) => {
    if (isConversationStoreRestoreBlocked()) return
    set((state) => {
      let shouldDebouncePersist = false
      let changed = false
      const updated = state.conversations.map((c) => {
        if (c.id !== convId) return c
        let conversationChanged = false
        const messages = c.messages.map((m) =>
          {
            if (m.id !== msgId) return m
            shouldDebouncePersist = m.status === 'streaming'
            const safeTrace = sanitizeProcessTraceForStore(trace)
            const nextMessage = upsertTraceOnMessage(m, safeTrace)
            const lifecycleStage = lifecycleStageForTrace(safeTrace, Boolean(m.content || m.responseText))
            const nextWithLifecycle = lifecycleStage
              ? applyLifecycleTransition(nextMessage, lifecycleStage, responseLifecycleTraceTimestamp(safeTrace), {
                  summary: safeResponseLifecycleTraceSummary(safeTrace),
                  traceId: safeTrace.id,
                })
              : nextMessage
            if (nextWithLifecycle !== m) {
              conversationChanged = true
              changed = true
            }
            return nextWithLifecycle
          }
        )
        if (!conversationChanged) return c
        return {
          ...c,
          messages,
          updatedAt: Date.now(),
        }
      })
      if (!changed) return state
      if (shouldDebouncePersist) {
        scheduleStreamingPersist(get, convId, msgId)
      } else {
        void persistConversationRecord(updated, convId)
      }
      return { conversations: updated }
    })
  },

  async persistRecoveredWorkspaceWritebackTrace(convId, msgId, trace, signal) {
    return persistConversationWorkspaceWritebackTrace(convId, msgId, sanitizeProcessTraceForStore(trace), signal, (persisted) => {
      const committed = sanitizeProcessTraceForStore(persisted)
      set((state) => {
        const conversation = state.conversations.find(item => item.id === convId)
        const message = conversation?.messages.find(item => item.id === msgId && item.role === 'assistant')
        if (!conversation || !message) return state
        const traces = message.retrievalTrace ?? []
        const index = traces.findIndex(item => item.id === committed.id)
        if (index >= 0 && areProcessTracesEquivalent(traces[index], committed)
          && !traces.slice(index + 1).some(item => item.id === committed.id)) return state
        const retrievalTrace = index < 0 ? [...traces, committed] : [
          ...traces.slice(0, index), committed, ...traces.slice(index + 1).filter(item => item.id !== committed.id),
        ]
        return { conversations: state.conversations.map(item => item === conversation
          ? { ...conversation, messages: conversation.messages.map(entry => entry === message ? { ...entry, retrievalTrace } : entry) }
          : item) }
      })
    })
  },

  appendContent: (convId: string, msgId: string, content: string) => {
    get().commitStreamingContent(convId, msgId, content)
  },

  commitStreamingContent: (convId: string, msgId: string, content: string) => {
    if (!content || isConversationStoreRestoreBlocked()) return
    set((state) => {
      const updated = buildStreamingContentSnapshot(state.conversations, convId, msgId, content, 'commit')
      if (!updated) return state
      scheduleStreamingPersist(get, convId, msgId)
      return { conversations: updated }
    })
  },

  commitStreamingTraceSnapshot: (convId: string, msgId: string, traces: Pick<Message, 'reasoning' | 'toolCalls' | 'retrievalTrace'>) => {
    if (isConversationStoreRestoreBlocked()) return
    const safeTraces = sanitizeMessageTraceUpdates(traces)
    set((state) => {
      const updated = buildStreamingTraceSnapshot(state.conversations, convId, msgId, safeTraces)
      if (!updated) return state
      return { conversations: updated }
    })
  },

  persistStreamingContentSnapshot: (convId: string, msgId: string, content: string) => {
    if (isConversationStoreRestoreBlocked()) return
    set(state => {
      const snapshot = buildStreamingContentSnapshot(state.conversations, convId, msgId, content, 'checkpoint')
      if (!snapshot) return state
      // Later metadata and trace saves use the canonical conversation too.
      // Keep it in sync at checkpoint boundaries, not on every token.
      cancelStreamingPersist(convId, msgId)
      void persistStreamingConversationQueued(snapshot, convId)
      return { conversations: snapshot }
    })
  },

  flushStreamingMessage: async (convId: string, msgId: string) => {
    assertConversationRestoreAllowsWrites()
    await flushStreamingPersist(get, convId, msgId)
  },

  setError: (error, owner) => {
    set({ error, errorOwner: error ? owner : undefined })
  },

  clearAll: async (mode) => {
    assertConversationRestoreAllowsWrites()
    const restoreRevision = getConversationStoreRestoreRevision()
    if (pendingConversationClear) throw new Error('conversation_clear_in_progress')
    let finishClear!: () => void
    pendingConversationClear = new Promise(resolve => { finishClear = resolve })
    try {
      // Snapshot only after pending single-record deletes settle, and prohibit
      // new ones until rollback can no longer restore a committed deletion.
      if (pendingConversationRemovals.size) await Promise.all(pendingConversationRemovals.values())
      // A failed clear must restore the state after sends, renames, pins and answer choices settle.
      if (pendingConversationProjectionWrites.size) await Promise.allSettled(pendingConversationProjectionWrites)
      assertConversationRestoreAllowsWrites(restoreRevision)
      const selectionRevision = getActiveConversationSelectionRevision()
      conversationReadRevision++
      // Old reads may still finish, but must not hold up fresh post-clear hydration.
      pendingChatHydration = undefined
      stopConversationWork()
      // Stopping commits buffered output and settles live replies synchronously.
      // A failed clear must keep that output without reviving the stopped stream.
      const previous = get()
      const empty: Conversation[] = []
      const emptyHistory: ConversationHistoryRow[] = []
      set({
        conversations: empty,
        draftConversationIds: new Set<string>(),
        failedDraftIds: [],
        currentId: null,
        isLoading: false,
        error: null,
        errorOwner: undefined,
        historyRows: emptyHistory,
        pinnedConversationIds: new Set<string>(),
        hasLoadedHistoryPage: true,
        historyCursor: null,
        historyHasMore: false,
        historyLoadingMore: false,
        historyPageFailed: false,
      })
      try {
        await trackConversationPersistence(replaceConversationRecords(empty, mode))
      } catch (error) {
        // Restore the durable page independently of a newer local selection/draft.
        set(current => ({
          ...(current.conversations === empty ? {
            conversations: previous.conversations,
            draftConversationIds: previous.draftConversationIds,
            failedDraftIds: previous.failedDraftIds,
            currentId: previous.currentId,
          } : {}),
          ...(current.historyRows === emptyHistory ? {
            historyRows: previous.historyRows,
            pinnedConversationIds: previous.pinnedConversationIds,
            hasLoadedHistoryPage: previous.hasLoadedHistoryPage,
            historyCursor: previous.historyCursor,
            historyHasMore: previous.historyHasMore,
            historyLoadingMore: false,
            historyPageFailed: previous.historyPageFailed,
          } : {}),
        }))
        throw error
      }
      // The selection queue also tracks choices hidden by a newer unsent draft.
      if (getActiveConversationSelectionRevision() === selectionRevision) {
        await trackConversationPersistence(writeActiveConversationSelection(null))
      }
    } finally {
      pendingConversationClear = undefined
      finishClear()
    }
  },

  importData: (conversations: Conversation[]) => {
    assertConversationRestoreAllowsWrites()
    const readRevision = ++conversationReadRevision
    pendingChatHydration = undefined
    stopConversationWork()
    const cleaned = prepareConversationsForStore(conversations)
    const currentId = cleaned[0]?.id ?? null
    set({
      conversations: cleaned,
      draftConversationIds: new Set<string>(),
      failedDraftIds: [],
      currentId,
      error: null,
      errorOwner: undefined,
      isLoading: false,
      historyRows: [],
      pinnedConversationIds: new Set<string>(),
      hasLoadedHistoryPage: true,
      historyCursor: null,
      historyHasMore: false,
      historyLoadingMore: false,
      historyPageFailed: false,
    })
    void writeActiveConversationSelection(currentId)
    void persistConversations(cleaned, new Set<string>(), pins => {
      if (readRevision === conversationReadRevision) set({ pinnedConversationIds: new Set(pins.map(row => row.id)) })
    })
  },

  getCurrent: () => {
    const { conversations, currentId } = get()
    return conversations.find((conversation) => conversation.id === currentId) ?? null
  },
}))

type StreamingPersistHandle = ReturnType<typeof setTimeout>

const STREAMING_PERSIST_DELAY_MS = 420
const streamingPersistTimers = new Map<string, StreamingPersistHandle>()

function assertConversationRestoreAllowsWrites(revision = getConversationStoreRestoreRevision()): void {
  if (isConversationStoreRestoreBlocked() || revision !== getConversationStoreRestoreRevision()) {
    throw new Error(CONVERSATION_STORE_RESTORE_WRITE_BLOCKED_ERROR)
  }
}

function stopConversationWork(): void {
  cancelAllConversationAssistantDetachedWork()
  abortAllStreams()
  for (const timer of streamingPersistTimers.values()) clearTimeout(timer)
  streamingPersistTimers.clear()
}

function streamingPersistKey(convId: string, msgId: string): string {
  return `${convId}:${msgId}`
}

function buildStreamingContentSnapshot(
  conversations: Conversation[],
  convId: string,
  msgId: string,
  content: string,
  mode: 'commit' | 'checkpoint',
): Conversation[] | null {
  if (!content) return null
  let changed = false
  const updated = conversations.map((conversation) => {
    if (conversation.id !== convId) return conversation
    let conversationChanged = false
    const messages = conversation.messages.map((message) => {
      if (message.id !== msgId) return message
      const contentUnchanged = message.content === content && (message.responseText ?? message.content) === content
      // A delayed snapshot is not a new provider event: preserve intervening
      // tool stages and never overwrite an already paused or finished reply.
      if (mode === 'checkpoint' && (!isMessageResponseActive(message) ||
        (message.responseLifecycle && isTerminalResponseLifecycleStage(message.responseLifecycle.stage)))) return message
      const nextLifecycle = mode === 'commit' && message.role === 'assistant'
        ? transitionResponseLifecycle(
            message.responseLifecycle,
            'generating',
            Date.now(),
          )
        : message.responseLifecycle
      if (contentUnchanged && areResponseLifecyclesEquivalent(message.responseLifecycle, nextLifecycle)) return message
      conversationChanged = true
      changed = true
      return {
        ...message,
        content,
        responseText: content,
        ...(nextLifecycle ? { responseLifecycle: nextLifecycle } : {}),
      }
    })
    if (!conversationChanged) return conversation
    return {
      ...conversation,
      messages,
      updatedAt: Date.now(),
    }
  })
  return changed ? updated : null
}

function buildStreamingTraceSnapshot(
  conversations: Conversation[],
  convId: string,
  msgId: string,
  traces: Pick<Message, 'reasoning' | 'toolCalls' | 'retrievalTrace'>
): Conversation[] | null {
  let changed = false
  const updated = conversations.map((conversation) => {
    if (conversation.id !== convId) return conversation
    let conversationChanged = false
    const messages = conversation.messages.map((message) => {
      if (message.id !== msgId) return message
      if (
        areProcessTraceListsEquivalent(message.reasoning, traces.reasoning) &&
        areProcessTraceListsEquivalent(message.toolCalls, traces.toolCalls) &&
        areProcessTraceListsEquivalent(message.retrievalTrace, traces.retrievalTrace)
      ) {
        return message
      }
      conversationChanged = true
      changed = true
      return {
        ...message,
        reasoning: traces.reasoning,
        toolCalls: traces.toolCalls,
        retrievalTrace: traces.retrievalTrace,
      }
    })
    if (!conversationChanged) return conversation
    return {
      ...conversation,
      messages,
      updatedAt: Date.now(),
    }
  })
  return changed ? updated : null
}

function scheduleStreamingPersist(getState: () => ChatState, convId: string, msgId: string): void {
  const key = streamingPersistKey(convId, msgId)
  const existing = streamingPersistTimers.get(key)
  if (existing !== undefined) clearTimeout(existing)
  const restoreRevision = getConversationStoreRestoreRevision()
  const timer = setTimeout(() => {
    if (streamingPersistTimers.get(key) !== timer) return
    streamingPersistTimers.delete(key)
    if (isConversationStoreRestoreBlocked() || restoreRevision !== getConversationStoreRestoreRevision()) return
    void persistStreamingConversationQueued(getState().conversations, convId)
  }, STREAMING_PERSIST_DELAY_MS)
  streamingPersistTimers.set(key, timer)
}

function cancelStreamingPersist(convId: string, msgId: string): void {
  const key = streamingPersistKey(convId, msgId)
  const timer = streamingPersistTimers.get(key)
  if (timer !== undefined) {
    clearTimeout(timer)
    streamingPersistTimers.delete(key)
  }
}

async function flushStreamingPersist(getState: () => ChatState, convId: string, msgId: string): Promise<void> {
  cancelStreamingPersist(convId, msgId)
  await persistConversationRecord(getState().conversations, convId)
}

function persistStreamingConversationQueued(
  conversations: Conversation[],
  convId: string,
): Promise<void> {
  return persistConversationRecord(conversations, convId)
}

function persistConversationRecord(
  conversations: Conversation[],
  convId: string,
  options?: { draft?: boolean; discardPendingUserTurns?: true | ReadonlySet<string> },
): Promise<void> {
  const sourceConversation = conversations.find((item) => item.id === convId)
  if (!sourceConversation) return Promise.resolve()
  return trackConversationPersistence(saveConversationRecord(sourceConversation, { ...options, prepare: sanitizeConversationRecord }))
}

function sanitizeConversationRecord(conversation: Conversation): Conversation {
  return sanitizeConversationsForPersistence([conversation])[0]
}

function persistEditedConversation(
  conversations: Conversation[], convId: string, draft: boolean, discardPendingUserTurns?: true | ReadonlySet<string>,
): void {
  if (!draft || hasPendingConversationUserTurn(convId)) {
    void persistConversationRecord(conversations, convId, { draft, discardPendingUserTurns })
  }
}

function persistConversations(
  conversations: Conversation[],
  draftConversationIds: ReadonlySet<string> = useChatStore.getState().draftConversationIds,
  onReplacedPins?: (pins: readonly ConversationHistoryRow[]) => void,
): Promise<void> {
  const snapshot = sanitizeConversationsForPersistence(conversations)
    .filter((conversation) => !draftConversationIds.has(conversation.id))
  return trackConversationPersistence(replaceConversationRecords(snapshot, undefined, onReplacedPins))
}

function trackConversationPersistence<T>(operation: Promise<T>): Promise<T> {
  const reported = operation.catch((error: unknown) => {
    const detail = extractUserFacingErrorDetail(error) || st('error.unknownError')
    const safeDetail = clampTraceText(redactSensitiveText(detail), 240) || st('error.unknownError')
    useChatStore.getState().setError(st('storage.sqliteSyncFailed', { message: safeDetail }))
    throw error
  })
  void reported.catch(() => undefined)
  return reported
}

function prepareConversationsForStore(conversations: Conversation[]): Conversation[] {
  return sanitizeConversationGenerationParameterOverridesForStore(sanitizeConversationInternalOutputsForStore(sanitizeConversationAttachmentsForStore(sanitizeConversationTracesForStore(conversations))))
}

function compareHistoryRows(left: ConversationHistoryRow, right: ConversationHistoryRow): number {
  if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt
  // SQLite BINARY compares UTF-8, whose order follows Unicode code points.
  for (let index = 0; index < left.id.length && index < right.id.length;) {
    const leftPoint = left.id.codePointAt(index)!
    const rightPoint = right.id.codePointAt(index)!
    if (leftPoint !== rightPoint) return leftPoint - rightPoint
    index += leftPoint > 0xffff ? 2 : 1
  }
  return left.id.length - right.id.length
}

function mergeOrderedHistoryRows(rows: ConversationHistoryRow[], incoming: ConversationHistoryRow[]): ConversationHistoryRow[] {
  if (!incoming.length) return rows
  const last = rows.at(-1)
  if (!last || compareHistoryRows(last, incoming[0]) <= 0) return [...rows, ...incoming]
  // A renamed row may move past the current cursor before those rows are loaded.
  const merged: ConversationHistoryRow[] = []
  let next = 0
  for (const row of rows) {
    while (next < incoming.length && compareHistoryRows(incoming[next], row) < 0) merged.push(incoming[next++])
    merged.push(row)
  }
  return merged.concat(incoming.slice(next))
}

function withHistoryPin(previous: ReadonlySet<string>, id: string, pinned: boolean): ReadonlySet<string> {
  if (previous.has(id) === pinned) return previous
  const next = new Set(previous)
  if (pinned) next.add(id)
  else next.delete(id)
  return next
}

function projectHistoryPage(page: Awaited<ReturnType<typeof loadConversationHistoryPage>>, previous?: ChatState) {
  const pinnedConversationIds = previous?.historyCursor
    ? previous.pinnedConversationIds : new Set(page.pinnedRows?.map(row => row.id))
  let historyRows = page.rows
  if (page.pinnedRows?.length) {
    historyRows = mergeOrderedHistoryRows(historyRows.filter(row => !pinnedConversationIds.has(row.id)), page.pinnedRows)
  }
  if (previous?.historyRows.length) {
    const existingIds = new Set(previous.historyRows.map(row => row.id))
    historyRows = mergeOrderedHistoryRows(previous.historyRows, historyRows.filter(row => !existingIds.has(row.id)))
  }
  return { historyRows, pinnedConversationIds, hasLoadedHistoryPage: true, historyCursor: page.nextCursor ?? null, historyHasMore: page.hasMore }
}

async function readCurrentHistory<T>(
  isCurrent: () => boolean,
  read: () => Promise<T>,
  publish: (snapshot: T) => void | Promise<void>,
): Promise<boolean> {
  for (let attempt = 0; isCurrent() && attempt < MAX_HISTORY_READ_ATTEMPTS; attempt++) {
    const revision = historyRowRevision
    const result = await read()
    if (!isCurrent()) return false
    if (revision !== historyRowRevision) continue
    // Invoke synchronously after checking the revision: returning the snapshot
    // to an awaiting caller leaves a microtask where a deletion can commit.
    await publish(result)
    return true
  }
  if (isCurrent()) throw new Error('History changed repeatedly while loading. Retry the page.')
  return false
}

async function readFirstOpenableConversation(ids: readonly (string | null)[], isCurrent: () => boolean): Promise<Conversation | undefined> {
  for (const id of new Set(ids)) {
    if (!isCurrent()) return undefined
    if (!id) continue
    try {
      const record = await loadConversationRecord(id)
      if (record?.id === id) return record
    } catch (error) {
      // A damaged row is still visible in History, where exact opening can
      // explain the failure. It must not block access to the rest of the app.
      if (!(error instanceof ConversationRepositoryDataError)) throw error
    }
  }
  return undefined
}

function sanitizeConversationsForPersistence(conversations: Conversation[]): Conversation[] {
  return sanitizeConversationGenerationParameterOverridesForStore(sanitizeConversationInternalOutputsForStore(sanitizeConversationAttachmentsForStore(sanitizeConversationTracesForStore(conversations))))
}

function sanitizeConversationGenerationParameterOverridesForStore(conversations: Conversation[]): Conversation[] {
  return conversations.map(conversation => ({ ...conversation,
    generationParameterOverrides: normalizeConversationGenerationPreferences(conversation) }))
}

function sanitizeConversationInternalOutputsForStore(conversations: Conversation[]): Conversation[] {
  return conversations.map((conversation) => ({
    ...conversation,
    messages: conversation.messages.map(sanitizeMessageInternalOutput),
  }))
}

function sanitizeConversationAttachmentsForStore(conversations: Conversation[]): Conversation[] {
  return conversations.map((conversation) => ({
    ...conversation,
    messages: conversation.messages.map((message) => ({
      ...message,
      attachments: sanitizeAttachmentsForPersistence(message.attachments),
    })),
  }))
}

function sanitizeConversationTracesForStore(conversations: Conversation[]): Conversation[] {
  return conversations.map((conversation) => ({
    ...conversation,
    messages: conversation.messages.map(sanitizeMessageTracesForStore),
  }))
}

function sanitizeMessageTracesForStore(message: Message): Message {
  const responseLifecycle = message.role === 'assistant'
    ? normalizeResponseLifecycle(
        message.responseLifecycle,
        message.startedAt ?? message.timestamp,
        message.status,
        message.completedAt,
      )
    : undefined
  return {
    ...message,
    usageExecution: message.role === 'assistant' ? normalizeMessageUsageExecution(message.usageExecution) : undefined,
    usageAccounting: message.role === 'assistant' && message.usageAccounting === 'provider-attempts' ? 'provider-attempts' : undefined,
    reasoning: sanitizeProcessTracesForBoundary(message.reasoning),
    toolCalls: sanitizeProcessTracesForBoundary(message.toolCalls),
    retrievalTrace: sanitizeProcessTracesForBoundary(message.retrievalTrace),
    ...(responseLifecycle ? { responseLifecycle } : {}),
  }
}

function sanitizeMessageTraceUpdates(updates: Partial<Message>): Partial<Message> {
  const safe = { ...updates }
  if ('usageExecution' in safe) safe.usageExecution = normalizeMessageUsageExecution(safe.usageExecution)
  if ('usageAccounting' in safe) safe.usageAccounting = safe.usageAccounting === 'provider-attempts' ? 'provider-attempts' : undefined
  if ('reasoning' in safe) safe.reasoning = sanitizeProcessTracesForBoundary(safe.reasoning)
  if ('toolCalls' in safe) safe.toolCalls = sanitizeProcessTracesForBoundary(safe.toolCalls)
  if ('retrievalTrace' in safe) safe.retrievalTrace = sanitizeProcessTracesForBoundary(safe.retrievalTrace)
  if ('responseLifecycle' in safe && safe.responseLifecycle) {
    safe.responseLifecycle = normalizeResponseLifecycle(
      safe.responseLifecycle,
      safe.responseLifecycle.startedAt,
      safe.responseLifecycle.stage === 'error'
        ? 'error'
        : safe.responseLifecycle.stage === 'cancelled'
          ? 'cancelled'
          : safe.responseLifecycle.stage === 'completed'
            ? 'done'
            : 'streaming',
    )
  }
  return safe
}

function applyMessageUpdateWithLifecycle(message: Message, updates: Partial<Message>): Message {
  const merged = { ...message, ...updates }
  if (message.role !== 'assistant') return merged
  const status = updates.status ?? message.status
  const lifecycle = updates.responseLifecycle
    ?? message.responseLifecycle
    ?? createResponseLifecycle(message.startedAt ?? message.timestamp, 'preparing')
  if (status === 'done' || status === 'error' || status === 'cancelled') {
    const terminalStage = lifecycleStageForMessageStatus(status)
    merged.responseLifecycle = transitionResponseLifecycle(
      lifecycle,
      terminalStage,
      updates.completedAt ?? message.completedAt ?? (lifecycle.stage === terminalStage ? lifecycle.completedAt : undefined) ?? Date.now(),
    )
  } else {
    merged.responseLifecycle = lifecycle
  }
  return merged
}

function createInitialAssistantResponseLifecycle(message: Message) {
  const traces = [
    ...(message.reasoning ?? []),
    ...(message.toolCalls ?? []),
    ...(message.retrievalTrace ?? []),
  ]
  for (let index = traces.length - 1; index >= 0; index -= 1) {
    const trace = traces[index]
    const stage = lifecycleStageForTrace(trace, Boolean(message.content || message.responseText))
    if (stage) {
      return createResponseLifecycle(message.startedAt ?? message.timestamp, stage, {
        traceId: trace.id,
        summary: safeResponseLifecycleTraceSummary(trace),
      })
    }
  }
  return createResponseLifecycle(message.startedAt ?? message.timestamp, 'preparing')
}

function applyLifecycleTransition(
  message: Message,
  stage: import('@/types/chatContracts').ResponseLifecycleStage,
  at: number,
  options: { readonly summary?: string; readonly traceId?: string } = {},
): Message {
  if (message.role !== 'assistant') return message
  const nextLifecycle = transitionResponseLifecycle(
    message.responseLifecycle,
    stage,
    at,
    options,
  )
  return areResponseLifecyclesEquivalent(message.responseLifecycle, nextLifecycle)
    ? message
    : { ...message, responseLifecycle: nextLifecycle }
}

function areResponseLifecyclesEquivalent(
  current: Message['responseLifecycle'],
  next: Message['responseLifecycle'],
): boolean {
  if (current === next) return true
  if (!current || !next) return false
  return current.stage === next.stage &&
    current.startedAt === next.startedAt &&
    current.stageStartedAt === next.stageStartedAt &&
    current.completedAt === next.completedAt &&
    JSON.stringify(current.history) === JSON.stringify(next.history)
}

function sanitizeProcessTraceForStore(trace: ProcessTrace): ProcessTrace {
  return sanitizeProcessTraceForBoundary(trace)
}

function upsertTraceOnMessage(message: Message, trace: ProcessTrace): Message {
  const safeTrace = sanitizeProcessTraceForStore(trace)
  const key = getTraceMessageKey(safeTrace.type)
  const current = message[key] ?? []
  const index = current.findIndex((item) => item.id === safeTrace.id)
  if (index >= 0) {
    const previousTrace = current[index]
    const mergedTrace = mergeTrace(previousTrace, safeTrace)
    if (areProcessTracesEquivalent(previousTrace, mergedTrace)) return message
    const next = current.map((item, itemIndex) => itemIndex === index ? mergedTrace : item)
    return { ...message, [key]: next }
  }
  const next = [...current, safeTrace]
  return { ...message, [key]: next }
}

function mergeTrace(current: ProcessTrace, next: ProcessTrace): ProcessTrace {
  const shouldAppend =
    next.status === 'running' &&
    current.content &&
    next.content &&
    current.content !== next.content &&
    !current.content.endsWith(next.content)
  const content = shouldAppend ? `${current.content}${next.content}` : next.content ?? current.content
  return {
    ...current,
    ...next,
    content: content ? clampMergedTraceContent(content, next.type) : undefined,
    startedAt: current.startedAt ?? next.startedAt,
    completedAt: next.completedAt ?? current.completedAt,
    durationMs: next.durationMs ?? current.durationMs,
    metadata: { ...current.metadata, ...next.metadata },
  }
}

function clampMergedTraceContent(content: string, type: ProcessTrace['type']): string {
  const limit = type === 'tool' ? 520 : type === 'reasoning' ? 760 : 1400
  return content.length > limit ? `${content.slice(0, limit)}...` : content
}

function getTraceMessageKey(type: ProcessTrace['type']): 'reasoning' | 'toolCalls' | 'retrievalTrace' {
  if (type === 'reasoning') return 'reasoning'
  if (type === 'tool') return 'toolCalls'
  return 'retrievalTrace'
}

function areProcessTracesEquivalent(current: ProcessTrace, next: ProcessTrace): boolean {
  return current.id === next.id &&
    current.type === next.type &&
    current.title === next.title &&
    current.content === next.content &&
    current.status === next.status &&
    current.startedAt === next.startedAt &&
    current.completedAt === next.completedAt &&
    current.durationMs === next.durationMs &&
    JSON.stringify(current.metadata ?? null) === JSON.stringify(next.metadata ?? null)
}

function areProcessTraceListsEquivalent(
  current: ProcessTrace[] | undefined,
  next: ProcessTrace[] | undefined,
): boolean {
  if (current === next) return true
  if ((current?.length ?? 0) !== (next?.length ?? 0)) return false
  for (let index = 0; index < (current?.length ?? 0); index += 1) {
    const currentTrace = current?.[index]
    const nextTrace = next?.[index]
    if (!currentTrace || !nextTrace || !areProcessTracesEquivalent(currentTrace, nextTrace)) return false
  }
  return true
}
