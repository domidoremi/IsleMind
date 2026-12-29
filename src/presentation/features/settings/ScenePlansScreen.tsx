import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { router, useFocusEffect } from 'expo-router'
import { Platform, StyleSheet, View, type GestureResponderEvent } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton, IsleSelect, useIsleDialog } from '@/components/ui/isle'
import { ModelEnvironmentNavigation } from './ModelEnvironmentNavigation'
import { ScenePlanCard } from './ScenePlanCard'
import { useWorkspaceViewport } from '@/presentation/layout/WorkspaceViewport'
import { SettingsTaskWorkspace } from '@/components/settings/SettingsTaskWorkspace'
import { useSettingsDraft, useSettingsLeave, useSettingsLifetime } from '@/components/settings/SettingsEditBoundary'
import { useAppTheme } from '@/hooks/useAppTheme'
import { focusedWebPressTarget, useWebRevealFocus } from '@/hooks/useWebRevealFocus'
import { useSettingsStore } from '@/store/settingsStore'
import { useChatStore } from '@/store/chatStore'
import type { ScenePlan } from '@/core'
import { normalizeScenePlan, scenePlanVersion, SCENE_PLAN_CONFLICT, SCENE_PLAN_LIMIT } from '@/modules/settings'
import { CONVERSATION_SCENE_PLAN_BUSY, CONVERSATION_SCENE_PLAN_CONFLICT, CONVERSATION_SCENE_PLAN_MISSING,
  type ConversationSummary, type ConversationSummaryReader } from '@/modules/conversations'
import { ScenePlanEditor } from './ScenePlanEditor'
import { ScenePlanPreview } from './ScenePlanPreview'
import { scenePlanFromForm, scenePlanToForm, type ScenePlanForm } from './scenePlanForm'
import type { ScenePlanCatalog, ScenePlanPreview as Preview, ScenePlanTarget, ScenePlanWorkspacePort } from './scenePlanWorkspacePort'

export function ScenePlansScreen({ port, conversations, conversationId, captureOnOpen = false, planId, onOpenConversation }: {
  port: ScenePlanWorkspacePort
  conversations: ConversationSummaryReader
  conversationId?: string
  captureOnOpen?: boolean
  planId?: string
  onOpenConversation(conversationId: string): void
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  const { width, fontScale } = useWorkspaceViewport()
  const columns = width / fontScale >= 700 ? 2 : 1
  const settings = useSettingsStore(state => state.settings)
  const providers = useSettingsStore(state => state.providers)
  const savePlan = useSettingsStore(state => state.saveScenePlan)
  const removePlan = useSettingsStore(state => state.removeScenePlan)
  const currentId = useChatStore(state => state.currentId)
  const plans = settings.scenePlans ?? []
  const threshold = settings.remoteCompactThreshold ?? 0.8
  const [task, setTask] = useState<'edit' | 'apply'>()
  const [form, setForm] = useState<ScenePlanForm>()
  // Captures and conflict copies already contain unsaved work; a blank new plan does not.
  const [base, setBase] = useState<{ cleanSignature: string | null; plan: ScenePlan | null }>()
  const baseline = useRef(base)
  function updateBase(value: typeof base) { baseline.current = value; setBase(value) }
  const [selected, setSelected] = useState<ScenePlan>()
  const [target, setTarget] = useState<ScenePlanTarget>(() => conversationId || currentId
    ? { kind: 'conversation', conversationId: conversationId ?? currentId! } : { kind: 'new' })
  const targetId = target.kind === 'conversation' ? target.conversationId : undefined
  const currentTitle = useChatStore(state => state.conversations.find(item => item.id === currentId)?.title)
  const targetTitle = useChatStore(state => state.conversations.find(item => item.id === targetId)?.title)
  const [preview, setPreview] = useState<Preview>()
  const previewFocus = useWebRevealFocus<Text>()
  const [previewInvalid, setPreviewInvalid] = useState(false)
  const [applied, setApplied] = useState<{ conversationId: string; persisted: boolean }>()
  const targets = useSceneConversationTargets(conversations, task === 'apply' && !!selected && !applied)
  const [catalog, setCatalog] = useState<ScenePlanCatalog>()
  const [catalogFailed, setCatalogFailed] = useState(false)
  const [catalogRefresh, setCatalogRefresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const captureIntent = useMemo(() => ({ conversationId: captureOnOpen ? conversationId : undefined, port }), [captureOnOpen, conversationId, port])
  const [operationFeedback, setFeedback] = useState<{ key: string; error: boolean; captureIntent?: typeof captureIntent }>()
  const feedback = operationFeedback && (!operationFeedback.captureIntent || operationFeedback.captureIntent === captureIntent) ? operationFeedback : undefined
  const inFlight = useRef<{ signal: AbortSignal; intent?: typeof captureIntent } | undefined>(undefined)
  const latestCapture = useRef(captureIntent)
  latestCapture.current = captureIntent
  const attemptedCapture = useRef<typeof captureIntent | undefined>(undefined)
  const [reviewingCapture, setReviewingCapture] = useState(false)
  const openedPlan = useRef<string | undefined>(undefined)
  const lifetime = useSettingsLifetime()
  const [readSignal, setReadSignal] = useState<AbortSignal>()
  const mounted = useRef(false)
  const confirmation = useRef<AbortController | undefined>(undefined)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => () => confirmation.current?.abort(), [captureIntent])
  useFocusEffect(useCallback(() => {
    const controller = new AbortController()
    confirmation.current?.abort()
    setReadSignal(controller.signal)
    return () => {
      controller.abort()
      confirmation.current?.abort()
      const active = inFlight.current
      if (active?.signal === controller.signal) {
        if (active.intent === attemptedCapture.current) attemptedCapture.current = undefined
        inFlight.current = undefined
        if (mounted.current) setBusy(false)
      }
    }
  }, []))
  const dialog = useIsleDialog()
  const leave = useSettingsLeave()
  const signature = JSON.stringify(form)
  const dirty = !!form && !!base && signature !== base.cleanSignature
  const formConflict = !busy && !!form && !!base && scenePlanVersion(plans.find(plan => plan.id === form.plan.id)) !== scenePlanVersion(base.plan)
  const valid = form ? scenePlanFromForm(form, catalog) : undefined
  const stale = previewInvalid || !!preview && scenePlanVersion(plans.find(plan => plan.id === preview.plan.id)) !== scenePlanVersion(preview.plan)
  // A new route invalidates old consent before the draft guard can discard anything.
  const draftSnapshot = useRef({ signature, captureIntent })
  if (draftSnapshot.current.captureIntent !== captureIntent) draftSnapshot.current = { ...draftSnapshot.current, captureIntent }
  const reviewedDraft = draftSnapshot.current
  function isCurrentDraft() {
    return !!readSignal && !readSignal.aborted && baseline.current === base && draftSnapshot.current === reviewedDraft
  }
  function updateForm(value: ScenePlanForm | undefined) {
    const signature = JSON.stringify(value)
    if (draftSnapshot.current.signature !== signature) draftSnapshot.current = { signature, captureIntent: latestCapture.current }
    setForm(value)
  }
  function clearDraft() { updateForm(undefined); updateBase(undefined); setTask(undefined); setFeedback(undefined) }
  const replaceDraft = useSettingsDraft(dirty, busy, clearDraft, reviewedDraft, () => draftSnapshot.current, () => {
    const currentBase = baseline.current
    const currentSignature = draftSnapshot.current.signature
    return currentSignature !== undefined && !!currentBase && currentSignature !== currentBase.cleanSignature
  })

  useEffect(() => {
    let active = true
    setCatalogFailed(false)
    void port.loadCatalog().then(value => { if (active) setCatalog(value) })
      .catch(() => { if (active) { setCatalog(undefined); setCatalogFailed(true) } })
    return () => { active = false }
  }, [port, catalogRefresh])

  function edit(plan?: ScenePlan) {
    if (inFlight.current) return
    const source: ScenePlan = plan ?? { schema: 'islemind.scene-plan.v1', id: `scene-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: '', revision: 1, configuration: {} }
    const next = scenePlanToForm(source, threshold)
    updateForm(next); updateBase({ cleanSignature: JSON.stringify(next), plan: plan ? normalizeScenePlan(plan)! : null })
    setTask('edit'); setPreview(undefined); setApplied(undefined); setFeedback(undefined)
  }
  async function operation(work: (signal: AbortSignal) => Promise<void>, fallback: string,
    { readOnly = false, intent }: { readOnly?: boolean; intent?: typeof captureIntent } = {}) {
    const signal = readOnly ? readSignal : lifetime.current?.signal
    if (inFlight.current || !signal || signal.aborted) return
    const active = { signal, intent }
    inFlight.current = active; setBusy(true); setFeedback(undefined)
    try { await work(signal) }
    catch (error) {
      if (!signal.aborted && (!intent || latestCapture.current === intent)) {
        const code = error instanceof Error ? error.message : ''
        const key = code === SCENE_PLAN_CONFLICT ? 'scenes.templateConflict'
          : code === CONVERSATION_SCENE_PLAN_CONFLICT ? 'scenes.previewExpired'
            : code === CONVERSATION_SCENE_PLAN_BUSY ? 'scenes.busy'
              : code === CONVERSATION_SCENE_PLAN_MISSING ? 'scenes.missing' : fallback
        setFeedback({ key, error: true, captureIntent: intent })
        if (code === CONVERSATION_SCENE_PLAN_CONFLICT) setPreviewInvalid(true)
      }
    } finally {
      if (inFlight.current === active) { inFlight.current = undefined; if (!signal.aborted) setBusy(false) }
    }
  }
  function requestDelete() {
    const plan = base?.plan
    if (!plan || !isCurrentDraft()) return
    void operation(async signal => {
      const controller = new AbortController()
      confirmation.current = controller
      try {
        const message = t('scenes.deleteMessage', { name: plan.name })
        if (!await dialog.confirm({ title: t('scenes.deleteTitle'),
          message: dirty ? message + '\n\n' + t('settingsWorkspace.discardMessage') : message,
          confirmLabel: t('common.delete'), cancelLabel: t('common.cancel'), tone: 'danger', signal: controller.signal })
          || controller.signal.aborted || signal.aborted || !isCurrentDraft()) return
      } finally { if (confirmation.current === controller) confirmation.current = undefined }
      await removePlan(plan.id, plan)
      if (!signal.aborted) { clearDraft(); setTask(undefined); setFeedback({ key: 'scenes.deleted', error: false }) }
    }, 'scenes.deleteFailed')
  }
  async function capture(signal: AbortSignal, intent: typeof captureIntent) {
    const sourceId = intent.conversationId
    if (!sourceId) return
    const configuration = await intent.port.capture(sourceId)
    if (signal.aborted || latestCapture.current !== intent) return
    const source: ScenePlan = { schema: 'islemind.scene-plan.v1', id: `scene-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: '', revision: 1, configuration }
    const next = scenePlanToForm(source, threshold)
    updateForm(next); updateBase({ cleanSignature: null, plan: null }); setTask('edit')
    setTarget({ kind: 'conversation', conversationId: sourceId })
    setSelected(undefined); setPreview(undefined); setApplied(undefined); setPreviewInvalid(false)
  }
  async function requestCapture() {
    const intent = captureIntent
    if (!readSignal || readSignal.aborted || !intent.conversationId || inFlight.current || reviewingCapture || latestCapture.current !== intent) return
    attemptedCapture.current = intent
    setReviewingCapture(true)
    try {
      await replaceDraft(() => {
        if (readSignal.aborted) return
        setTask(undefined)
        void operation(signal => capture(signal, intent), 'scenes.captureFailed', { readOnly: true, intent })
      })
    } finally { if (!lifetime.current?.signal.aborted) setReviewingCapture(false) }
  }
  useEffect(() => {
    if (!readSignal || readSignal.aborted || !captureIntent.conversationId || busy || inFlight.current || reviewingCapture || attemptedCapture.current === captureIntent) return
    void requestCapture()
  }, [readSignal, captureIntent, busy, reviewingCapture])
  useEffect(() => {
    if (!planId || openedPlan.current === planId || form || task || inFlight.current || captureOnOpen) return
    openedPlan.current = planId
    const plan = plans.find(item => item.id === planId)
    if (plan) edit(plan)
    else setFeedback({ key: 'connectionReferences.missing', error: true })
  }, [planId, plans, form, task, captureOnOpen])

  function openPlan(plan: ScenePlan) {
    if (inFlight.current) return
    setSelected(plan); setTask('apply'); setPreview(undefined); setApplied(undefined)
    setPreviewInvalid(false); setFeedback(undefined)
  }
  async function withReviewFocus(event: GestureResponderEvent, destination: 'scene-preview-heading' | 'scene-refresh-preview' | 'scene-applied-message', work: () => Promise<void>) {
    const press = (event?.nativeEvent ?? event) as unknown as PointerEvent | undefined
    const keyboard = press?.type === 'keyup' || (press?.type === 'click' && press.detail === 0 && !press.pointerType)
    const trigger = keyboard ? focusedWebPressTarget(event) : undefined
    if (!trigger || !readSignal || readSignal.aborted) return work()
    const doc = trigger.ownerDocument
    const route = doc.defaultView?.location.href
    const finish = previewFocus.prepareFocusAfterReveal(event, destination === 'scene-refresh-preview' ? 'trigger' : 'target')
    const cancel = () => finish?.(undefined)
    // A write can outlive the focused route. Only the focus request ends on blur.
    readSignal.addEventListener('abort', cancel, { once: true })
    try {
      await work()
      if (!readSignal.aborted && doc.defaultView?.location.href === route) finish?.(destination)
    } finally {
      cancel()
      readSignal.removeEventListener('abort', cancel)
    }
  }
  function makePreview(event: GestureResponderEvent) {
    if (!selected) return
    void operation(signal => withReviewFocus(event, preview ? 'scene-refresh-preview' : 'scene-preview-heading', async () => {
      const result = await port.preview(selected.id, target)
      if (signal.aborted) return
      setPreview(result); setPreviewInvalid(false); setApplied(undefined)
    }), 'scenes.previewFailed', { readOnly: true })
  }
  const notice = feedback ? <Text testID="scene-feedback" accessibilityRole={feedback.error ? 'alert' : undefined} accessibilityLiveRegion="polite"
    style={[typography.body, { color: feedback.error ? colors.ui.tone.warning.foreground : colors.textSecondary }]}>{t(feedback.key)}</Text> : null
  const overview = <View style={styles.root}>
    {notice}
    {captureOnOpen && conversationId && feedback?.error ? <IsleButton label={t('common.retry')} disabled={busy}
      onPress={() => void requestCapture()} /> : null}
    <Text style={[typography.label, { color: colors.text }]}>{t('scenes.savedPlans', { count: plans.length })}</Text>
    {!plans.length ? <Text style={[typography.body, { color: colors.textSecondary }]}>{t('scenes.empty')}</Text> : null}
    <View style={styles.cards}>
      {plans.map((plan, index) => <View key={plan.id} style={{ width: columns === 2 ? '48.5%' : '100%', minWidth: 0 }}>
        <ScenePlanCard plan={plan} position={index + 1} providers={providers} busy={busy} onPreview={() => openPlan(plan)} onEdit={() => edit(plan)} />
      </View>)}
    </View>
    <View style={{ gap: 8 }}>
      <Text style={[typography.label, { color: colors.text }]}>{t('modelEnvironment.scenesScopeTitle')}</Text>
      <Text style={[typography.body, { color: colors.textSecondary }]}>{t('scenes.templateHint')}</Text>
    </View>
  </View>
  const editor = form ? <View style={styles.root}>
    {formConflict ? <View style={styles.root}>
      <Text testID="scene-template-conflict" accessibilityRole="alert" style={[typography.body, { color: colors.ui.tone.warning.foreground }]}>{t('scenes.templateConflict')}</Text>
      <IsleButton label={t('scenes.reloadTemplate')} disabled={busy || !plans.some(plan => plan.id === form.plan.id)}
        onPress={() => { const latest = plans.find(plan => plan.id === form.plan.id); if (latest) void leave(() => edit(latest)) }} />
      <IsleButton testID="scene-save-as-new" label={t('scenes.saveAsNew')} disabled={busy || plans.length >= SCENE_PLAN_LIMIT}
        onPress={() => {
          const next = { ...form, plan: { ...form.plan, id: `scene-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, revision: 1 } }
          updateForm(next); updateBase({ cleanSignature: null, plan: null }); setFeedback(undefined)
        }} />
    </View> : null}
    <ScenePlanEditor form={form} catalog={catalog} catalogFailed={catalogFailed} providers={providers}
      routingPlans={settings.modelRoutingPlans ?? []} disabled={busy} reloadCatalog={() => setCatalogRefresh(value => value + 1)}
      onManageModels={destination => void leave(() => {
        if (destination === 'routing') router.push('/settings/routing')
        else router.push({ pathname: '/settings/providers', params: providers.length ? { returnTo: 'scenes' } : { returnTo: 'scenes', setup: 'add' } })
      })}
      onChange={value => { if (!inFlight.current) { updateForm(value); setFeedback(undefined) } }} />
    {!valid && form.plan.name.trim() ? <Text testID="scene-invalid" style={[typography.body, { color: colors.ui.tone.warning.foreground }]}>{t('scenes.invalid')}</Text> : null}
    {formConflict && feedback?.key === 'scenes.templateConflict' ? null : notice}
    <View style={styles.actions}>
      <IsleButton testID="scene-save" label={t('common.save')} tone="primary" busy={busy} disabled={!valid || busy || formConflict || !base}
        onPress={() => { if (valid && base && isCurrentDraft()) void operation(async signal => {
          await savePlan(valid, base.plan)
          if (!signal.aborted) { clearDraft(); setFeedback({ key: 'scenes.saved', error: false }) }
        }, 'scenes.saveFailed') }} />
      <IsleButton label={t('common.cancel')} disabled={busy} onPress={() => void leave(clearDraft)} />
      {base?.plan ? <IsleButton testID="scene-delete" label={t('common.delete')} tone="danger" disabled={busy} onPress={requestDelete} /> : null}
    </View>
  </View> : null
  const targetValue = targetId ? `conversation:${targetId}` : 'new'
  const targetOptions = [{ value: 'new', label: t('scenes.newConversation') }]
  const listedTargets = new Set(targets.rows.map(item => item.id))
  if (currentId && !listedTargets.has(currentId)) {
    targetOptions.push({ value: `conversation:${currentId}`, label: currentTitle?.trim() || t('scenes.conversation') })
  }
  if (targetId && targetId !== currentId && !listedTargets.has(targetId)) {
    targetOptions.push({ value: targetValue, label: targetTitle?.trim() || t('scenes.conversation') })
  }
  targetOptions.push(...targets.rows.map(item => ({ value: `conversation:${item.id}`, label: item.title.trim() || t('conversation.untitled') })))
  const application = selected ? <View style={styles.root}>
    {notice}
    {applied ? <View testID="scene-applied" style={styles.root}>
      <Text accessibilityLiveRegion="polite" style={[typography.body, { color: colors.text }]}
        {...(Platform.OS === 'web' ? { ref: previewFocus.targetRef, tabIndex: -1, testID: 'scene-applied-message' } : {})}>
        {t(applied.persisted ? 'scenes.applied' : 'scenes.draftApplied')}
      </Text>
      <IsleButton testID="scene-open-conversation" label={t('scenes.openConversation')} onPress={() => onOpenConversation(applied.conversationId)} />
    </View> : <>
      <Text style={[typography.body, { color: colors.textSecondary }]}>{t('scenes.chooseTargetHint')}</Text>
      <Text style={[typography.label, { color: colors.text }]}>{t('scenes.target')}</Text>
      <IsleSelect testID="scene-target" accessibilityLabel={t('scenes.target')} value={targetValue} options={targetOptions} disabled={busy}
        onChange={value => {
          if (inFlight.current) return
          setTarget(value === 'new' ? { kind: 'new' } : { kind: 'conversation', conversationId: value.slice('conversation:'.length) })
          setPreview(undefined); setPreviewInvalid(false); setFeedback(undefined)
        }} />
      {targets.loading ? <Text accessibilityLiveRegion="polite" style={[typography.caption, { color: colors.textSecondary }]}>{t('common.loading')}</Text> : null}
      {targets.failed ? <View style={styles.actions}>
        <Text accessibilityRole="alert" style={[typography.body, { color: colors.ui.tone.warning.foreground }]}>{t('scenes.targetReadFailed')}</Text>
        <IsleButton compact label={t('common.retry')} disabled={busy} onPress={targets.load} />
      </View> : !targets.loading && targets.hasMore ? <IsleButton compact testID="scene-target-older"
        label={t('scenes.moreTargets')} disabled={busy} onPress={targets.load} /> : null}
      {!preview ? <IsleButton testID="scene-preview" label={t('scenes.preview')} tone="primary" busy={busy} disabled={busy}
        onPress={makePreview} /> : <ScenePlanPreview
          preview={preview} providers={providers} threshold={threshold} declarationMode={settings.toolDeclarationMode ?? 'full'} stale={stale} busy={busy}
          headingRef={previewFocus.targetRef}
          onRefresh={makePreview}
          onApply={event => { if (!stale) void operation(signal => withReviewFocus(event, 'scene-applied-message', async () => {
            const result = await port.apply(preview, signal)
            if (!signal.aborted) setApplied({ conversationId: result.conversation.id, persisted: result.persisted })
          }), 'scenes.applyFailed') }} />}
    </>}
    <IsleButton label={t('scenes.editTemplate')} disabled={busy} onPress={() => {
      const latest = plans.find(plan => plan.id === selected.id)
      if (latest) edit(latest)
    }} />
  </View> : null
  return <View testID="scene-plans-screen" style={styles.root}>
    <ModelEnvironmentNavigation current="scenes" />
    <SettingsTaskWorkspace value={task ?? null}
      onTaskChange={id => {
        if (inFlight.current) return
        if (id === 'edit' && !form) {
          if (plans.length < SCENE_PLAN_LIMIT) edit()
          else setFeedback({ key: 'scenes.limit', error: true })
          return
        }
        setTask(id === 'edit' || id === 'apply' ? id : undefined)
        if (!id) { clearDraft(); setSelected(undefined); setPreview(undefined); setApplied(undefined) }
      }}
      tasks={[{ id: 'edit', title: form ? t(base?.plan === null ? 'scenes.create' : 'scenes.editTemplate') : t('scenes.create'),
        description: t('scenes.createHint'), icon: 'layers', content: editor },
      ...(selected ? [{ id: 'apply', title: selected.name, description: t('scenes.openHint'), icon: 'layers' as const, content: application }] : [])]}
      overview={overview} />
  </View>
}

const SCENE_TARGET_PAGE_SIZE = 24
const FIRST_TARGET_REQUEST: { cursor?: string } = {}
const NO_TARGET_ROWS: readonly ConversationSummary[] = []

function useSceneConversationTargets(repository: ConversationSummaryReader, enabled: boolean) {
  const [request, setRequest] = useState(FIRST_TARGET_REQUEST)
  const [page, setPage] = useState<{ request: typeof FIRST_TARGET_REQUEST; rows: readonly ConversationSummary[]; nextCursor?: string; failed?: boolean }>()
  useEffect(() => {
    if (!enabled) {
      setRequest(FIRST_TARGET_REQUEST)
      setPage(undefined)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    void (async () => {
      try {
        const { summaries, hasMore, nextCursor } = await repository.loadSummaryPage({ cursor: request.cursor, limit: SCENE_TARGET_PAGE_SIZE, signal })
        if (signal.aborted) return
        if (hasMore && (!nextCursor || nextCursor === request.cursor)) throw new Error('scene_target_cursor_did_not_advance')
        setPage(previous => {
          const rows = new Map((request.cursor ? previous?.rows : [])?.map(item => [item.id, item]))
          for (const summary of summaries) rows.set(summary.id, summary)
          return { request, rows: [...rows.values()], nextCursor: hasMore ? nextCursor : undefined }
        })
      } catch {
        if (!signal.aborted) setPage(previous => ({ request, rows: previous?.rows ?? NO_TARGET_ROWS, failed: true }))
      }
    })()
    return () => controller.abort()
  }, [enabled, repository, request])
  const loading = enabled && page?.request !== request
  return {
    rows: page?.rows ?? NO_TARGET_ROWS,
    loading,
    failed: !loading && page?.failed,
    hasMore: !!page?.nextCursor,
    load() {
      if (enabled && !loading && page && (page.failed || page.nextCursor)) {
        setRequest({ cursor: page.failed ? request.cursor : page.nextCursor })
      }
    },
  }
}

const styles = StyleSheet.create({
  root: { minWidth: 0, gap: 18 },
  cards: { minWidth: 0, flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 16 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
})
