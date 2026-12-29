import { getConversationReasoningEffortOptions as getReasoningEffortOptions } from '@/bootstrap/providerConversationGeneration'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Keyboard, Platform, StyleSheet, View, useWindowDimensions } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { Text, TextInput } from '@/components/ui/AppText'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { useNetworkState } from 'expo-network'
import { router } from 'expo-router'
import { AppIcon, appIconStroke } from '@/components/ui/AppIcon'
import { acceptNumericDraft, commitNumericDraft, type NumericDraftKind, type NumericDraftRange } from '@/components/ui/numericDraft'
import { ISLE_MIN_TOUCH_TARGET, IsleButton, IsleChip, IslePanel, IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useConversationLock } from '@/hooks/useConversationLock'
import { hasActiveStream, subscribeActiveStreams } from '@/services/chatStreamLifecycle'
import { isWebClipboardWritePending, subscribeWebClipboardWrites } from '@/platform/native/clipboard'
import { useKeyboardScrollViewport } from '@/presentation/layout/useKeyboardScrollViewport'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import { getSettingsModelDisplayAlias, getSettingsModelIdentityKey, normalizeSettingsIdentityDisplayName, SETTINGS_IDENTITY_DISPLAY_NAME_MAX_LENGTH, SETTINGS_MODEL_DISPLAY_ALIAS_LIMIT, SETTINGS_MODEL_FAVORITE_LIMIT, SettingsModelDisplayAliasConflictError, SettingsModelDisplayAliasIdentityError, SettingsModelDisplayAliasLimitError, SettingsModelFavoriteLimitError } from '@/modules/settings'
import { getModelConfig } from '@/types/modelCatalog'
import { useModelsDevCatalog } from '@/hooks/useModelsDevCatalog'
import type { Conversation } from '@/types/chatContracts'
import type { AIModel, AIProvider } from '@/types/providerContracts'
import type { CanonicalThemeId } from '@/types/settingsContracts'
import { normalizeSearchText } from '@/utils/text'
import { getReasoningControlOptions, getReasoningControlValue, modelSupportsSamplingControls, resolveReasoningControlValue } from '@/utils/modelReasoning'
import { resolveProviderModelAlias } from '@/utils/providerModels'
import { isProviderNetworkBlocked } from '@/utils/providerGateway'
import { getProviderModelDisplayCandidates, resolveProviderModelAliasAccess, type ProviderModelAccessInput } from '@/bootstrap/providerModelAccess'
import { providerModelAvailabilityPort, providerModelAvailabilityIntegrationProfile } from '@/bootstrap/providerModelAvailabilityRuntime'
import { resolveProviderProtocolAdapter } from '@/bootstrap/providerRequestBinding'
import { credentialCanUseProviderModel, resolveProviderEndpointVariant, type ProviderModelCurrent } from '@/modules/providers'
import { credentialSourceLabel, formatModelEvidenceDateTime, hasCredentialBlockEvidence, projectModelAvailability, selectModelAvailabilityEvidence } from '@/presentation/features/conversations/modelStatusPresentation'
import { resolveProviderRequestParameters } from '@/bootstrap/providerRequestPolicies'
import { getProviderParameterEntry } from '@/bootstrap/providerParameterMatrix'
import { resolveConversationGenerationParameterRanges } from '@/bootstrap/providerConversationGeneration'
import { providerSupportsNativeSearch } from '@/bootstrap/conversationProviderNativeSearchAdmission'
import { providerSupportsVisionInput, resolveProviderNativeToolSupport } from '@/services/chatProviderNativeToolUtils'
import { resolveGenerationParameterSources, type GenerationParameterKey } from '@/core'
import { getChatModelCanonicalDisplayName, resolveChatModelDisplayName } from './chatIdentityPresentation'
import { resolveProviderConnectionLabel, resolveProviderDisplayName } from '@/presentation/features/settings/providerPresentation'
import { groupProviderModelsBySource } from '@/utils/providerModelSources'
import { ProviderModelSourceFilter, ProviderModelPagination, PROVIDER_MODEL_PAGE_SIZE } from '@/components/providers/ProviderModelSourceFilter'
import { buildChatModelPickerCandidates, buildUnlistedModelFavorites, filterChatModelPickerCandidates, sortChatModelPickerProviders } from './chatModelPickerPresentation'
import { ChatConversationModelList, type ModelFavoriteChange, type ModelPickerGroup, type ModelPickerItem } from './ChatConversationModelList'
import { ChatRoutingPlanPicker } from './ChatRoutingPlanPicker'
import { ChatModelDisplayNameManager } from './ChatModelDisplayNameManager'
import { useChatModelBrowse, type ChatModelBrowse } from './useChatModelBrowse'
import { useChatOptionsDraftCommits, type ChatOptionsDraftCommits } from './useChatOptionsDraftCommits'
import { useModelFavoriteFocus, type ModelFavoriteControl } from './useModelFavoriteFocus'

export function ChatOptionsPanel({
  conversation,
  provider,
  switchableProviders,
  colors,
  maxHeight,
  onSwitchModel,
  onCopyLink,
  onManageProviders,
  onClose,
  onDraftChange,
  settings,
  placement = 'popover',
  embedded = false,
  scope = 'full',
  modelBrowse,
  draftCommits,
}: {
  conversation: Conversation
  provider: AIProvider | undefined
  switchableProviders: AIProvider[]
  colors: ReturnType<typeof useAppTheme>['colors']
  maxHeight: number
  onSwitchModel: (provider: AIProvider, model: string, routingPlan?: Conversation['routingPlan'], intent?: 'routing-preference') => void
  onCopyLink?: () => void
  onManageProviders?: () => void
  onClose: () => void
  onDraftChange?: (updates: Partial<Pick<Conversation, 'temperature' | 'topP' | 'topK' | 'reasoningEffort' | 'maxTokens' | 'generationParameterOverrides'>>) => void
  settings?: ProviderModelAccessInput['settings']
  placement?: 'popover' | 'sheet'
  embedded?: boolean
  scope?: 'essential' | 'full'
  modelBrowse?: ChatModelBrowse
  draftCommits?: ChatOptionsDraftCommits
}) {
  const { t, i18n } = useTranslation()
  const catalogRevision = useModelsDevCatalog()
  const evidenceLocale = i18n.resolvedLanguage ?? i18n.language
  const { isLiquidGlass, isMonet, canonicalThemeId } = useAppTheme()
  const clipboardWritePending = useSyncExternalStore(subscribeWebClipboardWrites, isWebClipboardWritePending, isWebClipboardWritePending)
  const streamActive = useSyncExternalStore(subscribeActiveStreams, () => hasActiveStream(conversation.id), () => false)
  const activeReply = useMemo(() => streamActive || conversation.messages.some(message => message.status === 'streaming'), [conversation.messages, streamActive])
  const conversationLocked = useConversationLock(conversation.id)
  const lockReason = conversationLocked ? t('chat.modelSwitchBlocked') : undefined
  const { width: windowWidth } = useWindowDimensions()
  const [optionsFor, setOptionsFor] = useState<string | null>(null)
  const showingOptions = optionsFor === conversation.id
  const keyboardViewport = useKeyboardScrollViewport(`chat-options-${conversation.id}:${showingOptions ? 'options' : 'models'}`)
  const localDraftCommits = useChatOptionsDraftCommits()
  const parameterDraftCommits = draftCommits ?? localDraftCommits
  const updateConversation = useChatStore((state) => state.updateConversation)
  const modelDisplayAliases = useSettingsStore((state) => state.settings.modelDisplayAliases)
  const modelFavorites = useSettingsStore((state) => state.settings.modelFavorites)
  const setModelFavorite = useSettingsStore((state) => state.setModelFavorite)
  const configuredProviders = useSettingsStore((state) => state.providers)
  const network = useNetworkState()
  const [availabilitySnapshot, setAvailabilitySnapshot] = useState<{ request: object | null; rows: readonly ProviderModelCurrent[]; failedKeys: ReadonlySet<string> }>(() => ({ request: null, rows: [], failedKeys: new Set() }))
  const localModelBrowse = useChatModelBrowse(conversation.id)
  const { query: modelPickerQuery, scope: modelPickerScope, sourceId: modelSourceId, page: modelPage,
    setQuery: changeModelQuery, setScope: selectPickerScope, setSourceId: setModelSourceId, setPage: setModelPage } = modelBrowse ?? localModelBrowse
  const modelSearchRef = useRef<TextInput>(null)
  const [favoriteSavePending, setFavoriteSavePending] = useState(false)
  const [favoriteSaveError, setFavoriteSaveError] = useState<{ change: ModelFavoriteChange; kind: 'storage' | 'limit' | 'connection' } | null>(null)
  const [showModelDetails, setShowModelDetails] = useState(false)
  const favoriteSaveSequence = useRef(0)
  const favoriteSaveInFlight = useRef(false)
  const currentProvider = provider
  const currentModelAlias = currentProvider
    ? getSettingsModelDisplayAlias(modelDisplayAliases, currentProvider.id, conversation.model)
    : undefined
  const modelAlias = useModelDisplayNameDraft(conversation.id, currentProvider?.id, conversation.model, currentModelAlias)
  const canSaveRetainedName = modelAlias.error === 'limit' && (modelDisplayAliases?.length ?? 0) < SETTINGS_MODEL_DISPLAY_ALIAS_LIMIT
  const editingKey = currentProvider && conversation.model && conversation.providerId !== 'local-setup'
    ? getSettingsModelIdentityKey(currentProvider.id, conversation.model) : undefined
  const normalizedQuery = normalizeSearchText(modelPickerQuery)
  const providerFallbackName = t('providerSettings.customProvider')
  const currentProviderDisplayName = currentProvider
    ? resolveProviderDisplayName(currentProvider, providerFallbackName)
    : providerFallbackName
  const policySwitchableProviders = useMemo(
    // Cached models remain visible offline or after a failed provider test. Policy
    // is evaluated per row and again at dispatch, never bypassed by this display.
    () => {
      const configured = [...new Map([...configuredProviders, ...switchableProviders, ...(provider ? [provider] : [])].map((item) => [item.id, item])).values()]
      const displayed = getProviderModelDisplayCandidates({ providers: configured, includeDisabled: true, modelLimit: 1, includePreferredModel: false }).map((candidate) => candidate.provider)
      if (provider && !displayed.some((item) => item.id === provider.id)) displayed.unshift(provider)
      return displayed
    },
    [configuredProviders, provider, switchableProviders]
  )
  const orderedProviders = useMemo(
    () => sortChatModelPickerProviders(policySwitchableProviders, conversation.providerId, i18n.language),
    [conversation.providerId, policySwitchableProviders, i18n.language]
  )
  const selectedProvider = modelPickerScope.kind === 'provider'
    ? orderedProviders.find((item) => item.id === modelPickerScope.providerId)
    : undefined
  const allModelCandidates = useMemo(() => buildChatModelPickerCandidates({
    providers: orderedProviders, currentProviderId: conversation.providerId, currentModel: conversation.model,
    displayAliases: modelDisplayAliases, providerFallbackName,
  }), [orderedProviders, conversation.providerId, conversation.model, modelDisplayAliases, providerFallbackName])
  const allQueryMatches = useMemo(() => filterChatModelPickerCandidates({
    candidates: allModelCandidates, scope: { kind: 'all' }, query: normalizedQuery,
  }), [allModelCandidates, normalizedQuery])
  const allSelectedModelIds = useMemo(() => selectedProvider
    ? allModelCandidates.filter((item) => item.provider.id === selectedProvider.id).map((item) => item.id)
    : [], [allModelCandidates, selectedProvider])
  const modelSources = useMemo(() => selectedProvider ? groupProviderModelsBySource(selectedProvider, allSelectedModelIds) : [], [selectedProvider, allSelectedModelIds])
  const matchingModelCandidates = useMemo(() => filterChatModelPickerCandidates({
    candidates: allQueryMatches, scope: modelPickerScope, query: '', favorites: modelFavorites, sourceId: modelSourceId,
  }), [allQueryMatches, modelPickerScope, modelFavorites, modelSourceId])
  const showUnlistedFavorites = modelPickerScope.kind === 'favorites'
  const missingConnectionLabel = t('routing.connectionMissing')
  const unlistedFavorites = useMemo(() => showUnlistedFavorites ? buildUnlistedModelFavorites({
    candidates: allModelCandidates, providers: configuredProviders, favorites: modelFavorites,
    displayAliases: modelDisplayAliases, providerFallbackName, missingConnectionLabel,
  }) : [], [showUnlistedFavorites, allModelCandidates, configuredProviders, modelFavorites, modelDisplayAliases, providerFallbackName, missingConnectionLabel])
  const matchingUnlistedFavorites = useMemo(() => {
    const terms = normalizedQuery.split(' ').filter(Boolean)
    return unlistedFavorites.filter((item) => terms.every((term) => item.searchText.includes(term)))
  }, [unlistedFavorites, normalizedQuery])
  const matchingModelCount = matchingModelCandidates.length + matchingUnlistedFavorites.length
  const currentModelPage = Math.min(modelPage, Math.max(0, Math.ceil(matchingModelCount / PROVIDER_MODEL_PAGE_SIZE) - 1))
  const pageStart = currentModelPage * PROVIDER_MODEL_PAGE_SIZE
  const pageEnd = pageStart + PROVIDER_MODEL_PAGE_SIZE
  const pageModelCandidates = useMemo(() => matchingModelCandidates.slice(pageStart, pageEnd), [matchingModelCandidates, pageStart, pageEnd])
  const pageUnlistedFavorites = matchingUnlistedFavorites.slice(
    Math.max(0, pageStart - matchingModelCandidates.length), Math.max(0, pageEnd - matchingModelCandidates.length),
  )
  const favoriteFocus = useModelFavoriteFocus(JSON.stringify([conversation.id, modelPickerScope, modelPickerQuery, modelSourceId]),
    [...pageModelCandidates, ...pageUnlistedFavorites].map(item => item.key), favoriteSavePending, modelSearchRef)
  useEffect(() => {
    if (modelPage !== currentModelPage) setModelPage(currentModelPage)
  }, [modelPage, currentModelPage, setModelPage])
  useEffect(() => {
    if (modelSourceId !== null && !modelSources.some(source => source.id === modelSourceId)) setModelSourceId(null)
  }, [modelSourceId, modelSources, setModelSourceId])
  const availabilityTargets = [...new Map(pageModelCandidates.map((item) => [
    getSettingsModelIdentityKey(item.provider.id, item.upstreamModel), [item.provider.id, item.upstreamModel],
  ])).values()]
  // Presentation ordering (including a locale change) must not reload the same status targets.
  availabilityTargets.sort(([leftProvider, leftModel], [rightProvider, rightModel]) =>
    leftProvider < rightProvider ? -1 : leftProvider > rightProvider ? 1
      : leftModel < rightModel ? -1 : leftModel > rightModel ? 1 : 0)
  const availabilityTargetsKey = JSON.stringify(availabilityTargets)
  const availabilityRequest = useMemo(() => ({
    targets: JSON.parse(availabilityTargetsKey) as [string, string][],
  }), [availabilityTargetsKey, configuredProviders, switchableProviders, provider])
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const rows: ProviderModelCurrent[] = []
      const failedKeys = new Set<string>()
      // Read only visible targets, in small local-storage batches. Aliases of
      // the same upstream target share evidence, but retain separate identities.
      for (let offset = 0; offset < availabilityRequest.targets.length && !cancelled; offset += 4) {
        const targets = availabilityRequest.targets.slice(offset, offset + 4)
        const results = await Promise.allSettled(targets.map(([providerId, modelId]) => providerModelAvailabilityPort.listCurrentModels({
          providerId, modelId, limit: providerModelAvailabilityIntegrationProfile.pageSize,
        })))
        results.forEach((result, index) => {
          if (result.status === 'fulfilled') rows.push(...result.value)
          else failedKeys.add(getSettingsModelIdentityKey(...targets[index]))
        })
      }
      if (!cancelled) setAvailabilitySnapshot({ request: availabilityRequest, rows, failedKeys })
    })()
    return () => { cancelled = true }
  }, [availabilityRequest])
  const availabilityRows = availabilitySnapshot.request === availabilityRequest ? availabilitySnapshot.rows : []
  const favoriteKeys = useMemo(() => new Set(modelFavorites?.map((item) => getSettingsModelIdentityKey(item.providerId, item.modelId))), [modelFavorites])
  const selectedModels = useMemo(() => disambiguateModelPickerItems(pageModelCandidates
      .map(({ key, provider: modelProvider, id, upstreamModel }) => {
        const config = getModelConfig(upstreamModel, modelProvider.type, modelProvider)
        const displayName = resolveChatModelDisplayName(modelProvider, id, modelDisplayAliases)
        const adapter = resolveProviderProtocolAdapter({ provider: modelProvider, model: upstreamModel, requestedModel: id, messages: [], generationParameterSources: {} })
        const endpointVariant = resolveProviderEndpointVariant(modelProvider)
        const current = selectModelAvailabilityEvidence({ provider: modelProvider, modelId: upstreamModel,
          protocolAdapterId: adapter.id, endpointVariant, rows: availabilityRows })
        const projection = projectModelAvailability({ current, offline: isProviderNetworkBlocked(modelProvider, network),
          credentialBlocked: hasCredentialBlockEvidence(modelProvider), providerDisabled: !modelProvider.enabled,
          policyBlocked: !resolveProviderModelAliasAccess({ provider: modelProvider, model: id, settings }).allowed,
          incompatible: config.chatCompatible === false,
          activeReply,
        })
        const evidenceLabel = current && !current.invalidated ? [credentialSourceLabel(current.credentialSource, modelProvider, t),
            current.evidence ? t(`modelStatus.source.${current.evidence.source}`) : '',
            formatModelEvidenceDateTime(current.evidence?.observedAt ?? current.updatedAt, evidenceLocale)].filter(Boolean).join(' · ')
          : availabilitySnapshot.request === availabilityRequest && availabilitySnapshot.failedKeys.has(getSettingsModelIdentityKey(modelProvider.id, upstreamModel))
            ? t('modelStatus.readFailed') : undefined
        const groups = modelProvider.credentialGroups
        // Metadata is redacted. Block only when the catalog cannot route the model through any enabled group.
        const noEligibleGroup = !!groups?.length && !groups.some(group => group.enabled !== false
          && credentialCanUseProviderModel(modelProvider, group, id, upstreamModel))
        const blockedReason = projection.blockedReason ? t(`modelStatus.${projection.blockedReason}`)
          : lockReason ?? (noEligibleGroup ? t('apiKeyPanel.modelKeyUnavailable') : undefined)
        return {
          key, provider: modelProvider, id, favorite: favoriteKeys.has(key), name: displayName,
          connectionLabel: resolveProviderConnectionLabel(modelProvider, orderedProviders, providerFallbackName),
          capabilities: getModelCapabilityLabels(modelProvider, upstreamModel, config, t),
          availabilityLabel: [blockedReason, projection.advertisement === 'not-advertised' ? t('modelStatus.notAdvertised') : '',
            ...projection.labels.map((label) => t(`modelStatus.${label}`))].filter(Boolean).join(' · '),
          details: [modelProvider.id, id, upstreamModel !== id ? upstreamModel : undefined,
            t(`modelStatus.${projection.availability}`), evidenceLabel].filter(Boolean).join(' · '),
          blockedReason,
        }
      })), [pageModelCandidates, modelDisplayAliases, favoriteKeys, availabilityRows, availabilitySnapshot, availabilityRequest, network.isConnected, network.isInternetReachable, settings, activeReply, lockReason, orderedProviders, providerFallbackName, t, evidenceLocale, catalogRevision])
  const selectedModelGroups = useMemo(() => orderedProviders.flatMap((item) => {
    const groups = groupModelPickerItemsByToken(item, selectedModels.filter((model) => model.provider.id === item.id), t)
    const isCurrent = (model: ModelPickerItem) => model.provider.id === conversation.providerId && model.id === conversation.model
    groups.sort((left, right) => Number(right.models.some(isCurrent)) - Number(left.models.some(isCurrent)))
    return groups.map((group) => ({
      ...group, id: getSettingsModelIdentityKey(item.id, group.id),
      ...(selectedProvider ? {} : { connectionLabel: group.models[0].connectionLabel }),
      models: [...group.models].sort((left, right) => Number(isCurrent(right)) - Number(isCurrent(left))),
    }))
  }), [orderedProviders, selectedModels, selectedProvider, conversation.providerId, conversation.model, t])
  const noSwitchableProviderCandidates = policySwitchableProviders.length === 0
  const pickerEmptyTitle = noSwitchableProviderCandidates
    ? switchableProviders.length ? t('chat.noAvailableModels') : t('chat.noProviderConnected')
    : t('chat.noProviderModelMatches')
  const modelEmptyTitle = showUnlistedFavorites ? t(normalizedQuery ? 'chat.noProviderModelMatches' : 'chat.noFavoriteModels')
    : noSwitchableProviderCandidates ? pickerEmptyTitle : normalizedQuery || modelSourceId !== null ? t('chat.noProviderModelMatches')
      : selectedProvider ? t('chat.noModelsForSelectedProvider', { provider: resolveProviderDisplayName(selectedProvider, providerFallbackName) }) : t('chat.noAvailableModels')
  const needsConnectionAction = (!showUnlistedFavorites && !selectedModels.length && noSwitchableProviderCandidates)
    || (selectedModels.length > 0 && selectedModels.every(model => !!model.blockedReason))
  const reasoningModel = currentProvider ? resolveProviderModelAlias(currentProvider, conversation.model ?? '') : conversation.model ?? ''
  const reasoningOptions = getReasoningEffortOptions(currentProvider, conversation.model ?? '')
  const selectedReasoningControlValue = getReasoningControlValue(conversation.reasoningEffort)
  const currentModelConfig = getModelConfig(reasoningModel, currentProvider?.type, currentProvider)
  const reasoningParameterEntry = currentProvider && conversation.model ? getProviderParameterEntry(currentProvider, conversation.model, 'reasoning') : undefined
  const samplingParameterEntry = currentProvider && conversation.model ? getProviderParameterEntry(currentProvider, conversation.model, 'sampling') : undefined
  const tokenBudgetParameterEntry = currentProvider && conversation.model ? getProviderParameterEntry(currentProvider, conversation.model, 'token-budget') : undefined
  // Compatible providers retain explicit reasoning metadata under manual status.
  const reasoningControlsAvailable = reasoningParameterEntry?.status === 'sendable' ||
    reasoningParameterEntry?.status === 'manual'
  const reasoningControlOptions = reasoningControlsAvailable
    ? getReasoningControlOptions(reasoningOptions)
    : []
  const samplingControlsSupported = modelSupportsSamplingControls(currentProvider, reasoningModel, conversation.reasoningEffort)
  const requestParameters = currentProvider ? resolveProviderRequestParameters({
    provider: currentProvider,
    model: reasoningModel,
    reasoningEffort: conversation.reasoningEffort,
    temperature: conversation.temperature,
    topP: conversation.topP,
    topK: conversation.topK,
    maxTokens: conversation.maxTokens,
    generationParameterSources: resolveGenerationParameterSources({
      values: conversation,
      overrides: conversation.generationParameterOverrides,
    }),
  }, { includeRanges: true }) : undefined
  const conversationParameterRanges = resolveConversationGenerationParameterRanges({
    provider: currentProvider,
    model: reasoningModel,
    reasoningEffort: conversation.reasoningEffort,
    temperature: conversation.temperature,
    topP: conversation.topP,
    topK: conversation.topK,
    maxTokens: conversation.maxTokens,
    modelConfig: currentModelConfig,
  })
  const samplingParametersSendable = samplingParameterEntry?.status === 'sendable'
  const tokenBudgetSendable = tokenBudgetParameterEntry?.status === 'sendable'
  const showTemperatureControl = samplingParametersSendable && matrixParameterSendable(samplingParameterEntry, 'temperature') && (requestParameters?.temperatureSupported ?? samplingControlsSupported)
  const showMaxTokensControl = tokenBudgetSendable && matrixParameterSendable(tokenBudgetParameterEntry, 'maxTokens') && (requestParameters?.maxTokensSupported ?? false)
  const showTopPControl = samplingParametersSendable && matrixParameterSendable(samplingParameterEntry, 'topP') && (requestParameters?.topPSupported ?? false)
  const showTopKControl = samplingParametersSendable && matrixParameterSendable(samplingParameterEntry, 'topK') && (requestParameters?.topKSupported ?? false)
  const temperatureRange = requestParameters?.temperatureRange ?? conversationParameterRanges.temperature
  const topPRange = requestParameters?.topPRange ?? conversationParameterRanges.topP
  const topKRange = requestParameters?.topKRange ?? conversationParameterRanges.topK
  const maxTokensRange = requestParameters?.maxTokensRange ?? conversationParameterRanges.maxTokens
  const sheetMode = placement === 'sheet'
  const showAdvancedControls = scope === 'full'
  const panelBodyMaxHeight = Math.max(88, maxHeight - (showingOptions ? 64 : 112))
  const panelWidth = Math.min(560, windowWidth - 24)
  const panelRadius = sheetMode ? colors.ui.radius.modal : colors.ui.radius.panel
  const fieldRadius = colors.ui.radius.field
  const controlRadius = colors.ui.radius.controlLarge
  const sheetMaterial = colors.material.sheet
  const panelSurface = sheetMode ? sheetMaterial.surface : isLiquidGlass ? colors.ui.semantic.chrome.background : colors.ui.semantic.surface.base
  const panelBody = sheetMode ? sheetMaterial.body : isLiquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.base
  const panelChrome = sheetMode ? sheetMaterial.chrome : isLiquidGlass ? colors.ui.semantic.chrome.toolbar : isMonet ? colors.ui.semantic.surface.muted : colors.ui.semantic.surface.base
  const panelBorder = sheetMode ? sheetMaterial.border : isMonet ? colors.material.stroke : isLiquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.semantic.chrome.border
  const panelDivider = sheetMode ? sheetMaterial.divider : colors.ui.section.divider
  const actionSurface = isLiquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted
  const actionBorder = isMonet ? colors.material.stroke : colors.ui.semantic.chrome.border
  const subtleBorderWidth = isMonet ? 1 : StyleSheet.hairlineWidth

  useEffect(() => {
    if (modelPickerScope.kind === 'provider' && !selectedProvider) selectPickerScope({ kind: 'all' })
  }, [modelPickerScope, selectedProvider])

  useEffect(() => () => { favoriteSaveSequence.current += 1 }, [])

  async function saveFavorite(change: ModelFavoriteChange, control?: ModelFavoriteControl) {
    if (favoriteSaveInFlight.current) return
    favoriteFocus.request(getSettingsModelIdentityKey(change.providerId, change.modelId), control)
    favoriteSaveInFlight.current = true
    const sequence = ++favoriteSaveSequence.current
    setFavoriteSavePending(true)
    setFavoriteSaveError(null)
    try {
      await setModelFavorite(change.providerId, change.modelId, change.favorite)
    } catch (error) {
      if (sequence === favoriteSaveSequence.current) setFavoriteSaveError({
        change, kind: error instanceof SettingsModelFavoriteLimitError ? 'limit'
          : change.favorite && !useSettingsStore.getState().providers.some((item) => item.id === change.providerId) ? 'connection' : 'storage',
      })
    } finally {
      favoriteSaveInFlight.current = false
      if (sequence === favoriteSaveSequence.current) setFavoriteSavePending(false)
    }
  }

  function finishParameterDrafts() {
    parameterDraftCommits.commit()
    Keyboard.dismiss()
  }

  function closePanel() {
    finishParameterDrafts()
    onClose()
  }

  function showOptions(next: boolean) {
    if (!next) finishParameterDrafts()
    else Keyboard.dismiss()
    setOptionsFor(next ? conversation.id : null)
  }

  function patchConversation(updates: Partial<Pick<Conversation, 'temperature' | 'topP' | 'topK' | 'reasoningEffort' | 'maxTokens' | 'generationParameterOverrides'>>) {
    if (onDraftChange) {
      onDraftChange(updates)
      return
    }
    updateConversation(conversation.id, updates)
  }

  function commitGenerationParameter(parameter: GenerationParameterKey, value: number) {
    patchConversation({
      [parameter]: value,
      generationParameterOverrides: { [parameter]: true },
    })
  }

  function resetGenerationParameter(parameter: GenerationParameterKey) {
    patchConversation({ generationParameterOverrides: { [parameter]: false } })
  }

  return (
    <IslePanel
      material={sheetMode || isLiquidGlass ? 'chrome' : 'paper'}
      intensity={isLiquidGlass ? 44 : 30}
      elevated={false}
      style={{ alignSelf: 'center', width: embedded ? '100%' : panelWidth, height: embedded ? '100%' : undefined, maxWidth: '100%', marginTop: embedded || sheetMode ? 0 : 10, maxHeight: embedded ? undefined : maxHeight, borderWidth: embedded ? 0 : subtleBorderWidth, borderColor: panelBorder, backgroundColor: panelSurface }}
      radius={embedded ? 0 : panelRadius}
      contentStyle={{ padding: 0, backgroundColor: panelBody }}
    >
      <View style={{ paddingHorizontal: 12, paddingVertical: 8, gap: 4, borderBottomWidth: subtleBorderWidth, borderBottomColor: panelDivider, backgroundColor: panelChrome }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          {showingOptions ? <IslePressable accessibilityRole="button" accessibilityLabel={t('chat.chooseModel')}
            onPress={() => showOptions(false)} style={pickerStyles.iconAction}>
            <AppIcon name="back-previous" size={18} color={colors.textSecondary} />
          </IslePressable> : null}
          <Text accessibilityRole="header" style={{ flex: 1, minWidth: 0, color: colors.text, fontSize: 17, fontWeight: '700' }}>
            {t(showingOptions ? 'chat.conversationOptions' : 'chat.chooseModel')}
          </Text>
          {!showingOptions ? <IslePressable testID="chat-conversation-options" accessibilityRole="button"
            accessibilityLabel={t('chat.conversationOptions')} onPress={() => showOptions(true)}
            style={pickerStyles.optionsAction}>
            <AppIcon name="preferences-sliders" size={17} color={colors.textSecondary} />
            <Text numberOfLines={1} style={{ fontSize: 13, flexShrink: 1, color: colors.textSecondary }}>
              {reasoningControlOptions.length ? t('chat.reasoningChip', { value: t(`chat.reasoningEffort.${selectedReasoningControlValue}`) }) : t('chat.conversationOptions')}
            </Text>
          </IslePressable> : null}
          <IslePressable
            haptic
            onPress={closePanel}
            accessibilityRole="button"
            accessibilityLabel={t('dialog.closeLayer')}
            hitSlop={MODEL_MENU_ACTION_HIT_SLOP}
            style={pickerStyles.iconAction}
          >
            <AppIcon name="close" color={colors.textSecondary} size={16} strokeWidth={appIconStroke.strong} />
          </IslePressable>
        </View>
        {!showingOptions ? <View style={{ minHeight: 44, borderRadius: fieldRadius, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.ui.input.background, borderWidth: subtleBorderWidth, borderColor: colors.ui.input.border }}>
          <AppIcon name="search" color={colors.textTertiary} size={15} />
          <TextInput
            ref={modelSearchRef}
            value={modelPickerQuery}
            onChangeText={changeModelQuery}
            maxLength={200}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={t('chat.searchProviderOrModel')}
            placeholderTextColor={colors.textTertiary}
            accessibilityLabel={t('chat.searchProviderOrModel')}
            accessibilityHint={t('chat.searchProviderOrModelAccessibilityHint')}
            style={{ flex: 1, minHeight: 44, padding: 0, color: colors.text, fontSize: 13, fontWeight: '800' }}
          />
          {modelPickerQuery.trim() ? (
            <IslePressable
              onPress={() => changeModelQuery('')}
              accessibilityRole="button"
              accessibilityLabel={t('chat.clearModelSearch')}
              accessibilityHint={t('chat.clearModelSearchHint')}
              hitSlop={MODEL_MENU_ACTION_HIT_SLOP}
              style={{ width: 44, height: 44, borderRadius: controlRadius, alignItems: 'center', justifyContent: 'center', backgroundColor: actionSurface, borderWidth: subtleBorderWidth, borderColor: actionBorder }}
            >
              <AppIcon name="close" color={colors.textSecondary} size={14} strokeWidth={appIconStroke.strong} />
            </IslePressable>
          ) : null}
        </View> : null}
      </View>

      <View
        ref={embedded ? keyboardViewport.frameRef : undefined}
        onLayout={embedded ? keyboardViewport.onFrameLayout : undefined}
        collapsable={false}
        style={{ flex: embedded ? 1 : undefined, flexShrink: 1 }}
      >
      <ScrollView
        key={showingOptions ? 'options' : 'models'}
        testID="chat-ai-options-scroll"
        ref={keyboardViewport.scrollRef}
        style={{ flex: embedded ? 1 : undefined, maxHeight: embedded ? undefined : panelBodyMaxHeight, backgroundColor: panelBody, marginBottom: keyboardViewport.bottomInset }}
        onLayout={keyboardViewport.onScrollLayout}
        onScroll={keyboardViewport.onScroll}
        scrollEventThrottle={16}
        onScrollBeginDrag={keyboardViewport.onScrollBeginDrag}
        onContentSizeChange={keyboardViewport.onInputLayout}
        onFocus={keyboardViewport.onInputFocus}
        onBlur={keyboardViewport.onInputBlur}
        contentContainerStyle={{ padding: 12, paddingBottom: 14 }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator
      >
        {!showingOptions ? <View testID="chat-ai-model-selection-section">
          <ChatConversationModelList
            family={canonicalThemeId}
            colors={colors}
            providerFallbackName={providerFallbackName}
            pickerScope={modelPickerScope}
            selectedModelGroups={selectedModelGroups}
            unlistedFavorites={pageUnlistedFavorites}
            hasFavorites={favoriteKeys.size > 0}
            connectionOptions={orderedProviders}
            showModelDetails={showModelDetails}
            onToggleDetails={() => setShowModelDetails(value => !value)}
            sourceFilter={selectedProvider ? <ProviderModelSourceFilter sources={modelSources} selectedSourceId={modelSourceId} onSelect={setModelSourceId} colors={colors} /> : null}
            emptyAction={onManageProviders && needsConnectionAction
              ? <IsleButton label={t(orderedProviders.length ? 'settings.providerManagement' : 'settingsUx.addConnection')} tone="primary" compact
                  onPress={() => { finishParameterDrafts(); onManageProviders() }} /> : null}
            conversationProviderId={conversation.providerId}
            conversationModel={conversation.routingPlan ? '' : conversation.model ?? ''}
            modelEmptyTitle={modelEmptyTitle}
            onSelectScope={selectPickerScope}
            onSwitchModel={(model) => {
              const selected = selectedModels.find((item) => item.key === model.key)
              if (selected && !selected.blockedReason) onSwitchModel(selected.provider, selected.id)
            }}
            favoriteSavePending={favoriteSavePending}
            onToggleFavorite={(change, control) => { void saveFavorite(change, control) }}
            t={t}
          />
        <ProviderModelPagination total={matchingModelCount} page={currentModelPage} onChange={page => { favoriteFocus.cancel(); setModelPage(page) }} colors={colors} />
        {favoriteSaveError ? (
          <View testID="chat-model-favorite-save-error" style={{ marginTop: 8, gap: 4 }}>
            <Text accessibilityRole="alert" style={{ color: colors.textSecondary, fontSize: 12 }}>
              {t(favoriteSaveError.kind === 'limit' ? 'chat.modelFavoriteLimit' : favoriteSaveError.kind === 'connection' ? 'chat.modelFavoriteConnectionRemoved' : 'chat.modelFavoriteSaveFailed', { count: SETTINGS_MODEL_FAVORITE_LIMIT, model: favoriteSaveError.change.modelId })}
            </Text>
            {favoriteSaveError.kind === 'storage' ? <IslePressable
              accessibilityRole="button" accessibilityLabel={t('chat.retryModelFavoriteSave')}
              disabled={favoriteSavePending} accessibilityState={{ disabled: favoriteSavePending }}
              onPress={() => { void saveFavorite(favoriteSaveError.change) }}
              style={{ minHeight: ISLE_MIN_TOUCH_TARGET, alignSelf: 'flex-start', justifyContent: 'center', paddingHorizontal: 8 }}
            >
              <Text style={{ color: colors.primary, fontSize: 13, fontWeight: '700' }}>{t('chat.retryModelFavoriteSave')}</Text>
            </IslePressable> : null}
          </View>
        ) : null}
        </View> : <View testID="chat-conversation-option-list" style={{ gap: 8 }}>
        {reasoningControlOptions.length ? (
          <View testID="chat-ai-reasoning-section">
            <Text style={[colors.design!.semantic.typography.label, { color: colors.text }]}>{t('chat.reasoning')}</Text>
            <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
              {reasoningControlOptions.map((effort) => (
                <IslePressable key={effort} haptic onPress={() => patchConversation({ reasoningEffort: resolveReasoningControlValue(effort) })}
                  accessibilityRole="button" accessibilityLabel={t('chat.reasoningChip', { value: t(`chat.reasoningEffort.${effort}`) })}
                  accessibilityHint={t('chat.reasoningEffortAccessibilityHint', { value: t(`chat.reasoningEffort.${effort}`) })}
                  accessibilityState={{ selected: selectedReasoningControlValue === effort }}
                  {...(Platform.OS === 'web' ? { 'aria-pressed': selectedReasoningControlValue === effort } : {})}
                  style={{ minHeight: ISLE_MIN_TOUCH_TARGET, minWidth: ISLE_MIN_TOUCH_TARGET, justifyContent: 'center' }}>
                  <IsleChip active={selectedReasoningControlValue === effort}>{t(`chat.reasoningEffort.${effort}`)}</IsleChip>
                </IslePressable>
              ))}
            </View>
          </View>
        ) : null}
        <ChatRoutingPlanPicker conversation={conversation} providers={orderedProviders} settings={settings}
          disabledReason={activeReply ? t('modelStatus.activeReply') : lockReason}
          onSelect={onSwitchModel} onManage={() => { closePanel(); router.push('/settings/routing') }} />
        {onManageProviders ? <IslePressable testID="chat-ai-provider-connection-section" accessibilityRole="button"
          accessibilityLabel={t(currentProvider ? 'settings.providerManagement' : 'chat.connectProvider')}
          onPress={() => { finishParameterDrafts(); onManageProviders() }} style={pickerStyles.settingRow}>
          <AppIcon name="provider-key" size={17} color={colors.textSecondary} />
          <Text style={{ color: colors.text, fontSize: 14, flex: 1 }}>
            {t(currentProvider ? 'settings.providerManagement' : 'chat.connectProvider')}
          </Text>
          <AppIcon name="back-next" size={16} color={colors.textSecondary} />
        </IslePressable> : null}
        {showAdvancedControls && editingKey ? (
          <View style={{ marginTop: 10 }}>
            <Text style={{ color: colors.textSecondary, fontSize: 12, fontWeight: '800', marginBottom: 5 }}>{t('chat.modelDisplayName')}</Text>
            <View style={{ minHeight: 46, borderRadius: fieldRadius, paddingLeft: 12, flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: colors.ui.input.background, borderWidth: subtleBorderWidth, borderColor: colors.ui.input.border }}>
              <TextInput
                value={modelAlias.draft}
                onChangeText={modelAlias.change}
                onBlur={() => { void modelAlias.save() }}
                onSubmitEditing={() => { void modelAlias.save() }}
                maxLength={SETTINGS_IDENTITY_DISPLAY_NAME_MAX_LENGTH * 2}
                placeholder={getChatModelCanonicalDisplayName(currentProvider, conversation.model)}
                placeholderTextColor={colors.textTertiary}
                accessibilityLabel={t('chat.modelDisplayName')}
                accessibilityHint={`${currentProviderDisplayName} · ${conversation.model}`}
                style={{ flex: 1, minHeight: 44, padding: 0, color: colors.text, fontSize: 13, fontWeight: '800' }}
              />
              {currentModelAlias ? (
                <IslePressable
                  onPress={() => {
                    modelAlias.change('')
                    void modelAlias.save()
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={t('chat.resetModelDisplayName')}
                  hitSlop={MODEL_MENU_ACTION_HIT_SLOP}
                  style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
                >
                  <AppIcon name="undo" color={colors.textTertiary} size={14} />
                </IslePressable>
              ) : null}
            </View>
            <Text numberOfLines={1} style={{ color: colors.textTertiary, fontSize: 10, lineHeight: 13, marginTop: 4 }}>{currentProviderDisplayName} · {conversation.model}</Text>
            {canSaveRetainedName ? <IslePressable accessibilityRole="button" accessibilityLabel={t('chat.saveModelDisplayName')}
              onPress={() => { void modelAlias.save() }}
              style={{ minHeight: ISLE_MIN_TOUCH_TARGET, alignSelf: 'flex-start', justifyContent: 'center', paddingHorizontal: 8 }}>
              <Text style={{ color: colors.primary, fontSize: 13, fontWeight: '700' }}>{t('common.save')}</Text>
            </IslePressable> : modelAlias.error ? <View style={{ gap: 4 }}>
              <Text accessibilityRole="alert" style={{ color: colors.textSecondary, fontSize: 12 }}>
                {t({ identity: 'chat.modelDisplayNameIdentityUnsupported', limit: 'chat.modelDisplayNameLimit', storage: 'chat.modelDisplayNameSaveFailed',
                  conflict: 'chat.modelDisplayNameConflict', connection: 'chat.modelDisplayNameConnectionRemoved' }[modelAlias.error], { count: SETTINGS_MODEL_DISPLAY_ALIAS_LIMIT })}
              </Text>
              {modelAlias.error === 'storage' ? <IslePressable accessibilityRole="button" accessibilityLabel={t('chat.retryModelDisplayNameSave')}
                disabled={modelAlias.pending} accessibilityState={{ disabled: modelAlias.pending }}
                onPress={() => { void modelAlias.save(true) }}
                style={{ minHeight: ISLE_MIN_TOUCH_TARGET, alignSelf: 'flex-start', justifyContent: 'center', paddingHorizontal: 8 }}>
                <Text style={{ color: colors.primary, fontSize: 13, fontWeight: '700' }}>{t('chat.retryModelDisplayNameSave')}</Text>
              </IslePressable> : null}
              {modelAlias.error === 'conflict' ? <IslePressable accessibilityRole="button" accessibilityLabel={t('chat.reloadModelDisplayName')}
                disabled={modelAlias.pending} accessibilityState={{ disabled: modelAlias.pending }} onPress={modelAlias.reload}
                style={{ minHeight: ISLE_MIN_TOUCH_TARGET, alignSelf: 'flex-start', justifyContent: 'center', paddingHorizontal: 8 }}>
                <Text style={{ color: colors.primary, fontSize: 13, fontWeight: '700' }}>{t('chat.reloadModelDisplayName')}</Text>
              </IslePressable> : null}
            </View> : null}
          </View>
        ) : null}
        {showAdvancedControls ? <ChatModelDisplayNameManager
          key={JSON.stringify([conversation.id, editingKey])} editingKey={editingKey}
          aliases={modelDisplayAliases} providers={configuredProviders} colors={colors}
        /> : null}
        {showAdvancedControls && onCopyLink ? (
          <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
            <IslePressable
            haptic
            onPress={onCopyLink}
            disabled={clipboardWritePending}
            accessibilityState={{ disabled: clipboardWritePending, busy: clipboardWritePending }}
            accessibilityRole="button"
            accessibilityLabel={t('chat.copyConversationLink')}
            accessibilityHint={t('chat.copyConversationLinkHint')}
            hitSlop={MODEL_MENU_ACTION_HIT_SLOP}
            style={{ minHeight: 44, borderRadius: controlRadius, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: actionSurface, borderWidth: subtleBorderWidth, borderColor: actionBorder }}
          >
            <Text style={{ color: colors.textSecondary, fontSize: 12, fontWeight: '800' }}>{t('chat.copyConversationLink')}</Text>
            </IslePressable>
          </View>
        ) : null}
        {showAdvancedControls && (showTemperatureControl || showMaxTokensControl) ? (
          <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
            {showTemperatureControl ? (
              <ParamInput
                key={conversation.id + ':temperature'}
                draftCommits={parameterDraftCommits}
                label={t('chat.temperature')}
                accessibilityHint={t('chat.parameterAccessibilityHint', { min: temperatureRange.min, max: temperatureRange.max })}
                value={conversation.temperature}
                automatic={!conversationGenerationParameterIsExplicit(conversation, 'temperature')}
                range={temperatureRange}
                kind="decimal"
                automaticLabel={t('chat.followModel')}
                resetLabel={t('chat.restoreModelDefault')}
                onCommit={(value) => commitGenerationParameter('temperature', value)}
                onReset={() => resetGenerationParameter('temperature')}
              />
            ) : null}
            {showMaxTokensControl ? (
              <ParamInput
                key={conversation.id + ':maxTokens'}
                draftCommits={parameterDraftCommits}
                label={t('chat.maxTokens')}
                accessibilityHint={t('chat.parameterAccessibilityHint', { min: maxTokensRange.min, max: maxTokensRange.max })}
                value={conversation.maxTokens}
                automatic={!conversationGenerationParameterIsExplicit(conversation, 'maxTokens')}
                range={maxTokensRange}
                kind="integer"
                automaticLabel={t('chat.followModel')}
                resetLabel={t('chat.restoreModelDefault')}
                onCommit={(value) => commitGenerationParameter('maxTokens', value)}
                onReset={() => resetGenerationParameter('maxTokens')}
              />
            ) : null}
          </View>
        ) : null}
        {showAdvancedControls && (showTopPControl || showTopKControl) ? <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
          {showAdvancedControls && showTopPControl ? (
            <ParamInput
              key={conversation.id + ':topP'}
                draftCommits={parameterDraftCommits}
                label={t('chat.topP')}
              accessibilityHint={t('chat.parameterAccessibilityHint', { min: topPRange.min, max: topPRange.max })}
              value={conversation.topP}
              automatic={!conversationGenerationParameterIsExplicit(conversation, 'topP')}
              range={topPRange}
              kind="decimal"
              automaticLabel={t('chat.followModel')}
              resetLabel={t('chat.restoreModelDefault')}
              onCommit={(value) => commitGenerationParameter('topP', value)}
              onReset={() => resetGenerationParameter('topP')}
            />
          ) : null}
          {showAdvancedControls && showTopKControl ? (
            <ParamInput
              key={conversation.id + ':topK'}
                draftCommits={parameterDraftCommits}
                label={t('chat.topK')}
              accessibilityHint={t('chat.parameterAccessibilityHint', { min: topKRange.min, max: topKRange.max })}
              value={conversation.topK}
              automatic={!conversationGenerationParameterIsExplicit(conversation, 'topK')}
              range={topKRange}
              kind="integer"
              automaticLabel={t('chat.followModel')}
              resetLabel={t('chat.restoreModelDefault')}
              onCommit={(value) => commitGenerationParameter('topK', value)}
              onReset={() => resetGenerationParameter('topK')}
            />
          ) : null}
        </View> : null}
        {showAdvancedControls ? <>
          <IslePressable accessibilityRole="button" accessibilityLabel={t('agentTasks.title')}
            onPress={() => { closePanel(); router.push({ pathname: '/agent', params: { conversationId: encodeURIComponent(conversation.id) } }) }} style={pickerStyles.settingRow}>
            <AppIcon name="workflow" size={17} color={colors.textSecondary} />
            <Text style={{ color: colors.text, flex: 1 }}>{t('agentTasks.title')}</Text>
            <AppIcon name="back-next" size={16} color={colors.textSecondary} />
          </IslePressable>
          <View testID="chat-scene-actions" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {(['choose', 'capture'] as const).map(action => <IsleButton compact key={action} testID={`chat-scene-${action}`}
              label={t(action === 'capture' ? 'scenes.capture' : 'scenes.choose')}
              onPress={() => {
                closePanel()
                router.push({ pathname: '/settings/scenes', params: {
                  conversationId: encodeURIComponent(conversation.id), returnTo: 'chat', ...(action === 'capture' ? { action } : {}),
                } })
              }} />)}
            {conversation.scenePlanSource ? <Text testID="chat-scene-source" style={{ width: '100%', color: colors.textSecondary }}>
              {t('scenes.lastApplied', { name: conversation.scenePlanSource.name, revision: conversation.scenePlanSource.revision })}
            </Text> : null}
          </View>
        </> : null}
        </View>}
      </ScrollView>
      </View>
    </IslePanel>
  )
}

function matrixParameterSendable(
  entry: ReturnType<typeof getProviderParameterEntry>,
  parameter: 'temperature' | 'topP' | 'topK' | 'maxTokens',
): boolean {
  const field = entry?.parameters?.find((candidate) => candidate.parameter === parameter)
  return field ? field.status === 'sendable' : entry?.status === 'sendable'
}

const MODEL_MENU_ACTION_HIT_SLOP = { top: 8, bottom: 8, left: 8, right: 8 }

function useModelDisplayNameDraft(conversationId: string, providerId: string | undefined, modelId: string | null, currentAlias: string | undefined) {
  const setModelDisplayAlias = useSettingsStore(state => state.setModelDisplayAlias)
  const editor = useMemo(() => ({
    draft: currentAlias ?? '', expectedAlias: currentAlias, dirty: false, revision: 0, failedRevision: -1, active: true,
    conflict: null as 'conflict' | 'connection' | null,
    inFlight: null as { draft: string; revision: number } | null,
  }), [conversationId, providerId, modelId])
  const [draft, setDraft] = useState(editor.draft)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<'storage' | 'limit' | 'identity' | 'conflict' | 'connection' | null>(null)
  useLayoutEffect(() => {
    editor.active = true
    setDraft(editor.draft)
    setPending(false)
    setError(null)
    return () => { editor.active = false }
  }, [editor])
  useEffect(() => {
    if (editor.dirty || editor.inFlight) return
    editor.expectedAlias = currentAlias
    editor.draft = currentAlias ?? ''
    setDraft(editor.draft)
  }, [currentAlias, editor])

  function change(value: string) {
    editor.draft = value
    editor.dirty = true
    editor.revision += 1
    setDraft(value)
    setError(editor.conflict)
  }

  async function save(retry = false) {
    if (!providerId || !modelId || !editor.active || !editor.dirty || editor.conflict) return
    if (editor.inFlight?.revision === editor.revision) return
    if (!retry && editor.failedRevision === editor.revision) return
    const submission = { draft: editor.draft, revision: editor.revision }
    editor.inFlight = submission
    setPending(true)
    setError(null)
    try {
      // The store serializes writes; a later reset or edit must still be admitted.
      const committedAlias = normalizeSettingsIdentityDisplayName(submission.draft)
      const write = setModelDisplayAlias(providerId, modelId, submission.draft, editor.expectedAlias)
      if (getSettingsModelDisplayAlias(useSettingsStore.getState().settings.modelDisplayAliases, providerId, modelId) === committedAlias) {
        editor.expectedAlias = committedAlias
      }
      await write
      if (editor.active && editor.inFlight === submission && editor.revision === submission.revision) {
        editor.dirty = false
        editor.draft = committedAlias ?? ''
        setDraft(editor.draft)
      }
    } catch (failure) {
      if (editor.active && editor.inFlight === submission) {
        if (failure instanceof SettingsModelDisplayAliasConflictError) {
          editor.conflict = failure.reason === 'connection' ? 'connection' : 'conflict'
          setError(editor.conflict)
        } else if (editor.revision === submission.revision) {
          if (!(failure instanceof SettingsModelDisplayAliasIdentityError) && !(failure instanceof SettingsModelDisplayAliasLimitError)) {
            editor.failedRevision = submission.revision
          }
          setError(failure instanceof SettingsModelDisplayAliasIdentityError ? 'identity'
            : failure instanceof SettingsModelDisplayAliasLimitError ? 'limit' : 'storage')
        }
      }
    } finally {
      if (editor.inFlight === submission) {
        editor.inFlight = null
        if (editor.active) setPending(false)
      }
    }
  }

  function reload() {
    if (!providerId || !modelId || !editor.active || editor.inFlight) return
    editor.expectedAlias = getSettingsModelDisplayAlias(useSettingsStore.getState().settings.modelDisplayAliases, providerId, modelId)
    editor.draft = editor.expectedAlias ?? ''
    editor.dirty = false
    editor.conflict = null
    editor.revision += 1
    setDraft(editor.draft)
    setError(null)
  }

  return { draft, change, save, reload, pending, error }
}
const pickerStyles = StyleSheet.create({
  iconAction: { width: ISLE_MIN_TOUCH_TARGET, height: ISLE_MIN_TOUCH_TARGET, flexShrink: 0, alignItems: 'center', justifyContent: 'center' },
  optionsAction: { minHeight: ISLE_MIN_TOUCH_TARGET, paddingHorizontal: 8, maxWidth: '50%', flexDirection: 'row', alignItems: 'center', gap: 6 },
  settingRow: { minHeight: ISLE_MIN_TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', paddingVertical: 8, gap: 10 },
})

function getModelCapabilityLabels(provider: AIProvider, model: string, config: AIModel, t: TFunction): string[] {
  const labels: string[] = []
  if (getReasoningEffortOptions(provider, model).length) labels.push(t('chat.modelCapability.reasoning'))
  if (providerSupportsNativeSearch(provider, config)) labels.push(t('chat.modelCapability.search'))
  if (providerSupportsVisionInput(provider, config)) labels.push(t('chat.modelCapability.vision'))
  if (resolveProviderNativeToolSupport(provider, config).supported) labels.push(t('chat.modelCapability.tools'))
  return labels
}

function disambiguateModelPickerItems(models: ModelPickerItem[]): ModelPickerItem[] {
  const nameCounts = new Map<string, number>()
  for (const model of models) {
    const key = getSettingsModelIdentityKey(model.provider.id, normalizeSearchText(model.name))
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1)
  }
  return models.map((model) => {
    const key = getSettingsModelIdentityKey(model.provider.id, normalizeSearchText(model.name))
    return (nameCounts.get(key) ?? 0) > 1 && model.name !== model.id
      ? { ...model, subtitle: model.id }
      : model
  })
}

function groupModelPickerItemsByToken(provider: AIProvider, models: ModelPickerItem[], t: TFunction): ModelPickerGroup[] {
  if (!models.length) return []
  const byId = new Map(models.map((model) => [model.id, model]))
  if (provider.modelConfigs?.some(model => model.upstreamProvider)) {
    return groupProviderModelsBySource(provider, models.map(model => model.id)).map(source => ({
      id: source.id || 'provider',
      label: source.automatic ? t('providerSettings.automaticRouting') : source.name,
      models: source.models.map(id => byId.get(id)!),
    }))
  }
  const byUpstreamId = new Map<string, ModelPickerItem[]>()
  for (const model of models) {
    const upstreamId = resolveProviderModelAlias(provider, model.id)
    const entries = byUpstreamId.get(upstreamId) ?? []
    entries.push(model)
    byUpstreamId.set(upstreamId, entries)
  }
  const used = new Set<string>()
  const groups: ModelPickerGroup[] = []
  for (const [index, group] of (provider.credentialGroups ?? []).entries()) {
    if (group.enabled === false) continue
    const groupModels = (group.availableModels ?? [])
      .flatMap((modelId) => byUpstreamId.get(resolveProviderModelAlias(provider, modelId)) ?? [])
      .filter((model): model is ModelPickerItem => {
        if (!model || used.has(model.id)) return false
        used.add(model.id)
        return true
      })
    if (!groupModels.length) continue
    groups.push({
      id: group.id,
      label: group.label || t('apiKeyPanel.groupName', { index: index + 1 }),
      models: groupModels,
    })
  }
  const remainingModels = models.filter((model) => !used.has(model.id))
  if (remainingModels.length) {
    groups.push({
      id: 'provider',
      label: t('apiKeyPanel.providerMergedModels'),
      models: remainingModels,
    })
  }
  return groups
}

function ParamInput({
  draftCommits,
  label,
  value,
  automatic,
  range,
  kind,
  automaticLabel,
  resetLabel,
  accessibilityHint,
  onCommit,
  onReset,
}: {
  draftCommits: ChatOptionsDraftCommits
  label: string
  value: number | undefined
  automatic: boolean
  range: NumericDraftRange
  kind: NumericDraftKind
  automaticLabel: string
  resetLabel: string
  accessibilityHint?: string
  onCommit: (value: number) => void
  onReset: () => void
}) {
  const { colors, isMonet } = useAppTheme()
  const externalDraft = automatic || value === undefined ? '' : String(value)
  const [draft, setDraft] = useState(externalDraft)
  const commitPending = useRef(false)

  useEffect(() => {
    setDraft(externalDraft)
    commitPending.current = false
  }, [externalDraft])

  function commit() {
    if (!commitPending.current) return
    commitPending.current = false
    if (!draft.trim()) {
      setDraft('')
      onReset()
      return
    }
    const next = commitNumericDraft(draft, range, kind)
    if (next === undefined) {
      setDraft(externalDraft)
      return
    }
    setDraft(String(next))
    onCommit(next)
  }

  // Replace the registration after each render so close uses the latest draft and owner.
  useLayoutEffect(() => draftCommits.register(commit))

  return (
    <View style={{ flex: 1, minWidth: 0 }}>
      <View style={{ flex: 1, minHeight: ISLE_MIN_TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 4 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ color: colors.textSecondary, fontSize: 12, fontWeight: '800' }}>{label}</Text>
          <Text style={{ color: colors.textTertiary, fontSize: 10 }}>{formatParameterRange(range)}</Text>
        </View>
        <View style={{ width: ISLE_MIN_TOUCH_TARGET, height: ISLE_MIN_TOUCH_TARGET }}>
          {!automatic ? (
            <IslePressable
              onPress={() => {
                commitPending.current = false
                setDraft('')
                onReset()
              }}
              accessibilityLabel={resetLabel}
              accessibilityHint={automaticLabel}
              style={{ width: ISLE_MIN_TOUCH_TARGET, height: ISLE_MIN_TOUCH_TARGET, alignItems: 'center', justifyContent: 'center' }}
            >
              <AppIcon name="undo" color={colors.textTertiary} size={14} />
            </IslePressable>
          ) : null}
        </View>
      </View>
      <TextInput
        value={draft}
        onChangeText={(next) => {
          const accepted = acceptNumericDraft(draft, next, kind)
          if (accepted === draft) return
          commitPending.current = true
          setDraft(accepted)
        }}
        onBlur={commit}
        onSubmitEditing={commit}
        keyboardType={kind === 'integer' ? 'number-pad' : 'decimal-pad'}
        accessibilityLabel={label}
        accessibilityHint={accessibilityHint}
        placeholder={automaticLabel}
        placeholderTextColor={colors.textTertiary}
        style={{ minHeight: 46, borderRadius: colors.ui.radius.field, paddingHorizontal: 14, color: colors.text, backgroundColor: colors.ui.input.background, borderWidth: isMonet ? 1 : StyleSheet.hairlineWidth, borderColor: colors.ui.input.border, fontSize: 14, fontWeight: '700' }}
      />
    </View>
  )
}

function conversationGenerationParameterIsExplicit(
  conversation: Conversation,
  parameter: GenerationParameterKey,
): boolean {
  if (conversation.generationParameterOverrides) {
    return conversation.generationParameterOverrides[parameter] === true
  }
  const value = conversation[parameter]
  return typeof value === 'number' && Number.isFinite(value)
}

function formatParameterRange(range: NumericDraftRange): string {
  return `${range.min}-${range.max}`
}
