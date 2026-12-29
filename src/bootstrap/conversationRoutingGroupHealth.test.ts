import type { TFunction } from 'i18next'

import { resolveConversationHealth } from '@/components/chat/conversationHealth'
import type { ModelRoutingPlan } from '@/core/modelRoutingPlan'
import type { Conversation } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'

const t = ((key: string) => key) as TFunction
const model = 'owned-health-shared'

function fixture() {
  const providers: AIProvider[] = ['b', 'a', 'c'].map(id => ({
    id, name: id, type: 'openai-compatible', enabled: true, apiKey: 'owned-health-' + id,
    baseUrl: 'http://127.0.0.1:8213/' + id + '/v1', wireProtocol: 'openai-compatible',
    models: [model], enabledModels: [id === 'c' ? 'owned-health-alias' : model],
    modelCatalogKnown: true,
    ...(id === 'c' ? { modelAliases: [{ alias: 'owned-health-alias', model }] } : {}),
    credentialGroups: [1, 2].map(index => ({ id: id + '-key-' + index, label: 'Key ' + index,
      enabled: true, apiKey: 'owned-health-' + id + '-' + index, availableModels: [model], modelCatalogKnown: true })),
    credentialSelection: { strategy: 'least-recently-used', preferredGroupId: id + '-key-2' },
  }))
  const plan: ModelRoutingPlan = { schema: 'islemind.model-routing-plan.v1', id: 'owned-health-group',
    name: 'Owned health group', mode: 'group', primary: { providerId: 'b', model }, crossProvider: 'ask',
    group: { model, strategy: 'round-robin', members: providers.map(provider => ({
      providerId: provider.id, model: provider.id === 'c' ? 'owned-health-alias' : model,
    })) } }
  const conversation = { id: 'owned-health-chat', providerId: 'b', model, providerModelMode: 'manual', routingPlan: plan } as Conversation
  const hydrate = jest.fn(async (id: string) => providers.find(provider => provider.id === id) ?? null)
  return { providers, plan, conversation, hydrate }
}

const legacyAzureUrl = 'https://owned-health.openai.azure.com/openai/deployments/old'

it('explains the Azure chat URL requirement before a message is sent', async () => {
  const f = fixture()
  f.conversation.routingPlan = undefined
  f.providers[0].baseUrl = legacyAzureUrl
  await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t)).resolves.toMatchObject({
    code: 'endpoint_unavailable', providerId: 'b', description: expect.stringContaining('/openai/v1'),
  })
})

it.each([
  'https://owned-health.openai.azure.com/openai/v1',
  'https://us-central1-aiplatform.googleapis.com/v1/projects/owned/locations/us-central1/endpoints/openapi',
])('checks chat support independently of model discovery for %s', async baseUrl => {
  const f = fixture()
  f.conversation.routingPlan = undefined
  f.providers[0].baseUrl = baseUrl
  await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t)).resolves.toMatchObject({ code: null, providerId: 'b' })
})

it('continues checking the group past an unsupported hosted route without changing the preferred member', async () => {
  const f = fixture()
  f.providers[0].baseUrl = legacyAzureUrl
  const before = JSON.stringify(f)
  await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t)).resolves.toMatchObject({ code: null, providerId: 'a' })
  expect(f.hydrate.mock.calls).toEqual([['b'], ['a']])
  expect(JSON.stringify(f)).toBe(before)
})

it('checks Bedrock Runtime with the eligible model credential rather than the cached primary', async () => {
  const f = fixture()
  f.conversation.routingPlan = undefined
  const provider = f.providers[0]
  provider.baseUrl = 'https://bedrock-runtime.us-east-1.amazonaws.com'
  const credentials = JSON.stringify({ accessKeyId: 'fixture-id', secretAccessKey: 'fixture-value' })
  const [disabled, eligible] = provider.credentialGroups ?? []
  disabled.enabled = false
  eligible.apiKey = credentials
  await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t)).resolves.toMatchObject({ code: null })

  provider.apiKey = credentials
  eligible.apiKey = 'not-runtime-credentials'
  await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t)).resolves.toMatchObject({
    code: 'endpoint_unavailable', description: expect.stringContaining('Bedrock'),
  })
})

it('reports a configured group when its preferred provider is disabled and another member remains available', async () => {
  const f = fixture()
  f.providers[0].enabled = false
  const before = JSON.stringify(f)
  await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t)).resolves.toMatchObject({ code: null, providerId: 'a' })
  expect(f.hydrate).not.toHaveBeenCalledWith('b')
  expect(JSON.stringify(f)).toBe(before)
})

it('accepts the exact upstream alias from a saved member when the preferred provider was removed', async () => {
  const f = fixture()
  f.providers.splice(0, 2)
  await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t)).resolves.toMatchObject({ code: null, providerId: 'c' })
})

it('skips a member with all keys disabled, including its cached primary key', async () => {
  const f = fixture()
  f.providers[0].credentialGroups!.forEach(key => { key.enabled = false })
  f.providers[1].enabled = false
  await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t)).resolves.toMatchObject({ code: null, providerId: 'c' })
})

it('retains configured status when only the preferred key is disabled and the other key can use the model', async () => {
  const f = fixture()
  f.providers[0].credentialGroups![1].enabled = false
  f.providers[1].enabled = false
  f.providers[2].enabled = false
  await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t)).resolves.toMatchObject({ code: null, providerId: 'b' })
})

it.each(['wrong-upstream', 'unselected-model', 'disabled', 'missing-key', 'wrong-key-model'] as const)(
  'does not hide a group issue with an ineligible %s member', async reason => {
    const f = fixture()
    f.providers[0].enabled = false
    f.providers[1].enabled = false
    const candidate = f.providers[2]
    if (reason === 'wrong-upstream') candidate.modelAliases![0].model = 'different-upstream-model'
    if (reason === 'unselected-model') candidate.enabledModels = []
    if (reason === 'disabled') candidate.enabled = false
    if (reason === 'missing-key') {
      candidate.apiKey = ''
      candidate.credentialGroups!.forEach(key => { key.apiKey = '' })
    }
    if (reason === 'wrong-key-model') {
      candidate.credentialGroups![0].availableModels = ['another-model']
      candidate.credentialGroups![1].enabled = false
    }
    await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t)).resolves.toMatchObject({ code: 'disabled_provider', providerId: 'b' })
  },
)

it('retains the group issue when its only enabled member is excluded by access policy', async () => {
  const f = fixture()
  f.providers[0].enabled = false
  f.providers[1].enabled = false
  await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t, { providerBlocklist: ['c'] }))
    .resolves.toMatchObject({ code: 'disabled_provider', providerId: 'b' })
})

it('does not use an unrelated provider outside the saved group', async () => {
  const f = fixture()
  f.providers[0].enabled = false
  f.plan.group!.members = [f.plan.primary]
  await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t)).resolves.toMatchObject({ code: 'disabled_provider', providerId: 'b' })
  expect(f.hydrate).not.toHaveBeenCalled()
})

it.each(['fixed', 'fallback'] as const)('retains the selected-provider issue for a %s plan', async mode => {
  const f = fixture()
  f.providers[0].enabled = false
  f.conversation.routingPlan = { ...f.plan, mode, group: undefined, backup: { providerId: 'a', model } }
  await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t)).resolves.toMatchObject({ code: 'disabled_provider', providerId: 'b' })
})

it.each(['plain', 'fixed', 'fallback'] as const)('rejects a cached key when every model key is disabled for a %s target', async mode => {
  const f = fixture()
  f.providers[0].manualModels = [model]
  f.providers[0].credentialGroups!.forEach(key => { key.enabled = false })
  f.conversation.routingPlan = mode === 'plain' ? undefined
    : { ...f.plan, mode, group: undefined, backup: { providerId: 'a', model } }
  const before = JSON.stringify(f.providers)
  await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t)).resolves.toMatchObject({ code: 'missing_key', providerId: 'b' })
  expect(f.hydrate).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(f.providers)).toBe(before)
})

it.each(['plain', 'alias'] as const)('accepts another eligible key without advancing selection for a %s target', async target => {
  const f = fixture()
  f.conversation.routingPlan = undefined
  f.providers[0].apiKey = ''
  f.providers[0].credentialGroups![1].enabled = false
  if (target === 'alias') {
    f.conversation.model = 'owned-health-alias'
    f.providers[0].modelAliases = [{ alias: 'owned-health-alias', model }]
    f.providers[0].enabledModels = ['owned-health-alias']
  }
  const before = JSON.stringify(f.providers)
  await expect(resolveConversationHealth(f.conversation, f.providers, f.hydrate, t)).resolves.toMatchObject({ code: null, providerId: 'b' })
  expect(f.hydrate).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(f.providers)).toBe(before)
})
