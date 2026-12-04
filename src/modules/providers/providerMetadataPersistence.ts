import type { AIProvider } from '@/types/providerContracts'
import { isProviderWireProtocol } from './providerConfigPolicy'
import { isProviderPresetId } from './providerRegistry'
import { parseProviderModelParameterConfiguration } from './providerModelParameterOverrides'
import { parseProviderModelDeploymentConfiguration, parseProviderModelDeploymentObservations } from '@/types/modelDeployment'
import { parseProviderCredentialSelection } from './providerCredentials'
import { parseProviderEnabledModels } from './providerModelSelection'

export class ProviderMetadataPersistenceValidationError extends Error {
  constructor() {
    super('Persisted provider metadata record is malformed.')
    this.name = 'ProviderMetadataPersistenceValidationError'
  }
}

export interface ProviderMetadataPersistenceRecordPort {
  read(): Promise<unknown | null>
  write(providers: readonly AIProvider[]): Promise<void>
}

export interface ProviderMetadataPersistencePort {
  load(options?: { persistMigration?: boolean }): Promise<readonly AIProvider[] | null>
  save(providers: readonly AIProvider[]): Promise<void>
}

export function createProviderMetadataPersistence(
  records: ProviderMetadataPersistenceRecordPort,
): ProviderMetadataPersistencePort {
  return Object.freeze({
    async load({ persistMigration = true } = {}) {
      const record = await records.read()
      if (record === null) return null
      if (!Array.isArray(record)) {
        throw new ProviderMetadataPersistenceValidationError()
      }
      const providers: AIProvider[] = []
      let identityMigrated = false
      for (const item of record) {
        const result = migrateProviderMetadata(item)
        if (!result) throw new ProviderMetadataPersistenceValidationError()
        providers.push(result.provider)
        identityMigrated ||= result.identityMigrated
      }
      // Optional runtime observations are normalized on read and can wait for a regular save.
      if (persistMigration && identityMigrated) {
        await records.write(providers)
      }
      return providers
    },
    save(providers: readonly AIProvider[]) {
      for (const provider of providers) {
        parseProviderModelParameterConfiguration(provider.modelParameterOverrides)
        parseProviderModelDeploymentConfiguration(provider.modelDeploymentOverrides)
        parseProviderModelDeploymentObservations(provider.modelDeploymentObservations)
        parseProviderCredentialSelection(provider.credentialSelection)
        parseProviderEnabledModels(provider.enabledModels)
      }
      return records.write(providers)
    },
  })
}

const legacyCustomPrefix = ['custom', 'openai'].join('-')
const legacyAnthropicPrefix = ['custom', 'anthropic'].join('-')
const legacyCompatibleSuffix = 'compatible'

function migrateProviderMetadata(value: unknown): { provider: AIProvider; identityMigrated: boolean } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const provider = value as Record<string, unknown>
  if (typeof provider.id !== 'string') return null
  try {
    parseProviderModelParameterConfiguration(provider.modelParameterOverrides)
    parseProviderModelDeploymentConfiguration(provider.modelDeploymentOverrides)
    parseProviderCredentialSelection(provider.credentialSelection)
    parseProviderEnabledModels(provider.enabledModels)
  } catch { return null }
  let observations
  try { observations = parseProviderModelDeploymentObservations(provider.modelDeploymentObservations) }
  catch { /* Discard damaged optional runtime observations, not the connection record. */ }

  const presetId = migrateLegacyPresetId(provider.presetId)
  const detectedPresetId = migrateLegacyPresetId(provider.detectedPresetId)
  if (provider.presetId !== undefined && presetId === undefined) return null
  if (provider.detectedPresetId !== undefined && detectedPresetId === undefined) return null
  if (provider.wireProtocol !== undefined && !isProviderWireProtocol(provider.wireProtocol)) return null

  const presetChanged = presetId !== provider.presetId || detectedPresetId !== provider.detectedPresetId
  const observationsChanged = observations ? (provider.modelDeploymentObservations as { schema: string }).schema !== observations.schema
    : provider.modelDeploymentObservations !== undefined
  if (!presetChanged && !observationsChanged) return { provider: provider as unknown as AIProvider, identityMigrated: false }
  const next = {
    ...provider,
    modelDeploymentObservations: observations,
    ...(presetId !== undefined ? { presetId } : {}),
    ...(detectedPresetId !== undefined ? { detectedPresetId } : {}),
    ...(presetChanged ? { wireProtocol: inferLegacyWireProtocol(provider.presetId, provider.detectedPresetId) } : {}),
  }
  if (!isProviderMetadata(next)) return null
  return { provider: next as unknown as AIProvider, identityMigrated: presetChanged }
}

function migrateLegacyPresetId(value: unknown): unknown {
  if (value === `${legacyCustomPrefix}-${legacyCompatibleSuffix}`) return 'custom-endpoint'
  if (value === `${legacyAnthropicPrefix}-${legacyCompatibleSuffix}`) return 'custom-endpoint'
  if (value === undefined || isProviderPresetId(value)) return value
  return undefined
}

function inferLegacyWireProtocol(...values: unknown[]): 'openai-compatible' | 'anthropic-compatible' {
  return values.includes(`${legacyAnthropicPrefix}-${legacyCompatibleSuffix}`)
    ? 'anthropic-compatible'
    : 'openai-compatible'
}

function isProviderMetadata(value: unknown): value is Record<string, unknown> & { id: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const provider = value as Record<string, unknown>
  return typeof provider.id === 'string'
    && (provider.presetId === undefined || isProviderPresetId(provider.presetId))
    && (provider.detectedPresetId === undefined || isProviderPresetId(provider.detectedPresetId))
    && (provider.wireProtocol === undefined || isProviderWireProtocol(provider.wireProtocol))
}
