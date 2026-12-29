import { AppLoadingIndicator } from '@/components/ui/AppLoadingIndicator'
import { useEffect, useRef, useState } from 'react'
import { StyleSheet, View } from 'react-native'
import { router, useIsFocused } from 'expo-router'
import { useTranslation } from 'react-i18next'
import {
  CONVERSATION_CONTEXT_POLICY_BUSY, CONVERSATION_CONTEXT_POLICY_CONFLICT,
  CONVERSATION_CONTEXT_POLICY_SCHEMA, conversationContextPolicyRevision, normalizeConversationContextPolicy,
  projectConversationContextSummary, type ConversationContextSummary,
} from '@/modules/conversations'
import { previewContextCompactionThreshold } from '@/modules/assistant-runtime'
import { resolveProviderRemoteCompactThreshold } from '@/modules/providers'
import { loadContextCapacity } from '@/bootstrap/contextCapacityRuntime'
import { loadConversationContextSummary, saveConversationContextPolicy } from '@/bootstrap/conversationContextPolicyRuntime'
import { ContextCapacityContent } from '@/components/chat/ContextCapacitySheet'
import { useRecordedContextCapacity } from '@/components/chat/useRecordedContextCapacity'
import { Text, TextInput } from '@/components/ui/AppText'
import { IsleButton } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { encodeConversationRouteParam } from '@/presentation/app-shell/conversationDeepLink'
import { usageDateTime } from '@/presentation/features/settings/usageExecutionPresentation'
import { useChatStore } from '@/store/chatStore'
import { useSettingsStore } from '@/store/settingsStore'
import { useSettingsDraft, useSettingsLeave, useSettingsLifetime } from './SettingsEditBoundary'

type Draft = { inherit: boolean; text: string }
type Base = Draft & { revision: string }
type EditorState = { draft: Draft; base?: Base }
const isEditorDirty = ({ draft, base }: EditorState) => !!base && (draft.inherit !== base.inherit || (!draft.inherit && draft.text !== base.text))
type Preview = { editor: EditorState; revision: string; globalThreshold: number }
type EditorSession = Readonly<{ conversationId: string }>
type SaveAttempt = { session: EditorSession }

export function ConversationContextWorkspace({
  conversationId, onOpenGlobal, loadCapacity = loadContextCapacity, loadTarget = loadConversationContextSummary,
  savePolicy = saveConversationContextPolicy,
}: {
  conversationId: string
  onOpenGlobal: () => void
  loadCapacity?: typeof loadContextCapacity
  loadTarget?: typeof loadConversationContextSummary
  savePolicy?: typeof saveConversationContextPolicy
}) {
  const { t, i18n } = useTranslation()
  const { colors } = useAppTheme()
  const typography = colors.design!.semantic.typography
  const settings = useSettingsStore(state => state.settings)
  const liveConversation = useChatStore(state => state.conversations.find(item => item.id === conversationId))
  const leave = useSettingsLeave()
  const lifetime = useSettingsLifetime()
  const editorSession = useRef<EditorSession>({ conversationId })
  if (editorSession.current.conversationId !== conversationId) editorSession.current = { conversationId }
  const renderedSession = editorSession.current
  const [loadedConversation, setLoadedConversation] = useState<ConversationContextSummary>()
  const conversation = liveConversation ?? (loadedConversation?.id === conversationId ? loadedConversation : undefined)
  const [state, setState] = useState<'loading' | 'ready' | 'missing' | 'error'>('loading')
  const [refresh, setRefresh] = useState(0)
  const focused = useIsFocused()
  const [capacity, refreshCapacity] = useRecordedContextCapacity(focused ? conversationId : undefined, loadCapacity, refresh)
  const [editor, setEditor] = useState<EditorState>({ draft: { inherit: true, text: '' } })
  const latestEditor = useRef(editor)
  const { draft, base } = editor
  const [preview, setPreview] = useState<Preview>()
  const latestPreview = useRef<Preview | undefined>(undefined)
  const [saveAttempt, setSaveAttempt] = useState<SaveAttempt>()
  const saving = saveAttempt?.session === renderedSession
  const saveLock = useRef<SaveAttempt | undefined>(undefined)
  const [feedback, setFeedback] = useState<{ error: boolean; text: string }>()
  const globalThreshold = resolveProviderRemoteCompactThreshold(settings.remoteCompactThreshold)
  const currentOverride = normalizeConversationContextPolicy(conversation?.contextPolicyOverride)
  const effectiveThreshold = currentOverride?.remoteCompactThreshold ?? globalThreshold
  const revision = conversation ? conversationContextPolicyRevision(conversation) : ''
  const latestContext = useRef({ conversation, currentOverride, globalThreshold, revision })
  latestContext.current = { conversation, currentOverride, globalThreshold, revision }
  const dirty = isEditorDirty(editor)
  const conflict = !!base && revision !== base.revision
  const draftThreshold = readDraftThreshold(editor)
  const previewCurrent = isPreviewCurrent(preview, editor)
  const projected = previewCurrent && draftThreshold !== undefined && capacity.kind === 'ready'
    ? previewContextCompactionThreshold(capacity.view, draftThreshold) : undefined

  function isCurrentSession(signal = lifetime.current?.signal) {
    return !signal?.aborted && editorSession.current === renderedSession
  }
  function updateEditor(next: EditorState) {
    latestEditor.current = next
    setEditor(next)
  }
  function updatePreview(next?: Preview) {
    latestPreview.current = next
    setPreview(next)
  }
  function readDraftThreshold(current: EditorState) {
    const context = latestContext.current
    return current.draft.inherit ? context.globalThreshold
      : !isEditorDirty(current) && context.currentOverride ? context.currentOverride.remoteCompactThreshold : parseThreshold(current.draft.text)
  }
  function isPreviewCurrent(value: Preview | undefined, current: EditorState) {
    const context = latestContext.current
    return value?.editor === current && value.revision === context.revision
      && (!current.draft.inherit || value.globalThreshold === context.globalThreshold)
  }
  function readBase(source: ConversationContextSummary): Base {
    const override = normalizeConversationContextPolicy(source.contextPolicyOverride)
    return {
      inherit: !override,
      text: String(thresholdPercent(override?.remoteCompactThreshold ?? latestContext.current.globalThreshold)),
      revision: conversationContextPolicyRevision(source),
    }
  }
  function editDraft(next: Draft) {
    updateEditor({ ...latestEditor.current, draft: next })
    updatePreview()
    setFeedback(undefined)
  }
  function resetEditor(source = latestContext.current.conversation) {
    if (!source) return
    const next = readBase(source)
    updateEditor({ draft: { inherit: next.inherit, text: next.text }, base: next })
    updatePreview()
    setFeedback(undefined)
  }
  useSettingsDraft(dirty, saving, () => resetEditor(), editor, () => latestEditor.current,
    () => isEditorDirty(latestEditor.current), () => saveLock.current?.session === renderedSession)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setState('loading')
    void loadTarget(conversationId, signal).then(target => {
      if (signal.aborted) return
      setLoadedConversation(target)
      if (!target) { setState('missing'); return }
      resetEditor(target)
      setState('ready')
    }, () => { if (!signal.aborted) setState('error') })
    return () => controller.abort()
  }, [conversationId, loadTarget, refresh])

  function previewDraft() {
    if (!isCurrentSession() || saveLock.current?.session === renderedSession) return
    const current = latestEditor.current
    const context = latestContext.current
    if (readDraftThreshold(current) === undefined) { setFeedback({ error: true, text: t('usage.contextInvalid') }); return }
    if (current.base && current.base.revision !== context.revision) { setFeedback({ error: true, text: t('usage.contextConflict') }); return }
    setFeedback(undefined)
    updatePreview({ editor: current, revision: context.revision, globalThreshold: context.globalThreshold })
  }

  async function save() {
    const signal = lifetime.current?.signal
    if (!isCurrentSession(signal)) return
    const current = latestEditor.current
    const threshold = readDraftThreshold(current)
    if (saveLock.current?.session === renderedSession || !current.base || !isEditorDirty(current)
      || !isPreviewCurrent(latestPreview.current, current) || current.base.revision !== latestContext.current.revision || threshold === undefined) return
    const attempt = { session: renderedSession }
    saveLock.current = attempt
    setSaveAttempt(attempt)
    setFeedback(undefined)
    try {
      const result = await savePolicy(conversationId, current.draft.inherit ? undefined : {
        schema: CONVERSATION_CONTEXT_POLICY_SCHEMA, remoteCompactThreshold: threshold,
      }, current.base.revision)
      if (!isCurrentSession(signal)) return
      setLoadedConversation(projectConversationContextSummary(result.conversation))
      if (latestEditor.current !== current) {
        updateEditor({ ...latestEditor.current, base: readBase(result.conversation) })
        updatePreview()
        setFeedback(undefined)
        return
      }
      resetEditor(result.conversation)
      setFeedback({ error: false, text: t(result.persisted ? 'usage.contextSaved' : 'usage.contextDraftSaved') })
    } catch (error) {
      if (!isCurrentSession(signal) || latestEditor.current !== current) return
      setFeedback({ error: true, text: t(error instanceof Error && error.message === CONVERSATION_CONTEXT_POLICY_CONFLICT
        ? 'usage.contextConflict' : error instanceof Error && error.message === CONVERSATION_CONTEXT_POLICY_BUSY
          ? 'usage.contextBusy' : 'usage.contextSaveFailed') })
    } finally {
      if (saveLock.current === attempt) {
        saveLock.current = undefined
        if (isCurrentSession(signal)) setSaveAttempt(undefined)
      }
    }
  }

  if (state === 'loading') return <View style={styles.placeholder}><AppLoadingIndicator color={colors.textSecondary} /><Text>{t('common.loading')}</Text></View>
  if (state !== 'ready' || !conversation) return <View testID="context-conversation-unavailable" style={styles.section}>
    <Text accessibilityRole="header" style={[typography.title, { color: colors.text }]}>{t('usage.unavailableConversation')}</Text>
    <Text style={[typography.body, { color: colors.textSecondary }]}>{t(state === 'error' ? 'usage.loadFailed' : 'usage.contextNoConversation')}</Text>
    {state === 'error' ? <IsleButton label={t('common.retry')} onPress={() => setRefresh(value => value + 1)} /> : null}
    <IsleButton label={t('usage.contextGlobalSettings')} onPress={onOpenGlobal} />
  </View>

  return <View testID="conversation-context-workspace" style={styles.workspace}>
    <View style={styles.section}>
      <Text accessibilityRole="header" style={[typography.headline, { color: colors.text }]}>{conversation.title}</Text>
      <Text style={[typography.body, { color: colors.textSecondary }]}>{t('usage.contextScopeHint')}</Text>
      <ContextCapacityContent state={capacity} conversationId={conversationId} />
      {capacity.kind === 'unreadable' ? <View style={styles.actions}>
        <IsleButton label={t('common.retry')} onPress={refreshCapacity} />
      </View> : null}
      {capacity.kind === 'ready' ? <Text style={[typography.body, { color: colors.textSecondary }]}>
        {t('usage.contextRecordedAt', { time: usageDateTime(capacity.view.capturedAt, i18n.language) })}
      </Text> : null}
      {capacity.kind === 'ready' && capacity.view.contextPolicy ? <Text testID="context-captured-policy" style={[typography.body, { color: colors.textSecondary }]}>
        {t('usage.contextCapturedPolicy', {
          ratio: thresholdPercent(capacity.view.contextPolicy.threshold),
          mode: t(`usage.contextMode.${capacity.view.contextPolicy.mode}`),
          strategy: capacity.view.contextPolicy.strategy,
        })}
      </Text> : null}
    </View>
    <View style={[styles.section, { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.ui.section.divider }]}>
      <Text accessibilityRole="header" style={[typography.title, { color: colors.text }]}>{t('usage.contextSettings')}</Text>
      <Text testID="context-effective-policy" style={[typography.body, { color: colors.text }]}>
        {t('usage.contextEffectivePolicy', { ratio: thresholdPercent(effectiveThreshold), source: t(currentOverride ? 'usage.contextConversationOverride' : 'usage.contextInherited') })}
      </Text>
      <Text style={[typography.body, { color: colors.textSecondary }]}>
        {t('usage.contextGlobalPolicy', { ratio: thresholdPercent(globalThreshold), mode: t(`usage.contextMode.${settings.remoteCompactMode ?? 'auto'}`) })}
      </Text>
      <Text style={[typography.body, { color: colors.textSecondary }]}>{t('usage.contextTrialHint')}</Text>
      <Text style={[typography.label, { color: colors.text }]}>{t('usage.contextThreshold')}</Text>
      <TextInput testID="context-threshold-input" accessibilityLabel={t('usage.contextThreshold')} keyboardType="decimal-pad"
        value={draft.text} editable={!saving} onChangeText={text => editDraft({ inherit: false, text })}
        style={[typography.body, styles.input, { color: colors.text, backgroundColor: colors.ui.semantic.surface.muted, borderColor: colors.ui.semantic.chrome.border }]} />
      <Text style={[typography.body, { color: colors.textSecondary }]}>{t(draft.inherit ? 'usage.contextInherited' : 'usage.contextConversationOverride')}</Text>
      <View style={styles.actions}>
        <IsleButton label={t('usage.contextPreview')} disabled={saving || conflict} onPress={previewDraft} />
        <IsleButton label={t('usage.contextRestore')} disabled={saving}
          onPress={() => editDraft({ inherit: true, text: String(thresholdPercent(globalThreshold)) })} />
      </View>
      {conflict ? <View style={{ gap: 10 }}>
        <Text accessibilityRole="alert" style={[typography.body, { color: colors.ui.tone.warning.foreground }]}>{t('usage.contextConflict')}</Text>
        <IsleButton label={t('settingsWorkspace.reload')} disabled={saving} onPress={() => resetEditor()} />
      </View> : null}
      {previewCurrent ? <View testID="context-policy-preview" style={[styles.preview, { backgroundColor: colors.ui.semantic.surface.muted }]}>
        <Text style={[typography.body, { color: colors.text }]}>{t('usage.contextPreviewHint', { ratio: thresholdPercent(draftThreshold!) })}</Text>
        <Text style={[typography.body, { color: colors.textSecondary }]}>{t('usage.contextPreviewBudgetHint')}</Text>
        <Text style={[typography.body, { color: colors.textSecondary }]}>{projected ? t('usage.contextTriggerPreview', {
          threshold: projected.thresholdTokens.toLocaleString(i18n.language), used: projected.estimatedMessageTokens.toLocaleString(i18n.language),
          reached: t(projected.reached ? 'usage.contextPointReached' : 'usage.contextPointNotReached'),
        }) : t('usage.contextPreviewUnmeasured')}</Text>
      </View> : null}
      <Text style={[typography.body, { color: colors.textSecondary }]}>{t('usage.contextSampleUnavailable')}</Text>
      {feedback ? <Text accessibilityRole={feedback.error ? 'alert' : undefined} accessibilityLiveRegion="polite"
        testID="context-policy-feedback" style={[typography.body, { color: feedback.error ? colors.ui.tone.warning.foreground : colors.text }]}>{feedback.text}</Text> : null}
      <View style={styles.actions}>
        <IsleButton testID="context-policy-apply" label={t(saving ? 'common.saving' : 'usage.contextApply')} busy={saving}
          disabled={saving || !dirty || !previewCurrent || conflict} onPress={() => void save()} />
        <IsleButton label={t('usage.contextGlobalSettings')} disabled={saving} onPress={onOpenGlobal} />
        <IsleButton label={t('usage.openConversation')} disabled={saving}
          onPress={() => { void leave(() => router.push({ pathname: '/chat/[id]', params: {
            id: encodeConversationRouteParam(conversationId), returnTo: 'settings',
          } })) }} />
      </View>
    </View>
  </View>
}

function thresholdPercent(ratio: number): number {
  return Number((ratio * 100).toFixed(4))
}

function parseThreshold(text: string): number | undefined {
  if (!/^\d{1,3}(?:\.\d{1,4})?$/u.test(text.trim())) return undefined
  const value = Number(text) / 100
  return Number.isFinite(value) && value >= 0.1 && value <= 2 ? value : undefined
}

const styles = StyleSheet.create({
  workspace: { width: '100%', minWidth: 0, maxWidth: 900, alignSelf: 'center', gap: 20 },
  section: { minWidth: 0, paddingVertical: 16, gap: 14 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  input: { minHeight: 48, borderWidth: StyleSheet.hairlineWidth, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, maxWidth: 240 },
  preview: { padding: 16, borderRadius: 8, gap: 10 },
  placeholder: { minHeight: 160, gap: 12, alignItems: 'center', justifyContent: 'center' },
})
