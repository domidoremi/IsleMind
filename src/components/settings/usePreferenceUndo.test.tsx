import { act, renderHook } from '@testing-library/react-native'
import type { Dispatch, PropsWithChildren, SetStateAction } from 'react'
import {
  bindSettingsStorePersistence, releaseSettingsStorePersistence, savePersistedSettings, settleSettingsWrites, type SettingsStorePersistence,
} from '@/presentation/features/settings/settingsStorePersistenceCommand'
import type { Settings } from '@/types/settingsContracts'
import { usePreferenceUndo } from './usePreferenceUndo'
import { SettingsSectionContext, useSettingsUndoAction, type SettingsUndoAction } from './SettingsSection'

const defaults: Settings = { theme: 'light', language: 'en', defaultProvider: null, fontSize: 16, hapticsEnabled: true, commandPaletteEnabled: true }
let mockSettings: Settings
let storedSettings: Settings
const mockSave = jest.fn<Promise<void>, [Settings]>()
const persistence: SettingsStorePersistence = {
  settings: { load: async () => storedSettings, save: async settings => { await mockSave(settings); storedSettings = settings } },
  providers: { load: async () => [], save: async () => undefined },
}
type Listener = (next: { settings: Settings }, previous: { settings: Settings }) => void
const mockListeners = new Set<Listener>()
const mockUpdate = jest.fn((patch: Partial<Settings>) => {
  const previous = mockSettings
  const next = { ...previous, ...patch }
  const saved = savePersistedSettings(next)
  mockSettings = next
  mockListeners.forEach(listener => listener({ settings: mockSettings }, { settings: previous }))
  return saved
})
const mockToast = jest.fn()
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: {
  getState: () => ({ settings: mockSettings, updateSettings: mockUpdate }),
  subscribe: (listener: Listener) => { mockListeners.add(listener); return () => mockListeners.delete(listener) },
} }))
jest.mock('@/components/ui/isle', () => ({ useIsleDialog: () => ({ toast: mockToast }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
beforeEach(() => {
  jest.clearAllMocks()
  mockSettings = storedSettings = { ...defaults }
  mockSave.mockReset().mockResolvedValue(undefined)
  bindSettingsStorePersistence(persistence)
})
afterEach(async () => {
  await settleSettingsWrites()
  releaseSettingsStorePersistence(persistence)
})

it('exposes undo only after persistence succeeds, and removes it on save failure', async () => {
  let resolve!: () => void
  mockSave.mockImplementationOnce(() => new Promise<void>(done => { resolve = done }))
  const hook = await renderHook(usePreferenceUndo)
  await act(() => hook.result.current.updateSettings({ hapticsEnabled: false }))
  try { expect(hook.result.current.canUndo).toBe(false) }
  finally { await act(() => resolve()) }
  expect(hook.result.current.canUndo).toBe(true)
  mockSave.mockRejectedValueOnce(new Error('storage unavailable'))
  await act(() => hook.result.current.updateSettings({ commandPaletteEnabled: false }))
  expect(hook.result.current.canUndo).toBe(false)
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'danger' }))
})
it('lets appearance selection own its failure and retry feedback', async () => {
  const patch = { themeId: 'monet' } as const
  mockSave.mockRejectedValueOnce(new Error('storage unavailable'))
  const hook = await renderHook(usePreferenceUndo)
  await act(() => hook.result.current.updateSettings(patch, { reportFailure: false }))
  expect(hook.result.current.canUndo).toBe(false)
  expect(mockToast).not.toHaveBeenCalled()
  await act(() => hook.result.current.updateSettings(patch, { reportFailure: false }))
  expect(storedSettings).toMatchObject(patch)
  expect(mockToast).not.toHaveBeenCalled()
})
it.each([
  ['workflow permission', { agentWorkflowAllowReadOnlyTools: false }],
  ['update checks', { autoUpdateCheckEnabled: false }],
  ['update reminders', { neverRemindUpdates: true }],
  ['diagnostic consent', { observabilitySinkUserOptIn: false }],
] as const)('reports a failed %s save and its successful retry without offering undo', async (_setting, patch) => {
  const hook = await renderHook(usePreferenceUndo)
  mockSave.mockRejectedValueOnce(new Error('disk unavailable'))
  await act(() => hook.result.current.updateSettings(patch))
  expect(mockSettings).toMatchObject(patch)
  expect(storedSettings).toEqual(defaults)
  expect(hook.result.current.canUndo).toBe(false)
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'settingsWorkspace.saveFailed', tone: 'danger', replaceKey: expect.any(String) }))
  const failure = mockToast.mock.calls[0][0]
  await act(() => hook.result.current.updateSettings(patch))
  expect(storedSettings).toMatchObject(patch)
  expect(hook.result.current.canUndo).toBe(false)
  expect(mockToast).toHaveBeenLastCalledWith({ title: 'settingsWorkspace.saved', tone: 'mint', replaceKey: failure.replaceKey })
})
it.each([
  ['automatic check off', { autoUpdateCheckEnabled: false }, 'settings.autoCheckOff'],
  ['automatic check on', { autoUpdateCheckEnabled: true }, 'settings.autoCheckOn'],
  ['reminders off', { neverRemindUpdates: true }, 'updates.remindersDisabled'],
  ['reminders on', { neverRemindUpdates: false }, 'updates.remindersEnabled'],
] as const)('reports %s only after its save succeeds', async (_setting, patch, savedTitle) => {
  let resolve!: () => void
  mockSave.mockImplementationOnce(() => new Promise<void>(done => { resolve = done }))
  const hook = await renderHook(usePreferenceUndo)
  await act(() => hook.result.current.updateSettings(patch, { savedTitle }))
  try {
    expect(mockSettings).toMatchObject(patch)
    expect(storedSettings).toEqual(defaults)
    expect(mockToast).not.toHaveBeenCalled()
  } finally { await act(() => resolve()) }
  expect(storedSettings).toMatchObject(patch)
  expect(hook.result.current.canUndo).toBe(false)
  expect(mockToast).toHaveBeenCalledTimes(1)
  expect(mockToast).toHaveBeenLastCalledWith({ title: savedTitle, tone: 'mint', replaceKey: expect.any(String) })
})
it.each([
  [{ autoUpdateCheckEnabled: false }, 'settings.autoCheckOff', { autoUpdateCheckEnabled: true }, 'settings.autoCheckOn'],
  [{ neverRemindUpdates: true }, 'updates.remindersDisabled', { neverRemindUpdates: false }, 'updates.remindersEnabled'],
] as const)('replaces a failed setting save (%s) with its successful saved state', async (failedPatch, failedTitle, savedPatch, savedTitle) => {
  const hook = await renderHook(usePreferenceUndo)
  mockSave.mockRejectedValueOnce(new Error('disk unavailable'))
  await act(() => hook.result.current.updateSettings(failedPatch, { savedTitle: failedTitle }))
  expect(storedSettings).toEqual(defaults)
  expect(mockToast).toHaveBeenCalledTimes(1)
  const failure = mockToast.mock.calls[0][0]
  expect(failure).toEqual({ title: 'settingsWorkspace.saveFailed', tone: 'danger', replaceKey: expect.any(String) })
  await act(() => hook.result.current.updateSettings(savedPatch, { savedTitle }))
  expect(storedSettings).toMatchObject(savedPatch)
  expect(mockToast).toHaveBeenCalledTimes(2)
  expect(mockToast).toHaveBeenLastCalledWith({ title: savedTitle, tone: 'mint', replaceKey: failure.replaceKey })
  expect(hook.result.current.canUndo).toBe(false)
})
it.each(['superseded', 'unmounted'])('ignores a late automatic-check success after it is %s', async lifecycle => {
  let resolve!: () => void
  mockSave.mockImplementationOnce(() => new Promise<void>(done => { resolve = done }))
  const hook = await renderHook(usePreferenceUndo)
  await act(() => hook.result.current.updateSettings({ autoUpdateCheckEnabled: false }, { savedTitle: 'settings.autoCheckOff' }))
  try {
    if (lifecycle === 'superseded') await act(() => hook.result.current.updateSettings({ autoUpdateCheckEnabled: true }, { savedTitle: 'settings.autoCheckOn' }))
    else await hook.unmount()
  } finally { await act(() => resolve()) }
  expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'settings.autoCheckOff' }))
  if (lifecycle === 'superseded') {
    expect(mockToast).toHaveBeenCalledTimes(1)
    expect(mockToast).toHaveBeenLastCalledWith({ title: 'settings.autoCheckOn', tone: 'mint', replaceKey: expect.any(String) })
    expect(storedSettings.autoUpdateCheckEnabled).toBe(true)
  } else {
    expect(storedSettings.autoUpdateCheckEnabled).toBe(false)
    expect(mockToast).not.toHaveBeenCalled()
  }
})
it('undoes a retried save to the value committed before the failure', async () => {
  const hook = await renderHook(usePreferenceUndo)
  await act(() => hook.result.current.updateSettings({ assistantDisplayName: 'First' }))
  expect(mockToast).not.toHaveBeenCalled()
  mockSave.mockRejectedValueOnce(new Error('disk unavailable'))
  await act(() => hook.result.current.updateSettings({ assistantDisplayName: 'Reviewed' }))
  expect(storedSettings.assistantDisplayName).toBe('First')
  expect(hook.result.current.canUndo).toBe(false)
  const failure = mockToast.mock.calls[0][0]
  expect(failure).toEqual(expect.objectContaining({ title: 'settingsWorkspace.saveFailed', replaceKey: expect.any(String) }))
  await act(() => hook.result.current.updateSettings({ assistantDisplayName: 'Reviewed' }))
  expect(mockToast).toHaveBeenLastCalledWith({ title: 'settingsWorkspace.saved', tone: 'mint', replaceKey: failure.replaceKey })
  expect(storedSettings.assistantDisplayName).toBe('Reviewed')
  expect(hook.result.current.canUndo).toBe(true)
  await act(() => hook.result.current.undo())
  expect(storedSettings.assistantDisplayName).toBe('First')
  expect(mockSettings.assistantDisplayName).toBe('First')
})
it.each(['unrelated edit', 'save of the same snapshot'] as const)('does not undo a retry after an intervening %s made that value durable', async intervening => {
  const hook = await renderHook(usePreferenceUndo)
  mockSave.mockRejectedValueOnce(new Error('disk unavailable'))
  await act(() => hook.result.current.updateSettings({ assistantDisplayName: 'Reviewed' }))
  if (intervening === 'unrelated edit') await act(() => mockUpdate({ commandPaletteEnabled: false }))
  else await savePersistedSettings(mockSettings)
  expect(storedSettings.assistantDisplayName).toBe('Reviewed')
  await act(() => hook.result.current.updateSettings({ assistantDisplayName: 'Reviewed' }))
  expect(hook.result.current.canUndo).toBe(false)
})
it('does not offer undo for a saved value that did not change', async () => {
  const hook = await renderHook(usePreferenceUndo)
  await act(() => hook.result.current.updateSettings({ hapticsEnabled: true }))
  expect(hook.result.current.canUndo).toBe(false)
})
it.each(['superseded', 'unmounted'])('ignores late failure feedback from a %s save', async lifecycle => {
  let reject!: (error: Error) => void
  mockSave.mockImplementationOnce(() => new Promise<void>((_, no) => { reject = no }))
  const hook = await renderHook(usePreferenceUndo)
  await act(() => hook.result.current.updateSettings({ assistantDisplayName: 'Earlier' }))
  try {
    if (lifecycle === 'superseded') await act(() => hook.result.current.updateSettings({ assistantDisplayName: 'Current' }))
    else await hook.unmount()
  } finally { await act(() => reject(new Error('late failure'))) }
  expect(mockToast).not.toHaveBeenCalled()
})
it.each(['first try', 'retry'] as const)('undoes untouched fields only after %s, including protection against an ABA edit', async attempt => {
  const hook = await renderHook(usePreferenceUndo)
  if (attempt === 'retry') {
    mockSave.mockRejectedValueOnce(new Error('disk unavailable'))
    await act(() => hook.result.current.updateSettings({ commandPaletteEnabled: false, hapticsEnabled: false }))
  }
  await act(() => hook.result.current.updateSettings({ hapticsEnabled: false, commandPaletteEnabled: false }))
  await act(() => { mockUpdate({ hapticsEnabled: true }); mockUpdate({ hapticsEnabled: false }) })
  expect(hook.result.current.canUndo).toBe(true)
  await act(() => hook.result.current.undo())
  expect(hook.result.current.canUndo).toBe(false)
  expect(storedSettings).toMatchObject({ hapticsEnabled: false, commandPaletteEnabled: true })
})
it.each(['after save', 'during save'] as const)('removes an undo with no surviving fields after an external edit %s', async timing => {
  let finish: (() => void) | undefined
  if (timing === 'during save') mockSave.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  const hook = await renderHook(usePreferenceUndo)
  try {
    await act(() => hook.result.current.updateSettings({ hapticsEnabled: false }))
    expect(hook.result.current.canUndo).toBe(timing === 'after save')
    await act(() => { mockUpdate({ hapticsEnabled: true }); mockUpdate({ hapticsEnabled: false }) })
  } finally {
    if (finish) await act(() => finish!())
  }
  try {
    expect(hook.result.current.canUndo).toBe(false)
    const writes = mockUpdate.mock.calls.length
    await act(() => hook.result.current.undo())
    expect(mockUpdate).toHaveBeenCalledTimes(writes)
    expect(storedSettings.hapticsEnabled).toBe(false)
  } finally {
    await hook.unmount()
  }
})

it.each([{ hapticsEnabled: false }, { commandPaletteEnabled: false }])('retains the available undo after an unrelated or same-value edit %s', async patch => {
  const hook = await renderHook(usePreferenceUndo)
  try {
    await act(() => hook.result.current.updateSettings({ hapticsEnabled: false }))
    await act(() => mockUpdate(patch))
    expect(hook.result.current.canUndo).toBe(true)
    await act(() => hook.result.current.undo())
    expect(storedSettings).toMatchObject({ hapticsEnabled: true, commandPaletteEnabled: patch.commandPaletteEnabled ?? true })
  } finally {
    await hook.unmount()
  }
})

it.each([
  ['another preference', { commandPaletteEnabled: false }, true],
  ['the same value', { hapticsEnabled: false }, false],
  ['a non-undoable preference', { autoUpdateCheckEnabled: false }, false],
] as const)('retires an earlier undo synchronously when saving %s', async (_change, patch, canUndo) => {
  let action: SettingsUndoAction | undefined
  const setUndoAction: Dispatch<SetStateAction<SettingsUndoAction | undefined>> = next => { action = typeof next === 'function' ? next(action) : next }
  const Wrapper = ({ children }: PropsWithChildren) => <SettingsSectionContext.Provider value={{ register: () => undefined, setUndoAction }}>{children}</SettingsSectionContext.Provider>
  const hook = await renderHook(() => {
    const preference = usePreferenceUndo()
    useSettingsUndoAction(preference.canUndo, preference.undo)
    return preference
  }, { wrapper: Wrapper })
  try {
    await act(() => hook.result.current.updateSettings({ hapticsEnabled: false }))
    const undo = action?.onPress
    if (!undo) throw new Error('Settings header undo control is missing')
    mockUpdate.mockClear()
    await act(() => { hook.result.current.updateSettings(patch); undo() })
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(storedSettings).toMatchObject({ hapticsEnabled: false, ...patch })
    expect(hook.result.current.canUndo).toBe(canUndo)
    if (canUndo) {
      await act(() => hook.result.current.undo())
      expect(storedSettings).toMatchObject({ hapticsEnabled: false, commandPaletteEnabled: true })
    }
  } finally {
    await hook.unmount()
  }
})

it('retains a failed undo for durable retry through the settings header', async () => {
  let action: SettingsUndoAction | undefined
  const setUndoAction: Dispatch<SetStateAction<SettingsUndoAction | undefined>> = next => { action = typeof next === 'function' ? next(action) : next }
  const Wrapper = ({ children }: PropsWithChildren) => <SettingsSectionContext.Provider value={{ register: () => undefined, setUndoAction }}>{children}</SettingsSectionContext.Provider>
  const hook = await renderHook(() => {
    const preference = usePreferenceUndo()
    useSettingsUndoAction(preference.canUndo, preference.undo)
    return preference
  }, { wrapper: Wrapper })
  try {
    await act(() => hook.result.current.updateSettings({ hapticsEnabled: false }))
    const undo = action?.onPress
    if (!undo) throw new Error('Settings header undo control is missing')
    mockSave.mockRejectedValueOnce(new Error('disk unavailable'))
    await act(() => undo())
    expect(storedSettings.hapticsEnabled).toBe(false)
    expect(mockSettings.hapticsEnabled).toBe(true)
    expect(hook.result.current.canUndo).toBe(true)
    expect(mockToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'settingsWorkspace.saveFailed' }))
    const failure = mockToast.mock.calls[mockToast.mock.calls.length - 1][0]
    const retry = action?.onPress
    if (!retry) throw new Error('Failed undo retry control is missing')
    mockUpdate.mockClear()
    let finish!: () => void
    mockSave.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    await act(() => { retry(); retry() })
    try {
      expect(hook.result.current.canUndo).toBe(false)
      expect(mockUpdate).toHaveBeenCalledTimes(1)
      expect(mockUpdate).toHaveBeenCalledWith({ hapticsEnabled: true })
      expect(storedSettings.hapticsEnabled).toBe(false)
      expect(mockToast).toHaveBeenLastCalledWith(failure)
    } finally { await act(() => finish()) }
    expect(storedSettings.hapticsEnabled).toBe(true)
    expect(mockSettings.hapticsEnabled).toBe(true)
    expect(hook.result.current.canUndo).toBe(false)
    expect(mockToast).toHaveBeenLastCalledWith({ title: 'settingsWorkspace.saved', tone: 'mint', replaceKey: failure.replaceKey })
  } finally {
    await hook.unmount()
  }
})

it('keeps failure feedback for an admitted undo when its control is pressed twice in one batch', async () => {
  const hook = await renderHook(usePreferenceUndo)
  try {
    await act(() => hook.result.current.updateSettings({ hapticsEnabled: false }))
    const undo = hook.result.current.undo
    mockUpdate.mockClear()
    mockSave.mockRejectedValueOnce(new Error('disk unavailable'))
    await act(() => { undo(); undo() })
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    expect(storedSettings.hapticsEnabled).toBe(false)
    expect(mockSettings.hapticsEnabled).toBe(true)
    expect(hook.result.current.canUndo).toBe(true)
    expect(mockToast).toHaveBeenLastCalledWith({ title: 'settingsWorkspace.saveFailed', tone: 'danger', replaceKey: expect.any(String) })
  } finally {
    await hook.unmount()
  }
})

it.each(['changed', 'changed and restored', 'all changed'] as const)('retries only unchanged fields after a failed undo with an external edit (%s)', async change => {
  const hook = await renderHook(usePreferenceUndo)
  try {
    await act(() => hook.result.current.updateSettings({ hapticsEnabled: false, commandPaletteEnabled: false }))
    let fail!: (error: Error) => void
    mockSave.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail = reject }))
    await act(() => hook.result.current.undo())
    try {
      await act(() => {
        mockUpdate({ hapticsEnabled: false })
        if (change === 'changed and restored') mockUpdate({ hapticsEnabled: true })
        if (change === 'all changed') mockUpdate({ commandPaletteEnabled: false })
      })
    } finally { await act(() => fail(new Error('disk unavailable'))) }
    expect(hook.result.current.canUndo).toBe(change !== 'all changed')
    mockUpdate.mockClear()
    await act(() => hook.result.current.undo())
    expect(mockUpdate).toHaveBeenCalledTimes(change === 'all changed' ? 0 : 1)
    if (change !== 'all changed') expect(mockUpdate).toHaveBeenCalledWith({ commandPaletteEnabled: true })
    expect(storedSettings).toMatchObject({ hapticsEnabled: change === 'changed and restored', commandPaletteEnabled: change !== 'all changed' })
    expect(hook.result.current.canUndo).toBe(false)
  } finally {
    await hook.unmount()
  }
})

it.each(['superseded', 'unmounted'] as const)('does not restore a failed undo after its operation is %s', async lifecycle => {
  const hook = await renderHook(usePreferenceUndo)
  try {
    await act(() => hook.result.current.updateSettings({ hapticsEnabled: false }))
    let fail!: (error: Error) => void
    mockSave.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail = reject }))
    await act(() => hook.result.current.undo())
    try {
      if (lifecycle === 'superseded') await act(() => hook.result.current.updateSettings({ commandPaletteEnabled: false }))
      else await hook.unmount()
    } finally { await act(() => fail(new Error('late undo failure'))) }
    expect(mockToast).not.toHaveBeenCalled()
    if (lifecycle === 'superseded') {
      expect(hook.result.current.canUndo).toBe(true)
      mockUpdate.mockClear()
      await act(() => hook.result.current.undo())
      expect(mockUpdate).toHaveBeenCalledWith({ commandPaletteEnabled: true })
      expect(storedSettings).toMatchObject({ hapticsEnabled: true, commandPaletteEnabled: true })
    } else {
      expect(mockListeners.size).toBe(0)
      expect(storedSettings.hapticsEnabled).toBe(false)
    }
  } finally {
    await hook.unmount()
  }
})

it('ignores an available undo retained after its page unmounts', async () => {
  const hook = await renderHook(usePreferenceUndo)
  await act(() => hook.result.current.updateSettings({ hapticsEnabled: false }))
  const undo = hook.result.current.undo
  await hook.unmount()
  mockUpdate.mockClear()
  await act(() => undo())
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(storedSettings.hapticsEnabled).toBe(false)
})

it.each([
  ['preference', { hapticsEnabled: true }],
  ['notification permission', { systemStatusNotificationsEnabled: true }],
] as const)('ignores a retained %s save after its page unmounts', async (_operation, patch) => {
  const hook = await renderHook(usePreferenceUndo)
  const update = hook.result.current.updateSettings
  await hook.unmount()
  await act(() => mockUpdate({ hapticsEnabled: false, systemStatusNotificationsEnabled: false }))
  mockUpdate.mockClear()
  await act(() => update(patch, { savedTitle: 'settingsWorkspace.saved' }))
  expect(mockUpdate).not.toHaveBeenCalled()
  expect(storedSettings).toMatchObject({ hapticsEnabled: false, systemStatusNotificationsEnabled: false })
  expect(mockToast).not.toHaveBeenCalled()
})

it('never offers generic undo for permissions or after unmounting a pending operation', async () => {
  const hook = await renderHook(usePreferenceUndo)
  await act(() => hook.result.current.updateSettings({ mcpEnabled: false }))
  expect(hook.result.current.canUndo).toBe(false)
  expect(storedSettings.mcpEnabled).toBe(false)
  await hook.unmount()
  expect(mockListeners.size).toBe(0)
})
