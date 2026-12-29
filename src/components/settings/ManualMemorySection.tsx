import { useRef, useState } from 'react'
import { View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { createManualMemoryDraft, type ManualMemoryDraft } from '@/bootstrap/manualMemory'
import { Text } from '@/components/ui/AppText'
import { IsleButton, IsleField, IslePressable, useIsleDialog } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useSettingsDraft, useSettingsLifetime } from './SettingsEditBoundary'

type Draft = { text: string; intent?: ManualMemoryDraft }

export function ManualMemorySection({ blocked, onSave }: {
  blocked: boolean
  onSave: (draft: ManualMemoryDraft) => Promise<boolean>
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const dialog = useIsleDialog()
  const lifetime = useSettingsLifetime()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<Draft>({ text: '' })
  const current = useRef(draft)
  const saving = useRef(false)
  const [busy, setBusy] = useState(false)
  function change(text: string) {
    if (saving.current) return
    const next = { text }
    current.current = next
    setDraft(next)
  }
  function discard() { change(''); setOpen(false) }
  const requestDiscard = useSettingsDraft(draft.text.length > 0, busy, discard, draft,
    () => current.current, () => current.current.text.length > 0)
  async function save() {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || blocked || saving.current || current.current !== draft || !draft.text.trim()) return
    saving.current = true
    setBusy(true)
    try {
      draft.intent ??= createManualMemoryDraft(draft.text.trim())
      const saved = await onSave(draft.intent)
      if (!signal.aborted && saved) {
        const empty = { text: '' }
        current.current = empty
        setDraft(empty)
        setOpen(false)
      }
    } catch {
      if (!signal.aborted) dialog.toast({ title: t('settingsSubsystem.operationFailed'), tone: 'amber' })
    } finally {
      saving.current = false
      if (!signal.aborted) setBusy(false)
    }
  }
  return <WorkspaceSurface role="support" style={{ marginTop: 16, gap: 12 }}>
    <IslePressable accessibilityRole="button" accessibilityLabel={t('contextPanel.addMemory')}
      accessibilityState={{ expanded: open, disabled: busy }} disabled={busy}
      onPress={() => { if (open) void requestDiscard(() => setOpen(false)); else setOpen(true) }}
      style={{ minHeight: 44, justifyContent: 'center' }}>
      <Text style={[colors.design!.semantic.typography.label, { color: colors.ui.icon.accentForeground }]}>{t('contextPanel.addMemory')}</Text>
    </IslePressable>
    {open ? <>
      <Text style={[colors.design!.semantic.typography.body, { color: colors.textSecondary }]}>{t('contextPanel.manualMemoryHint')}</Text>
      <IsleField label={t('contextPanel.manualMemoryContent')} inputProps={{
        value: draft.text, onChangeText: change, multiline: true, maxLength: 4000, editable: !busy,
        placeholder: t('contextPanel.manualMemoryPlaceholder'),
        style: { minHeight: 120, maxHeight: 280, textAlignVertical: 'top' },
      }} />
      <View style={{ gap: 8 }}>
        <IsleButton label={t('contextPanel.saveManualMemory')} disabled={blocked || busy || !draft.text.trim()}
          accessibilityState={{ busy }} onPress={() => void save()} />
        <IslePressable accessibilityRole="button" accessibilityLabel={t('common.cancel')} disabled={busy}
          onPress={() => void requestDiscard(() => setOpen(false))} style={{ minHeight: 44, justifyContent: 'center', alignItems: 'center' }}>
          <Text style={[colors.design!.semantic.typography.label, { color: colors.textSecondary }]}>{t('common.cancel')}</Text>
        </IslePressable>
      </View>
    </> : null}
  </WorkspaceSurface>
}
