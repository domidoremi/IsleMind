import { act, render, within } from '@testing-library/react-native'
import { requestProviderFallbackConfirmation } from '@/modules/providers'
import { useChatFallbackConfirmation } from './useChatFallbackConfirmation'
import { createInstance } from 'i18next'
import type { AIProvider } from '@/types/providerContracts'

jest.mock('@/hooks/useAppTheme', () => ({
  useAppTheme: () => ({ colors: jest.requireActual('@/theme/colors').getColors('dark', 'animal-island-ui') }),
}))

jest.mock('@/modules/providers', () => jest.requireActual('@/modules/providers/providerFallbackConfirmation'))

it('binds only the visible conversation and cancels pending UI consent when it leaves', async () => {
  const confirm = jest.fn((input) => new Promise<boolean>((resolve) => input.signal.addEventListener('abort', () => resolve(false), { once: true })))
  const dialog = { confirm } as any
  const t = ((key: string) => key) as any
  function Harness({ active }: { active: boolean }) {
    useChatFallbackConfirmation({ active, conversationId: 'c', providers: [], dialog, t })
    return null
  }
  const view = await render(<Harness active />)
  const request = { conversationId: 'c', preferred: { providerId: 'a', model: 'A' }, candidate: { providerId: 'b', model: 'B' }, signal: new AbortController().signal }
  let result: Promise<boolean> | undefined
  await act(async () => { result = requestProviderFallbackConfirmation(request); await Promise.resolve() })
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'modelStatus.confirmFallbackTitle' }))
  const uiSignal = confirm.mock.calls[0][0].signal as AbortSignal
  await view.rerender(<Harness active={false} />)
  expect(await result).toBe(false)
  expect(uiSignal.aborted).toBe(true)
  expect(await requestProviderFallbackConfirmation(request)).toBe(false)
  await view.unmount()
})

it('distinguishes same-model recipients with the same connection name and host', async () => {
  const model = 'shared-model'
  const providers: AIProvider[] = [
    { id: 'private-id-b', name: 'Same connection', type: 'openai-compatible', enabled: true, apiKey: 'synthetic-key-b',
      baseUrl: 'https://shared.invalid:8443/private-b?key=synthetic-query-b', models: [model] },
    { id: 'private-id-a', name: 'Same connection', type: 'openai-compatible', enabled: true, apiKey: 'synthetic-key-a',
      baseUrl: 'https://shared.invalid:8443/private-a?key=synthetic-query-a', models: [model] },
  ]
  const confirm = jest.fn(async (_options: any) => false)
  function Harness() {
    useChatFallbackConfirmation({ active: true, conversationId: 'same-host', providers, dialog: { confirm } as any, t: ((key: string) => key) as any })
    return null
  }
  const view = await render(<Harness />)
  await act(async () => {
    expect(await requestProviderFallbackConfirmation({
      conversationId: 'same-host', preferred: { providerId: 'private-id-a', model },
      candidate: { providerId: 'private-id-b', model }, signal: new AbortController().signal,
    })).toBe(false)
  })
  const body = await render(confirm.mock.calls[0][0].renderBody())
  const preferred = within(body.getByTestId('fallback-disclosure-preferred'))
  const candidate = within(body.getByTestId('fallback-disclosure-candidate'))
  expect(preferred.queryByText('Same connection · shared.invalid:8443 · 1')).toBeTruthy()
  expect(candidate.getByText('Same connection · shared.invalid:8443 · 2')).toBeTruthy()
  expect(candidate.getByText(model)).toBeTruthy()
  expect(candidate.queryByText('shared.invalid:8443')).toBeNull()
  const content = JSON.stringify(body.toJSON())
  for (const hidden of ['private-id-', '/private-', 'synthetic-key-', 'synthetic-query-']) expect(content).not.toContain(hidden)
  await body.unmount(); await view.unmount()
})

it.each(['zh-CN', 'en', 'ja'])('identifies the exact recipient and request scope in %s without internal protocol or raw cost codes', async language => {
  const i18n = createInstance()
  const translation = require(`@/i18n/resources/${language}.json`)
  await i18n.init({ lng: language, resources: { [language]: { translation } }, interpolation: { escapeValue: false } })
  const confirm = jest.fn(async (_options: any) => false)
  const providers = [
    { id: 'a', name: 'Primary', type: 'openai', enabled: true, baseUrl: 'https://primary.example/v1', apiKey: 'secret-primary', models: ['long-primary-id'] },
    { id: 'b', name: 'Fallback', type: 'openai', enabled: true, baseUrl: 'https://name:secret-url@backup.example:8443/private?key=secret-query', apiKey: 'secret-backup', models: ['long-backup-id'] },
  ] as any
  function Harness() {
    useChatFallbackConfirmation({ active: true, conversationId: 'receipt', providers, dialog: { confirm } as any, t: i18n.t })
    return null
  }
  const view = await render(<Harness />)
  await act(async () => { await requestProviderFallbackConfirmation({
    conversationId: 'receipt', preferred: { providerId: 'a', model: 'long-primary-id' },
    candidate: { providerId: 'b', model: 'long-backup-id', protocolAdapterId: 'openai-chat', costTier: 'unknown', region: 'eu-west' },
    signal: new AbortController().signal,
  }) })
  const options = confirm.mock.calls[0][0]
  expect(options.renderBody).toEqual(expect.any(Function))
  const body = await render(options.renderBody())
  for (const text of ['Primary', 'long-primary-id', 'primary.example', 'Fallback', 'long-backup-id', 'backup.example:8443']) expect(body.getByText(text)).toBeTruthy()
  expect(body.getByText(i18n.t('modelStatus.fallbackScope'))).toBeTruthy()
  expect(body.getByText(i18n.t('modelStatus.fallbackRegion', { region: 'eu-west' }))).toBeTruthy()
  expect(body.getByText(i18n.t('modelStatus.costTier', { tier: i18n.t('modelStatus.costTiers.unknown') }))).toBeTruthy()
  const content = JSON.stringify(body.toJSON())
  for (const hidden of ['openai-chat', 'secret-primary', 'secret-backup', 'secret-url', 'secret-query']) expect(content).not.toContain(hidden)
  expect(body.queryByText('unknown')).toBeNull()
  await body.unmount(); await view.unmount()
})
