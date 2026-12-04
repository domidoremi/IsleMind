import { asSocketExecution, deferred, loadProviderAdmissionStoreFixture, prepareStoreExecution } from './testing/providerAdmissionStoreFixture'

it.each([false, true])('delivers WebSocket results and only updates current endpoint health (replaced: %s)', async replaced => {
  const fixture = await loadProviderAdmissionStoreFixture()
  const originalSocket = globalThis.WebSocket
  const connected = deferred<FixtureSocket>()
  const send = jest.fn()
  class FixtureSocket {
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
    send = send
    close = jest.fn()
    constructor() { connected.resolve(this) }
    message(frame: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(frame) }) }
  }
  globalThis.WebSocket = FixtureSocket as unknown as typeof WebSocket
  let pending: Promise<void> | undefined
  let controller: AbortController | undefined
  try {
    const execution = await prepareStoreExecution(fixture, 'group')
    controller = execution.controller
    const providerId = execution.req.provider.id
    const state = () => fixture.useSettingsStore.getState()
    const stored = () => state().providers.find(provider => provider.id === providerId)!
    const credential = () => stored().credentialGroups!.find(group => group.id === 'default')!
    const originalUrl = stored().baseUrl
    const originalKey = await state().getProviderCredentialGroupKey(providerId, 'default')
    const socketExecution = asSocketExecution(execution)
    socketExecution.input.responsesWebSocketTransport = fixture.providers.createResponsesWebSocketTransport({ finalizeCompletion: result => result })
    pending = fixture.executor.executeProviderRuntimeChat(socketExecution.input)
    const socket = await Promise.race([connected.promise, pending.then(() => undefined)])
    if (!socket?.onopen) throw new Error('Expected the offline WebSocket to be waiting for its open event')
    socket.onopen()
    expect(send).toHaveBeenCalledTimes(1)
    socket.message({ type: 'response.output_text.delta', delta: 'Original socket answer' })
    expect(execution.input.onDone).not.toHaveBeenCalled()
    if (replaced) {
      await state().updateProvider(providerId, { baseUrl: 'https://replacement.invalid/v1' })
      expect(stored().baseUrl).toBe('https://replacement.invalid/v1')
      await state().updateProvider(providerId, { baseUrl: originalUrl })
    }
    expect(stored().baseUrl).toBe(originalUrl)
    expect(await state().getProviderCredentialGroupKey(providerId, 'default')).toBe(originalKey)
    await state().flushProviderPersistence()
    const before = { ...credential() }
    expect((await fixture.healthRepository.load()).records).toEqual([])

    socket.message({ type: 'response.completed', response: { id: 'response-offline', status: 'completed', output: [] } })
    await pending
    await state().flushProviderPersistence()

    expect(execution.input.onDone).toHaveBeenCalledTimes(1)
    expect(execution.input.onDone).toHaveBeenCalledWith(expect.objectContaining({ text: 'Original socket answer' }))
    expect(execution.input.onError).not.toHaveBeenCalled()
    expect(execution.wire).not.toHaveBeenCalled()
    expect(execution.fallbackWire).not.toHaveBeenCalled()
    const records = (await fixture.healthRepository.load()).records
    const storedGroups = fixture.saveProviders.mock.lastCall?.[0].find(provider => provider.id === providerId)?.credentialGroups
    const persistedGroup = storedGroups?.find(group => group.id === 'default')
    if (replaced) {
      expect({ records, credential: credential(), persistedGroup }).toEqual({ records: [], credential: before, persistedGroup: before })
    } else {
      expect(records).toMatchObject([{ providerId, credentialGroupId: 'default', successes: 1 }])
      expect(credential()).toMatchObject({ lastUsedAt: expect.any(Number), failureCount: 0 })
      expect(persistedGroup?.lastUsedAt).toBe(credential().lastUsedAt)
    }
  } finally {
    controller?.abort()
    try { await pending }
    finally {
      globalThis.WebSocket = originalSocket
      await fixture.close()
    }
  }
})
