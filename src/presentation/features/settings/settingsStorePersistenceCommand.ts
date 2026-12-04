import type { SettingsPersistencePort, SettingsSearchPersistence } from '@/modules/settings'
import type { ProviderMetadataPersistencePort } from '@/modules/providers'
import type { Settings } from '@/types/settingsContracts'
import type { AIProvider } from '@/types/providerContracts'

export const SETTINGS_STORE_PERSISTENCE_UNINITIALIZED_ERROR =
  'settings_store_persistence_uninitialized'
export const SETTINGS_STORE_PERSISTENCE_ALREADY_BOUND_ERROR =
  'settings_store_persistence_already_bound'
export const SETTINGS_SAVE_SUPERSEDED_BY_CLEAR_ERROR = 'settings_save_superseded_by_clear'

export interface SettingsStorePersistence {
  readonly settings: SettingsPersistencePort
  readonly providers: ProviderMetadataPersistencePort
  readonly search?: SettingsSearchPersistence
}

let persistence: SettingsStorePersistence | undefined
type ResetSettings = (signal: AbortSignal) => Promise<void>
let resetSettingsCommand: ResetSettings | undefined
let settingsMutationTail: Promise<void> = Promise.resolve()
let latestSettingsMutation: Promise<void> = Promise.resolve()
let settingsResetRevision = 0
// The existing save queue also fences route-affecting settings behind their
// durable scope invalidation. A failed prerequisite must block later snapshots
// too, since they may contain the same in-memory configuration.
let settingsSavePrerequisite: Promise<void> = Promise.resolve()

export function bindSettingsStorePersistence(nextPersistence: SettingsStorePersistence): void {
  if (!persistence) {
    persistence = nextPersistence
    return
  }
  if (persistence !== nextPersistence) {
    throw new Error(SETTINGS_STORE_PERSISTENCE_ALREADY_BOUND_ERROR)
  }
}

export function releaseSettingsStorePersistence(boundPersistence: SettingsStorePersistence): void {
  if (persistence === boundPersistence) { persistence = undefined; settingsSavePrerequisite = Promise.resolve() }
}

export function bindResetSettings(command: ResetSettings): void {
  if (resetSettingsCommand && resetSettingsCommand !== command) throw new Error('reset_settings_already_bound')
  resetSettingsCommand = command
}

export function releaseResetSettings(command: ResetSettings): void {
  if (resetSettingsCommand === command) resetSettingsCommand = undefined
}

export async function resetPersistedSettings(signal: AbortSignal): Promise<void> {
  if (!resetSettingsCommand) throw new Error('reset_settings_uninitialized')
  await resetSettingsCommand(signal)
}

export function loadPersistedSettings(): Promise<Partial<Settings> | null> {
  return requirePersistence().settings.load()
}

export function isSettingsStorePersistenceBound(): boolean {
  return persistence !== undefined
}

/** Report a rejected edit through the same Save/Retry path without queuing a write. */
export function rejectSettingsSave(error: Error): Promise<void> {
  const result = Promise.reject(error)
  void result.catch(() => undefined)
  return latestSettingsMutation = result
}

export function settleSettingsWrites(): Promise<void> {
  return settingsMutationTail
}

export function savePersistedSettings(settings: Settings, beforeSave?: Promise<void>): Promise<void> {
  const boundPersistence = requirePersistence()
  if (beforeSave) {
    settingsSavePrerequisite = beforeSave
    // Mark rejection handled immediately, without changing the awaited outcome.
    void beforeSave.catch(() => undefined)
  }
  const prerequisite = settingsSavePrerequisite
  const revision = settingsResetRevision
  return enqueueSettingsMutation(async () => {
    if (revision !== settingsResetRevision) throw new Error(SETTINGS_SAVE_SUPERSEDED_BY_CLEAR_ERROR)
    await prerequisite
    await boundPersistence.settings.save(settings)
  })
}

export function getSettingsResetRevision(): number {
  return settingsResetRevision
}

export function clearPersistedSettings(removeRecord: () => Promise<void>, publishDefaults: () => void): Promise<void> {
  return enqueueSettingsMutation(async () => {
    await removeRecord()
    // Snapshots queued during deletion still contain the old settings.
    settingsResetRevision++
    settingsSavePrerequisite = Promise.resolve()
    publishDefaults()
  })
}

export function flushPersistedSettings(): Promise<void> {
  return latestSettingsMutation
}

export function loadPersistedProviderMetadata(options?: { persistMigration?: boolean }): Promise<readonly AIProvider[] | null> {
  return requirePersistence().providers.load(options)
}

export function savePersistedProviderMetadata(providers: readonly AIProvider[]): Promise<void> {
  return requirePersistence().providers.save(providers)
}

export function getSettingsSearchSnapshot() {
  return requireSettingsSearch().getSnapshot()
}

export function subscribeSettingsSearch(listener: () => void): () => void {
  return requireSettingsSearch().subscribe(listener)
}

export function loadSettingsSearch(): Promise<void> {
  return requireSettingsSearch().load()
}

export function setSettingsSearchQuery(query: string): Promise<void> {
  return requireSettingsSearch().setQuery(query)
}

export function retrySettingsSearch(): Promise<void> {
  return requireSettingsSearch().retry()
}

function requireSettingsSearch(): SettingsSearchPersistence {
  const search = requirePersistence().search
  if (!search) throw new Error('settings_search_persistence_uninitialized')
  return search
}

function requirePersistence(): SettingsStorePersistence {
  if (!persistence) throw new Error(SETTINGS_STORE_PERSISTENCE_UNINITIALIZED_ERROR)
  return persistence
}

function enqueueSettingsMutation(operation: () => Promise<void>): Promise<void> {
  const result = settingsMutationTail.then(operation, operation)
  settingsMutationTail = result.catch(() => undefined)
  latestSettingsMutation = result
  return result
}
