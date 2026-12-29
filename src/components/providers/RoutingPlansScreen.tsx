import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { BackHandler, Platform, StyleSheet, View } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { router, useFocusEffect } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton, IsleInput, IslePressable, useIsleDialog } from '@/components/ui/isle'
import { PageFeedbackBoundary } from '@/components/ui/PageFeedback'
import { WorkspaceTabs } from '@/presentation/layout/WorkspaceTabs'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useSettingsStore } from '@/store/settingsStore'
import { ThemeDetailFrame } from '@/presentation/app-shell/ThemeDetailFrame'
import { MAX_MODEL_ROUTING_GROUP_MEMBERS, MAX_MODEL_ROUTING_PLANS, normalizeModelRoutingPlan, sameModelRoute, sameModelRoutingPlan, type ModelRouteTarget, type ModelRoutingPlan } from '@/core/modelRoutingPlan'
import { buildChatModelPickerCandidates, filterChatModelPickerCandidates } from '@/components/chat/chatModelPickerPresentation'
import { resolveProviderModelAliasAccess } from '@/bootstrap/providerModelAccess'
import { SettingsEditBoundary, useSettingsDraft } from '@/components/settings/SettingsEditBoundary'
import { ModelEnvironmentNavigation } from '@/presentation/features/settings/ModelEnvironmentNavigation'
import { RoutingPlanFlow } from './RoutingPlanFlow'
import { RoutingGroupEditor } from './RoutingGroupEditor'
import { resolveProviderConnectionLabel } from '@/presentation/features/settings/providerPresentation'
import { collectSameModelRoutingMembers, isSameModelRoutingMemberEligible, resolveRoutingPlanSelection } from '@/bootstrap/providerRoutingGroups'
import { resolveProviderModelAlias } from '@/utils/providerModels'
import { ProviderConfigurationConflictError } from '@/modules/providers'

type PlanAction = 'save' | 'copy' | 'confirmDelete' | 'delete'

function newPlanId(plans: readonly ModelRoutingPlan[], originalId?: string) {
  const base = `route-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  let id = base
  for (let suffix = 1; id === originalId || plans.some(plan => plan.id === id); suffix++) id = `${base}-${suffix}`
  return id
}

const TARGET_PAGE_SIZE = 25

function selectedTarget(route?: ModelRouteTarget) {
  return route?.providerId && route.model ? route : undefined
}

export function RoutingPlansScreen({ planId }: { planId?: string } = {}) {
  return <PageFeedbackBoundary><SettingsEditBoundary><RoutingPlansContent planId={planId} /></SettingsEditBoundary></PageFeedbackBoundary>
}

export function RoutingPlansContent({ planId }: { planId?: string } = {}) {
  const { t } = useTranslation()
  const dialog = useIsleDialog()
  const { colors } = useAppTheme()
  const providers = useSettingsStore(state => state.providers)
  const settings = useSettingsStore(state => state.settings)
  const savePlan = useSettingsStore(state => state.saveRoutingPlan)
  const removePlan = useSettingsStore(state => state.removeRoutingPlan)
  const [draft, setDraft] = useState<ModelRoutingPlan>()
  const [original, setOriginal] = useState('')
  const [target, setTarget] = useState<'primary' | 'backup'>()
  const scroll = useRef<ScrollView>(null)
  const expandedRow = useRef<View>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [pending, setPending] = useState<PlanAction>()
  const busy = !!pending
  const [error, setError] = useState<'failed' | 'conflict'>()
  const [deleteFailure, setDeleteFailure] = useState<{ plan: ModelRoutingPlan; conflict: boolean }>()
  const [reviewedPlan, setReviewedPlan] = useState<ModelRoutingPlan | null>(null)
  const activeSave = useRef<ModelRoutingPlan | undefined>(undefined)
  const activeList = useRef<readonly ModelRoutingPlan[] | undefined>(undefined)
  const focused = useRef(false)
  const inFlight = useRef<'writing' | AbortController | undefined>(undefined)
  const openedPlan = useRef<string | undefined>(undefined)
  const [missingReference, setMissingReference] = useState(false)
  const plans = settings.modelRoutingPlans ?? []
  const dirty = !!draft && JSON.stringify(draft) !== original
  const closeDraft = useSettingsDraft(dirty, busy, () => { setDraft(undefined); setTarget(undefined) }, JSON.stringify(draft))
  useFocusEffect(useCallback(() => {
    focused.current = true
    return () => {
      focused.current = false
      // A decision belongs to this visit. An accepted write keeps the lock until storage settles.
      const confirmation = inFlight.current
      if (!confirmation || confirmation === 'writing') return
      inFlight.current = undefined
      confirmation.abort()
      setPending(undefined)
    }
  }, [planId]))
  useLayoutEffect(() => {
    if (!target) return
    const viewport = scroll.current?.getNativeScrollRef()
    const row = expandedRow.current
    if (!viewport || !row) return
    // Reveal the trigger and start of a long list without moving on every search edit.
    const bounds = viewport.getBoundingClientRect()
    const rect = row.getBoundingClientRect()
    const top = rect.top - bounds.top
    const delta = top < 0 ? top : Math.max(0, top + Math.min(rect.height, bounds.height) - bounds.height)
    if (delta) scroll.current?.scrollTo({ y: viewport.scrollTop + delta, animated: false })
  }, [target])
  const closePicker = useCallback(() => {
    if (Platform.OS === 'web') {
      const row = expandedRow.current as unknown as HTMLElement | null
      if (row?.contains(row.ownerDocument.activeElement)) trigger.current?.focus()
    }
    setTarget(undefined)
  }, [])
  const pickerKeyboard = Platform.OS === 'web' ? {
    // React Native Web's TextInput stops propagation before a bubbling row handler.
    onKeyDownCapture: (event: KeyboardEvent<HTMLElement>) => {
      if (busy || event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      event.preventDefault()
      event.stopPropagation()
      closePicker()
    },
  } : {}
  const leave = useCallback(() => {
    if (inFlight.current) return
    if (target) { closePicker(); return }
    if (draft) {
      void closeDraft(() => {})
      return
    }
    if (router.canGoBack()) router.back()
    else router.replace('/settings/providers')
  }, [draft, closeDraft, target, closePicker])
  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'android') return
    const listener = BackHandler.addEventListener('hardwareBackPress', () => { leave(); return true })
    return () => listener.remove()
  }, [leave]))
  const candidates = useMemo(() => buildChatModelPickerCandidates({
    providers, currentProviderId: null, currentModel: null, providerFallbackName: t('providerSettings.customProvider'),
    displayAliases: settings.modelDisplayAliases,
  }), [providers, settings.modelDisplayAliases, t])
  const matches = useMemo(() => filterChatModelPickerCandidates({ candidates, scope: { kind: 'all' }, query }), [candidates, query])
  const currentPage = Math.min(page, Math.max(0, Math.ceil(matches.length / TARGET_PAGE_SIZE) - 1))
  const label = (route: ModelRouteTarget) => {
    const provider = providers.find(item => item.id === route.providerId)
    return `${provider ? resolveProviderConnectionLabel(provider, providers, t('providerSettings.customProvider')) : route.providerId} · ${route.model}`
  }
  const targetIssue = (route?: ModelRouteTarget, groupModel?: string) => {
    if (!route?.model || !route.providerId) return t('routing.chooseModel')
    const provider = providers.find(item => item.id === route.providerId)
    if (!provider) return t('routing.connectionMissing')
    if (!provider.enabled) return t('routing.connectionDisabled')
    if (!resolveProviderModelAliasAccess({ provider, model: route.model, settings }).allowed) return t('routing.accessBlocked')
    if (groupModel && !isSameModelRoutingMemberEligible(provider, route.model, groupModel, settings)) return t('routing.memberUnavailable')
  }
  function withGroup(plan: ModelRoutingPlan, primary = plan.primary): ModelRoutingPlan {
    const provider = providers.find(item => item.id === primary.providerId)
    const model = provider ? resolveProviderModelAlias(provider, primary.model) : primary.model
    const existingGroup = plan.group?.model === model ? plan.group : undefined
    const currentMembers = existingGroup?.members ?? collectSameModelRoutingMembers(providers, settings).get(model) ?? []
    const others = currentMembers.filter(member => member.providerId !== primary.providerId)
    const members = !primary.providerId ? []
      : !existingGroup && others.length >= MAX_MODEL_ROUTING_GROUP_MEMBERS ? [primary] : [primary, ...others]
    return { ...plan, primary, mode: 'group', backup: undefined, group: { model, members, strategy: plan.group?.strategy ?? 'round-robin' } }
  }
  function edit(plan?: ModelRoutingPlan) {
    if (inFlight.current || activeList.current !== plans) return
    activeList.current = undefined
    setDeleteFailure(undefined)
    const next: ModelRoutingPlan = plan ? normalizeModelRoutingPlan(plan)! : {
      schema: 'islemind.model-routing-plan.v1', id: newPlanId(plans),
      name: '', mode: 'fallback', primary: { providerId: '', model: '' }, crossProvider: 'ask',
    }
    setReviewedPlan(plan ? next : null)
    setDraft(next); setOriginal(JSON.stringify(next)); setTarget(undefined); setError(undefined)
  }
  useEffect(() => {
    if (!planId || openedPlan.current === planId || draft || busy) return
    openedPlan.current = planId
    const plan = plans.find(item => item.id === planId)
    setMissingReference(!plan)
    if (plan) edit(plan)
  }, [planId, plans, draft, busy])
  async function confirmDelete(plan: ModelRoutingPlan, index: number) {
    if (!focused.current || inFlight.current || activeList.current !== plans) return
    const reviewed = normalizeModelRoutingPlan(plan)!
    const confirmation = new AbortController()
    inFlight.current = confirmation
    setPending('confirmDelete')
    try {
      const approved = await dialog.confirm({
        title: t('routing.deletePlan', { number: index + 1, name: reviewed.name }),
        message: label(reviewed.primary) + '\n\n' + t('routing.templateHint'),
        confirmLabel: t('common.delete'), cancelLabel: t('common.cancel'), tone: 'danger', signal: confirmation.signal,
      }).catch(() => false)
      if (!approved || confirmation.signal.aborted) return
      inFlight.current = 'writing'
      setPending('delete')
      setDeleteFailure(undefined)
      await removePlan(reviewed.id, reviewed)
    } catch (reason) {
      setDeleteFailure({ plan: reviewed, conflict: reason instanceof ProviderConfigurationConflictError })
    } finally {
      if (!confirmation.signal.aborted) { inFlight.current = undefined; setPending(undefined) }
    }
  }
  async function persist(action: 'save' | 'copy', plan: ModelRoutingPlan) {
    if (inFlight.current || activeSave.current !== plan) return
    inFlight.current = 'writing'; setPending(action); setError(undefined)
    try {
      if (action === 'copy') await savePlan({ ...plan, id: newPlanId(plans, plan.id) }, null)
      else await savePlan(plan, reviewedPlan)
      activeSave.current = undefined
      setDraft(undefined); setTarget(undefined)
    } catch (reason) {
      setError(reason instanceof ProviderConfigurationConflictError ? 'conflict' : 'failed')
    }
    finally { inFlight.current = undefined; setPending(undefined) }
  }
  const valid = draft && normalizeModelRoutingPlan({ ...draft, name: draft.name.trim() })
  const canSave = valid && (valid.mode === 'group' ? !!resolveRoutingPlanSelection(valid, providers, settings)
    : !targetIssue(valid.primary) && (valid.mode === 'fixed' || !targetIssue(valid.backup)))
  // Do not mistake our own optimistic update for an external replacement.
  const changed = !!draft && !!reviewedPlan && pending !== 'save'
    && !sameModelRoutingPlan(reviewedPlan, plans.find(plan => plan.id === reviewedPlan.id))
  const full = plans.length >= MAX_MODEL_ROUTING_PLANS
  const needsSpace = full && (changed || !reviewedPlan) && !busy
  const copyNeedsSpace = full && !!reviewedPlan && !changed && !busy
  // Retire callbacks when switching between the saved list and a draft.
  useLayoutEffect(() => {
    activeList.current = !draft && !busy ? plans : undefined
    activeSave.current = canSave && !needsSpace && !busy ? valid : undefined
    return () => { activeSave.current = undefined; activeList.current = undefined }
  }, [draft, plans, valid, canSave, needsSpace, busy])
  const typography = colors.design!.semantic.typography
  const textStyle = { ...typography.body, color: colors.textSecondary }
  const rowStyle = { paddingVertical: 14, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.ui.section.divider, gap: 10 }
  const retryIndex = deleteFailure && !deleteFailure.conflict
    ? plans.findIndex(plan => sameModelRoutingPlan(plan, deleteFailure.plan)) : -1
  const picker = target && draft ? <View testID="routing-target-picker" style={{ gap: 10 }}>
    {candidates.length ? <IsleInput testID="routing-search" accessibilityLabel={t('chat.searchProviderOrModel')} value={query}
      editable={!busy} onChangeText={value => { setQuery(value); setPage(0) }} autoCapitalize="none" autoCorrect={false}
      placeholder={t('chat.searchProviderOrModel')} placeholderTextColor={colors.textTertiary}
      inputStyle={typography.body} /> : null}
    {matches.slice(currentPage * TARGET_PAGE_SIZE, (currentPage + 1) * TARGET_PAGE_SIZE).map(candidate => {
      const route = { providerId: candidate.provider.id, model: candidate.id }
      const groupModel = draft.mode === 'group' ? resolveProviderModelAlias(candidate.provider, route.model) : undefined
      const fullGroup = draft.group && draft.group.members.length >= MAX_MODEL_ROUTING_GROUP_MEMBERS
        && draft.group.model === groupModel
        && !draft.group.members.some(member => member.providerId === route.providerId)
      const issue = targetIssue(route, groupModel) ?? (fullGroup ? t('routing.memberLimit', { count: MAX_MODEL_ROUTING_GROUP_MEMBERS }) : undefined)
      return <IslePressable key={candidate.key} testID={`routing-target-${candidate.provider.id}-${candidate.id}`}
        accessibilityRole="button" disabled={!!issue || busy} accessibilityState={{ disabled: !!issue || busy }}
        onPress={() => { setDraft(draft.mode === 'group' ? withGroup(draft, route) : { ...draft, [target]: route }); closePicker() }}
        style={{ minHeight: 48, paddingVertical: 8, gap: 3, opacity: issue ? 0.5 : 1 }}>
        <Text style={[typography.body, { color: colors.text }]}>{label(route)}</Text>
        {issue ? <Text style={textStyle}>{issue}</Text> : null}
      </IslePressable>
    })}
    {!matches.length ? <Text accessibilityLiveRegion="polite" style={textStyle}>{candidates.length
      ? t('chat.noProviderModelMatches') : t(providers.length ? 'chat.noAvailableModels' : 'chat.noProviderConnected')}</Text> : null}
    <View style={styles.actions}>
      {!candidates.length ? <IsleButton label={t(providers.length ? 'settings.providerManagement' : 'settingsUx.addConnection')}
        tone="primary" disabled={busy} onPress={() => void closeDraft(() => router.push({
          pathname: '/settings/providers',
          params: providers.length ? { returnTo: 'settings' } : { returnTo: 'settings', setup: 'add' },
        }))} /> : null}
      {matches.length > TARGET_PAGE_SIZE ? <>
        <IsleButton label={t('routing.previous')} disabled={busy || currentPage === 0} onPress={() => setPage(currentPage - 1)} />
        <IsleButton label={t('routing.next')} disabled={busy || (currentPage + 1) * TARGET_PAGE_SIZE >= matches.length} onPress={() => setPage(currentPage + 1)} />
      </> : null}
      <IsleButton label={t('common.close')} disabled={busy} onPress={closePicker} />
    </View>
  </View> : null
  return <ThemeDetailFrame kind="providers" title={t('routing.title')} contextLabel={draft ? t('common.edit') : t('settings.title')} backLabel={t('common.back')} onBack={leave}>
    <ScrollView ref={scroll} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.page}>
      <View style={styles.content}>
        <ModelEnvironmentNavigation current="routing" />
        <Text style={textStyle}>{t('routing.description')}</Text>
        {missingReference ? <Text accessibilityRole="alert" style={textStyle}>{t('connectionReferences.missing')}</Text> : null}
        {!draft ? <>
          {deleteFailure && retryIndex < 0 ? <View accessibilityRole="alert" style={rowStyle}>
            <Text style={textStyle}>{deleteFailure.plan.name}</Text>
            <Text style={textStyle}>{t('settingsWorkspace.conflict')}</Text>
          </View> : null}
          <View style={[styles.actions, { alignItems: 'center', justifyContent: 'space-between' }]}>
            <Text accessibilityRole="header" style={[typography.label, { color: colors.text }]}>{t('modelEnvironment.savedRoutes', { count: plans.length })}</Text>
            <IsleButton testID="routing-add" label={t('routing.add')} tone="primary" disabled={busy || full} onPress={() => edit()} />
          </View>
          {pending === 'delete' ? <Text accessibilityLiveRegion="polite" style={textStyle}>{t('common.saving')}</Text>
            : !plans.length ? <Text style={textStyle}>{t('routing.empty')}</Text> : null}
          {plans.map((plan, index) => <WorkspaceSurface key={plan.id} role="support" testID={`routing-saved-${plan.id}`} style={{ gap: 16 }}>
            <Text accessibilityRole="header" style={[typography.title, { color: colors.text }]}>{plan.name}</Text>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>{t(`routing.${plan.mode}`)}{plan.group ? ` · ${t(`routing.strategyName.${plan.group.strategy}`)}` : ''}{plan.mode !== 'fixed' ? ` · ${t(`routing.${plan.crossProvider}`)}` : ''}</Text>
            <RoutingPlanFlow plan={plan} providers={providers} issueForTarget={route => targetIssue(route, plan.group?.model)} />
            {retryIndex === index ? <Text accessibilityRole="alert" style={textStyle}>{t('scenes.deleteFailed')}</Text> : null}
            <View style={styles.actions}>
              <IsleButton testID={`routing-edit-${plan.id}`} label={t('common.edit')}
                accessibilityLabel={t('routing.editPlan', { number: index + 1, name: plan.name })}
                disabled={busy} onPress={() => edit(plan)} />
              {deleteFailure && retryIndex === index ? <IsleButton label={t('common.retry')} tone="danger" disabled={busy}
                onPress={() => void confirmDelete(deleteFailure.plan, index)} /> : <IslePressable testID={`routing-delete-${plan.id}`} accessibilityRole="button"
                accessibilityLabel={t('routing.deletePlan', { number: index + 1, name: plan.name })} disabled={busy}
                accessibilityState={{ disabled: busy }} onPress={() => void confirmDelete(plan, index)} style={styles.textAction}>
                <Text style={[typography.label, { color: colors.ui.tone.danger.foreground }]}>{t('common.delete')}</Text>
              </IslePressable>}
            </View>
          </WorkspaceSurface>)}
          <View style={{ gap: 8 }}>
            <Text style={[typography.label, { color: colors.text }]}>{t('modelEnvironment.routingScopeTitle')}</Text>
            <Text style={textStyle}>{t('routing.templateHint')}</Text>
            <Text style={textStyle}>{t('modelEnvironment.configurationOnly')}</Text>
          </View>
        </> : <View testID="routing-editor" style={{ gap: 16 }}>
          <Text style={[typography.label, { color: colors.text }]}>{t('routing.name')}</Text>
          <IsleInput testID="routing-name" accessibilityLabel={t('routing.name')} value={draft.name} editable={!busy}
            maxLength={80} placeholder={t('routing.name')} placeholderTextColor={colors.textTertiary}
            onChangeText={name => setDraft({ ...draft, name })} inputStyle={typography.body} />
          <WorkspaceTabs role="radio" accessibilityLabel={t('routing.title')} disabled={busy} minItemWidth={140}
            testID="routing-mode" value={draft.mode}
            tabs={(['fixed', 'fallback', 'group'] as const).map(value => ({ value, label: t(`routing.${value}`) }))}
            onChange={mode => { setDraft(mode === 'group' ? withGroup(draft) : { ...draft, mode, group: undefined }); setTarget(undefined) }} />
          {(['primary', ...(draft.mode === 'fallback' ? ['backup'] : [])] as ('primary' | 'backup')[]).map(role => {
            const route = selectedTarget(draft[role])
            const issue = route && targetIssue(route, draft.group?.model)
            const roleLabel = t(`routing.${role}`)
            const chooseLabel = t('routing.chooseModel')
            const expanded = target === role
            return <View key={role} ref={expanded ? expandedRow : undefined} style={rowStyle} {...(expanded ? pickerKeyboard : {})}>
              <Text style={[typography.label, { color: colors.text }]}>{roleLabel}</Text>
              {route ? <Text style={textStyle}>{label(route)}</Text> : null}
              {issue ? <Text style={textStyle}>{issue}</Text> : null}
              <IsleButton testID={`routing-choose-${role}`} label={chooseLabel} accessibilityLabel={`${roleLabel}: ${chooseLabel}`} disabled={busy}
                accessibilityState={{ expanded }} onPress={event => {
                  if (expanded) { closePicker(); return }
                  if (Platform.OS === 'web') trigger.current = event.currentTarget as unknown as HTMLElement
                  setTarget(role); setQuery(''); setPage(0)
                }} />
              {expanded ? picker : null}
            </View>
          })}
          {draft.mode === 'group' ? <RoutingGroupEditor plan={draft} providers={providers} settings={settings} busy={busy} onChange={setDraft} /> : null}
          {draft.mode !== 'fixed' ? <View style={{ gap: 8 }}>
            <Text style={textStyle}>{t('routing.crossProvider')}</Text>
            <WorkspaceTabs role="radio" accessibilityLabel={t('routing.crossProvider')} disabled={busy}
              testID="routing-consent" value={draft.crossProvider}
              tabs={(['ask', 'allow'] as const).map(value => ({ value, label: t(`routing.${value}`) }))}
              onChange={crossProvider => setDraft({ ...draft, crossProvider })} />
            <Text style={textStyle}>{t(draft.mode === 'group' ? 'routing.groupConsentHint' : 'routing.backupConsentHint')}</Text>
          </View> : null}
          <WorkspaceSurface role="reading" testID="routing-preview" style={{ gap: 12 }}>
            {draft.mode === 'fallback' && draft.backup && sameModelRoute(draft.primary, draft.backup)
              ? <Text accessibilityRole="alert" style={textStyle}>{t('routing.duplicateTarget')}</Text> : null}
            <Text style={[typography.label, { color: colors.text }]}>{t('routing.preview')}</Text>
            <RoutingPlanFlow plan={draft} providers={providers} issueForTarget={route => selectedTarget(route) && targetIssue(route, draft.group?.model)} />
            <Text style={textStyle}>{t(`routing.${draft.mode}Hint`)}</Text>
            <Text style={textStyle}>{t('routing.previewHint')}</Text>
          </WorkspaceSurface>
          {error || changed ? <Text accessibilityRole="alert" style={textStyle}>
            {t(error === 'failed' ? 'routing.saveFailed' : changed ? 'routing.planChanged' : 'settingsWorkspace.conflict')}
          </Text> : null}
          {needsSpace || copyNeedsSpace ? <Text accessibilityRole="alert" style={textStyle}>
            {copyNeedsSpace ? `${t('routing.saveAsNew')} · ` : ''}{t('routing.planLimit', { count: MAX_MODEL_ROUTING_PLANS })}
          </Text> : null}
          <View style={styles.actions}>
            {reviewedPlan ? <IsleButton testID="routing-save-as-new" label={t('routing.saveAsNew')} tone={changed ? 'primary' : 'soft'} busy={pending === 'copy'}
              disabled={!canSave || busy || full} onPress={() => { if (valid) void persist('copy', valid) }} /> : null}
            <IsleButton testID="routing-save" label={t('common.save')} tone={changed ? 'soft' : 'primary'} busy={pending === 'save'}
              disabled={!canSave || busy || changed || needsSpace} onPress={() => { if (valid && !changed) void persist('save', valid) }} />
            <IsleButton label={t('common.cancel')} disabled={busy} onPress={leave} />
          </View>
        </View>}
      </View>
    </ScrollView>
  </ThemeDetailFrame>
}

const styles = StyleSheet.create({
  page: { padding: 16, paddingBottom: 64, alignItems: 'center' },
  content: { width: '100%', maxWidth: 860, minWidth: 0, gap: 20 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  textAction: { minHeight: 44, minWidth: 44, paddingHorizontal: 12, alignItems: 'center', justifyContent: 'center' },
})
