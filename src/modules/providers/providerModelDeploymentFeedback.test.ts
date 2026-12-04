import type { AIProvider } from '@/types/providerContracts'
import { getModelConfig } from '@/types/modelCatalog'
import { reportedModelDeploymentLimits, withReportedModelDeploymentLimits } from './providerModelDeploymentFeedback'

const error = (message: string) => JSON.stringify({ error: { message } })
it('extracts explicit context and output limits without treating requested counts as model capacity', () => {
  expect(reportedModelDeploymentLimits(400, error("This model's maximum context length is 32,768 tokens. You requested 40000 tokens.")))
    .toEqual({ contextWindow: 32768, maxOutputTokens: undefined })
  expect(reportedModelDeploymentLimits(422, error('max_tokens must be less than or equal to 4096')))
    .toEqual({ contextWindow: undefined, maxOutputTokens: 4096 })
  for (const message of ['context_length_exceeded', 'You requested 40000 tokens.', 'maximum context length exceeded',
    'tokens per minute limit is 32768', 'unsupported parameter temperature', 'max_tokens must be a positive integer']) {
    expect(reportedModelDeploymentLimits(400, error(message))).toBeUndefined()
  }
  expect(reportedModelDeploymentLimits(429, error('maximum context length is 32768 tokens.'))).toBeUndefined()
  expect(reportedModelDeploymentLimits(400, 'maximum context length is 32768 tokens.')).toBeUndefined()
})

it('retains the tighter explicit bound for one deployment without changing global defaults', () => {
  const p: AIProvider = { id: 'a', name: 'a', type: 'openai-compatible', apiKey: '', apiKeySource: { kind: 'primary' }, enabled: true, models: ['custom'] }
  const first = withReportedModelDeploymentLimits(p, 'custom', { contextWindow: 8192, maxOutputTokens: 1000 }, 100)
  const second = withReportedModelDeploymentLimits(first, 'custom', { contextWindow: 16384 }, 200)
  expect(getModelConfig('custom', p.type, second)).toMatchObject({ contextWindow: 8192, maxOutputTokens: 1000 })
  expect(getModelConfig('custom', p.type, p).contextWindow).toBe(32768)
  const manual: AIProvider = { ...p, modelDeploymentOverrides: { schema: 'islemind.provider-model-deployments.v1',
    models: { custom: { contextWindow: 16000, maxOutputTokens: 2000 } } } }
  const looser = withReportedModelDeploymentLimits(manual, 'custom', { contextWindow: 1000000, maxOutputTokens: 100000 }, 100)
  expect(getModelConfig('custom', p.type, looser)).toMatchObject({ contextWindow: 16000, maxOutputTokens: 2000,
    outputTokenLimit: { tokens: 2000, source: 'manual' } })
  const declared = withReportedModelDeploymentLimits(p, 'custom', { contextWindow: 65536, maxOutputTokens: 16384 }, 100)
  expect(getModelConfig('custom', p.type, declared)).toMatchObject({ contextWindow: 65536, maxOutputTokens: 16384,
    outputTokenLimit: { tokens: 16384, source: 'observed' } })
  expect(JSON.stringify(second.modelDeploymentObservations)).not.toMatch(/message|headers|apiKey/)
})
