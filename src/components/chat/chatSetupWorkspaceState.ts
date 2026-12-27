import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { TFunction } from 'i18next'

import type { useIsleDialog } from '@/components/ui/isle'
import { describeUserFacingError } from '@/core'
import type { ConversationChatWorkflowRuntimeRequestedOutput } from '@/modules/tasks'
import { sendConversationMessage as sendMessage } from '@/presentation/features/conversations/conversationMessageCommand'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import type { Attachment, Conversation, ConversationSkillUpdates } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'
import { normalizeModelRoutingPlan, isModelRoutingPlanTarget, type ModelRoutingPlan } from '@/core/modelRoutingPlan'
import { resolveChatMultimodalPolicy, type ChatMultimodalPolicy } from '@/presentation/features/chat/chatMultimodalPolicy'
import { getProviderModelDisplayCandidates, hasProviderModelAccessRules, resolveProviderModelAliasAccess } from '@/bootstrap/providerModelAccess'
import { resolveEffectiveProviderCapabilityManifest as resolveProviderCapabilityManifest } from '@/bootstrap/providerModelExecutionProfile'
import { getConversationReasoningEffortOptions } from '@/bootstrap/providerConversationGeneration'
import { resolveRoutingPlanSelection } from '@/bootstrap/providerRoutingGroups'

import type { ComposerPanel } from './FloatingComposer'
import { resolveChatModelDisplayName } from './chatIdentityPresentation'
import {
  DEFAULT_SETUP_REASONING_EFFORT,
} from './chatWorkspaceConstants'
import { resolveBlockedComposerDraftRecovery, type ComposerSendResult } from './composerDraftState'
import {
  MODEL_QUICK_OPTION_PROVIDER_LIMIT as CHAT_MODEL_QUICK_OPTION_PROVIDER_LIMIT,
  buildExplicitGenerationParameterOverridePatch,
  createSetupConversationShell,
  getPolicyAllowedProviderModels,
  getPolicyPreferredProviderModel,
  pickModelAccessSettings,
  pickReadyProviderForNewConversation,
  providerHasPolicyAllowedModel,
  providerHasSpecificPolicyModel,
  type ModelAccessSettings,
} from './chatModelSelection'

type ChatSetupDialog = ReturnType<typeof useIsleDialog>
type ChatSetupSettings = ReturnType<typeof useSettingsStore.getState>['settings']
type ApplyQuickStartDraft = (draft: string, attachments?: Attachment[], restoreIfEmpty?: boolean) => void

interface ChatSetupWorkspaceStateOptions {
  active: boolean
  applyQuickStartDraft: ApplyQuickStartDraft
  composerOutputMode: ConversationChatWorkflowRuntimeRequestedOutput
  conversation: Conversation | null
  createConversation: (providerId: string, model: string) => string
  dialog: ChatSetupDialog
  markChromeActive: () => void
  modelAccessSettings: ModelAccessSettings
  providers: AIProvider[]
  setComposerPanel: Dispatch<SetStateAction<ComposerPanel>>
  setShowOptions: Dispatch<SetStateAction<boolean>>
  settings: ChatSetupSettings
  t: TFunction
  updateConversation: (id: string, updates: Partial<Conversation>) => boolean
}

export interface ChatSetupWorkspaceState {
  emptyHeaderSubtitle?: string
  emptyHeaderTitle: string
  hasAvailableModel: boolean
  hasEnabledProvider: boolean
  homeProvider?: AIProvider
  modelAccessHasRules: boolean
  openSetupAiConfiguration: () => void
  quickModelProviders: AIProvider[]
  setupConversation: Conversation
  applySetupSkill: (updates: ConversationSkillUpdates) => boolean
  setupMultimodalPolicy: ChatMultimodalPolicy
  setupProviderName?: string
  setupReasoningEffort: Conversation['reasoningEffort']
  setupSystemPrompt: string
  setSetupReasoningEffort: Dispatch<SetStateAction<Conversation['reasoningEffort']>>
  setSetupSystemPrompt: Dispatch<SetStateAction<string>>
  submitSetup: (content: string, attachments: Attachment[], draftSubmissionId?: string, onCommitted?: () => void) => Promise<ComposerSendResult>
  supportsSetupReasoningQuick: boolean
  switchSetupModel: (nextModel: string) => boolean
  switchSetupProviderModel: (nextProvider: AIProvider, nextModel: string, routingPlan?: ModelRoutingPlan, intent?: 'routing-preference') => boolean
}

export function useChatSetupWorkspaceState({
  active,
  applyQuickStartDraft,
  composerOutputMode,
  conversation,
  createConversation,
  dialog,
  markChromeActive,
  modelAccessSettings,
  providers,
  setComposerPanel,
  setShowOptions,
  settings,
  t,
  updateConversation,
}: ChatSetupWorkspaceStateOptions): ChatSetupWorkspaceState {
  const [setupReasoningEffort, setSetupReasoningEffort] = useState<Conversation['reasoningEffort']>(DEFAULT_SETUP_REASONING_EFFORT)
  const [setupParameterOverrides, setSetupParameterOverrides] = useState<Partial<Pick<Conversation, 'temperature' | 'topP' | 'topK' | 'maxTokens'>>>({})
  const [setupSkillUpdates, setSetupSkillUpdates] = useState<ConversationSkillUpdates>({})
  const [setupSystemPrompt, setSetupSystemPrompt] = useState('')
  const [setupSelectedProviderId, setSetupSelectedProviderId] = useState<string | null>(null)
  const [setupSelectedModel, setSetupSelectedModel] = useState<string | null>(null)
  const [setupSelectionExplicit, setSetupSelectionExplicit] = useState(false)
  const [setupRoutingPlan, setSetupRoutingPlan] = useState<ModelRoutingPlan>()
  const pendingSetupId = useRef<string | null>(null)
  const enabledProviders = useMemo(() => providers.filter((item) => item.id !== 'local-setup' && item.enabled), [providers])
  const hasEnabledProvider = enabledProviders.length > 0
  const modelAccessHasRules = useMemo(
    () => hasProviderModelAccessRules(modelAccessSettings),
    [modelAccessSettings]
  )
  // Selection is not dispatch: a cached model survives a failed/offline health check.
  const readyProviders = useMemo(() => getProviderModelDisplayCandidates({ providers: enabledProviders, modelLimit: 1, includePreferredModel: false }).map((item) => item.provider), [enabledProviders])
  const quickModelProviders = useMemo(
    () => modelAccessHasRules ? readyProviders.filter((item) => providerHasPolicyAllowedModel(item, modelAccessSettings)) : readyProviders,
    [modelAccessHasRules, modelAccessSettings, readyProviders]
  )
  const hasAvailableModel = quickModelProviders.length > 0
  const rememberedProvider = quickModelProviders.find((item) => item.id === settings.lastPreferredModel?.providerId)
  const rememberedModel = useMemo(() => {
    const model = settings.lastPreferredModel?.model
    return rememberedProvider && model && providerHasSpecificPolicyModel(rememberedProvider, model, modelAccessSettings)
      ? model : undefined
  }, [rememberedProvider, settings.lastPreferredModel?.model, modelAccessSettings])
  const defaultHomeProvider = useMemo(() => pickReadyProviderForNewConversation(providers, settings.defaultProvider, modelAccessSettings, modelAccessHasRules), [modelAccessHasRules, modelAccessSettings, providers, settings.defaultProvider])
  const setupSelectedProvider = setupSelectedProviderId ? quickModelProviders.find((item) => item.id === setupSelectedProviderId) : undefined
  const groupPlan = setupRoutingPlan?.mode === 'group' ? setupRoutingPlan : undefined
  const planProviderId = setupRoutingPlan ? setupSelectedProviderId : null
  const planModel = setupRoutingPlan ? setupSelectedModel : null
  const homeProvider = setupRoutingPlan ? providers.find(item => item.id === planProviderId)
    : (setupSelectionExplicit ? setupSelectedProvider : undefined) ?? (rememberedModel ? rememberedProvider : undefined) ?? defaultHomeProvider ?? quickModelProviders[0]
  const homeProviderModels = useMemo(() => homeProvider ? getPolicyAllowedProviderModels(homeProvider, modelAccessSettings, { limit: CHAT_MODEL_QUICK_OPTION_PROVIDER_LIMIT }) : [], [homeProvider, modelAccessSettings])
  const preferredSetupModel = homeProvider?.id === rememberedProvider?.id && rememberedModel
    ? rememberedModel : homeProvider ? getPolicyPreferredProviderModel(homeProvider, modelAccessSettings) ?? homeProviderModels[0] : undefined
  const setupModel = planModel ?? (setupSelectionExplicit && homeProvider && setupSelectedModel
    && resolveProviderModelAliasAccess({ provider: homeProvider, model: setupSelectedModel, settings: modelAccessSettings }).allowed
    ? setupSelectedModel!
    : preferredSetupModel ?? 'setup-model')
  const setupTemperature = settings.defaultTemperature
  const setupMaxTokens = settings.defaultMaxTokens
  const setupConversation = useMemo<Conversation>(() => {
    const shell = createSetupConversationShell(homeProvider ?? null, setupModel, setupReasoningEffort, setupSystemPrompt, setupTemperature, setupMaxTokens, setupParameterOverrides)
    return {
      ...shell,
      ...setupSkillUpdates,
      providerId: planProviderId && planModel ? planProviderId : homeProvider?.id ?? null,
      model: planProviderId && planModel ? planModel : homeProvider ? setupModel : null,
      systemPrompt: setupSystemPrompt,
      temperature: shell.temperature,
      topP: shell.topP,
      topK: shell.topK,
      maxTokens: shell.maxTokens,
      generationParameterOverrides: {
        ...shell.generationParameterOverrides,
        ...setupSkillUpdates.generationParameterOverrides,
      },
      routingPlan: setupRoutingPlan,
      providerModelMode: setupSelectionExplicit ? 'manual' : 'inherited',
    }
  }, [homeProvider, setupModel, setupReasoningEffort, setupSystemPrompt, setupTemperature, setupMaxTokens, setupParameterOverrides,
    setupSkillUpdates, setupSelectionExplicit, setupRoutingPlan, planProviderId, planModel])
  const supportsSetupReasoningQuick = getConversationReasoningEffortOptions(homeProvider, setupModel).length > 0
  const setupMultimodalPolicy = useMemo(
    () => resolveChatMultimodalPolicy({
      provider: homeProvider,
      model: setupModel,
      resolveProviderCapabilityManifest,
    }),
    [homeProvider, setupModel]
  )
  const emptyHeaderTitle = !hasEnabledProvider ? t('chat.noProviderConnected') : hasAvailableModel ? homeProvider?.name ?? t('settings.providerManagement') : t('chat.noAvailableModels')
  const emptyHeaderSubtitle = homeProvider ? resolveChatModelDisplayName(homeProvider, setupModel, settings.modelDisplayAliases) : undefined
  const setupProviderName = homeProvider?.name ?? enabledProviders[0]?.name

  const clearSetup = useCallback(() => {
    pendingSetupId.current = null
    setSetupSelectionExplicit(false)
    setSetupRoutingPlan(undefined)
    setSetupSkillUpdates({})
    setSetupParameterOverrides({})
    setSetupSystemPrompt('')
    setSetupReasoningEffort(DEFAULT_SETUP_REASONING_EFFORT)
  }, [])

  const conversationId = conversation?.id ?? null
  useLayoutEffect(() => {
    // Home shows the temporary conversation before the first message is durable.
    if (conversationId !== pendingSetupId.current) clearSetup()
  }, [conversationId, clearSetup])

  useEffect(() => {
    // Keep the selected plan target even when its availability changes.
    if (!active || setupRoutingPlan) return
    if (!homeProvider) {
      setSetupSelectedProviderId(null)
      setSetupSelectedModel(null)
      return
    }
    if (!setupSelectedProviderId || !quickModelProviders.some((item) => item.id === setupSelectedProviderId)) {
      setSetupSelectedProviderId(homeProvider.id)
    }
    if (setupSelectedModel && providerHasSpecificPolicyModel(homeProvider, setupSelectedModel, modelAccessSettings)) return
    setSetupSelectedModel(getPolicyPreferredProviderModel(homeProvider, modelAccessSettings) ?? homeProviderModels[0] ?? null)
  }, [active, setupRoutingPlan, homeProvider, homeProviderModels.join('|'), modelAccessSettings, quickModelProviders, setupSelectedModel, setupSelectedProviderId])

  const showNoAvailableModelsFeedback = () => dialog.toast({
    title: t('chat.noAvailableModels'),
    message: t('chat.syncModelsBeforeChat'),
    tone: 'amber',
    actionLabel: t('chat.configureProviders'),
    onAction: openSetupAiConfiguration,
    dedupeKey: 'chat-setup-model-unavailable',
  })

  const showNoProviderFeedback = () => dialog.toast({
    title: t('chat.noProviderConnected'),
    message: t('chat.configureProviderBeforeChat'),
    tone: 'amber',
    actionLabel: t('chat.configureProviders'),
    onAction: openSetupAiConfiguration,
    dedupeKey: 'chat-setup-provider-required',
  })

  async function submitSetup(content: string, attachments: Attachment[], draftSubmissionId?: string, onCommitted?: () => void): Promise<ComposerSendResult> {
    const restoreBlockedDraft = () => {
      // The Composer keeps the saved snapshot until its exact submission is accepted.
      if (draftSubmissionId) return
      const blockedDraft = resolveBlockedComposerDraftRecovery(content, attachments)
      if (!blockedDraft) return
      applyQuickStartDraft(blockedDraft.content, blockedDraft.attachments, blockedDraft.restoreIfEmpty)
    }
    const { settings: currentSettings, providers: currentProviders } = useSettingsStore.getState()
    const currentAccessSettings = pickModelAccessSettings(currentSettings)
    if (groupPlan && !resolveRoutingPlanSelection(groupPlan, currentProviders, currentAccessSettings)) {
      restoreBlockedDraft(); showNoAvailableModelsFeedback(); return false
    }
    // Saving the draft can outlive the provider configuration shown when Send was pressed.
    const selectedId = planProviderId ?? homeProvider?.id
    const readyProvider = setupRoutingPlan || homeProvider
      ? currentProviders.find(item => item.id === selectedId)
      : pickReadyProviderForNewConversation(currentProviders, currentSettings.defaultProvider, currentAccessSettings)
    if (!groupPlan && (setupRoutingPlan || homeProvider) && (!readyProvider?.enabled || !providerHasSpecificPolicyModel(readyProvider, setupModel, currentAccessSettings))) {
      restoreBlockedDraft()
      dialog.toast({
        title: t('chat.modelUnavailable'), message: t('chat.chooseAvailableModel'), tone: 'amber',
        actionLabel: t('chat.selectModel'), onAction: openSetupAiConfiguration, dedupeKey: 'chat-setup-model-unavailable',
      })
      return false
    }
    if (!groupPlan && !readyProvider) {
      restoreBlockedDraft()
      if (hasEnabledProvider && !hasAvailableModel) {
        showNoAvailableModelsFeedback()
        return false
      }
      showNoProviderFeedback()
      return false
    }
    const providerId = planProviderId ?? readyProvider?.id
    const model = planModel ?? (homeProvider ? setupModel
      : readyProvider && getPolicyPreferredProviderModel(readyProvider, currentAccessSettings))
    if (!providerId || !model) {
      restoreBlockedDraft()
      showNoAvailableModelsFeedback()
      return false
    }
    if (setupRoutingPlan && !isModelRoutingPlanTarget(setupRoutingPlan, { providerId, model })) {
      restoreBlockedDraft()
      showNoAvailableModelsFeedback()
      return false
    }
    const setupShell = createSetupConversationShell(readyProvider ?? null, model, setupReasoningEffort, setupSystemPrompt, setupTemperature, setupMaxTokens, setupParameterOverrides)
    const nextSetupConversation = { ...setupShell, ...setupSkillUpdates,
      id: setupShell.id, providerId, model, systemPrompt: setupSystemPrompt,
      temperature: setupShell.temperature, topP: setupShell.topP, topK: setupShell.topK, maxTokens: setupShell.maxTokens,
      generationParameterOverrides: {
        ...setupShell.generationParameterOverrides,
        ...setupSkillUpdates.generationParameterOverrides,
      },
      routingPlan: setupRoutingPlan, providerModelMode: setupSelectionExplicit ? 'manual' as const : 'inherited' as const }
    const id = createConversation(providerId, model)
    pendingSetupId.current = id
    const setupUpdated = updateConversation(id, {
      skillIds: nextSetupConversation.skillIds,
      skillSnapshot: nextSetupConversation.skillSnapshot,
      enabledTools: nextSetupConversation.enabledTools,
      knowledgeSources: nextSetupConversation.knowledgeSources,
      routingPlan: setupRoutingPlan,
      providerModelMode: nextSetupConversation.providerModelMode,
      systemPrompt: setupSystemPrompt,
      reasoningEffort: nextSetupConversation.reasoningEffort,
      temperature: nextSetupConversation.temperature,
      topP: nextSetupConversation.topP,
      topK: nextSetupConversation.topK,
      maxTokens: nextSetupConversation.maxTokens,
      generationParameterOverrides: buildExplicitGenerationParameterOverridePatch(nextSetupConversation.generationParameterOverrides),
    })
    const setupState = useChatStore.getState()
    const nextConversation = setupState.conversations.find((item) => item.id === id)
    if (!setupUpdated || !nextConversation) {
      pendingSetupId.current = null
      restoreBlockedDraft()
      if (setupState.currentId === id) setupState.select(null)
      return false
    }
    let committed = false
    try {
      await sendMessage({
        conversation: { ...nextConversation, ...nextSetupConversation, id: nextConversation.id, title: nextConversation.title, messages: nextConversation.messages, createdAt: nextConversation.createdAt, updatedAt: nextConversation.updatedAt },
        content, attachments, requestedOutput: composerOutputMode, draftSubmissionId,
        onUserMessageCommitted(messageId) {
          if (committed || (draftSubmissionId && messageId !== draftSubmissionId)) return
          committed = true
          onCommitted?.()
          if (pendingSetupId.current === id) clearSetup()
        },
      })
    } catch (error) {
      const currentState = useChatStore.getState()
      if (!committed) {
        if (pendingSetupId.current === id) pendingSetupId.current = null
        if (currentState.draftConversationIds.has(id)) {
          restoreBlockedDraft()
          if (currentState.currentId === id) currentState.select(null)
        }
        throw error
      }
      if (currentState.currentId === id) {
        currentState.setError(describeUserFacingError(error, t, { headlineKey: 'chat.replyStartFailedAfterSave' }))
      }
    }
    if (!committed) {
      if (pendingSetupId.current === id) pendingSetupId.current = null
      const currentState = useChatStore.getState()
      restoreBlockedDraft()
      if (currentState.currentId === id && currentState.draftConversationIds.has(id)) currentState.select(null)
      return false
    }
  }

  function openSetupAiConfiguration() {
    markChromeActive()
    setComposerPanel(null)
    setShowOptions(true)
  }

  function applySetupSkill(updates: ConversationSkillUpdates) {
    if (updates.providerId !== undefined || updates.model !== undefined) {
      const { settings: currentSettings, providers: currentProviders } = useSettingsStore.getState()
      const providerId = updates.providerId ?? setupConversation.providerId
      const model = updates.model ?? setupConversation.model
      const provider = providerId ? currentProviders.find((item) => item.id === providerId) : undefined
      if (!provider || !model || !provider.enabled || !providerHasSpecificPolicyModel(provider, model, pickModelAccessSettings(currentSettings))) return false
      setSetupSelectedProviderId(provider.id)
      setSetupSelectedModel(model)
      setSetupSelectionExplicit(true)
      setSetupRoutingPlan(undefined)
    }
    setSetupSkillUpdates(updates)
    setSetupSystemPrompt(updates.systemPrompt ?? '')
    setSetupParameterOverrides({
      ...(typeof updates.temperature === 'number' ? { temperature: updates.temperature } : {}),
      ...(typeof updates.maxTokens === 'number' ? { maxTokens: updates.maxTokens } : {}),
    })
    return true
  }

  function switchSetupModel(nextModel: string) {
    return homeProvider ? switchSetupProviderModel(homeProvider, nextModel) : false
  }

  function switchSetupProviderModel(nextProvider: AIProvider, nextModel: string, routingPlan?: ModelRoutingPlan, intent?: 'routing-preference') {
    const plan = normalizeModelRoutingPlan(routingPlan)
    if (routingPlan && (!plan || !isModelRoutingPlanTarget(plan, { providerId: nextProvider.id, model: nextModel }))) return false
    if (!resolveProviderModelAliasAccess({ provider: nextProvider, model: nextModel, settings: modelAccessSettings }).allowed) {
      return false
    }
    if (intent === 'routing-preference') {
      if (!groupPlan?.group || plan?.mode !== 'group' || !plan.group || plan.id !== groupPlan.id) return false
      // The picker can supply an available alternative; editing the plan does not select it.
      setSetupRoutingPlan({ ...groupPlan, crossProvider: plan.crossProvider,
        group: { ...groupPlan.group, strategy: plan.group.strategy } })
      return true
    }
    setSetupSelectedProviderId(nextProvider.id)
    setSetupRoutingPlan(plan)
    setSetupSelectedModel(nextModel)
    setSetupSelectionExplicit(true)
    rememberExplicitModel(nextProvider.id, nextModel)
    return true
  }

  function rememberExplicitModel(providerId: string, model: string) {
    void useSettingsStore.getState().rememberPreferredModel(providerId, model).catch(() => {
      dialog.toast({ title: t('chat.preferredModelSaveFailed'), tone: 'amber' })
    })
  }

  return {
    emptyHeaderSubtitle,
    emptyHeaderTitle,
    hasAvailableModel,
    hasEnabledProvider,
    homeProvider,
    modelAccessHasRules,
    openSetupAiConfiguration,
    applySetupSkill,
    quickModelProviders,
    setupConversation,
    setupMultimodalPolicy,
    setupProviderName,
    setupReasoningEffort: setupConversation.reasoningEffort,
    setupSystemPrompt,
    setSetupReasoningEffort,
    setSetupSystemPrompt,
    submitSetup,
    supportsSetupReasoningQuick,
    switchSetupModel,
    switchSetupProviderModel,
  }
}
