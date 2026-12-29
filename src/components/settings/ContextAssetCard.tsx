import { useCallback, useRef, useState, type ReactNode } from 'react'
import { View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { useFocusEffect } from 'expo-router'
import { Text } from '@/components/ui/AppText'
import { ISLE_MIN_TOUCH_TARGET, IslePressable, useIsleDialog } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { WorkspaceSurface } from '@/presentation/layout/WorkspaceSurface'
import { useSettingsLifetime } from './SettingsEditBoundary'
import { SettingsCapabilityActions } from './SettingsCapabilityCard'

const assetActionStyle = {
  minWidth: ISLE_MIN_TOUCH_TARGET,
  minHeight: ISLE_MIN_TOUCH_TARGET,
  justifyContent: 'center',
} as const

/** Confirmation belongs to the displayed record; the caller retains revision and write ownership. */
function useAssetConfirmation(action: () => Promise<void>, title: string, message: string, confirmLabel: string) {
  const { t } = useTranslation()
  const dialog = useIsleDialog()
  const lifetime = useSettingsLifetime()
  const confirmation = useRef<AbortController | undefined>(undefined)
  const focused = useRef(false)
  const lock = useRef(false)
  const [busy, setBusy] = useState(false)
  useFocusEffect(useCallback(() => {
    focused.current = true
    return () => {
      focused.current = false
      confirmation.current?.abort()
    }
  }, []))
  async function confirm() {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || !focused.current || lock.current) return
    const pending = new AbortController()
    confirmation.current = pending
    lock.current = true
    setBusy(true)
    try {
      const approved = await dialog.confirm({ title, message, confirmLabel, cancelLabel: t('common.cancel'), tone: 'danger', signal: pending.signal })
      if (!signal.aborted && !pending.signal.aborted && approved) {
        confirmation.current = undefined
        await action()
      }
    } catch {
      if (!signal.aborted && !pending.signal.aborted) dialog.toast({ title: t('settingsSubsystem.operationFailed'), tone: 'amber' })
    } finally {
      if (confirmation.current === pending) confirmation.current = undefined
      lock.current = false
      if (!signal.aborted) setBusy(false)
    }
  }
  return { busy, confirm }
}

export function ContextAssetList({ title, empty, emptyDetail, emptyVisible = false, disabled = false, children, onClear }: {
  title: string; empty: string; emptyDetail?: string; emptyVisible?: boolean; disabled?: boolean; children: ReactNode; onClear: () => Promise<void>
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const typography = colors.design!.semantic.typography
  const clearLabel = t('contextPanel.clearTitle', { title })
  const removal = useAssetConfirmation(onClear, clearLabel, t('contextPanel.clearConfirm'), t('contextPanel.clear'))
  const actionsDisabled = disabled || removal.busy
  if (emptyVisible) {
    return <WorkspaceSurface role="support" style={{ marginTop: 24, gap: 8 }}>
      <Text accessibilityRole="header" style={[typography.title, { color: colors.text }]}>{empty}</Text>
      {emptyDetail ? <Text style={[typography.body, { color: colors.textSecondary }]}>{emptyDetail}</Text> : null}
    </WorkspaceSurface>
  }
  return <View style={{ marginTop: 24, gap: 16 }}>
    <Text accessibilityRole="header" style={[typography.title, { color: colors.text }]}>{title}</Text>
    {children}
    <View style={{ borderTopWidth: 1, borderTopColor: colors.ui.section.divider, paddingTop: 12, gap: 4 }}>
      <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('contextExperience.clearScope')}</Text>
      <IslePressable accessibilityRole="button" accessibilityLabel={clearLabel}
        disabled={actionsDisabled} accessibilityState={{ busy: removal.busy, disabled: actionsDisabled }}
        onPress={() => void removal.confirm()} style={[assetActionStyle, { alignSelf: 'flex-start' }]}>
        <Text style={[typography.label, { color: colors.ui.tone.danger.foreground }]}>{clearLabel}</Text>
      </IslePressable>
    </View>
  </View>
}

export interface ContextAssetCardProps {
  title: string; description: string; statusLabel?: string; meta?: string; deleteName?: string; trailing?: string
  testID?: string; disabled?: boolean; onOpen?: () => void; onEdit?: () => void; onToggle?: () => Promise<void>; onDelete: () => Promise<void>
}

export function ContextAssetCard({ title, description, statusLabel, meta, deleteName, trailing, testID, disabled = false, onOpen, onEdit, onToggle, onDelete }: ContextAssetCardProps) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const typography = colors.design!.semantic.typography
  const [detailsOpen, setDetailsOpen] = useState(false)
  const removal = useAssetConfirmation(onDelete, t('contextPanel.deleteItemTitle'),
    t('contextPanel.deleteItemConfirm', { title: deleteName || title }), t('common.delete'))
  const actionsDisabled = disabled || removal.busy
  return <WorkspaceSurface role="task" testID={testID} style={{ gap: 12 }}>
    <Text accessibilityRole="header" style={[onOpen ? typography.title : typography.label, { color: onOpen ? colors.text : colors.textSecondary }]}>{title}</Text>
    <Text selectable style={[typography.body, { color: colors.text }]}>{description}</Text>
    {statusLabel ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{statusLabel}</Text> : null}
    {meta ? <>
      <IslePressable accessibilityRole="button" accessibilityLabel={t('contextExperience.sourceDetails')}
        accessibilityState={{ expanded: detailsOpen }} onPress={() => setDetailsOpen(value => !value)}
        style={[assetActionStyle, { alignSelf: 'flex-start' }]}>
        <Text style={[typography.caption, { color: colors.textSecondary }]}>{t('contextExperience.sourceDetails')} {detailsOpen ? '−' : '+'}</Text>
      </IslePressable>
      {detailsOpen ? <Text selectable style={[typography.caption, { color: colors.textSecondary }]}>{meta}</Text> : null}
    </> : null}
    <SettingsCapabilityActions primary={<>
      {onEdit ? <IslePressable accessibilityRole="button" accessibilityLabel={t('contextPanel.editMemory')}
        disabled={actionsDisabled} accessibilityState={{ disabled: actionsDisabled }}
        onPress={onEdit} style={{ minHeight: 44, justifyContent: 'center' }}>
        <Text style={[typography.label, { color: colors.ui.icon.accentForeground }]}>{t('contextPanel.editMemory')}</Text>
      </IslePressable> : null}
      {onOpen ? <IslePressable accessibilityRole="button" accessibilityLabel={t('contextExperience.readDocument', { title })}
        onPress={onOpen} style={assetActionStyle}>
        <Text style={[typography.label, { color: colors.ui.icon.accentForeground }]}>{t('contextExperience.read')}</Text>
      </IslePressable> : null}
      {trailing && onToggle ? <IslePressable accessibilityRole="button" accessibilityLabel={trailing}
        disabled={actionsDisabled} accessibilityState={{ disabled: actionsDisabled }}
        onPress={() => void onToggle()} style={assetActionStyle}>
        <Text style={[typography.label, { color: colors.ui.icon.accentForeground }]}>{trailing}</Text>
      </IslePressable> : null}
    </>}>
      <IslePressable accessibilityRole="button" accessibilityLabel={t('common.delete')} disabled={actionsDisabled}
        accessibilityState={{ busy: removal.busy, disabled: actionsDisabled }} onPress={() => void removal.confirm()}
        style={assetActionStyle}>
        <Text style={[typography.label, { color: colors.ui.tone.danger.foreground }]}>{t('common.delete')}</Text>
      </IslePressable>
    </SettingsCapabilityActions>
  </WorkspaceSurface>
}
