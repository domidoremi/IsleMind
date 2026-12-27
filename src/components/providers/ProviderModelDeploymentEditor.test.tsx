import { useState } from 'react'
import { act, fireEvent, render } from '@testing-library/react-native'
import type { AIProvider } from '@/types/providerContracts'
import { ProviderModelParameterEditor } from './ProviderModelParameterEditor'
import { modelDeploymentDrafts, parseModelDeploymentDrafts, type ProviderModelDeploymentDrafts } from './ProviderModelDeploymentEditor'
import { parseModelsDevCatalog, publishModelsDevCatalog } from '@/types/modelsDevCatalog'

jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal'), canonicalThemeId: 'minimal' }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: any) => options ? `${key} ${JSON.stringify(options)}` : key }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: { fine: 1.5, regular: 1.75, strong: 2 } }))

const provider: AIProvider = { id: 'relay', name: 'Relay', type: 'openai-compatible', presetId: 'custom-endpoint',
  baseUrl: 'https://example.invalid/v1', apiKey: '', enabled: true, models: ['actual', 'other'], modelAliases: [{ alias: 'Writing', model: 'actual' }] }
let latest: ProviderModelDeploymentDrafts
function Editor() {
  const [drafts, setDrafts] = useState<ProviderModelDeploymentDrafts>({ other: { contextWindow: '16000' } })
  latest = drafts
  return <ProviderModelParameterEditor provider={provider} models={['Writing', 'other']} initialModel="Writing"
    drafts={{ Writing: { maxTokens: '9999' } }} onChange={() => undefined} deploymentDrafts={drafts} onDeploymentChange={setDrafts} />
}

it('reopens tiny deployment limits without losing precision or changing other fields', () => {
  const decimals = '0.' + '0'.repeat(323) + '5'
  const draft = { actual: { maxTemperature: decimals, contextWindow: '12000', supportsTools: 'false', supportedParameters: '[]' } }
  const saved = parseModelDeploymentDrafts(draft)
  expect(saved?.models.actual.maxTemperature).toBe(Number.MIN_VALUE)
  expect(modelDeploymentDrafts(saved)).toEqual(draft)
  expect(parseModelDeploymentDrafts(modelDeploymentDrafts(saved))).toEqual(saved)
  expect(() => parseModelDeploymentDrafts({ actual: { maxTemperature: '1e-7' } })).toThrow('Invalid deployment limit.')
})

it.each(['__proto__', 'constructor', 'prototype'])('rejects a reserved model identity in deployment drafts: %s', model => {
  const drafts = { [model]: { contextWindow: '12000' }, ordinary: { maxOutputTokens: '1024' } }
  expect(() => parseModelDeploymentDrafts(drafts)).toThrow('Invalid model deployment configuration.')
  expect(drafts[model]).toEqual({ contextWindow: '12000' })
})

it('retains a valid model identity containing a reserved word in deployment drafts', () => {
  expect(parseModelDeploymentDrafts({ '__proto__-model': { contextWindow: '12000' }, ordinary: { maxOutputTokens: '1024' } })?.models)
    .toEqual({ '__proto__-model': { contextWindow: 12000 }, ordinary: { maxOutputTokens: 1024 } })
})

it('previews deployment constraints on real requests and keys alias edits to the actual model', async () => {
  const view = await render(<Editor />)
  await fireEvent.press(view.getByTestId('provider-deployment-toggle'))
  await fireEvent.changeText(view.getByTestId('provider-deployment-contextWindow'), '12000')
  await fireEvent.changeText(view.getByTestId('provider-deployment-maxOutputTokens'), '1024')
  expect(latest.actual).toEqual({ contextWindow: '12000', maxOutputTokens: '1024' })
  expect(latest.Writing).toBeUndefined()
  expect(view.getByTestId('provider-parameter-preview-maxTokens')).toHaveTextContent(/1024/)
  expect(view.getByTestId('provider-deployment-effective-contextWindow')).toHaveTextContent(/12000.*manual/)
  await fireEvent.press(view.getByTestId('provider-deployment-supportsTools-true'))
  expect(parseModelDeploymentDrafts(latest)?.models.actual.supportsTools).toBe(true)
  await fireEvent.press(view.getByTestId('provider-deployment-reset'))
  expect(latest).toEqual({ other: { contextWindow: '16000' } })
})

it('keeps invalid drafts editable while preventing them from becoming saved metadata', async () => {
  const view = await render(<Editor />)
  await fireEvent.press(view.getByTestId('provider-deployment-toggle'))
  await fireEvent.changeText(view.getByTestId('provider-deployment-contextWindow'), '-2')
  expect(view.getByRole('alert')).toHaveTextContent('modelDeployment.invalid')
  expect(() => parseModelDeploymentDrafts(latest)).toThrow()
  expect(view.getByTestId('provider-deployment-contextWindow').props.editable).toBe(true)
})

it('refreshes effective limits and request previews when the reference catalog changes, without saving drafts', async () => {
  const id = 'reference-chat'
  const saved: AIProvider = { ...provider, type: 'openai', baseUrl: 'https://api.openai.com/v1', models: [id], modelAliases: [] }
  const onChange = jest.fn()
  const before = JSON.stringify(saved)
  const view = await render(<ProviderModelParameterEditor provider={saved} models={[id]}
    drafts={{ [id]: { maxTokens: '9000' } }} onChange={onChange} deploymentDrafts={{}} onDeploymentChange={onChange} />)
  await fireEvent.press(view.getByTestId('provider-deployment-toggle'))
  try {
    await act(async () => publishModelsDevCatalog(parseModelsDevCatalog({ openai: { id: 'openai', models: {
      [id]: { id, last_updated: '2026-11-24', limit: { context: 65536, output: 1024 } },
    } } }, Date.UTC(2026, 10, 26))))
    expect(view.getByTestId('provider-deployment-effective-contextWindow')).toHaveTextContent(/65536.*models\.dev/)
    expect(view.getByTestId('provider-deployment-effective-maxOutputTokens')).toHaveTextContent(/1024.*models\.dev.*2026-11-24/)
    expect(view.getByTestId('provider-parameter-preview-maxTokens')).toHaveTextContent(/1024/)
    expect(onChange).not.toHaveBeenCalled()
    expect(JSON.stringify(saved)).toBe(before)
  } finally { await act(async () => publishModelsDevCatalog(undefined)); await view.unmount() }
})
