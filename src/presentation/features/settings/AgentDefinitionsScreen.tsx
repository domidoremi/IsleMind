import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useFocusEffect } from 'expo-router'
import { Platform, View, type GestureResponderEvent } from 'react-native'
import { useWebRevealFocus } from '@/hooks/useWebRevealFocus'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { IsleButton, IslePressable, IsleInput, IsleSelect, useIsleDialog } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useSettingsStore } from '@/store/settingsStore'
import { AGENT_ACTION_CAPABILITIES, type AgentDefinition } from '@/modules/assistant-runtime'
import { AgentDefinitionConflictError } from '@/modules/assistant-runtime'
import type { AgentDefinitionExportResult, AgentDefinitionManagement } from '@/modules/assistant-runtime'
import { agentDefinitionFromForm, agentDefinitionToForm, type AgentDefinitionForm } from './agentDefinitionForm'
import { resolveProviderConnectionLabel } from './providerPresentation'
import type { AIProvider } from '@/types/providerContracts'
import { SettingsReferenceField, type SettingsReferenceOption } from '@/components/settings/SettingsReferenceField'
import { useSettingsDraft } from '@/components/settings/SettingsEditBoundary'
import { SettingsTaskWorkspace } from '@/components/settings/SettingsTaskWorkspace'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { SettingsCapabilityActions } from '@/components/settings/SettingsCapabilityCard'
import { SettingsSectionContext } from '@/components/settings/SettingsSection'
import { getProviderPreferredModel, getProviderSelectableModels } from '@/utils/providerModels'
import { IsleEmptyState } from '@/components/ui/isle/EmptyState'
import { FeedbackGlyph } from '@/components/ui/FeedbackGlyph'
import { WorkspaceIntro } from '@/components/ui/WorkspaceIntro'

const PAGE_SIZE = 20
const SEARCH_BATCH_SIZE = 50
type TextField = Exclude<keyof AgentDefinitionForm, 'source' | 'actionCapability' | 'reviewerMode'>
type AgentDraft = { form?: AgentDefinitionForm; mode?: 'new' | 'edit'; dirty: boolean }

function exportFeedback(result: AgentDefinitionExportResult) {
  if (result === 'downloadsWithoutSharing') return 'exportDownloadsWithoutSharing'
  if (result === 'downloads') return 'exportDownloads'
  if (Platform.OS === 'web') return 'exportBrowser'
  if (Platform.OS === 'android') return 'exportShareOnly'
  return 'exported'
}

type AgentPageScope = {
  management: AgentDefinitionManagement
  matches?: (definition: AgentDefinition) => boolean
}

type AgentPageCursor = {
  scope: AgentPageScope
  afterId: string
  previous?: AgentPageCursor
}

type AgentFocusCycle = {
  management: AgentDefinitionManagement
  signal: AbortSignal
  locked: boolean
}

async function readAgentPage(
  { management, matches }: AgentPageScope,
  afterId: string,
  cancelled: () => boolean,
): Promise<AgentDefinition[]> {
  if (!matches) return management.list({ afterId, limit: PAGE_SIZE + 1 })

  const items: AgentDefinition[] = []
  let cursor = afterId
  for (;;) {
    const rows = await management.list({ afterId: cursor, limit: SEARCH_BATCH_SIZE })
    if (cancelled()) return []
    for (const row of rows) {
      if (matches(row)) items.push(row)
      if (items.length > PAGE_SIZE) return items
    }
    if (rows.length < SEARCH_BATCH_SIZE) return items
    cursor = rows[rows.length - 1].id
  }
}

/** Local definition management only. No execution controller or permission-grant actions live here. */
export function AgentDefinitionsScreen({ management, resolveModelBinding, loadReferences }: { management: AgentDefinitionManagement;
  loadReferences?: () => Promise<Record<'tools' | 'knowledge' | 'skills' | 'agents', SettingsReferenceOption[]>>;
  resolveModelBinding?: (provider: AIProvider, modelId: string) => AgentDefinition['modelBinding'] }) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const dialog = useIsleDialog()
  const saveFeedbackKey = useId()
  const exportFeedbackKey = useId()
  const { resetScroll } = useContext(SettingsSectionContext)
  const providers = useSettingsStore((state) => state.providers)
  const providerFallbackName = t('providerSettings.customProvider')
  const providerLabels = useMemo(() => new Map(providers.map(provider => [provider.id,
    resolveProviderConnectionLabel(provider, providers, providerFallbackName)] as const)), [providers, providerFallbackName])
  const [query, setQuery] = useState('')
  const search = query.trim().normalize('NFC').toLocaleLowerCase()
  const matches = useMemo(() => {
    if (!search) return undefined
    const providerNames = new Map(providers.map(provider => [provider.id, provider.name]))
    return (item: AgentDefinition) => {
      const { providerId, modelId } = item.modelBinding
      return [item.name, item.instructions, modelId, providerLabels.get(providerId) ?? '', providerNames.get(providerId) ?? providerId]
        .some(value => value.normalize('NFC').toLocaleLowerCase().includes(search))
    }
  }, [search, providers, providerLabels])
  const scope = useMemo<AgentPageScope>(() => ({ management, matches }), [management, matches])
  const [cursor, setCursor] = useState<AgentPageCursor>()
  const activeCursor = cursor?.scope === scope ? cursor : undefined
  const afterId = activeCursor?.afterId ?? ''
  const [refresh, setRefresh] = useState(0)
  const [page, setPage] = useState<{ scope: AgentPageScope; afterId: string; refresh: number; items: AgentDefinition[] | null }>()
  // Only show rows or errors from the current query, page and refresh.
  const currentItems = page?.scope === scope && page.afterId === afterId && page.refresh === refresh ? page.items : undefined
  const loading = currentItems === undefined
  const readFailed = currentItems === null
  const items = currentItems ?? []
  const [draft, setDraft] = useState<AgentDraft>({ dirty: false })
  const { form, mode, dirty } = draft
  const draftRevision = useRef(draft)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<string>()
  const canEditCopy = feedback === 'conflict' || feedback === 'copyFailed'
  const copyPreviewFocus = useWebRevealFocus<Text>()
  const [references, setReferences] = useState<Record<'tools' | 'knowledge' | 'skills' | 'agents', SettingsReferenceOption[]>>({ tools: [], knowledge: [], skills: [], agents: [] })
  const [referenceState, setReferenceState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [referenceRefresh, setReferenceRefresh] = useState(0)
  const referencesLoading = Boolean(loadReferences && advancedOpen && referenceState === 'loading')
  const [focusCycle, setFocusCycle] = useState<AgentFocusCycle>()
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useFocusEffect(useCallback(() => {
    const controller = new AbortController()
    setFocusCycle({ management, signal: controller.signal, locked: false })
    setBusy(false)
    return () => { controller.abort(); if (mounted.current) setBusy(false) }
  }, [management]))
  useEffect(() => {
    if (!focusCycle || focusCycle.management !== scope.management || focusCycle.signal.aborted) return
    let cancelled = false
    const retired = () => cancelled || focusCycle.signal.aborted
    void readAgentPage(scope, afterId, retired)
      .then(items => {
        if (retired()) return
        // A deletion may empty the last page while earlier results still exist.
        if (!items.length && activeCursor) setCursor(activeCursor.previous)
        else setPage({ scope, afterId, refresh, items })
      })
      .catch(() => { if (!retired()) setPage({ scope, afterId, refresh, items: null }) })
    return () => { cancelled = true }
  }, [focusCycle, scope, activeCursor, afterId, refresh])
  useEffect(() => {
    if (!focusCycle || focusCycle.management !== management || focusCycle.signal.aborted || !form || !advancedOpen || !loadReferences) return
    let cancelled = false
    const retired = () => cancelled || focusCycle.signal.aborted
    setReferenceState('loading')
    void loadReferences().then(value => { if (!retired()) { setReferences(value); setReferenceState('ready') } })
      .catch(() => { if (!retired()) setReferenceState('failed') })
    return () => { cancelled = true }
  }, [focusCycle, management, loadReferences, form?.source.id, advancedOpen, referenceRefresh])

  const bodyStyle = { ...colors.design!.semantic.typography.body, color: colors.textSecondary }
  const headingStyle = { ...colors.design!.semantic.typography.title, color: colors.text }
  const rowsStyle = { flexDirection: 'row' as const, flexWrap: 'wrap' as const, gap: 8 }
  function showSaveFeedback(key: string) {
    setFeedback(key)
    dialog.toast({
      title: t(key === 'invalid' ? 'settingsWorkspace.error' : `agents.${key}`),
      message: key === 'invalid' ? t('agents.invalid') : undefined,
      tone: key === 'saved' ? 'mint' : key === 'invalid' ? 'amber' : 'danger',
      replaceKey: saveFeedbackKey,
    })
  }
  async function operation(work: (signal: AbortSignal) => Promise<void>, failure: string, onFailure: (key: string) => void = setFeedback) {
    const cycle = focusCycle
    if (!cycle || cycle.management !== management || cycle.locked || cycle.signal.aborted) return
    cycle.locked = true; setBusy(true); setFeedback(undefined)
    try { await work(cycle.signal) }
    catch (error) { if (!cycle.signal.aborted) onFailure(error instanceof AgentDefinitionConflictError ? 'conflict' : failure) }
    finally { cycle.locked = false; if (!cycle.signal.aborted) setBusy(false) }
  }
  function showExportFeedback(key: ReturnType<typeof exportFeedback> | 'exportConflict' | 'exportFailed') {
    setFeedback(key)
    const warning = key === 'exportShareOnly' || key === 'exportDownloadsWithoutSharing'
    dialog.toast({
      title: t(`agents.${key}`),
      tone: warning ? 'amber' : key === 'exportConflict' || key === 'exportFailed' ? 'danger' : 'mint',
      replaceKey: exportFeedbackKey,
    })
  }
  function listFailure(conflict: 'deleteConflict' | 'readFailed') {
    return (key: string) => {
      if (key !== 'conflict') return setFeedback(key)
      setFeedback(conflict)
      setRefresh(value => value + 1)
    }
  }
  async function confirmOperation(options: Parameters<typeof dialog.confirm>[0], signal: AbortSignal) {
    const accepted = await dialog.confirm({ ...options, signal })
    return accepted && !signal.aborted
  }
  async function canReplaceDraft(signal: AbortSignal) {
    if (signal.aborted) return false
    const reviewed = draftRevision.current
    if (!reviewed.dirty) return true
    try {
      const approved = await dialog.confirm({ title: t('agents.discardTitle'), message: t('agents.discardMessage'), signal })
      return approved && reviewed === draftRevision.current && !signal.aborted
    } catch { return false }
  }
  function replaceDraft(next: AgentDraft) { draftRevision.current = next; setDraft(next) }
  function changeForm(change: (current: AgentDefinitionForm) => AgentDefinitionForm) {
    const current = draftRevision.current
    if (!current.form) return
    replaceDraft({ ...current, form: change(current.form), dirty: true })
    if (!canEditCopy) setFeedback(undefined)
  }
  const closeDraft = () => { resetScroll?.(true); replaceDraft({ dirty: false }); setFeedback(undefined) }
  const requestCloseDraft = useSettingsDraft(dirty, busy, closeDraft, draft,
    () => draftRevision.current, () => draftRevision.current.dirty)
  function openDraft(definition: AgentDefinition, mode: 'new' | 'edit' = 'new') {
    if (!draftRevision.current.form) resetScroll?.(false)
    setAdvancedOpen(false)
    replaceDraft({ form: agentDefinitionToForm(definition), mode, dirty: mode === 'new' })
  }
  async function editCopy(event: GestureResponderEvent) {
    const finishFocus = copyPreviewFocus.prepareFocusAfterReveal(event)
    let copied = false
    try {
      await operation(async () => {
        const current = draftRevision.current.form
        if (!current || current.source !== form?.source) return
        const { name, modelBinding: { providerId, modelId } } = current.source
        const source = management.newDraft({ name, providerId, modelId })
        // Keep the live fields, including edits since the view rendered. Saving is still explicit.
        replaceDraft({ mode: 'new', dirty: true, form: { ...current, source } })
        setFeedback('copyPreview')
        copied = true
      }, 'copyFailed')
    } finally { finishFocus?.(copied ? 'agent-copy-preview' : undefined) }
  }
  const update = (key: TextField, value: string) => {
    // Selectors also emit the current option. Only a real switch invalidates the reviewed binding.
    if ((key === 'providerId' || key === 'modelId') && draftRevision.current.form?.[key] === value) return
    changeForm((current) => {
      const providerChanged = key === 'providerId'
      const nextProvider = providerChanged ? providers.find(provider => provider.id === value) : undefined
      const selectableModels = nextProvider ? getProviderSelectableModels(nextProvider) : []
      return { ...current, [key]: value,
        ...(providerChanged ? { modelId: selectableModels.includes(current.modelId) ? current.modelId
          : nextProvider ? getProviderPreferredModel(nextProvider) ?? selectableModels[0] ?? '' : '' } : {}),
        ...(key === 'providerId' || key === 'modelId' ? { actionCapability: 'text_only' as const, capabilityRevision: 'unverified' } : {}) }
    })
  }
  function field(key: TextField, options: { maxLength?: number; multiline?: boolean; numeric?: boolean; disabled?: boolean } = {}) {
    return <IsleInput key={key} label={t(`agents.fields.${key}`)} accessibilityLabel={t(`agents.fields.${key}`)}
      value={form?.[key] ?? ''} onChangeText={(value) => update(key, value)} maxLength={options.maxLength ?? (options.numeric ? 16 : 128)}
      multiline={options.multiline} numberOfLines={options.multiline ? 4 : 1} keyboardType={options.numeric ? 'decimal-pad' : 'default'}
      autoCapitalize="none" autoCorrect={false} editable={!busy && !options.disabled} />
  }
  const configuredProvider = providers.find((provider) => provider.id === form?.providerId)
  const providerOptions = providers.map((provider) => ({ value: provider.id, label: providerLabels.get(provider.id) ?? providerFallbackName }))
  if (form && !configuredProvider) providerOptions.unshift({ value: form.providerId, label: `${form.providerId} (${t('agents.unresolved')})` })
  const feedbackIsError = feedback === 'invalid' || feedback === 'conflict' || feedback?.endsWith('Conflict') || feedback?.endsWith('Failed')
  const feedbackNotice = feedback ? <Text {...(Platform.OS === 'web' && feedback === 'copyPreview' ? { ref: copyPreviewFocus.targetRef, tabIndex: -1 } : {})}
    accessibilityRole={feedbackIsError ? 'alert' : undefined} accessibilityLiveRegion="polite"
    style={[bodyStyle, feedbackIsError ? { color: colors.ui.tone.warning.foreground } : undefined]}>{t(`agents.${feedback}`)}</Text> : null
  // Advance from the last visible match, leaving the lookahead available to the next page.
  const nextPageCursor = items.length > PAGE_SIZE ? items[PAGE_SIZE - 1]?.id : undefined
  const visibleItems = items.slice(0, PAGE_SIZE)

  return <View style={{ gap: 16 }} testID="agent-definitions-screen">
    {!form ? <>
    <Text style={bodyStyle}>{t('agents.managementOnly')}</Text>
    <View style={rowsStyle}>
      <IsleButton label={t('agents.create')} disabled={busy || !providers.length} onPress={() => { void operation(async signal => {
        if (!await canReplaceDraft(signal) || signal.aborted) return
        const provider = providers[0]
        openDraft(management.newDraft({ name: t('agents.newName'), providerId: provider.id, modelId: getProviderPreferredModel(provider) || 'unbound-model' }))
      }, 'saveFailed') }} />
      <IsleButton label={t('agents.import')} disabled={busy} onPress={() => { void operation(async signal => {
        if (!await canReplaceDraft(signal) || signal.aborted) return
        const imported = await management.importDraft(signal)
        if (imported && !signal.aborted) { openDraft(imported); setFeedback('importPreview') }
      }, 'importFailed') }} />
    </View>
    {!providers.length ? <Text style={bodyStyle}>{t('agents.noProviders')}</Text> : null}
    {feedbackNotice}
    </> : null}
    {form ? <SettingsTaskWorkspace value="definition" onTaskChange={() => closeDraft()} tasks={[{
      id: 'definition', title: t(mode === 'new' ? 'agents.newDefinition' : 'agents.editDefinition'),
      description: t('agents.saveHint'), icon: 'reasoning', content: <WorkspaceSurface role="reading" style={{ gap: 16 }}>
      <Text style={bodyStyle}>{t('agents.revision', { revision: form.source.revision })}</Text>
      <Text style={bodyStyle}>{t('agents.saveHint')}</Text>
      {field('name', { maxLength: 120 })}
      {field('instructions', { multiline: true, maxLength: 24_000 })}
      <Text style={headingStyle}>{t('agents.fields.providerId')}</Text>
      <IsleSelect accessibilityLabel={t('agents.fields.providerId')} value={form.providerId} options={providerOptions} disabled={busy} onChange={(value) => { if (!busy) update('providerId', value) }} />
      {!configuredProvider ? <Text style={bodyStyle}>{t('agents.missingProvider')}</Text> : null}
      {configuredProvider && getProviderSelectableModels(configuredProvider).length ? <>
        <Text style={headingStyle}>{t('agents.fields.modelId')}</Text>
        <IsleSelect accessibilityLabel={t('agents.fields.modelId')} value={form.modelId} options={Array.from(new Set([form.modelId, ...getProviderSelectableModels(configuredProvider)])).filter(Boolean).map(value => ({ value, label: value }))} disabled={busy} onChange={value => { if (!busy) update('modelId', value) }} />
      </> : field('modelId', { maxLength: 512 })}
      <Text style={headingStyle}>{t('agents.actionCapability')}</Text>
      <IsleSelect accessibilityLabel={t('agents.actionCapability')} value={form.actionCapability} options={AGENT_ACTION_CAPABILITIES.map((value) => ({ value, label: t(`agents.capabilities.${value}`) }))} disabled={busy}
        onChange={(value) => { if (!busy) changeForm(current => ({ ...current, actionCapability: value as AgentDefinitionForm['actionCapability'] })) }} />
      {resolveModelBinding && configuredProvider ? <IsleButton label={t('agents.bindCapabilities')} disabled={busy}
        onPress={() => {
          const current = draftRevision.current.form
          const provider = providers.find(item => item.id === current?.providerId)
          if (current && provider) changeForm(value => ({ ...value, ...resolveModelBinding(provider, value.modelId) }))
        }} /> : null}
      <Text style={bodyStyle}>{t('agents.capabilityHint')}</Text>
      {form.actionCapability === 'text_only' ? <Text accessibilityLiveRegion="polite" style={bodyStyle}>{t('agents.textOnlyWarning')}</Text> : null}
      <WorkspaceSurface role="support" style={{ gap: 8 }}>
        <Text style={headingStyle}>{t('capabilityExperience.declaredScope')}</Text>
        <Text style={bodyStyle}>{t('capabilityExperience.agentScope', {
          tools: form.allowedToolIds.split(/[,，\n]/).filter(value => value.trim()).length,
          knowledge: form.knowledgeIds.split(/[,，\n]/).filter(value => value.trim()).length,
          skills: form.skillIds.split(/[,，\n]/).filter(value => value.trim()).length,
        })}</Text>
        <Text style={bodyStyle}>{t('agents.referencesHint')}</Text>
      </WorkspaceSurface>
      <IslePressable accessibilityRole="button" accessibilityLabel={t('settingsWorkspace.advanced')} accessibilityState={{ expanded: advancedOpen }} onPress={() => setAdvancedOpen(value => !value)} style={{ minHeight: 48, justifyContent: 'center' }}><Text style={headingStyle}>{t('settingsWorkspace.advanced')} {advancedOpen ? '−' : '+'}</Text></IslePressable>
      {advancedOpen ? <View style={{ gap: 12 }}>
      <Text selectable style={bodyStyle}>{form.source.id}</Text>
      {field('capabilityRevision')}
      {loadReferences && referenceState !== 'ready' ? <Text accessibilityLiveRegion="polite" style={bodyStyle}>{t(referenceState === 'failed' ? 'settingsSubsystem.loadFailed' : 'common.loading')}</Text> : null}
      {loadReferences && referenceState === 'failed' ? <IsleButton label={t('common.retry')} onPress={() => setReferenceRefresh(value => value + 1)} /> : null}
      <SettingsReferenceField label={t('agents.fields.allowedToolIds')} value={form.allowedToolIds} catalogReady={referenceState === 'ready'} options={references.tools} onChange={value => update('allowedToolIds', value)} disabled={busy || form.actionCapability === 'text_only'} />
      <SettingsReferenceField label={t('agents.fields.knowledgeIds')} value={form.knowledgeIds} catalogReady={referenceState === 'ready'} options={references.knowledge} onChange={value => update('knowledgeIds', value)} disabled={busy} />
      <SettingsReferenceField label={t('agents.fields.skillIds')} value={form.skillIds} catalogReady={referenceState === 'ready'} options={references.skills} onChange={value => update('skillIds', value)} disabled={busy} />
      <SettingsReferenceField label={t('agents.fields.delegateAgentIds')} value={form.delegateAgentIds} catalogReady={referenceState === 'ready'} options={references.agents.filter(agent => agent.value !== form.source.id)} onChange={value => update('delegateAgentIds', value)} disabled={busy} />
      <Text style={headingStyle}>{t('agents.reviewer')}</Text>
      <IsleSelect accessibilityLabel={t('agents.reviewer')} value={form.reviewerMode} options={(['off', 'read_only'] as const).map((value) => ({ value, label: t(`agents.reviewerModes.${value}`) }))} disabled={busy}
        onChange={(value) => { if (!busy) changeForm(current => ({ ...current, reviewerMode: value as AgentDefinitionForm['reviewerMode'], maxReviews: value === 'off' ? '0' : current.maxReviews === '0' ? '1' : current.maxReviews })) }} />
      {form.reviewerMode === 'read_only' ? <><SettingsReferenceField label={t('agents.fields.reviewerAgentId')} value={form.reviewerAgentId} catalogReady={referenceState === 'ready'} options={references.agents.filter(agent => agent.value !== form.source.id)} multiple={false} onChange={value => update('reviewerAgentId', value)} disabled={busy} />{field('maxReviews', { numeric: true })}</> : null}
      <Text style={headingStyle}>{t('agents.budget')}</Text>
      {(['modelRequests', 'tools', 'tokens', 'activeMinutes', 'amountUsd'] as const).map((key) => field(key, { numeric: true }))}
      {form.amountUsd ? <Text style={bodyStyle}>{t('agents.priceWarning')}</Text> : null}
      <Text style={headingStyle}>{t('agents.children')}</Text>
      {(['maxConcurrent', 'maxTotal', 'maxDepth'] as const).map((key) => field(key, { numeric: true }))}
      </View> : null}
      {feedbackNotice}
      <View style={rowsStyle}>
        {canEditCopy || mode === 'edit' ? <IsleButton label={t('agents.editCopy')} tone={canEditCopy ? 'primary' : 'soft'} disabled={busy} onPress={event => { void editCopy(event) }} /> : null}
        {!canEditCopy ? <IsleButton label={t('common.save')} tone="primary" busy={busy} disabled={busy || !dirty || referencesLoading} onPress={() => {
          if (referencesLoading) return
          void operation(async signal => {
          const reviewed = draftRevision.current
          const reviewedForm = reviewed.form
          if (!reviewedForm) return
          let definition: AgentDefinition
          try { definition = agentDefinitionFromForm(reviewedForm) } catch { setAdvancedOpen(true); showSaveFeedback('invalid'); return }
          const saved = await management.save(definition, reviewed.mode === 'edit' ? reviewedForm.source : undefined, signal)
          if (signal.aborted) return
          const current = draftRevision.current
          if (current === reviewed) { openDraft(saved, 'edit'); showSaveFeedback('saved') }
          else if (current.form && current.form.source === reviewedForm.source) {
            replaceDraft({ ...current, form: { ...current.form, source: saved }, mode: 'edit' })
          }
          setRefresh((value) => value + 1)
        }, 'saveFailed', showSaveFeedback) }} /> : null}
        <IsleButton label={t(dirty ? 'common.cancel' : 'capabilityExperience.backToList')} disabled={busy} onPress={() => { void requestCloseDraft(() => undefined) }} />
      </View>
    </WorkspaceSurface>,
    }]} /> : <>
    <WorkspaceIntro compact icon="reasoning" title={t('agents.savedDefinitions')}
      status={<FeedbackGlyph phase={loading ? 'pending' : 'idle'} label={t('common.loading')} />} />
    <IsleInput testID="agent-definitions-search" accessibilityLabel={t('capabilityExperience.searchAgents')} placeholder={t('capabilityExperience.searchAgents')}
      value={query} onChangeText={setQuery} autoCorrect={false} />
    {readFailed ? <><Text accessibilityRole="alert" style={bodyStyle}>{t('agents.readFailed')}</Text>
      <IsleButton label={t('common.retry')} disabled={busy || loading} onPress={() => setRefresh(value => value + 1)} /></> : null}
    {!loading && !readFailed && !items.length ? search
      ? <Text style={bodyStyle}>{t('capabilityExperience.noResults')}</Text>
      : <IsleEmptyState title={t('agents.empty')} icon="reasoning" contextual /> : null}
    {visibleItems.map((item) => <WorkspaceSurface key={item.id} role="task" testID={`agent-definition-${item.id}`} style={{ gap: 12 }}>
      <Text style={headingStyle}>{item.name}</Text>
      {item.instructions ? <Text numberOfLines={2} style={bodyStyle}>{item.instructions}</Text> : null}
      <Text style={bodyStyle}>{t('agents.revision', { revision: item.revision })}</Text>
      <Text style={bodyStyle}>{providerLabels.get(item.modelBinding.providerId) ?? `${item.modelBinding.providerId} (${t('agents.unresolved')})`} · {item.modelBinding.modelId} · {t(`agents.capabilities.${item.modelBinding.actionCapability}`)}</Text>
      <SettingsCapabilityActions primary={<IsleButton compact label={t('common.edit')} accessibilityLabel={t('agents.editNamed', { name: item.name })} disabled={busy} onPress={() => { void operation(async signal => {
          if (!await canReplaceDraft(signal) || signal.aborted) return
          const saved = await management.get(item.id)
          if (signal.aborted) return
          if (!saved) throw new AgentDefinitionConflictError()
          openDraft(saved, 'edit')
        }, 'readFailed', listFailure('readFailed')) }} />}>
        <IsleButton compact label={t('agents.export')} disabled={busy} onPress={() => { void operation(async signal => {
          const warning = t('agents.exportWarning', { name: item.name, revision: item.revision })
          const message = Platform.OS === 'android' ? warning + '\n\n' + t('agents.exportDownloadsWarning') : warning
          if (!await confirmOperation({ title: t('agents.export'), message }, signal) || signal.aborted) return
          const result = await management.exportSaved(item, signal)
          if (result && !signal.aborted) showExportFeedback(exportFeedback(result))
        }, 'exportFailed', key => {
          showExportFeedback(key === 'conflict' ? 'exportConflict' : 'exportFailed')
          if (key === 'conflict') setRefresh(value => value + 1)
        }) }} />
        <IsleButton compact tone="danger" label={t('common.delete')} disabled={busy} onPress={() => { void operation(async signal => {
          const message = t('agents.deleteMessage', { name: item.name, revision: item.revision })
          if (!await confirmOperation({ title: t('agents.deleteTitle'), message, tone: 'danger' }, signal) || signal.aborted) return
          await management.remove(item, signal)
          if (!signal.aborted) {
            setFeedback('deleted'); setRefresh((value) => value + 1)
          }
        }, 'deleteFailed', listFailure('deleteConflict')) }} />
      </SettingsCapabilityActions>
    </WorkspaceSurface>)}
    <View style={rowsStyle}>
      <IsleButton label={t('agents.firstPage')} disabled={loading || busy} onPress={() => { setCursor(undefined); setRefresh((value) => value + 1) }} />
      <IsleButton label={t('agents.nextPage')} disabled={loading || busy || !nextPageCursor}
        onPress={() => { if (nextPageCursor) setCursor({ scope, afterId: nextPageCursor, previous: activeCursor }) }} />
    </View>
    </>}
  </View>
}
