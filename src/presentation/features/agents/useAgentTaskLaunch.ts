import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useFocusEffect, useNavigation } from 'expo-router'
import { usePreventRemove, type NavigationAction } from 'expo-router/react-navigation'
import { BackHandler, Platform } from 'react-native'
import { useTranslation } from 'react-i18next'
import { sanitizeTraceDisplayText } from '@/core'
import { useAppUpdateBlocker } from '@/hooks/useAppUpdateBlocker'
import { useBrowserLeaveGuard, type StageBrowserApproval } from '@/presentation/app-shell/useBrowserLeaveGuard'
import { useIsleDialog } from '@/components/ui/isle'
import { agentDefinitionDigest, type AgentDefinition, type AgentTaskDocument } from '@/modules/assistant-runtime'
import type { AgentTaskPort } from './agentTaskPort'
import { AgentTaskExecutionPlanRetiredError, type AgentTaskExecutionPlan, type AgentTaskExecutionPlanInput, type AgentTaskScheduleRepeat } from '@/modules/tasks'
import type { AgentTaskSchedulePort, AgentTaskScheduleTiming } from './agentTaskSchedulePort'

type LaunchDraft = {
  agentId: string; text: string; taskKind: 'chat' | 'research' | 'artifact'; background: boolean
  document?: AgentTaskDocument; analysisOnly?: boolean
  scheduleTime: string; scheduleRepeat: AgentTaskScheduleRepeat; scheduleAnalysisOnly: boolean
}
const hasInput = (draft: LaunchDraft) => !!draft.text.trim() || !!draft.document
type ScheduleIntent = { fingerprint: string; draftFingerprint: string; input: Omit<AgentTaskExecutionPlanInput, 'enabled'>;
  outcome?: 'not-found' | 'retired' }
type LaunchSession = {
  draft: LaunchDraft; command?: symbol; commandKind?: 'start' | 'schedule'; error?: string; preserveRetryAgent?: boolean; startedRunId?: string
  scheduleIntent?: ScheduleIntent; scheduledPlanId?: string
}
const emptyDraft = (): LaunchDraft => ({ agentId: '', text: '', taskKind: 'chat', background: false,
  scheduleTime: '', scheduleRepeat: 'once', scheduleAnalysisOnly: true })
const scheduleDraftFingerprint = (draft: LaunchDraft) => JSON.stringify({ agentId: draft.agentId, text: draft.text, document: draft.document, analysisOnly: draft.analysisOnly,
  scheduleTime: draft.scheduleTime, scheduleRepeat: draft.scheduleRepeat, scheduleAnalysisOnly: draft.scheduleAnalysisOnly })

/** Unsaved form state lives only in this retained screen, keyed by its source.
 * The runtime remains the only owner of submitted tasks and their durable state. */
export function useAgentTaskLaunch(runtime: AgentTaskPort, conversationId: string | undefined, onOpenRun: (id: string) => void) {
  const sessions = useRef(new Map<string, LaunchSession>())
  const navigation = useNavigation(); const dialog = useIsleDialog(); const { t } = useTranslation()
  const revision = useRef(0); const confirming = useRef(false); const lifetime = useRef<AbortController | undefined>(undefined)
  const confirmation = useRef<AbortController | undefined>(undefined)
  const pendingNotice = useRef<AbortController | undefined>(undefined)
  const currentSource = useRef(conversationId)
  currentSource.current = conversationId
  const mounted = useRef(false); const focused = useRef(false)
  const [picker, setPicker] = useState<{ source: string }>()
  const [, render] = useState(0)
  useEffect(() => {
    mounted.current = true; const controller = new AbortController(); lifetime.current = controller
    return () => { mounted.current = false; controller.abort(); confirmation.current?.abort(); pendingNotice.current?.abort(); sessions.current.clear() }
  }, [])
  useFocusEffect(useCallback(() => {
    confirmation.current?.abort(); confirming.current = false; focused.current = true
    return () => {
      focused.current = false; setPicker(undefined); confirmation.current?.abort(); confirming.current = false; pendingNotice.current?.abort()
    }
  }, [conversationId]))
  const current = conversationId ? sessions.current.get(conversationId) : undefined
  const draft = current?.draft ?? emptyDraft()
  const startView = useMemo(() => ({ runtime, conversationId, draft }), [runtime, conversationId, draft])
  const committedStartView = useRef<typeof startView | undefined>(undefined)
  useLayoutEffect(() => {
    committedStartView.current = startView
    return () => { if (committedStartView.current === startView) committedStartView.current = undefined }
  }, [startView])
  const busy = !!current?.command
  const notify = () => { ++revision.current; if (mounted.current) render(value => value + 1) }
  const sessionFor = (id: string) => {
    let session = sessions.current.get(id)
    if (!session) { session = { draft: emptyDraft() }; sessions.current.set(id, session) }
    return session
  }
  const change = useCallback((patch: Partial<LaunchDraft>) => {
    if (!conversationId) return
    const session = sessionFor(conversationId)
    if (session.command) return
    session.draft = { ...session.draft, ...patch }; session.error = undefined; session.scheduledPlanId = undefined
    if (!hasInput(session.draft)) session.preserveRetryAgent = false
    notify()
  }, [conversationId])
  const acceptAgents = useCallback((ids: readonly string[]) => {
    if (!conversationId) return
    const session = sessionFor(conversationId)
    if (session.command || session.preserveRetryAgent || ids.includes(session.draft.agentId)) return
    session.draft = { ...session.draft, agentId: ids[0] ?? '' }; notify()
  }, [conversationId])
  const refresh = useCallback(() => {
    if (!conversationId) return
    const session = sessions.current.get(conversationId)
    if (session && !session.command && session.error) { session.error = undefined; notify() }
  }, [conversationId])
  const hasUnsavedWork = () => [...sessions.current.values()].some(session => !!session.command || hasInput(session.draft))
  const blocked = hasUnsavedWork()
  useAppUpdateBlocker(blocked, 'agent-task-launch')
  async function leave(action: () => void, stageApproval?: StageBrowserApproval) {
    const signal = lifetime.current?.signal
    if (!mounted.current || signal?.aborted || confirming.current) return
    if ([...sessions.current.values()].some(session => !!session.command)) {
      pendingNotice.current?.abort()
      const controller = new AbortController(); pendingNotice.current = controller
      dialog.notice({ title: t('taskExperience.launchPendingTitle'), message: t('taskExperience.launchPendingMessage'),
        tone: 'info', signal: controller.signal })
      return
    }
    const reviewed = revision.current
    confirmation.current?.abort()
    const controller = new AbortController(); confirmation.current = controller
    const isCurrent = () => mounted.current && !signal?.aborted && !controller.signal.aborted && revision.current === reviewed
    if (![...sessions.current.values()].some(session => hasInput(session.draft))) { stageApproval?.(isCurrent); action(); return }
    confirming.current = true
    try {
      const accepted = await dialog.confirm({ title: t('taskExperience.discardLaunchTitle'), message: t('taskExperience.discardLaunchMessage'),
        confirmLabel: t('taskExperience.discardLaunch'), cancelLabel: t('settingsWorkspace.keepEditing'), tone: 'danger', signal: controller.signal }).catch(() => false)
      if (!accepted || !isCurrent()) return
      if (stageApproval) stageApproval(isCurrent)
      else {
        for (const session of sessions.current.values()) {
          session.draft = { ...session.draft, text: '', document: undefined, background: false }
          session.preserveRetryAgent = false
        }
        notify()
      }
      action()
    } finally { if (confirmation.current === controller) confirming.current = false }
  }
  usePreventRemove(blocked, ({ data }) => { void leave(() => navigation.dispatch(data.action)) })
  const guardPendingAndroidEdit = useEffectEvent((action: NavigationAction, preventDefault: () => void) => {
    if (blocked || !hasUnsavedWork()) return
    preventDefault()
    void leave(() => navigation.dispatch(action))
  })
  useEffect(() => {
    if (Platform.OS !== 'android') return
    // Hardware Back can dispatch before the first input or launch update renders.
    return navigation.addListener('beforeRemove', event => {
      if (!event.defaultPrevented) guardPendingAndroidEdit(event.data.action, event.preventDefault)
    })
  }, [navigation])
  const handleAndroidLeafBack = useEffectEvent(() => {
    if (!navigation.isFocused() || navigation.canGoBack() || !hasUnsavedWork()) return false
    // A direct task link has no Back action to trigger the ordinary leave guard.
    navigation.dispatch({ type: 'REPLACE', target: navigation.getState()?.key,
      payload: { name: conversationId ? 'agent/index' : 'index', params: { conversationId: undefined } } })
    return true
  })
  useEffect(() => {
    if (Platform.OS !== 'android') return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => handleAndroidLeafBack())
    return () => subscription.remove()
  }, [navigation])
  useBrowserLeaveGuard(blocked, leave, hasUnsavedWork)
  async function start(agent: Pick<AgentDefinition, 'id' | 'revision'>) {
    if (!conversationId || !mounted.current || !focused.current || currentSource.current !== conversationId) return
    const session = sessionFor(conversationId)
    // Retire replaced buttons, but keep input + Start in one event batch reading the latest draft.
    if (session.command || committedStartView.current !== startView) return
    const input = { conversationId, agentId: session.draft.agentId, agentRevision: agent.revision,
      text: session.draft.text, taskKind: session.draft.taskKind, background: session.draft.background,
      ...(session.draft.document ? { document: session.draft.document } : {}),
      ...(session.draft.analysisOnly !== undefined ? { analysisOnly: session.draft.analysisOnly } : {}) }
    if (!input.agentId || input.agentId !== agent.id || !input.text.trim()) return
    const token = Symbol(conversationId)
    session.command = token; session.commandKind = 'start'; session.error = undefined; notify()
    try {
      const run = await runtime.start(input)
      if (!mounted.current || sessions.current.get(conversationId) !== session || session.command !== token) return
      session.draft = { ...session.draft, text: '', document: undefined, background: false }
      session.preserveRetryAgent = false
      session.startedRunId = run.id
      session.scheduledPlanId = undefined
      if (focused.current && currentSource.current === conversationId) { pendingNotice.current?.abort(); onOpenRun(run.id) }
    } catch (error) {
      if (mounted.current && sessions.current.get(conversationId) === session && session.command === token) {
        session.preserveRetryAgent = true
        session.error = error instanceof Error ? sanitizeTraceDisplayText(error.message, 400) : ''
      }
    } finally {
      if (mounted.current && sessions.current.get(conversationId) === session && session.command === token) {
        session.command = undefined
        session.commandKind = undefined
        if (![...sessions.current.values()].some(session => !!session.command)) pendingNotice.current?.abort()
        notify()
      }
    }
  }
  async function submitSchedule(plans: AgentTaskSchedulePort, session: LaunchSession, sourceId: string, intent: ScheduleIntent,
    action: 'create' | 'findCreated'): Promise<AgentTaskExecutionPlan | undefined> {
    const token = Symbol(sourceId)
    intent.outcome = undefined
    session.command = token; session.commandKind = 'schedule'; session.error = undefined; notify()
    try {
      const saved = await plans[action](intent.input)
      if (!mounted.current || sessions.current.get(sourceId) !== session || session.command !== token) return
      if (!saved) {
        // Keep the ID for an explicit resubmission, but never turn a check
        // into a first write when the original transaction rolled back.
        session.scheduleIntent = { ...intent, outcome: 'not-found' }
        return
      }
      session.draft = { ...session.draft, text: '', background: false }
      session.preserveRetryAgent = false
      session.startedRunId = undefined
      session.scheduledPlanId = saved.id
      session.scheduleIntent = undefined
      return saved
    } catch (error) {
      if (mounted.current && sessions.current.get(sourceId) === session && session.command === token) {
        session.preserveRetryAgent = true
        if (error instanceof AgentTaskExecutionPlanRetiredError) {
          // A confirmed removal ends this intent. Retain the draft, but never
          // allocate a replacement identity or submit it as part of a check.
          session.scheduleIntent = { ...intent, outcome: 'retired' }
        } else session.error = error instanceof Error ? sanitizeTraceDisplayText(error.message, 400) : ''
      }
    } finally {
      if (mounted.current && sessions.current.get(sourceId) === session && session.command === token) {
        session.command = undefined
        session.commandKind = undefined
        if (![...sessions.current.values()].some(session => !!session.command)) pendingNotice.current?.abort()
        notify()
      }
    }
  }
  async function schedule(plans: AgentTaskSchedulePort, agent: AgentDefinition, timing: AgentTaskScheduleTiming): Promise<AgentTaskExecutionPlan | undefined> {
    if (!conversationId || !mounted.current || !focused.current || currentSource.current !== conversationId) return
    const session = sessionFor(conversationId)
    if (session.command || session.draft !== draft || draft.document || draft.analysisOnly || !draft.agentId || agent.id !== draft.agentId || !draft.text.trim()) return
    // A delayed Create press must not submit again while the original reply is unresolved.
    if (session.scheduleIntent !== intent || (unchanged && !intent.outcome)) return
    try {
      const captured = { conversationId, agentId: agent.id, agentRevision: agent.revision,
        agentDefinitionDigest: agentDefinitionDigest(agent), text: session.draft.text, ...timing }
      const fingerprint = JSON.stringify(captured)
      if (session.scheduleIntent?.outcome === 'retired' || session.scheduleIntent?.fingerprint !== fingerprint) {
        session.scheduleIntent = { fingerprint, draftFingerprint: scheduleDraftFingerprint(session.draft),
          input: { id: plans.newPlanId(), ...captured } }
      }
    } catch (error) {
      session.preserveRetryAgent = true
      session.error = error instanceof Error ? sanitizeTraceDisplayText(error.message, 400) : ''
      notify()
      return
    }
    return submitSchedule(plans, session, conversationId, session.scheduleIntent, 'create')
  }
  async function retrySchedule(plans: AgentTaskSchedulePort): Promise<AgentTaskExecutionPlan | undefined> {
    if (!conversationId || !mounted.current || !focused.current || currentSource.current !== conversationId) return
    const session = sessions.current.get(conversationId), intent = session?.scheduleIntent
    if (!session || session.command || !intent || intent.outcome || intent.draftFingerprint !== scheduleDraftFingerprint(session.draft)) return
    return submitSchedule(plans, session, conversationId, intent, 'findCreated')
  }
  const intent = current?.scheduleIntent
  const unchanged = !!intent && intent.draftFingerprint === scheduleDraftFingerprint(draft)
  const loadPlan = useCallback((text: string): boolean => {
    if (!conversationId || !mounted.current || !focused.current || currentSource.current !== conversationId) return false
    const session = sessionFor(conversationId)
    if (session.command || session.draft.text !== '' || session.draft.document) return false
    change({ text })
    return true
  }, [conversationId, change])
  const pickDocument = () => {
    if (conversationId && focused.current && !busy) setPicker({ source: conversationId })
  }
  const documentPicker = picker && picker.source === conversationId && !busy ? {
    onClose() { setPicker(undefined) },
    onSelectRevision(document: AgentTaskDocument) {
      if (!mounted.current || !focused.current || currentSource.current !== picker.source) return
      setPicker(undefined); change({ document })
    },
  } : undefined
  return { draft, busy, error: current?.error, startedRunId: current?.startedRunId,
    startingBusy: busy && current?.commandKind === 'start', schedulingBusy: busy && current?.commandKind === 'schedule',
    scheduledPlanId: current?.scheduledPlanId,
    scheduleUnconfirmed: !!intent && !intent.outcome && !busy,
    scheduleNotSaved: unchanged && intent.outcome === 'not-found' && !busy,
    scheduleRetired: unchanged && intent.outcome === 'retired' && !busy,
    scheduleRetryable: unchanged && !intent.outcome,
    change, loadPlan, pickDocument, documentPicker, acceptAgents, refresh, start, schedule, retrySchedule }
}
