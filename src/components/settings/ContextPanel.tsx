import { SettingsTaskWorkspace } from './SettingsTaskWorkspace'
import { SettingsSection, useSettingsTarget } from './SettingsSection'
import { useSettingsDraft, useSettingsLifetime } from './SettingsEditBoundary'
import { useWebDialogReturnFocus } from './useWebDialogReturnFocus'
import { SettingsHelpButton } from './SettingsHelp'
import { SavedSettingsField, useSettingsFieldSession } from './SettingsFieldSession'
import { ToolDeclarationSettings } from './ToolDeclarationSettings'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { useFocusEffect } from 'expo-router'
import { Platform, StyleSheet, View, type GestureResponderEvent } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { ContextAssetCard as ItemRow, ContextAssetList as ContextList } from './ContextAssetCard'
import { MotiView } from 'moti'
import { useTranslation } from 'react-i18next'
import { AppIcon } from '@/components/ui/AppIcon'
import { describeUserFacingError, extractUserFacingErrorDetail, userFacingErrorDetail } from '@/core'
import type { KnowledgeDocument, LocalRagModelCapability, MemoryItem, RagEvaluationLog, RagIndexingJobStatus } from '@/types/contextContracts'
import type { AIProvider } from '@/types/providerContracts'
import type { Settings } from '@/types/settingsContracts'
import { snapshotProviderConfiguration } from '@/modules/providers'
import { importKnowledgeFile, importKnowledgePlainText } from '@/bootstrap/knowledgeDocumentImportRuntime'
import {
  clearKnowledgeRecords,
  deleteKnowledgeDocumentRecords,
  knowledgeRepository,
} from '@/bootstrap/knowledgeRepository'
import {
  deleteDownloadedLocalEmbeddingModel,
  downloadLocalEmbeddingModel,
  formatModelBytes,
  listLocalEmbeddingModelViews,
  reviewLocalEmbeddingModelStateRecovery,
  type LocalEmbeddingDownloadProgress,
  type LocalEmbeddingModelView,
} from '@/bootstrap/localModelRuntime'
import { clearRagQueryCaches, listRagEmbeddingJobs, loadRagDebugSnapshot, loadRagEmbeddingJobSummary, rebuildRagKnowledgeEmbeddings, runRagGoldEvaluation } from '@/bootstrap/knowledgeRagEvaluation'
import {
  KnowledgeRepositoryConflictError,
  LocalModelStateDataError,
  LocalModelStateRecoveryConflictError,
  findCompetingMemoryFacts,
  isDownloadableLocalModel,
  knowledgeMemoryReviewMutationOptions,
  snapshotKnowledgeMemory,
  localCapabilityEnabled,
  splitLocalModelViews,
  type KnowledgeDocumentImportIdentity,
  type KnowledgeDocumentRecord,
  type KnowledgeLocalSource,
  type KnowledgeMemoryMutationOptions,
  type KnowledgeMemoryRecord,
  type RagEvaluationRun,
} from '@/modules/knowledge'
import { useAppTheme } from '@/hooks/useAppTheme'
import { glassShadowStyle } from '@/components/ui/isle/glassShadowStyle'
import { useSettingsStore } from '@/store/settingsStore'
import { normalizeSettingsToolDeclarationMode } from '@/modules/settings'
import { SEARCH_DIAGNOSTIC_QUERY, SEARCH_PROVIDER_OPTIONS, legacySearchModeForProvider, resolveSearchProvider } from '@/modules/integrations'
import { SEARCH_PROVIDER_CREDENTIAL_FIELDS, searchProviderCredentialPresentation, searchProviderLabel } from '@/presentation/features/settings/searchProviderPresentation'
import { filterAndSortKnowledgeDocuments, filterAndSortMemories, hasKnowledgeAssetFilters, hasMemoryAssetFilters, knowledgeAssetEmptyMessage, memoryAssetEmptyMessage, type KnowledgeSortMode, type KnowledgeStatusFocus, type MemorySortMode, type MemoryStatusFocus } from '@/services/contextAssetFilters'
import { capabilityLabel, formatKnowledgeKilobytes, formatKnowledgeMeta } from '@/services/contextAssetFormatters'
import { ISLE_MIN_TOUCH_TARGET, IsleButton, IsleChip, IsleField, IslePressable, IsleProgress, IsleToggle, useIsleDialog } from '@/components/ui/isle'
import { switchKeyboardProps as toggleKeyboardProps } from '@/components/ui/isle/switchKeyboard'
import { getPolicyPreferredProviderModel } from '@/bootstrap/providerModelAccess'
import { filterPendingMemoriesForReview, buildMemoryReviewSummary, type MemoryReviewQueueFocus } from '@/utils/memoryReview'
import { buildKnowledgeRecoverySummary } from '@/utils/knowledgeRecovery'
import { useMotionPreference } from '@/hooks/useMotionPreference'
import { motionTokens } from '@/theme/animation'
import { flushPersistedSettings } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import { KnowledgeImportSection } from '@/components/settings/KnowledgeImportSection'
import { runContextSelfTest as runContextSelfTestScenario, type ContextSelfTestStep } from '@/services/contextSelfTest'
import { ContextDiagnosticsSection } from '@/components/settings/ContextDiagnosticsSection'
import { MemoryReviewSection } from '@/components/settings/MemoryReviewSection'
import { ManualMemorySection } from '@/components/settings/ManualMemorySection'
import { MemoryCorrectionSection } from '@/components/settings/MemoryCorrectionSection'
import { saveManualMemory } from '@/bootstrap/manualMemory'
import { MemoryBatchReview } from './MemoryBatchReview'
import { SettingsSummaryStrip, type SettingsSummaryItem } from '@/components/settings/SettingsSummaryStrip'
import { ContextSettingsLead } from '@/components/settings/theme-experiences/ContextSettingsExperiences'

interface ContextPanelProps {
  providers: AIProvider[]
  section?: 'all' | 'context' | 'memory' | 'knowledge'
  focus?: 'import' | 'review'
  onOpenKnowledge?: (documentId: string) => void
}

interface SelfTestResult {
  ranAt: number
  steps: ContextSelfTestStep[]
}

type SearchConfigDraft = [tavily: string, google: string, bing: string, custom: string, cx: string, endpoint: string]

type KnowledgeIndexOperation = { controller: AbortController; phase: 'running' | 'readback' }
type KnowledgeImportReview = {
  identity: KnowledgeDocumentImportIdentity
  draft?: { title: string; text: string }
} & ({ outcome: 'committed'; message: string; reused: boolean } | { outcome: 'failed' | 'conflict' | 'cancelled' })

function matchesImport(document: KnowledgeDocumentRecord, identity: KnowledgeDocumentImportIdentity) {
  return document.id === identity.id && document.contentHash === identity.contentHash
    && document.createdAt === identity.createdAt && document.chunkCount > 0
}

type LocalModelOperationKind = 'download' | 'enable' | 'delete'
type LocalModelSettingsRevision = { settings: Settings; key: string }
type LocalModelOperation = {
  controller: AbortController
  kind: LocalModelOperationKind | 'save' | 'state-reset'
  modelId: string
  phase: 'review' | 'running' | 'persistence' | 'readback'
  savedSettings?: LocalModelSettingsRevision
}
type MemoryReviewOperation = {
  controller: AbortController
  phase: 'review' | 'running'
}

function localModelSelectionKey(settings: Settings): string {
  return JSON.stringify({
    embeddingMode: settings.embeddingMode,
    localEmbeddingModelId: settings.localEmbeddingModelId,
    localEmbeddingModelSource: settings.localEmbeddingModelSource,
  })
}

function localModelConsentKey(settings: Settings): string {
  return JSON.stringify([localModelSelectionKey(settings), settings.localModelDownloadMirrorBaseUrl])
}

const contextChipPressableStyle = { minHeight: 44, justifyContent: 'center' as const }
const localModelActionStyle = {
  minHeight: 44,
  paddingHorizontal: 14,
  alignItems: 'center' as const,
  justifyContent: 'center' as const,
}
const fullWidthActionStyle = {
  minHeight: 44,
  alignItems: 'center' as const,
  justifyContent: 'center' as const,
}
const itemRowActionStyle = {
  minHeight: 44,
  paddingHorizontal: 14,
  alignItems: 'center' as const,
  justifyContent: 'center' as const,
}
const memoryPreviewLimit = 6
const knowledgePreviewLimit = 6

type ContextMemoryRecord = KnowledgeMemoryRecord & { status: MemoryItem['status'] }

async function listMemories(statuses: MemoryItem['status'][]): Promise<ContextMemoryRecord[]> {
  return [...await knowledgeRepository.listMemories({ statuses })]
}

async function listKnowledgeDocuments(): Promise<KnowledgeDocumentRecord[]> {
  return [...await knowledgeRepository.listDocuments()]
}

const deleteMemory = (memory: KnowledgeMemoryRecord, signal: AbortSignal) => knowledgeRepository.deleteMemory(memory.id, { expectedMemory: snapshotKnowledgeMemory(memory), signal })
const clearMemories = (memories: readonly KnowledgeMemoryRecord[], signal: AbortSignal) => knowledgeRepository.clearMemories({ expectedMemories: memories.map(snapshotKnowledgeMemory), signal })
const deleteKnowledgeDocument = (document: KnowledgeDocumentRecord, signal: AbortSignal) => deleteKnowledgeDocumentRecords(document.id, { expectedDocument: { ...document }, signal })
const clearKnowledge = (documents: readonly KnowledgeDocumentRecord[], signal: AbortSignal) => clearKnowledgeRecords({ expectedDocuments: documents.map(document => ({ ...document })), signal })

function primaryActionSurface(colors: ReturnType<typeof useAppTheme>['colors']) {
  return {
    backgroundColor: colors.ui.control.primaryBackground,
    borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth,
    borderColor: colors.ui.control.primaryBorder,
    borderRadius: Math.min(colors.ui.radius.controlLarge, 8),
  }
}

function secondaryActionSurface(colors: ReturnType<typeof useAppTheme>['colors']) {
  return {
    backgroundColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted,
    borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth,
    borderColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.monet ? colors.material.stroke : colors.ui.semantic.chrome.border,
    borderRadius: Math.min(colors.ui.radius.controlLarge, 8),
  }
}

function rowActionSurface(colors: ReturnType<typeof useAppTheme>['colors']) {
  return {
    backgroundColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.monet ? colors.ui.semantic.surface.muted : colors.ui.semantic.surface.base,
    borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth,
    borderColor: colors.ui.liquidGlass ? colors.ui.actionBar.itemBorder : colors.ui.monet ? colors.material.stroke : colors.ui.semantic.chrome.border,
    borderRadius: Math.min(colors.ui.radius.controlMiddle, 8),
  }
}

function assetCardSurface(colors: ReturnType<typeof useAppTheme>['colors'], borderColor = colors.material.stroke) {
  const resolvedBorderColor = colors.ui.monet
    ? borderColor
    : borderColor === colors.material.stroke
      ? colors.ui.liquidGlass
        ? colors.ui.actionBar.itemBorder
        : colors.ui.semantic.chrome.border
      : borderColor
  return {
    borderRadius: Math.min(colors.ui.radius.card, 8),
    backgroundColor: colors.ui.liquidGlass ? colors.ui.semantic.chrome.background : colors.ui.semantic.surface.base,
    borderWidth: colors.ui.monet ? 1 : StyleSheet.hairlineWidth,
    borderColor: resolvedBorderColor,
    shadowColor: colors.ui.control.shadow,
    shadowOpacity: 0,
    shadowRadius: 0,
    shadowOffset: { width: 0, height: 0 },
    elevation: 0,
  }
}

function countMemoryStatuses(memories: MemoryItem[]) {
  return memories.reduce((counts, memory) => {
    if (memory.status === 'pending') counts.pending += 1
    else if (memory.status === 'active') counts.active += 1
    else if (memory.status === 'disabled') counts.disabled += 1
    return counts
  }, { pending: 0, active: 0, disabled: 0 })
}

function countKnowledgeStatuses(documents: KnowledgeDocument[]) {
  return documents.reduce((counts, document) => {
    if (document.status === 'extracting') counts.indexing += 1
    else if (document.status === 'error') counts.failed += 1
    else if (document.status === 'ready' && document.chunkCount > 0) counts.ready += 1
    else if (document.status === 'ready') counts.empty += 1
    return counts
  }, { ready: 0, indexing: 0, failed: 0, empty: 0 })
}

export function ContextPanel(props: ContextPanelProps) {
  // A different catalog cannot settle the previous section's pending reads or writes.
  return <ContextPanelBody key={props.section ?? 'all'} {...props} />
}

function ContextPanelBody({ providers, section = 'all', focus, onOpenKnowledge }: ContextPanelProps) {
  const { colors, canonicalThemeId } = useAppTheme()
  const { t, i18n } = useTranslation()
  const dialog = useIsleDialog()
  const lifetime = useSettingsLifetime()
  const motion = useMotionPreference(true)
  const { width, fontScale } = useWorkspaceViewport()
  const scaledWidth = width / fontScale
  const compact = scaledWidth < 390
  const singleProfileColumn = scaledWidth < 320
  const profileBasis = singleProfileColumn ? '100%' : scaledWidth < 600 ? '46%' : '22%'
  const settings = useSettingsStore((state) => state.settings)
  const updateSettings = useSettingsStore((state) => state.updateSettings)
  const getTavilyApiKey = useSettingsStore((state) => state.getTavilyApiKey)
  const setTavilyApiKey = useSettingsStore((state) => state.setTavilyApiKey)
  const getGoogleSearchApiKey = useSettingsStore((state) => state.getGoogleSearchApiKey)
  const setGoogleSearchApiKey = useSettingsStore((state) => state.setGoogleSearchApiKey)
  const getBingSearchApiKey = useSettingsStore((state) => state.getBingSearchApiKey)
  const setBingSearchApiKey = useSettingsStore((state) => state.setBingSearchApiKey)
  const getCustomSearchApiKey = useSettingsStore((state) => state.getCustomSearchApiKey)
  const setCustomSearchApiKey = useSettingsStore((state) => state.setCustomSearchApiKey)
  const getPrimaryConfiguredProvider = useSettingsStore((state) => state.getPrimaryConfiguredProvider)
  const [tavilyKey, setTavilyKey] = useState('')
  const [googleSearchKey, setGoogleSearchKey] = useState('')
  const [bingSearchKey, setBingSearchKey] = useState('')
  const [customSearchKey, setCustomSearchKey] = useState('')
  const [googleSearchCxDraft, setGoogleSearchCxDraft] = useState(settings.googleSearchCx ?? '')
  const [customSearchEndpointDraft, setCustomSearchEndpointDraft] = useState(settings.customSearchEndpoint ?? '')
  const fieldSession = useSettingsFieldSession()
  const mirrorEntry = fieldSession.entries.localModelDownloadMirrorBaseUrl
  const mirrorStatus = t(mirrorEntry?.error ? 'settingsWorkspace.error' : mirrorEntry ? 'settingsWorkspace.unsaved' : settings.localModelDownloadMirrorBaseUrl ? 'settingsWorkspace.custom' : 'settingsWorkspace.default')
  const [saved, setSaved] = useState(false)
  const [keysReady, setKeysReady] = useState(false)
  const [keysLoadError, setKeysLoadError] = useState(false)
  const [keysLoadRequest, setKeysLoadRequest] = useState(0)
  const [keysSaving, setKeysSaving] = useState(false)
  const keysSaveLock = useRef(false)
  const searchSaveFeedbackKey = useId()
  const searchSaveFeedbackPending = useRef(false)
  const keysBaseline = useRef<string[]>([])
  const keysDraft = useRef<SearchConfigDraft>([tavilyKey, googleSearchKey, bingSearchKey, customSearchKey, googleSearchCxDraft, customSearchEndpointDraft])
  const readSearchDirty = () => keysReady && keysDraft.current.some((value, index) => value !== keysBaseline.current[index])
  const keysDirty = readSearchDirty()
  function replaceSearchDraft(next: SearchConfigDraft) {
    if (next.some((value, index) => value !== keysDraft.current[index])) keysDraft.current = next
    setTavilyKey(next[0]); setGoogleSearchKey(next[1]); setBingSearchKey(next[2]); setCustomSearchKey(next[3])
    setGoogleSearchCxDraft(next[4]); setCustomSearchEndpointDraft(next[5])
  }
  function changeSearchDraft(index: 0 | 1 | 2 | 3 | 4 | 5, value: string) {
    markSearchConfigEdited()
    const next: SearchConfigDraft = [...keysDraft.current]
    next[index] = value
    replaceSearchDraft(next)
  }
  function followSearchSetting(index: 4 | 5, value: string) {
    if (readSearchDirty()) return
    keysBaseline.current[index] = value
    const next: SearchConfigDraft = [...keysDraft.current]
    next[index] = value
    replaceSearchDraft(next)
  }
  function discardSearchDraft() {
    const [tavily = '', google = '', bing = '', custom = '', cx = '', endpoint = ''] = keysBaseline.current
    replaceSearchDraft([tavily, google, bing, custom, cx, endpoint])
  }
  const requestSearchDiscard = useSettingsDraft(keysDirty, keysSaving, discardSearchDraft, keysDraft.current,
    () => keysDraft.current, readSearchDirty)
  const savedResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [memories, setMemories] = useState<ContextMemoryRecord[]>([])
  const [documents, setDocuments] = useState<KnowledgeDocumentRecord[]>([])
  const [catalogState, setCatalogState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const catalogRead = useRef(0)
  const modelCatalogRead = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => {
    catalogRead.current += 1
    modelCatalogRead.current?.abort()
    modelCatalogRead.current = undefined
  }, [])
  const [assetBusy, setAssetBusy] = useState(false)
  const rememberModelFocus = useWebDialogReturnFocus(assetBusy, dialog)
  const [assetError, setAssetError] = useState<'failed' | 'conflict' | 'readback' | null>(null)
  const assetFeedbackKey = useId()
  const assetFeedbackPending = useRef(false)
  const assetFeedbackReadback = useRef(false)
  const assetLock = useRef(false)
  const assetReadbackRequiredRef = useRef(true)
  const [assetReadbackRequired, setAssetReadbackRequired] = useState(true)
  const modelReadbackRequiredRef = useRef(false)
  const [modelReadbackRequired, setModelReadbackRequired] = useState(false)
  const modelSelectionSaveRequiredRef = useRef(false)
  const [modelSelectionSaveRequired, setModelSelectionSaveRequired] = useState(false)
  useSettingsDraft(false, assetBusy || modelSelectionSaveRequired, () => undefined)
  const [embeddingJobs, setEmbeddingJobs] = useState<{ running: number; error: number } | null>(null)
  const [indexingJobs, setIndexingJobs] = useState<RagIndexingJobStatus[]>([])
  const [ragLogs, setRagLogs] = useState<RagEvaluationLog[]>([])
  const [ragEvaluating, setRagEvaluating] = useState(false)
  const [ragEvaluation, setRagEvaluation] = useState<RagEvaluationRun | null>(null)
  const [clearingRagCache, setClearingRagCache] = useState(false)
  const diagnosticOperationRef = useRef<(KnowledgeIndexOperation & { kind: 'evaluation' | 'cache' }) | null>(null)
  const diagnosticReadbackRequiredRef = useRef(false)
  const [diagnosticReadbackRequired, setDiagnosticReadbackRequired] = useState(false)
  const [ragEvaluationCanCancel, setRagEvaluationCanCancel] = useState(false)
  const [cancellingRagEvaluation, setCancellingRagEvaluation] = useState(false)
  const [ragEvaluationCancelled, setRagEvaluationCancelled] = useState(false)
  const [localModels, setLocalModels] = useState<LocalEmbeddingModelView[]>([])
  const [modelCatalogState, setModelCatalogState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [modelStateInvalid, setModelStateInvalid] = useState(false)
  const modelStateInvalidRef = useRef(false)
  const localModelRevisionsRef = useRef(new Map<string, { key: string }>())
  const localModelCatalogReadyRef = useRef(false)
  const modelSelectionRevisionRef = useRef({ key: localModelSelectionKey(settings) })
  const modelConsentRevisionRef = useRef({ key: localModelConsentKey(settings) })
  const modelSettingsRevisionRef = useRef<LocalModelSettingsRevision>({ settings, key: JSON.stringify(settings) })
  function observeLocalModelSettings(current: Settings) {
    const selectionKey = localModelSelectionKey(current)
    const consentKey = localModelConsentKey(current)
    if (modelSelectionRevisionRef.current.key !== selectionKey) modelSelectionRevisionRef.current = { key: selectionKey }
    if (modelConsentRevisionRef.current.key !== consentKey) modelConsentRevisionRef.current = { key: consentKey }
    const key = JSON.stringify(current)
    if (modelSettingsRevisionRef.current.settings !== current || modelSettingsRevisionRef.current.key !== key) {
      modelSettingsRevisionRef.current = { settings: current, key }
    }
  }
  observeLocalModelSettings(settings)
  useEffect(() => useSettingsStore.subscribe(state => observeLocalModelSettings(state.settings)), [])
  const modelOperationRef = useRef<LocalModelOperation | null>(null)
  const memoryReviewOperationRef = useRef<MemoryReviewOperation | null>(null)
  const modelPanelFocusedRef = useRef(false)
  useFocusEffect(useCallback(() => {
    modelPanelFocusedRef.current = true
    const retire = () => {
      const modelOperation = modelOperationRef.current
      if (modelOperation?.phase === 'review') modelOperation.controller.abort()
      const memoryOperation = memoryReviewOperationRef.current
      if (memoryOperation?.phase === 'review') memoryOperation.controller.abort()
    }
    retire()
    return () => {
      modelPanelFocusedRef.current = false
      retire()
    }
  }, []))
  const [busyModelAction, setBusyModelAction] = useState<{ modelId: string; kind: LocalModelOperationKind } | null>(null)
  const [modelDownloadCanCancel, setModelDownloadCanCancel] = useState(false)
  const [cancellingModelDownload, setCancellingModelDownload] = useState(false)
  const [modelDownloadCancelled, setModelDownloadCancelled] = useState(false)
  const [downloadProgress, setDownloadProgress] = useState<LocalEmbeddingDownloadProgress | null>(null)
  const [rebuilding, setRebuilding] = useState(false)
  const [rebuildReadbackRequired, setRebuildReadbackRequired] = useState(false)
  const rebuildReadbackRequiredRef = useRef(false)
  const rebuildOperationRef = useRef<KnowledgeIndexOperation | null>(null)
  const [rebuildCanCancel, setRebuildCanCancel] = useState(false)
  const [cancellingRebuild, setCancellingRebuild] = useState(false)
  const [rebuildCancelled, setRebuildCancelled] = useState(false)
  const [importing, setImporting] = useState(false)
  const importOperationRef = useRef<KnowledgeIndexOperation | null>(null)
  const pendingImportReview = useRef<KnowledgeImportReview | null>(null)
  const savedPaste = useRef<KnowledgeDocumentImportIdentity | null>(null)
  const [existingImport, setExistingImport] = useState<KnowledgeDocumentImportIdentity>()
  const [incompleteImport, setIncompleteImport] = useState<KnowledgeDocumentImportIdentity>()
  const [cancellingImport, setCancellingImport] = useState(false)
  const [importCancelled, setImportCancelled] = useState(false)
  const [importReadbackRequired, setImportReadbackRequired] = useState(false)
  const importReadbackRequiredRef = useRef(false)
  const [importCanCancel, setImportCanCancel] = useState(false)
  const [selfTesting, setSelfTesting] = useState(false)
  const selfTestOperationRef = useRef<KnowledgeIndexOperation | null>(null)
  const [selfTestCanCancel, setSelfTestCanCancel] = useState(false)
  const [cancellingSelfTest, setCancellingSelfTest] = useState(false)
  const [selfTestCancelled, setSelfTestCancelled] = useState(false)
  const [selfTestReadbackRequired, setSelfTestReadbackRequired] = useState(false)
  const selfTestReadbackRequiredRef = useRef(false)
  const [confirmingMemories, setConfirmingMemories] = useState(false)
  const [editingMemory, setEditingMemory] = useState<KnowledgeMemoryRecord | null>(null)
  const editingMemoryRef = useRef<KnowledgeMemoryRecord | null>(null)
  function closeMemoryEditor() { editingMemoryRef.current = null; setEditingMemory(null) }
  const [showAllMemories, setShowAllMemories] = useState(false)
  const [showAllKnowledge, setShowAllKnowledge] = useState(false)
  const [memoryFilter, setMemoryFilter] = useState('')
  const [knowledgeFilter, setKnowledgeFilter] = useState('')
  const [memoryStatusFocus, setMemoryStatusFocus] = useState<MemoryStatusFocus>('all')
  const [memoryReviewFocus, setMemoryReviewFocus] = useState<MemoryReviewQueueFocus>('all')
  const [knowledgeStatusFocus, setKnowledgeStatusFocus] = useState<KnowledgeStatusFocus>('all')
  const [memorySortMode, setMemorySortMode] = useState<MemorySortMode>('updated')
  const [knowledgeSortMode, setKnowledgeSortMode] = useState<KnowledgeSortMode>('updated')
  const [selfTestResult, setSelfTestResult] = useState<SelfTestResult | null>(null)
  const [plainTitle, setPlainTitle] = useState('')
  const [plainText, setPlainText] = useState('')
  const plainDraft = useRef({ title: plainTitle, text: plainText })
  function changePlainDraft(next: { title: string; text: string }) {
    if (plainDraft.current.title !== next.title || plainDraft.current.text !== next.text) {
      plainDraft.current = next
      savedPaste.current = null
      setExistingImport(undefined)
    }
    setPlainTitle(next.title)
    setPlainText(next.text)
  }
  const clearPlainDraft = () => changePlainDraft({ title: '', text: '' })
  const reviewedPlainDraft = plainDraft.current
  const target = useSettingsTarget()
  const [activeContextSection, setActiveContextSection] = useState<'search' | 'rag' | 'credentials' | 'tools' | null>(target === 'tool-declarations' ? 'tools' : null)
  const [ragTechniquesOpen, setRagTechniquesOpen] = useState(false)
  const [localModelsOpen, setLocalModelsOpen] = useState(false)
  useEffect(() => {
    if (target === 'rag-profile' || target === 'local-model-mirror') setActiveContextSection('rag')
    if (target === 'local-model-mirror') setLocalModelsOpen(true)
    if (target === 'search-provider') setActiveContextSection('search')
    if (target === 'tool-declarations') setActiveContextSection('tools')
  }, [target])
  const [knowledgeToolsOpen, setKnowledgeToolsOpen] = useState<boolean | undefined>()
  const showContext = section === 'all' || section === 'context'
  const showMemory = section === 'all' || section === 'memory'
  const showKnowledge = section === 'all' || section === 'knowledge'
  const hasUnsavedPaste = () => showKnowledge && !savedPaste.current && Boolean(plainDraft.current.title || plainDraft.current.text)
  useSettingsDraft(hasUnsavedPaste(), importing, clearPlainDraft, plainDraft.current, () => plainDraft.current, hasUnsavedPaste)
  const pendingMemories = useMemo(() => memories.filter((memory) => memory.status === 'pending'), [memories])
  const memoryReviewSummary = useMemo(() => buildMemoryReviewSummary(memories), [memories])
  const memoryStatusCounts = useMemo(() => countMemoryStatuses(memories), [memories])
  const knowledgeStatusCounts = useMemo(() => countKnowledgeStatuses(documents), [documents])
  const knowledgeRecoverySummary = useMemo(() => buildKnowledgeRecoverySummary(documents, indexingJobs), [documents, indexingJobs])
  const sortedMemories = useMemo(() => filterAndSortMemories(memories, {
    statusFocus: memoryStatusFocus,
    reviewFocus: memoryReviewFocus,
    filter: memoryFilter,
    sortMode: memorySortMode,
  }), [memories, memoryFilter, memoryReviewFocus, memorySortMode, memoryStatusFocus])
  const sortedDocuments = useMemo(() => filterAndSortKnowledgeDocuments(documents, {
    statusFocus: knowledgeStatusFocus,
    filter: knowledgeFilter,
    sortMode: knowledgeSortMode,
    language: i18n.language,
  }), [documents, knowledgeFilter, knowledgeSortMode, knowledgeStatusFocus, i18n.language])

  useEffect(() => () => {
    importOperationRef.current?.controller.abort()
    importOperationRef.current = null
    rebuildOperationRef.current?.controller.abort()
    rebuildOperationRef.current = null
    selfTestOperationRef.current?.controller.abort()
    selfTestOperationRef.current = null
    diagnosticOperationRef.current?.controller.abort()
    diagnosticOperationRef.current = null
    if (savedResetTimerRef.current) clearTimeout(savedResetTimerRef.current)
    savedResetTimerRef.current = null
  }, [])
  useEffect(() => { followSearchSetting(4, settings.googleSearchCx ?? '') }, [settings.googleSearchCx])
  useEffect(() => { followSearchSetting(5, settings.customSearchEndpoint ?? '') }, [settings.customSearchEndpoint])
  const filteredMemories = sortedMemories
  const filteredDocuments = sortedDocuments
  const visibleMemories = showAllMemories ? sortedMemories : sortedMemories.slice(0, memoryPreviewLimit)
  const visibleDocuments = showAllKnowledge ? sortedDocuments : sortedDocuments.slice(0, knowledgePreviewLimit)
  const hasMemoryFilters = hasMemoryAssetFilters(memoryStatusFocus, memoryReviewFocus, memoryFilter)
  const hasKnowledgeFilters = hasKnowledgeAssetFilters(knowledgeStatusFocus, knowledgeFilter)
  const filteredPendingMemories = useMemo(() => sortedMemories.filter((memory) => memory.status === 'pending'), [sortedMemories])
  const canConfirmFilteredMemories = hasMemoryFilters && filteredPendingMemories.length > 0
  const canRejectFilteredMemories = (hasMemoryFilters || memoryReviewFocus !== 'all') && filteredPendingMemories.length > 0
  const memoryEmptyMessage = memoryAssetEmptyMessage(memoryStatusFocus, memoryFilter, t)
  const knowledgeEmptyMessage = knowledgeAssetEmptyMessage(knowledgeStatusFocus, knowledgeFilter, t)
  const { downloadable: downloadableLocalModels, planned: plannedLocalCapabilities } = useMemo(() => splitLocalModelViews(localModels), [localModels])
  const searchProvider = resolveSearchProvider(settings)
  const searchCredentialPresentation = searchProviderCredentialPresentation(searchProvider)
  const searchCredentialsAvailable = searchCredentialPresentation.fields.length > 0
    || searchCredentialPresentation.showEndpoint
    || searchCredentialPresentation.showBearerKey
  const searchCredentialsConfiguredCount = [
    ...searchCredentialPresentation.fields.map((field) => searchCredentialFieldValue(field.id)),
    ...(searchCredentialPresentation.showEndpoint ? [customSearchEndpointDraft] : []),
    ...(searchCredentialPresentation.showBearerKey ? [customSearchKey] : []),
  ].filter((value) => value?.trim()).length
  const searchProviderOpen = activeContextSection === 'search'
  const searchCredentialsExpanded = activeContextSection === 'credentials'
  const ragSettingsExpanded = activeContextSection === 'rag'
  const ragSettingsSummary = [
    (settings.ragMode ?? 'hybrid') === 'hybrid' ? t('contextPanel.ragHybrid') : (settings.ragMode ?? 'hybrid') === 'fts' ? t('contextPanel.ragFts') : t('contextPanel.ragOff'),
    t(`contextPanel.ragProfiles.${settings.ragProfile ?? 'balanced'}`),
    (settings.embeddingMode ?? 'hybrid') === 'hybrid' ? t('contextPanel.embeddingHybrid') : (settings.embeddingMode ?? 'hybrid') === 'provider' ? t('contextPanel.embeddingProvider') : t('contextPanel.embeddingLocal'),
    ...(mirrorEntry ? [mirrorStatus] : []),
  ].join(' · ')
  const enabledTechniqueCount = [
    settings.ragQueryRewriteEnabled !== false,
    settings.ragHydeEnabled !== false,
    settings.ragFlareEnabled !== false,
    settings.ragCrossEncoderEnabled !== false,
    settings.ragLlmlinguaEnabled !== false,
    settings.ragRaptorEnabled !== false,
    settings.ragGraphEnabled !== false,
    settings.ragColbertEnabled !== false,
  ].filter(Boolean).length
  const activeLocalModelCount = localModels.filter((model) => model.active).length
  const contextSummaryItems: SettingsSummaryItem[] = [
    ...(showMemory && (memories.length || memoryStatusCounts.pending || !settings.memoryEnabled) ? [{
      key: 'memory',
      label: t('settings.longMemory'),
      value: String(memoryStatusCounts.active),
      detail: `${t('contextPanel.memoryPendingCount')} ${memoryStatusCounts.pending} · ${t('contextPanel.memoryDisabledCount')} ${memoryStatusCounts.disabled}`,
      icon: <AppIcon name="memory-brain" color={colors.textTertiary} size={15} />,
      tone: settings.memoryEnabled ? 'mint' as const : 'default' as const,
    }] : []),
    ...(showKnowledge && (documents.length || knowledgeStatusCounts.failed || knowledgeStatusCounts.empty || !settings.knowledgeEnabled) ? [{
      key: 'knowledge',
      label: t('settings.localKnowledge'),
      value: String(knowledgeStatusCounts.ready),
      detail: `${t('contextPanel.knowledgeStatusIndexing')} ${knowledgeStatusCounts.indexing} · ${t('contextPanel.knowledgeStatusFailed')} ${knowledgeStatusCounts.failed}`,
      icon: <AppIcon name="knowledge-database" color={colors.textTertiary} size={15} />,
      tone: knowledgeStatusCounts.failed ? 'danger' as const : settings.knowledgeEnabled ? 'mint' as const : 'default' as const,
    }] : []),
    ...(showContext && (settings.webSearchEnabled || searchProvider !== 'off' || searchCredentialsConfiguredCount > 0) ? [{
      key: 'search',
      label: t('settings.webSearch'),
      value: searchProvider === 'off' ? t('settings.searchOff') : searchProviderLabel(searchProvider),
      detail: settings.webSearchEnabled ? t('settings.enabledState') : t('settings.disabledState'),
      icon: <AppIcon name="context-globe" color={colors.textTertiary} size={15} />,
      tone: settings.webSearchEnabled && searchProvider !== 'off' ? 'mint' as const : 'amber' as const,
    }] : []),
    ...(showContext && ((settings.ragMode ?? 'hybrid') !== 'hybrid' || activeLocalModelCount > 0 || enabledTechniqueCount < 8 || Boolean(embeddingJobs?.running) || Boolean(embeddingJobs?.error)) ? [{
      key: 'rag',
      label: t('contextPanel.ragMode'),
      value: (settings.ragMode ?? 'hybrid') === 'hybrid' ? t('contextPanel.ragHybrid') : (settings.ragMode ?? 'hybrid') === 'fts' ? t('contextPanel.ragFts') : t('contextPanel.ragOff'),
      detail: t('contextPanel.overviewRagDetail', { count: enabledTechniqueCount, models: activeLocalModelCount }),
      icon: <AppIcon name="search-check" color={colors.textTertiary} size={15} />,
      tone: (settings.ragMode ?? 'hybrid') === 'off' ? 'amber' as const : 'mint' as const,
    }] : []),
  ]
  const knowledgeToolsVisible = knowledgeToolsOpen ?? (knowledgeStatusFocus !== 'all')
  const isMinimal = canonicalThemeId === 'minimal'
  const isMaterial = canonicalThemeId === 'material'
  const isMonet = canonicalThemeId === 'monet'
  const isLiquidGlass = canonicalThemeId === 'liquid-glass'
  const subtleBorderWidth = isMinimal ? StyleSheet.hairlineWidth : 1
  const foldoutPanelStyle = {
    borderRadius: isMaterial ? 4 : isLiquidGlass ? colors.ui.radius.panel : Math.min(colors.ui.radius.card, 8),
    padding: compact ? 10 : 11,
    backgroundColor: isMinimal ? 'transparent' : isLiquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.semantic.surface.muted,
    borderWidth: isMinimal ? 0 : subtleBorderWidth,
    borderTopWidth: isMinimal ? StyleSheet.hairlineWidth : undefined,
    borderBottomWidth: isMinimal ? StyleSheet.hairlineWidth : undefined,
    borderLeftWidth: isMaterial ? 3 : undefined,
    borderColor: isLiquidGlass ? colors.ui.actionBar.itemBorder : isMaterial ? colors.ui.section.divider : isMonet ? colors.material.stroke : colors.ui.semantic.chrome.border,
    ...(isLiquidGlass ? glassShadowStyle(colors) : {}),
  } as const

  function reportAssetFailure(failure: 'failed' | 'conflict') {
    setAssetError(failure)
    assetFeedbackPending.current = true
    dialog.toast({ title: t(failure === 'conflict' ? 'settingsWorkspace.conflict' : 'settingsSubsystem.operationFailed'), tone: 'danger', replaceKey: assetFeedbackKey })
  }

  function reviewKnowledgeImport(items: KnowledgeDocumentRecord[], source?: KnowledgeLocalSource) {
    const pasted = savedPaste.current
    if (pasted && !items.some(item => matchesImport(item, pasted))) savedPaste.current = null
    setIncompleteImport(previous => previous && items.some(item => matchesImport(item, previous) && item.status !== 'ready') ? previous : undefined)
    const review = pendingImportReview.current
    if (!review) return
    pendingImportReview.current = null
    setExistingImport(undefined)
    assetFeedbackReadback.current = false
    const saved = items.find(item => matchesImport(item, review.identity))
    // Acknowledged imports already verified their chunks. Interrupted writes need a source snapshot too.
    if (!saved || (review.outcome !== 'committed' && (source?.type !== 'knowledge' || !matchesImport(source.document, review.identity)
      || source.chunks.length !== source.document.chunkCount || source.chunks.length !== saved.chunkCount))) {
      if (review.outcome !== 'cancelled') reportAssetFailure(review.outcome === 'committed' ? 'conflict' : review.outcome)
      return
    }
    if (review.outcome === 'committed' && saved.status === 'ready') {
      assetFeedbackPending.current = false
      if (review.reused) {
        if (review.draft && review.draft !== plainDraft.current) return
        if (review.draft) savedPaste.current = review.identity
        setExistingImport(review.identity)
        dialog.toast({ title: review.message, tone: 'mint', replaceKey: assetFeedbackKey })
      } else {
        if (review.draft === plainDraft.current) clearPlainDraft()
        dialog.toast({ title: t('contextPanel.knowledgeUpdated'), message: review.message, tone: 'mint', replaceKey: assetFeedbackKey })
      }
      return
    }
    if (review.draft === plainDraft.current) savedPaste.current = review.identity
    const needsIndex = saved.status !== 'ready' || (source?.type === 'knowledge' && source.document.status !== 'ready')
    if (needsIndex) {
      setIncompleteImport(review.identity)
      setKnowledgeToolsOpen(true)
    }
    if (review.outcome === 'cancelled') {
      // A filtered file has no saved-draft or recovery hint once its index is ready.
      if (review.draft || needsIndex) return
      setImportCancelled(false)
    }
    assetFeedbackPending.current = false
    dialog.toast({ title: t(needsIndex ? 'contextPanel.knowledgeImportNeedsIndex' : 'contextPanel.knowledgeImportSaved'),
      tone: needsIndex ? 'amber' : 'mint', replaceKey: assetFeedbackKey })
  }

  async function refresh(options?: { clearModelReadback?: boolean; requireModel?: boolean }): Promise<'ready' | 'failed' | 'retired'> {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted) return 'retired'
    const request = ++catalogRead.current
    modelCatalogRead.current?.abort()
    const modelReadController = new AbortController()
    modelCatalogRead.current = modelReadController
    localModelCatalogReadyRef.current = false
    modelStateInvalidRef.current = false
    setModelStateInvalid(false)
    setModelCatalogState('loading')
    setLocalModels([])
    setCatalogState('loading')

    const readModels = async (): Promise<'ready' | 'failed' | 'retired'> => {
      try {
        // Keep index recovery available on memory and knowledge pages without
        // opening model files when the model list is not part of the page.
        const preference = showContext ? snapshotProviderConfiguration(useSettingsStore.getState().settings) : {}
        const models = await listLocalEmbeddingModelViews(preference, modelReadController.signal)
        if (signal.aborted || request !== catalogRead.current) return 'retired'
        const modelSnapshots = snapshotProviderConfiguration(models)
        const modelRevisions = new Map<string, { key: string }>()
        for (const view of modelSnapshots) {
          const key = JSON.stringify(view)
          const previous = localModelRevisionsRef.current.get(view.model.id)
          modelRevisions.set(view.model.id, previous?.key === key ? previous : { key })
        }
        localModelRevisionsRef.current = modelRevisions
        localModelCatalogReadyRef.current = true
        setLocalModels(modelSnapshots)
        setModelCatalogState('ready')
        if (options?.clearModelReadback && !modelOperationRef.current) {
          modelReadbackRequiredRef.current = false
          setModelReadbackRequired(false)
          setAssetError(error => error === 'readback' && !assetReadbackRequiredRef.current ? null : error)
        }
        return 'ready'
      } catch (error) {
        if (signal.aborted || request !== catalogRead.current) return 'retired'
        modelStateInvalidRef.current = error instanceof LocalModelStateDataError
        setModelStateInvalid(modelStateInvalidRef.current)
        setModelCatalogState('failed')
        return 'failed'
      } finally {
        if (modelCatalogRead.current === modelReadController) modelCatalogRead.current = undefined
      }
    }

    const readAssets = async (): Promise<'ready' | 'failed' | 'retired'> => {
      try {
        const review = pendingImportReview.current
        // Only the shared context tools need both catalogs. A damaged record in
        // the other library must not prevent reading or verifying a local edit.
        const [memoryItems, documentItems, jobs, debug, source] = await Promise.all([
          section === 'knowledge' ? null : listMemories(['pending', 'active', 'disabled']),
          section === 'memory' ? [] : listKnowledgeDocuments(),
          showContext ? loadRagEmbeddingJobSummary(50) : null,
          section === 'memory' ? null : loadRagDebugSnapshot({ includeEvaluations: showContext }),
          review && review.outcome !== 'committed'
            ? knowledgeRepository.readLocalSource({ type: 'knowledge', documentId: review.identity.id }, { signal }) : undefined,
        ])
        if (signal.aborted || request !== catalogRead.current) return 'retired'
        setMemories(memoryItems?.map(snapshotKnowledgeMemory) ?? [])
        setDocuments(documentItems.map(document => ({ ...document })))
        reviewKnowledgeImport(documentItems, source)
        setEmbeddingJobs(jobs ? { running: jobs.running, error: jobs.error } : null)
        setIndexingJobs(debug?.indexingJobs ?? [])
        setRagLogs(debug?.evaluations ?? [])
        if (!documentItems.length) resetKnowledgeAssetView()
        setCatalogState('ready')
        assetReadbackRequiredRef.current = false
        setAssetReadbackRequired(false)
        setAssetError(error => error === 'readback' && !modelReadbackRequiredRef.current ? null : error)
        if (!importOperationRef.current) {
          importReadbackRequiredRef.current = false
          setImportReadbackRequired(false)
        }
        if (!rebuildOperationRef.current) {
          rebuildReadbackRequiredRef.current = false
          setRebuildReadbackRequired(false)
        }
        if (!selfTestOperationRef.current) {
          selfTestReadbackRequiredRef.current = false
          setSelfTestReadbackRequired(false)
        }
        if (!diagnosticOperationRef.current) {
          diagnosticReadbackRequiredRef.current = false
          setDiagnosticReadbackRequired(false)
        }
        return 'ready'
      } catch {
        if (signal.aborted || request !== catalogRead.current) return 'retired'
        assetReadbackRequiredRef.current = true
        setAssetReadbackRequired(true)
        setCatalogState('failed')
        return 'failed'
      }
    }

    // Model metadata must not hide independent, successful knowledge/memory reads.
    const modelRead = readModels()
    const assetsResult = await readAssets()
    if (options?.requireModel || options?.clearModelReadback) {
      const modelsResult = await modelRead
      if (assetsResult === 'retired' || modelsResult === 'retired') return 'retired'
      if (assetsResult !== 'ready' || modelsResult !== 'ready') return 'failed'
    }
    if (assetsResult === 'ready' && assetFeedbackReadback.current && !modelReadbackRequiredRef.current) {
      assetFeedbackReadback.current = false
      assetFeedbackPending.current = false
      dialog.toast({ title: t('settingsWorkspace.saved'), tone: 'mint', replaceKey: assetFeedbackKey })
    }
    return assetsResult
  }

  async function refreshAfterAssetWrite(signal: AbortSignal, requireModel = false): Promise<boolean> {
    if (signal.aborted) return false
    // Only a current catalog read clears debt; another mutation must not serve as retry.
    const reviewingImport = !!pendingImportReview.current
    assetReadbackRequiredRef.current = true
    setAssetReadbackRequired(true)
    const result = await refresh({ requireModel })
    if (signal.aborted) return false
    // A committed write with failed readback is not a failed write to repeat.
    if (result === 'failed') {
      setAssetError('readback')
      if (assetFeedbackPending.current) {
        assetFeedbackReadback.current = true
        dialog.toast({ title: t('settingsSubsystem.operationReadbackFailed'), tone: 'amber', replaceKey: assetFeedbackKey })
      }
    }
    if (result === 'ready' && !reviewingImport && assetFeedbackPending.current) {
      assetFeedbackPending.current = false
      dialog.toast({ title: t('settingsWorkspace.saved'), tone: 'mint', replaceKey: assetFeedbackKey })
    }
    return result === 'ready'
  }

  async function mutateAssets(operation: (signal: AbortSignal) => Promise<void>, modelStateRecovery = false) {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || !modelPanelFocusedRef.current || assetLock.current || assetReadbackRequiredRef.current || selfTestReadbackRequiredRef.current ||
      importReadbackRequiredRef.current || rebuildReadbackRequiredRef.current || diagnosticReadbackRequiredRef.current ||
      (modelReadbackRequiredRef.current && !modelStateRecovery) || modelSelectionSaveRequiredRef.current ||
      (modelStateRecovery && (!modelStateInvalidRef.current || localModelCatalogReadyRef.current))) return
    assetLock.current = true
    setAssetBusy(true)
    setAssetError(null)
    try { await operation(signal) }
    catch (error) {
      if (signal.aborted) return
      reportAssetFailure(error instanceof KnowledgeRepositoryConflictError ? 'conflict' : 'failed')
      // Batch approval can be partly persisted. Read it back rather than implying
      // that every requested change either succeeded or was rolled back.
      await refresh()
    } finally { assetLock.current = false; if (!signal.aborted) setAssetBusy(false) }
  }

  function resetMemoryAssetView() {
    setMemoryFilter('')
    setMemoryStatusFocus('all')
    setMemoryReviewFocus('all')
    setShowAllMemories(false)
    setMemorySortMode('updated')
  }

  function resetKnowledgeAssetView() {
    setKnowledgeFilter('')
    setKnowledgeStatusFocus('all')
    setShowAllKnowledge(false)
    setKnowledgeSortMode('updated')
  }

  function focusKnowledgeRecovery(status: Exclude<KnowledgeStatusFocus, 'all' | 'ready' | 'extracting'>) {
    setKnowledgeStatusFocus(status)
    setKnowledgeSortMode('needsReview')
    setKnowledgeFilter('')
    setShowAllKnowledge(true)
  }

  function memoryReplacementMessage({ expectedActiveMemory: current, expectedMemory: next }: KnowledgeMemoryMutationOptions) {
    return current && next ? t('contextPanel.memoryReplacementPreview', { current: current.content, next: next.content }) : undefined
  }

  function beginMemoryReview(signal: AbortSignal) {
    if (signal.aborted) return undefined
    const controller = new AbortController()
    const operation: MemoryReviewOperation = { controller, phase: 'review' }
    const abort = () => controller.abort(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    memoryReviewOperationRef.current = operation
    return {
      operation,
      signal: controller.signal,
      dispose: () => {
        signal.removeEventListener('abort', abort)
        if (memoryReviewOperationRef.current === operation) memoryReviewOperationRef.current = null
      },
    }
  }

  async function toggleMemory(memory: ContextMemoryRecord, signal: AbortSignal) {
    const status = memory.status === 'active' ? 'disabled' : 'active'
    const options = { ...knowledgeMemoryReviewMutationOptions(memory, memories), signal }
    const replacement = status === 'active' ? memoryReplacementMessage(options) : undefined
    const review = replacement ? beginMemoryReview(signal) : undefined
    if (replacement && !review) return
    try {
      if (review) {
        let confirmed: boolean
        try {
          confirmed = await dialog.confirm({
            title: t('contextPanel.replaceMemoryTitle'),
            message: replacement,
            confirmLabel: t('contextPanel.replaceMemory'),
            cancelLabel: t('common.cancel'),
            tone: 'amber',
            signal: review.signal,
          })
        } catch (error) {
          if (signal.aborted || review.signal.aborted) return
          throw error
        }
        if (signal.aborted || review.signal.aborted || !confirmed) return
        review.operation.phase = 'running'
      }
      await knowledgeRepository.updateMemoryStatus(memory.id, status, options)
      if (signal.aborted) return
      await refreshAfterAssetWrite(signal)
    } finally {
      review?.dispose()
    }
  }

  async function confirmPendingMemories(signal: AbortSignal, targetMemories: ContextMemoryRecord[] = filteredPendingMemories, filtered = false) {
    if (signal.aborted || !targetMemories.length || confirmingMemories) return
    const competing = findCompetingMemoryFacts(targetMemories)
    if (competing) {
      dialog.notice({
        title: t('contextPanel.competingMemoriesTitle'),
        message: [t('contextPanel.competingMemoriesMessage'), ...competing.map(memory => memory.content)].join('\n\n'),
        tone: 'amber',
        signal,
      })
      return
    }
    const targets = targetMemories.map(memory => ({ ...knowledgeMemoryReviewMutationOptions(memory, memories), signal }))
    const reviewed = targets.map(target => target.expectedMemory)
    const review = beginMemoryReview(signal)
    if (!review) return
    try {
      let confirmed: boolean
      try {
        confirmed = await dialog.confirm({
          title: t(filtered ? 'contextPanel.confirmFilteredPendingMemoriesTitle' : 'contextPanel.confirmPendingMemoriesTitle', { count: targets.length }),
          message: [t('contextPanel.confirmPendingMemoriesMessage'), ...targets.map(memoryReplacementMessage)]
            .filter(Boolean).join('\n\n'),
          renderBody: () => <MemoryBatchReview memories={reviewed} pageSize={memoryPreviewLimit} />,
          confirmLabel: t(filtered ? 'contextPanel.confirmFilteredPendingMemories' : 'contextPanel.confirmPendingMemories', { count: targets.length }),
          cancelLabel: t('common.cancel'),
          tone: 'mint',
          signal: review.signal,
        })
      } catch (error) {
        if (signal.aborted || review.signal.aborted) return
        throw error
      }
      if (signal.aborted || review.signal.aborted || !confirmed) return
      review.operation.phase = 'running'
      setConfirmingMemories(true)
      const results = await Promise.allSettled(targets.map(options => knowledgeRepository.updateMemoryStatus(options.expectedMemory.id, 'active', options)))
      const failed = results.find(result => result.status === 'rejected')
      if (signal.aborted) return
      if (failed?.status === 'rejected') throw failed.reason
      if (!await refreshAfterAssetWrite(signal)) return
      dialog.toast({
        title: t('contextPanel.pendingMemoriesConfirmed', { count: targets.length }),
        tone: 'mint',
        replaceKey: assetFeedbackKey,
      })
    } finally {
      review.dispose()
      if (!signal.aborted) setConfirmingMemories(false)
    }
  }

  async function rejectPendingMemories(signal: AbortSignal, targetMemories: ContextMemoryRecord[] = filteredPendingMemories) {
    if (signal.aborted || !targetMemories.length || confirmingMemories) return
    const targets = targetMemories.map(snapshotKnowledgeMemory)
    const review = beginMemoryReview(signal)
    if (!review) return
    try {
      let confirmed: boolean
      try {
        confirmed = await dialog.confirm({
          title: t('contextPanel.rejectFilteredPendingMemoriesTitle', { count: targets.length }),
          message: t('contextPanel.rejectFilteredPendingMemoriesMessage'),
          renderBody: () => <MemoryBatchReview memories={targets} pageSize={memoryPreviewLimit} />,
          confirmLabel: t('contextPanel.rejectFilteredPendingMemories', { count: targets.length }),
          cancelLabel: t('common.cancel'),
          tone: 'danger',
          signal: review.signal,
        })
      } catch (error) {
        if (signal.aborted || review.signal.aborted) return
        throw error
      }
      if (signal.aborted || review.signal.aborted || !confirmed) return
      review.operation.phase = 'running'
      setConfirmingMemories(true)
      await clearMemories(targets, signal)
      if (signal.aborted) return
      if (!await refreshAfterAssetWrite(signal)) return
      dialog.toast({
        title: t('contextPanel.pendingMemoriesRejected', { count: targets.length }),
        tone: 'amber',
        replaceKey: assetFeedbackKey,
      })
    } finally {
      review.dispose()
      if (!signal.aborted) setConfirmingMemories(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    setKeysReady(false)
    setKeysLoadError(false)
    void Promise.all([getTavilyApiKey(), getGoogleSearchApiKey(), getBingSearchApiKey(), getCustomSearchApiKey()]).then(keys => {
      if (cancelled) return
      const current = useSettingsStore.getState().settings
      keysBaseline.current = [...keys.map(key => key ?? ''), current.googleSearchCx ?? '', current.customSearchEndpoint ?? '']
      discardSearchDraft()
      setKeysReady(true)
    }).catch(() => { if (!cancelled) setKeysLoadError(true) })
    void refresh()
    return () => { cancelled = true }
  }, [getBingSearchApiKey, getCustomSearchApiKey, getGoogleSearchApiKey, getTavilyApiKey, keysLoadRequest])

  useEffect(() => {
    if (section !== 'memory' || focus !== 'review') return
    setMemoryStatusFocus('pending')
    setMemoryReviewFocus('imported')
    setMemorySortMode('updated')
    setShowAllMemories(true)
  }, [focus, section])

  async function saveTavilyKey() {
    if (!keysReady || keysSaveLock.current) return
    const reviewedDraft = keysDraft.current
    const reviewedBaseline = [...keysBaseline.current]
    const next = reviewedDraft.map(value => value.trim())
    keysSaveLock.current = true
    setKeysSaving(true)
    try {
    const currentKeys = await Promise.all([getTavilyApiKey(), getGoogleSearchApiKey(), getBingSearchApiKey(), getCustomSearchApiKey()])
    const currentSettings = useSettingsStore.getState().settings
    const current = [...currentKeys.map(key => key ?? ''), currentSettings.googleSearchCx ?? '', currentSettings.customSearchEndpoint ?? '']
    if (current.some((value, index) => value !== reviewedBaseline[index] && value !== next[index])) {
      searchSaveFeedbackPending.current = true
      dialog.toast({ title: t('settingsWorkspace.conflict'), tone: 'amber', replaceKey: searchSaveFeedbackKey })
      return
    }
    const nextGoogleSearchCx = next[4]
    const nextCustomSearchEndpoint = next[5]
    await Promise.all([
      setTavilyApiKey(next[0]),
      setGoogleSearchApiKey(next[1]),
      setBingSearchApiKey(next[2]),
      setCustomSearchApiKey(next[3]),
    ])
    const latest = useSettingsStore.getState().settings
    if ([latest.googleSearchCx ?? '', latest.customSearchEndpoint ?? ''].some((value, index) =>
      value !== current[index + 4] && value !== [nextGoogleSearchCx, nextCustomSearchEndpoint][index])) {
      searchSaveFeedbackPending.current = true
      dialog.toast({ title: t('settingsWorkspace.conflict'), tone: 'amber', replaceKey: searchSaveFeedbackKey })
      return
    }
    // A failed disk write can already have updated memory. Each explicit retry
    // must enqueue the reviewed configuration, not await the old rejected save.
    updateSettings({ googleSearchCx: nextGoogleSearchCx, customSearchEndpoint: nextCustomSearchEndpoint })
    await flushPersistedSettings()

    keysBaseline.current = next
    if (keysDraft.current !== reviewedDraft) return
    discardSearchDraft()
    if (savedResetTimerRef.current) clearTimeout(savedResetTimerRef.current)
    setSaved(true)
    if (searchSaveFeedbackPending.current) {
      searchSaveFeedbackPending.current = false
      dialog.toast({ title: t('settingsWorkspace.saved'), tone: 'mint', replaceKey: searchSaveFeedbackKey })
    }
    savedResetTimerRef.current = setTimeout(() => {
      savedResetTimerRef.current = null
      setSaved(false)
    }, 1408)
    } catch {
      searchSaveFeedbackPending.current = true
      dialog.toast({ title: t('settingsWorkspace.saveFailed'), tone: 'danger', replaceKey: searchSaveFeedbackKey })
    }
    finally { keysSaveLock.current = false; setKeysSaving(false) }
  }

  function markSearchConfigEdited() {
    if (savedResetTimerRef.current) clearTimeout(savedResetTimerRef.current)
    savedResetTimerRef.current = null
    setSaved(false)
  }

  function toggleContextSection(sectionId: 'search' | 'rag' | 'credentials') {
    setActiveContextSection((current) => current === sectionId ? null : sectionId)
  }

  function selectSearchProvider(provider: typeof SEARCH_PROVIDER_OPTIONS[number]) {
    void requestSearchDiscard(() => {
      updateSettings({ searchProvider: provider, webSearchMode: legacySearchModeForProvider(provider), webSearchEnabled: provider !== 'off' })
      const credentials = searchProviderCredentialPresentation(provider)
      setActiveContextSection(credentials.fields.length || credentials.showEndpoint || credentials.showBearerKey ? 'credentials' : 'search')
    })
  }

  function searchCredentialFieldValue(fieldId: typeof SEARCH_PROVIDER_CREDENTIAL_FIELDS[number]['id']): string {
    switch (fieldId) {
      case 'tavilyApiKey':
        return tavilyKey
      case 'googleSearchApiKey':
        return googleSearchKey
      case 'googleSearchCx':
        return googleSearchCxDraft
      case 'bingSearchApiKey':
        return bingSearchKey
    }
  }

  function searchCredentialFieldUpdater(fieldId: typeof SEARCH_PROVIDER_CREDENTIAL_FIELDS[number]['id']): (value: string) => void {
    switch (fieldId) {
      case 'tavilyApiKey':
        return value => changeSearchDraft(0, value)
      case 'googleSearchApiKey':
        return value => changeSearchDraft(1, value)
      case 'googleSearchCx':
        return value => changeSearchDraft(4, value)
      case 'bingSearchApiKey':
        return value => changeSearchDraft(2, value)
    }
  }

  async function runKnowledgeImport(kind: 'file' | 'text') {
    const lifetimeSignal = lifetime.current?.signal
    if (!lifetimeSignal || lifetimeSignal.aborted || importOperationRef.current || importReadbackRequiredRef.current || rebuildReadbackRequiredRef.current || selfTestReadbackRequiredRef.current ||
      (kind === 'text' && (reviewedPlainDraft !== plainDraft.current || savedPaste.current || !plainText.trim()))) return
    const reviewedSettings = snapshotProviderConfiguration(settings)
    const reviewedProviders = snapshotProviderConfiguration(providers)
    const controller = new AbortController()
    const operation: KnowledgeIndexOperation = { controller, phase: 'running' }
    importOperationRef.current = operation
    setImporting(true)
    setImportCanCancel(true)
    setCancellingImport(false)
    setImportCancelled(false)
    setIncompleteImport(undefined)
    let prepared: KnowledgeDocumentImportIdentity | undefined
    try {
      const loadProvider = (signal: AbortSignal) => getPrimaryConfiguredProvider({ settings: reviewedSettings, providers: reviewedProviders, signal })
      const provider = kind === 'text' ? await loadProvider(controller.signal) : undefined
      if (controller.signal.aborted) return
      const options = { signal: controller.signal, settings: reviewedSettings,
        onDocumentPrepared: (identity: KnowledgeDocumentImportIdentity) => { prepared = identity } }
      const result = kind === 'file'
        ? await importKnowledgeFile(undefined, undefined, { ...options, resolveProvider: async signal => {
          // The picker must open during the browser gesture; access credentials after selection.
          const configured = await loadProvider(signal)
          return { provider: configured ?? undefined, model: configured ? getPolicyPreferredProviderModel(configured, reviewedSettings) : undefined }
        } })
        : await importKnowledgePlainText(plainTitle, plainText, provider ?? undefined, options)
      if (controller.signal.aborted) return
      if (kind === 'file' && !result.ok && result.reason === 'picker_cancelled') return
      operation.phase = 'readback'
      setImportCanCancel(false)
      if (result.ok) {
        // A duplicate has no write of its own. Check the retained source, not the unused, prepared ID.
        const identity = result.existing ?? prepared
        if (!identity) throw new KnowledgeRepositoryConflictError()
        pendingImportReview.current = { identity, draft: kind === 'text' ? reviewedPlainDraft : undefined,
          outcome: 'committed', message: result.message, reused: !!result.existing }
        prepared = undefined
        if (result.existing) await refresh()
        else await refreshAfterAssetWrite(controller.signal)
      } else {
        const feedback = { title: t('settings.importSkipped'), message: result.message, tone: 'amber' as const }
        if (result.reason === 'pdf_capacity_unavailable') dialog.notice(feedback)
        else dialog.toast({ ...feedback, replaceKey: assetFeedbackKey })
        await refresh()
      }
    } catch (error) {
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        controller.abort()
        return
      }
      if (!prepared || lifetimeSignal.aborted) throw error
      // Preparation precedes the SQL transaction. Only a current catalog read can confirm a commit.
      pendingImportReview.current = { identity: prepared, draft: kind === 'text' ? reviewedPlainDraft : undefined,
        outcome: error instanceof KnowledgeRepositoryConflictError ? 'conflict' : 'failed' }
      operation.phase = 'readback'
      setImportCanCancel(false)
      assetReadbackRequiredRef.current = true
      setAssetReadbackRequired(true)
      await refresh()
    } finally {
      if (importOperationRef.current === operation) {
        if (controller.signal.aborted && !lifetimeSignal.aborted) {
          operation.phase = 'readback'
          setImportCanCancel(false)
          // The adapter has settled; cancelled imports may still have durable records.
          setImportCancelled(true)
          if (prepared) pendingImportReview.current = { identity: prepared, draft: kind === 'text' ? reviewedPlainDraft : undefined, outcome: 'cancelled' }
          const readback = await refresh()
          if (!lifetimeSignal.aborted) {
            importReadbackRequiredRef.current = readback !== 'ready'
            setImportReadbackRequired(readback !== 'ready')
          }
        }
        if (importOperationRef.current === operation) importOperationRef.current = null
        if (!lifetimeSignal.aborted) {
          setImporting(false)
          setImportCanCancel(false)
          setCancellingImport(false)
        }
      }
    }
  }

  const displayedImport = importOperationRef.current
  function cancelKnowledgeImport() {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || !displayedImport || importOperationRef.current !== displayedImport ||
      displayedImport.phase !== 'running' || displayedImport.controller.signal.aborted) return
    importReadbackRequiredRef.current = true
    setImportReadbackRequired(true)
    setCancellingImport(true)
    displayedImport.controller.abort()
  }

  async function runContextSelfTest() {
    if (selfTestReadbackRequiredRef.current || rebuildReadbackRequiredRef.current || importReadbackRequiredRef.current) return
    const reviewedSettings = snapshotProviderConfiguration(settings)
    const reviewedProviders = snapshotProviderConfiguration(providers)
    await mutateAssets(async signal => {
      const controller = new AbortController()
      const operation: KnowledgeIndexOperation = { controller, phase: 'running' }
      const abort = () => controller.abort()
      signal.addEventListener('abort', abort, { once: true })
      selfTestOperationRef.current = operation
      setSelfTesting(true)
      setSelfTestCanCancel(true)
      setCancellingSelfTest(false)
      setSelfTestCancelled(false)
      setSelfTestResult({ ranAt: Date.now(), steps: [] })
      try {
        const primaryProvider = await getPrimaryConfiguredProvider({ settings: reviewedSettings, providers: reviewedProviders, signal: controller.signal })
        if (signal.aborted || controller.signal.aborted) return
        const result = await runContextSelfTestScenario({
          settings: reviewedSettings, primaryProvider, getTavilyApiKey, t, signal: controller.signal,
          onStep: (step: ContextSelfTestStep) => {
            if (controller.signal.aborted || selfTestOperationRef.current !== operation || operation.phase !== 'running') return
            setSelfTestResult(current => ({ ranAt: current?.ranAt ?? Date.now(), steps: [...(current?.steps ?? []), { ...step }] }))
          },
        })
        if (controller.signal.aborted) return
        operation.phase = 'readback'
        setSelfTestCanCancel(false)
        if (!await refreshAfterAssetWrite(controller.signal)) {
          if (!signal.aborted) {
            selfTestReadbackRequiredRef.current = true
            setSelfTestReadbackRequired(true)
          }
          return
        }
        dialog.notice({
          title: result.fail ? t('contextPanel.selfTest.doneWithIssues') : t('contextPanel.selfTest.done'),
          message: t('contextPanel.selfTest.summary', { ok: result.ok, warn: result.warn, fail: result.fail }),
          tone: result.fail ? 'danger' : result.warn ? 'amber' : 'mint',
        })
      } catch (error) {
        if (signal.aborted) return
        const expectedCancellation = controller.signal.aborted && error instanceof Error && error.name === 'AbortError'
        if (!expectedCancellation) {
          setAssetError(error instanceof KnowledgeRepositoryConflictError ? 'conflict' : 'failed')
          setSelfTestResult(current => ({
            ranAt: current?.ranAt ?? Date.now(), steps: [...(current?.steps ?? []), {
              name: t('contextPanel.selfTest.exception'), status: 'fail',
              detail: describeUserFacingError(error, t, { headlineKey: 'contextPanel.selfTest.failed' }),
            }],
          }))
        }
        if (!controller.signal.aborted) {
          operation.phase = 'readback'
          setSelfTestCanCancel(false)
          const readback = await refresh()
          if (!signal.aborted) {
            selfTestReadbackRequiredRef.current = readback !== 'ready'
            setSelfTestReadbackRequired(readback !== 'ready')
          }
        }
      } finally {
        if (selfTestOperationRef.current === operation) {
          if (controller.signal.aborted && !signal.aborted) {
            operation.phase = 'readback'
            setSelfTestCanCancel(false)
            const readback = await refresh()
            if (!signal.aborted) {
              selfTestReadbackRequiredRef.current = readback !== 'ready'
              setSelfTestReadbackRequired(readback !== 'ready')
              setSelfTestCancelled(true)
            }
          }
          if (selfTestOperationRef.current === operation) selfTestOperationRef.current = null
          if (!signal.aborted) {
            setSelfTesting(false); setSelfTestCanCancel(false); setCancellingSelfTest(false)
          }
        }
        signal.removeEventListener('abort', abort)
      }
    })
  }

  const displayedSelfTest = selfTestOperationRef.current
  function cancelContextSelfTest() {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || !displayedSelfTest || selfTestOperationRef.current !== displayedSelfTest ||
      displayedSelfTest.phase !== 'running' || displayedSelfTest.controller.signal.aborted) return
    selfTestReadbackRequiredRef.current = true
    setSelfTestReadbackRequired(true)
    setCancellingSelfTest(true)
    displayedSelfTest.controller.abort()
  }

  async function runRagEvaluation() {
    await runRagDiagnostic('evaluation')
  }

  async function runRagDiagnostic(kind: 'evaluation' | 'cache') {
    const reviewedSettings = snapshotProviderConfiguration(settings)
    await mutateAssets(async signal => {
      const controller = new AbortController()
      const operation: KnowledgeIndexOperation & { kind: typeof kind } = { controller, phase: 'running', kind }
      const abort = () => controller.abort()
      signal.addEventListener('abort', abort, { once: true })
      diagnosticOperationRef.current = operation
      let acknowledged = false
      let result: RagEvaluationRun | null = null
      if (kind === 'evaluation') {
        setRagEvaluating(true); setRagEvaluation(null); setRagEvaluationCanCancel(true)
        setCancellingRagEvaluation(false); setRagEvaluationCancelled(false)
      } else setClearingRagCache(true)
      try {
        if (controller.signal.aborted) return
        if (kind === 'evaluation') {
          result = await runRagGoldEvaluation(reviewedSettings, { title: 'RAG evaluation', systemPrompt: '' }, { signal: controller.signal })
        } else await clearRagQueryCaches({ signal: controller.signal })
        acknowledged = true
      } catch (error) {
        const expectedCancellation = controller.signal.aborted && error instanceof Error && error.name === 'AbortError'
        if (!signal.aborted && !expectedCancellation) {
          setAssetError(error instanceof KnowledgeRepositoryConflictError ? 'conflict' : 'failed')
        }
      } finally {
        if (diagnosticOperationRef.current === operation) {
          if (!signal.aborted) {
            operation.phase = 'readback'
            setRagEvaluationCanCancel(false)
            // Settlement can include a committed log/cache write even on failure or cancellation.
            const readback = await refresh()
            if (!signal.aborted) {
              diagnosticReadbackRequiredRef.current = readback !== 'ready'
              setDiagnosticReadbackRequired(readback !== 'ready')
              if (acknowledged && !controller.signal.aborted) {
                if (readback === 'failed') setAssetError('readback')
                if (readback === 'ready') {
                  if (result) {
                    setRagEvaluation(result)
                    dialog.notice({
                      title: t('contextPanel.ragDebug.evaluationDone'),
                      message: t('contextPanel.ragDebug.evaluationSummary', {
                        confidence: Math.round(result.averageConfidence * 100),
                        citation: Math.round(result.averageCitationCoverage * 100),
                        precision: Math.round(result.averageContextPrecision * 100),
                      }), tone: 'mint',
                    })
                  } else dialog.notice({ title: t('contextPanel.cacheCleared'), message: t('contextPanel.cacheClearedMessage'), tone: 'mint' })
                }
              }
              if (kind === 'evaluation') {
                setRagEvaluationCancelled(controller.signal.aborted)
                setRagEvaluating(false); setCancellingRagEvaluation(false)
              } else setClearingRagCache(false)
            }
          }
          if (diagnosticOperationRef.current === operation) diagnosticOperationRef.current = null
        }
        signal.removeEventListener('abort', abort)
      }
    })
  }

  const displayedDiagnostic = diagnosticOperationRef.current
  function cancelRagEvaluation() {
    if (!displayedDiagnostic || displayedDiagnostic.kind !== 'evaluation' ||
      diagnosticOperationRef.current !== displayedDiagnostic || displayedDiagnostic.phase !== 'running') return
    diagnosticReadbackRequiredRef.current = true
    setDiagnosticReadbackRequired(true)
    setCancellingRagEvaluation(true)
    displayedDiagnostic.controller.abort()
  }

  async function flushLocalModelSelection(operation: LocalModelOperation, signal: AbortSignal): Promise<boolean> {
    operation.phase = 'persistence'
    setModelDownloadCanCancel(false)
    setDownloadProgress(null)
    while (!signal.aborted && modelOperationRef.current === operation) {
      observeLocalModelSettings(useSettingsStore.getState().settings)
      const revision = modelSettingsRevisionRef.current
      try { await flushPersistedSettings() }
      catch {
        if (!signal.aborted) {
          modelSelectionSaveRequiredRef.current = true
          setModelSelectionSaveRequired(true)
        }
        return false
      }
      if (signal.aborted || modelOperationRef.current !== operation) return false
      observeLocalModelSettings(useSettingsStore.getState().settings)
      if (revision !== modelSettingsRevisionRef.current) continue
      operation.savedSettings = revision
      modelSelectionSaveRequiredRef.current = false
      setModelSelectionSaveRequired(false)
      return true
    }
    return false
  }

  async function readLocalModelState(operation: LocalModelOperation, signal: AbortSignal, savedSelection = false): Promise<boolean> {
    if (signal.aborted || modelOperationRef.current !== operation) return false
    setModelDownloadCanCancel(false)
    setDownloadProgress(null)
    modelReadbackRequiredRef.current = true
    setModelReadbackRequired(true)
    while (!signal.aborted && modelOperationRef.current === operation) {
      operation.phase = 'readback'
      observeLocalModelSettings(useSettingsStore.getState().settings)
      const selection = modelConsentRevisionRef.current
      const ready = await refreshAfterAssetWrite(signal, true)
      if (signal.aborted || modelOperationRef.current !== operation) return false
      observeLocalModelSettings(useSettingsStore.getState().settings)
      if (ready && savedSelection) {
        // A read of the earlier preference cannot acknowledge a later save.
        if (operation.savedSettings !== modelSettingsRevisionRef.current && !await flushLocalModelSelection(operation, signal)) return false
      }
      if (ready && selection !== modelConsentRevisionRef.current) continue
      modelReadbackRequiredRef.current = !ready
      setModelReadbackRequired(!ready)
      if (ready) setAssetError(error => error === 'readback' ? null : error)
      return ready
    }
    return false
  }

  function requireLocalModelConsent(view: LocalEmbeddingModelView, target: { key: string } | undefined, consent: { key: string }) {
    observeLocalModelSettings(useSettingsStore.getState().settings)
    const currentTarget = localModelRevisionsRef.current.get(view.model.id)
    if (!localModelCatalogReadyRef.current || !target || currentTarget !== target ||
      target.key !== JSON.stringify(view) || modelConsentRevisionRef.current !== consent) {
      throw new KnowledgeRepositoryConflictError()
    }
  }

  function requireModelStateRecoveryConsent(consent: { key: string }) {
    observeLocalModelSettings(useSettingsStore.getState().settings)
    if (!modelStateInvalidRef.current || localModelCatalogReadyRef.current ||
      modelConsentRevisionRef.current !== consent) throw new LocalModelStateRecoveryConflictError()
  }

  async function reviewModelStateReset() {
    await mutateAssets(async signal => {
      observeLocalModelSettings(useSettingsStore.getState().settings)
      const consent = modelConsentRevisionRef.current
      const controller = new AbortController()
      const operation: LocalModelOperation = { controller, kind: 'state-reset', modelId: '', phase: 'review' }
      const abort = () => controller.abort(signal.reason)
      const retired = () => signal.aborted || controller.signal.aborted || modelOperationRef.current !== operation
      signal.addEventListener('abort', abort, { once: true })
      modelOperationRef.current = operation
      try {
        const review = await reviewLocalEmbeddingModelStateRecovery(controller.signal)
        if (retired()) return
        if (!review) {
          await readLocalModelState(operation, signal)
          return
        }
        requireModelStateRecoveryConsent(consent)
        const confirmed = await dialog.confirm({
          title: t('contextPanel.localModel.stateResetTitle'),
          message: t('contextPanel.localModel.stateResetMessage'),
          confirmLabel: t('contextPanel.localModel.resetState'),
          cancelLabel: t('common.cancel'),
          tone: 'danger',
          signal: controller.signal,
        })
        if (retired() || !confirmed) return
        requireModelStateRecoveryConsent(consent)
        operation.phase = 'running'
        await review.reset({
          signal: controller.signal,
          isCurrent: () => {
            if (retired()) return false
            requireModelStateRecoveryConsent(consent)
            return true
          },
        })
        if (retired() || !await readLocalModelState(operation, signal)) return
        if (!retired()) dialog.toast({ title: t('contextPanel.localModel.stateResetDone'), tone: 'mint' })
      } catch (error) {
        if (retired()) return
        const failure = error instanceof LocalModelStateRecoveryConflictError || error instanceof KnowledgeRepositoryConflictError
          ? 'conflict' : 'failed'
        // A rejected acknowledgement can still have removed the index.
        await readLocalModelState(operation, signal)
        if (retired()) return
        setAssetError(failure)
        if (failure === 'failed') dialog.notice({
          title: t('contextPanel.localModel.stateResetFailed'),
          message: t('contextPanel.localModel.stateResetFailedDetail'),
          tone: 'danger',
        })
      } finally {
        if (modelOperationRef.current === operation) modelOperationRef.current = null
        signal.removeEventListener('abort', abort)
      }
    }, true)
  }

  async function runLocalModelOperation(kind: LocalModelOperationKind, view: LocalEmbeddingModelView, event: GestureResponderEvent) {
    if (!modelPanelFocusedRef.current) return
    await mutateAssets(async signal => {
      rememberModelFocus(event, signal)
      const reviewedView = snapshotProviderConfiguration(view)
      const reviewedSettings = snapshotProviderConfiguration(useSettingsStore.getState().settings)
      observeLocalModelSettings(useSettingsStore.getState().settings)
      const target = localModelRevisionsRef.current.get(reviewedView.model.id)
      const consent = modelConsentRevisionRef.current
      const selection = modelSelectionRevisionRef.current
      requireLocalModelConsent(reviewedView, target, consent)
      if (kind === 'enable' && reviewedView.source === 'none') return
      if (kind === 'download' && !isDownloadableLocalModel(reviewedView)) {
        showLocalModelDetails(reviewedView)
        return
      }
      if (kind === 'delete' && !reviewedView.downloaded) return
      const controller = new AbortController()
      const operation: LocalModelOperation = { controller, kind, modelId: reviewedView.model.id, phase: 'review' }
      const abort = () => controller.abort()
      signal.addEventListener('abort', abort, { once: true })
      modelOperationRef.current = operation
      setDownloadProgress(null)
      setModelDownloadCanCancel(false)
      setCancellingModelDownload(false)
      setModelDownloadCancelled(false)
      let effectStarted = false
      try {
        if (kind !== 'enable') {
          const confirmed = await dialog.confirm({
            title: t(kind === 'download' ? 'contextPanel.localModel.downloadConfirmTitle' : 'contextPanel.localModel.deleteConfirmTitle'),
            message: t(kind === 'download' ? 'contextPanel.localModel.downloadConfirmMessage' : 'contextPanel.localModel.deleteConfirmMessage',
              { name: reviewedView.model.name, size: formatModelBytes(reviewedView.model.sizeBytes) }),
            confirmLabel: t(kind === 'download' ? 'contextPanel.localModel.download' : 'common.delete'),
            cancelLabel: t('common.cancel'),
            tone: kind === 'download' ? 'amber' : 'danger',
            signal: controller.signal,
          })
          if (signal.aborted || controller.signal.aborted || modelOperationRef.current !== operation || !confirmed) return
          requireLocalModelConsent(reviewedView, target, consent)
        }
        operation.phase = 'running'
        setBusyModelAction({ modelId: operation.modelId, kind })
        if (kind === 'download') {
          effectStarted = true
          setModelDownloadCanCancel(true)
          await downloadLocalEmbeddingModel(operation.modelId, {
            signal: controller.signal,
            mirrorBaseUrl: reviewedSettings.localModelDownloadMirrorBaseUrl,
            onProgress: progress => {
              if (signal.aborted || controller.signal.aborted || modelOperationRef.current !== operation ||
                operation.phase !== 'running' || progress.modelId !== operation.modelId) return
              setDownloadProgress(snapshotProviderConfiguration(progress))
            },
          })
        } else if (kind === 'delete') {
          effectStarted = true
          await deleteDownloadedLocalEmbeddingModel(operation.modelId, controller.signal)
        }
        if (signal.aborted || controller.signal.aborted || modelOperationRef.current !== operation) return
        operation.phase = 'persistence'
        setModelDownloadCanCancel(false)
        setDownloadProgress(null)
        const current = useSettingsStore.getState().settings
        observeLocalModelSettings(current)
        let saved = false
        try {
          // A newer explicit selection wins; retry never restores this reviewed choice.
          if (modelSelectionRevisionRef.current === selection) {
            if (kind === 'delete') {
              if (current.localEmbeddingModelId === operation.modelId && current.localEmbeddingModelSource === 'downloaded') {
                updateSettings({ localEmbeddingModelId: undefined, localEmbeddingModelSource: 'none' })
              }
            } else {
              updateSettings({
                embeddingMode: current.embeddingMode === 'provider' ? 'hybrid' : current.embeddingMode,
                localEmbeddingModelId: operation.modelId,
                localEmbeddingModelSource: kind === 'download' ? 'downloaded' : reviewedView.source,
              })
            }
          }
          saved = await flushLocalModelSelection(operation, signal)
        } catch {
          if (signal.aborted) return
          modelSelectionSaveRequiredRef.current = true
          setModelSelectionSaveRequired(true)
        }
        if (signal.aborted || !await readLocalModelState(operation, signal, saved) || !saved) return
        const acknowledged = useSettingsStore.getState().settings
        if (kind === 'enable' && (acknowledged.localEmbeddingModelId !== operation.modelId ||
          acknowledged.localEmbeddingModelSource !== reviewedView.source)) return
        const title = kind === 'enable'
          ? t('settingsWorkspace.saved')
          : t(kind === 'download' ? 'contextPanel.localModel.downloaded' : 'contextPanel.localModel.deleted')
        const success = { title, message: reviewedView.model.name, tone: 'mint' as const }
        if (kind === 'download') dialog.notice(success)
        else dialog.toast(success)
      } catch (error) {
        if (signal.aborted || (operation.phase === 'review' && controller.signal.aborted)) return
        if (error instanceof Error && error.name === 'AbortError') {
          controller.abort()
          return
        }
        setAssetError(error instanceof KnowledgeRepositoryConflictError ? 'conflict' : 'failed')
        if (effectStarted) {
          await readLocalModelState(operation, signal)
          if (signal.aborted) return
          if (kind === 'download') {
            dialog.notice({ title: t('contextPanel.localModel.downloadFailed'), message: t('contextPanel.localModel.downloadFailedDetail', { error: extractUserFacingErrorDetail(error) || t('contextPanel.localModel.unknownError') }), tone: 'danger' })
          }
        }
      } finally {
        if (modelOperationRef.current === operation) {
          if (controller.signal.aborted && !signal.aborted && effectStarted && operation.phase === 'running') {
            // Cancellation waits for the adapter, then reads possible durable effects.
            await readLocalModelState(operation, signal)
          }
          if (controller.signal.aborted && !signal.aborted && effectStarted && kind === 'download') setModelDownloadCancelled(true)
          if (modelOperationRef.current === operation) modelOperationRef.current = null
          if (!signal.aborted) {
            setBusyModelAction(null)
            setModelDownloadCanCancel(false)
            setCancellingModelDownload(false)
            setDownloadProgress(null)
          }
        }
        signal.removeEventListener('abort', abort)
      }
    })
  }

  const displayedModelOperation = modelOperationRef.current
  function cancelLocalModelDownload() {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || !displayedModelOperation || modelOperationRef.current !== displayedModelOperation ||
      displayedModelOperation.kind !== 'download' || displayedModelOperation.phase !== 'running' ||
      displayedModelOperation.controller.signal.aborted) return
    modelReadbackRequiredRef.current = true
    setModelReadbackRequired(true)
    setCancellingModelDownload(true)
    setDownloadProgress(null)
    displayedModelOperation.controller.abort()
  }

  async function retryLocalModelSelectionSave() {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || assetLock.current || !modelSelectionSaveRequiredRef.current) return
    assetLock.current = true
    setAssetBusy(true)
    const operation: LocalModelOperation = { controller: new AbortController(), kind: 'save', modelId: '', phase: 'persistence' }
    modelOperationRef.current = operation
    try {
      updateSettings(snapshotProviderConfiguration(useSettingsStore.getState().settings))
      const saved = await flushLocalModelSelection(operation, signal)
      if (!signal.aborted) await readLocalModelState(operation, signal, saved)
    } catch {
      if (!signal.aborted) {
        modelSelectionSaveRequiredRef.current = true
        setModelSelectionSaveRequired(true)
        await readLocalModelState(operation, signal)
      }
    } finally {
      if (modelOperationRef.current === operation) modelOperationRef.current = null
      assetLock.current = false
      if (!signal.aborted) setAssetBusy(false)
    }
  }

  function showLocalModelDetails(view: LocalEmbeddingModelView) {
    dialog.notice({
      title: t('contextPanel.localModel.statusPlaceholder'),
      message: t('contextPanel.localModel.placeholderMessage', {
        name: view.model.name,
        publisher: view.model.publisher ?? view.model.upstreamModel ?? '-',
        license: view.model.license ?? '-',
      }),
      tone: 'amber',
    })
  }

  async function rebuildIndex() {
    if (rebuildReadbackRequiredRef.current || importReadbackRequiredRef.current || selfTestReadbackRequiredRef.current) return
    const expectedDocuments = documents.map(document => ({ ...document }))
    const reviewedSettings = snapshotProviderConfiguration(settings)
    const reviewedProviders = snapshotProviderConfiguration(providers)
    const indexing = {
      embeddingMode: reviewedSettings.embeddingMode ?? 'hybrid',
      localEmbeddingModelId: reviewedSettings.localEmbeddingModelId, localEmbeddingModelSource: reviewedSettings.localEmbeddingModelSource,
    }
    await mutateAssets(async signal => {
      const controller = new AbortController()
      const operation: KnowledgeIndexOperation = { controller, phase: 'running' }
      const abort = () => controller.abort()
      signal.addEventListener('abort', abort, { once: true })
      rebuildOperationRef.current = operation
      setRebuilding(true)
      setRebuildCanCancel(true)
      setCancellingRebuild(false)
      setRebuildCancelled(false)
      try {
        const provider = await getPrimaryConfiguredProvider({ settings: reviewedSettings, providers: reviewedProviders, signal: controller.signal })
        if (signal.aborted || controller.signal.aborted) return
        const count = await rebuildRagKnowledgeEmbeddings({
          ...indexing, provider: provider ?? undefined,
        }, { signal: controller.signal, expectedDocuments })
        if (controller.signal.aborted) return
        operation.phase = 'readback'
        setRebuildCanCancel(false)
        if (!await refreshAfterAssetWrite(controller.signal)) {
          if (!signal.aborted) {
            rebuildReadbackRequiredRef.current = true
            setRebuildReadbackRequired(true)
          }
          return
        }
        dialog.notice({ title: t('contextPanel.localModel.rebuildDone'), message: t('contextPanel.localModel.rebuildDoneMessage', { count }), tone: 'mint' })
      } catch (error) {
        if (!controller.signal.aborted) throw error
        if (signal.aborted) return
        if (!(error instanceof Error && [
          'AbortError', 'KnowledgeRepositoryCancelledError', 'KnowledgeHybridIndexCancelledError',
          'KnowledgeColbertIndexCancelledError', 'KnowledgeAgenticIndexCancelledError',
        ].includes(error.name))) {
          // Keep failed repair visible; the owned cancellation readback runs exactly once.
          setAssetError(error instanceof KnowledgeRepositoryConflictError ? 'conflict' : 'failed')
        }
      } finally {
        if (rebuildOperationRef.current === operation) {
          if (controller.signal.aborted && !signal.aborted) {
            operation.phase = 'readback'
            setRebuildCanCancel(false)
            // Index/status writes may already be durable; cancellation is not rollback.
            const readback = await refresh()
            if (!signal.aborted) {
              rebuildReadbackRequiredRef.current = readback !== 'ready'
              setRebuildReadbackRequired(readback !== 'ready')
              setRebuildCancelled(true)
            }
          }
          if (rebuildOperationRef.current === operation) rebuildOperationRef.current = null
          if (!signal.aborted) {
            setRebuilding(false)
            setRebuildCanCancel(false)
            setCancellingRebuild(false)
          }
        }
        signal.removeEventListener('abort', abort)
      }
    })
  }

  const displayedRebuild = rebuildOperationRef.current
  function cancelKnowledgeRebuild() {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || !displayedRebuild || rebuildOperationRef.current !== displayedRebuild ||
      displayedRebuild.phase !== 'running' || displayedRebuild.controller.signal.aborted) return
    rebuildReadbackRequiredRef.current = true
    setRebuildReadbackRequired(true)
    setCancellingRebuild(true)
    displayedRebuild.controller.abort()
  }

  const modelStateRecoveryBlocked = assetBusy || assetReadbackRequired || importReadbackRequired || rebuildReadbackRequired || selfTestReadbackRequired || diagnosticReadbackRequired || modelSelectionSaveRequired
  const assetsBlocked = modelStateRecoveryBlocked || modelReadbackRequired
  const existingDocument = existingImport && catalogState === 'ready'
    ? documents.find(item => item.status === 'ready' && matchesImport(item, existingImport)) : undefined
  const knowledgeImportControls = showKnowledge ? (
    <KnowledgeImportSection
      collapsible={documents.length > 0 && focus !== 'import'}
      importing={importing}
      blocked={assetsBlocked}
      cancelling={cancellingImport}
      cancelled={importCancelled && !importing}
      onCancel={importCanCancel ? cancelKnowledgeImport : undefined}
      plainTitle={plainTitle}
      plainText={plainText}
      plainTextSaved={!!savedPaste.current}
      onPlainTitleChange={title => changePlainDraft({ ...plainDraft.current, title })}
      onPlainTextChange={text => changePlainDraft({ ...plainDraft.current, text })}
      onImportFile={() => { if (!importReadbackRequiredRef.current && !rebuildReadbackRequiredRef.current && !selfTestReadbackRequiredRef.current) void mutateAssets(() => runKnowledgeImport('file')) }}
      onImportPlainText={() => { if (!savedPaste.current && !importReadbackRequiredRef.current && !rebuildReadbackRequiredRef.current && !selfTestReadbackRequiredRef.current && reviewedPlainDraft === plainDraft.current) void mutateAssets(() => runKnowledgeImport('text')) }}
    />
  ) : null

  const summary = showContext && catalogState === 'ready' && contextSummaryItems.length ? <SettingsSummaryStrip items={contextSummaryItems} /> : undefined
  const toggles = (
      <View style={{ gap: isMinimal ? 0 : 8, marginTop: isMinimal ? 0 : 10 }}>
        {showMemory ? (
          <IsleToggle
            icon={foreground => <AppIcon name="reasoning" color={foreground} size={18} />}
            title={t('settings.longMemory')}
            description={!settings.memoryEnabled ? t('settingsSubsystem.paused') : undefined}
            active={!!settings.memoryEnabled}
            onPress={() => updateSettings({ memoryEnabled: !settings.memoryEnabled })}
          />
        ) : null}
        {showKnowledge ? (
          <IsleToggle
            icon={foreground => <AppIcon name="knowledge" color={foreground} size={18} />}
            title={t('settings.localKnowledge')}
            description={!settings.knowledgeEnabled ? t('settingsSubsystem.paused') : undefined}
            active={!!settings.knowledgeEnabled}
            onPress={() => updateSettings({ knowledgeEnabled: !settings.knowledgeEnabled })}
          />
        ) : null}
        {showContext ? (
          <IsleToggle
            icon={foreground => <AppIcon name="globe" color={foreground} size={18} />}
            title={t('settings.webSearch')}
            active={!!settings.webSearchEnabled}
            onPress={() => updateSettings({ webSearchEnabled: !settings.webSearchEnabled })}
          />
        ) : null}
        {showContext ? (
          <IsleToggle
            icon={foreground => <AppIcon name="reasoning" color={foreground} size={18} />}
            title={t('settings.modelContextCompression')}
            description={t('settings.modelContextCompressionHint')}
            active={!!settings.modelContextCompressionEnabled}
            onPress={() => updateSettings({ modelContextCompressionEnabled: !settings.modelContextCompressionEnabled })}
          />
        ) : null}
      </View>
  )
  return (
    <View style={{ paddingBottom: showKnowledge ? 12 : 0 }}>
      {activeContextSection !== 'tools' ? <>
      {assetBusy ? <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>{t('common.loading')}</Text> : null}
      {busyModelAction?.kind === 'download' && modelDownloadCanCancel ? <IsleButton label={t(cancellingModelDownload ? 'contextPanel.localModel.cancellingDownload' : 'contextPanel.localModel.cancelDownload')} onPress={cancelLocalModelDownload} disabled={cancellingModelDownload} /> : null}
      {modelDownloadCancelled ? <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>{t('contextPanel.localModel.downloadCancelled')}</Text> : null}
      {modelSelectionSaveRequired ? <View style={{ gap: 8 }}>
        <Text accessibilityRole="alert" style={{ color: colors.ui.tone.warning.foreground }}>{t('contextPanel.localModel.selectionSaveFailed')}</Text>
        <IsleButton label={t('contextPanel.localModel.retrySelectionSave')} onPress={() => void retryLocalModelSelectionSave()} disabled={assetBusy} />
      </View> : null}
      {ragEvaluating && ragEvaluationCanCancel ? <IsleButton label={t(cancellingRagEvaluation ? 'contextPanel.cancellingRagEvaluation' : 'contextPanel.cancelRagEvaluation')} onPress={cancelRagEvaluation} disabled={cancellingRagEvaluation} /> : null}
      {ragEvaluationCancelled ? <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>{t('contextPanel.ragEvaluationCancelled')}</Text> : null}
      {selfTesting && selfTestCanCancel ? <IsleButton label={t(cancellingSelfTest ? 'contextPanel.cancellingSelfTest' : 'contextPanel.cancelSelfTest')} onPress={cancelContextSelfTest} disabled={cancellingSelfTest} /> : null}
      {selfTestCancelled ? <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>{t('contextPanel.selfTestCancelled')}</Text> : null}
      {rebuilding && rebuildCanCancel ? <IsleButton label={t(cancellingRebuild ? 'contextPanel.cancellingKnowledgeRebuild' : 'contextPanel.cancelKnowledgeRebuild')} onPress={cancelKnowledgeRebuild} disabled={cancellingRebuild} /> : null}
      {rebuildCancelled ? <Text accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>{t('contextPanel.knowledgeRebuildCancelled')}</Text> : null}
      {assetError ? <Text accessibilityRole="alert" style={{ color: colors.ui.tone.warning.foreground }}>{t(assetError === 'conflict' ? 'settingsWorkspace.conflict' : assetError === 'readback' ? 'settingsSubsystem.operationReadbackFailed' : 'settingsSubsystem.operationFailed')}</Text> : null}
      {incompleteImport && catalogState === 'ready' ? <Text accessibilityRole="alert" style={{ color: colors.ui.tone.warning.foreground }}>{t('contextPanel.knowledgeImportNeedsIndex')}</Text> : null}
      {(assetReadbackRequired || rebuildReadbackRequired || selfTestReadbackRequired || diagnosticReadbackRequired || modelReadbackRequired) && catalogState !== 'failed' && modelCatalogState !== 'failed' ? <IsleButton label={t('common.retry')} onPress={() => void refresh({ clearModelReadback: true })} disabled={assetBusy} /> : null}
      {catalogState !== 'ready' ? <View style={{ gap: 8, paddingVertical: 8 }}>
        <Text accessibilityRole={catalogState === 'failed' ? 'alert' : undefined} accessibilityLiveRegion="polite" style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20 }}>{t(catalogState === 'failed' ? 'settingsSubsystem.loadFailed' : 'common.loading')}</Text>
        {catalogState === 'failed' && pendingImportReview.current ? <Text accessibilityRole="alert" style={{ color: colors.ui.tone.warning.foreground }}>{t('contextPanel.knowledgeImportUnverified')}</Text> : null}
        {catalogState === 'failed' ? <IsleButton label={t('common.retry')} onPress={() => void refresh({ clearModelReadback: true })} disabled={assetBusy} /> : null}
      </View> : null}
      {modelCatalogState !== 'ready' ? <View style={{ gap: 8, paddingVertical: 8 }}>
        <Text accessibilityRole={modelCatalogState === 'failed' ? 'alert' : undefined} accessibilityLiveRegion="polite" style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20 }}>{t(modelCatalogState === 'failed' ? 'contextPanel.localModel.loadFailed' : 'common.loading')}</Text>
        {modelCatalogState === 'failed' ? <IsleButton label={t('common.retry')} onPress={() => void refresh({ clearModelReadback: true })} disabled={assetBusy} /> : null}
        {modelStateInvalid ? <>
          <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20 }}>{t('contextPanel.localModel.stateInvalid')}</Text>
          <IsleButton tone="danger" label={t('contextPanel.localModel.reviewStateReset')} onPress={() => void reviewModelStateReset()} disabled={modelStateRecoveryBlocked} />
        </> : null}
      </View> : null}
      {catalogState === 'ready' && importReadbackRequired && !importing
        ? <IsleButton label={t('common.retry')} onPress={() => void refresh()} /> : null}
      </> : null}
      {!activeContextSection ? <ContextSettingsLead section={section} summary={summary} toggles={toggles} compact={compact} /> : null}
      {showContext && !activeContextSection && Platform.OS === 'web' ? (
        <Text accessibilityRole="alert" style={{ color: colors.ui.tone.warning.foreground, fontSize: 14, lineHeight: 20, marginTop: 10 }}>
          {t('contextPanel.webCompactStorageWarning')}
        </Text>
      ) : null}

      {showContext ? <SettingsTaskWorkspace onTaskChange={id => setActiveContextSection(id === 'rag-profile' ? 'rag' : id === 'search-provider' ? 'credentials' : id === 'tool-declarations' ? 'tools' : null)} tasks={[
        { id: 'search-provider', title: t('settings.webSearch'), description: t('settingsUx.searchHint'), summary: searchProviderLabel(searchProvider), icon: 'globe', content: <><MotiView from={target || motion !== 'full' ? undefined : { opacity: 0, translateY: -6 }} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }}>
              <SettingsSection id="search-provider"><View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                {SEARCH_PROVIDER_OPTIONS.map((mode) => (
                  <IslePressable key={mode} haptic accessibilityLabel={searchProviderLabel(mode)} accessibilityState={{ selected: searchProvider === mode }} onPress={() => selectSearchProvider(mode)} style={contextChipPressableStyle}>
                    <IsleChip active={searchProvider === mode}>{searchProviderLabel(mode)}</IsleChip>
                  </IslePressable>
                ))}
              </View></SettingsSection>
              {Platform.OS === 'web' && searchProvider === 'islemind' ? (
                <Text accessibilityRole="alert" style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, marginTop: 8 }}>
                  {t('search.failure.browser_transport_required')}
                </Text>
              ) : null}
            </MotiView>{searchCredentialsAvailable ? <MotiView from={target || motion !== 'full' ? undefined : { opacity: 0, translateY: -6 }} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }} style={{ marginTop: 8, ...foldoutPanelStyle }}>
            <ContextFoldoutHeader
              title={searchProviderLabel(searchProvider)}
              detail={searchCredentialsConfiguredCount
                ? t('contextPanel.searchApiActiveDetail', { count: searchCredentialsConfiguredCount })
                : t('contextPanel.searchApiCollapsedDetail')}
            />
            {keysLoadError ? <IsleButton label={t('common.retry')} onPress={() => setKeysLoadRequest(value => value + 1)} /> : null}
            {searchCredentialPresentation.fields.map((field) => (
              <IsleField key={field.id} label={field.label} style={{ marginTop: 10 }} inputProps={{ value: searchCredentialFieldValue(field.id), editable: keysReady && !keysSaving, onChangeText: searchCredentialFieldUpdater(field.id), secureTextEntry: field.secureTextEntry, autoCapitalize: 'none', autoCorrect: false, placeholder: field.placeholder }} />
            ))}
            {searchCredentialPresentation.showEndpoint ? <IsleField label={t('contextPanel.customSearchEndpoint')} style={{ marginTop: 10 }} inputProps={{ value: customSearchEndpointDraft, editable: keysReady && !keysSaving, onChangeText: value => changeSearchDraft(5, value), autoCapitalize: 'none', autoCorrect: false, placeholder: 'https://search.example.com?q={query}&limit={limit}' }} /> : null}
            {searchCredentialPresentation.showBearerKey ? <IsleField label={t('contextPanel.customSearchKey')} style={{ marginTop: 10 }} inputProps={{ value: customSearchKey, editable: keysReady && !keysSaving, onChangeText: value => changeSearchDraft(3, value), secureTextEntry: true, autoCapitalize: 'none', autoCorrect: false, placeholder: t('contextPanel.optionalBearerKey') }} /> : null}
            <IslePressable haptic accessibilityLabel={saved ? t('common.saved') : t('contextPanel.saveSearchConfig')} disabled={!keysReady || keysSaving} onPress={() => void saveTavilyKey()} style={{ ...fullWidthActionStyle, ...primaryActionSurface(colors), marginTop: 10 }}>
              <Text style={{ color: colors.ui.control.primaryForeground, fontSize: 14, fontWeight: '800' }}>{saved ? t('common.saved') : t('contextPanel.saveSearchConfig')}</Text>
              </IslePressable>
              {keysReady ? <IsleButton label={t('settingsWorkspace.reload')} disabled={keysSaving} onPress={() => void requestSearchDiscard(() => { setSaved(false); setKeysLoadRequest(value => value + 1) })} /> : null}
          </MotiView> : null}</> },
        { id: 'rag-profile', title: t('contextPanel.ragMode'), description: t('settingsUx.retrievalHint'), summary: ragSettingsSummary, icon: 'search-check', targets: ['local-model-mirror'], content: <MotiView from={target || motion !== 'full' ? undefined : { opacity: 0, translateY: -6 }} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }} style={{ marginTop: 8, ...foldoutPanelStyle }}>
        {embeddingJobs ? (
          <Text style={{ color: embeddingJobs.error ? colors.ui.tone.warning.foreground : colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 6 }}>
            {t('contextPanel.embeddingStatus', { running: embeddingJobs.running, failed: embeddingJobs.error })}
          </Text>
        ) : null}
        <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
          {(['hybrid', 'fts', 'off'] as const).map((mode) => (
            <IslePressable key={mode} haptic accessibilityLabel={mode === 'hybrid' ? t('contextPanel.ragHybrid') : mode === 'fts' ? t('contextPanel.ragFts') : t('contextPanel.ragOff')} accessibilityState={{ selected: (settings.ragMode ?? 'hybrid') === mode }} onPress={() => updateSettings({ ragMode: mode })} style={contextChipPressableStyle}>
              <IsleChip active={(settings.ragMode ?? 'hybrid') === mode}>{mode === 'hybrid' ? t('contextPanel.ragHybrid') : mode === 'fts' ? t('contextPanel.ragFts') : t('contextPanel.ragOff')}</IsleChip>
            </IslePressable>
          ))}
        </View>
        <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800', marginTop: 10 }}>{t('contextPanel.ragProfile')}</Text>
        <SettingsSection id="rag-profile"><View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
          {(['fast', 'balanced', 'deep', 'offline'] as const).map((profile) => (
            <IslePressable
              key={profile}
              haptic
              accessibilityRole="button"
              accessibilityLabel={t(`contextPanel.ragProfiles.${profile}`)}
              accessibilityState={{ selected: (settings.ragProfile ?? 'balanced') === profile }}
              onPress={() => updateSettings({ ragProfile: profile })}
              style={{
                flexBasis: profileBasis, flexGrow: 1, padding: 14, borderRadius: 14, gap: 12, borderWidth: 2,
                ...(singleProfileColumn ? { flexDirection: 'row', alignItems: 'center' } : { minHeight: 92 }),
                borderColor: (settings.ragProfile ?? 'balanced') === profile ? colors.primary : colors.ui.semantic.chrome.border,
                backgroundColor: colors.ui.semantic.surface.base,
              }}
            >
              <AppIcon name={({ fast: 'activity', balanced: 'layers', deep: 'search-check', offline: 'device' } as const)[profile]} color={colors.primary} size={26} />
              <Text style={{ flexShrink: 1, color: colors.text, fontSize: 16, fontWeight: '700' }}>{t(`contextPanel.ragProfiles.${profile}`)}</Text>
            </IslePressable>
          ))}
        </View></SettingsSection>
        <IslePressable
          haptic
          accessibilityRole="button"
          accessibilityLabel={`${t('contextPanel.agenticTechniques')}. ${t('contextPanel.agenticTechniquesCollapsedDetail', { count: enabledTechniqueCount })}`}
          accessibilityState={{ expanded: ragTechniquesOpen }}
          onPress={() => setRagTechniquesOpen((value) => !value)}
          style={{ marginTop: 10, minHeight: ISLE_MIN_TOUCH_TARGET, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 8, ...secondaryActionSurface(colors) }}
        >
          <AppIcon name="workflow" color={colors.textTertiary} size={16} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>{t('contextPanel.agenticTechniques')}</Text>
            <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 1 }}>{t('contextPanel.agenticTechniquesCollapsedDetail', { count: enabledTechniqueCount })}</Text>
          </View>
          <MotiView animate={{ rotate: ragTechniquesOpen ? '180deg' : '0deg' }} transition={{ type: 'timing', duration: motion === 'full' ? 160 : 0 }}>
            <AppIcon name="collapse" color={colors.textTertiary} size={16} />
          </MotiView>
        </IslePressable>
        {ragTechniquesOpen ? (
          <MotiView from={target || motion !== 'full' ? undefined : { opacity: 0, translateY: -6 }} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }}>
            <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 10 }}>
              {t('contextPanel.agenticTechniquesHelp')}
            </Text>
            <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
              {[
                ['ragQueryRewriteEnabled', 'queryRewrite'],
                ['ragHydeEnabled', 'hyde'],
                ['ragFlareEnabled', 'flare'],
                ['ragCrossEncoderEnabled', 'crossEncoder'],
                ['ragLlmlinguaEnabled', 'llmlingua'],
                ['ragRaptorEnabled', 'raptor'],
                ['ragGraphEnabled', 'graph'],
                ['ragColbertEnabled', 'colbert'],
              ].map(([key, label]) => {
                const settingKey = key as keyof Pick<Settings, 'ragQueryRewriteEnabled' | 'ragHydeEnabled' | 'ragFlareEnabled' | 'ragCrossEncoderEnabled' | 'ragLlmlinguaEnabled' | 'ragRaptorEnabled' | 'ragGraphEnabled' | 'ragColbertEnabled'>
                const active = settings[settingKey] !== false
                const toggle = () => updateSettings({ [settingKey]: !settings[settingKey] })
                return (
                <IslePressable key={key} haptic accessibilityRole="checkbox" accessibilityLabel={t(`contextPanel.techniques.${label}`)} accessibilityState={{ checked: active }} onPress={toggle} {...toggleKeyboardProps(toggle)} style={contextChipPressableStyle}>
                  <IsleChip active={active}>{t(`contextPanel.techniques.${label}`)}</IsleChip>
                </IslePressable>
                )
              })}
            </View>
          </MotiView>
        ) : null}
        <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800', marginTop: 10 }}>{t('contextPanel.embeddingStrategy')}</Text>
        <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
          {(['hybrid', 'provider', 'local'] as const).map((mode) => (
            <IslePressable key={mode} haptic accessibilityLabel={mode === 'hybrid' ? t('contextPanel.embeddingHybrid') : mode === 'provider' ? t('contextPanel.embeddingProvider') : t('contextPanel.embeddingLocal')} accessibilityState={{ selected: (settings.embeddingMode ?? 'hybrid') === mode }} onPress={() => updateSettings({ embeddingMode: mode })} style={contextChipPressableStyle}>
              <IsleChip active={(settings.embeddingMode ?? 'hybrid') === mode}>{mode === 'hybrid' ? t('contextPanel.embeddingHybrid') : mode === 'provider' ? t('contextPanel.embeddingProvider') : t('contextPanel.embeddingLocal')}</IsleChip>
            </IslePressable>
          ))}
        </View>
        <IslePressable
          haptic
          accessibilityRole="button"
          accessibilityLabel={`${t('contextPanel.localModel.title')}. ${t('contextPanel.localModel.collapsedDetail', { active: activeLocalModelCount, downloadable: downloadableLocalModels.length, planned: plannedLocalCapabilities.length })}. ${t('contextPanel.localModel.mirrorBaseUrl')}: ${mirrorStatus}`}
          accessibilityState={{ expanded: localModelsOpen }}
          onPress={() => setLocalModelsOpen((value) => !value)}
          style={{ marginTop: 10, minHeight: ISLE_MIN_TOUCH_TARGET, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 8, ...secondaryActionSurface(colors) }}
        >
          <AppIcon name="device" color={colors.textTertiary} size={16} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>{t('contextPanel.localModel.title')}</Text>
            <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 1 }}>{t('contextPanel.localModel.collapsedDetail', { active: activeLocalModelCount, downloadable: downloadableLocalModels.length, planned: plannedLocalCapabilities.length })}</Text>
            <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20 }}>{t('contextPanel.localModel.mirrorBaseUrl')}: {mirrorStatus}</Text>
          </View>
          <MotiView animate={{ rotate: localModelsOpen ? '180deg' : '0deg' }} transition={{ type: 'timing', duration: motion === 'full' ? 160 : 0 }}>
            <AppIcon name="collapse" color={colors.textTertiary} size={16} />
          </MotiView>
        </IslePressable>
        {localModelsOpen ? (
          <MotiView from={target || motion !== 'full' ? undefined : { opacity: 0, translateY: -6 }} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }} style={{ marginTop: 10 }}>
            <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20 }}>
              {t('contextPanel.localModel.priority')}
            </Text>
            <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 4 }}>
              {t('contextPanel.localModel.capabilityNotice')}
            </Text>
            <SettingsSection id="local-model-mirror"><SavedSettingsField
              session={fieldSession}
              settingKey="localModelDownloadMirrorBaseUrl"
              value={settings.localModelDownloadMirrorBaseUrl ?? ''}
              normalize={value => value.trim()}
              onCommit={value => updateSettings({ localModelDownloadMirrorBaseUrl: value })}
              label={t('contextPanel.localModel.mirrorBaseUrl')}
              note={t('contextPanel.localModel.mirrorHelp')}
              style={{ marginTop: 10 }}
              inputProps={{
                returnKeyType: 'done',
                autoCapitalize: 'none',
                autoCorrect: false,
                placeholder: t('contextPanel.localModel.mirrorPlaceholder'),
              }}
            /></SettingsSection>
            <View style={{ marginTop: 10, gap: 10 }}>
              {downloadableLocalModels.length ? (
                <View style={{ gap: 8 }}>
                  <Text style={{ color: colors.textTertiary, fontSize: 14, fontWeight: '700' }}>{t('contextPanel.localModel.downloadableModels')}</Text>
                  {downloadableLocalModels.map((view, index) => (
                    <MotiView
                      key={view.model.id}
                      from={motion === 'full' ? { opacity: 0, translateY: 8 } : { opacity: 0 }}
                      animate={{ opacity: 1, translateY: 0 }}
                      transition={{ type: 'timing', duration: motion === 'full' ? motionTokens.duration.fast : 0, delay: motion === 'full' ? Math.min(index * 24, 120) : 0 }}
                    >
                      <LocalModelRow
                        view={view}
                        busyAction={busyModelAction?.modelId === view.model.id ? busyModelAction.kind : undefined}
                        downloading={busyModelAction?.modelId === view.model.id && modelDownloadCanCancel && !cancellingModelDownload}
                        blocked={assetsBlocked || modelCatalogState !== 'ready'}
                        progress={downloadProgress?.modelId === view.model.id ? downloadProgress : undefined}
                        onDownload={event => void runLocalModelOperation('download', view, event)}
                        onDetails={() => showLocalModelDetails(view)}
                        onEnable={event => void runLocalModelOperation('enable', view, event)}
                        onDelete={event => void runLocalModelOperation('delete', view, event)}
                      />
                    </MotiView>
                  ))}
                </View>
              ) : modelCatalogState === 'ready' ? (
                <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20 }}>{t('contextPanel.localModel.noDownloadableModels')}</Text>
              ) : null}
              {plannedLocalCapabilities.length ? (
                <View style={{ gap: 8 }}>
                  <Text style={{ color: colors.textTertiary, fontSize: 14, fontWeight: '700' }}>{t('contextPanel.localModel.capabilityStatus')}</Text>
                  <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20 }}>{t('contextPanel.localModel.capabilityStatusHelp')}</Text>
                  {plannedLocalCapabilities.map((view) => (
                    <LocalCapabilityRow
                      key={view.model.id}
                      view={view}
                      settings={settings}
                      onDetails={() => showLocalModelDetails(view)}
                    />
                  ))}
                </View>
              ) : null}
            </View>
            <IslePressable
              haptic
              accessibilityLabel={rebuilding ? t('contextPanel.localModel.rebuilding') : t('contextPanel.localModel.rebuildIndex')}
              accessibilityState={{ busy: rebuilding }}
              onPress={() => void rebuildIndex()}
              disabled={assetsBlocked}
              style={{ marginTop: 10, minHeight: 44, ...secondaryActionSurface(colors), alignItems: 'center', justifyContent: 'center', opacity: assetsBlocked ? 0.65 : 1 }}
            >
              <Text style={{ color: colors.textSecondary, fontSize: 14, fontWeight: '800' }}>{rebuilding ? t('contextPanel.localModel.rebuilding') : t('contextPanel.localModel.rebuildIndex')}</Text>
            </IslePressable>
          </MotiView>
        ) : null}
        <IslePressable
          haptic
          accessibilityLabel={t('contextPanel.clearRagCache')}
          accessibilityState={{ busy: clearingRagCache, disabled: assetsBlocked }}
          disabled={assetsBlocked}
          onPress={() => void runRagDiagnostic('cache')}
          style={{ ...fullWidthActionStyle, ...secondaryActionSurface(colors), marginTop: 10, opacity: assetsBlocked ? 0.65 : 1 }}
        >
          <Text style={{ color: colors.textSecondary, fontSize: 14, fontWeight: '800' }}>{t('contextPanel.clearRagCache')}</Text>
        </IslePressable>
        <ContextDiagnosticsSection
          selfTesting={selfTesting}
          selfTestBlocked={assetsBlocked}
          selfTestResult={selfTestResult}
          ragEvaluating={ragEvaluating}
          ragEvaluationBlocked={assetsBlocked}
          ragEvaluation={ragEvaluation}
          ragLogs={ragLogs}
          indexingJobs={indexingJobs}
          onRunSelfTest={() => void runContextSelfTest()}
          onRunRagEvaluation={() => void runRagEvaluation()}
          primaryActionStyle={{ ...fullWidthActionStyle, ...primaryActionSurface(colors) }}
          assetCardSurface={(borderColor) => assetCardSurface(colors, borderColor)}
        />
            </MotiView> },
        { id: 'tool-declarations', title: t('toolDeclarations.title'), description: t('toolDeclarations.taskHint'),
          summary: t(normalizeSettingsToolDeclarationMode(settings.toolDeclarationMode) === 'auto' ? 'toolDeclarations.auto' : 'toolDeclarations.full'),
          icon: 'workflow', content: <SettingsSection id="tool-declarations"><ToolDeclarationSettings session={fieldSession} /></SettingsSection> },
      ]} /> : null}
      {knowledgeImportControls}
      {showKnowledge && existingDocument && onOpenKnowledge ? (
        <IsleButton label={t('contextPanel.openExistingKnowledge', { title: existingDocument.title })}
          disabled={assetsBlocked} onPress={() => onOpenKnowledge(existingDocument.id)} />
      ) : null}

      {showMemory && editingMemory ? <MemoryCorrectionSection key={editingMemory.id} memory={editingMemory}
        currentMemory={memories.find(memory => memory.id === editingMemory.id)}
        blocked={assetsBlocked || catalogState !== 'ready'} onClose={closeMemoryEditor} onSave={async (memory, text, editorSignal) => {
          let saved = false
          await mutateAssets(async signal => {
            await knowledgeRepository.updateMemoryText(memory.id, text, { expectedMemory: memory, signal: editorSignal })
            if (signal.aborted) return
            saved = true
            await refreshAfterAssetWrite(signal)
          })
          return saved
        }} /> : null}
      {showMemory ? <ManualMemorySection blocked={assetsBlocked || !!editingMemory || catalogState !== 'ready'} onSave={async draft => {
        let saved = false
        await mutateAssets(async signal => {
          await saveManualMemory(draft, signal)
          if (signal.aborted) return
          saved = true
          resetMemoryAssetView()
          await refreshAfterAssetWrite(signal)
        })
        return saved
      }} /> : null}
      {showMemory && catalogState === 'ready' ? <ContextList
        disabled={assetsBlocked || !!editingMemory}
        title={t('contextPanel.memoryCount', { count: memories.length })}
        empty={t('contextPanel.noMemories')}
        emptyDetail={t('contextPanel.noMemoriesDetail')}
        emptyVisible={!memories.length}
        onClear={() => mutateAssets(async signal => {
          await clearMemories(memories, signal)
          if (signal.aborted) return
          resetMemoryAssetView()
          await refreshAfterAssetWrite(signal)
        })}
      >
        <MemoryReviewSection
          memories={memories}
          pendingMemories={pendingMemories}
          filteredMemories={filteredMemories}
          filteredPendingMemories={filteredPendingMemories}
          visibleMemories={visibleMemories}
          memoryStatusCounts={memoryStatusCounts}
          memoryReviewSummary={memoryReviewSummary}
          memoryStatusFocus={memoryStatusFocus}
          memoryReviewFocus={memoryReviewFocus}
          memorySortMode={memorySortMode}
          memoryFilter={memoryFilter}
          hasMemoryFilters={hasMemoryFilters}
          canConfirmFilteredMemories={canConfirmFilteredMemories}
          canRejectFilteredMemories={canRejectFilteredMemories}
          confirmingMemories={confirmingMemories || assetsBlocked || !!editingMemory}
          memoryPreviewLimit={memoryPreviewLimit}
          showAllMemories={showAllMemories}
          contextChipPressableStyle={contextChipPressableStyle}
          itemRowActionStyle={itemRowActionStyle}
          fullWidthActionStyle={fullWidthActionStyle}
          rowActionSurface={() => rowActionSurface(colors)}
          primaryActionSurface={() => primaryActionSurface(colors)}
          secondaryActionSurface={() => secondaryActionSurface(colors)}
          memoryEmptyMessage={memoryEmptyMessage}
          onSetMemoryStatusFocus={setMemoryStatusFocus}
          onSetMemoryReviewFocus={setMemoryReviewFocus}
          onSetMemorySortMode={setMemorySortMode}
          onSetMemoryFilter={setMemoryFilter}
          onResetMemoryFilters={resetMemoryAssetView}
          onSetShowAllMemories={setShowAllMemories}
          onConfirmPendingMemories={(targetMemories, filtered) => void mutateAssets(signal => confirmPendingMemories(signal, targetMemories, filtered))}
          onRejectPendingMemories={(targetMemories) => void mutateAssets(signal => rejectPendingMemories(signal, targetMemories))}
          onToggleMemory={(memory) => mutateAssets(signal => toggleMemory(memory, signal))}
          onDeleteMemory={(memory) => mutateAssets(async signal => {
            await deleteMemory(memory, signal)
            if (signal.aborted) return
            await refreshAfterAssetWrite(signal)
          })}
          renderDebugStat={(label, value) => <DebugStat label={label} value={value} />}
          renderItemRow={({ memory, key, title, description, meta, deleteName, trailing, onToggle, onDelete }) => (
            <ItemRow
              key={key}
              disabled={assetsBlocked || !!editingMemory}
              testID={`memory-item-${key}`}
              title={title}
              description={description}
              meta={meta}
              deleteName={deleteName}
              trailing={trailing}
              onToggle={onToggle}
              onDelete={onDelete}
              onEdit={() => {
                if (assetLock.current || editingMemoryRef.current || lifetime.current?.signal.aborted) return
                const reviewed = snapshotKnowledgeMemory(memory)
                editingMemoryRef.current = reviewed
                setEditingMemory(reviewed)
              }}
            />
          )}
        />
      </ContextList> : null}

      {showKnowledge && catalogState === 'ready' ? <ContextList
        disabled={assetsBlocked}
        title={t('contextPanel.knowledgeCount', { count: documents.length })}
        empty={t('contextPanel.noKnowledgeFiles')}
        emptyDetail={t('contextPanel.noKnowledgeFilesDetail')}
        emptyVisible={!documents.length}
        onClear={() => mutateAssets(async signal => {
          await clearKnowledge(documents, signal)
          await refreshAfterAssetWrite(signal)
        })}
      >
        {documents.length ? <IsleField
                  label={t('contextPanel.knowledgeFilter')}
                  style={{ marginBottom: 10 }}
                  inputProps={{
                    testID: 'knowledge-search',
                    value: knowledgeFilter,
                    onChangeText: setKnowledgeFilter,
                    autoCapitalize: 'none',
                    autoCorrect: false,
                    placeholder: t('contextPanel.knowledgeFilterPlaceholder'),
                  }}
                /> : null}
        {documents.length ? (
          <>
                {knowledgeStatusCounts.failed || knowledgeStatusCounts.empty ? (
                  <Text testID="knowledge-readiness-warning" style={{ color: knowledgeStatusCounts.failed ? colors.ui.tone.danger.foreground : colors.ui.tone.warning.foreground, fontSize: 14, lineHeight: 20, marginBottom: 10 }}>
                    {knowledgeStatusCounts.failed && knowledgeStatusCounts.empty
                      ? t('contextPanel.knowledgeReadinessWarning', { failed: knowledgeStatusCounts.failed, empty: knowledgeStatusCounts.empty })
                      : knowledgeStatusCounts.failed
                        ? t('contextPanel.knowledgeFailedWarning', { failed: knowledgeStatusCounts.failed })
                        : t('contextPanel.knowledgeEmptyWarning', { empty: knowledgeStatusCounts.empty })}
                  </Text>
                ) : null}
            <ContextDisclosureRow
              title={t('contextPanel.knowledgeTools')}
              detail={t('contextPanel.knowledgeToolsCollapsedDetail', { ready: knowledgeStatusCounts.ready, failed: knowledgeStatusCounts.failed, empty: knowledgeStatusCounts.empty })}
              icon={<AppIcon name="filter" color={colors.textTertiary} size={15} />}
              open={knowledgeToolsVisible}
              onPress={() => setKnowledgeToolsOpen(!knowledgeToolsVisible)}
            />
            {knowledgeToolsVisible ? (
              <MotiView from={target || motion !== 'full' ? undefined : { opacity: 0, translateY: -6 }} animate={{ opacity: 1, translateY: 0 }} transition={{ type: 'timing', duration: motion === 'full' ? 144 : 0 }} style={{ marginTop: 10 }}>
                <View testID="knowledge-readiness-summary" style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
                  <DebugStat label={t('contextPanel.knowledgeReadyCount')} value={String(knowledgeStatusCounts.ready)} />
                  <DebugStat label={t('contextPanel.knowledgeIndexingCount')} value={String(knowledgeStatusCounts.indexing)} />
                  <DebugStat label={t('contextPanel.knowledgeFailedCount')} value={String(knowledgeStatusCounts.failed)} />
                  <DebugStat label={t('contextPanel.knowledgeEmptyCount')} value={String(knowledgeStatusCounts.empty)} />
                </View>
                <View testID="knowledge-status-focus" style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
                  {([
                    ['all', t('contextPanel.statusFocusAll', { count: documents.length })],
                    ['ready', t('contextPanel.statusFocusReady', { count: knowledgeStatusCounts.ready })],
                    ['extracting', t('contextPanel.statusFocusIndexing', { count: knowledgeStatusCounts.indexing })],
                    ['error', t('contextPanel.statusFocusFailed', { count: knowledgeStatusCounts.failed })],
                    ['empty', t('contextPanel.statusFocusEmpty', { count: knowledgeStatusCounts.empty })],
                  ] satisfies Array<[KnowledgeStatusFocus, string]>).map(([status, label]) => (
                    <IslePressable key={status} haptic accessibilityLabel={label} accessibilityState={{ selected: knowledgeStatusFocus === status }} onPress={() => setKnowledgeStatusFocus(status)} style={contextChipPressableStyle}>
                      <IsleChip active={knowledgeStatusFocus === status}>{label}</IsleChip>
                    </IslePressable>
                  ))}
                </View>
                {knowledgeRecoverySummary.recoverableDocuments || knowledgeRecoverySummary.failedJobs ? (
                  <View testID="knowledge-recovery-summary" style={{ marginBottom: 10, padding: 10, ...assetCardSurface(colors, knowledgeRecoverySummary.failedDocuments || knowledgeRecoverySummary.failedJobs ? colors.ui.tone.danger.border : colors.ui.tone.warning.border) }}>
                    <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800' }}>{t('contextPanel.knowledgeRecoveryTitle')}</Text>
                    <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 4 }}>
                      {t('contextPanel.knowledgeRecoverySummary', {
                        failed: knowledgeRecoverySummary.failedDocuments,
                        indexing: knowledgeRecoverySummary.indexingDocuments,
                        empty: knowledgeRecoverySummary.emptyDocuments,
                        jobs: knowledgeRecoverySummary.failedJobs,
                      })}
                    </Text>
                    <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, marginTop: 6 }}>{t('contextPanel.knowledgeRecoverySourceHint')}</Text>
                    {knowledgeRecoverySummary.lastError ? (
                      <Text style={{ color: colors.ui.tone.danger.foreground, fontSize: 14, lineHeight: 20, marginTop: 6 }}>
                        {t('contextPanel.knowledgeRecoveryLastError', { error: knowledgeRecoverySummary.lastError })}
                      </Text>
                    ) : null}
                    <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                      {knowledgeRecoverySummary.failedDocuments ? (
                        <IslePressable haptic accessibilityLabel={t('contextPanel.knowledgeRecoveryShowFailed')} onPress={() => focusKnowledgeRecovery('error')} style={{ ...itemRowActionStyle, ...rowActionSurface(colors) }}>
                          <Text style={{ color: colors.ui.tone.danger.foreground, fontSize: 14, fontWeight: '800' }}>{t('contextPanel.knowledgeRecoveryShowFailed')}</Text>
                        </IslePressable>
                      ) : null}
                      {knowledgeRecoverySummary.emptyDocuments ? (
                        <IslePressable haptic accessibilityLabel={t('contextPanel.knowledgeRecoveryShowEmpty')} onPress={() => focusKnowledgeRecovery('empty')} style={{ ...itemRowActionStyle, ...rowActionSurface(colors) }}>
                          <Text style={{ color: colors.ui.tone.warning.foreground, fontSize: 14, fontWeight: '800' }}>{t('contextPanel.knowledgeRecoveryShowEmpty')}</Text>
                        </IslePressable>
                      ) : null}
                      <IslePressable haptic accessibilityLabel={rebuilding ? t('contextPanel.localModel.rebuilding') : t('contextPanel.knowledgeRecoveryRebuild')} accessibilityState={{ busy: rebuilding }} onPress={() => void rebuildIndex()} disabled={assetsBlocked} style={{ ...itemRowActionStyle, ...primaryActionSurface(colors), opacity: assetsBlocked ? 0.65 : 1 }}>
                        <Text style={{ color: colors.ui.control.primaryForeground, fontSize: 14, fontWeight: '800' }}>{rebuilding ? t('contextPanel.localModel.rebuilding') : t('contextPanel.knowledgeRecoveryRebuild')}</Text>
                      </IslePressable>
                    </View>
                  </View>
                ) : null}
                <View testID="knowledge-sort-mode" style={{ marginBottom: 10 }}>
                  <Text style={{ color: colors.textTertiary, fontSize: 14, fontWeight: '700', marginBottom: 6 }}>{t('contextPanel.knowledgeSort')}</Text>
                  <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                    {([
                      ['updated', t('contextPanel.knowledgeSortUpdated')],
                      ['needsReview', t('contextPanel.knowledgeSortNeedsReview')],
                      ['chunks', t('contextPanel.knowledgeSortChunks')],
                      ['title', t('contextPanel.knowledgeSortTitle')],
                    ] satisfies Array<[KnowledgeSortMode, string]>).map(([mode, label]) => (
                      <IslePressable key={mode} haptic accessibilityLabel={label} accessibilityState={{ selected: knowledgeSortMode === mode }} onPress={() => setKnowledgeSortMode(mode)} style={contextChipPressableStyle}>
                        <IsleChip active={knowledgeSortMode === mode}>{label}</IsleChip>
                      </IslePressable>
                    ))}
                  </View>
                </View>
              </MotiView>
            ) : null}
          </>
        ) : null}
        {hasKnowledgeFilters ? (
          <View testID="knowledge-filter-summary" style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 10 }}>
            <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, flex: 1, minWidth: 0 }}>
              {t('contextPanel.knowledgeFilterSummary', { count: filteredDocuments.length, total: documents.length })}
            </Text>
            <IslePressable
              haptic
              onPress={() => {
                setKnowledgeFilter('')
                setKnowledgeStatusFocus('all')
                setShowAllKnowledge(false)
              }}
              accessibilityLabel={t('contextPanel.clearKnowledgeFilters')}
              style={{ ...itemRowActionStyle, ...rowActionSurface(colors) }}
            >
              <Text style={{ color: colors.textSecondary, fontSize: 14, fontWeight: '800' }}>{t('contextPanel.clearKnowledgeFilters')}</Text>
            </IslePressable>
          </View>
        ) : null}
        {filteredDocuments.length > knowledgePreviewLimit ? (
          <Text testID="knowledge-list-showing-count" style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginBottom: 8 }}>
            {t('contextPanel.knowledgeListShowing', { shown: visibleDocuments.length, total: filteredDocuments.length })}
          </Text>
        ) : null}
        {hasKnowledgeFilters && !filteredDocuments.length ? (
          <Text testID="knowledge-filter-empty" style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, marginBottom: 8 }}>
            {knowledgeEmptyMessage}
          </Text>
        ) : null}
        {visibleDocuments.map((document) => (
          <ItemRow
            key={document.id}
            disabled={assetsBlocked}
            testID={`knowledge-item-${document.id}`}
            onOpen={onOpenKnowledge ? () => onOpenKnowledge(document.id) : undefined}
            title={document.title}
            statusLabel={t(document.status === 'ready' ? document.chunkCount > 0 ? 'contextPanel.knowledgeStatusReady' : 'contextPanel.knowledgeStatusEmpty' : document.status === 'extracting' ? 'contextPanel.knowledgeStatusIndexing' : 'contextPanel.knowledgeStatusFailed')}
            description={t('contextPanel.chunkDescription', { count: document.chunkCount, kb: formatKnowledgeKilobytes(document.size) })}
            meta={formatKnowledgeMeta(document, t, i18n.language)}
            deleteName={document.title}
            onDelete={() => mutateAssets(async signal => {
              await deleteKnowledgeDocument(document, signal)
              if (signal.aborted) return
              await refreshAfterAssetWrite(signal)
            })}
          />
        ))}
        {filteredDocuments.length > knowledgePreviewLimit ? (
          <IslePressable
            haptic
            onPress={() => setShowAllKnowledge((current) => !current)}
            accessibilityLabel={showAllKnowledge ? t('contextPanel.showFewerKnowledge') : t('contextPanel.showAllKnowledge', { count: filteredDocuments.length })}
            testID="knowledge-list-toggle"
            style={{ ...fullWidthActionStyle, ...secondaryActionSurface(colors), marginTop: 10 }}
          >
            <Text style={{ color: colors.textSecondary, fontSize: 14, fontWeight: '800' }}>
              {showAllKnowledge
                ? t('contextPanel.showFewerKnowledge')
                : t('contextPanel.showMoreKnowledge', { count: filteredDocuments.length - visibleDocuments.length })}
            </Text>
          </IslePressable>
        ) : null}
      </ContextList> : null}
    </View>
  )
}

function ContextFoldoutHeader({ title, detail }: { title: string; detail?: string }) {
  const { colors } = useAppTheme()
  return (
    <View style={{ marginBottom: 10 }}>
      <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '800', includeFontPadding: false }}>
        {title}
      </Text>
      {detail ? (
        <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 2, fontWeight: '700', includeFontPadding: false }}>
          {detail}
        </Text>
      ) : null}
    </View>
  )
}

function ContextDisclosureRow({ title, detail, icon, open, onPress }: { title: string; detail: string; icon: ReactNode; open: boolean; onPress: () => void }) {
  const { colors, canonicalThemeId } = useAppTheme()
  const motion = useMotionPreference(true)
  if (canonicalThemeId === 'minimal') {
    return (
      <IslePressable haptic accessibilityRole="button" accessibilityLabel={`${title}. ${detail}`} accessibilityState={{ expanded: open }} onPress={onPress} style={{ minHeight: 50, paddingVertical: 7, flexDirection: 'row', alignItems: 'center', gap: 9, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.ui.semantic.chrome.border }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '700' }}>{title}</Text>
          <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 1, fontWeight: '500' }}>{detail}</Text>
        </View>
        <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>{open ? '−' : '+'}</Text>
      </IslePressable>
    )
  }
  if (canonicalThemeId === 'material') {
    return (
      <IslePressable haptic accessibilityRole="button" accessibilityLabel={`${title}. ${detail}`} accessibilityState={{ expanded: open }} onPress={onPress} style={{ minHeight: 48, paddingHorizontal: 9, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: open ? colors.ui.semantic.surface.base : colors.ui.semantic.surface.muted, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.ui.section.divider, borderRadius: 4 }}>
        {icon}
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: colors.text, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>{title}</Text>
          <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 1, fontWeight: '500' }}>{detail}</Text>
        </View>
      </IslePressable>
    )
  }
  if (canonicalThemeId === 'liquid-glass') {
    return (
      <IslePressable
        haptic
        accessibilityRole="button"
        accessibilityLabel={`${title}. ${detail}`}
        accessibilityState={{ expanded: open }}
        onPress={onPress}
        style={{ minHeight: ISLE_MIN_TOUCH_TARGET, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 9, backgroundColor: colors.ui.actionBar.itemBackground, borderWidth: 1, borderColor: colors.ui.actionBar.itemBorder, borderRadius: colors.ui.radius.controlLarge, ...glassShadowStyle(colors, 'control') }}
      >
        {icon}
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>{title}</Text>
          <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 1 }}>{detail}</Text>
        </View>
        <MotiView animate={{ rotate: open ? '180deg' : '0deg' }} transition={{ type: 'timing', duration: motion === 'full' ? 160 : 0 }}>
          <AppIcon name="collapse" color={colors.textTertiary} size={16} />
        </MotiView>
      </IslePressable>
    )
  }
  return (
    <IslePressable
      haptic
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${detail}`}
      accessibilityState={{ expanded: open }}
      onPress={onPress}
      style={{ minHeight: ISLE_MIN_TOUCH_TARGET, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 8, ...secondaryActionSurface(colors) }}
    >
      {icon}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>{title}</Text>
        <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 1 }}>{detail}</Text>
      </View>
      <MotiView animate={{ rotate: open ? '180deg' : '0deg' }} transition={{ type: 'timing', duration: motion === 'full' ? 160 : 0 }}>
        <AppIcon name="collapse" color={colors.textTertiary} size={16} />
      </MotiView>
    </IslePressable>
  )
}

function LocalModelRow({ view, busyAction, downloading, blocked, progress, onDownload, onDetails, onEnable, onDelete }: {
  view: LocalEmbeddingModelView
  busyAction?: LocalModelOperationKind
  downloading: boolean
  blocked: boolean
  progress?: LocalEmbeddingDownloadProgress
  onDownload: (event: GestureResponderEvent) => void
  onDetails: () => void
  onEnable: (event: GestureResponderEvent) => void
  onDelete: (event: GestureResponderEvent) => void
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const { width, fontScale } = useWorkspaceViewport()
  const stackedStatus = width / fontScale < 600
  const canEnable = view.source !== 'none'
  const downloadable = isDownloadableLocalModel(view)
  const canDownload = downloadable && (
    (!view.downloaded && !view.bundled) || (view.status === 'verify-failed' && !canEnable)
  )
  const modelMeta = [
    capabilityLabel(view.model.capability ?? 'embedding', t),
    view.model.language,
    downloadable ? formatModelBytes(view.model.sizeBytes) : t('contextPanel.localModel.notProvided'),
    view.model.dimension ? `${view.model.dimension}d` : t('contextPanel.localModel.reservedCapability'),
  ].join(' · ')
  const statusLabel = view.active
    ? t('contextPanel.localModel.statusEnabled')
    : view.status === 'planned'
      ? t('contextPanel.localModel.statusPlaceholder')
    : view.status === 'bundled'
      ? t('contextPanel.localModel.statusBundled')
      : view.status === 'downloaded'
        ? t('contextPanel.localModel.statusDownloaded')
        : view.status === 'verify-failed'
          ? t('contextPanel.localModel.statusFailed')
          : downloadable
            ? t('contextPanel.localModel.statusNotDownloaded')
            : t('contextPanel.localModel.statusPlaceholder')
  const progressPercent = progress?.percent ?? 0
  const progressStage = progress ? t(`contextPanel.localModel.downloadStages.${progress.stage}`) : ''
  const progressText = progress
    ? t('contextPanel.localModel.progressText', {
        percent: progress.percent,
        file: progress.filePath,
        index: progress.fileIndex,
        count: progress.fileCount,
        stage: progressStage,
      })
    : ''
  return (
    <View style={{ padding: 10, ...assetCardSurface(colors, view.active ? colors.ui.control.primaryBorder : colors.material.stroke) }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
        <View style={{ width: 34, height: 34, borderRadius: Math.min(colors.ui.radius.controlMiddle, 8), alignItems: 'center', justifyContent: 'center', backgroundColor: view.active ? colors.ui.control.primaryBackground : colors.ui.icon.accentBackground }}>
          {view.active ? <AppIcon name="check" color={colors.ui.control.primaryForeground} size={16} /> : <AppIcon name="device" color={colors.textTertiary} size={16} />}
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800' }}>{view.model.name}</Text>
          <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, marginTop: 2 }}>
            {modelMeta}
          </Text>
        </View>
        <Text style={{ width: stackedStatus ? '100%' : undefined, color: view.active ? colors.ui.control.link : colors.textTertiary, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>{statusLabel}</Text>
      </View>
      <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 8 }}>{view.model.useCase}</Text>
      {view.model.experimental ? <Text style={{ color: colors.ui.tone.warning.foreground, fontSize: 14, lineHeight: 20, marginTop: 6 }}>{t('contextPanel.localModel.experimentalNotice')}</Text> : null}
      <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 6 }}>
        {view.model.publisher ?? view.model.upstreamModel ?? '-'} · {view.model.license ?? '-'}
      </Text>
      {progress ? (
        <View style={{ marginTop: 10, gap: 6 }}>
          <IsleProgress percent={progressPercent} size="small" showInfo={false}
            accessibilityLabel={`${view.model.name} · ${progressStage}`} fillColor={colors.ui.control.primaryBackground} />
          <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, fontWeight: '800' }}>
            {progressText}
          </Text>
          {progress.sourceUrl ? (
            <Text style={{ color: colors.textTertiary, fontSize: 14, fontWeight: '700' }}>
              {progress.sourceUrl}
            </Text>
          ) : null}
        </View>
      ) : null}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
        {canDownload ? (
          <IslePressable haptic disabled={blocked} accessibilityLabel={`${t('contextPanel.localModel.download')} · ${view.model.name}`} accessibilityState={{ busy: busyAction === 'download' }} onPress={onDownload} style={{ ...localModelActionStyle, ...primaryActionSurface(colors), flexDirection: 'row', gap: 6, opacity: blocked ? 0.65 : 1 }}>
            <AppIcon name="download" color={colors.ui.control.primaryForeground} size={13} />
            <Text style={{ color: colors.ui.control.primaryForeground, fontSize: 14, fontWeight: '800' }}>{downloading && progress ? `${progress.percent}%` : downloading ? t('contextPanel.localModel.downloading') : t('contextPanel.localModel.download')}</Text>
          </IslePressable>
        ) : null}
        {!downloadable ? (
          <IslePressable haptic onPress={onDetails} accessibilityLabel={t('contextPanel.localModel.detailsFor', { name: view.model.name })} style={{ ...localModelActionStyle, ...rowActionSurface(colors) }}>
            <Text style={{ color: colors.textSecondary, fontSize: 14, fontWeight: '800' }}>{t('contextPanel.localModel.details')}</Text>
          </IslePressable>
        ) : null}
        {canEnable && !view.active ? (
          <IslePressable haptic disabled={blocked} accessibilityLabel={`${t('contextPanel.localModel.enable')} · ${view.model.name}`} accessibilityState={{ busy: busyAction === 'enable' }} onPress={onEnable} style={{ ...localModelActionStyle, ...rowActionSurface(colors), opacity: blocked ? 0.65 : 1 }}>
            <Text style={{ color: colors.textSecondary, fontSize: 14, fontWeight: '800' }}>{t('contextPanel.localModel.enable')}</Text>
          </IslePressable>
        ) : null}
        {view.downloaded ? (
          <IslePressable haptic disabled={blocked} accessibilityLabel={`${t('common.delete')} · ${view.model.name}`} accessibilityState={{ busy: busyAction === 'delete' }} onPress={onDelete} style={{ ...localModelActionStyle, ...rowActionSurface(colors), opacity: blocked ? 0.65 : 1 }}>
            <Text style={{ color: colors.ui.tone.danger.foreground, fontSize: 14, fontWeight: '800' }}>{t('common.delete')}</Text>
          </IslePressable>
        ) : null}
      </View>
    </View>
  )
}

function LocalCapabilityRow({ view, settings, onDetails }: {
  view: LocalEmbeddingModelView
  settings: Settings
  onDetails: () => void
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const { width, fontScale } = useWorkspaceViewport()
  const stackedStatus = width / fontScale < 600
  const capability = view.model.capability ?? 'embedding'
  const active = localCapabilityEnabled(capability, settings)
  const modelMeta = [
    capabilityLabel(capability, t),
    view.model.language,
    t('contextPanel.localModel.manifestUnavailable'),
    view.model.maxTokens ? t('contextPanel.localModel.maxTokens', { count: view.model.maxTokens }) : '',
  ].filter(Boolean).join(' · ')
  return (
    <View style={{ padding: 10, ...assetCardSurface(colors, active ? colors.ui.control.primaryBorder : colors.ui.tone.warning.border) }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
        <View style={{ width: 34, height: 34, borderRadius: Math.min(colors.ui.radius.controlMiddle, 8), alignItems: 'center', justifyContent: 'center', backgroundColor: active ? colors.ui.control.primaryBackground : colors.ui.tone.warning.background }}>
          {active ? <AppIcon name="check" color={colors.ui.control.primaryForeground} size={16} /> : <AppIcon name="device" color={colors.ui.tone.warning.foreground} size={16} />}
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800' }}>{view.model.name}</Text>
          <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 20, marginTop: 2 }}>
            {modelMeta}
          </Text>
        </View>
        <View style={{ width: stackedStatus ? '100%' : undefined, maxWidth: '100%', alignItems: 'flex-start' }}>
          <IsleChip tone={active ? 'mint' : 'amber'}>{active ? t('contextPanel.localModel.strategyOn') : t('contextPanel.localModel.strategyOff')}</IsleChip>
        </View>
      </View>
      <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 8 }}>
        {t(`contextPanel.localModel.fallbackStrategies.${capability}`)}
      </Text>
      <Text style={{ color: active ? colors.textSecondary : colors.ui.tone.warning.foreground, fontSize: 14, lineHeight: 20, marginTop: 6, fontWeight: '800' }}>
        {active ? t('contextPanel.localModel.runtimeBoundaryOn') : t('contextPanel.localModel.runtimeBoundaryOff')}
      </Text>
      <Text style={{ color: colors.textTertiary, fontSize: 14, lineHeight: 20, marginTop: 6 }}>
        {view.model.publisher ?? view.model.upstreamModel ?? '-'} · {view.model.license ?? '-'}
      </Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
        <IslePressable haptic onPress={onDetails} accessibilityLabel={t('contextPanel.localModel.detailsFor', { name: view.model.name })} style={{ ...localModelActionStyle, ...rowActionSurface(colors) }}>
          <Text style={{ color: colors.textSecondary, fontSize: 14, fontWeight: '800' }}>{t('contextPanel.localModel.details')}</Text>
        </IslePressable>
      </View>
    </View>
  )
}

function DebugStat({ label, value }: { label: string; value: string }) {
  const { colors, canonicalThemeId } = useAppTheme()
  const { width, fontScale } = useWorkspaceViewport()
  const statMinWidth = width < 390 ? 64 : 74
  if (canonicalThemeId === 'minimal') {
    return (
      <View style={{ minHeight: 34, minWidth: statMinWidth, paddingHorizontal: 4, justifyContent: 'center', borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.ui.semantic.chrome.border }}>
        <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800' }}>{value}</Text>
        <Text style={{ color: colors.textTertiary, fontSize: 14, fontWeight: '600' }}>{label}</Text>
      </View>
    )
  }
  if (canonicalThemeId === 'material') {
    return (
      <View style={{ minHeight: 34, minWidth: statMinWidth, paddingHorizontal: 8, justifyContent: 'center', backgroundColor: colors.ui.semantic.surface.muted, borderLeftWidth: 2, borderLeftColor: colors.ui.section.divider }}>
        <Text style={{ color: colors.textSecondary, fontSize: 14, fontWeight: '700' }}>{`${label}: ${value}`}</Text>
      </View>
    )
  }
  if (canonicalThemeId === 'liquid-glass') {
    return (
      <View style={{ minHeight: 38, minWidth: statMinWidth, paddingHorizontal: 10, alignItems: 'center', justifyContent: 'center', borderRadius: colors.ui.radius.controlMiddle, backgroundColor: colors.ui.actionBar.itemBackground, borderWidth: 1, borderColor: colors.ui.actionBar.itemBorder }}>
        <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800' }}>{value}</Text>
        <Text style={{ color: colors.textTertiary, fontSize: 14, fontWeight: '800' }}>{label}</Text>
      </View>
    )
  }
  return (
    <View style={{ minHeight: 34, minWidth: statMinWidth, paddingHorizontal: 10, alignItems: 'center', justifyContent: 'center', ...rowActionSurface(colors) }}>
      <Text style={{ color: colors.text, fontSize: 14, fontWeight: '800' }}>{value}</Text>
      <Text style={{ color: colors.textTertiary, fontSize: 14, fontWeight: '800' }}>{label}</Text>
    </View>
  )
}
