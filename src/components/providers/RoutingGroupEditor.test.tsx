import { fireEvent, render, within, waitFor } from '@testing-library/react-native'
import { Platform } from 'react-native'
import { RoutingGroupEditor } from './RoutingGroupEditor'
import { RoutingPlanFlow } from './RoutingPlanFlow'
import type { AIProvider, ProviderCredentialGroup } from '@/types/providerContracts'
import type { ModelRoutingPlan } from '@/core/modelRoutingPlan'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { count?: number }) => values?.count === undefined ? key : `${key}:${values.count}` }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: jest.requireActual('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('@/components/ui/AppIcon', () => ({ AppIcon: () => null }))
jest.mock('@/store/settingsStore', () => {
  const hydrateProviderKey = async (_id: string, options: { providers: AIProvider[] }) => options.providers[0]
  return { useSettingsStore: (select: (state: unknown) => unknown) => select({ hydrateProviderKey }) }
})
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text } = jest.requireActual('react-native')
  return { IslePressable: Pressable, IsleButton: ({ label, ...props }: any) => <Pressable {...props}><Text>{label}</Text></Pressable> }
})

const key = (id: string, extra: Partial<ProviderCredentialGroup> = {}): ProviderCredentialGroup => ({ id, label: id, apiKey: 'synthetic-' + id, enabled: true, ...extra })
const provider = (id: string, credentialGroups: ProviderCredentialGroup[]): AIProvider => ({ id, name: 'Same connection', type: 'openai-compatible',
  apiKey: '', enabled: true, baseUrl: `http://localhost:${id === 'a' ? 8096 : 8093}/v1`, models: ['Model'], enabledModels: ['alias'],
  modelAliases: [{ alias: 'alias', model: 'Model' }], credentialGroups })
const plan: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'group', name: 'Exact group', mode: 'group',
  primary: { providerId: 'a', model: 'alias' }, crossProvider: 'ask',
  group: { model: 'Model', strategy: 'priority', members: [{ providerId: 'a', model: 'alias' }] } }

it('counts only enabled credential owners with nonempty keys for the exact upstream model', async () => {
  const a = provider('a', [key('owner', { availableModels: ['Model'] }), key('unknown'), key('empty', { availableModels: [], modelCatalogKnown: true }),
    key('case', { availableModels: ['model'] }), key('alias-only', { availableModels: ['alias'] }),
    key('disabled', { availableModels: ['Model'], enabled: false }), key('blank', { availableModels: ['Model'], apiKey: ' ' })])
  const view = await render(<RoutingGroupEditor plan={plan} providers={[a]} busy={false} onChange={jest.fn()} />)
  await waitFor(() => expect(within(view.getByTestId('routing-group-member-a')).getByText(/routing.memberKeys:1/)).toBeTruthy())
  const disabledOwner = { ...a, credentialGroups: a.credentialGroups!.map(item => item.id === 'owner' ? { ...item, enabled: false } : item) }
  await view.rerender(<RoutingGroupEditor plan={plan} providers={[disabledOwner]} busy={false} onChange={jest.fn()} />)
  await waitFor(() => expect(within(view.getByTestId('routing-group-member-a')).getByText(/routing.memberKeys:0/)).toBeTruthy())
})

it('preserves manual-model eligibility when no key owns the upstream model', async () => {
  const a = provider('a', [key('empty', { availableModels: [], modelCatalogKnown: true }), key('unknown')])
  const view = await render(<RoutingGroupEditor plan={plan} providers={[a]} busy={false} onChange={jest.fn()} />)
  await waitFor(() => expect(within(view.getByTestId('routing-group-member-a')).getByText(/routing.memberKeys:2/)).toBeTruthy())
})

it('excludes a confirmed empty catalog when the model was not added manually', async () => {
  const a = { ...provider('a', [key('empty', { availableModels: [], modelCatalogKnown: true }), key('unknown')]), modelAliases: [], enabledModels: ['Model'] }
  const direct = { ...plan, primary: { providerId: 'a', model: 'Model' }, group: { ...plan.group!, members: [{ providerId: 'a', model: 'Model' }] } }
  const view = await render(<RoutingGroupEditor plan={direct} providers={[a]} busy={false} onChange={jest.fn()} />)
  await waitFor(() => expect(within(view.getByTestId('routing-group-member-a')).getByText(/routing.memberKeys:1/)).toBeTruthy())
})

it('distinguishes same-name members in both checkbox names and route previews', async () => {
  const connections = [provider('a', [key('a', { availableModels: ['Model'] })]), provider('b', [key('b', { availableModels: ['Model'] })])]
  const view = await render(<RoutingGroupEditor plan={plan} providers={connections} busy={false} onChange={jest.fn()} />)
  await waitFor(() => expect(view.getByLabelText('Same connection · localhost:8096 · alias · routing.memberKeys:1')).toBeTruthy())
  await waitFor(() => expect(view.getByLabelText('Same connection · localhost:8093 · alias · routing.memberKeys:1')).toBeTruthy())
  await view.rerender(<RoutingPlanFlow plan={{ ...plan, group: { ...plan.group!, members: [plan.primary, { providerId: 'b', model: 'alias' }] } }} providers={connections} />)
  expect(view.getByText('01 · Same connection · localhost:8096')).toBeTruthy()
  expect(view.getByText('02 · Same connection · localhost:8093')).toBeTruthy()
})

it('announces that a selected connection is unavailable while allowing removal', async () => {
  const a = { ...provider('a', [key('owner', { availableModels: ['Model'] })]), enabled: false }
  const onChange = jest.fn()
  const view = await render(<RoutingGroupEditor plan={plan} providers={[a]} busy={false} onChange={onChange} />)
  const member = view.getByTestId('routing-group-member-a')
  expect(within(member).getByText(/routing\.memberUnavailable/)).toBeTruthy()

  const checkbox = view.getByRole('checkbox', { name: /routing\.memberUnavailable$/, checked: true })
  expect(checkbox).toBeEnabled()
  await fireEvent.press(checkbox)
  expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ group: { ...plan.group, members: [] } }))
})

it('marks a saved alias unavailable when its only catalog owner is disabled, then recovers the same member', async () => {
  const a = provider('a', [key('owner', { availableModels: ['Model'], enabled: false }), key('unlisted')])
  const b = provider('b', [key('survivor', { availableModels: ['Model'] })])
  const saved = { ...plan, group: { ...plan.group!, members: [plan.primary, { providerId: 'b', model: 'alias' }] } }
  const onChange = jest.fn()
  const editor = (first: AIProvider) => <RoutingGroupEditor plan={saved} providers={[first, b]} busy={false} onChange={onChange} />
  const view = await render(editor(a))
  const member = () => view.getByTestId('routing-group-member-a')
  await waitFor(() => expect(within(member()).getByText(/routing.memberKeys:0/)).toBeTruthy())
  const unavailable = view.getByRole('checkbox', { name: /localhost:8096.*routing\.memberUnavailable$/, checked: true })
  expect(unavailable).toBeEnabled()
  expect(within(view.getByTestId('routing-group-member-b')).queryByText(/routing\.memberUnavailable/)).toBeNull()

  const reenabled = { ...a, credentialGroups: [key('owner', { availableModels: ['Model'] }), a.credentialGroups![1]] }
  await view.rerender(editor(reenabled))
  await waitFor(() => expect(within(member()).getByText(/routing.memberKeys:1/)).toBeTruthy())
  expect(within(member()).queryByText(/routing\.memberUnavailable/)).toBeNull()
  expect(member()).toHaveProp('accessibilityState', { checked: true, disabled: false })
  expect(onChange).not.toHaveBeenCalled()
})

it('toggles a Web member once with Space without scrolling or toggling a disabled member', async () => {
  const platform = jest.replaceProperty(Platform, 'OS', 'web')
  const onChange = jest.fn()
  const props = { plan, providers: [provider('a', [key('owner')])], onChange }
  const view = await render(<RoutingGroupEditor {...props} busy={false} />)
  try {
    const member = () => view.getByTestId('routing-group-member-a')
    const preventDefault = jest.fn(), stopPropagation = jest.fn()
    await fireEvent(member(), 'keyDown', { key: ' ', preventDefault, stopPropagation })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(stopPropagation).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ group: { ...plan.group, members: [] } }))
    await fireEvent(member(), 'keyDown', { key: ' ', repeat: true, preventDefault, stopPropagation })
    await fireEvent(member(), 'keyDown', { key: 'Enter', preventDefault, stopPropagation })
    await view.rerender(<RoutingGroupEditor {...props} busy />)
    await fireEvent(member(), 'keyDown', { key: ' ', preventDefault, stopPropagation })
    expect(onChange).toHaveBeenCalledTimes(1)
  } finally { await view.unmount(); platform.restore() }
})
