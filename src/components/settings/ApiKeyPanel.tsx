import { ProviderModelSelectionRow } from '@/components/providers/ProviderModelSelectionRow'
import { useSettingsDraft, useSettingsLifetime } from './SettingsEditBoundary'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode, type SetStateAction } from 'react'
import { useFocusEffect } from 'expo-router'
import { Keyboard, Platform, StyleSheet, View, useWindowDimensions, type GestureResponderEvent, type StyleProp, type ViewStyle } from 'react-native'
import { Text, TextInput } from '@/components/ui/AppText'
import * as Clipboard from 'expo-clipboard'
import { MotiView } from 'moti'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { AIProvider, ProviderCredentialSelectionPolicy } from '@/types/providerContracts'
import { getProviderConfigIssue, getProviderEffectiveBaseUrl, sanitizeProviderBaseUrl } from '@/types/providerBaseUrls'
import { composeUserFacingError, isUserFacingErrorCode, userFacingErrorCodeKey } from '@/core'
import type { ModelAlias, ProviderCapabilities, ProviderCredentialGroup, ProviderPresetId, ProviderWireProtocol } from '@/types/providerContracts'
import { getModelName } from '@/types/modelCatalog'
import { filterModelDeploymentObservations } from '@/types/modelDeployment'
import { applyProviderPreset, detectProviderPreset, getProviderPreset, looksLikeProviderImportConnectionText, maskSecret, parseCredentialGroups, parseProviderImportDraft, probeProviderPreset, PROVIDER_VENDOR_PRESETS } from '@/bootstrap/providerRegistry'
import { DEFAULT_PROVIDER_PRESET_ID, PROVIDER_WIRE_PROTOCOL_OPTIONS, hasCredentialModelCatalog, ProviderConfigurationConflictError, withoutProviderCredentialHealth, getCompatibleProviderClientCompatibilityModes, inferProviderWireProtocolFromBaseUrl, initialProviderPresetId, initialProviderWireProtocol, normalizeProviderClientCompatibilityMode, resolveImportedProviderManualModels, snapshotProviderConfiguration, type ProviderClientCompatibilityMode } from '@/modules/providers'
import { resolveProviderConfigDraft } from '@/bootstrap/providerPolicies'
import { syncAndTestProvider } from '@/bootstrap/providerActivationRuntime'
import { subscribeProviderCredentialChanges } from '@/bootstrap/secureCredentialStorage'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { focusedWebPressTarget } from '@/hooks/useWebRevealFocus'
import { useSettingsStore } from '@/store/settingsStore'
import { AppIcon } from '@/components/ui/AppIcon'
import { HighFrameSpinner } from '@/components/ui/HighFrameSpinner'
import { ISLE_MIN_TOUCH_TARGET, IslePressable } from '@/components/ui/isle'
import { IsleChip } from '@/components/ui/isle'
import { IsleButton } from '@/components/ui/isle'
import { IsleField, IsleSearchField, IsleToggle } from '@/components/ui/isle'
import { useIsleDialog } from '@/components/ui/isle'
import { switchKeyboardProps as toggleKeyboardProps } from '@/components/ui/isle/switchKeyboard'
import { parseModels } from '@/utils/text'
import { createProviderModelDisplay, getProviderManualModels, summarizeProviderModelInventory } from '@/utils/providerModels'
import { groupProviderModelsBySource } from '@/utils/providerModelSources'
import { ProviderModelSourceFilter, ProviderModelPagination, PROVIDER_MODEL_PAGE_SIZE } from '@/components/providers/ProviderModelSourceFilter'
import { useProviderModelBrowse } from '@/components/providers/ProviderModelBrowseScope'
import { getPolicyAllowedProviderModels, getPolicyPreferredProviderModel } from '@/bootstrap/providerModelAccess'
import { getProviderGatewayInfo } from '@/utils/providerGateway'
import {
  buildProviderCapabilityMatrix,
  buildProviderModelCapabilityMatrix,
  providerModelCapabilityCanBeSent,
  summarizeProviderCapabilityMatrix,
  summarizeProviderCapabilityMatrixDetails,
} from '@/bootstrap/providerCapabilityMatrix'
import { PROVIDER_MODEL_CAPABILITY_KEYS } from '@/modules/providers'
import { isProviderHttpCopyOnlyCode } from '@/modules/providers'
import { providerCompatibilityCapabilityCanBeSentForProvider, type ProviderCompatibilityBehavior } from '@/modules/providers'
import type { RuntimeDiagnosticsProviderDetail } from '@/bootstrap/runtimeDiagnostics'
import { useProviderActivationJob } from '@/components/providers/useProviderActivationJob'
import { resolveProviderDisplayName } from '@/presentation/features/settings/providerPresentation'
import { WorkspaceChoice } from '@/presentation/layout/WorkspaceChoice'
import { WorkspaceTabs } from '@/presentation/layout/WorkspaceTabs'
import { ProviderUsageQueryEditor } from '@/components/providers/ProviderUsageQueryEditor'
import { ProviderTokenField } from '@/components/providers/ProviderTokenField'
import { flushPersistedSettings } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import { ProviderLocalUsage } from '@/components/providers/ProviderLocalUsage'
import { ProviderConnectionReferences } from '@/components/providers/ProviderConnectionReferences'
import type { ProviderConnectionReferencePort } from '@/presentation/features/settings/providerConnectionReferencePort'
import { ProviderModelParameterEditor, modelParameterDrafts, parseModelParameterDrafts, type ProviderModelParameterDrafts } from '@/components/providers/ProviderModelParameterEditor'
import { modelDeploymentDrafts, parseModelDeploymentDrafts, type ProviderModelDeploymentDrafts } from '@/components/providers/ProviderModelDeploymentEditor'
import { pageSurfaceGeometry } from '@/theme/pageSurfaceGeometry'
import { assertProviderSelectionConfiguration, chooseCredentialForModel, providerSettingsEndpointOrigin, PROVIDER_CREDENTIAL_SELECTION_STRATEGIES, selectProviderProbeCredential } from '@/modules/providers'

interface ApiKeyPanelProps {
  provider: AIProvider
  runtimeDetail?: RuntimeDiagnosticsProviderDetail
  initiallyExpanded?: boolean
  expanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
  hideHeader?: boolean
  initialView?: ProviderWorkspaceView
  onViewChange?: (view: ProviderWorkspaceView) => void
  onUse?: () => void
  sortControl?: ReactNode
  connectionReferencesPort?: ProviderConnectionReferencePort
  style?: StyleProp<ViewStyle>
}

type PanelTask = 'idle' | 'saving' | 'syncing' | 'testing' | 'probing' | 'clipboard'
type TokenModelGroupTone = 'success' | 'warning' | 'danger' | 'muted'
type ProviderWorkspaceView = 'connection' | 'models' | 'usage' | 'advanced'

interface ProviderEditorDraft {
  name: string
  baseUrl: string
  presetId: ProviderPresetId
  wireProtocol: ProviderWireProtocol
  enabledModels: string[] | undefined
  modelsText: string
  aliasDrafts: ModelAlias[]
  draftGroups: ProviderCredentialGroup[]
  credentialSelection: ProviderCredentialSelectionPolicy
  credentialText: string
  parameterDrafts: ProviderModelParameterDrafts
  deploymentDrafts: ProviderModelDeploymentDrafts
  clearedDeploymentFeedback: string[]
  capabilitiesDraft: AIProvider['capabilities']
  compatibilityDraft: ProviderClientCompatibilityMode
}

function createProviderEditorDraft(next: AIProvider): ProviderEditorDraft {
  return {
    name: next.name, baseUrl: next.baseUrl ?? '', presetId: initialProviderPresetId(next),
    wireProtocol: initialProviderWireProtocol(next), enabledModels: next.enabledModels,
    modelsText: formatModelEntries(next), aliasDrafts: next.modelAliases ?? [],
    draftGroups: next.credentialGroups ?? [], credentialSelection: next.credentialSelection ?? { strategy: 'balanced' },
    credentialText: '', parameterDrafts: modelParameterDrafts(next.modelParameterOverrides),
    deploymentDrafts: modelDeploymentDrafts(next.modelDeploymentOverrides), clearedDeploymentFeedback: [],
    capabilitiesDraft: next.capabilities, compatibilityDraft: normalizeProviderClientCompatibilityMode(next.clientCompatibilityProfile),
  }
}

const API_KEY_PANEL_MODEL_SAMPLE_LIMIT = 96
const API_KEY_PANEL_CREDENTIAL_GROUP_INLINE_LIMIT = 3
const MODEL_REVIEW_HEADING = 'provider-model-review-heading'
const MODEL_SELECT_ACTION = 'provider-model-select-action'

interface TokenModelGroup {
  id: string
  label: string
  models: string[]
  tone: TokenModelGroupTone
  statusLabel?: string
}

const CAPABILITY_KEYS: (keyof ProviderCapabilities)[] = [
  'modelList',
  'responsesApi',
  'responsesWebSocket',
  'remoteCompact',
  'payloadPolicy',
  'streaming',
  'vision',
  'files',
  'nativeTools',
  'nativeSearch',
  'reasoningEffort',
  'embeddings',
  'topP',
]

function panelCardStyle(colors: ReturnType<typeof useAppTheme>['colors'], borderColor = colors.material.stroke) {
  const resolvedBorderColor = colors.ui.monet
    ? borderColor
    : borderColor === colors.material.stroke
      ? colors.ui.liquidGlass
        ? colors.ui.actionBar.itemBorder
        : colors.ui.semantic.chrome.border
      : borderColor
  return {
    ...pageSurfaceGeometry(colors.design!, 'task'),
    backgroundColor: colors.ui.liquidGlass ? colors.ui.semantic.chrome.background : colors.ui.semantic.surface.base,
    borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth,
    borderColor: resolvedBorderColor,
  }
}

function ApiKeyEmptyRow({ icon, label }: { icon: ReactNode; label: string }) {
  const { colors } = useAppTheme()
  const borderColor = colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.monet ? colors.material.stroke : colors.ui.semantic.chrome.border
  return (
    <View style={{ minHeight: 44, borderRadius: Math.min(colors.ui.radius.card, 8), paddingHorizontal: 10, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor }}>
      {icon}
      <Text style={{ flex: 1, minWidth: 0, color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>
        {label}
      </Text>
    </View>
  )
}

function ApiKeyInlineEmpty({ label }: { label: string }) {
  const { colors } = useAppTheme()
  const borderColor = colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.monet ? colors.material.stroke : colors.ui.semantic.chrome.border
  return (
    <View style={{ minHeight: 34, borderRadius: Math.min(colors.ui.radius.controlMiddle, 8), paddingHorizontal: 9, paddingVertical: 6, justifyContent: 'center', backgroundColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor }}>
      <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>
        {label}
      </Text>
    </View>
  )
}

function quietControlSurface(colors: ReturnType<typeof useAppTheme>['colors'], active: boolean) {
  return {
    backgroundColor: active
      ? colors.ui.control.primaryBackground
      : colors.ui.liquidGlass
      ? colors.ui.actionBar.itemBackground
      : colors.ui.monet
          ? colors.ui.semantic.surface.muted
          : colors.ui.semantic.surface.muted,
    borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth,
    borderColor: active
      ? colors.ui.control.primaryBorder
      : colors.ui.liquidGlass
        ? colors.ui.actionBar.itemBorder
        : colors.ui.monet
          ? colors.material.stroke
          : colors.ui.semantic.chrome.border,
  }
}

export function ApiKeyPanel({
  provider,
  runtimeDetail,
  initiallyExpanded = false,
  expanded: controlledExpanded,
  onExpandedChange,
  hideHeader = false,
  initialView = 'models',
  onViewChange,
  onUse,
  sortControl,
  connectionReferencesPort,
  style,
}: ApiKeyPanelProps) {
  const { colors } = useAppTheme()
  const motion = useMotionPreference(true)
  const { t } = useTranslation()
  const dialog = useIsleDialog()
  const configurationFeedbackKey = useId()
  const { width, fontScale } = useWindowDimensions()
  const compact = width / fontScale < 430
  const updateProvider = useSettingsStore((state) => state.updateProvider)
  const removeProvider = useSettingsStore((state) => state.removeProvider)
  const updateSettings = useSettingsStore((state) => state.updateSettings)
  const settings = useSettingsStore((state) => state.settings)
  const defaultProvider = settings.defaultProvider
  const hydrateProviderKey = useSettingsStore((state) => state.hydrateProviderKey)
  const { isActivationRunning } = useProviderActivationJob()
  const [localExpanded, setLocalExpanded] = useState(initiallyExpanded)
  const expanded = controlledExpanded ?? localExpanded
  const [editorDraft, setEditorDraft] = useState(() => createProviderEditorDraft(provider))
  const liveEditorDraft = useRef({ providerId: provider.id, expanded, draft: editorDraft })
  if (liveEditorDraft.current.providerId !== provider.id || liveEditorDraft.current.expanded !== expanded) {
    liveEditorDraft.current = { providerId: provider.id, expanded, draft: liveEditorDraft.current.draft }
  }
  const { name, baseUrl, presetId, wireProtocol, credentialText, enabledModels, modelsText, aliasDrafts, draftGroups,
    credentialSelection, parameterDrafts, deploymentDrafts, clearedDeploymentFeedback, capabilitiesDraft, compatibilityDraft } = editorDraft
  const { setName, setBaseUrl, setPresetId, setWireProtocol, setCredentialText, setEnabledModels, setModelsText,
    setAliasDrafts, setDraftGroups, setCredentialSelection, setParameterDrafts, setDeploymentDrafts,
    setClearedDeploymentFeedback, setCapabilitiesDraft, setCompatibilityDraft } = useMemo(() => {
    function field<Key extends keyof ProviderEditorDraft>(key: Key) {
      return (update: SetStateAction<ProviderEditorDraft[Key]>) => {
        const current = liveEditorDraft.current
        const value = typeof update === 'function' ? update(current.draft[key]) : update
        if (Object.is(current.draft[key], value)) return
        const draft = { ...current.draft, [key]: value }
        liveEditorDraft.current = { ...current, draft }
        setEditorDraft(draft)
      }
    }
    return {
      setName: field('name'), setBaseUrl: field('baseUrl'), setPresetId: field('presetId'),
      setWireProtocol: field('wireProtocol'), setCredentialText: field('credentialText'),
      setEnabledModels: field('enabledModels'), setModelsText: field('modelsText'), setAliasDrafts: field('aliasDrafts'),
      setDraftGroups: field('draftGroups'), setCredentialSelection: field('credentialSelection'),
      setParameterDrafts: field('parameterDrafts'), setDeploymentDrafts: field('deploymentDrafts'),
      setClearedDeploymentFeedback: field('clearedDeploymentFeedback'), setCapabilitiesDraft: field('capabilitiesDraft'),
      setCompatibilityDraft: field('compatibilityDraft'),
    }
  }, [])
  const [credentialEditorOpen, setCredentialEditorOpen] = useState(false)
  const [modelSelection, setModelSelection] = useState<{ before: string[] | undefined } | null>(null)
  const selectingModels = modelSelection !== null
  const modelSelectionBaseline = useRef({ models: getProviderManualModels(provider), aliases: provider.modelAliases ?? [] })
  const [parameterModel, setParameterModel] = useState<string>()
  const [parameterSearch, setParameterSearch] = useState('')
  const [modelEditing, setModelEditing] = useState(false)
  const [workspaceView, setWorkspaceView] = useState<ProviderWorkspaceView>(initialView)
  const currentView = useRef(workspaceView)
  currentView.current = workspaceView
  const workspace = useRef<ComponentRef<typeof MotiView>>(null)
  const saveFocus = useRef<HTMLElement | null>(null)
  const modelReviewFocus = useRef<{ trigger: HTMLElement; targetId: string } | null>(null)
  useLayoutEffect(() => {
    const trigger = saveFocus.current
    saveFocus.current = null
    if (!trigger || workspaceView !== 'models') return
    const { activeElement, body } = trigger.ownerDocument
    if (activeElement && activeElement !== body && activeElement !== trigger) return
    const panel = workspace.current as HTMLElement | null
    panel?.querySelector<HTMLElement>('[data-testid="provider-detail-tabs-models"]')?.focus()
  }, [workspaceView])
  useLayoutEffect(() => {
    const handoff = modelReviewFocus.current
    modelReviewFocus.current = null
    if (!handoff || workspaceView !== 'models') return
    const { trigger, targetId } = handoff
    const { ownerDocument } = trigger
    const { activeElement, body } = ownerDocument
    if (activeElement && activeElement !== body && activeElement !== trigger) return
    const panel = workspace.current as HTMLElement | null
    const target = panel?.querySelector<HTMLElement>(`[data-testid="${targetId}"]`)
    if (target?.isConnected && target.ownerDocument === ownerDocument) target.focus()
  }, [selectingModels, workspaceView])
  const { modelQuery, modelSourceId, modelPage, setModelQuery, setModelSourceId, setModelPage } = useProviderModelBrowse(provider.id)
  const [selectionIssue, setSelectionIssue] = useState<string | null>(null)
  const [modelFetchFailed, setModelFetchFailed] = useState(false)
  const [modelFetchConflict, setModelFetchConflict] = useState(false)
  const [modelEvidenceOpen, setModelEvidenceOpen] = useState(false)
  const [providerIdentityOpen, setProviderIdentityOpen] = useState(false)
  const [advancedConnectionOpen, setAdvancedConnectionOpen] = useState(false)
  const [protocolChoiceIdentity, setStoredProtocolChoiceIdentity] = useState<string | null>(null)
  const liveProtocolChoiceIdentity = useRef<string | null>(null)
  const setProtocolChoiceIdentity = useCallback((identity: string | null) => {
    liveProtocolChoiceIdentity.current = identity
    setStoredProtocolChoiceIdentity(identity)
  }, [])
  const [capabilityOverridesOpen, setCapabilityOverridesOpen] = useState(false)
  const [credentialGroupsOpen, setCredentialGroupsOpen] = useState(false)
  const [readCredentialLabels, setReadCredentialLabels] = useState<{
    providerId: string
    sourceGroups: AIProvider['credentialGroups']
    primaryMask?: string
    byId: Record<string, { mask: string; safeName: string }>
  }>()
  const [storedCredentialReadState, setCredentialReadState] = useState<'idle' | 'loading' | 'ready' | 'disabled' | 'missing' | 'failed'>('idle')
  const [credentialReadRequest, setCredentialReadRequest] = useState(0)
  const [task, setTask] = useState<PanelTask>('idle')
  const syncAndTestAbortController = useRef<AbortController | null>(null)

  const hydratedGroups = draftGroups
  const readLabelsForProvider = readCredentialLabels?.providerId === provider.id ? readCredentialLabels : undefined
  const groupKeyDisplay = readLabelsForProvider && readLabelsForProvider.sourceGroups === provider.credentialGroups
    ? readLabelsForProvider.byId : undefined
  const primaryKeyMask = groupKeyDisplay ? readLabelsForProvider?.primaryMask : undefined
  // Catalog writes can replace the groups without changing any keys. The next explicit refresh verifies them again.
  const credentialReadState = workspaceView === 'models' && storedCredentialReadState === 'ready'
    && readLabelsForProvider && !groupKeyDisplay ? 'idle' : storedCredentialReadState
  const detection = useMemo(() => detectProviderPreset({ baseUrl, name, apiKey: credentialText }), [baseUrl, credentialText, name])
  const connectionIdentity = JSON.stringify([provider.id, name.trim(), baseUrl.trim()])
  const savedConnectionIdentity = JSON.stringify([provider.id, provider.name.trim(), provider.baseUrl?.trim() ?? ''])
  const selectedPreset = getProviderPreset(presetId)
  const providerConfigDraft = useMemo(() => resolveProviderConfigDraft({ provider, presetId, baseUrl, wireProtocol }), [baseUrl, presetId, provider, wireProtocol])
  const clientCompatibilityModes = useMemo(
    () => getCompatibleProviderClientCompatibilityModes({ type: selectedPreset.type, wireProtocol: providerConfigDraft.wireProtocol }),
    [selectedPreset.type, providerConfigDraft.wireProtocol],
  )
  const normalizedClientCompatibilityMode = compatibilityDraft
  const selectedClientCompatibilityMode = clientCompatibilityModes.includes(normalizedClientCompatibilityMode)
    ? normalizedClientCompatibilityMode
    : 'islemind'
  const parameterPreviewProvider = useMemo(() => applyProviderPreset({
    ...provider,
    modelDeploymentObservations: filterModelDeploymentObservations(provider.modelDeploymentObservations, model => !clearedDeploymentFeedback.includes(model)),
    name: name.trim() || provider.name, modelAliases: normalizeAliasDrafts(aliasDrafts),
    baseUrl: providerConfigDraft.baseUrl, credentialMode: providerConfigDraft.credentialMode,
    tokenPlanRegion: providerConfigDraft.tokenPlanRegion, wireProtocol: providerConfigDraft.wireProtocol,
    capabilities: capabilitiesDraft, clientCompatibilityProfile: selectedClientCompatibilityMode,
  }, presetId), [provider, name, aliasDrafts, providerConfigDraft, capabilitiesDraft, selectedClientCompatibilityMode, presetId, clearedDeploymentFeedback])
  const currentModels = useMemo(() => parseModels(modelsText), [modelsText])
  const customModels = useMemo(() => getProviderManualModels(provider), [provider])
  const allAvailableModels = useMemo(() => getPolicyAllowedProviderModels(provider, settings), [provider, settings])
  const parameterModels = useMemo(() => [...new Set([...allAvailableModels, ...currentModels])], [allAvailableModels, currentModels])
  const availableModels = useMemo(() => allAvailableModels.slice(0, API_KEY_PANEL_MODEL_SAMPLE_LIMIT), [allAvailableModels])
  const catalogModels = useMemo(() => getPolicyAllowedProviderModels({ ...provider, enabledModels: undefined }, settings), [provider, settings])
  const browsableModels = selectingModels ? catalogModels : allAvailableModels
  const selectedModelSet = useMemo(() => new Set((enabledModels ?? allAvailableModels).map(model => model.trim())), [enabledModels, allAvailableModels])
  const catalogSources = useMemo(() => groupProviderModelsBySource(provider, catalogModels), [catalogModels, provider])
  const modelSources = useMemo(() => groupProviderModelsBySource(provider, browsableModels), [browsableModels, provider])
  const scopedModels = modelSourceId === null ? browsableModels : modelSources.find(source => source.id === modelSourceId)?.models ?? browsableModels
  const displayModel = useMemo(() => createProviderModelDisplay(provider), [provider])
  const modelSearchLabels = useMemo(() => new Map(browsableModels.map(model =>
    [model, `${model} ${displayModel(model)}`.toLowerCase()])), [browsableModels, displayModel])
  const normalizedModelQuery = modelQuery.trim().toLowerCase()
  const matchingModels = useMemo(() => normalizedModelQuery
    ? scopedModels.filter(model => modelSearchLabels.get(model)?.includes(normalizedModelQuery))
    : scopedModels, [scopedModels, normalizedModelQuery, modelSearchLabels])
  const currentModelPage = Math.min(modelPage, Math.max(0, Math.ceil(matchingModels.length / PROVIDER_MODEL_PAGE_SIZE) - 1))
  const visibleModels = matchingModels.slice(currentModelPage * PROVIDER_MODEL_PAGE_SIZE, (currentModelPage + 1) * PROVIDER_MODEL_PAGE_SIZE)
  useEffect(() => {
    if (modelSourceId !== null && !catalogSources.some(source => source.id === modelSourceId)) {
      setModelSourceId(null)
      return
    }
    if (modelPage !== currentModelPage) setModelPage(currentModelPage)
  }, [modelSourceId, catalogSources, modelPage, currentModelPage, setModelSourceId, setModelPage])
  const remoteModels = useMemo(() => getRemoteModelIds(provider, catalogModels), [catalogModels, provider])
  const remoteModelGroups = useMemo(() => buildRemoteModelGroups(provider, catalogModels, t), [catalogModels, provider, t])
  const modelInventory = useMemo(() => summarizeProviderModelInventory(provider), [provider])
  const modelEmptyMessage = catalogModels.length && provider.enabledModels?.length === 0 ? 'providerSettings.noEnabledModels'
    : modelInventory.remoteModels || modelInventory.manualModels || modelInventory.aliases
      ? 'providerSettings.noAvailableModels' : 'providerSettings.addModelHint'
  const preferredModel = getPolicyPreferredProviderModel(provider, settings)
  const capabilityModel = preferredModel ?? availableModels[0] ?? currentModels[0]
  const primaryModel = preferredModel ?? availableModels[0] ?? currentModels[0] ?? t('apiKeyPanel.noModelSet')
  const groupCount = hydratedGroups.length
  const hasDraftKey = !!credentialText.trim() || hydratedGroups.some((group) => group.enabled && !!group.apiKey?.trim())
  const hasKey = hasDraftKey || hydratedGroups.some(group => group.enabled
    && (!!groupKeyDisplay?.[group.id]?.mask || credentialReadState === 'idle'))
    || (!hydratedGroups.length && !provider.credentialGroups?.length && credentialReadState === 'ready')
  const credentialEditorExpanded = credentialEditorOpen || credentialText.trim().length > 0
  const isDefault = defaultProvider === provider.id
  const capabilitySummary = useMemo(() => hideHeader ? '' : buildCapabilitySummary(provider, selectedPreset, t), [hideHeader, provider, selectedPreset, t])
  const isBusy = task !== 'idle'
  const savingConnection = task === 'saving'
  const enabledGroupCount = hydratedGroups.filter((group) => group.enabled).length
  const problemGroupCount = hydratedGroups.filter((group) => group.lastModelSyncStatus === 'bad' || (group.failureCount ?? 0) > 0).length
  const credentialGroupsExpanded = credentialGroupsOpen || problemGroupCount > 0 || hydratedGroups.length <= API_KEY_PANEL_CREDENTIAL_GROUP_INLINE_LIMIT
  const visibleCredentialGroups = credentialGroupsExpanded ? hydratedGroups : hydratedGroups.slice(0, API_KEY_PANEL_CREDENTIAL_GROUP_INLINE_LIMIT)
  const hiddenCredentialGroupCount = Math.max(0, hydratedGroups.length - visibleCredentialGroups.length)
  const checkMessageNeedsAttention = provider.lastModelSyncStatus === 'bad'
  const partialCatalog = hasPartialCredentialCatalog(provider)
  const modelSyncIssue = modelFetchConflict ? t('apiKeyPanel.modelFetchConflict') : checkMessageNeedsAttention
    ? describeProviderSyncFailure(provider, t) || t('apiKeyPanel.modelFetchFailed')
    : modelFetchFailed ? t('apiKeyPanel.modelFetchFailed') : partialCatalog ? t('apiKeyPanel.modelFetchPartial') : null
  const protocolLabel = t(`providerSettings.protocol.${wireProtocol}`)
  const providerDisplayName = resolveProviderDisplayName(provider, t('providerSettings.customProvider'))
  const selectedPresetLabel = presetId === DEFAULT_PROVIDER_PRESET_ID ? t('providerSettings.customProvider') : selectedPreset.name
  const draftSnapshot = JSON.stringify(editorDraft)
  const baseline = useRef(draftSnapshot)
  const savedEditVersion = useMemo(() => providerEditVersion(provider), [provider])
  const serverBaseline = useRef(savedEditVersion)
  const dirty = draftSnapshot !== baseline.current
  const readEditorSnapshot = useCallback(() => liveEditorDraft.current, [])
  const readEditorDirty = useCallback(() => liveEditorDraft.current.expanded
    && JSON.stringify(liveEditorDraft.current.draft) !== baseline.current, [])
  const saveLock = useRef<'saving' | 'clipboard' | 'probing' | null>(null)
  const lifetime = useSettingsLifetime()
  const providerSession = useRef({ id: provider.id })
  // Returning to the same provider must not revive work from its previous visit.
  if (providerSession.current.id !== provider.id) providerSession.current = { id: provider.id }
  const renderedProviderSession = providerSession.current
  const removalConfirmation = useRef<{ controller: AbortController; visit: typeof renderedProviderSession } | null>(null)
  const removalFocused = useRef(false)
  useFocusEffect(useCallback(() => {
    removalFocused.current = true
    return () => {
      removalFocused.current = false
      const pending = removalConfirmation.current
      if (!pending || pending.visit !== renderedProviderSession) return
      removalConfirmation.current = null
      pending.controller.abort()
      saveLock.current = null
      if (!lifetime.current?.signal.aborted) setTask('idle')
    }
  }, [renderedProviderSession]))
  function setEditorBaseline(next: AIProvider) {
    const draft = createProviderEditorDraft(next)
    baseline.current = JSON.stringify(draft)
    serverBaseline.current = providerEditVersion(next)
    return draft
  }
  function resetEditor(next = provider) {
    const draft = setEditorBaseline(next)
    liveEditorDraft.current = { ...liveEditorDraft.current, draft }
    setEditorDraft(draft)
    setProtocolChoiceIdentity(null)
    setModelSelection(selection => selection && { before: next.enabledModels })
    modelSelectionBaseline.current = { models: getProviderManualModels(next), aliases: next.modelAliases ?? [] }
  }
  const requestEditorDiscard = useSettingsDraft(expanded && dirty, task !== 'idle', () => resetEditor(),
    JSON.stringify([provider.id, expanded, draftSnapshot]), readEditorSnapshot, readEditorDirty)
  const detectedPreset = getProviderPreset(detection.presetId)
  const detectedPresetLabel = detection.presetId === DEFAULT_PROVIDER_PRESET_ID ? t('providerSettings.customProvider') : detectedPreset.name
  const showPresetSuggestion = connectionIdentity !== savedConnectionIdentity && connectionIdentity !== protocolChoiceIdentity
    && detection.confidence !== 'low' && (detection.presetId !== presetId || (detection.wireProtocol && detection.wireProtocol !== wireProtocol))
  const liveDetectionAction = useRef({ showPresetSuggestion, isBusy, isActivationRunning })
  liveDetectionAction.current = { showPresetSuggestion, isBusy, isActivationRunning }
  const currentProtocolLabel = providerConfigDraft.isProtocolSelectable ? `${selectedPresetLabel} · ${protocolLabel}` : selectedPresetLabel
  useEffect(() => {
    // A saved edit skipped while the draft was dirty still applies once the draft is reverted.
    if (dirty || task === 'saving' || serverBaseline.current === savedEditVersion) return
    resetEditor(provider)
    setModelEditing(false)
    setModelEvidenceOpen(false)
    setProviderIdentityOpen(false)
    setCapabilityOverridesOpen(false)
    setCredentialGroupsOpen(false)
  }, [dirty, savedEditVersion, task])

  useEffect(() => { setWorkspaceView(initialView) }, [initialView, provider.id])
  useEffect(() => { setModelFetchFailed(false); setModelFetchConflict(false); setParameterModel(undefined); setParameterSearch(''); setAdvancedConnectionOpen(false) }, [provider.id])

  useEffect(() => () => {
    syncAndTestAbortController.current?.abort()
    syncAndTestAbortController.current = null
  }, [provider.id])

  useEffect(() => {
    if (controlledExpanded !== undefined) return
    setLocalExpanded(initiallyExpanded)
  }, [controlledExpanded, initiallyExpanded, provider.id])

  useEffect(() => {
    setReadCredentialLabels(undefined)
    setCredentialReadState('idle')
  }, [provider.id])

  useEffect(() => {
    if (!expanded) {
      setCredentialReadState(state => state === 'loading' ? 'idle' : state)
      return
    }
    const controller = new AbortController()
    const unsubscribe = subscribeProviderCredentialChanges(provider.id, () => {
      controller.abort()
      setReadCredentialLabels(undefined)
      setCredentialReadState('idle')
      setCredentialReadRequest(value => value + 1)
    })
    const cleanup = () => { controller.abort(); unsubscribe() }
    if (workspaceView !== 'connection') {
      setCredentialReadState(state => state === 'loading' ? 'idle' : state)
      return cleanup
    }
    setReadCredentialLabels(undefined)
    setCredentialReadState('loading')
    void hydrateProviderKey(provider.id, { signal: controller.signal }).then((keyed) => {
      if (controller.signal.aborted) return
      const byId = Object.fromEntries((keyed?.credentialGroups ?? []).map((group) => {
        const mask = maskSecret(group.apiKey ?? '')
        return [group.id, { mask, safeName: credentialDisplayNameForActions(group, mask) }]
      }))
      setReadCredentialLabels({ providerId: provider.id, sourceGroups: provider.credentialGroups, byId,
        primaryMask: provider.credentialGroups?.length ? undefined : maskSecret(keyed?.apiKey ?? '') })
      const hasEnabledKey = keyed?.credentialGroups?.length
        ? keyed.credentialGroups.some(group => group.enabled && group.apiKey?.trim()) : !!keyed?.apiKey.trim()
      const hasStoredKey = keyed?.credentialGroups?.length
        ? keyed.credentialGroups.some(group => group.apiKey?.trim()) : !!keyed?.apiKey.trim()
      setCredentialReadState(hasEnabledKey ? 'ready' : hasStoredKey ? 'disabled' : 'missing')
    }).catch(() => {
      if (!controller.signal.aborted) setCredentialReadState('failed')
    })
    return cleanup
  }, [expanded, workspaceView, hydrateProviderKey, provider.id, provider.credentialGroups, credentialReadRequest])

  function assertCurrentDraft(expectedVersion: string, expectedDraft: ProviderEditorDraft = editorDraft): AIProvider {
    const current = useSettingsStore.getState().providers.find(item => item.id === provider.id)
    if (!current || providerEditVersion(current) !== expectedVersion
      || providerSession.current !== renderedProviderSession
      || liveEditorDraft.current.providerId !== provider.id || liveEditorDraft.current.draft !== expectedDraft) {
      throw new ProviderConfigurationConflictError()
    }
    return current
  }

  async function save(showNotice = true, beforeCloseModelReview?: () => void): Promise<boolean> {
    const signal = lifetime.current?.signal
    const isCurrent = () => !signal?.aborted && providerSession.current === renderedProviderSession
    if (!isCurrent() || saveLock.current) return false
    const expectedVersion = serverBaseline.current
    const latest = useSettingsStore.getState().providers.find(item => item.id === provider.id)
    if (!latest || expectedVersion !== providerEditVersion(latest)) {
      dialog.toast({ title: t('settingsWorkspace.conflict'), tone: 'amber', replaceKey: configurationFeedbackKey })
      return false
    }
    Keyboard.dismiss()
    saveLock.current = 'saving'
    setTask('saving')
    try {
    const savingDraft = liveEditorDraft.current.draft
    const { name, baseUrl, presetId, wireProtocol, enabledModels, modelsText, aliasDrafts, draftGroups,
      credentialSelection, credentialText, parameterDrafts, deploymentDrafts, clearedDeploymentFeedback,
      capabilitiesDraft, compatibilityDraft } = savingDraft
    const providerConfigDraft = resolveProviderConfigDraft({ provider: latest, presetId, baseUrl, wireProtocol })
    const clientCompatibilityModes = getCompatibleProviderClientCompatibilityModes({
      type: getProviderPreset(presetId).type, wireProtocol: providerConfigDraft.wireProtocol,
    })
    const normalizedClientCompatibilityMode = compatibilityDraft
    const currentModels = parseModels(modelsText)
    const selectionBaseline = modelSelectionBaseline.current
    const pastedGroups = createIncomingGroups(draftGroups.length, credentialText, t)
    if (credentialText.trim() && !pastedGroups.length) {
      setSelectionIssue(t('apiKeyPanel.invalidTokenInput'))
      setWorkspaceView('connection')
      return false
    }
    setSelectionIssue(null)
    let modelParameterOverrides: AIProvider['modelParameterOverrides']
    let modelDeploymentOverrides: AIProvider['modelDeploymentOverrides']
    try { modelParameterOverrides = parseModelParameterDrafts(parameterDrafts) } catch {
      setSelectionIssue(t('usage.parameterInvalid'))
      setWorkspaceView('advanced')
      return false
    }
    try { modelDeploymentOverrides = parseModelDeploymentDrafts(deploymentDrafts) } catch {
      setSelectionIssue(t('modelDeployment.invalid'))
      setWorkspaceView('advanced')
      return false
    }
    const savedGroupIds = new Set(latest.credentialGroups?.map(group => group.id))
    let resolvedDraftGroups = draftGroups
    let resolvedCredentialSelection = credentialSelection
    let incomingGroups = pastedGroups
    let keyed: AIProvider | null | undefined
    const hasImportedGroups = draftGroups.some(group => !savedGroupIds.has(group.id))
    if ((pastedGroups.length || hasImportedGroups) && draftGroups.some(group => !group.apiKey?.trim())) {
      keyed = await hydrateProviderKey(provider.id, { signal })
      if (!isCurrent()) return false
      if (!keyed) throw new Error('Stored provider credentials are unavailable')
      const storedKeys = new Map(keyed.credentialGroups?.map(group => [group.id, group.apiKey?.trim()]))
      const existingIdsByKey = new Map<string, string>()
      for (const group of draftGroups) {
        if (!savedGroupIds.has(group.id)) continue
        const key = group.apiKey?.trim() || storedKeys.get(group.id)
        if (key && !existingIdsByKey.has(key)) existingIdsByKey.set(key, group.id)
      }
      resolvedDraftGroups = draftGroups.filter(group => {
        if (savedGroupIds.has(group.id)) return true
        const key = group.apiKey?.trim()
        if (!key) return true
        const existingId = existingIdsByKey.get(key)
        if (!existingId) { existingIdsByKey.set(key, group.id); return true }
        if (credentialSelection.preferredGroupId === group.id)
          resolvedCredentialSelection = { ...credentialSelection, preferredGroupId: existingId }
        return false
      })
      incomingGroups = pastedGroups.filter(group => !existingIdsByKey.has(group.apiKey?.trim() ?? ''))
    }
    const credentialGroups = mergeGroups(resolvedDraftGroups, incomingGroups, t)
    const models = currentModels
    const modelAliases = normalizeAliasDrafts(aliasDrafts)
    const applied = applyProviderPreset({
      ...latest,
      name: name.trim() || latest.name,
      baseUrl: providerConfigDraft.baseUrl,
      credentialMode: providerConfigDraft.credentialMode,
      tokenPlanRegion: providerConfigDraft.tokenPlanRegion,
      wireProtocol: providerConfigDraft.wireProtocol,
      clientCompatibilityProfile: clientCompatibilityModes.includes(normalizedClientCompatibilityMode)
        ? normalizedClientCompatibilityMode
        : 'islemind',
      credentialGroups,
      credentialSelection: resolvedCredentialSelection,
      models: latest.modelCatalogKnown === true || latest.lastModelSyncStatus === 'ok' ? latest.models : models,
      enabledModels: enabledModels === undefined ? undefined : [...new Set([...enabledModels,
        ...models.filter(model => !selectionBaseline.models.includes(model)),
        ...modelAliases.filter(alias => !selectionBaseline.aliases.some(saved => saved.alias === alias.alias)).map(alias => alias.alias)])],
      manualModels: models,
      modelAliases,
      modelParameterOverrides,
      modelDeploymentOverrides,
      capabilities: capabilitiesDraft,
      enabled: latest.enabled,
      detectionStatus: latest.detectionStatus ?? 'detected',
    }, presetId)
    const targetOrigin = connectionOrigin(applied)
    if (targetOrigin && targetOrigin !== connectionOrigin(latest)) {
      keyed ??= await hydrateProviderKey(provider.id, { signal })
      if (!isCurrent()) return false
      assertCurrentDraft(expectedVersion, savingDraft)
      if (!keyed) throw new Error('Stored provider credentials are unavailable')
      const keepsPrimary = !!keyed.apiKey.trim() && (keyed.apiKeySource?.kind === 'primary' || !latest.credentialGroups?.length)
      const storedKeys = new Map(keyed.credentialGroups?.map(group => [group.id, group.apiKey?.trim()]))
      const keepsGroup = credentialGroups.some(group => {
        const key = storedKeys.get(group.id)
        return !!key && (!group.apiKey?.trim() || group.apiKey.trim() === key)
      })
      // Saving changes the destination of retained keys, including paused ones.
      if ((keepsPrimary || keepsGroup) && !await dialog.confirm({
        title: t('apiKeyPanel.confirmOriginChange'), message: t('apiKeyPanel.confirmOriginChangeMessage', { origin: targetOrigin }),
        confirmLabel: t('common.save'), cancelLabel: t('common.cancel'), tone: 'amber', signal,
      })) return false
      if (!isCurrent()) return false
    }
    assertCurrentDraft(expectedVersion, savingDraft)
    await updateProvider(provider.id, {
      ...applied,
      lastTestStatus: 'idle',
      lastTestModel: undefined,
      lastTestMessage: undefined,
      lastTestCode: undefined,
      lastModelTestCapabilityChecks: undefined,
    }, { expectedProvider: latest, signal, preserveCredentialHealth: true,
      ...(clearedDeploymentFeedback.length ? { clearDeploymentFeedbackModels: clearedDeploymentFeedback } : {}) })
    if (!isCurrent()) return false
    // Retrying a failed durable write must not be mistaken for an external edit.
    const committedVersion = providerEditVersion(useSettingsStore.getState().providers.find(item => item.id === provider.id) ?? applied)
    serverBaseline.current = committedVersion
    await useSettingsStore.getState().flushProviderPersistence()
    if (!isCurrent()) return false
    resetEditor(assertCurrentDraft(committedVersion, savingDraft))
    setModelEditing(false)
    beforeCloseModelReview?.()
    setModelSelection(null)
    if (showNotice) {
      const message = pastedGroups.length ? t('apiKeyPanel.savedGroups', { count: credentialGroups.length }) : t('apiKeyPanel.savedConfig')
      dialog.toast({ title: t('apiKeyPanel.providerSaved', { name: resolveProviderDisplayName(applied, t('providerSettings.customProvider')) }), message, tone: 'mint', replaceKey: configurationFeedbackKey })
    }
    return true
    } catch (error) {
      if (isCurrent()) dialog.toast({ title: t(error instanceof ProviderConfigurationConflictError ? 'settingsWorkspace.conflict' : 'settingsWorkspace.saveFailed'), tone: 'danger', replaceKey: configurationFeedbackKey })
      return false
    } finally { saveLock.current = null; if (!signal?.aborted) setTask('idle') }
  }

  async function selectClientCompatibilityMode(mode: ProviderClientCompatibilityMode) {
    if (mode === selectedClientCompatibilityMode) return
    setCompatibilityDraft(mode)
  }

  async function applyLocalProviderChange(updates: Partial<AIProvider>, success?: { title: string; message?: string; tone: 'mint' }, expectedProvider = provider): Promise<void> {
    const signal = lifetime.current?.signal
    const isCurrent = () => !signal?.aborted && providerSession.current === renderedProviderSession
    if (!isCurrent() || saveLock.current || isBusy || isActivationRunning) return
    const expected = snapshotProviderConfiguration({ ...expectedProvider, ...updates })
    saveLock.current = 'saving'
    setTask('saving')
    try {
      await updateProvider(provider.id, updates, { expectedProvider, signal })
      await useSettingsStore.getState().flushProviderPersistence()
      if (!isCurrent()) return
      assertProviderSelectionConfiguration(useSettingsStore.getState().providers.find(item => item.id === provider.id), expected)
      if (success) dialog.toast({ ...success, replaceKey: configurationFeedbackKey })
    } catch (error) {
      if (isCurrent()) dialog.toast({ title: t(error instanceof ProviderConfigurationConflictError ? 'settingsWorkspace.conflict' : 'settingsWorkspace.saveFailed'), tone: 'danger', replaceKey: configurationFeedbackKey })
    } finally {
      saveLock.current = null
      if (!signal?.aborted) setTask('idle')
    }
  }

  async function savePendingTokens() {
    if (!credentialText.trim()) {
      dialog.toast({ title: t('apiKeyPanel.noTokenAdded'), message: t('apiKeyPanel.enterTokensFirst'), tone: 'amber' })
      return
    }
    await save()
  }

  function applyProviderImportDraftText(text: string, source: 'clipboard' | 'manual', acceptedDraft: ProviderEditorDraft = liveEditorDraft.current.draft): boolean {
    const { name, wireProtocol, draftGroups, modelsText, aliasDrafts } = acceptedDraft
    const draft = parseProviderImportDraft(text, { requireConnection: source === 'manual', preferredWireProtocol: wireProtocol })
    if (!draft) return false
    if (draft.baseUrl) {
      const nextDraft = resolveProviderConfigDraft({ provider: draft.provider, presetId: draft.presetId, baseUrl: draft.baseUrl, wireProtocol: draft.wireProtocol })
      setPresetId(draft.presetId)
      setWireProtocol(draft.wireProtocol)
      setBaseUrl(nextDraft.baseUrl)
      setProtocolChoiceIdentity(JSON.stringify([provider.id, name.trim(), nextDraft.baseUrl.trim()]))
    }
    const importedGroups = draft.provider.credentialGroups ?? []
    const merged = mergeGroups(draftGroups, importedGroups, t)
    setDraftGroups(merged)
    if (draft.provider.credentialSelection) {
      const preferred = draft.provider.credentialGroups?.find(group => group.id === draft.provider.credentialSelection?.preferredGroupId)
      setCredentialSelection({ strategy: draft.provider.credentialSelection.strategy,
        preferredGroupId: preferred ? merged.find(group => group.apiKey?.trim() === preferred.apiKey?.trim())?.id : undefined })
    }
    let nextModelsText = draft.modelText || modelsText
    const hasModelOwnership = draft.provider.manualModels !== undefined
      || draft.provider.modelCatalogKnown === true || !!draft.provider.invalidatedCatalogModels?.length
      || importedGroups.some(group => group.availableModels !== undefined || group.modelCatalogKnown || group.invalidatedCatalogModels?.length)
    if (hasModelOwnership) {
      // A duplicate import may keep the saved key's catalog. Never promote a discarded catalog to manual models.
      const importedManual = resolveImportedProviderManualModels(draft.provider, {
        credentialGroups: draftGroups, invalidatedCatalogModels: provider.invalidatedCatalogModels,
      })
      const existingManual = new Set(parseModels(modelsText))
      nextModelsText = [modelsText, ...importedManual.filter(model => !existingManual.has(model))].filter(Boolean).join('\n')
    }
    const importedSelection = draft.provider.enabledModels
    if (importedSelection !== undefined) {
      setEnabledModels(importedSelection)
      setModelSelection(selection => selection && { before: importedSelection })
      // An explicit import selects this draft; only subsequent manual additions auto-enable.
      modelSelectionBaseline.current = {
        models: [...new Set([...getProviderManualModels(provider), ...parseModels(nextModelsText)])],
        aliases: [...(provider.modelAliases ?? []), ...normalizeAliasDrafts(aliasDrafts)],
      }
    }
    if (!hasModelOwnership) setCredentialText('')
    setModelsText(nextModelsText)
    const messageKey = source === 'clipboard' && draft.count > 1 ? 'providerSettings.importAppliedFirst' : 'providerSettings.importDetected'
    dialog.toast({
      title: t('providerSettings.clipboardDetected'),
      message: t(messageKey, { count: draft.count }),
      tone: 'mint',
    })
    return true
  }

  function handleNameText(value: string) {
    if (saveLock.current !== 'saving') setName(value)
  }

  function handleBaseUrlText(value: string) {
    // Reject input queued before the native fields reflect the save lock.
    if (saveLock.current === 'saving') return
    if (looksLikeProviderImportConnectionText(value) && applyProviderImportDraftText(value, 'manual')) return
    setBaseUrl(value)
    // Editing an existing address preserves its selected protocol; detection and protocol controls are explicit.
  }

  function handleCredentialText(value: string) {
    if (looksLikeProviderImportConnectionText(value) && applyProviderImportDraftText(value, 'manual')) return
    setCredentialText(value)
  }

  async function readProviderClipboard() {
    const signal = lifetime.current?.signal
    const isCurrent = () => !signal?.aborted && providerSession.current === renderedProviderSession
    if (!isCurrent() || isBusy || saveLock.current) return
    const clipboardDraft = liveEditorDraft.current.draft
    saveLock.current = 'clipboard'
    setTask('clipboard')
    dialog.toast({
      title: t('providerSettings.clipboardPermissionRequest'),
      message: t('providerSettings.clipboardPermissionMessage'),
      tone: 'mint',
      durationMs: 1400,
    })
    try {
      const hasText = await Clipboard.hasStringAsync()
      if (!isCurrent()) return
      if (!hasText) {
        dialog.toast({ title: t('providerSettings.clipboardEmpty'), tone: 'amber' })
        return
      }
      const text = await Clipboard.getStringAsync()
      if (!isCurrent()) return
      if (liveEditorDraft.current.draft !== clipboardDraft) {
        dialog.toast({ title: t('settingsWorkspace.conflict'), tone: 'amber' })
        return
      }
      if (!text.trim()) {
        dialog.toast({ title: t('providerSettings.clipboardEmpty'), tone: 'amber' })
        return
      }
      if (!applyProviderImportDraftText(text, 'clipboard', clipboardDraft)) {
        dialog.toast({ title: t('providerSettings.clipboardRead'), message: t('providerSettings.clipboardNoConfig'), tone: 'amber' })
      }
    } catch (error) {
      if (isCurrent()) dialog.toast({
        title: t('providerSettings.clipboardReadFailed'),
        message: clipboardReadFailureMessage(error, t),
        tone: 'amber',
      })
    } finally {
      saveLock.current = null
      if (!signal?.aborted) setTask('idle')
    }
  }

  function updateDraftGroup(groupId: string, updates: Partial<ProviderCredentialGroup>) {
    setDraftGroups((groups) => groups.map((group) => group.id === groupId ? { ...group, ...updates } : group))
    if (updates.enabled !== undefined) {
      const group = draftGroups.find((item) => item.id === groupId)
      dialog.toast({ title: t('settingsWorkspace.unsaved'), message: group?.label ?? providerDisplayName, tone: 'mint' })
    }
  }

  function deleteDraftGroup(groupId: string, event: GestureResponderEvent) {
    if (Platform.OS === 'web') {
      // RN Web can deliver keyboard activation from the document instead of the button.
      const targets = [event?.currentTarget, event?.target] as unknown as (HTMLElement | undefined)[]
      const trigger = targets.find(node => node && node.ownerDocument?.activeElement === node)
      if (trigger) {
        const panel = workspace.current as HTMLElement | null
        const add = panel?.querySelector<HTMLElement>('[data-testid="provider-add-tokens"]')
        if (add?.isConnected && add.ownerDocument === trigger.ownerDocument) add.focus()
      }
    }
    const group = draftGroups.find((item) => item.id === groupId)
    setDraftGroups((groups) => groups.filter((item) => item.id !== groupId))
    setCredentialSelection((current) => current.preferredGroupId === groupId ? { strategy: current.strategy } : current)
    // Credential removal is part of the local form until Save.
    dialog.toast({ title: t('settingsWorkspace.unsaved'), message: group?.label ?? providerDisplayName, tone: 'amber' })
  }

  async function acceptDetection() {
    const current = liveDetectionAction.current
    if (lifetime.current?.signal.aborted || providerSession.current !== renderedProviderSession
      || liveEditorDraft.current.draft !== editorDraft || liveProtocolChoiceIdentity.current === connectionIdentity
      || !current.showPresetSuggestion || current.isBusy || saveLock.current || current.isActivationRunning) return
    const preset = getProviderPreset(detection.presetId)
    applyPresetDraft(detection.presetId, detection.wireProtocol ?? inferProviderWireProtocolFromBaseUrl(baseUrl))
    const presetLabel = detection.presetId === DEFAULT_PROVIDER_PRESET_ID ? t('providerSettings.customProvider') : preset.name
    dialog.toast({ title: t('apiKeyPanel.detectionApplied'), message: `${providerDisplayName} · ${presetLabel}`, tone: 'mint' })
  }

  async function probeDetection() {
    const signal = lifetime.current?.signal
    const isCurrent = () => !signal?.aborted && providerSession.current === renderedProviderSession
    const current = liveDetectionAction.current
    if (!isCurrent() || current.isBusy || saveLock.current || syncAndTestAbortController.current || current.isActivationRunning) return
    saveLock.current = 'probing'
    setTask('probing')
    const expectedVersion = serverBaseline.current
    const probingDraft = liveEditorDraft.current.draft
    try {
      const { baseUrl, name } = probingDraft
      const current = assertCurrentDraft(expectedVersion, probingDraft)
      const targetOrigin = providerSettingsEndpointOrigin({ baseUrl })
      const canReuseSavedKey = !!targetOrigin && targetOrigin === connectionOrigin(current)
      const apiKey = await getProbeApiKey(canReuseSavedKey, current, probingDraft, signal)
      if (!isCurrent()) return
      assertCurrentDraft(expectedVersion, probingDraft)
      if (!apiKey?.trim()) {
        dialog.notice({ title: t('apiKeyPanel.interfaceProbeDone'), tone: 'amber',
          message: targetOrigin && !canReuseSavedKey ? t('apiKeyPanel.probeNewOriginKey', { origin: targetOrigin }) : t('apiKeyPanel.probeKeyUnavailable') })
        return
      }
      dialog.toast({ title: t('apiKeyPanel.interfaceProbeStarted'), message: providerDisplayName, tone: 'mint' })
      const result = await probeProviderPreset({ baseUrl, name, apiKey }, { signal })
      if (!isCurrent()) return
      assertCurrentDraft(expectedVersion, probingDraft)
      if (!result.ok) {
        dialog.notice({ title: t('apiKeyPanel.interfaceProbeDone'), message: result.reason, tone: 'amber' })
        return
      }
      applyPresetDraft(result.presetId, result.wireProtocol ?? inferProviderWireProtocolFromBaseUrl(baseUrl), result.baseUrl ?? baseUrl)
      const presetLabel = result.presetId === DEFAULT_PROVIDER_PRESET_ID ? t('providerSettings.customProvider') : getProviderPreset(result.presetId).name
      dialog.toast({ title: t('apiKeyPanel.interfaceProbeDone'), message: `${providerDisplayName} · ${presetLabel}`, tone: 'mint' })
    } catch (error) {
      if (isCurrent() && !isProviderOperationAbort(error)) {
        dialog.notice({ title: t(error instanceof ProviderConfigurationConflictError ? 'settingsWorkspace.conflict' : 'apiKeyPanel.interfaceProbeDone'),
          message: error instanceof ProviderConfigurationConflictError ? undefined : t('settingsSubsystem.loadFailed'), tone: 'danger' })
      }
    } finally {
      saveLock.current = null
      if (!signal?.aborted) setTask('idle')
    }
  }

  async function syncAndTest(event?: GestureResponderEvent) {
    const signal = lifetime.current?.signal
    if (signal?.aborted || isBusy || saveLock.current || syncAndTestAbortController.current) return
    const focus = prepareModelReviewFocus(event, MODEL_REVIEW_HEADING)
    const abortController = new AbortController()
    syncAndTestAbortController.current = abortController
    setModelFetchFailed(false)
    setModelFetchConflict(false)
    setTask('syncing')
    try {
      if (!await save(false)) return
      if (abortController.signal.aborted) return
      setTask('syncing')
      const current = useSettingsStore.getState().providers.find((item) => item.id === provider.id) ?? provider
      const savedDraft = liveEditorDraft.current.draft
      let published: AIProvider | undefined
      const result = await syncAndTestProvider(current, {
        readProviderConfiguration: providerId => useSettingsStore.getState().providers.find(item => item.id === providerId),
        updateProvider: async (providerId, updates, options) => {
          await useSettingsStore.getState().updateProvider(providerId, updates, options)
          published = useSettingsStore.getState().providers.find(item => item.id === providerId)
        },
        hydrateProviderKey: (providerId, options) => useSettingsStore.getState().hydrateProviderKey(providerId, { signal: options?.signal }),
        updateProviderCredentialGroupHealth: (providerId, groupId, ok, options) => useSettingsStore.getState().updateProviderCredentialGroupHealth(providerId, groupId, ok, options),
      }, {
        enable: provider.enabled,
        testModels: false,
        accessSettings: settings,
        signal: abortController.signal,
      })
      if (abortController.signal.aborted || syncAndTestAbortController.current !== abortController) return
      const state = useSettingsStore.getState()
      const latest = state.providers.find((item) => item.id === provider.id)
      const draft = liveEditorDraft.current.draft
      const edited = JSON.stringify(draft) !== baseline.current
      if (latest && !edited) resetEditor(latest)
      else if (latest && published && (latest === published || providerEditVersion(latest) === providerEditVersion(published))
        && draft.draftGroups === savedDraft.draftGroups && draft.enabledModels === savedDraft.enabledModels
        && draft.capabilitiesDraft === savedDraft.capabilitiesDraft) {
        // Keep newer input, accepting only this request's catalog changes in untouched fields.
        const refreshedDraft = setEditorBaseline(latest)
        setDraftGroups(refreshedDraft.draftGroups)
        setEnabledModels(refreshedDraft.enabledModels)
        setCapabilitiesDraft(refreshedDraft.capabilitiesDraft)
      }
      const refreshed = latest ?? current
      const reviewCount = result.synced ? getPolicyAllowedProviderModels({ ...refreshed, enabledModels: undefined }, state.settings).length : 0
      if (result.synced && !edited && currentView.current === 'models') {
        if (reviewCount > 0) {
          focus?.queue()
          setModelSelection({ before: refreshed.enabledModels })
        }
        setModelQuery('')
        setModelSourceId(null)
        setModelPage(0)
      }
      const partial = result.synced && hasPartialCredentialCatalog(refreshed)
      const complete = result.synced && !partial
      // Fetching a catalog can succeed while this connection remains disabled.
      // Activation readiness must not turn that success into a warning.
      setModelFetchFailed(!result.synced)
      dialog.toast({
        replaceKey: `provider-model-discovery:${provider.id}`,
        title: t(complete ? 'apiKeyPanel.fetchAndTestDone' : 'apiKeyPanel.fetchAndTestNeedsCheck'),
        message: partial ? t('apiKeyPanel.modelFetchPartial') : complete
          ? t('apiKeyPanel.modelCount', { count: reviewCount }) : providerDisplayName,
        tone: complete ? 'mint' : 'amber',
      })
    } catch (error) {
      if (!isProviderOperationAbort(error)) {
        const conflict = error instanceof ProviderConfigurationConflictError
        setModelFetchFailed(!conflict)
        setModelFetchConflict(conflict)
      }
    } finally {
      focus?.stop()
      if (syncAndTestAbortController.current === abortController) {
        syncAndTestAbortController.current = null
        setTask('idle')
      }
    }
  }

  async function toggleProviderEnabled() {
    const signal = lifetime.current?.signal
    const isCurrent = () => !signal?.aborted && providerSession.current === renderedProviderSession
    if (!isCurrent() || isBusy || saveLock.current || isActivationRunning) return
    const enabled = !provider.enabled
    if (!enabled) {
      await applyLocalProviderChange({ enabled }, { title: t('apiKeyPanel.providerDisabled', { name: providerDisplayName }), tone: 'mint' })
      return
    }
    if (!await save(false)) return
    if (!isCurrent()) return
    const savedProvider = useSettingsStore.getState().providers.find(item => item.id === provider.id)
    if (!savedProvider || serverBaseline.current !== providerEditVersion(savedProvider)) {
      dialog.toast({ title: t('settingsWorkspace.conflict'), tone: 'danger', replaceKey: configurationFeedbackKey })
      return
    }
    await applyLocalProviderChange({ enabled: true }, { title: t('providerSettings.configurationSaved'), tone: 'mint' }, savedProvider)
  }

  async function useModel(model: string) {
    const signal = lifetime.current?.signal
    const isCurrent = () => !signal?.aborted && providerSession.current === renderedProviderSession
    if (!isCurrent() || isBusy || saveLock.current) return
    if (JSON.stringify(liveEditorDraft.current.draft) !== baseline.current && !await save(false)) return
    if (!isCurrent()) return
    setTask('saving')
    saveLock.current = 'saving'
    setSelectionIssue(null)
    try {
      const store = useSettingsStore.getState()
      const preference = JSON.stringify([store.settings.defaultProvider, store.settings.lastPreferredModel])
      const checkPreference = () => {
        if (JSON.stringify([useSettingsStore.getState().settings.defaultProvider, useSettingsStore.getState().settings.lastPreferredModel]) !== preference) {
          throw new ProviderConfigurationConflictError()
        }
      }
      const current = store.providers.find(item => item.id === provider.id)
      if (!current || !getPolicyAllowedProviderModels(current, store.settings).includes(model)) {
        setSelectionIssue(t('chat.modelNotInProvider', { model, provider: providerDisplayName }))
        return
      }
      const expected = snapshotProviderConfiguration(current)
      const checkConnection = (enabled: boolean) => {
        const latest = useSettingsStore.getState()
        const configured = latest.providers.find(item => item.id === provider.id)
        assertProviderSelectionConfiguration(configured, { ...expected, enabled })
        if (!configured || !getPolicyAllowedProviderModels(configured, latest.settings).includes(model)) {
          throw new ProviderConfigurationConflictError()
        }
      }
      const keyed = await store.hydrateProviderKey(provider.id, { signal })
      if (!isCurrent()) return
      checkPreference()
      checkConnection(expected.enabled)
      const credential = keyed ? chooseCredentialForModel(keyed, model).apiKey : ''
      const issue = keyed && getProviderConfigIssue(keyed, credential)
      if (!credential || issue) {
        const storedGroups = keyed?.credentialGroups?.filter(group => group.apiKey?.trim())
        const missingKeyLabel = storedGroups?.some(group => group.enabled) ? 'apiKeyPanel.modelKeyUnavailable'
          : storedGroups?.length ? 'settingsSubsystem.connectionKeysDisabled' : 'chat.providerMissingKey'
        setSelectionIssue(!credential ? t(missingKeyLabel) : t(issue!.messageKey ?? issue!.message))
        setWorkspaceView('connection')
        return
      }
      // Choosing a model only changes local preferences. It never probes a
      // credential, dispatches work or rewrites an existing conversation.
      await store.updateProvider(provider.id, { enabled: true }, { expectedProvider: expected, signal, preserveCredentialHealth: true })
      await store.flushProviderPersistence()
      if (!isCurrent()) return
      checkPreference()
      checkConnection(true)
      await store.updateSettings({
        defaultProvider: provider.id,
        lastPreferredModel: { schema: 'islemind.global-model-preference.v1', providerId: provider.id, model },
      })
      if (!isCurrent()) return
      checkConnection(true)
      const finalPreference = useSettingsStore.getState().settings
      if (finalPreference.defaultProvider !== provider.id || finalPreference.lastPreferredModel?.providerId !== provider.id
        || finalPreference.lastPreferredModel?.model !== model) throw new ProviderConfigurationConflictError()
      dialog.toast({ title: t('providerSettings.modelSelected'), message: model, tone: 'mint', replaceKey: configurationFeedbackKey })
      onUse?.()
    } catch (error) {
      if (isCurrent()) {
        const key = error instanceof ProviderConfigurationConflictError ? 'settingsWorkspace.conflict' : 'settingsWorkspace.saveFailed'
        setSelectionIssue(t(key))
        dialog.toast({ title: t(key), tone: 'danger', replaceKey: configurationFeedbackKey })
      }
    } finally { saveLock.current = null; if (!signal?.aborted) setTask('idle') }
  }

  function setDefaultProvider() {
    updateSettings({ defaultProvider: provider.id })
    dialog.toast({ title: t('apiKeyPanel.defaultUpdated'), message: providerDisplayName, tone: 'mint' })
  }

  async function confirmRemoveProvider() {
    const signal = lifetime.current?.signal
    const isCurrent = () => !signal?.aborted && providerSession.current === renderedProviderSession
    if (!isCurrent() || !removalFocused.current || saveLock.current || isBusy || isActivationRunning) return
    const expectedProvider = snapshotProviderConfiguration(provider)
    const confirmation = new AbortController()
    const pendingConfirmation = { controller: confirmation, visit: renderedProviderSession }
    removalConfirmation.current = pendingConfirmation
    let running = false
    saveLock.current = 'saving'
    setTask('saving')
    try {
    const confirmed = await dialog.confirm({
      title: t('apiKeyPanel.deleteProviderTitle'),
      message: t('apiKeyPanel.deleteProviderMessage', { name: providerDisplayName }),
      confirmLabel: t('common.delete'),
      cancelLabel: t('common.cancel'),
      tone: 'danger',
      signal: confirmation.signal,
    }).catch(() => false)
    if (!confirmed || !isCurrent() || confirmation.signal.aborted || removalConfirmation.current !== pendingConfirmation) return
    // Once admitted, the write owns the lock until persistence settles across focus changes.
    removalConfirmation.current = null
    running = true
    await removeProvider(provider.id, { expectedProvider, signal })
    await useSettingsStore.getState().flushProviderPersistence()
    await flushPersistedSettings()
    if (!isCurrent()) return
    dialog.toast({ title: t('apiKeyPanel.providerDeleted'), message: providerDisplayName, tone: 'mint' })
    } catch (error) {
      if (isCurrent() && !confirmation.signal.aborted) dialog.toast({ title: t(error instanceof ProviderConfigurationConflictError ? 'settingsWorkspace.conflict' : 'settingsWorkspace.saveFailed'), tone: 'danger' })
    } finally {
      if (running || removalConfirmation.current === pendingConfirmation) {
        removalConfirmation.current = null
        saveLock.current = null
        if (!signal?.aborted) setTask('idle')
      }
    }
  }

  function selectModels(models: string[], selected: boolean) {
    setEnabledModels(current => {
      if (current === undefined && selected) return current
      const matchingIds = new Set(models.map(model => model.trim()))
      // Global access rules hide models without changing the connection's selection.
      const next = new Set((current ?? getPolicyAllowedProviderModels(provider)).filter(model => !matchingIds.has(model.trim())))
      if (selected) for (const model of models) next.add(model)
      return [...next]
    })
  }

  function prepareModelReviewFocus(event: GestureResponderEvent | undefined, targetId: string) {
    const press = (event?.nativeEvent ?? event) as unknown as PointerEvent | undefined
    const keyboard = press?.type === 'keyup' || (press?.type === 'click' && press.detail === 0 && !press.pointerType)
    const trigger = keyboard ? focusedWebPressTarget(event) : undefined
    if (!trigger) return
    const doc = trigger.ownerDocument
    let moved = false
    // A disabled trigger can blur while waiting. Distinguish this from moving to another control.
    const rememberFocusMove = (next: FocusEvent) => { if (next.target !== trigger) moved = true }
    doc.addEventListener('focusin', rememberFocusMove, { signal: lifetime.current?.signal })
    return {
      queue: () => { if (!moved) modelReviewFocus.current = { trigger, targetId } },
      stop: () => doc.removeEventListener('focusin', rememberFocusMove),
    }
  }

  function openModelSelection(event: GestureResponderEvent) {
    const focus = prepareModelReviewFocus(event, MODEL_REVIEW_HEADING)
    focus?.queue()
    focus?.stop()
    setModelSelection({ before: enabledModels })
  }

  async function saveModelSelection(event: GestureResponderEvent) {
    const focus = prepareModelReviewFocus(event, MODEL_SELECT_ACTION)
    try { await save(true, focus?.queue) } finally { focus?.stop() }
  }

  function cancelModelSelection(event: GestureResponderEvent) {
    if (!modelSelection) return
    const focus = prepareModelReviewFocus(event, MODEL_SELECT_ACTION)
    focus?.queue()
    focus?.stop()
    setEnabledModels(modelSelection.before)
    setModelSelection(null)
  }

  function cancelModelEditing() {
    setModelsText(formatModelEntries(provider))
    setAliasDrafts(provider.modelAliases ?? [])
    setModelEditing(false)
    dialog.toast({ title: t('apiKeyPanel.modelEditCancelled'), message: providerDisplayName, tone: 'amber' })
  }

  function enterModelEditing() {
    setModelEditing(true)
    dialog.toast({ title: t('apiKeyPanel.modelListEditable'), message: providerDisplayName, tone: 'mint' })
  }

  function appendModelEntry(model: string) {
    if (currentModels.includes(model)) {
      setModelEditing(true)
      return
    }
    setModelsText([modelsText.trim(), model].filter(Boolean).join('\n'))
    setModelEditing(true)
    dialog.toast({ title: t('apiKeyPanel.modelInserted', { model }), tone: 'mint' })
  }

  function selectPreset(nextPresetId: ProviderPresetId) {
    applyPresetDraft(nextPresetId, wireProtocol)
  }

  function selectWireProtocol(nextProtocol: ProviderWireProtocol) {
    setWireProtocol(nextProtocol)
    const nextBaseUrl = resolveProviderConfigDraft({ provider, presetId, baseUrl, wireProtocol: nextProtocol }).baseUrl
    setBaseUrl(nextBaseUrl)
    setProtocolChoiceIdentity(JSON.stringify([provider.id, name.trim(), nextBaseUrl.trim()]))
    dialog.toast({ title: t('apiKeyPanel.protocolChanged', { protocol: t(`providerSettings.protocol.${nextProtocol}`) }), tone: 'mint' })
  }

  async function toggleCapability(key: keyof ProviderCapabilities) {
    const current = capabilitiesDraft ?? selectedPreset.capabilities
    const next = { ...current, [key]: current[key] !== true }
    if (key === 'responsesApi' && next.responsesApi !== true) {
      next.responsesWebSocket = false
      next.remoteCompact = false
    }
    if ((key === 'responsesWebSocket' || key === 'remoteCompact') && next[key] === true) {
      next.responsesApi = true
    }
    setCapabilitiesDraft(next)
  }

  function applyPresetDraft(nextPresetId: ProviderPresetId, nextWireProtocol: ProviderWireProtocol, nextBaseUrl?: string) {
    const currentDraft = liveEditorDraft.current.draft
    const nextDraft = resolveProviderConfigDraft({ provider, presetId: nextPresetId, baseUrl: nextBaseUrl ?? currentDraft.baseUrl, wireProtocol: nextWireProtocol })
    setPresetId(nextPresetId)
    setWireProtocol(nextWireProtocol)
    setBaseUrl(nextDraft.baseUrl)
    setProtocolChoiceIdentity(JSON.stringify([provider.id, currentDraft.name.trim(), nextDraft.baseUrl.trim()]))
  }

  async function getProbeApiKey(canReuseSavedKey: boolean, savedProvider: AIProvider, draft: ProviderEditorDraft, signal?: AbortSignal): Promise<string | undefined> {
    const { credentialText, draftGroups, credentialSelection } = draft
    if (credentialText.trim()) return selectProviderProbeCredential({ providerApiKey: '',
      credentials: parseCredentialGroups(credentialText, { explicit: true }) }).apiKey
    if (!canReuseSavedKey) {
      const savedKeys = new Map(savedProvider.credentialGroups?.map(group => [group.id, group.apiKey?.trim()]))
      return selectProviderProbeCredential({ providerApiKey: '', selectionPolicy: credentialSelection,
        credentials: draftGroups.filter(group => group.apiKey?.trim() && group.apiKey.trim() !== savedKeys.get(group.id)) }).apiKey
    }
    const keyed = await hydrateProviderKey(savedProvider.id, { signal })
    if (!keyed || signal?.aborted) return undefined
    const stored = new Map(keyed.credentialGroups?.map(group => [group.id, group]))
    return selectProviderProbeCredential({
      providerApiKey: savedProvider.credentialGroups?.length ? '' : keyed.apiKey,
      credentials: draftGroups.map(group => ({ ...stored.get(group.id), ...group,
        apiKey: group.apiKey?.trim() ? group.apiKey : stored.get(group.id)?.apiKey })),
      selectionPolicy: credentialSelection,
    }).apiKey
  }

  function setPanelExpanded(next: boolean) {
    if (controlledExpanded === undefined) setLocalExpanded(next)
    onExpandedChange?.(next)
  }

  function selectWorkspaceView(view: ProviderWorkspaceView) {
    currentView.current = view
    setWorkspaceView(view)
    onViewChange?.(view)
  }

  async function saveWorkspace(event?: GestureResponderEvent) {
    const chooseModel = workspaceView === 'connection'
    const trigger = Platform.OS === 'web' && chooseModel ? event?.currentTarget as unknown as HTMLElement | undefined : undefined
    const moveFocus = trigger && trigger.ownerDocument?.activeElement === trigger
    const saved = await save()
    if (!saved || !chooseModel || currentView.current !== 'connection') return
    saveFocus.current = moveFocus ? trigger : null
    selectWorkspaceView('models')
  }

  return (
    <MotiView
      pointerEvents={isBusy ? 'none' : 'auto'}
      animate={{ opacity: provider.enabled ? 1 : 0.82 }}
      transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }}
      style={[{
        ...pageSurfaceGeometry(colors.design!, 'panel'),
        padding: hideHeader ? 0 : compact ? 8 : 10,
        backgroundColor: hideHeader ? 'transparent' : colors.ui.liquidGlass ? colors.ui.semantic.chrome.background : colors.ui.semantic.surface.muted,
        borderWidth: hideHeader ? 0 : colors.ui.monet ? 1 : StyleSheet.hairlineWidth,
        borderColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.monet ? colors.material.stroke : colors.ui.semantic.chrome.border,
        marginBottom: hideHeader ? 0 : 8,
      }, style]}
    >
      {!hideHeader ? (
        <IslePressable haptic accessibilityRole="button" accessibilityLabel={`${providerDisplayName}. ${provider.baseUrl || t('providerSettings.baseUrl')}`} accessibilityState={{ expanded }} onPress={() => setPanelExpanded(!expanded)} style={{ minHeight: ISLE_MIN_TOUCH_TARGET, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <View style={{ width: 36, height: 36, borderRadius: Math.min(colors.ui.radius.controlMiddle, 8), alignItems: 'center', justifyContent: 'center', backgroundColor: colors.ui.icon.accentBackground }}>
            {provider.presetId === 'newapi' || provider.presetId === 'sub2api' ? <AppIcon name="spark" color={colors.ui.icon.accentForeground} size={18} /> : <AppIcon name="key" color={colors.ui.icon.accentForeground} size={18} />}
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <Text style={{ color: colors.text, fontSize: 15, lineHeight: 20, fontWeight: '800', flexShrink: 1, minWidth: 0, includeFontPadding: false }}>{providerDisplayName}</Text>
              {isDefault ? <Badge label={t('settings.default')} tone="warning" /> : null}
              <MiniBadge label={provider.enabled ? t('apiKeyPanel.enabled') : t('apiKeyPanel.disabled')} tone={provider.enabled ? 'success' : 'muted'} />
              {provider.lastModelSyncStatus === 'bad' ? <MiniBadge label={t('apiKeyPanel.syncFailed')} tone="warning" /> : null}
            </View>
            <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, marginTop: 2, includeFontPadding: false }}>
              {displayModel(primaryModel)} · {t('apiKeyPanel.modelCount', { count: allAvailableModels.length })} · {t('apiKeyPanel.tokenGroups', { count: Math.max(groupCount, hasKey ? 1 : 0) })}
            </Text>
            <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 2, fontWeight: '800', includeFontPadding: false }}>
              {capabilitySummary}
            </Text>
          </View>
          {provider.lastModelSyncStatus === 'bad' ? <AppIcon name="refresh" color={colors.ui.tone.danger.foreground} size={17} /> : null}
          <MotiView animate={{ rotate: expanded ? '180deg' : '0deg' }} transition={{ type: 'timing', duration: motion === 'full' ? 176 : 0 }}>
            <AppIcon name="collapse" color={colors.textTertiary} size={18} />
          </MotiView>
        </IslePressable>
      ) : null}

      {expanded ? (
        <MotiView ref={Platform.OS === 'web' ? workspace : undefined} from={motion === 'full' ? { opacity: 0, translateY: -8 } : undefined} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }} style={{ marginTop: hideHeader ? 0 : 10, gap: 10 }}>
          <ProviderWorkspaceTabs value={workspaceView} onChange={selectWorkspaceView} />
          {workspaceView !== 'connection' && workspaceView !== 'advanced' && providerSettingsEndpointOrigin(provider) ? <Text testID="provider-detail-origin"
            style={[colors.design!.semantic.typography.caption, { color: colors.textSecondary }]}>{providerSettingsEndpointOrigin(provider)}</Text> : null}
          {workspaceView === 'connection' ? <IsleToggle title={t('settingsUx.useConnection')} description={t('settingsUx.localOnly')}
            active={provider.enabled} disabled={isBusy || isActivationRunning} onPress={() => void toggleProviderEnabled()} /> : null}
          {workspaceView === 'connection' && connectionReferencesPort ? <ProviderConnectionReferences
            providerId={provider.id} port={connectionReferencesPort} /> : null}
          <View accessibilityLiveRegion="polite" style={{ gap: 4 }}>
            <Text accessibilityRole={credentialReadState === 'failed' ? 'alert' : undefined} style={{ color: colors.text, fontSize: 14, lineHeight: 22 }}>{t(dirty ? 'settingsWorkspace.unsaved' : credentialReadState === 'loading' ? 'common.loading' : credentialReadState === 'failed' ? 'settingsSubsystem.loadFailed' : credentialReadState === 'ready' ? 'settingsSubsystem.connectionReady' : credentialReadState === 'disabled' ? 'settingsSubsystem.connectionKeysDisabled' : credentialReadState === 'missing' ? 'settingsSubsystem.connectionMissing' : 'settingsSubsystem.savedNotVerified')} · {t(provider.enabled ? 'settings.enabled' : 'settings.disabled')}{isDefault ? ` · ${t('providerSettings.defaultConnection')}` : ''}</Text>
            {credentialReadState === 'failed' ? <MiniAction label={t('common.retry')} onPress={() => { setWorkspaceView('connection'); setCredentialReadRequest(value => value + 1) }} /> : null}
            {workspaceView === 'connection' || workspaceView === 'models' ? <Text style={{ color: colors.textSecondary, fontSize: 14 }}>{t('settingsSubsystem.modelCount', { count: modelInventory.selectableModels })}</Text> : null}
            {workspaceView === 'connection' && getProviderGatewayInfo(provider) ? <Text testID="provider-gateway-summary" style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 21 }}>
              {t(getProviderGatewayInfo(provider)?.kind === 'magpie' ? 'gateway.magpieSummary' : 'gateway.lanSummary')}
            </Text> : null}
            {workspaceView === 'connection' && getProviderGatewayInfo(provider)?.loopback ? <Text accessibilityRole="alert" style={{ color: colors.ui.tone.warning.foreground, fontSize: 14, lineHeight: 21 }}>
              {t('gateway.loopbackHint')}
            </Text> : null}
          </View>
          {selectionIssue ? <Text accessibilityRole="alert" style={{ color: colors.ui.tone.danger.foreground, fontSize: 14, lineHeight: 21 }}>{selectionIssue}</Text> : null}
          {provider.lastTestStatus === 'bad' ? <Text style={{ color: colors.ui.tone.warning.foreground, fontSize: 14, lineHeight: 21 }}>{t('providerSettings.previousRequestFailed')}</Text> : null}
          {workspaceView !== 'advanced' && modelSyncIssue ? (
            <View testID="provider-model-sync-issue" style={{ padding: 10, gap: 8, ...panelCardStyle(colors, colors.ui.tone.danger.foreground) }}>
              <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
                <AppIcon name="warning" color={colors.ui.tone.danger.foreground} size={16} />
                <View accessibilityRole="alert" style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ color: colors.ui.tone.danger.foreground, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>{t('apiKeyPanel.latestCheck')}</Text>
                  <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, marginTop: 2 }}>{modelSyncIssue}</Text>
                  {availableModels.length && !partialCatalog ? <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, marginTop: 2 }}>{t('settingsSubsystem.cachedModels')}</Text> : null}
                </View>
              </View>
              {workspaceView === 'models' && hasKey && !modelFetchConflict ? <MiniAction label={t('apiKeyPanel.configureConnection')} disabled={isBusy} onPress={() => setWorkspaceView('connection')} /> : null}
            </View>
          ) : null}
          {workspaceView === 'connection' ? (
            <IsleField
              label={t('providerSettings.name')}
              inputProps={{ testID: 'provider-connection-name', value: name, onChangeText: handleNameText, editable: !savingConnection, autoCorrect: false }}
            />
          ) : null}
          {workspaceView === 'connection' ? (
            <IsleField
              label={t('providerSettings.baseUrl')}
              inputProps={{
                testID: 'provider-connection-url',
                value: baseUrl,
                onChangeText: handleBaseUrlText,
                editable: !savingConnection,
                autoCapitalize: 'none',
                autoCorrect: false,
                returnKeyType: 'done',
                placeholder: selectedPreset.baseUrl ?? (resolveProviderConfigDraft({ provider, presetId: DEFAULT_PROVIDER_PRESET_ID }).baseUrl || 'https://new-api.example.com/v1'),
                keyboardType: 'url',
              }}
            />
          ) : null}

          {workspaceView === 'advanced' ? (
            <View style={{ gap: 10 }}>
              <ProviderModelParameterEditor key={provider.id} provider={parameterPreviewProvider} models={parameterModels}
                initialModel={capabilityModel} selectedModel={parameterModel} onSelectedModelChange={setParameterModel}
                search={parameterSearch} onSearchChange={setParameterSearch} disabled={isBusy}
                validationSummary={selectionIssue}
                drafts={parameterDrafts} onChange={setParameterDrafts} deploymentDrafts={deploymentDrafts} onDeploymentChange={setDeploymentDrafts}
                onClearDeploymentFeedback={model => setClearedDeploymentFeedback(current => [...new Set([...current, model])])} />
              <IslePressable testID="provider-advanced-connection-toggle" accessibilityRole="button" accessibilityState={{ expanded: advancedConnectionOpen }}
                accessibilityLabel={t('modelConfiguration.connectionOptions')} onPress={() => setAdvancedConnectionOpen(value => !value)}
                style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 12 }}>
                <Text style={[colors.design!.semantic.typography.label, { flex: 1, color: colors.text }]}>{t('modelConfiguration.connectionOptions')}</Text>
                <AppIcon name={advancedConnectionOpen ? 'collapse' : 'back-next'} color={colors.textSecondary} size={16} />
              </IslePressable>
              <View style={{ display: advancedConnectionOpen ? 'flex' : 'none', gap: 14 }}>
              {providerConfigDraft.isProtocolSelectable ? <View testID="provider-protocol-options" style={{ padding: 10, gap: 8, ...panelCardStyle(colors) }}>
                <Text style={[colors.design!.semantic.typography.label, { color: colors.text }]}>{t('providerSettings.protocol.title')}</Text>
                <WorkspaceTabs role="radio" testID="provider-protocol" accessibilityLabel={t('providerSettings.protocol.title')}
                  value={wireProtocol} onChange={selectWireProtocol} disabled={isBusy} minItemWidth={140}
                  tabs={PROVIDER_WIRE_PROTOCOL_OPTIONS.map(protocol => ({ value: protocol, label: t(`providerSettings.protocol.${protocol}`) }))} />
                {providerConfigDraft.credentialMode === 'token-plan' ? <Text style={[colors.design!.semantic.typography.body, { color: colors.textSecondary }]}>{t('providerSettings.protocol.endpointNote')}</Text> : null}
              </View> : null}
              {runtimeDetail ? <ProviderRuntimeDiagnosticsPanel detail={runtimeDetail} /> : null}
              <View style={{ gap: 8 }}>
                <SectionHeader
                  title={t('providerSettings.clientCompatibility.title')}
                  description={t('providerSettings.clientCompatibility.description')}
                />
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                  {clientCompatibilityModes.map((mode) => (
                    <ChoiceButton
                      key={mode}
                      testID={`provider-client-${mode}`}
                      active={selectedClientCompatibilityMode === mode}
                      label={t(`providerSettings.clientCompatibility.${mode}`)}
                      onPress={() => void selectClientCompatibilityMode(mode)}
                    />
                  ))}
                </View>
              </View>

              <View testID="provider-protocol-current" style={{ padding: 10, gap: 12, ...panelCardStyle(colors) }}>
                <SectionHeader
                  title={t('apiKeyPanel.autoDetect')}
                  description={currentProtocolLabel}
                  action={
                    <MiniAction label={task === 'probing' ? t('apiKeyPanel.probing') : t('apiKeyPanel.detectInterface')} onPress={() => void probeDetection()} disabled={isBusy || !baseUrl.trim() || !hasKey}>
                      <AppIcon name="spark" color={colors.textTertiary} size={15} />
                    </MiniAction>
                  }
                />
                {showPresetSuggestion ? <View testID="provider-protocol-suggestion">
                  <SectionHeader title={t('apiKeyPanel.suggestedPreset', { name: detectedPresetLabel })} description={detection.reason}
                    action={<MiniAction label={t('apiKeyPanel.applyDetection')} onPress={() => void acceptDetection()} disabled={isBusy}>
                      <AppIcon name="search-check" color={colors.textTertiary} size={15} />
                    </MiniAction>} />
                </View> : null}
              </View>

              <CompactDisclosureRow
                title={t('apiKeyPanel.advancedInterfaceSettings')}
                detail={selectedPresetLabel}
                icon={<AppIcon name="settings-sliders" color={colors.textTertiary} size={15} />}
                open={providerIdentityOpen}
                onPress={() => setProviderIdentityOpen((value) => !value)}
              />
              {providerIdentityOpen ? (
                <MotiView from={motion === 'full' ? { opacity: 0, translateY: -6 } : undefined} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }} style={{ padding: 10, ...panelCardStyle(colors) }}>
                  <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                  {PROVIDER_VENDOR_PRESETS.map((preset) => (
                    <ChoiceButton key={preset.id} testID={`provider-preset-${preset.id}`} active={presetId === preset.id} label={preset.name} onPress={() => selectPreset(preset.id)} />
                  ))}
                  </View>
                </MotiView>
              ) : null}

              <CompactDisclosureRow
                title={t('apiKeyPanel.capabilityMatrix')}
                detail={t('apiKeyPanel.capabilityMatrixDescription')}
                icon={<AppIcon name="spark" color={colors.textTertiary} size={15} />}
                open={capabilityOverridesOpen}
                onPress={() => setCapabilityOverridesOpen((value) => !value)}
              />
              {capabilityOverridesOpen ? (
                <MotiView from={motion === 'full' ? { opacity: 0, translateY: -6 } : undefined} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }} style={{ padding: 10, gap: 8, ...panelCardStyle(colors) }}>
                  <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20 }}>{t('apiKeyPanel.capabilityDependencyHint')}</Text>
                  <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20 }}>{t('apiKeyPanel.nativeToolsDeclarationHint')}</Text>
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                    {CAPABILITY_KEYS.map((key) => (
                      <CapabilityToggle
                        key={key}
                        label={t(`apiKeyPanel.capability.${key}`)}
                        active={(capabilitiesDraft ?? selectedPreset.capabilities)[key] === true}
                        onPress={() => void toggleCapability(key)}
                      />
                    ))}
                  </View>
                </MotiView>
              ) : null}
              {sortControl}
              <View style={{ paddingTop: 2, alignItems: 'flex-start' }}>
                <MiniAction label={t('common.delete')} onPress={() => void confirmRemoveProvider()} disabled={isBusy}>
                  <AppIcon name="delete" color={colors.ui.tone.danger.foreground} size={15} />
                </MiniAction>
              </View>
              </View>
            </View>
          ) : null}

          {workspaceView === 'connection' ? <View style={{ gap: 10 }}>
            <SectionHeader
              title={t('apiKeyPanel.credentialGroups')}
              action={
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                  <MiniAction label={task === 'clipboard' ? t('providerSettings.clipboardChecking') : t('settings.pasteClipboard')} onPress={() => void readProviderClipboard()} disabled={isBusy}>
                    <AppIcon name="paste" color={colors.textTertiary} size={15} />
                  </MiniAction>
                  {credentialText.trim() ? <MiniAction label={t('apiKeyPanel.saveTokens')} onPress={() => void savePendingTokens()} disabled={isBusy}>
                    <AppIcon name="check" color={colors.textTertiary} size={15} />
                  </MiniAction> : null}
                </View>
              }
            />
            {hydratedGroups.length ? (
              <View style={{ gap: 8 }}>
                <Text style={{ color: colors.textSecondary, fontSize: 14, fontWeight: '700' }}>{t('apiKeyPanel.credentialStrategy')}</Text>
                <WorkspaceTabs role="radio" testID="provider-credential-strategy" accessibilityLabel={t('apiKeyPanel.credentialStrategy')}
                  value={credentialSelection.strategy} disabled={isBusy}
                  tabs={PROVIDER_CREDENTIAL_SELECTION_STRATEGIES.map(value => ({ value, label: t(`apiKeyPanel.credentialStrategies.${value}`) }))}
                  onChange={strategy => setCredentialSelection(current => ({ ...current, strategy }))} />
                <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20 }}>{t(`apiKeyPanel.credentialStrategyDetails.${credentialSelection.strategy}`)}</Text>
                {hydratedGroups.length > API_KEY_PANEL_CREDENTIAL_GROUP_INLINE_LIMIT ? (
                  <CompactDisclosureRow
                    title={credentialGroupsExpanded ? t('apiKeyPanel.hideCredentialGroups') : t('apiKeyPanel.showAllCredentialGroups', { count: hydratedGroups.length })}
                    detail={credentialGroupsExpanded
                      ? t('apiKeyPanel.credentialGroupsExpandedDetail', { total: hydratedGroups.length, enabled: enabledGroupCount })
                      : t('apiKeyPanel.credentialGroupsCollapsedDetail', { shown: visibleCredentialGroups.length, total: hydratedGroups.length, enabled: enabledGroupCount, problem: problemGroupCount })}
                    icon={<AppIcon name="key" color={problemGroupCount ? colors.ui.tone.danger.foreground : colors.textTertiary} size={15} />}
                    open={credentialGroupsExpanded}
                    tone={problemGroupCount ? 'danger' : undefined}
                    onPress={() => setCredentialGroupsOpen((value) => !value)}
                  />
                ) : null}
                {visibleCredentialGroups.map((group, index) => {
                  const stored = provider.credentialGroups?.some(existing => existing.id === group.id)
                  const read = groupKeyDisplay?.[group.id]
                  const maskedKey = read?.mask || maskSecret(group.apiKey ?? '')
                  const safeName = credentialDisplayNameForActions(group, maskedKey)
                  // A stored key is opaque to the draft. Only announce a name checked against that key.
                  const accessibleName = !stored || safeName === read?.safeName ? safeName : ''
                  return (
                    <CredentialGroupRow
                      key={group.id}
                      group={group}
                      index={index}
                      preferred={credentialSelection.preferredGroupId === group.id}
                      disabled={isBusy}
                      onPrefer={() => setCredentialSelection(current => ({ strategy: current.strategy,
                        ...(current.preferredGroupId === group.id ? {} : { preferredGroupId: group.id }) }))}
                      maskedKey={maskedKey}
                      accessibleName={accessibleName}
                      emptyKeyLabel={t(credentialReadState === 'idle' || credentialReadState === 'loading' ? 'common.loading' : credentialReadState === 'failed' ? 'settingsSubsystem.loadFailed' : stored ? 'settingsSubsystem.connectionMissing' : 'apiKeyPanel.newTokenPending')}
                      onChangeLabel={(label) => updateDraftGroup(group.id, { label })}
                      onChangeKey={(apiKey) => updateDraftGroup(group.id, { apiKey })}
                      onToggle={() => updateDraftGroup(group.id, { enabled: !group.enabled })}
                      onDelete={event => deleteDraftGroup(group.id, event)}
                    />
                  )
                })}
                {hiddenCredentialGroupCount ? (
                  <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>
                    {t('apiKeyPanel.hiddenCredentialGroups', { count: hiddenCredentialGroupCount })}
                  </Text>
                ) : null}
              </View>
            ) : credentialReadState === 'ready' || credentialReadState === 'disabled' || credentialReadState === 'missing' ? (
              <ApiKeyEmptyRow icon={<AppIcon name="key" color={colors.textTertiary} size={15} />} label={primaryKeyMask || t('apiKeyPanel.noCredentialGroups')} />
            ) : null}
            <IslePressable
              haptic
              testID="provider-add-tokens"
              accessibilityRole="button"
              accessibilityLabel={t('apiKeyPanel.addTokens')}
              accessibilityState={{ expanded: credentialEditorExpanded }}
              onPress={() => setCredentialEditorOpen((value) => !value)}
              style={{ minHeight: ISLE_MIN_TOUCH_TARGET, borderRadius: Math.min(colors.ui.radius.controlLarge, 8), paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.semantic.chrome.border }}
            >
              <AppIcon name="add" color={colors.textTertiary} size={15} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>{t('apiKeyPanel.addTokens')}</Text>
                <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 1 }}>{credentialText.trim() ? t('apiKeyPanel.addTokensDraftReady', { count: credentialText.trim().length }) : t('apiKeyPanel.addTokensCollapsedDetail')}</Text>
              </View>
              <MotiView animate={{ rotate: credentialEditorExpanded ? '180deg' : '0deg' }} transition={{ type: 'timing', duration: motion === 'full' ? 160 : 0 }}>
                <AppIcon name="collapse" color={colors.textTertiary} size={16} />
              </MotiView>
            </IslePressable>
            {credentialEditorExpanded ? (
              <ProviderTokenField value={credentialText} onChangeText={handleCredentialText} onFocus={() => undefined} editable={!isBusy} />
            ) : null}
          </View> : null}

          {workspaceView === 'models' ? <View testID="provider-model-workspace" style={{ gap: 10 }}>
              {selectingModels ? <SectionHeader title={t('apiKeyPanel.selectModels')} webHeadingTestID={MODEL_REVIEW_HEADING}
                description={t('apiKeyPanel.modelsSelectedCount', { selected: catalogModels.filter(model => selectedModelSet.has(model.trim())).length, total: catalogModels.length })}
                action={<View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                  <MiniAction label={t('common.cancel')} disabled={isBusy} onPress={cancelModelSelection} />
                  <MiniAction label={t('common.save')} disabled={isBusy} onPress={event => void saveModelSelection(event)} />
                </View>} /> : modelEditing ? (
                <SectionHeader
                  title={t('apiKeyPanel.modelList')}
                  description={t('apiKeyPanel.editing')}
                  action={<View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                    <MiniAction label={t('common.cancel')} onPress={cancelModelEditing} disabled={isBusy}>
                      <AppIcon name="close" color={colors.textTertiary} size={15} />
                    </MiniAction>
                    <MiniAction label={t('common.save')} onPress={() => void save()} disabled={isBusy}>
                      <AppIcon name="check" color={colors.textTertiary} size={15} />
                    </MiniAction>
                  </View>}
                />
              ) : (
                <View testID="provider-model-actions" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                  <ActionButton
                    label={t(!hasKey ? 'apiKeyPanel.configureConnection' : task === 'syncing' ? 'apiKeyPanel.fetchAndTestStarted' : modelSyncIssue ? 'apiKeyPanel.retryFetchModels' : 'apiKeyPanel.fetchModelsAndTest')}
                    busy={task === 'syncing'} secondary={availableModels.length > 0} disabled={isBusy}
                    onPress={event => { if (!hasKey) setWorkspaceView('connection'); else void syncAndTest(event) }}
                  />
                  {catalogModels.length ? <MiniAction testID={MODEL_SELECT_ACTION} label={t('apiKeyPanel.selectModels')} onPress={openModelSelection} disabled={isBusy} /> : null}
                  <MiniAction label={t('common.edit')} onPress={enterModelEditing} disabled={isBusy}>
                    <AppIcon name="edit" color={colors.textTertiary} size={15} />
                  </MiniAction>
                </View>
              )}
              {!modelEditing ? <View testID="provider-model-choices" style={{ gap: 8 }}>
                <ProviderModelSourceFilter sources={modelSources} selectedSourceId={modelSourceId} onSelect={setModelSourceId} colors={colors} />
                {browsableModels.length > 5 || modelQuery ? <IsleSearchField accessibilityLabel={t('providerSettings.searchModels')}
                  value={modelQuery} onChangeText={setModelQuery} autoCapitalize="none" autoCorrect={false}
                  placeholder={t('providerSettings.searchModels')} clearAccessibilityLabel={t('common.clearSearch')}
                  onClear={() => setModelQuery('')} /> : null}
                {selectingModels ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                  <MiniAction label={t('apiKeyPanel.selectMatchingModels')} disabled={isBusy || !matchingModels.length} onPress={() => selectModels(matchingModels, true)} />
                  <MiniAction label={t('apiKeyPanel.clearMatchingModels')} disabled={isBusy || !matchingModels.length} onPress={() => selectModels(matchingModels, false)} />
                </View> : null}
                {visibleModels.map(model => {
                  const label = displayModel(model)
                  if (selectingModels) return <ProviderModelSelectionRow key={model} model={model} label={label}
                    selected={selectedModelSet.has(model.trim())} disabled={isBusy} onPress={() => selectModels([model], !selectedModelSet.has(model.trim()))} />
                  const selected = isDefault && provider.enabled && settings.lastPreferredModel?.providerId === provider.id && settings.lastPreferredModel.model === model
                  return <View key={model} style={{ minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6,
                    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.ui.section.divider }}>
                  <IslePressable testID={`provider-use-model-${model}`} accessibilityRole="button"
                    accessibilityLabel={`${t(dirty ? 'providerSettings.saveAndUseModel' : 'providerSettings.useModel')} ${label} · ${model}`}
                    accessibilityState={{ selected, disabled: isBusy }} disabled={isBusy} onPress={() => void useModel(model)}
                    style={{ flex: 1, minWidth: 0, minHeight: ISLE_MIN_TOUCH_TARGET, paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text style={{ color: colors.text, fontSize: 15, lineHeight: 22 }}>{label}</Text>
                      <Text numberOfLines={2} style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 18 }}>{model}</Text>
                    </View>
                    <Text style={{ flexShrink: 1, color: colors.primary, fontSize: 14, fontWeight: '700' }}>{t(selected ? 'settings.default' : 'settingsUx.use')}</Text>
                    <AppIcon name={selected ? 'check' : 'back-next'} color={colors.textSecondary} size={16} />
                  </IslePressable>
                  <IsleButton testID={`provider-configure-model-${model}`} compact label={t('modelConfiguration.parameters')}
                    accessibilityLabel={t('modelConfiguration.configureModel', { model: label })}
                    disabled={isBusy} onPress={() => { setParameterModel(model); selectWorkspaceView('advanced') }} />
                  </View>
                })}
                {!browsableModels.length ? <Text testID="provider-model-empty" style={{ color: colors.textSecondary, fontSize: 14 }}>{t(modelEmptyMessage)}</Text> : null}
                {browsableModels.length > 0 && !matchingModels.length ? <Text style={{ color: colors.textSecondary }}>{t('providerSettings.noMatchingModels')}</Text> : null}
                <ProviderModelPagination total={matchingModels.length} page={currentModelPage} onChange={setModelPage} colors={colors} />
              </View> : null}
              <View style={{ gap: 10 }}>
                {modelEditing ? (
                  <View style={{ gap: 10 }}>
                    {remoteModelGroups.length ? (
                      <View style={{ padding: 10, gap: 8, ...panelCardStyle(colors) }}>
                        <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800' }}>{t('apiKeyPanel.remoteModels')}</Text>
                        <RemoteModelChoiceGroups groups={remoteModelGroups} onModelPress={appendModelEntry} />
                      </View>
                    ) : null}
                    <IsleField
                      label={t('apiKeyPanel.customModels')}
                      note={t('providerSettings.modelsNote')}
                      inputProps={{
                        value: modelsText,
                        onChangeText: setModelsText,
                        autoCapitalize: 'none',
                        autoCorrect: false,
                        multiline: true,
                        blurOnSubmit: false,
                        placeholder: t('providerSettings.oneModelPerLine'),
                        style: { minHeight: 88, maxHeight: 144, paddingVertical: 9, lineHeight: 20, textAlignVertical: 'top' },
                      }}
                    />
                    <ModelAliasEditor
                      aliases={aliasDrafts}
                      models={Array.from(new Set([...availableModels, ...currentModels]))}
                      onChange={setAliasDrafts}
                    />
                  </View>
                ) : (
                  <>
                    <IslePressable
                      haptic
                      accessibilityRole="button"
                      accessibilityLabel={modelEvidenceOpen ? t('apiKeyPanel.hideCompatibilityDetails') : t('apiKeyPanel.showCompatibilityDetails')}
                      accessibilityState={{ expanded: modelEvidenceOpen }}
                      onPress={() => setModelEvidenceOpen((value) => !value)}
                      style={{ minHeight: ISLE_MIN_TOUCH_TARGET, borderRadius: Math.min(colors.ui.radius.controlLarge, 8), paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.monet ? colors.material.stroke : colors.ui.semantic.chrome.border }}
                    >
                      <AppIcon name="list-check" color={colors.textTertiary} size={15} />
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>{modelEvidenceOpen ? t('apiKeyPanel.hideCompatibilityDetails') : t('apiKeyPanel.showCompatibilityDetails')}</Text>
                      </View>
                      <MotiView animate={{ rotate: modelEvidenceOpen ? '180deg' : '0deg' }} transition={{ type: 'timing', duration: motion === 'full' ? 160 : 0 }}>
                        <AppIcon name="collapse" color={colors.textTertiary} size={16} />
                      </MotiView>
                    </IslePressable>
                    {modelEvidenceOpen ? (
                      <MotiView from={motion === 'full' ? { opacity: 0, translateY: -6 } : undefined} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }} style={{ gap: 10 }}>
                        <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20 }}>{t('apiKeyPanel.modelInventory', {
                          remote: modelInventory.remoteModels,
                          manual: modelInventory.manualModels,
                          alias: modelInventory.aliases,
                          selectable: modelInventory.selectableModels,
                        })}</Text>
                        <ModelCapabilityEvidencePanel provider={provider} modelId={capabilityModel} />
                      </MotiView>
                    ) : null}
                  </>
                )}
              </View>
          </View> : null}

          {workspaceView === 'connection' || workspaceView === 'usage' ? <ProviderLocalUsage providerId={provider.id} active /> : null}
          <View style={{ display: workspaceView === 'usage' ? 'flex' : 'none' }}>
            <ProviderUsageQueryEditor key={provider.id} provider={provider} />
          </View>
          {dirty ? <View style={{ gap: 8 }}><Text style={{ color: colors.textSecondary, fontSize: 14 }}>{t('settingsWorkspace.unsaved')}</Text><IsleButton label={t('settingsWorkspace.reset')} disabled={isBusy} onPress={() => void requestEditorDiscard(() => undefined)} /></View> : null}
          {!selectingModels && (dirty || workspaceView === 'connection') ? (
            <ActionButton label={t(workspaceView === 'connection' ? 'settingsSubsystem.saveChoose' : 'common.save')}
              busy={task === 'saving'} disabled={isBusy} onPress={event => void saveWorkspace(event)} />
          ) : null}
          {dirty ? <ActionButton label={t('settingsWorkspace.reload')} secondary disabled={isBusy} onPress={() => void requestEditorDiscard(() => resetEditor(useSettingsStore.getState().providers.find(item => item.id === provider.id) ?? provider))} /> : null}
        </MotiView>
      ) : null}
    </MotiView>
  )
}

/**
 * The last sync/test result is persisted as a pre-rendered sentence, so replaying it
 * verbatim freezes the copy at the language that was active when the check ran. When the
 * persisted code can carry the headline, it is rebuilt in the selected language and the
 * stored sentence is demoted to technical detail; otherwise the stored sentence is all
 * there is to show.
 */
function hasPartialCredentialCatalog(provider: AIProvider): boolean {
  return provider.lastModelSyncStatus === 'ok'
    && provider.credentialGroups?.some(group => group.enabled && group.lastModelSyncStatus === 'bad') === true
}

function describeProviderSyncFailure(provider: AIProvider, t: TFunction): string {
  const code = provider.lastModelSyncCode ?? provider.lastTestCode
  if (!isUserFacingErrorCode(code)) return provider.lastModelSyncMessage ?? ''
  // A copy-only code already says everything the stored sentence said, in the language
  // selected right now rather than the one the sync ran in.
  return composeUserFacingError(
    t(userFacingErrorCodeKey(code)),
    isProviderHttpCopyOnlyCode(code) ? undefined : provider.lastModelSyncMessage,
  )
}

function clipboardReadFailureMessage(error: unknown, t: TFunction): string {
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '')
  return /permission|denied|not.?allowed|nopermission/i.test(message)
    ? t('providerSettings.clipboardPermissionDenied')
    : t('providerSettings.clipboardUnavailable')
}

function createIncomingGroups(offset: number, input: string, t: TFunction): ProviderCredentialGroup[] {
  return parseCredentialGroups(input, { explicit: true }).map((group, index) => ({
    ...group,
    label: t('apiKeyPanel.groupName', { index: offset + index + 1 }),
  }))
}

function mergeGroups(existing: ProviderCredentialGroup[], incoming: ProviderCredentialGroup[], t: TFunction): ProviderCredentialGroup[] {
  const seenKeys = new Set<string>()
  return [...existing, ...incoming].filter((group) => {
    const key = group.apiKey?.trim()
    if (!key) return true
    if (seenKeys.has(key)) return false
    seenKeys.add(key)
    return true
  }).map((group, index) => ({
    ...group,
    label: group.label || t('apiKeyPanel.groupName', { index: index + 1 }),
  }))
}

function Badge({ label, tone }: { label: string; tone: 'success' | 'warning' | 'danger' | 'muted' }) {
  return <IsleChip tone={tone === 'warning' ? 'amber' : tone === 'danger' ? 'danger' : tone === 'success' ? 'mint' : 'default'}>{label}</IsleChip>
}

function MiniBadge({ label, tone }: { label: string; tone: TokenModelGroupTone }) {
  const { colors } = useAppTheme()
  const toneToken = tone === 'success'
    ? colors.ui.tone.success
    : tone === 'warning'
      ? colors.ui.tone.warning
      : tone === 'danger'
        ? colors.ui.tone.danger
        : colors.ui.tone.neutral
  return (
    <View style={{ minHeight: 22, borderRadius: colors.ui.radius.chip, paddingHorizontal: 8, alignItems: 'center', justifyContent: 'center', backgroundColor: toneToken.background, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor: toneToken.border }}>
      <Text style={{ color: toneToken.foreground, fontSize: 14, fontWeight: '800' }}>{label}</Text>
    </View>
  )
}

function ProviderWorkspaceTabs({
  value,
  onChange,
}: {
  value: ProviderWorkspaceView
  onChange: (value: ProviderWorkspaceView) => void
}) {
  const { t } = useTranslation()
  const tabs: { value: ProviderWorkspaceView; label: string; icon: Parameters<typeof AppIcon>[0]['name'] }[] = [
    { value: 'connection', label: t('apiKeyPanel.workspaceConnection'), icon: 'network' },
    { value: 'models', label: t('apiKeyPanel.workspaceModels'), icon: 'model' },
    { value: 'usage', label: t('usage.usageAndQuota'), icon: 'chart' },
    { value: 'advanced', label: t('apiKeyPanel.workspaceAdvanced'), icon: 'settings-sliders' },
  ]
  return <WorkspaceTabs testID="provider-detail-tabs" value={value} tabs={tabs} onChange={onChange} />
}

function ChoiceButton({ label, active, onPress, testID }: { label: string; active: boolean; onPress: () => void; testID?: string }) {
  const { colors } = useAppTheme()
  return (
    <IslePressable testID={testID} haptic accessibilityLabel={label} accessibilityState={{ selected: active }} onPress={onPress} style={{ minHeight: ISLE_MIN_TOUCH_TARGET, maxWidth: '100%', minWidth: 0, flexShrink: 1, borderRadius: Math.min(colors.ui.radius.controlLarge, 8), paddingHorizontal: 12, paddingVertical: 10, alignItems: 'center', justifyContent: 'center', ...quietControlSurface(colors, active) }}>
      <Text style={{ maxWidth: '100%', flexShrink: 1, textAlign: 'center', color: active ? colors.ui.control.primaryForeground : colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>{label}</Text>
    </IslePressable>
  )
}

function SectionHeader({ title, description, action, webHeadingTestID }: { title: string; description?: string; action?: ReactNode; webHeadingTestID?: string }) {
  const { colors } = useAppTheme()
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-start', gap: 10 }}>
      <View style={{ flexGrow: 1, flexBasis: 160, minWidth: 0 }}>
        <Text {...(Platform.OS === 'web' && webHeadingTestID ? { testID: webHeadingTestID, accessibilityRole: 'header',
          accessibilityLabel: description ? `${title}. ${description}` : title, tabIndex: -1 } : {})}
          style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>{title}</Text>
        {description ? <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, marginTop: 2, includeFontPadding: false }}>{description}</Text> : null}
      </View>
      {action ? <View style={{ maxWidth: '100%' }}>{action}</View> : null}
    </View>
  )
}

function CompactDisclosureRow({
  title,
  detail,
  icon,
  open,
  tone,
  onPress,
}: {
  title: string
  detail: string
  icon: ReactNode
  open: boolean
  tone?: 'danger'
  onPress: () => void
}) {
  const { colors } = useAppTheme()
  const motion = useMotionPreference(true)
  const toneToken = tone === 'danger' ? colors.ui.tone.danger : undefined
  const backgroundColor = toneToken?.background ?? (colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted)
  const borderColor = toneToken?.border ?? (colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.semantic.chrome.border)
  const titleColor = toneToken?.foreground ?? colors.textSecondary
  return (
    <IslePressable
      haptic
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${detail}`}
      accessibilityState={{ expanded: open }}
      onPress={onPress}
      style={{ minHeight: ISLE_MIN_TOUCH_TARGET, borderRadius: Math.min(colors.ui.radius.controlLarge, 8), paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor }}
    >
      {icon}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ color: titleColor, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>{title}</Text>
        <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 1, includeFontPadding: false }}>{detail}</Text>
      </View>
      <MotiView animate={{ rotate: open ? '180deg' : '0deg' }} transition={{ type: 'timing', duration: motion === 'full' ? 160 : 0 }}>
        <AppIcon name="collapse" color={colors.textTertiary} size={16} />
      </MotiView>
    </IslePressable>
  )
}

function ProviderRuntimeDiagnosticsPanel({ detail }: { detail: RuntimeDiagnosticsProviderDetail }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const health = detail.credentialHealth
  const protocolValue = t('apiKeyPanel.runtimeProtocolValue', {
    declared: detail.declaredProtocol ?? t('common.unknown'),
    ready: detail.readyProtocol ?? t('common.unknown'),
    observed: detail.observedProtocol ?? t('common.unknown'),
  })
  const credentialValue = t('apiKeyPanel.runtimeCredentialHealthValue', {
    healthy: health.healthy,
    enabled: health.enabled,
    total: health.total,
    cooldown: health.cooldown,
    circuit: health.circuitOpen,
    quota: health.quotaExhausted,
    credential: health.credentialUnhealthy,
  })
  const sessionStatus = detail.sessionAffinity.status ?? 'unknown'
  const sessionValue = detail.sessionAffinity.enabled
    ? t('apiKeyPanel.runtimeSessionAffinityValue', {
        status: t(`providerSettings.runtimeSessionAffinityStatus.${sessionStatus}`),
        group: detail.sessionAffinity.credentialGroupId ?? t('common.none'),
        trigger: detail.sessionAffinity.trigger ?? t('common.none'),
      })
    : t('apiKeyPanel.runtimeSessionAffinityOff')
  const unavailableValue = detail.lastUnavailableReason
    ? t('apiKeyPanel.runtimeUnavailableValue', {
        reason: t(`providerSettings.runtimeUnavailableReason.${detail.lastUnavailableReason}`),
        detail: detail.lastUnavailableDetail ?? t('common.none'),
      })
    : t('apiKeyPanel.runtimeUnavailableNone')
  const rows = [
    { key: 'protocol', label: t('apiKeyPanel.runtimeProtocol'), value: protocolValue },
    { key: 'credentials', label: t('apiKeyPanel.runtimeCredentialHealth'), value: credentialValue },
    { key: 'session', label: t('apiKeyPanel.runtimeSessionAffinity'), value: sessionValue },
    { key: 'unavailable', label: t('apiKeyPanel.runtimeUnavailable'), value: unavailableValue, warning: Boolean(detail.lastUnavailableReason) },
  ]
  return (
    <View style={{ padding: 10, gap: 8, ...panelCardStyle(colors, detail.lastUnavailableReason ? colors.ui.tone.warning.border : colors.material.stroke) }}>
      <SectionHeader title={t('apiKeyPanel.runtimeDiagnostics')} />
      <View style={{ gap: 8 }}>
        {rows.map((row) => (
          <View key={row.key} style={{ gap: 3 }}>
            <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '700', includeFontPadding: false }}>{row.label}</Text>
            <Text style={{ color: row.warning ? colors.ui.tone.warning.foreground : colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>{row.value}</Text>
          </View>
        ))}
      </View>
    </View>
  )
}

function credentialDisplayNameForActions(group: ProviderCredentialGroup, maskedKey: string) {
  const name = group.label.trim()
  return [group.apiKey?.trim(), maskedKey, group.id].some(value => value && name.includes(value)) ? '' : name
}

function CredentialGroupRow({
  group,
  index,
  preferred,
  disabled,
  onPrefer,
  maskedKey,
  accessibleName,
  emptyKeyLabel,
  onChangeLabel,
  onChangeKey,
  onToggle,
  onDelete,
}: {
  group: ProviderCredentialGroup
  index: number
  preferred: boolean
  disabled: boolean
  onPrefer: () => void
  maskedKey: string
  accessibleName: string
  emptyKeyLabel: string
  onChangeLabel: (label: string) => void
  onChangeKey: (apiKey: string) => void
  onToggle: () => void
  onDelete: (event: GestureResponderEvent) => void
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const [editingKey, setEditingKey] = useState(false)
  const replaceLabel = t('providerSettings.replaceCredential')
  const replacementLabel = t('providerSettings.replacementCredential')
  const credentialIdentity = [t('providerSettings.credentialPosition', { index: index + 1 }), accessibleName]
    .filter(Boolean).join(' · ')
  const statusText = group.lastModelSyncStatus === 'bad'
    ? t(isUserFacingErrorCode(group.lastModelSyncCode) ? userFacingErrorCodeKey(group.lastModelSyncCode) : 'apiKeyPanel.syncFailed')
    : group.enabled ? undefined : t('apiKeyPanel.disabled')
  return (
    <View testID={`provider-credential-${group.id}`} style={{ padding: 10, gap: 8, ...panelCardStyle(colors, group.enabled ? colors.material.strokeStrong : colors.material.stroke) }}>
      <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <TextInput
          value={group.label}
          editable={!disabled}
          accessibilityLabel={`${t('apiKeyPanel.credentialName')} · ${index + 1}`}
          onChangeText={onChangeLabel}
          placeholder={t('apiKeyPanel.groupName', { index: index + 1 })}
          placeholderTextColor={colors.textTertiary}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="done"
          blurOnSubmit
          onSubmitEditing={() => onChangeLabel(group.label.trim())}
          textAlignVertical={Platform.OS === 'android' ? 'center' : undefined}
          style={{
            flex: 1,
            flexBasis: '100%',
            minWidth: 0,
            minHeight: 44,
            borderRadius: Math.min(colors.ui.radius.field, 8),
            paddingHorizontal: 12,
            color: colors.text,
            backgroundColor: colors.ui.input.background,
            borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth,
            borderColor: colors.ui.input.border,
            fontSize: 14,
            fontWeight: '800',
          }}
        />
        <WorkspaceChoice testID={`provider-credential-preferred-${group.id}`} role="button" selected={preferred}
          label={t(preferred ? 'apiKeyPanel.preferredCredential' : 'apiKeyPanel.preferCredential')}
          accessibilityLabel={`${t(preferred ? 'apiKeyPanel.clearPreferredCredential' : 'apiKeyPanel.preferCredential')} · ${credentialIdentity}`}
          disabled={disabled || (!group.enabled && !preferred)} onPress={onPrefer} style={{ flexGrow: 1 }} />
        <IconIsleChip label={`${t(group.enabled ? 'apiKeyPanel.disableCredential' : 'apiKeyPanel.enableCredential')} · ${credentialIdentity}`} onPress={onToggle} disabled={disabled} tone={group.enabled ? 'mint' : 'default'}>
          <AppIcon name="power" color={group.enabled ? colors.ui.tone.success.foreground : colors.textTertiary} size={15} />
        </IconIsleChip>
        <IconIsleChip label={`${t('common.delete')} · ${credentialIdentity}`} onPress={onDelete} disabled={disabled} tone="danger">
          <AppIcon name="delete" color={colors.ui.tone.danger.foreground} size={15} />
        </IconIsleChip>
      </View>
      <View style={{ flexDirection: 'row', gap: 7, flexWrap: 'wrap', alignItems: 'center' }}>
        <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '700', maxWidth: '100%', includeFontPadding: false }}>{maskedKey || emptyKeyLabel}</Text>
        <MiniAction label={replaceLabel} accessibilityLabel={`${replaceLabel} · ${credentialIdentity}`}
          expanded={editingKey} disabled={disabled} onPress={() => setEditingKey(value => !value)} />
        <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>{hasCredentialModelCatalog(group) ? t('apiKeyPanel.modelCount', { count: group.availableModels?.length ?? 0 }) : t('providerSettings.importCatalogUnknown')}</Text>
        {statusText ? <Text style={{ color: group.lastModelSyncStatus === 'bad' ? colors.ui.tone.danger.foreground : colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>{statusText}</Text> : null}
        {group.failureCount ? <Text style={{ color: colors.ui.tone.danger.foreground, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>{t('apiKeyPanel.failureCount', { count: group.failureCount })}</Text> : null}
      </View>
      {editingKey ? <IsleField label={replacementLabel} note={t('providerSettings.replaceCredentialHint')}
        inputProps={{ accessibilityLabel: `${replacementLabel} · ${credentialIdentity}`, value: group.apiKey ?? '', onChangeText: onChangeKey, editable: !disabled, secureTextEntry: true, autoCapitalize: 'none', autoCorrect: false, autoComplete: 'off', placeholder: maskedKey }} /> : null}
    </View>
  )
}

function formatModelEntries(provider: AIProvider): string {
  return getProviderManualModels(provider).join('\n')
}

function normalizeAliasDrafts(aliases: readonly ModelAlias[]): ModelAlias[] {
  const byAlias = new Map<string, ModelAlias>()
  for (const entry of aliases) {
    const alias = entry.alias.trim()
    const model = entry.model.trim()
    if (!alias || !model || alias === model) continue
    byAlias.set(alias.toLowerCase(), { alias, model })
  }
  return Array.from(byAlias.values())
}

function ModelAliasEditor({ aliases, models, onChange }: { aliases: ModelAlias[]; models: string[]; onChange: (aliases: ModelAlias[]) => void }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const updateAlias = (index: number, updates: Partial<ModelAlias>) => {
    onChange(aliases.map((entry, entryIndex) => entryIndex === index ? { ...entry, ...updates } : entry))
  }
  return (
    <View style={{ padding: 10, gap: 9, ...panelCardStyle(colors) }}>
      <SectionHeader
        title={t('apiKeyPanel.modelAliases')}
        description={t('apiKeyPanel.modelAliasStructuredHelp')}
        action={
          <MiniAction label={t('apiKeyPanel.addAlias')} onPress={() => onChange([...aliases, { alias: '', model: models[0] ?? '' }])}>
            <AppIcon name="add" color={colors.textTertiary} size={15} />
          </MiniAction>
        }
      />
      {aliases.length ? aliases.map((entry, index) => (
        <View key={`alias-${index}`} style={{ gap: 7, padding: 9, ...panelCardStyle(colors, colors.ui.semantic.chrome.border) }}>
          <TextInput
            value={entry.alias}
            onChangeText={(alias) => updateAlias(index, { alias })}
            placeholder={t('apiKeyPanel.aliasDisplayName')}
            placeholderTextColor={colors.textTertiary}
            autoCapitalize="none"
            autoCorrect={false}
            style={{ minHeight: ISLE_MIN_TOUCH_TARGET, borderRadius: Math.min(colors.ui.radius.field, 8), paddingHorizontal: 11, color: colors.text, backgroundColor: colors.ui.input.background, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor: colors.ui.input.border, fontSize: 14, fontWeight: '700' }}
          />
          <TextInput
            value={entry.model}
            onChangeText={(model) => updateAlias(index, { model })}
            placeholder={t('apiKeyPanel.aliasTargetModel')}
            placeholderTextColor={colors.textTertiary}
            autoCapitalize="none"
            autoCorrect={false}
            style={{ minHeight: ISLE_MIN_TOUCH_TARGET, borderRadius: Math.min(colors.ui.radius.field, 8), paddingHorizontal: 11, color: colors.text, backgroundColor: colors.ui.input.background, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor: colors.ui.input.border, fontSize: 14, fontWeight: '700' }}
          />
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 7 }}>
            {models.slice(0, 5).map((model) => (
              <ChoiceButton key={`${index}:${model}`} label={getModelName(model)} active={entry.model === model} onPress={() => updateAlias(index, { model })} />
            ))}
            <MiniAction label={t('common.delete')} onPress={() => onChange(aliases.filter((_, entryIndex) => entryIndex !== index))}>
              <AppIcon name="delete" color={colors.ui.tone.danger.foreground} size={15} />
            </MiniAction>
          </View>
        </View>
      )) : <ApiKeyInlineEmpty label={t('apiKeyPanel.noModelAliases')} />}
    </View>
  )
}

function getRemoteModelIds(provider: AIProvider, allowedModels: string[]): string[] {
  const manual = new Set(getProviderManualModels(provider))
  const allowed = new Set(allowedModels)
  const seen = new Set<string>()
  return [
    ...provider.models,
    ...(provider.credentialGroups ?? []).flatMap((group) => group.availableModels ?? []),
    ...(provider.modelAvailability ?? []).map((item) => item.modelId),
  ]
    .map((model) => model.trim())
    .filter((model) => {
      if (!model || manual.has(model) || seen.has(model)) return false
      if (!allowed.has(model)) return false
      seen.add(model)
      return true
    })
}

function buildRemoteModelGroups(provider: AIProvider, allowedModels: string[], t: TFunction): TokenModelGroup[] {
  const manual = new Set(getProviderManualModels(provider))
  const allowed = new Set(allowedModels)
  const normalizeModels = (models: string[] | undefined): string[] => {
    const seen = new Set<string>()
    return (models ?? [])
      .map((model) => model.trim())
      .filter((model) => {
        if (!model || manual.has(model) || seen.has(model)) return false
        if (!allowed.has(model)) return false
        seen.add(model)
        return true
      })
  }
  const groups = (provider.credentialGroups ?? []).filter(group => group.enabled !== false).map((group, index): TokenModelGroup => ({
    id: group.id,
    label: group.label || t('apiKeyPanel.groupName', { index: index + 1 }),
    models: normalizeModels(group.availableModels),
    tone: group.lastModelSyncStatus === 'ok'
      ? 'success'
      : group.lastModelSyncStatus === 'bad'
        ? 'danger'
        : group.enabled ? 'warning' : 'muted',
    statusLabel: group.lastModelSyncStatus === 'bad'
      ? t('apiKeyPanel.syncFailed')
      : group.enabled ? undefined : t('apiKeyPanel.disabled'),
  }))
  if (groups.length) return groups
  const models = normalizeModels([
    ...provider.models,
    ...(provider.modelAvailability ?? []).map((item) => item.modelId),
  ])
  return models.length
    ? [{
      id: 'provider',
      label: t('apiKeyPanel.providerMergedModels'),
      models,
      tone: provider.lastModelSyncStatus === 'bad' ? 'danger' : provider.lastModelSyncStatus === 'ok' ? 'success' : 'muted',
      statusLabel: provider.lastModelSyncStatus === 'bad' ? t('apiKeyPanel.syncFailed') : undefined,
    }]
    : []
}

function ModelSummary({ remoteModels, remoteModelGroups, customModels, aliases, manualCount, selectableCount }: { remoteModels: string[]; remoteModelGroups: TokenModelGroup[]; customModels: string[]; aliases: NonNullable<AIProvider['modelAliases']>; manualCount: number; selectableCount: number }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const shownCustom = customModels.slice(0, 8)
  const hasRemoteGroupModels = remoteModelGroups.some((group) => group.models.length)
  if (!remoteModelGroups.length && !shownCustom.length && !aliases.length) {
    return (
      <ApiKeyEmptyRow icon={<AppIcon name="model" color={colors.textTertiary} size={15} />} label={t('apiKeyPanel.noModels')} />
    )
  }
  return (
    <View style={{ padding: 10, gap: 8, ...panelCardStyle(colors) }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7 }}>
        <MiniBadge label={t('apiKeyPanel.remoteModelShort', { count: remoteModels.length })} tone={remoteModels.length ? 'success' : 'muted'} />
        <MiniBadge label={t('apiKeyPanel.customModelShort', { count: manualCount })} tone={manualCount ? 'warning' : 'muted'} />
        <MiniBadge label={t('apiKeyPanel.aliasShort', { count: aliases.length })} tone={aliases.length ? 'warning' : 'muted'} />
        <MiniBadge label={t('apiKeyPanel.selectableModelShort', { count: selectableCount })} tone={selectableCount ? 'success' : 'muted'} />
      </View>
      {remoteModelGroups.length ? (
        <TokenModelGroupList groups={remoteModelGroups} />
      ) : null}
      {remoteModelGroups.length && !hasRemoteGroupModels ? (
        <ApiKeyInlineEmpty label={t('apiKeyPanel.noModels')} />
      ) : null}
      {shownCustom.length ? (
        <ModelChipGroup title={t('apiKeyPanel.customModels')} models={shownCustom} remaining={customModels.length - shownCustom.length} />
      ) : null}
      {aliases.length ? (
        <View style={{ gap: 5 }}>
          {aliases.slice(0, 4).map((alias) => (
            <View key={alias.alias} style={{ minHeight: 36, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>{alias.alias}</Text>
                <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '600', includeFontPadding: false }}>{alias.model}</Text>
              </View>
              <AppIcon name="back-next" color={colors.textTertiary} size={13} />
            </View>
          ))}
          {aliases.length > 4 ? <Text style={{ color: colors.textTertiary, fontSize: 14, fontWeight: '800' }}>+{aliases.length - 4}</Text> : null}
        </View>
      ) : null}
    </View>
  )
}

function TokenModelGroupList({ groups }: { groups: TokenModelGroup[] }) {
  return (
    <View style={{ gap: 8 }}>
      {groups.map((group) => (
        <TokenModelGroupPreview key={group.id} group={group} />
      ))}
    </View>
  )
}

function TokenModelGroupPreview({ group }: { group: TokenModelGroup }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const shownModels = group.models.slice(0, 6)
  return (
    <View style={{ gap: 7 }}>
      <View style={{ minHeight: 22, flexDirection: 'row', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
        <Text style={{ flex: 1, minWidth: 0, color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '700', includeFontPadding: false }}>
          {group.label}
        </Text>
        <MiniBadge label={t('apiKeyPanel.modelCount', { count: group.models.length })} tone={group.models.length ? group.tone : 'muted'} />
        {group.statusLabel ? <MiniBadge label={group.statusLabel} tone={group.tone} /> : null}
      </View>
      {shownModels.length ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7 }}>
          {shownModels.map((model) => <ModelChip key={`${group.id}:${model}`} label={getModelName(model)} />)}
          {group.models.length > shownModels.length ? <Text style={{ color: colors.textTertiary, fontSize: 14, fontWeight: '800' }}>+{group.models.length - shownModels.length}</Text> : null}
        </View>
      ) : (
        <ApiKeyInlineEmpty label={t('apiKeyPanel.noModels')} />
      )}
    </View>
  )
}

function RemoteModelChoiceGroups({ groups, onModelPress }: { groups: TokenModelGroup[]; onModelPress: (model: string) => void }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  return (
    <View style={{ gap: 10 }}>
      {groups.map((group) => {
        const shownModels = group.models.slice(0, 8)
        return (
          <View key={group.id} style={{ gap: 7 }}>
            <View style={{ minHeight: 22, flexDirection: 'row', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
              <Text style={{ flex: 1, minWidth: 0, color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '700', includeFontPadding: false }}>
                {group.label}
              </Text>
              <MiniBadge label={t('apiKeyPanel.modelCount', { count: group.models.length })} tone={group.models.length ? group.tone : 'muted'} />
            </View>
            {shownModels.length ? (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7 }}>
                {shownModels.map((model) => (
                  <ChoiceButton key={`${group.id}:${model}`} active={false} label={getModelName(model)} onPress={() => onModelPress(model)} />
                ))}
                {group.models.length > shownModels.length ? <Text style={{ color: colors.textTertiary, fontSize: 14, fontWeight: '800' }}>+{group.models.length - shownModels.length}</Text> : null}
              </View>
            ) : (
              <ApiKeyInlineEmpty label={t('apiKeyPanel.noModels')} />
            )}
          </View>
        )
      })}
    </View>
  )
}

function ModelChipGroup({ title, models, remaining }: { title: string; models: string[]; remaining: number }) {
  const { colors } = useAppTheme()
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: colors.textSecondary, fontSize: 14, fontWeight: '700' }}>{title}</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7 }}>
        {models.map((model) => <ModelChip key={model} label={getModelName(model)} />)}
        {remaining > 0 ? <Text style={{ color: colors.textTertiary, fontSize: 14, fontWeight: '800' }}>+{remaining}</Text> : null}
      </View>
    </View>
  )
}

function ModelChip({ label }: { label: string }) {
  const { colors } = useAppTheme()
  const { width, fontScale } = useWindowDimensions()
  const labelMaxWidth = Math.max(112, Math.min(180, width * 0.46))
  return (
    <View style={{ minHeight: 28, borderRadius: colors.ui.radius.chip, paddingHorizontal: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.monet ? colors.ui.semantic.surface.muted : colors.ui.semantic.surface.base, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.monet ? colors.material.stroke : colors.ui.semantic.chrome.border }}>
      <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '700', maxWidth: labelMaxWidth, includeFontPadding: false, textAlignVertical: 'center' }}>{label}</Text>
    </View>
  )
}

function ModelCapabilityEvidencePanel({ provider, modelId }: { provider: AIProvider; modelId?: string }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  if (!modelId) return null
  const matrix = buildProviderModelCapabilityMatrix(provider, modelId)
  const capabilities = PROVIDER_MODEL_CAPABILITY_KEYS.filter((key) => key !== 'responsesApi')
  return (
    <View style={{ padding: 10, gap: 8, ...panelCardStyle(colors) }}>
      <SectionHeader
        title={t('apiKeyPanel.modelCapabilityEvidence')}
      />
      <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>
        {getModelName(modelId)}
      </Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7 }}>
        {capabilities.map((key) => {
          const capability = matrix.capabilities.find((item) => item.capability === key)
          if (!capability) return null
          return (
            <ModelCapabilityEvidenceBadge
              key={key}
              label={t(`apiKeyPanel.modelCapability.${key}`)}
              supported={providerModelCapabilityCanBeSent(provider, modelId, key)}
            />
          )
        })}
      </View>
    </View>
  )
}

function ModelCapabilityEvidenceBadge({ label, supported }: { label: string; supported: boolean }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const tone = supported ? colors.ui.tone.success : colors.ui.tone.danger
  return (
    <View
      accessible
      accessibilityLabel={`${label}, ${t(`apiKeyPanel.modelCapabilityAvailability.${supported ? 'available' : 'unavailable'}`)}`}
      style={{ minHeight: 28, maxWidth: 176, borderRadius: Math.min(colors.ui.radius.chip, 8), paddingHorizontal: 9, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, backgroundColor: tone.background, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor: tone.border }}
    >
      <AppIcon name={supported ? 'check' : 'close'} color={tone.foreground} size={12} />
      <Text adjustsFontSizeToFit minimumFontScale={0.82} style={{ color: tone.foreground, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>
        {label}
      </Text>
    </View>
  )
}

function CapabilityToggle({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  const { colors } = useAppTheme()
  return (
    <IslePressable
      haptic
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked: active }}
      onPress={onPress}
      {...toggleKeyboardProps(onPress)}
      style={{
        minHeight: ISLE_MIN_TOUCH_TARGET,
        borderRadius: Math.min(colors.ui.radius.controlMiddle, 8),
        paddingHorizontal: 11,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 7,
        ...quietControlSurface(colors, active),
      }}
    >
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: active ? colors.ui.control.primaryForeground : colors.textTertiary }} />
      <Text style={{ color: active ? colors.ui.control.primaryForeground : colors.textSecondary, fontSize: 14, fontWeight: '800' }}>{label}</Text>
    </IslePressable>
  )
}

function buildCapabilitySummary(provider: AIProvider, preset: ReturnType<typeof getProviderPreset>, t: TFunction): string {
  const capabilities = provider.capabilities ?? preset.capabilities
  const matrix = buildProviderCapabilityMatrix(provider)
  const labels = [
    summarizeProviderCapabilityMatrix(matrix),
    summarizeProviderCapabilityMatrixDetails(provider, matrix),
    providerCapabilityLabelEnabled(provider, 'responsesApi', capabilities.responsesApi) ? t('apiKeyPanel.capability.responsesApi') : '',
    providerCapabilityLabelEnabled(provider, 'responsesWebSocket', capabilities.responsesWebSocket) ? t('apiKeyPanel.capability.responsesWebSocket') : '',
    providerCapabilityLabelEnabled(provider, 'remoteCompact', capabilities.remoteCompact) ? t('apiKeyPanel.capability.remoteCompact') : '',
    providerCapabilityLabelEnabled(provider, 'nativeSearch', capabilities.nativeSearch) ? t('apiKeyPanel.capability.nativeSearch') : '',
    providerCapabilityLabelEnabled(provider, 'embeddings', capabilities.embeddings) ? t('apiKeyPanel.capability.embeddings') : '',
  ].filter(Boolean)
  return labels.length ? labels.join(' · ') : t('apiKeyPanel.capabilityMatrix')
}

function providerCapabilityLabelEnabled(provider: AIProvider, capability: ProviderCompatibilityBehavior, enabled: boolean | undefined): boolean {
  return enabled === true && providerCompatibilityCapabilityCanBeSentForProvider(provider, capability, true)
}

function isProviderOperationAbort(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'name' in error && error.name === 'AbortError'
}

function IconIsleChip({ label, children, tone, onPress, disabled = false }: { label: string; children: ReactNode; tone: 'default' | 'mint' | 'danger'; onPress: (event: GestureResponderEvent) => void; disabled?: boolean }) {
  const { colors } = useAppTheme()
  const toneToken = tone === 'mint' ? colors.ui.tone.success : tone === 'danger' ? colors.ui.tone.danger : colors.ui.tone.neutral
  return (
    <IslePressable haptic accessibilityLabel={label} disabled={disabled} onPress={onPress} style={{ width: ISLE_MIN_TOUCH_TARGET, height: ISLE_MIN_TOUCH_TARGET, borderRadius: Math.min(colors.ui.radius.controlMiddle, 8), alignItems: 'center', justifyContent: 'center', backgroundColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : toneToken.background, borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth, borderColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : toneToken.border }}>
      {children}
    </IslePressable>
  )
}

function MiniAction({ testID, label, accessibilityLabel = label, children, active = false, expanded, disabled = false, onPress }: {
  testID?: string; label: string; accessibilityLabel?: string; children?: ReactNode; active?: boolean; expanded?: boolean; disabled?: boolean; onPress: (event: GestureResponderEvent) => void
}) {
  const { colors } = useAppTheme()
  const accessibilityState = expanded === undefined ? { selected: active, disabled } : { expanded, disabled }
  return (
    <IslePressable testID={testID} haptic accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={accessibilityState} disabled={disabled} onPress={onPress} style={{ minHeight: ISLE_MIN_TOUCH_TARGET, maxWidth: '100%', flexShrink: 1, borderRadius: Math.min(colors.ui.radius.controlLarge, 8), paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 5, ...quietControlSurface(colors, active), opacity: disabled ? 0.5 : 1 }}>
      {children}
      <Text style={{ flexShrink: 1, color: active ? colors.ui.control.primaryForeground : colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>{label}</Text>
    </IslePressable>
  )
}

function ActionButton({ label, busy = false, secondary = false, disabled = false, onPress }: { label: string; busy?: boolean; secondary?: boolean; disabled?: boolean; onPress: (event: GestureResponderEvent) => void }) {
  return (
    <IsleButton
      label={label}
      tone={secondary ? 'soft' : 'primary'}
      disabled={disabled}
      busy={busy}
      icon={busy ? foreground => <HighFrameSpinner color={foreground} size={16} /> : undefined}
      onPress={onPress}
      style={{ flexGrow: 1 }}
    />
  )
}

function providerEditVersion(provider: AIProvider): string {
  return JSON.stringify([provider.id, provider.name, provider.baseUrl, provider.type, provider.credentialMode, provider.tokenPlanRegion, initialProviderPresetId(provider), initialProviderWireProtocol(provider), formatModelEntries(provider), provider.modelAliases ?? [], withoutProviderCredentialHealth(provider).credentialGroups ?? [], provider.modelParameterOverrides, provider.modelDeploymentOverrides, provider.capabilities, provider.clientCompatibilityProfile, provider.credentialSelection, provider.enabledModels])
}

function connectionOrigin(provider: AIProvider): string | undefined {
  return providerSettingsEndpointOrigin({ baseUrl: getProviderEffectiveBaseUrl({ ...provider, baseUrl: sanitizeProviderBaseUrl(provider.baseUrl) }) })
}
