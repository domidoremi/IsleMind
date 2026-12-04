import { reportedModelDeploymentLimits, withReportedModelDeploymentLimits, type ProviderRuntimeChatRequest } from '@/modules/providers'
import { providerModelAvailabilityRuntime } from './providerModelAvailabilityRuntime'

export function captureProviderModelDeploymentFeedbackScope(): () => void {
  try { return providerModelAvailabilityRuntime.captureConfiguration() }
  catch { return () => { throw new Error('Deployment feedback scope is unavailable') } }
}

/** Rebase on the latest metadata; never persist error bodies or cross a changed connection/route. */
export async function observeProviderModelDeploymentFailure(req: ProviderRuntimeChatRequest, status: number, text: string, checkCurrent: () => void): Promise<void> {
  const limits = reportedModelDeploymentLimits(status, text)
  if (!limits) return
  try {
    checkCurrent()
    const before = req.provider
    req.provider = withReportedModelDeploymentLimits(before, req.model, limits)
    const { useSettingsStore } = await import('@/store/settingsStore')
    const state = useSettingsStore.getState()
    const latest = state.providers.find(item => item.id === before.id)
    if (!latest || latest.baseUrl !== before.baseUrl || latest.type !== before.type || latest.wireProtocol !== before.wireProtocol
      || latest.presetId !== before.presetId
      || latest.modelConfigs?.find(item => item.id === req.model)?.upstreamProvider?.id !== before.modelConfigs?.find(item => item.id === req.model)?.upstreamProvider?.id) return
    const storedGroups = latest.credentialGroups ?? []
    const executionGroups = before.credentialGroups ?? []
    // Hydration presents a legacy primary key as a virtual group without changing stored metadata.
    const virtualPrimary = storedGroups.length === 0 && executionGroups.length === 1
      && executionGroups[0].id === 'default' && executionGroups[0].source?.kind === 'primary' && before.apiKeySource?.kind === 'primary'
    if (!virtualPrimary && (storedGroups.length !== executionGroups.length
      || storedGroups.some((group, index) => group.id !== executionGroups[index].id))) return
    await state.recordProviderModelDeploymentFeedback({
      expectedProvider: latest, credentialSource: before.apiKeySource, model: req.model, limits, checkCurrent,
    })
  } catch {
    // An obsolete response or storage failure cannot replace current user configuration.
  }
}
