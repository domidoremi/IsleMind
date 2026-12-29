import { useCallback, useRef, useState } from 'react'
import { View } from 'react-native'
import { useFocusEffect } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { assertKnowledgeMemoryUnchanged, KnowledgeRepositoryConflictError, memoryCorrectionLimit, memoryCorrectionPreview, memoryCorrectionText, type KnowledgeMemoryRecord } from '@/modules/knowledge'
import { Text } from '@/components/ui/AppText'
import { IsleButton, IsleField, IslePressable, useIsleDialog } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useSettingsDraft, useSettingsLifetime } from './SettingsEditBoundary'

export function MemoryCorrectionSection({ memory, currentMemory, blocked, onSave, onClose }: {
  memory: KnowledgeMemoryRecord
  currentMemory: KnowledgeMemoryRecord | undefined
  blocked: boolean
  onSave: (memory: KnowledgeMemoryRecord, text: string, signal: AbortSignal) => Promise<boolean>
  onClose: () => void
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const dialog = useIsleDialog()
  const lifetime = useSettingsLifetime()
  const focused = useRef(false)
  useFocusEffect(useCallback(() => { focused.current = true; return () => { focused.current = false } }, []))
  const original = memoryCorrectionText(memory)
  const [draft, setDraft] = useState({ text: original })
  const current = useRef(draft)
  const saving = useRef(false)
  const [busy, setBusy] = useState(false)
  let changed = false
  try { assertKnowledgeMemoryUnchanged(currentMemory, memory) } catch (error) {
    if (!(error instanceof KnowledgeRepositoryConflictError)) throw error
    changed = true
  }
  const latest = useRef({ blocked, changed, onSave, onClose })
  latest.current = { blocked, changed, onSave, onClose }
  function change(text: string) {
    if (saving.current) return
    const next = { text }
    current.current = next
    setDraft(next)
  }
  const requestDiscard = useSettingsDraft(draft.text !== original, busy, () => change(original), draft,
    () => current.current, () => current.current.text !== original)
  const limit = memoryCorrectionLimit(memory)
  const valid = (text: string) => !!text.trim() && text.trim() !== original && text.length <= limit
  async function save() {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || !focused.current || latest.current.blocked || latest.current.changed || saving.current || current.current !== draft || !valid(draft.text)) return
    saving.current = true
    setBusy(true)
    try {
      if (await latest.current.onSave(memory, draft.text.trim(), signal) && !signal.aborted) {
        current.current = { text: original }
        latest.current.onClose()
      }
    } catch {
      if (!signal.aborted) dialog.toast({ title: t('settingsSubsystem.operationFailed'), tone: 'amber' })
    } finally {
      saving.current = false
      if (!signal.aborted) setBusy(false)
    }
  }
  return <WorkspaceSurface role="task" testID="memory-correction-editor" style={{ marginTop: 16, gap: 12 }}>
    <Text accessibilityRole="header" style={[colors.design!.semantic.typography.title, { color: colors.text }]}>{t('contextPanel.editMemory')}</Text>
    <Text style={[colors.design!.semantic.typography.body, { color: colors.textSecondary }]}>{t('contextPanel.memoryCorrectionHint', { count: limit })}</Text>
    {changed && !busy ? <Text accessibilityRole="alert" style={{ color: colors.ui.tone.warning.foreground }}>{t('contextPanel.memoryCorrectionChanged')}</Text> : null}
    {memory.subject && memory.key ? <Text selectable style={{ color: colors.textSecondary }}>{memory.subject} · {memory.key}</Text> : null}
    <IsleField label={t(memory.value === undefined ? 'contextPanel.memoryCorrectionText' : 'contextPanel.memoryCorrectionValue')} inputProps={{
      value: draft.text, onChangeText: change, multiline: true, maxLength: limit, editable: !busy, autoFocus: true,
      style: { minHeight: 120, maxHeight: 280, textAlignVertical: 'top' },
    }} />
    {memory.value === undefined ? null : <View style={{ gap: 4 }}>
      <Text style={{ color: colors.textSecondary }}>{t('contextPanel.memoryCorrectionPreview')}</Text>
      <Text selectable testID="memory-correction-preview" style={{ color: colors.text }}>{memoryCorrectionPreview(memory, draft.text)}</Text>
    </View>}
    <View style={{ gap: 8 }}>
      <IsleButton label={t('contextPanel.saveMemoryCorrection')} disabled={blocked || changed || busy || !valid(draft.text)}
        accessibilityState={{ busy }} onPress={() => void save()} />
      <IslePressable accessibilityRole="button" accessibilityLabel={t('common.cancel')} disabled={busy}
        onPress={() => void requestDiscard(() => latest.current.onClose())} style={{ minHeight: 44, justifyContent: 'center', alignItems: 'center' }}>
        <Text style={[colors.design!.semantic.typography.label, { color: colors.textSecondary }]}>{t('common.cancel')}</Text>
      </IslePressable>
    </View>
  </WorkspaceSurface>
}
