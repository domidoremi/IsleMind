import { AbortController as NativeAbortController, AbortSignal as NativeAbortSignal } from 'abort-controller'
import { installAbortSignalPatch } from 'expo/src/winter/AbortSignal'
import type { AIProvider } from '@/types/providerContracts'
import { recordProviderUsageAttempt } from '@/bootstrap/usageStatisticsRuntime'
import { DEFAULT_PROVIDER_CAPABILITIES } from '@/modules/providers'
import { speakText, stopSpeaking } from './speech'

jest.mock('expo-file-system/legacy', () => ({ cacheDirectory: 'file:///speech-cache/' }))
jest.mock('expo-audio', () => ({}))
jest.mock('expo-speech', () => ({ stop: async () => undefined, speak: jest.fn() }))
jest.mock('@/store/settingsStore', () => ({}))
jest.mock('@/bootstrap/providerModelAccess', () => ({}))
jest.mock('@/bootstrap/providerModelAvailabilityRuntime', () => ({ bindProviderModelAvailabilityOperations: jest.fn() }))
jest.mock('@/bootstrap/usageStatisticsRuntime', () => ({ recordProviderUsageAttempt: jest.fn(async () => undefined) }))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))

const provider: AIProvider = {
  id: 'synthetic', type: 'openai-compatible', presetId: 'custom-endpoint', name: 'Synthetic speech',
  baseUrl: 'https://media.invalid/v1', apiKey: 'synthetic', enabled: true, models: ['gpt-4o-mini-tts'],
  capabilities: { ...DEFAULT_PROVIDER_CAPABILITIES, speech: true },
}

it.each([
  ['stop', 'modern'], ['replacement', 'modern'], ['stop', 'Expo'], ['replacement', 'Expo'],
] as const)('aborts the speech transport on %s without cancelling the next reading by the same owner (%s)', async (action, runtime) => {
  const originalController = globalThis.AbortController
  const originalSignal = globalThis.AbortSignal
  if (runtime === 'Expo') {
    globalThis.AbortController = NativeAbortController as unknown as typeof AbortController
    globalThis.AbortSignal = installAbortSignalPatch(NativeAbortSignal as unknown as typeof AbortSignal)
  }
  const owner = new AbortController()
  const records = jest.mocked(recordProviderUsageAttempt).mockClear()
  const transport = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'))
  function start(text: string) {
    const started = new Promise<AbortSignal>(resolve => {
      transport.mockImplementationOnce((_url, init) => new Promise<Response>((_resolve, reject) => {
        if (!init?.signal) throw new Error('Speech fetch has no signal')
        resolve(init.signal)
        init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      }))
    })
    const reading = speakText(text, provider, owner.signal)
    return { reading, started: Promise.race([started, reading.then(() => { throw new Error('Speech ended before fetch') })]) }
  }
  try {
    const first = start('First answer')
    const firstSignal = await first.started
    expect(firstSignal.aborted).toBe(false)
    if (action === 'stop') {
      stopSpeaking()
      expect(firstSignal.aborted).toBe(true)
    }
    const next = start('Next answer')
    const nextSignal = await next.started
    expect(firstSignal.aborted).toBe(true)
    await first.reading
    expect(owner.signal.aborted).toBe(false)
    expect(nextSignal.aborted).toBe(false)
    owner.abort()
    expect(nextSignal.aborted).toBe(true)
    await next.reading
    expect(transport).toHaveBeenCalledTimes(2)
    expect(records).toHaveBeenCalledTimes(2)
    for (const [attempt] of records.mock.calls) {
      expect(attempt).toMatchObject({ operationSource: 'speech', status: 'cancelled', errorCode: 'AbortError' })
    }
  } finally {
    owner.abort()
    stopSpeaking()
    transport.mockRestore()
    globalThis.AbortController = originalController
    globalThis.AbortSignal = originalSignal
  }
})
