import type { AIProvider } from '@/types/providerContracts'
import type { Conversation } from '@/types/chatContracts'
import type { ModelRoutingPlan } from '@/core/modelRoutingPlan'
import { confirmConversationModelSwitch } from './chatModelActions'

const mockLocked = jest.fn()
const mockStreaming = jest.fn()
const mockAccess = jest.fn()

jest.mock('@/services/conversationLock', () => ({
  isConversationLocked: (...args: unknown[]) => mockLocked(...args),
}))
jest.mock('@/services/chatStreamLifecycle', () => ({
  hasActiveStream: (...args: unknown[]) => mockStreaming(...args),
}))
jest.mock('@/bootstrap/providerModelAccess', () => ({
  resolveProviderModelAliasAccess: (...args: unknown[]) => mockAccess(...args),
}))

beforeEach(() => {
  jest.clearAllMocks()
  mockLocked.mockReturnValue(false)
  mockStreaming.mockReturnValue(false)
  mockAccess.mockReturnValue({ allowed: true })
})

function options() {
  return {
    activeConversation: { id: 'chat', providerId: 'current', model: 'current-model' } as Conversation,
    nextProvider: { id: 'next', name: 'Next connection' } as AIProvider,
    nextModel: 'next-model',
    modelAccessSettings: {},
    setShowOptions: jest.fn(),
    switchConversationModel: jest.fn(() => true),
    dialog: { toast: jest.fn() },
    t: ((key: string) => key) as never,
  }
}

it.each(['locked', 'streaming', 'policy', 'switch'] as const)(
  'leaves selection open when a model switch is rejected by %s',
  reason => {
    const input = options()
    if (reason === 'locked') mockLocked.mockReturnValue(true)
    if (reason === 'streaming') mockStreaming.mockReturnValue(true)
    if (reason === 'policy') mockAccess.mockReturnValue({ allowed: false })
    if (reason === 'switch') input.switchConversationModel.mockReturnValue(false)

    expect(confirmConversationModelSwitch(input)).toBe(false)
    expect(input.setShowOptions).not.toHaveBeenCalled()
    expect(input.dialog.toast).not.toHaveBeenCalled()
    if (reason !== 'switch') expect(input.switchConversationModel).not.toHaveBeenCalled()
  },
)

it('returns success without a redundant toast after the model binding changes', () => {
  const input = options()
  expect(confirmConversationModelSwitch(input)).toBe(true)
  expect(input.switchConversationModel).toHaveBeenCalledWith('chat', 'next', 'next-model')
  expect(input.setShowOptions).toHaveBeenCalledWith(false)
  expect(input.dialog.toast).not.toHaveBeenCalled()
})

it('keeps same-model selections behind the validated store boundary', () => {
  const input = options()
  input.nextProvider.id = input.activeConversation.providerId!
  input.nextModel = input.activeConversation.model!
  expect(confirmConversationModelSwitch(input)).toBe(true)
  expect(input.switchConversationModel).toHaveBeenCalledWith('chat', 'current', 'current-model')
  expect(input.setShowOptions).toHaveBeenCalledWith(false)
  expect(input.dialog.toast).not.toHaveBeenCalled()
})

function group(): ModelRoutingPlan {
  return { schema: 'islemind.model-routing-plan.v1', id: 'group', name: 'Shared model', mode: 'group',
    primary: { providerId: 'current', model: 'current-model' }, crossProvider: 'ask',
    group: { model: 'current-model', strategy: 'round-robin', members: [
      { providerId: 'current', model: 'current-model' }, { providerId: 'next', model: 'current-model' },
    ] } }
}

it.each(['strategy', 'consent'] as const)('keeps the selected group open after a validated %s adjustment', field => {
  const input = options(), current = group()
  input.activeConversation.routingPlan = current
  input.nextModel = 'current-model'
  const routingPlan = field === 'strategy' ? { ...current, group: { ...current.group!, strategy: 'health-first' as const } }
    : { ...current, crossProvider: 'allow' as const }
  expect(confirmConversationModelSwitch({ ...input, routingPlan, intent: 'routing-preference' })).toBe(true)
  expect(input.switchConversationModel).toHaveBeenCalledWith('chat', 'next', 'current-model', { routingPlan })
  expect(input.setShowOptions).not.toHaveBeenCalled()
})

it.each(['locked', 'streaming', 'policy', 'switch'] as const)('rejects a routing preference at the %s boundary', reason => {
  const input = options(), routingPlan = group()
  input.activeConversation.routingPlan = routingPlan
  if (reason === 'locked') mockLocked.mockReturnValue(true)
  if (reason === 'streaming') mockStreaming.mockReturnValue(true)
  if (reason === 'policy') mockAccess.mockReturnValue({ allowed: false })
  if (reason === 'switch') input.switchConversationModel.mockReturnValue(false)
  expect(confirmConversationModelSwitch({ ...input, routingPlan, intent: 'routing-preference' })).toBe(false)
  expect(input.setShowOptions).not.toHaveBeenCalled()
  if (reason !== 'switch') expect(input.switchConversationModel).not.toHaveBeenCalled()
})

it.each(['same-group', 'different-group', 'changed-members'] as const)('closes after selecting %s as a model choice', kind => {
  const input = options(), current = group()
  input.activeConversation.routingPlan = current
  const routingPlan = kind === 'different-group' ? { ...current, id: 'other' }
    : kind === 'changed-members' ? { ...current, group: { ...current.group!, members: current.group!.members.slice(0, 1) } } : current
  expect(confirmConversationModelSwitch({ ...input, routingPlan, ...(kind === 'same-group' ? {} : { intent: 'routing-preference' as const }) })).toBe(true)
  expect(input.setShowOptions).toHaveBeenCalledWith(false)
})
