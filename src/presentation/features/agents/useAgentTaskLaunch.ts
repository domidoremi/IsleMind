import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import { useFocusEffect, useNavigation } from 'expo-router'
import { usePreventRemove, type NavigationAction } from 'expo-router/react-navigation'
import { BackHandler, Platform } from 'react-native'
import { useTranslation } from 'react-i18next'
import { sanitizeTraceDisplayText } from '@/core'
import { useAppUpdateBlocker } from '@/hooks/useAppUpdateBlocker'
import { useBrowserLeaveGuard, type StageBrowserApproval } from '@/presentation/app-shell/useBrowserLeaveGuard'
import { useIsleDialog } from '@/components/ui/isle'
import type { AgentTaskPort } from './agentTaskPort'

type LaunchDraft = { agentId: string; text: string; taskKind: 'chat' | 'research' | 'artifact'; background: boolean }
type LaunchSession = { draft: LaunchDraft; command?: symbol; error?: string; preserveRetryAgent?: boolean; startedRunId?: string }
const emptyDraft = (): LaunchDraft => ({ agentId: '', text: '', taskKind: 'chat', background: false })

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
  const [, render] = useState(0)
  useEffect(() => {
    mounted.current = true; const controller = new AbortController(); lifetime.current = controller
    return () => { mounted.current = false; controller.abort(); confirmation.current?.abort(); pendingNotice.current?.abort(); sessions.current.clear() }
  }, [])
  useFocusEffect(useCallback(() => {
    confirmation.current?.abort(); confirming.current = false; focused.current = true
    return () => {
      focused.current = false; confirmation.current?.abort(); confirming.current = false; pendingNotice.current?.abort()
    }
  }, []))
  const current = conversationId ? sessions.current.get(conversationId) : undefined
  const draft = current?.draft ?? emptyDraft()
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
    session.draft = { ...session.draft, ...patch }; session.error = undefined
    if (!session.draft.text.trim()) session.preserveRetryAgent = false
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
  const hasUnsavedWork = () => [...sessions.current.values()].some(session => !!session.command || !!session.draft.text.trim())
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
    if (![...sessions.current.values()].some(session => !!session.draft.text.trim())) { stageApproval?.(isCurrent); action(); return }
    confirming.current = true
    try {
      const accepted = await dialog.confirm({ title: t('taskExperience.discardLaunchTitle'), message: t('taskExperience.discardLaunchMessage'),
        confirmLabel: t('taskExperience.discardLaunch'), cancelLabel: t('settingsWorkspace.keepEditing'), tone: 'danger', signal: controller.signal }).catch(() => false)
      if (!accepted || !isCurrent()) return
      if (stageApproval) stageApproval(isCurrent)
      else {
        for (const session of sessions.current.values()) {
          session.draft = { ...session.draft, text: '', background: false }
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
  async function start() {
    if (!conversationId || !mounted.current) return
    const session = sessionFor(conversationId), input = { conversationId, ...session.draft }
    if (session.command || !input.agentId || !input.text.trim()) return
    const token = Symbol(conversationId)
    session.command = token; session.error = undefined; notify()
    try {
      const run = await runtime.start(input)
      if (!mounted.current || sessions.current.get(conversationId) !== session || session.command !== token) return
      session.draft = { ...session.draft, text: '', background: false }
      session.preserveRetryAgent = false
      session.startedRunId = run.id
      if (focused.current && currentSource.current === conversationId) { pendingNotice.current?.abort(); onOpenRun(run.id) }
    } catch (error) {
      if (mounted.current && sessions.current.get(conversationId) === session && session.command === token) {
        session.preserveRetryAgent = true
        session.error = error instanceof Error ? sanitizeTraceDisplayText(error.message, 400) : ''
      }
    } finally {
      if (mounted.current && sessions.current.get(conversationId) === session && session.command === token) {
        session.command = undefined
        if (![...sessions.current.values()].some(session => !!session.command)) pendingNotice.current?.abort()
        notify()
      }
    }
  }
  return { draft, busy, error: current?.error, startedRunId: current?.startedRunId, change, acceptAgents, refresh, start }
}
