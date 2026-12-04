import type { ProviderActivationPorts } from './providerActivationPorts'
import { assertProviderSelectionConfiguration, snapshotProviderConfiguration } from './providerConfigurationMutation'

/** Each publication is conditional on the configuration captured before the remote work. */
export function bindProviderActivationConfiguration(providerId: string, ports: ProviderActivationPorts):
  ProviderActivationPorts & { assertCurrentConfiguration?(): void } {
  if (!ports.readProviderConfiguration) return ports
  const read = ports.readProviderConfiguration
  let expected = snapshotProviderConfiguration(read(providerId)) ?? null
  const assertCurrent = () => assertProviderSelectionConfiguration(read(providerId), expected)
  const acceptOwnWrite = () => { expected = snapshotProviderConfiguration(read(providerId)) ?? null }
  return {
    ...ports,
    assertCurrentConfiguration: assertCurrent,
    async updateProvider(id, updates, options) {
      assertCurrent()
      await ports.updateProvider(id, updates, { ...options, expectedProvider: expected, preserveCredentialHealth: true })
      acceptOwnWrite()
    },
    async hydrateProviderKey(id, options) {
      assertCurrent()
      const hydrated = await ports.hydrateProviderKey(id, options)
      assertCurrent()
      return hydrated
    },
    async updateProviderCredentialGroupHealth(id, groupId, ok, options) {
      assertCurrent()
      await ports.updateProviderCredentialGroupHealth(id, groupId, ok, { ...options, expectedProvider: expected })
    },
  }
}
