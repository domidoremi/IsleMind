import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useIsleDialog } from '@/components/ui/isle'
import { useSettingsStore } from '@/store/settingsStore'
import { flushPersistedSettings } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import type { Settings } from '@/types/settingsContracts'

// Never offer blanket undo for permission, network, data or billing operations.
const reversible = new Set<keyof Settings>(['theme', 'themeId', 'themeAccent', 'backgroundVariation', 'backgroundMotion', 'backgroundIntensity', 'backgroundPreset', 'hapticsEnabled', 'commandPaletteEnabled', 'assistantDisplayName', 'defaultTemperature', 'defaultMaxTokens'])
type Undo = { operation: number; previous: Partial<Settings>; versions: Map<keyof Settings, number> }
type FailedSave = { patch: Partial<Settings>; previous: Partial<Settings>; optimistic: Settings; write: Promise<void> }
export function usePreferenceUndo() {
  const revisions = useRef(new Map<keyof Settings, number>())
  const sequence = useRef(0)
  const mounted = useRef(true)
  const failedSave = useRef<FailedSave | null>(null)
  const [pending, setPending] = useState<Undo | null>(null)
  const { t } = useTranslation()
  const dialog = useIsleDialog()
  const feedbackKey = useId()
  const failedFeedback = useRef(false)
  function reportSaved(operation: number, savedTitle?: string) {
    if (operation !== sequence.current || (!failedFeedback.current && !savedTitle)) return
    failedFeedback.current = false
    dialog.toast({ title: savedTitle ?? t('settingsWorkspace.saved'), tone: 'mint', replaceKey: feedbackKey })
  }
  function reportFailed(operation: number) {
    if (operation !== sequence.current) return
    failedFeedback.current = true
    dialog.toast({ title: t('settingsWorkspace.saveFailed'), tone: 'danger', replaceKey: feedbackKey })
  }
  useEffect(() => useSettingsStore.subscribe((next, previous) => {
    let changed = false
    for (const key of reversible) if (!Object.is(next.settings[key], previous.settings[key])) {
      revisions.current.set(key, (revisions.current.get(key) ?? 0) + 1)
      changed = true
    }
    if (changed) setPending(current => current && [...current.versions].some(([key, version]) => (revisions.current.get(key) ?? 0) === version) ? current : null)
  }), [])
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; sequence.current += 1 }
  }, [])
  function updateSettings(patch: Partial<Settings>, options?: { reportFailure?: boolean; savedTitle?: string }) {
    if (!mounted.current) return
    const operation = ++sequence.current
    setPending(null)
    const store = useSettingsStore.getState()
    const intent = { ...patch }
    const keys = Object.keys(intent) as (keyof Settings)[]
    const failed = failedSave.current
    failedSave.current = null
    // A later whole-record write may already have saved the optimistic value.
    const previous = failed && failed.optimistic === store.settings && keys.length === Object.keys(failed.patch).length
      && keys.every(key => Object.hasOwn(failed.patch, key) && Object.is(intent[key], failed.patch[key]))
      && flushPersistedSettings() === failed.write
      ? failed.previous
      : Object.fromEntries(keys.map(key => [key, store.settings[key]])) as Partial<Settings>
    const write = store.updateSettings(intent)
    const optimistic = useSettingsStore.getState().settings
    const undoKeys = keys.every(key => reversible.has(key)) ? keys : []
    const versions = new Map(undoKeys.filter(key => !Object.is(previous[key], optimistic[key]))
      .map(key => [key, revisions.current.get(key) ?? 0]))
    void write.then(() => {
      if (operation === sequence.current && [...versions].some(([key, version]) => (revisions.current.get(key) ?? 0) === version)) setPending({ operation, previous, versions })
      if (options?.reportFailure !== false) reportSaved(operation, options?.savedTitle)
    }, () => {
      if (operation === sequence.current && versions.size) failedSave.current = { patch: intent, previous, optimistic, write }
      if (options?.reportFailure !== false) reportFailed(operation)
    })
  }
  function undo() {
    if (!pending || pending.operation !== sequence.current) return
    const keys = [...pending.versions.keys()].filter(key => (revisions.current.get(key) ?? 0) === pending.versions.get(key))
    const operation = ++sequence.current
    setPending(null)
    if (!keys.length) return
    const write = useSettingsStore.getState().updateSettings(Object.fromEntries(keys.map(key => [key, pending.previous[key]])) as Partial<Settings>)
    const versions = new Map(keys.map(key => [key, revisions.current.get(key) ?? 0]))
    void write.then(() => reportSaved(operation), () => {
      // A failed undo already changed memory; retry its original target, not the inverse.
      if (operation === sequence.current && [...versions].some(([key, version]) => (revisions.current.get(key) ?? 0) === version)) setPending({ operation, previous: pending.previous, versions })
      reportFailed(operation)
    })
  }
  return { updateSettings, undo, canUndo: pending !== null }
}
