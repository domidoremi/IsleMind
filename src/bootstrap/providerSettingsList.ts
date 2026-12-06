import { createProviderSettingsList } from '@/modules/providers'
import { getProviderSelectableModels } from '@/utils/providerModels'
import { PROVIDER_MODEL_ACCESS_POLICY } from './providerModelAccess'

export const {
  buildProviderSettingsPolicyModelCache,
  buildProviderSettingsSearchIndex,
  compareProviders,
  filterAndSortProviders,
  getProviderSettingsModelCount,
  groupProviderSettingsCards,
  providerMatchesModelFilter,
  providerSettingsSupplierKey,
  providerSettingsSupplierLabel,
} = createProviderSettingsList({
  ...PROVIDER_MODEL_ACCESS_POLICY,
  countSelectableModels: provider => getProviderSelectableModels(provider).length,
})
