import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useFocusEffect } from 'expo-router'
import { View } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { useTranslation } from 'react-i18next'
import { IsleButton, IslePressable, IsleInput, IsleSelect, useIsleDialog } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useSettingsStore } from '@/store/settingsStore'
import { AGENT_ACTION_CAPABILITIES, type AgentDefinition } from '@/modules/assistant-runtime'
import { AgentDefinitionConflictError } from '@/modules/assistant-runtime'
import type { AgentDefinitionManagement } from '@/modules/assistant-runtime'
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

type AgentPageScope = {
  management: AgentDefinitionManagement
  matches?: (definition: AgentDefinition) => boolean
}

type AgentPageCursor = {
  scope: AgentPageScope
  afterId: string
  previous?: AgentPageCursor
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
  const { resetScroll } = useContext(SettingsSectionContext)
  const providers = useSettingsStore((state) => state.providers)
  const providerFallbackName = t('providerSettings.customProvider')
  const providerLabels = useMemo(() => new Map(providers.map(provider => [provider.id,
    resolveProviderConnectionLabel(provider, providers, providerFallbackName)] as const)), [providers, providerFallbackName])
  const [query, setQuery] = useState('')
  const search = query.trim().toLocaleLowerCase()
  const matches = useMemo(() => {
    if (!search) return undefined
    const providerNames = new Map(providers.map(provider => [provider.id, provider.name]))
    return (item: AgentDefinition) => {
      const { providerId, modelId } = item.modelBinding
      return [item.name, item.instructions, modelId, providerLabels.get(providerId) ?? '', providerNames.get(providerId) ?? providerId]
        .some(value => value.toLocaleLowerCase().includes(search))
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
  const [form, setForm] = useState<AgentDefinitionForm>()
  const [expectedRevision, setExpectedRevision] = useState<number>()
  const [dirty, setDirty] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<string>()
  const [references, setReferences] = useState<Record<'tools' | 'knowledge' | 'skills' | 'agents', SettingsReferenceOption[]>>({ tools: [], knowledge: [], skills: [], agents: [] })
  const [referenceState, setReferenceState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [referenceRefresh, setReferenceRefresh] = useState(0)
  const referencesLoading = Boolean(loadReferences && advancedOpen && referenceState === 'loading')
  const locked = useRef(false)
  const confirming = useRef(false)
  const draftSnapshot = JSON.stringify([form, expectedRevision, dirty])
  const draftRevision = useRef({ snapshot: draftSnapshot, dirty })
  if (draftRevision.current.snapshot !== draftSnapshot) draftRevision.current = { snapshot: draftSnapshot, dirty }
  const lifetime = useRef<AbortController | undefined>(undefined)
  const confirmation = useRef<AbortController | undefined>(undefined)
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => { controller.abort(); confirmation.current?.abort() }
  }, [])
  useFocusEffect(useCallback(() => {
    const retire = () => confirmation.current?.abort()
    retire()
    return retire
  }, []))
  useEffect(() => {
    let cancelled = false
    void readAgentPage(scope, afterId, () => cancelled)
      .then(items => {
        if (cancelled) return
        // A deletion may empty the last page while earlier results still exist.
        if (!items.length && activeCursor) setCursor(activeCursor.previous)
        else setPage({ scope, afterId, refresh, items })
      })
      .catch(() => { if (!cancelled) setPage({ scope, afterId, refresh, items: null }) })
    return () => { cancelled = true }
  }, [scope, activeCursor, afterId, refresh])
  useEffect(() => {
    if (!form || !advancedOpen || !loadReferences) return
    let cancelled = false
    setReferenceState('loading')
    void loadReferences().then(value => { if (!cancelled) { setReferences(value); setReferenceState('ready') } })
      .catch(() => { if (!cancelled) setReferenceState('failed') })
    return () => { cancelled = true }
  }, [loadReferences, form?.source.id, advancedOpen, referenceRefresh])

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
  async function operation(work: () => Promise<void>, failure: string, onFailure: (key: string) => void = setFeedback) {
    if (locked.current || confirming.current || lifetime.current?.signal.aborted) return
    locked.current = true; setBusy(true); setFeedback(undefined)
    try { await work() }
    catch (error) { if (!lifetime.current?.signal.aborted) onFailure(error instanceof AgentDefinitionConflictError ? 'conflict' : failure) }
    finally { locked.current = false; if (!lifetime.current?.signal.aborted) setBusy(false) }
  }
  async function confirmOperation(options: Parameters<typeof dialog.confirm>[0]) {
    const controller = new AbortController()
    confirmation.current = controller
    try {
      const accepted = await dialog.confirm({ ...options, signal: controller.signal })
      return accepted && !controller.signal.aborted && !lifetime.current?.signal.aborted
    } finally { if (confirmation.current === controller) confirmation.current = undefined }
  }
  async function canReplaceDraft() {
    const signal = lifetime.current?.signal
    if (signal?.aborted || confirming.current) return false
    const reviewed = draftRevision.current
    if (!reviewed.dirty) return true
    confirming.current = true
    try {
      const approved = await dialog.confirm({ title: t('agents.discardTitle'), message: t('agents.discardMessage'), signal })
      return approved && reviewed === draftRevision.current && !signal?.aborted
    } catch { return false }
    finally { confirming.current = false }
  }
  const closeDraft = () => { resetScroll?.(true); setForm(undefined); setDirty(false); setFeedback(undefined) }
  const requestCloseDraft = useSettingsDraft(dirty, busy, closeDraft, draftSnapshot)
  function openDraft(definition: AgentDefinition, revision?: number) {
    if (lifetime.current?.signal.aborted) return
    if (!form) resetScroll?.(false)
    setAdvancedOpen(false)
    setForm(agentDefinitionToForm(definition)); setExpectedRevision(revision); setDirty(revision === undefined)
  }
  const update = (key: TextField, value: string) => {
    setForm((current) => {
      if (!current) return current
      const providerChanged = key === 'providerId' && value !== current.providerId
      const nextProvider = providerChanged ? providers.find(provider => provider.id === value) : undefined
      const selectableModels = nextProvider ? getProviderSelectableModels(nextProvider) : []
      return { ...current, [key]: value,
        ...(providerChanged ? { modelId: selectableModels.includes(current.modelId) ? current.modelId
          : nextProvider ? getProviderPreferredModel(nextProvider) ?? selectableModels[0] ?? '' : '' } : {}),
        ...(key === 'providerId' || key === 'modelId' ? { actionCapability: 'text_only' as const, capabilityRevision: 'unverified' } : {}) }
    })
    setDirty(true); setFeedback(undefined)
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
  const feedbackIsError = feedback === 'invalid' || feedback === 'conflict' || feedback?.endsWith('Failed')
  const feedbackNotice = feedback ? <Text accessibilityRole={feedbackIsError ? 'alert' : undefined} accessibilityLiveRegion="polite"
    style={[bodyStyle, feedbackIsError ? { color: colors.ui.tone.warning.foreground } : undefined]}>{t(`agents.${feedback}`)}</Text> : null
  // Advance from the last visible match, leaving the lookahead available to the next page.
  const nextPageCursor = items.length > PAGE_SIZE ? items[PAGE_SIZE - 1]?.id : undefined
  const visibleItems = items.slice(0, PAGE_SIZE)

  return <View style={{ gap: 16 }} testID="agent-definitions-screen">
    {!form ? <>
    <Text style={bodyStyle}>{t('agents.managementOnly')}</Text>
    <View style={rowsStyle}>
      <IsleButton label={t('agents.create')} disabled={busy || !providers.length} onPress={() => { void operation(async () => {
        if (!await canReplaceDraft()) return
        const provider = providers[0]
        openDraft(management.newDraft({ name: t('agents.newName'), providerId: provider.id, modelId: getProviderPreferredModel(provider) || 'unbound-model' }))
      }, 'saveFailed') }} />
      <IsleButton label={t('agents.import')} disabled={busy} onPress={() => { void operation(async () => {
        if (!await canReplaceDraft()) return
        const imported = await management.importDraft(lifetime.current?.signal)
        if (imported && !lifetime.current?.signal.aborted) { openDraft(imported); setFeedback('importPreview') }
      }, 'importFailed') }} />
    </View>
    {!providers.length ? <Text style={bodyStyle}>{t('agents.noProviders')}</Text> : null}
    {feedbackNotice}
    </> : null}
    {form ? <SettingsTaskWorkspace value="definition" onTaskChange={() => closeDraft()} tasks={[{
      id: 'definition', title: t(expectedRevision === undefined ? 'agents.newDefinition' : 'agents.editDefinition'),
      description: t('agents.saveHint'), icon: 'reasoning', content: <WorkspaceSurface role="reading" style={{ gap: 16 }}>
      <Text style={bodyStyle}>{t('agents.revision', { revision: form.source.revision })}</Text>
      <Text style={bodyStyle}>{t('agents.saveHint')}</Text>
      {field('name', { maxLength: 120 })}
      {field('instructions', { multiline: true, maxLength: 24_000 })}
      <Text style={headingStyle}>{t('agents.fields.providerId')}</Text>
      <IsleSelect accessibilityLabel={t('agents.fields.providerId')} value={form.providerId} options={providerOptions} onChange={(value) => { if (!busy) update('providerId', value) }} />
      {!configuredProvider ? <Text style={bodyStyle}>{t('agents.missingProvider')}</Text> : null}
      {configuredProvider && getProviderSelectableModels(configuredProvider).length ? <>
        <Text style={headingStyle}>{t('agents.fields.modelId')}</Text>
        <IsleSelect accessibilityLabel={t('agents.fields.modelId')} value={form.modelId} options={Array.from(new Set([form.modelId, ...getProviderSelectableModels(configuredProvider)])).filter(Boolean).map(value => ({ value, label: value }))} onChange={value => { if (!busy) update('modelId', value) }} />
      </> : field('modelId', { maxLength: 512 })}
      <Text style={headingStyle}>{t('agents.actionCapability')}</Text>
      <IsleSelect accessibilityLabel={t('agents.actionCapability')} value={form.actionCapability} options={AGENT_ACTION_CAPABILITIES.map((value) => ({ value, label: t(`agents.capabilities.${value}`) }))}
        onChange={(value) => { if (!busy) { setForm({ ...form, actionCapability: value as AgentDefinitionForm['actionCapability'] }); setDirty(true) } }} />
      {resolveModelBinding && configuredProvider ? <IsleButton label={t('agents.bindCapabilities')} disabled={busy}
        onPress={() => { setForm({ ...form, ...resolveModelBinding(configuredProvider, form.modelId) }); setDirty(true) }} /> : null}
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
      <IsleSelect accessibilityLabel={t('agents.reviewer')} value={form.reviewerMode} options={(['off', 'read_only'] as const).map((value) => ({ value, label: t(`agents.reviewerModes.${value}`) }))}
        onChange={(value) => { if (!busy) { setForm({ ...form, reviewerMode: value as AgentDefinitionForm['reviewerMode'], maxReviews: value === 'off' ? '0' : form.maxReviews === '0' ? '1' : form.maxReviews }); setDirty(true) } }} />
      {form.reviewerMode === 'read_only' ? <><SettingsReferenceField label={t('agents.fields.reviewerAgentId')} value={form.reviewerAgentId} catalogReady={referenceState === 'ready'} options={references.agents.filter(agent => agent.value !== form.source.id)} multiple={false} onChange={value => update('reviewerAgentId', value)} disabled={busy} />{field('maxReviews', { numeric: true })}</> : null}
      <Text style={headingStyle}>{t('agents.budget')}</Text>
      {(['modelRequests', 'tools', 'tokens', 'activeMinutes', 'amountUsd'] as const).map((key) => field(key, { numeric: true }))}
      {form.amountUsd ? <Text style={bodyStyle}>{t('agents.priceWarning')}</Text> : null}
      <Text style={headingStyle}>{t('agents.children')}</Text>
      {(['maxConcurrent', 'maxTotal', 'maxDepth'] as const).map((key) => field(key, { numeric: true }))}
      </View> : null}
      {feedbackNotice}
      <View style={rowsStyle}>
        <IsleButton label={t('common.save')} tone="primary" busy={busy} disabled={busy || !dirty || referencesLoading} onPress={() => {
          if (referencesLoading) return
          void operation(async () => {
          let definition: AgentDefinition
          try { definition = agentDefinitionFromForm(form) } catch { setAdvancedOpen(true); showSaveFeedback('invalid'); return }
          const saved = await management.save(definition, expectedRevision, lifetime.current?.signal)
          if (!lifetime.current?.signal.aborted) { openDraft(saved, saved.revision); showSaveFeedback('saved'); setRefresh((value) => value + 1) }
        }, 'saveFailed', showSaveFeedback) }} />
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
      <SettingsCapabilityActions primary={<IsleButton compact label={t('common.edit')} accessibilityLabel={t('agents.editNamed', { name: item.name })} disabled={busy} onPress={() => { void operation(async () => {
          if (!await canReplaceDraft()) return
          const saved = await management.get(item.id)
          if (!saved) throw new AgentDefinitionConflictError()
          openDraft(saved, saved.revision)
        }, 'readFailed') }} />}>
        <IsleButton compact label={t('agents.export')} disabled={busy} onPress={() => { void operation(async () => {
          const signal = lifetime.current?.signal
          if (!await confirmOperation({ title: t('agents.export'), message: t('agents.exportWarning') })) return
          await management.exportSaved(item.id, signal)
          if (!lifetime.current?.signal.aborted) setFeedback('exported')
        }, 'exportFailed') }} />
        <IsleButton compact tone="danger" label={t('common.delete')} disabled={busy} onPress={() => { void operation(async () => {
          const signal = lifetime.current?.signal
          if (!await confirmOperation({ title: t('agents.deleteTitle'), message: t('agents.deleteMessage', { name: item.name }), tone: 'danger' })) return
          await management.remove(item.id, item.revision, signal)
          if (!lifetime.current?.signal.aborted) {
            setFeedback('deleted'); setRefresh((value) => value + 1)
          }
        }, 'deleteFailed') }} />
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
