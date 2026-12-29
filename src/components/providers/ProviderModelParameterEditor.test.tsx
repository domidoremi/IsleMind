import { useImperativeHandle, useLayoutEffect, useState } from 'react'
import { act, fireEvent, render } from '@testing-library/react-native'
import { Platform, type View, type ViewProps } from 'react-native'
import type { AIProvider } from '@/types/providerContracts'
import { CANONICAL_THEME_IDS, type CanonicalThemeId } from '@/types/settingsContracts'
import { providerRequestSerializer } from '@/bootstrap/providerRequestBinding'
import { resolveProviderModelParametersForDispatch } from '@/bootstrap/providerModelParameterRuntime'
import { modelParameterDrafts, parseModelParameterDrafts, ProviderModelParameterEditor, type ProviderModelParameterDrafts } from './ProviderModelParameterEditor'

let mockTheme: CanonicalThemeId = 'minimal'
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', mockTheme), canonicalThemeId: mockTheme }) }))
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: any) => options ? `${key} ${JSON.stringify(options)}` : key }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null, appIconStroke: { fine: 1.5, regular: 1.75, strong: 2 } }))

const models = Array.from({ length: 52 }, (_, i) => `model-${String(i).padStart(2, '0')}`)
const provider: AIProvider = {
  id: 'one', name: 'One connection', type: 'openai-compatible', apiKey: '', enabled: true,
  baseUrl: 'https://hidden:credential@example.test:8443/v1?token=private', models,
  modelAliases: [{ alias: 'Writing', model: models[0] }],
  modelConfigs: [{ id: models[0], name: 'Writing model', provider: 'openai-compatible', contextWindow: 128000,
    maxTokens: 128000, maxOutputTokens: 8192, defaultMaxTokens: 4096, supportsVision: false, supportsFiles: false,
    supportedParameters: ['temperature', 'top_p', 'max_tokens'], source: 'remote' }],
}
let latest: ProviderModelParameterDrafts
function Editor({ items = models, initialModel = models[0], onSelect }: { items?: string[]; initialModel?: string; onSelect?: () => void }) {
  const [drafts, setDrafts] = useState<ProviderModelParameterDrafts>({ [models[1]]: { temperature: '0.4' } })
  const [selected, setSelected] = useState(initialModel)
  latest = drafts
  return <ProviderModelParameterEditor provider={provider} models={items} selectedModel={selected} onSelectedModelChange={model => {
    onSelect?.()
    setSelected(model)
  }}
    drafts={drafts} onChange={setDrafts} />
}
beforeEach(() => { mockTheme = 'minimal' })
afterEach(() => jest.restoreAllMocks())

it('reopens tiny model parameters as editable decimals without rounding', () => {
  const saved = parseModelParameterDrafts({ first: { temperature: '0.000000125', topP: '0.0000001' },
    other: { topP: '0.000001', temperature: '0', topK: '20' } })
  const drafts = modelParameterDrafts(saved)
  expect(drafts.first).toEqual({ temperature: '0.000000125', topP: '0.0000001' })
  expect(drafts.other).toEqual({ topP: '0.000001', temperature: '0', topK: '20' })
  expect(parseModelParameterDrafts(drafts)).toEqual(saved)
  expect(() => parseModelParameterDrafts({ first: { topP: '1e-7' } })).toThrow('Invalid model parameter draft.')
})

it.each(['__proto__', 'constructor', 'prototype'])('rejects a reserved model identity in parameter drafts: %s', model => {
  const drafts = { [model]: { temperature: '0.5' }, ordinary: { maxTokens: '1024' } }
  expect(() => parseModelParameterDrafts(drafts)).toThrow('Invalid saved model parameters.')
  expect(drafts[model]).toEqual({ temperature: '0.5' })
})

it('retains a valid model identity containing a reserved word in parameter drafts', () => {
  expect(parseModelParameterDrafts({ '__proto__-model': { temperature: '0.5' }, ordinary: { maxTokens: '1024' } })?.models)
    .toEqual({ '__proto__-model': { temperature: 0.5 }, ordinary: { maxTokens: 1024 } })
})

function mockWebPicker() {
  jest.replaceProperty(Platform, 'OS', 'web')
  const body = {}, option = {}, outside = {}
  const ownerDocument = { body, activeElement: body }
  const trigger = { isConnected: true, focus: jest.fn(() => { ownerDocument.activeElement = trigger }) }
  const root = { querySelector: (selector: string) => selector === '[data-testid="provider-parameter-choose-model"]' ? trigger : null }
  const picker = { ownerDocument, contains: (element: object | null) => element === option }
  const native = require('react-native') as typeof import('react-native')
  const OriginalView = native.View
  function PickerHost({ ref, ...props }: ViewProps & { ref?: React.Ref<View> }) {
    const host = props.testID === 'provider-parameter-picker' ? picker : root
    useImperativeHandle(ref, () => host as unknown as View)
    useLayoutEffect(() => () => {
      if (host === picker && picker.contains(ownerDocument.activeElement)) ownerDocument.activeElement = body
    }, [host])
    return <OriginalView {...props} />
  }
  jest.spyOn(native, 'View', 'get').mockReturnValue(function FocusHost(props: ViewProps & { ref?: React.Ref<View> }) {
    return props.testID === 'provider-model-parameters' || props.testID === 'provider-parameter-picker'
      ? <PickerHost {...props} /> : <OriginalView {...props} />
  } as unknown as typeof View)
  return { body, ownerDocument, option, outside, trigger }
}

it('keeps connection identity limited to origin and resolves a selected alias without changing its override key', async () => {
  const view = await render(<Editor items={['Writing', ...models]} initialModel="Writing" />)
  expect(view.getByTestId('provider-parameter-identity')).toHaveTextContent(/https:\/\/example\.test:8443/)
  expect(view.getByTestId('provider-parameter-identity')).not.toHaveTextContent(/hidden|credential|private/)
  expect(view.getByTestId('provider-parameter-identity')).toHaveTextContent(/modelConfiguration.upstream/)
  await fireEvent.changeText(view.getByTestId('provider-parameter-temperature'), '0.7')
  expect(latest.Writing).toEqual({ temperature: '0.7' })
  expect(latest[models[0]]).toBeUndefined()
})

it('reaches all models through paging and search, retaining independent drafts and a scoped reset', async () => {
  const view = await render(<Editor />)
  await fireEvent.changeText(view.getByTestId('provider-parameter-temperature'), '0.8')
  await fireEvent.press(view.getByTestId('provider-parameter-choose-model'))
  await fireEvent.press(view.getByRole('button', { name: 'providerSettings.nextModelPage' }))
  expect(view.getByTestId('provider-parameter-choice-model-30')).toBeTruthy()
  await fireEvent.changeText(view.getByTestId('provider-parameter-search'), 'model-51')
  await fireEvent.press(view.getByTestId('provider-parameter-choice-model-51'))
  expect(view.queryByTestId('provider-parameter-picker')).toBeNull()
  await fireEvent.changeText(view.getByTestId('provider-parameter-temperature'), '0.6')
  await fireEvent.press(view.getByTestId('provider-parameter-reset'))
  expect(latest).toEqual({ [models[0]]: { temperature: '0.8' }, [models[1]]: { temperature: '0.4' } })
})

it.each([
  { activation: 'keyboard', focusBefore: 'option', focusAfter: 'trigger', detail: 0 },
  { activation: 'pointer with focus', focusBefore: 'option', focusAfter: 'trigger', detail: 1 },
  { activation: 'pointer without focus', focusBefore: 'body', focusAfter: 'body', detail: 1 },
  { activation: 'selection hands off focus', focusBefore: 'option', focusAfter: 'outside', detail: 0 },
] as const)('closes the Web picker after $activation without losing or stealing focus', async ({ activation, focusBefore, focusAfter, detail }) => {
  const web = mockWebPicker()
  const view = await render(<Editor onSelect={() => {
    if (activation === 'selection hands off focus') web.ownerDocument.activeElement = web.outside
  }} />)
  await fireEvent.press(view.getByTestId('provider-parameter-choose-model'))
  web.ownerDocument.activeElement = web[focusBefore]
  await fireEvent(view.getByTestId('provider-parameter-choice-model-01'), 'press', { nativeEvent: { type: 'click', detail } })
  expect(view.queryByTestId('provider-parameter-picker')).toBeNull()
  expect(view.getByTestId('provider-parameter-model')).toHaveTextContent('Model 01')
  expect(web.ownerDocument.activeElement).toBe(web[focusAfter])
  expect(web.trigger.focus).toHaveBeenCalledTimes(focusAfter === 'trigger' ? 1 : 0)
})

it('distinguishes invalid input, policy constraints and omitted unsupported parameters', async () => {
  const view = await render(<Editor />)
  await fireEvent.changeText(view.getByTestId('provider-parameter-maxTokens'), '99999')
  expect(view.getByTestId('provider-parameter-preview-maxTokens')).toHaveTextContent(/8192/)
  expect(view.getByTestId('provider-parameter-preview-maxTokens')).toHaveTextContent(/modelConfiguration.constrained/)
  expect(latest[models[0]].maxTokens).toBe('99999')
  await fireEvent.changeText(view.getByTestId('provider-parameter-temperature'), '2.5')
  expect(view.getByTestId('provider-parameter-preview-temperature')).toHaveTextContent('usage.parameterInvalid')
  expect(view.getByTestId('provider-parameter-preview-maxTokens')).toHaveTextContent(/modelConfiguration.awaitValid/)
  await fireEvent.changeText(view.getByTestId('provider-parameter-temperature'), '0.5')
  await fireEvent.press(view.getByRole('button', { name: /usage.showUnsupportedParameters/ }))
  expect(view.getByTestId('provider-parameter-topK').props.editable).toBe(false)
  expect(view.getByTestId('provider-parameter-preview-topK')).toHaveTextContent(/modelConfiguration.omitted/)
})

it('previews the chosen connection protocol even when the model catalog prefers Responses', async () => {
  const model = models[0]
  const compatibleProvider: AIProvider = {
    ...provider, baseUrl: 'https://connection-fixture.invalid/v1', models: [model],
    modelConfigs: [{ ...provider.modelConfigs![0], preferredEndpoint: 'responses' }],
  }
  const drafts = { [model]: { maxTokens: '712' } }
  const request = resolveProviderModelParametersForDispatch({
    provider: { ...compatibleProvider, modelParameterOverrides: {
      schema: 'islemind.provider-model-parameters.v1', models: { [model]: { maxTokens: 712 } },
    } },
    model, messages: [{ role: 'user' as const, content: 'Synthetic settings check' }],
    generationParameterSources: { maxTokens: 'provider-default' },
  })
  const { body, decision } = providerRequestSerializer.serialize(request)
  expect(decision.payloadPlan.generationParameters?.endpoint).toBe('openai-chat')
  expect(body).toMatchObject({ max_tokens: 712 })
  expect(body).not.toHaveProperty('max_output_tokens')

  const view = await render(<ProviderModelParameterEditor provider={compatibleProvider} models={[model]} drafts={drafts} onChange={jest.fn()} />)
  const field = view.getByTestId('provider-parameter-maxTokens')
  expect(field).toHaveProp('editable', true)
  const preview = view.getByTestId('provider-parameter-preview-maxTokens')
  expect(preview).toHaveTextContent(/modelConfiguration\.previewValue \{"value":712\}/)
  expect(preview).toHaveTextContent(/modelConfiguration\.reason\.explicit-value/)
})

it('keeps the live field, draft and selected model through all theme expressions', async () => {
  const view = await render(<Editor />)
  await fireEvent.changeText(view.getByTestId('provider-parameter-temperature'), '0.73')
  const field = view.getByTestId('provider-parameter-temperature')
  for (const family of CANONICAL_THEME_IDS) {
    mockTheme = family
    await act(() => view.rerender(<Editor />))
    expect(view.getByTestId('provider-parameter-temperature')).toBe(field)
    expect(view.getByTestId('provider-parameter-temperature').props.value).toBe('0.73')
    expect(view.getByTestId('provider-parameter-model')).toHaveTextContent('Writing model')
  }
})
