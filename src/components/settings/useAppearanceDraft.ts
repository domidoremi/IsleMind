import { useEffect, useRef, useState } from 'react'
import type { GestureResponderEvent } from 'react-native'
import type { Settings } from '@/types/settingsContracts'
import { normalizeThemeAccent, normalizeThemeId } from '@/theme/colors'
import { useSettingsStore } from '@/store/settingsStore'
import { flushPersistedSettings } from '@/presentation/features/settings/settingsStorePersistenceCommand'
import type { ThemeSelection } from '@/hooks/useThemeSelection'
import { useSettingsDraft, useSettingsLifetime } from './SettingsEditBoundary'

type AppearanceSettings = Pick<Settings, 'theme' | 'themeId' | 'themeAccent'>
export function appearanceSelection(settings: AppearanceSettings) {
  return { theme: settings.theme, themeId: normalizeThemeId(settings.themeId), themeAccent: normalizeThemeAccent(settings.themeAccent) }
}
export type AppearanceSelection = ReturnType<typeof appearanceSelection>
type AppearanceDraftState = { draft: AppearanceSelection; baseline: string; error?: 'conflict' | 'saveFailed' }
const isDraftDirty = ({ draft, baseline, error }: AppearanceDraftState) => JSON.stringify(draft) !== baseline || error !== undefined

/** Color previews stay local; discrete choices and Apply share one durable commit. */
export function useAppearanceDraft(
  settings: AppearanceSettings,
  select: (selection: ThemeSelection, event?: GestureResponderEvent, canCommit?: () => boolean) => Promise<boolean>,
  onDiscard?: () => void,
) {
  const source = appearanceSelection(settings)
  const sourceKey = JSON.stringify(source)
  const [state, setState] = useState<AppearanceDraftState>(() => ({ draft: source, baseline: sourceKey }))
  const latest = useRef(state)
  const { draft, baseline, error } = state
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const locked = useRef(false)
  const lifetime = useSettingsLifetime()
  const draftKey = JSON.stringify(draft)
  const dirty = isDraftDirty(state)
  const read = () => appearanceSelection(useSettingsStore.getState().settings)
  function updateState(update: (current: AppearanceDraftState) => AppearanceDraftState) {
    latest.current = update(latest.current)
    setState(latest.current)
  }

  useEffect(() => {
    const current = latest.current
    if (locked.current || sourceKey === current.baseline) return
    if (!isDraftDirty(current)) {
      updateState(() => ({ draft: JSON.parse(sourceKey) as AppearanceSelection, baseline: sourceKey }))
      setSaved(false)
    } else if (current.error !== 'conflict') updateState(value => ({ ...value, error: 'conflict' }))
  }, [baseline, draftKey, error, sourceKey])

  function discard() {
    if (locked.current || lifetime.current?.signal.aborted) return
    const next = read()
    updateState(() => ({ draft: next, baseline: JSON.stringify(next) })); setSaved(false)
    onDiscard?.()
  }
  useSettingsDraft(dirty, busy, discard, state, () => latest.current, () => isDraftDirty(latest.current))

  function edit(patch: ThemeSelection) {
    if (locked.current || lifetime.current?.signal.aborted) return
    updateState(current => ({ ...current, draft: appearanceSelection({ ...current.draft, ...patch }) }))
    setSaved(false)
  }
  async function commit(selection: AppearanceSelection, event?: GestureResponderEvent) {
    const signal = lifetime.current?.signal
    if (locked.current || signal?.aborted) return false
    const { baseline: commitBaseline, error: commitError } = latest.current
    if (JSON.stringify(read()) !== commitBaseline) { updateState(current => ({ ...current, error: 'conflict' })); return false }
    const selectionKey = JSON.stringify(selection)
    const retryUnchanged = commitError === 'saveFailed' && selectionKey === commitBaseline
    locked.current = true; setBusy(true); setSaved(false); updateState(current => ({ ...current, error: undefined }))
    let committedKey: string | undefined
    try {
      if (!await select(selection, event, () => !signal?.aborted && JSON.stringify(read()) === commitBaseline)) throw new Error('appearance_selection_failed')
      if (signal?.aborted) return false
      const memory = JSON.stringify(read())
      committedKey = memory
      updateState(current => ({ ...current, baseline: memory }))
      if (memory !== selectionKey) { updateState(current => ({ ...current, error: 'conflict' })); return false }
      // The transition deliberately skips an already-active appearance. A failed
      // disk save still needs a new write when retrying that same live selection.
      if (retryUnchanged) useSettingsStore.getState().updateSettings(selection)
      await flushPersistedSettings()
      if (signal?.aborted) return false
      if (JSON.stringify(read()) !== selectionKey) { updateState(current => ({ ...current, error: 'conflict' })); return false }
      setSaved(true)
      return true
    } catch {
      if (!signal?.aborted) {
        // A disk retry can follow a successful in-memory appearance commit.
        const current = JSON.stringify(read())
        if ((committedKey && current !== committedKey) || (!committedKey && current !== commitBaseline && current !== selectionKey)) updateState(value => ({ ...value, error: 'conflict' }))
        else updateState(value => ({ ...value, baseline: current, error: 'saveFailed' }))
      }
      return false
    } finally {
      locked.current = false
      if (!signal?.aborted) setBusy(false)
    }
  }
  function choose(patch: Pick<ThemeSelection, 'theme' | 'themeId'>, event?: GestureResponderEvent) {
    if (locked.current || lifetime.current?.signal.aborted) return Promise.resolve(false)
    const current = read()
    if (JSON.stringify(current) !== latest.current.baseline) { updateState(value => ({ ...value, error: 'conflict' })); return Promise.resolve(false) }
    // A family/mode tap must not silently submit a separate color preview.
    updateState(previous => ({ ...previous, draft: appearanceSelection({ ...previous.draft, ...patch }) }))
    return commit(appearanceSelection({ ...current, ...patch }), event)
  }
  function apply(event?: GestureResponderEvent) {
    return commit(latest.current.draft, event)
  }
  return { draft, dirty, busy, saved, error, edit, choose, apply, discard }
}
