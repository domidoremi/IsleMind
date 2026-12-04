import type { AIProvider } from '@/types/providerContracts'
import type { ProviderRuntimeChatRequest } from '@/modules/providers'
import { captureProviderModelDeploymentFeedbackScope, observeProviderModelDeploymentFailure } from './providerModelDeploymentFeedback'

let mockRevision = 0
let mockProvider: AIProvider
const mockUpdate = jest.fn()
jest.mock('./providerModelAvailabilityRuntime', () => ({ providerModelAvailabilityRuntime: {
  captureConfiguration: () => {
    const revision = mockRevision
    return () => { if (revision !== mockRevision) throw new Error('Scope changed') }
  },
} }))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: {
  getState: () => ({ providers: [mockProvider], recordProviderModelDeploymentFeedback: mockUpdate }),
} }))

beforeEach(() => {
  mockRevision = 0
  mockUpdate.mockReset().mockResolvedValue(undefined)
  mockProvider = { id: 'connection', name: 'Self-hosted', type: 'openai-compatible', apiKey: '', enabled: true,
    baseUrl: 'https://fixture.invalid/v1', models: ['model'], credentialGroups: [{ id: 'same-group', label: 'A', enabled: true }] }
})
const request = (): ProviderRuntimeChatRequest => ({ provider: { ...mockProvider, apiKeySource: { kind: 'group', groupId: 'same-group' } },
  model: 'model', messages: [], generationParameterSources: {} })
const error = JSON.stringify({ error: { message: 'maximum context length is 8192 tokens.' } })

it('records numeric feedback in request capacity and passes the captured scope fence to persistence', async () => {
  const req = request()
  const checkCurrent = captureProviderModelDeploymentFeedbackScope()
  await observeProviderModelDeploymentFailure(req, 400, error, checkCurrent)
  expect(req.provider.modelDeploymentObservations?.models.model).toMatchObject([{ contextWindow: 8192, credentialGroupId: 'same-group' }])
  expect(mockUpdate).toHaveBeenCalledWith({ expectedProvider: mockProvider, credentialSource: { kind: 'group', groupId: 'same-group' },
    model: 'model', limits: { contextWindow: 8192, maxOutputTokens: undefined }, checkCurrent })
})

it('ignores a late response after a secret changes under the same group ID', async () => {
  const req = request()
  const checkCurrent = captureProviderModelDeploymentFeedbackScope()
  mockRevision++
  await observeProviderModelDeploymentFailure(req, 400, error, checkCurrent)
  expect(req.provider.modelDeploymentObservations).toBeUndefined()
  expect(mockUpdate).not.toHaveBeenCalled()
})

it('ignores feedback if the saved endpoint has changed', async () => {
  const req = request()
  const checkCurrent = captureProviderModelDeploymentFeedbackScope()
  mockProvider = { ...mockProvider, baseUrl: 'https://changed.invalid/v1' }
  await observeProviderModelDeploymentFailure(req, 400, error, checkCurrent)
  expect(mockUpdate).not.toHaveBeenCalled()
})
