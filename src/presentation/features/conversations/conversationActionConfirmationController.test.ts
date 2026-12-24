import type { Conversation, Message } from '@/types/chatContracts'
import type { ConversationChatWorkflowReplyStartLifecycle } from '@/modules/conversations'
import type { ConversationToolCatalogManifest } from '@/modules/integrations'
import type { WorkflowMessagePendingAction } from '@/modules/tasks'
import { resolveConfirmedPendingActionTool } from './workflowActionPolicy'
import {
  createConversationActionConfirmationController,
  type ConversationActionPendingAction,
  type ConversationActionToolRequest,
} from './conversationActionConfirmationController'

type Pending = ConversationActionPendingAction<ConversationActionToolRequest>
type PendingMessage = Message & { pendingAction?: Pending }
type Start = (conversation: Conversation, content: string, options: {
  explicitToolRequest: ConversationActionToolRequest; limits: { maxSteps: number }; userConfirmed: true
}, lifecycle: ConversationChatWorkflowReplyStartLifecycle) => Promise<void>

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function makeConversation(): Conversation {
  return {
    id: 'conversation', title: 'Review', providerId: 'provider', model: 'model',
    systemPrompt: '', temperature: 0, maxTokens: 128, createdAt: 1, updatedAt: 1,
    messages: [
      { id: 'user', role: 'user', content: 'Review this exact request.', status: 'done', timestamp: 1 },
      {
        id: 'response', role: 'assistant', content: 'Permission required.', status: 'done', timestamp: 2,
        pendingAction: {
          id: 'pending', confirmable: true, toolId: 'fixture.read', toolName: 'read',
          permission: 'read', source: 'builtin', serverId: 'fixture',
          resumeToolRequest: {
            toolId: 'fixture.read', name: 'read', source: 'builtin', serverId: 'fixture',
            arguments: { path: 'reviewed.txt', nested: { enabled: true } },
          },
        },
      } as PendingMessage,
      { id: 'cancelled-tail', role: 'assistant', content: '', status: 'cancelled', timestamp: 3 },
    ],
  }
}

function fixture() {
  let conversation: Conversation | undefined = makeConversation()
  const discover = jest.fn(async () => [{ id: 'fixture.read' }])
  const stop = jest.fn(async (): Promise<void> => undefined)
  const execute = jest.fn()
  async function project(lifecycle: ConversationChatWorkflowReplyStartLifecycle, afterProjection?: () => void) {
    if (!conversation || !await lifecycle.canStart()) return
    conversation = { ...conversation, messages: [...conversation.messages,
      { id: 'replacement', role: 'assistant', content: '', status: 'streaming', timestamp: 4 }] }
    afterProjection?.()
    if (lifecycle.onReplyProjected('replacement')) execute()
    else if (conversation) conversation = { ...conversation, messages: conversation.messages.filter(message => message.id !== 'replacement') }
  }
  const start = jest.fn<ReturnType<Start>, Parameters<Start>>(async (_conversation, _content, _options, lifecycle) => { await project(lifecycle) })
  const remove = jest.fn((_conversationId: string, messageId: string) => {
    conversation = conversation && { ...conversation, messages: conversation.messages.filter(item => item.id !== messageId) }
  })
  const resolveTool = jest.fn(({ manifests }: { pendingAction: Pending; manifests: { id: string }[] }): { id: string } | undefined => manifests[0])
  const controller = createConversationActionConfirmationController({
    getConversation: () => conversation,
    getPendingAction: (message) => (message as PendingMessage).pendingAction,
    listToolManifests: discover,
    resolveConfirmedTool: resolveTool,
    getRunLimits: () => ({ maxSteps: 7 }),
    stopConversation: stop,
    removeMessage: remove,
    startWorkflowReply: start,
  })
  return {
    controller, discover, stop, start, remove, execute, project, resolveTool,
    read: () => conversation!,
    replace: (next: Conversation | undefined) => { conversation = next },
  }
}

function pending(conversation: Conversation): Pending {
  return (conversation.messages[1] as PendingMessage).pendingAction!
}

it.each(['confirmation stop', 'workflow preparation'] as const)('keeps approval retryable when the tool becomes unavailable during %s', async boundary => {
  const test = fixture()
  const entered = deferred<void>(), release = deferred<void>()
  if (boundary === 'confirmation stop') {
    test.stop.mockImplementationOnce(async () => { entered.resolve(); await release.promise })
  } else {
    test.start.mockImplementationOnce(async (_conversation, _content, _options, lifecycle) => {
      entered.resolve()
      await release.promise
      await test.project(lifecycle)
    })
  }
  const confirmation = test.controller.confirm('conversation', 'response')
  await entered.promise
  test.discover.mockResolvedValue([])
  release.resolve()
  await expect(confirmation).resolves.toBe(false)
  expect(test.remove).not.toHaveBeenCalled()
  expect(test.execute).not.toHaveBeenCalled()
  expect(test.read().messages.map(message => message.id)).toEqual(['user', 'response', 'cancelled-tail'])

  test.discover.mockResolvedValue([{ id: 'fixture.read' }])
  await expect(test.controller.confirm('conversation', 'response')).resolves.toBe(true)
  expect(test.execute).toHaveBeenCalledTimes(1)
})

it.each(['unchanged', 'disabled', 'permission changed'] as const)('uses the current confirmed-tool policy after Stop when the catalog is %s', async change => {
  const test = fixture()
  const reviewed: ConversationToolCatalogManifest = {
    id: 'fixture.read', name: 'read', description: 'Synthetic tool', source: 'builtin',
    serverId: 'fixture', enabled: true, permission: 'read-only',
  }
  pending(test.read()).permission = reviewed.permission
  test.resolveTool.mockImplementation(({ pendingAction, manifests }) => resolveConfirmedPendingActionTool({
    pendingAction: pendingAction as WorkflowMessagePendingAction,
    tool: manifests[0] as ConversationToolCatalogManifest,
  }))
  test.discover.mockResolvedValue([reviewed])
  const entered = deferred<void>(), release = deferred<void>()
  test.stop.mockImplementationOnce(async () => { entered.resolve(); await release.promise })
  const confirmation = test.controller.confirm('conversation', 'response')
  await entered.promise
  const currentTool: ConversationToolCatalogManifest = {
    ...reviewed,
    enabled: change !== 'disabled',
    permission: change === 'permission changed' ? 'destructive' : reviewed.permission,
  }
  test.discover.mockResolvedValue([currentTool])
  release.resolve()
  await expect(confirmation).resolves.toBe(change === 'unchanged')
  expect(test.remove).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0)
  expect(test.execute).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0)
})

it.each(['cancelled', 'rejected'] as const)('keeps confirmation retryable when final catalog admission is %s', async outcome => {
  const test = fixture()
  const lifetime = new AbortController()
  const entered = deferred<void>(), catalog = deferred<{ id: string }[]>()
  const failure = new Error('Final catalog refresh failed')
  test.discover.mockImplementationOnce(async () => [{ id: 'fixture.read' }])
    .mockImplementationOnce(async () => { entered.resolve(); return catalog.promise })
  const confirmation = test.controller.confirm('conversation', 'response', lifetime.signal)
  const observed = confirmation.catch(error => error)
  await entered.promise
  if (outcome === 'cancelled') {
    lifetime.abort()
    catalog.resolve([{ id: 'fixture.read' }])
  } else catalog.reject(failure)
  expect(await observed).toBe(outcome === 'cancelled' ? false : failure)
  expect(test.remove).not.toHaveBeenCalled()
  expect(test.execute).not.toHaveBeenCalled()
  expect(test.read().messages.map(message => message.id)).toEqual(['user', 'response', 'cancelled-tail'])
  await expect(test.controller.confirm('conversation', 'response')).resolves.toBe(true)
  expect(test.execute).toHaveBeenCalledTimes(1)
})

it.each((['catalog', 'stop'] as const).flatMap(boundary =>
  (['departure', 'restore'] as const).flatMap(change =>
    (['resolved', 'rejected'] as const).map(outcome => ({ boundary, change, outcome }))),
))('keeps a fresh confirmation owned when $boundary is $outcome after $change', async ({ boundary, change, outcome }) => {
  const test = fixture()
  const previous = new AbortController(), current = new AbortController()
  const oldCatalog = deferred<{ id: string }[]>(), currentCatalog = deferred<{ id: string }[]>(), oldStop = deferred<void>()
  const manifests = [{ id: 'fixture.read' }], failure = new Error('Old confirmation failed')
  if (boundary === 'catalog') test.discover.mockReturnValueOnce(oldCatalog.promise)
  else {
    test.discover.mockResolvedValueOnce(manifests)
    test.stop.mockReturnValueOnce(oldStop.promise)
  }
  test.discover.mockReturnValueOnce(currentCatalog.promise)
  let restored = false
  const oldConfirmation = test.controller.confirm('conversation', 'response', previous.signal, () => !restored)
  const oldOutcome = oldConfirmation.catch(error => error)
  let currentConfirmation: Promise<boolean> | undefined
  try {
    await Promise.resolve()
    await Promise.resolve()
    expect(test.stop).toHaveBeenCalledTimes(boundary === 'stop' ? 1 : 0)
    if (change === 'restore') {
      restored = true
      test.replace(makeConversation())
    } else previous.abort()
    currentConfirmation = test.controller.confirm('conversation', 'response', current.signal)
    expect(test.discover).toHaveBeenCalledTimes(2)
    if (boundary === 'catalog') {
      if (outcome === 'resolved') oldCatalog.resolve(manifests)
      else oldCatalog.reject(failure)
    } else if (outcome === 'resolved') oldStop.resolve()
    else oldStop.reject(failure)
    expect(await oldOutcome).toBe(outcome === 'resolved' ? false : failure)
    expect(test.remove).not.toHaveBeenCalled()
    expect(test.start).not.toHaveBeenCalled()
    await expect(test.controller.confirm('conversation', 'response', current.signal)).resolves.toBe(false)
    expect(test.discover).toHaveBeenCalledTimes(2)
    currentCatalog.resolve(manifests)
    expect(await currentConfirmation).toBe(true)
    expect(test.stop).toHaveBeenCalledTimes(boundary === 'stop' ? 2 : 1)
    expect(test.remove).toHaveBeenCalledTimes(1)
    expect(test.start).toHaveBeenCalledTimes(1)
  } finally {
    previous.abort()
    current.abort()
    oldCatalog.resolve(manifests)
    oldStop.resolve()
    currentCatalog.resolve(manifests)
    await Promise.allSettled([oldConfirmation, currentConfirmation])
  }
})

const mutations: [string, (conversation: Conversation) => void][] = [
  ['pending identity', conversation => { pending(conversation).id = 'replacement' }],
  ['tool permission', conversation => { pending(conversation).permission = 'write' }],
  ['reviewed summary', conversation => { (pending(conversation) as Pending & { summary?: string }).summary = 'Changed review.' }],
  ['request identity', conversation => { pending(conversation).resumeToolRequest!.name = 'other' }],
  ['nested arguments', conversation => {
    const args = pending(conversation).resumeToolRequest!.arguments!
    ;(args.nested as { enabled: boolean }).enabled = false
  }],
  ['previous user content', conversation => { conversation.messages[0].content = 'A newer request.' }],
  ['previous user identity', conversation => { conversation.messages[0].id = 'replacement-user' }],
  ['execution configuration', conversation => { conversation.providerId = 'replacement-provider' }],
]

it.each(mutations)('rejects in-place %s drift while discovering the catalog', async (_label, mutate) => {
  const test = fixture()
  const wait = deferred<{ id: string }[]>()
  test.discover.mockReturnValueOnce(wait.promise)
  const confirmation = test.controller.confirm('conversation', 'response')
  mutate(test.read())
  wait.resolve([{ id: 'fixture.read' }])
  await expect(confirmation).resolves.toBe(false)
  expect(test.stop).not.toHaveBeenCalled()
  expect(test.remove).not.toHaveBeenCalled()
  expect(test.start).not.toHaveBeenCalled()
})

it.each(mutations)('rejects in-place %s drift while Stop is pending', async (_label, mutate) => {
  const test = fixture()
  const wait = deferred<void>()
  test.stop.mockReturnValueOnce(wait.promise)
  const confirmation = test.controller.confirm('conversation', 'response')
  await Promise.resolve()
  await Promise.resolve()
  expect(test.stop).toHaveBeenCalledTimes(1)
  mutate(test.read())
  wait.resolve()
  await expect(confirmation).resolves.toBe(false)
  expect(test.remove).not.toHaveBeenCalled()
  expect(test.start).not.toHaveBeenCalled()
})

it.each(['removed', 'newer turn', 'cancelled response'] as const)('does not remove a %s after asynchronous Stop', async change => {
  const test = fixture()
  const wait = deferred<void>()
  test.stop.mockReturnValueOnce(wait.promise)
  const confirmation = test.controller.confirm('conversation', 'response')
  await Promise.resolve()
  await Promise.resolve()
  const current = test.read()
  if (change === 'removed') test.replace(undefined)
  else if (change === 'newer turn') current.messages.push({ id: 'new-user', role: 'user', content: 'New turn', timestamp: 4, status: 'done' })
  else current.messages[1].status = 'cancelled'
  wait.resolve()
  await expect(confirmation).resolves.toBe(false)
  expect(test.remove).not.toHaveBeenCalled()
  expect(test.start).not.toHaveBeenCalled()
})

it('does not restart newer history introduced by the exact-removal callback', async () => {
  const test = fixture()
  test.remove.mockImplementationOnce((_id, messageId) => {
    const current = test.read()
    test.replace({ ...current, messages: [
      ...current.messages.filter(item => item.id !== messageId),
      { id: 'new-user', role: 'user', content: 'New turn', timestamp: 4, status: 'done' },
    ] })
  })
  await expect(test.controller.confirm('conversation', 'response')).resolves.toBe(false)
  expect(test.execute).not.toHaveBeenCalled()
  expect(test.read().messages.map(message => message.id)).toEqual(['user', 'cancelled-tail', 'new-user'])
})

it('starts only with detached reviewed arguments even if removed source objects are mutated', async () => {
  const test = fixture()
  const oldPending = pending(test.read())
  test.remove.mockImplementationOnce((_id, messageId) => {
    const current = test.read()
    test.replace({ ...current, messages: current.messages.filter(item => item.id !== messageId) })
    oldPending.resumeToolRequest!.arguments!.path = 'unreviewed.txt'
  })
  await expect(test.controller.confirm('conversation', 'response')).resolves.toBe(true)
  expect(test.start).toHaveBeenCalledWith(expect.anything(), 'Review this exact request.', {
    explicitToolRequest: expect.objectContaining({ arguments: { path: 'reviewed.txt', nested: { enabled: true } } }),
    limits: { maxSteps: 7 }, userConfirmed: true,
  }, { canStart: expect.any(Function), onReplyProjected: expect.any(Function) })
  expect(test.start.mock.calls[0][0].messages.map(message => message.id)).toEqual(['user', 'cancelled-tail'])
  expect(test.execute).toHaveBeenCalledTimes(1)
})

it('admits only one confirmation until the durable restart settles', async () => {
  const test = fixture()
  const catalog = deferred<{ id: string }[]>()
  const restart = deferred<void>()
  test.discover.mockReturnValue(catalog.promise)
  test.start.mockImplementationOnce(async (_conversation, _content, _options, lifecycle) => {
    await test.project(lifecycle)
    await restart.promise
  })
  const confirmation = test.controller.confirm('conversation', 'response')
  const duplicate = test.controller.confirm('conversation', 'response')
  const discoveryCount = test.discover.mock.calls.length
  catalog.resolve([{ id: 'fixture.read' }])
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
  restart.resolve()
  await expect(confirmation).resolves.toBe(true)
  await expect(duplicate).resolves.toBe(false)
  expect(discoveryCount).toBe(1)
  expect(test.start).toHaveBeenCalledTimes(1)
  expect(test.remove).toHaveBeenCalledTimes(1)
})

it('releases single-flight ownership after catalog rejection', async () => {
  const test = fixture()
  const failure = new Error('catalog unavailable')
  test.discover.mockRejectedValueOnce(failure)
  await expect(test.controller.confirm('conversation', 'response')).rejects.toBe(failure)
  await expect(test.controller.confirm('conversation', 'response')).resolves.toBe(true)
})

it('keeps a confirmation retryable when workflow admission rejects before creating a reply', async () => {
  const test = fixture()
  const failure = new Error('Resume requires a visible Activity')
  test.start.mockRejectedValueOnce(failure)
  await expect(test.controller.confirm('conversation', 'response')).rejects.toBe(failure)
  expect(test.read().messages.map(message => message.id)).toEqual(['user', 'response', 'cancelled-tail'])
  expect(test.remove).not.toHaveBeenCalled()
  await expect(test.controller.confirm('conversation', 'response')).resolves.toBe(true)
  expect(test.start).toHaveBeenCalledTimes(2)
})

it.each(['departure', 'restore', 'pending action', 'new turn'] as const)('rechecks %s after workflow startup preparation', async change => {
  const test = fixture()
  const ready = deferred<void>()
  const lifetime = new AbortController()
  let current = true
  test.start.mockImplementationOnce(async (_conversation, _content, _options, lifecycle) => {
    await ready.promise
    await test.project(lifecycle)
  })
  const confirmation = test.controller.confirm('conversation', 'response', lifetime.signal, () => current)
  await Promise.resolve()
  await Promise.resolve()
  expect(test.start).toHaveBeenCalledTimes(1)
  if (change === 'departure') lifetime.abort()
  else if (change === 'restore') { current = false; test.replace(makeConversation()) }
  else if (change === 'pending action') pending(test.read()).id = 'new-pending-action'
  else test.read().messages.push({ id: 'new-user', role: 'user', content: 'New turn', status: 'done', timestamp: 5 })
  ready.resolve()
  await expect(confirmation).resolves.toBe(false)
  expect(test.read().messages.some(message => message.id === 'response')).toBe(true)
  expect(test.read().messages.some(message => message.id === 'replacement')).toBe(false)
  expect(test.remove).not.toHaveBeenCalled()
  expect(test.execute).not.toHaveBeenCalled()
})

it.each(['history', 'departure'] as const)('preserves the confirmation when %s changes during reply projection', async change => {
  const test = fixture()
  const lifetime = new AbortController()
  test.start.mockImplementationOnce(async (_conversation, _content, _options, lifecycle) => {
    await test.project(lifecycle, () => {
      if (change === 'departure') lifetime.abort()
      else test.read().messages.push({ id: 'new-user', role: 'user', content: 'New turn', status: 'done', timestamp: 5 })
    })
  })
  await expect(test.controller.confirm('conversation', 'response', lifetime.signal)).resolves.toBe(false)
  expect(test.read().messages.map(message => message.id)).toEqual([
    'user', 'response', 'cancelled-tail', ...(change === 'history' ? ['new-user'] : []),
  ])
  expect(test.remove).not.toHaveBeenCalled()
  expect(test.execute).not.toHaveBeenCalled()
})

it('does not restore consumed consent after a projected workflow fails', async () => {
  const test = fixture()
  const failure = new Error('workflow failed after projection')
  test.start.mockImplementationOnce(async (_conversation, _content, _options, lifecycle) => {
    await test.project(lifecycle)
    throw failure
  })
  await expect(test.controller.confirm('conversation', 'response')).rejects.toBe(failure)
  expect(test.read().messages.map(message => message.id)).toEqual(['user', 'cancelled-tail', 'replacement'])
  await expect(test.controller.confirm('conversation', 'response')).resolves.toBe(false)
  expect(test.start).toHaveBeenCalledTimes(1)
  expect(test.execute).toHaveBeenCalledTimes(1)
})

it.each(['entry', 'discovery', 'stop'] as const)('honors lifetime cancellation at %s without removal or restart', async boundary => {
  const test = fixture()
  const lifetime = new AbortController()
  const catalog = deferred<{ id: string }[]>()
  const stopped = deferred<void>()
  if (boundary === 'entry') lifetime.abort()
  else if (boundary === 'discovery') test.discover.mockReturnValueOnce(catalog.promise)
  else test.stop.mockReturnValueOnce(stopped.promise)
  const confirmation = test.controller.confirm('conversation', 'response', lifetime.signal)
  await Promise.resolve()
  await Promise.resolve()
  lifetime.abort()
  catalog.resolve([{ id: 'fixture.read' }])
  stopped.resolve()
  await expect(confirmation).resolves.toBe(false)
  expect(test.remove).not.toHaveBeenCalled()
  expect(test.start).not.toHaveBeenCalled()
})
