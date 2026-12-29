import { useCallback, useRef, useState } from 'react'
import { AppState, View } from 'react-native'
import { useFocusEffect } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton, IsleInput, IsleSelect } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import {
  TASK_PLAN_REPEATS, TaskPlansFullError, formatTaskPlanTime, parseTaskPlanTime,
  type AgentTaskPlan, type AgentTaskPlansPort, type TaskPlanRepeat,
} from '@/modules/tasks'
import { AgentSection } from './AgentSection'
import { agentRunDateLabel } from './agentRunPresentation'

const MISSED_AFTER = 60_000

/** One timer for the next visible status change. No notifications or background work. */
function useVisiblePlans(plans: AgentTaskPlansPort, conversationId: string) {
  const [items, setItems] = useState<readonly AgentTaskPlan[]>([])
  const [now, setNow] = useState(Date.now)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const active = useRef(false)
  useFocusEffect(useCallback(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let generation = 0
    function refresh() {
      const attempt = ++generation
      clearTimeout(timer)
      if (!active.current) return
      void plans.list(conversationId).then(rows => {
        if (attempt !== generation) return
        setItems(rows)
        setFailed(false)
        function tick() {
          const time = Date.now()
          setNow(time)
          const next = rows.flatMap(row => [row.dueAt, row.dueAt + MISSED_AFTER]).filter(at => at > time)
          if (next.length) timer = setTimeout(tick, Math.min(Math.min(...next) - time, 2_147_483_647))
        }
        tick()
      }, () => {
        if (attempt !== generation) return
        setItems([])
        setFailed(true)
      })
    }
    active.current = !AppState.currentState || AppState.currentState === 'active'
    const unsubscribe = plans.subscribe(refresh)
    const subscription = AppState.addEventListener('change', state => {
      active.current = state === 'active'
      refresh()
    })
    refresh()
    return () => {
      active.current = false
      generation++
      clearTimeout(timer)
      subscription.remove()
      unsubscribe()
    }
  }, [plans, conversationId, revision]))
  return { items, now, active, failed, retry: () => setRevision(value => value + 1) }
}

export function AgentTaskPlans({ plans, conversationId, text, hasDocument, disabled, onLoad }: {
  plans: AgentTaskPlansPort; conversationId: string; text: string; hasDocument?: boolean; disabled: boolean; onLoad(text: string): boolean
}) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const { items, now, failed, retry, active } = useVisiblePlans(plans, conversationId)
  const [when, setWhen] = useState(() => formatTaskPlanTime(Date.now() + 3_600_000))
  const [repeat, setRepeat] = useState<TaskPlanRepeat>('once')
  const [message, setMessage] = useState('')
  const [saving, setSaving] = useState(false)
  const pending = useRef(false)
  const busy = disabled || saving
  const typography = colors.design!.semantic.typography
  const body = [typography.body, { color: colors.textSecondary }]
  const status = (item: AgentTaskPlan) => {
    const time = agentRunDateLabel(item.dueAt, i18n?.resolvedLanguage ?? i18n?.language)
    return t(item.dueAt > now ? 'taskPlans.next' : item.dueAt + MISSED_AFTER > now ? 'taskPlans.due' : 'taskPlans.missed', { time })
  }
  async function change(action: 'save' | 'cancel' | 'load', plan?: AgentTaskPlan) {
    if (disabled || pending.current || !active.current) return
    pending.current = true
    setSaving(true)
    setMessage('')
    let loaded = false
    try {
      if (!plan) {
        const dueAt = parseTaskPlanTime(when)
        if (!text.trim()) return
        if (!dueAt || dueAt <= Date.now()) { setMessage('taskPlans.invalidTime'); return }
        await plans.save({ conversationId, text, repeat, dueAt })
        setMessage('taskPlans.saved')
      } else if (action === 'cancel') {
        await plans.cancel(plan)
      } else if (!text && !hasDocument && plan.conversationId === conversationId) {
        await plans.load(plan, value => {
          loaded = active.current && onLoad(value)
          return loaded
        })
      }
    } catch (error) {
      setMessage(loaded ? 'taskPlans.updateFailed' : error instanceof TaskPlansFullError ? 'taskPlans.full' : 'taskPlans.changeFailed')
      retry()
    } finally {
      pending.current = false
      setSaving(false)
    }
  }
  return <AgentSection testID="task-plans" title={t('taskPlans.title')}
    summary={failed ? t('taskPlans.readFailed') : items.length ? status(items[0]) : t('taskPlans.summary')}>
    <Text style={body}>{t('taskPlans.scope')}</Text>
    {failed ? <View style={{ gap: 8 }}>
      <Text accessibilityRole="alert" style={body}>{t('taskPlans.readFailed')}</Text>
      <IsleButton compact label={t('common.retry')} onPress={retry} />
    </View> : <>
      <Text style={body}>{t('taskPlans.time')}</Text>
      <IsleInput testID="task-plan-time" accessibilityLabel={t('taskPlans.time')} value={when} maxLength={16} editable={!busy}
        placeholder="YYYY-MM-DD HH:mm" onChangeText={value => { setWhen(value); setMessage('') }} />
      <IsleSelect testID="task-plan-repeat" accessibilityLabel={t('taskPlans.frequency')} disabled={busy} value={repeat}
        options={TASK_PLAN_REPEATS.map(value => ({ value, label: t('taskPlans.' + value) }))}
        onChange={value => { setRepeat(value as TaskPlanRepeat); setMessage('') }} />
      <IsleButton compact testID="task-plan-save" label={t('taskPlans.save')} disabled={busy || !text.trim()} onPress={() => void change('save')} />
      {message ? <Text accessibilityLiveRegion="polite" style={body}>{t(message)}</Text> : null}
      {(text || hasDocument) && items.some(item => item.dueAt <= now) ? <Text style={body}>{t('taskPlans.clearDraft')}</Text> : null}
      {items.map(item => <View key={item.id} style={{ gap: 6 }}>
        <Text accessibilityLiveRegion="polite" style={[typography.label, { color: item.dueAt <= now ? colors.ui.tone.warning.foreground : colors.text }]}>
          {status(item)} · {t('taskPlans.' + item.repeat)}
        </Text>
        <Text style={body} numberOfLines={3}>{item.text}</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {item.dueAt <= now ? <IsleButton compact label={t('taskPlans.load')} disabled={busy || !!text || !!hasDocument} onPress={() => void change('load', item)} /> : null}
          <IsleButton compact label={t('taskPlans.cancel')} disabled={busy} onPress={() => void change('cancel', item)} />
        </View>
      </View>)}
    </>}
  </AgentSection>
}
