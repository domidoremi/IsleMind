import { AbortController as NativeAbortController } from 'abort-controller'
import { Platform } from 'react-native'
import type { AIProvider } from '@/types/providerContracts'
import type { Language } from '@/types/settingsContracts'
import { DEFAULT_PROVIDER_CAPABILITIES } from '@/modules/providers'
import { MAX_IMPORT_TEXT_FILE_BYTES } from '@/platform/native/boundedImportFile'
import { cancelLocalAudioRecording, speakText, speakTextLocally, startLocalAudioRecording, stopLocalAudioRecording, stopSpeaking, transcribeLocalAudio } from './speech'

const mockSynthesizeSpeech = jest.fn()
const mockTranscribe = jest.fn()
const mockWrite = jest.fn()
const mockGetInfo = jest.fn()
const mockRead = jest.fn()
const mockDelete = jest.fn()
const mockCreatePlayer = jest.fn()
const mockSetAudioMode = jest.fn()
const mockSpeak = jest.fn()
const mockStop = jest.fn()
const mockGetVoices = jest.fn()
const mockGetPrimaryConfiguredProvider = jest.fn()
let mockLanguage: Language = 'zh-CN'

jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///speech-cache/', EncodingType: { Base64: 'base64' },
  getInfoAsync: (...args: unknown[]) => mockGetInfo(...args),
  readAsStringAsync: (...args: unknown[]) => mockRead(...args),
  writeAsStringAsync: (...args: unknown[]) => mockWrite(...args),
  deleteAsync: (...args: unknown[]) => mockDelete(...args),
}))
jest.mock('expo-speech', () => ({
  maxSpeechInputLength: 4000,
  speak: (...args: unknown[]) => mockSpeak(...args), stop: () => mockStop(),
  getAvailableVoicesAsync: () => mockGetVoices(),
}))
jest.mock('expo-audio', () => ({
  createAudioPlayer: (...args: unknown[]) => mockCreatePlayer(...args),
  setAudioModeAsync: (...args: unknown[]) => mockSetAudioMode(...args),
}))
jest.mock('@/bootstrap/providerRuntime', () => ({
  synthesizeProviderSpeech: (...args: unknown[]) => mockSynthesizeSpeech(...args),
  transcribeProviderAudio: (...args: unknown[]) => mockTranscribe(...args),
}))
jest.mock('@/bootstrap/providerModelAccess', () => ({}))
jest.mock('@/store/settingsStore', () => ({ useSettingsStore: { getState: () => ({
  settings: { language: mockLanguage },
  getPrimaryConfiguredProvider: (...args: unknown[]) => mockGetPrimaryConfiguredProvider(...args),
}) } }))
jest.mock('@/i18n/service', () => ({}))
jest.mock('@/modules/providers', () => ({
  DEFAULT_PROVIDER_CAPABILITIES: jest.requireActual('@/modules/providers/providerRegistry').DEFAULT_PROVIDER_CAPABILITIES,
  MAX_PROVIDER_SPEECH_INPUT_LENGTH: jest.requireActual('@/modules/providers/providerMediaAdapter').MAX_PROVIDER_SPEECH_INPUT_LENGTH,
  providerCompatibilityCapabilityCanBeSentForProvider: () => true,
}))

const provider: AIProvider = {
  id: 'synthetic', name: 'Synthetic speech provider', type: 'openai', enabled: true, apiKey: '',
  models: ['gpt-4o-mini-tts'], capabilities: { ...DEFAULT_PROVIDER_CAPABILITIES, speech: true },
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function player() {
  return { play: jest.fn(), pause: jest.fn(), remove: jest.fn(), addListener: jest.fn(() => ({ remove: jest.fn() })) }
}

function installWebSpeechApis(synthesis: unknown, utterance: unknown): () => void {
  const properties = { speechSynthesis: synthesis, SpeechSynthesisUtterance: utterance }
  const originals = Object.fromEntries(Object.keys(properties).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
  for (const [name, value] of Object.entries(properties)) Object.defineProperty(globalThis, name, { configurable: true, value })
  return () => {
    for (const [name, descriptor] of Object.entries(originals)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  }
}

beforeEach(() => {
  jest.resetAllMocks()
  mockLanguage = 'zh-CN'
  mockWrite.mockResolvedValue(undefined)
  mockGetInfo.mockResolvedValue({ exists: true, size: 3 })
  mockRead.mockResolvedValue('AQID')
  mockDelete.mockResolvedValue(undefined)
  mockCreatePlayer.mockImplementation(player)
  mockSetAudioMode.mockResolvedValue(undefined)
  mockGetVoices.mockResolvedValue([])
  mockStop.mockResolvedValue(undefined)
})
afterEach(() => stopSpeaking())

it.each(['resolved', 'rejected'] as const)('keeps the latest playback when an older synthesis is %s after it', async outcome => {
  const olderSynthesis = deferred<string>()
  mockSynthesizeSpeech.mockReturnValueOnce(olderSynthesis.promise).mockResolvedValueOnce('U0VDT05E')
  const older = speakText('First answer', provider)
  await speakText('Second answer', provider)
  const latest = mockCreatePlayer.mock.results[0].value
  expect(latest.play).toHaveBeenCalledTimes(1)

  if (outcome === 'resolved') olderSynthesis.resolve('RklSU1Q=')
  else olderSynthesis.reject(new Error('Synthesis failed'))
  await older
  expect(mockWrite).toHaveBeenCalledTimes(1)
  expect(mockWrite).toHaveBeenCalledWith(expect.any(String), 'U0VDT05E', { encoding: 'base64' })
  expect(mockCreatePlayer).toHaveBeenCalledTimes(1)
  expect(latest.remove).not.toHaveBeenCalled()
  expect(mockDelete).not.toHaveBeenCalled()
  expect(mockSpeak).not.toHaveBeenCalled()
})

it('does not start playback when an outstanding synthesis finishes after stop', async () => {
  const synthesis = deferred<string>()
  mockSynthesizeSpeech.mockReturnValueOnce(synthesis.promise)
  const reading = speakText('Stop this answer', provider)
  const { signal } = mockSynthesizeSpeech.mock.calls[0][0]
  stopSpeaking()
  synthesis.resolve('U1RPVA==')
  await reading
  expect(signal?.aborted).toBe(true)
  expect(mockWrite).not.toHaveBeenCalled()
  expect(mockCreatePlayer).not.toHaveBeenCalled()
  expect(mockSpeak).not.toHaveBeenCalled()
})

it.each(['resolved', 'rejected'] as const)('does not play or fall back when cancelled synthesis is %s', async outcome => {
  const controller = new NativeAbortController()
  const signal = controller.signal as unknown as AbortSignal
  const synthesis = deferred<string>()
  mockSynthesizeSpeech.mockReturnValueOnce(synthesis.promise)
  const reading = speakText('Leaving this conversation', provider, signal)
  const request = mockSynthesizeSpeech.mock.calls[0][0]
  expect(request.text).toBe('Leaving this conversation')
  expect(request.signal.aborted).toBe(false)
  controller.abort()
  expect(request.signal.aborted).toBe(true)
  if (outcome === 'resolved') synthesis.resolve('U1RPVA==')
  else synthesis.reject(new Error('Cancelled request'))
  await reading
  expect(mockWrite).not.toHaveBeenCalled()
  expect(mockCreatePlayer).not.toHaveBeenCalled()
  expect(mockSpeak).not.toHaveBeenCalled()
})

it.each(['superseded', 'cancelled'] as const)('cleans only the %s cache file when its write finishes after a newer playback', async outcome => {
  const controller = new AbortController()
  const writeStarted = deferred<string>()
  const finishWrite = deferred<void>()
  mockSynthesizeSpeech.mockResolvedValue('SUQz')
  mockWrite.mockImplementationOnce((uri: string) => { writeStarted.resolve(uri); return finishWrite.promise })
  const clock = jest.spyOn(Date, 'now').mockReturnValue(4_000)
  try {
    const older = speakText('First answer', provider, controller.signal)
    const oldUri = await writeStarted.promise
    if (outcome === 'cancelled') controller.abort()
    await speakText('Second answer', provider)
    const newUri = mockWrite.mock.calls[1][0]
    expect(newUri).not.toBe(oldUri)
    finishWrite.resolve(undefined)
    await older
    expect(mockCreatePlayer).toHaveBeenCalledTimes(1)
    expect(mockCreatePlayer).toHaveBeenCalledWith({ uri: newUri })
    expect(mockCreatePlayer.mock.results[0].value.remove).not.toHaveBeenCalled()
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockDelete).toHaveBeenCalledWith(oldUri, { idempotent: true })
  } finally { clock.mockRestore() }
})

it.each(['provider', 'local'] as const)('stops active %s speech on owner cancellation and releases its listener', async kind => {
  const controller = new AbortController()
  const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
  mockSynthesizeSpeech.mockResolvedValueOnce(kind === 'provider' ? 'SUQz' : '')
  await speakText('Current answer', provider, controller.signal)
  mockStop.mockClear()

  controller.abort()

  expect(mockStop).toHaveBeenCalledTimes(1)
  expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
  if (kind === 'provider') {
    const active = mockCreatePlayer.mock.results[0].value
    expect(active.pause).toHaveBeenCalledTimes(1)
    expect(active.remove).toHaveBeenCalledTimes(1)
    expect(active.addListener.mock.results[0].value.remove).toHaveBeenCalledTimes(1)
    expect(mockDelete).toHaveBeenCalledWith(mockWrite.mock.calls[0][0], { idempotent: true })
  } else {
    expect(mockSpeak).toHaveBeenCalledTimes(1)
  }
})

it.each(['stop', 'cancel'] as const)('settles %s cleanup when the system speech stop rejects', async action => {
  const controller = new AbortController()
  const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
  mockSynthesizeSpeech.mockResolvedValue('SUQz')
  await speakText('Current answer', provider, controller.signal)
  const active = mockCreatePlayer.mock.results[0].value
  const uri = mockWrite.mock.calls[0][0]
  mockStop.mockRejectedValueOnce(new Error('System speech stop is unavailable'))

  if (action === 'stop') stopSpeaking()
  else controller.abort()
  await new Promise<void>(resolve => setImmediate(resolve))

  expect(active.pause).toHaveBeenCalledTimes(1)
  expect(active.remove).toHaveBeenCalledTimes(1)
  expect(active.addListener.mock.results[0].value.remove).toHaveBeenCalledTimes(1)
  expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
  expect(mockDelete).toHaveBeenCalledWith(uri, { idempotent: true })
  await speakText('Next answer', provider)
  expect(mockCreatePlayer.mock.results[1].value.play).toHaveBeenCalledTimes(1)
})

it.each(['provider', 'local'] as const)('releases the owner listener when %s speech finishes normally', async kind => {
  const controller = new AbortController()
  const onFinish = jest.fn()
  const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
  mockSynthesizeSpeech.mockResolvedValueOnce(kind === 'provider' ? 'SUQz' : '')
  await speakText('Complete answer', provider, controller.signal, undefined, onFinish)
  expect(onFinish).not.toHaveBeenCalled()
  mockStop.mockClear()
  if (kind === 'provider') {
    const active = mockCreatePlayer.mock.results[0].value
    active.addListener.mock.calls[0][1]({ didJustFinish: true })
    expect(active.remove).toHaveBeenCalledTimes(1)
    expect(active.addListener.mock.results[0].value.remove).toHaveBeenCalledTimes(1)
    expect(mockDelete).toHaveBeenCalledWith(mockWrite.mock.calls[0][0], { idempotent: true })
  } else {
    mockSpeak.mock.calls[0][1].onDone()
  }
  expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
  expect(onFinish).toHaveBeenCalledTimes(1)
  controller.abort()
  expect(onFinish).toHaveBeenCalledTimes(1)
  expect(mockStop).not.toHaveBeenCalled()
})

it('releases failed provider playback and falls back locally without waiting for another speech request', async () => {
  const controller = new AbortController()
  const onFinish = jest.fn()
  const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
  mockSynthesizeSpeech.mockResolvedValueOnce('SUQz')
  await speakText('Audio that cannot be decoded', provider, controller.signal, undefined, onFinish)
  const active = mockCreatePlayer.mock.results[0].value
  const update = active.addListener.mock.calls[0][1]
  mockStop.mockClear()

  update({ error: 'Synthetic decoder failure', didJustFinish: false })

  expect(active.remove).toHaveBeenCalledTimes(1)
  expect(active.addListener.mock.results[0].value.remove).toHaveBeenCalledTimes(1)
  expect(mockDelete).toHaveBeenCalledTimes(1)
  expect(mockDelete).toHaveBeenCalledWith(mockWrite.mock.calls[0][0], { idempotent: true })
  expect(mockSpeak).toHaveBeenCalledWith('Audio that cannot be decoded', expect.any(Object))
  expect(removeListener).not.toHaveBeenCalled()
  update({ error: 'Repeated decoder failure', didJustFinish: false })
  update({ error: null, didJustFinish: true })
  expect(mockSpeak).toHaveBeenCalledTimes(1)
  expect(onFinish).not.toHaveBeenCalled()
  mockSpeak.mock.calls[0][1].onDone()
  expect(onFinish).toHaveBeenCalledTimes(1)
  expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
  mockStop.mockClear()
  controller.abort()
  expect(active.remove).toHaveBeenCalledTimes(1)
  expect(mockDelete).toHaveBeenCalledTimes(1)
  expect(mockStop).not.toHaveBeenCalled()
})

it('reports a failed asynchronous local fallback once and permits the next reading', async () => {
  const controller = new AbortController()
  const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
  const onPlaybackError = jest.fn()
  const error = new Error('Local audio output is unavailable')
  mockSynthesizeSpeech.mockResolvedValue('SUQz')
  mockSpeak.mockImplementationOnce(() => { throw error })
  await speakText('Current answer with failed audio', provider, controller.signal, onPlaybackError)
  const active = mockCreatePlayer.mock.results[0].value
  const update = active.addListener.mock.calls[0][1]

  update({ error: 'Synthetic decoder failure', didJustFinish: false })
  await new Promise<void>(resolve => setImmediate(resolve))

  expect(onPlaybackError).toHaveBeenCalledTimes(1)
  expect(onPlaybackError).toHaveBeenCalledWith(error)
  expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
  expect(active.remove).toHaveBeenCalledTimes(1)
  expect(mockDelete).toHaveBeenCalledTimes(1)
  update({ error: 'Repeated decoder failure', didJustFinish: false })
  controller.abort()
  await speakText('Recovered reading', provider)
  expect(mockCreatePlayer.mock.results[1].value.play).toHaveBeenCalledTimes(1)
  expect(onPlaybackError).toHaveBeenCalledTimes(1)
})

it.each(['provider', 'local'] as const)('reports asynchronous %s local voice failure only for its active owner', async kind => {
  const controller = new AbortController()
  const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
  const onPlaybackError = jest.fn()
  mockSynthesizeSpeech.mockResolvedValueOnce(kind === 'provider' ? 'SUQz' : '')
  await speakText('Current answer', provider, controller.signal, onPlaybackError)
  if (kind === 'provider') {
    mockCreatePlayer.mock.results[0].value.addListener.mock.calls[0][1]({ error: 'Synthetic decoder failure' })
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  expect(mockSpeak).toHaveBeenCalledTimes(1)
  const update = mockSpeak.mock.calls[0][1]
  const error = new Error('System speech failed after starting')

  update.onError(error)
  update.onError(error)

  expect(onPlaybackError).toHaveBeenCalledTimes(1)
  expect(onPlaybackError).toHaveBeenCalledWith(error)
  expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
  mockStop.mockClear()
  controller.abort()
  expect(mockStop).not.toHaveBeenCalled()
})

it.each(['stop', 'cancel', 'supersede'] as const)('ignores a local voice failure after %s retires its request', async action => {
  const controller = new AbortController()
  const onPlaybackError = jest.fn()
  mockSynthesizeSpeech.mockResolvedValueOnce('').mockResolvedValueOnce('TkVX')
  await speakText('Previous local answer', provider, controller.signal, onPlaybackError)
  const update = mockSpeak.mock.calls[0][1]
  if (action === 'stop') stopSpeaking()
  else if (action === 'cancel') controller.abort()
  else await speakText('Current provider answer', provider)

  update.onError(new Error('Retired local speech failure'))

  expect(onPlaybackError).not.toHaveBeenCalled()
  if (action === 'supersede') expect(mockCreatePlayer.mock.results[0].value.remove).not.toHaveBeenCalled()
})

describe('Android asynchronous provider playback fallback', () => {
  beforeEach(() => { jest.replaceProperty(Platform, 'OS', 'android') })
  afterEach(() => { jest.restoreAllMocks() })

  it.each(['stop', 'cancel', 'supersede'] as const)('does not resume the fallback after %s during voice initialization', async action => {
    const controller = new AbortController()
    const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
    const ready = deferred<[]>()
    const onPlaybackError = jest.fn()
    mockSynthesizeSpeech.mockResolvedValue('SUQz')
    mockGetVoices.mockReturnValueOnce(ready.promise)
    await speakText('Previous answer with failed audio', provider, controller.signal, onPlaybackError)
    const active = mockCreatePlayer.mock.results[0].value
    active.addListener.mock.calls[0][1]({ error: 'Synthetic decoder failure' })
    expect(mockGetVoices).toHaveBeenCalledTimes(1)
    expect(mockSpeak).not.toHaveBeenCalled()

    if (action === 'stop') stopSpeaking()
    else if (action === 'cancel') controller.abort()
    else await speakText('Current provider answer', provider)
    ready.resolve([])
    await new Promise<void>(resolve => setImmediate(resolve))

    expect(mockSpeak).not.toHaveBeenCalled()
    expect(onPlaybackError).not.toHaveBeenCalled()
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(active.remove).toHaveBeenCalledTimes(1)
    if (action === 'supersede') expect(mockCreatePlayer.mock.results[1].value.remove).not.toHaveBeenCalled()
  })

  it('releases the reading immediately on stop while recovering from a synchronous player failure', async () => {
    const ready = deferred<[]>()
    const initializing = deferred<void>()
    const onFinish = jest.fn()
    mockSynthesizeSpeech.mockResolvedValueOnce('SUQz')
    mockCreatePlayer.mockReturnValueOnce({ ...player(), play: () => { throw new Error('Cannot play') } })
    mockGetVoices.mockImplementationOnce(() => { initializing.resolve(); return ready.promise })
    const reading = speakText('Fallback after startup failure', provider, undefined, undefined, onFinish)
    await initializing.promise
    expect(onFinish).not.toHaveBeenCalled()
    stopSpeaking()
    expect(onFinish).toHaveBeenCalledTimes(1)
    ready.resolve([])
    await reading
    expect(onFinish).toHaveBeenCalledTimes(1)
    expect(mockSpeak).not.toHaveBeenCalled()
  })

  it('reports failed fallback voice initialization and releases the owner', async () => {
    const controller = new AbortController()
    const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
    const onPlaybackError = jest.fn()
    const error = new Error('System speech initialization is unavailable')
    mockSynthesizeSpeech.mockResolvedValueOnce('SUQz')
    mockGetVoices.mockRejectedValueOnce(error)
    await speakText('Current answer with failed audio', provider, controller.signal, onPlaybackError)
    mockCreatePlayer.mock.results[0].value.addListener.mock.calls[0][1]({ error: 'Synthetic decoder failure' })
    await new Promise<void>(resolve => setImmediate(resolve))

    expect(onPlaybackError).toHaveBeenCalledTimes(1)
    expect(onPlaybackError).toHaveBeenCalledWith(error)
    expect(mockSpeak).not.toHaveBeenCalled()
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
  })
})

it('keeps provider playback resources through loading, buffering and pause status updates', async () => {
  const controller = new AbortController()
  const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
  mockSynthesizeSpeech.mockResolvedValueOnce('SUQz')
  await speakText('Audio still being loaded', provider, controller.signal)
  const active = mockCreatePlayer.mock.results[0].value
  const update = active.addListener.mock.calls[0][1]

  update({ error: null, didJustFinish: false, playing: false, isLoaded: false, isBuffering: true })
  update({ error: null, didJustFinish: false, playing: false, isLoaded: true, isBuffering: false })

  expect(active.remove).not.toHaveBeenCalled()
  expect(active.addListener.mock.results[0].value.remove).not.toHaveBeenCalled()
  expect(mockDelete).not.toHaveBeenCalled()
  expect(removeListener).not.toHaveBeenCalled()
})

it.each(['provider', 'local'] as const)('ignores an older player error after newer %s speech starts', async kind => {
  mockSynthesizeSpeech.mockResolvedValueOnce('T0xE').mockResolvedValueOnce(kind === 'provider' ? 'TkVX' : '')
  await speakText('Previous answer', provider)
  const older = mockCreatePlayer.mock.results[0].value
  const lateUpdate = older.addListener.mock.calls[0][1]
  const current = new AbortController()
  const removeListener = jest.spyOn(current.signal, 'removeEventListener')
  await speakText('Current answer', provider, current.signal)
  mockDelete.mockClear()
  mockStop.mockClear()

  lateUpdate({ error: 'Synthetic late decoder failure', didJustFinish: false })

  expect(older.remove).toHaveBeenCalledTimes(1)
  expect(mockDelete).not.toHaveBeenCalled()
  expect(mockStop).not.toHaveBeenCalled()
  expect(removeListener).not.toHaveBeenCalled()
  if (kind === 'provider') {
    const latest = mockCreatePlayer.mock.results[1].value
    expect(latest.remove).not.toHaveBeenCalled()
    expect(latest.addListener.mock.results[0].value.remove).not.toHaveBeenCalled()
  } else {
    expect(mockSpeak).toHaveBeenCalledTimes(1)
  }
})

it('cleans a failed older player without cancelling the next synthesis in progress', async () => {
  const previous = new AbortController()
  const removePreviousListener = jest.spyOn(previous.signal, 'removeEventListener')
  const synthesis = deferred<string>()
  mockSynthesizeSpeech.mockResolvedValueOnce('T0xE').mockReturnValueOnce(synthesis.promise)
  await speakText('Previous playing answer', provider, previous.signal)
  const older = mockCreatePlayer.mock.results[0].value
  const current = new AbortController()
  const removeCurrentListener = jest.spyOn(current.signal, 'removeEventListener')
  const reading = speakText('Next answer being prepared', provider, current.signal)

  older.addListener.mock.calls[0][1]({ error: 'Synthetic decoder failure', didJustFinish: false })

  expect(older.remove).toHaveBeenCalledTimes(1)
  expect(removePreviousListener).toHaveBeenCalledWith('abort', expect.any(Function))
  expect(removeCurrentListener).not.toHaveBeenCalled()
  previous.abort()
  synthesis.resolve('TkVX')
  await reading
  const latest = mockCreatePlayer.mock.results[1].value
  expect(latest.play).toHaveBeenCalledTimes(1)
  expect(latest.remove).not.toHaveBeenCalled()
  expect(mockSpeak).not.toHaveBeenCalled()
})

it.each(['provider', 'local'] as const)('keeps newer %s speech when the old owner cancels or reuses an expired signal', async kind => {
  const previous = new AbortController()
  const removeListener = jest.spyOn(previous.signal, 'removeEventListener')
  mockSynthesizeSpeech.mockResolvedValue(kind === 'provider' ? 'SUQz' : '')
  await speakText('Previous conversation', provider, previous.signal)
  await speakText('Current conversation', provider, new AbortController().signal)
  expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
  mockStop.mockClear()
  mockDelete.mockClear()

  previous.abort()
  await speakText('Expired callback', provider, previous.signal)

  expect(mockStop).not.toHaveBeenCalled()
  expect(mockDelete).not.toHaveBeenCalled()
  expect(mockSynthesizeSpeech).toHaveBeenCalledTimes(2)
  if (kind === 'provider') {
    const latest = mockCreatePlayer.mock.results[1].value
    expect(latest.pause).not.toHaveBeenCalled()
    expect(latest.remove).not.toHaveBeenCalled()
  } else {
    expect(mockSpeak).toHaveBeenCalledTimes(2)
  }
})

it('stops the old owner playback without retiring a newer synthesis in progress', async () => {
  const previous = new AbortController()
  const synthesis = deferred<string>()
  mockSynthesizeSpeech.mockResolvedValueOnce('T0xE').mockReturnValueOnce(synthesis.promise)
  await speakText('Old playing answer', provider, previous.signal)
  const oldPlayer = mockCreatePlayer.mock.results[0].value
  const reading = speakText('New answer being prepared', provider, new AbortController().signal)

  previous.abort()
  expect(oldPlayer.pause).toHaveBeenCalledTimes(1)
  expect(oldPlayer.remove).toHaveBeenCalledTimes(1)
  synthesis.resolve('TkVX')
  await reading
  const latest = mockCreatePlayer.mock.results[1].value
  expect(latest.play).toHaveBeenCalledTimes(1)
  expect(latest.remove).not.toHaveBeenCalled()
})

it('discards an unplayable cache file and keeps local fallback for the latest request', async () => {
  mockSynthesizeSpeech.mockResolvedValue('SUQz')
  mockCreatePlayer.mockImplementationOnce(() => { throw new Error('Audio output is unavailable') })
  await speakText('Use the local voice', provider)
  expect(mockSpeak).toHaveBeenCalledWith('Use the local voice', expect.any(Object))
  expect(mockDelete).toHaveBeenCalledWith(mockWrite.mock.calls[0][0], { idempotent: true })
})

it('reads locally when the default provider changes before lookup completes', async () => {
  mockGetPrimaryConfiguredProvider.mockRejectedValueOnce(new Error('Provider configuration changed'))
  await expect(speakText('Readable without a provider')).resolves.toBeUndefined()
  expect(mockSpeak).toHaveBeenCalledWith('Readable without a provider', expect.any(Object))
  expect(mockSynthesizeSpeech).not.toHaveBeenCalled()
})

it.each(['en', 'ja', 'zh-CN'] as const)('uses the effective %s app language for local speech fallback', async language => {
  mockLanguage = language
  mockSynthesizeSpeech.mockRejectedValueOnce(new Error('Remote speech is unavailable'))

  await speakText('Read this answer', provider)

  expect(mockSpeak).toHaveBeenCalledWith('Read this answer', expect.objectContaining({ language }))
})

describe('long local speech', () => {
  it('keeps remote speech for the full supported input length', async () => {
    const text = 'a'.repeat(3998) + '😀'
    mockSynthesizeSpeech.mockResolvedValueOnce('SUQz')
    await speakText(text, provider)
    expect(mockSynthesizeSpeech).toHaveBeenCalledWith(expect.objectContaining({ text }))
    expect(mockCreatePlayer).toHaveBeenCalledTimes(1)
    expect(mockSpeak).not.toHaveBeenCalled()
  })

  it.each(['configured', 'default'])('reads the entire answer locally instead of sending a prefix to the %s provider', async source => {
    const controller = new AbortController()
    const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
    const finish = jest.fn()
    const text = 'a'.repeat(3999) + '😀' + '文'.repeat(4001)
    mockGetPrimaryConfiguredProvider.mockResolvedValue(provider)
    mockSynthesizeSpeech.mockResolvedValue('SUQz')

    await speakText(text, source === 'configured' ? provider : undefined, controller.signal, undefined, finish)
    expect(mockGetPrimaryConfiguredProvider).not.toHaveBeenCalled()
    expect(mockSynthesizeSpeech).not.toHaveBeenCalled()
    expect(mockCreatePlayer).not.toHaveBeenCalled()
    expect(mockSpeak).toHaveBeenCalledTimes(1)
    expect(removeListener).not.toHaveBeenCalled()
    const first = mockSpeak.mock.calls[0][1]
    first.onDone()
    expect(mockSpeak).toHaveBeenCalledTimes(2)
    expect(removeListener).not.toHaveBeenCalled()
    // A repeated completion from the earlier segment cannot skip the current one.
    first.onDone()
    expect(mockSpeak).toHaveBeenCalledTimes(2)
    mockSpeak.mock.calls[1][1].onDone()
    expect(mockSpeak).toHaveBeenCalledTimes(3)
    const segments = mockSpeak.mock.calls.map(([segment]) => segment as string)
    expect(segments.join('')).toBe(text)
    expect(segments.every(segment => segment.length <= 4000)).toBe(true)
    expect(segments[0]).toBe('a'.repeat(3999))
    expect(segments[1].startsWith('😀')).toBe(true)
    expect(removeListener).not.toHaveBeenCalled()
    expect(finish).not.toHaveBeenCalled()
    mockSpeak.mock.calls[2][1].onDone()
    expect(removeListener).toHaveBeenCalledTimes(1)
    expect(finish).toHaveBeenCalledTimes(1)
  })

  it('reads every segment through the public local speech entry', async () => {
    const text = '文'.repeat(4001)
    expect(speakTextLocally(text)).toBeUndefined()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(mockSpeak).toHaveBeenCalledTimes(1)
    mockSpeak.mock.calls[0][1].onDone()
    expect(mockSpeak.mock.calls.map(([segment]) => segment).join('')).toBe(text)
  })

  it.each(['stop', 'local replacement', 'provider lookup'] as const)('does not continue public Web speech after %s without waiting for a stop event', async action => {
    const platform = jest.replaceProperty(Platform, 'OS', 'web')
    const restoreApis = installWebSpeechApis({ speak: jest.fn() }, function () {})
    const lookup = deferred<AIProvider | null>()
    let replacement: Promise<void> | undefined
    try {
      speakTextLocally('文'.repeat(4001))
      const first = mockSpeak.mock.calls[0][1]
      if (action === 'stop') stopSpeaking()
      else if (action === 'local replacement') speakTextLocally('New local answer')
      else {
        mockGetPrimaryConfiguredProvider.mockReturnValueOnce(lookup.promise)
        replacement = speakText('New answer awaiting a provider')
      }
      const calls = mockSpeak.mock.calls.length
      first.onDone()
      expect(mockSpeak).toHaveBeenCalledTimes(calls)
    } finally {
      lookup.resolve(null)
      await replacement
      restoreApis()
      platform.restore()
    }
  })

  it.each(['stop', 'cancel', 'supersede'] as const)('does not continue an old segment after %s', async action => {
    const controller = new AbortController()
    const onPlaybackError = jest.fn()
    mockSynthesizeSpeech.mockResolvedValue('')
    await speakText('文'.repeat(4001), provider, controller.signal, onPlaybackError)
    const first = mockSpeak.mock.calls[0][1]
    if (action === 'stop') stopSpeaking()
    else if (action === 'cancel') controller.abort()
    else await speakText('New answer', provider)
    const calls = mockSpeak.mock.calls.length
    first.onDone()
    first.onError(new Error('Late segment failure'))
    expect(mockSpeak).toHaveBeenCalledTimes(calls)
    expect(onPlaybackError).not.toHaveBeenCalled()
  })

  it.each(['onStopped', 'onError'] as const)('does not continue after %s and ignores a later completion', async event => {
    const controller = new AbortController()
    const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
    const onPlaybackError = jest.fn()
    const failure = new Error('Local segment failed')
    await speakText('文'.repeat(4001), provider, controller.signal, onPlaybackError)
    const first = mockSpeak.mock.calls[0][1]
    first[event](failure)
    first.onDone()
    first.onError(failure)
    expect(mockSpeak).toHaveBeenCalledTimes(1)
    expect(removeListener).toHaveBeenCalledTimes(1)
    expect(onPlaybackError).toHaveBeenCalledTimes(event === 'onError' ? 1 : 0)
  })

  it('reports a failed later segment and permits another reading', async () => {
    const onPlaybackError = jest.fn()
    const failure = new Error('Cannot start the next segment')
    mockSynthesizeSpeech.mockResolvedValue('')
    mockSpeak.mockImplementationOnce(() => undefined).mockImplementationOnce(() => { throw failure })
    await speakText('文'.repeat(4001), provider, undefined, onPlaybackError)
    expect(() => mockSpeak.mock.calls[0][1].onDone()).not.toThrow()
    expect(onPlaybackError).toHaveBeenCalledWith(failure)
    await speakText('Retry answer', provider)
    expect(mockSpeak).toHaveBeenLastCalledWith('Retry answer', expect.any(Object))
  })
})

it.each(['ios', 'android'] as const)('uses the updated app language for subsequent public local speech on %s', async runtime => {
  const platform = jest.replaceProperty(Platform, 'OS', runtime)
  try {
    mockLanguage = 'en'
    speakTextLocally('Read this answer')
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(mockSpeak).toHaveBeenLastCalledWith('Read this answer', expect.objectContaining({ language: 'en' }))

    mockLanguage = 'ja'
    speakTextLocally('次の回答')
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(mockSpeak).toHaveBeenLastCalledWith('次の回答', expect.objectContaining({ language: 'ja' }))
  } finally { platform.restore() }
})

describe('Android local speech initialization', () => {
  const localProvider: AIProvider = { ...provider, capabilities: { ...DEFAULT_PROVIDER_CAPABILITIES, speech: false } }

  beforeEach(() => { jest.replaceProperty(Platform, 'OS', 'android') })
  afterEach(() => { jest.restoreAllMocks() })

  it.each([['modern', AbortController], ['React Native', NativeAbortController]] as const)(
    'does not enqueue speech after %s owner cancellation during initialization', async (_runtime, Controller) => {
      const controller = new Controller()
      const signal = controller.signal as unknown as AbortSignal
      const removeListener = jest.spyOn(signal, 'removeEventListener')
      const ready = deferred<[]>()
      mockGetVoices.mockReturnValueOnce(ready.promise)
      const reading = speakText('Leave before local speech is ready', localProvider, signal)

      controller.abort()
      ready.resolve([])
      await reading

      expect(mockSpeak).not.toHaveBeenCalled()
      expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
    },
  )

  it('does not enqueue speech when stopped during initialization', async () => {
    const ready = deferred<[]>()
    const onFinish = jest.fn()
    mockGetVoices.mockReturnValueOnce(ready.promise)
    const reading = speakText('Stop before local speech is ready', localProvider, undefined, undefined, onFinish)

    stopSpeaking()
    expect(onFinish).toHaveBeenCalledTimes(1)
    ready.resolve([])
    await reading

    expect(onFinish).toHaveBeenCalledTimes(1)
    expect(mockSpeak).not.toHaveBeenCalled()
  })

  it('keeps the latest local speech when the superseded initialization completes late', async () => {
    const ready = deferred<[]>()
    const previous = new AbortController()
    const removeListener = jest.spyOn(previous.signal, 'removeEventListener')
    mockGetVoices.mockReturnValueOnce(ready.promise)
    const older = speakText('Old local answer', localProvider, previous.signal)
    await speakText('New local answer', localProvider)
    mockStop.mockClear()

    ready.resolve([])
    await older
    previous.abort()

    expect(mockSpeak).toHaveBeenCalledTimes(1)
    expect(mockSpeak).toHaveBeenCalledWith('New local answer', expect.any(Object))
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(mockStop).not.toHaveBeenCalled()
  })

  it('starts the current local speech only after initialization completes', async () => {
    const ready = deferred<[]>()
    mockGetVoices.mockReturnValueOnce(ready.promise)
    const reading = speakText('Ready local answer', localProvider)
    try {
      expect(mockSpeak).not.toHaveBeenCalled()
    } finally {
      ready.resolve([])
      await reading
    }

    expect(mockGetVoices).toHaveBeenCalledTimes(1)
    expect(mockSpeak).toHaveBeenCalledWith('Ready local answer', expect.any(Object))
  })

  it('releases the owner listener when initialization fails without rejecting the reading', async () => {
    const controller = new AbortController()
    const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
    mockGetVoices.mockRejectedValueOnce(new Error('Local speech initialization failed'))

    await expect(speakText('Unavailable local speech', localProvider, controller.signal)).resolves.toBeUndefined()
    mockStop.mockClear()
    controller.abort()

    expect(mockSpeak).not.toHaveBeenCalled()
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
    expect(mockStop).not.toHaveBeenCalled()
  })

  it('waits for initialization before speaking through the public local API', async () => {
    const ready = deferred<[]>()
    mockGetVoices.mockReturnValueOnce(ready.promise)
    expect(speakTextLocally('Public local answer')).toBeUndefined()
    try {
      expect(mockSpeak).not.toHaveBeenCalled()
    } finally {
      ready.resolve([])
      await new Promise<void>(resolve => setImmediate(resolve))
    }

    expect(mockSpeak).toHaveBeenCalledWith('Public local answer', expect.any(Object))
  })

  it('does not enqueue a stopped public local request after initialization', async () => {
    const ready = deferred<[]>()
    mockGetVoices.mockReturnValueOnce(ready.promise)
    speakTextLocally('Stopped public local answer')
    stopSpeaking()
    ready.resolve([])
    await new Promise<void>(resolve => setImmediate(resolve))

    expect(mockSpeak).not.toHaveBeenCalled()
  })

  it('keeps a new reading when public local initialization completes late', async () => {
    const ready = deferred<[]>()
    mockGetVoices.mockReturnValueOnce(ready.promise)
    speakTextLocally('Old public local answer')
    await speakText('New owned answer', localProvider)
    mockStop.mockClear()
    ready.resolve([])
    await new Promise<void>(resolve => setImmediate(resolve))

    expect(mockSpeak).toHaveBeenCalledTimes(1)
    expect(mockSpeak).toHaveBeenCalledWith('New owned answer', expect.any(Object))
    expect(mockStop).not.toHaveBeenCalled()
  })

  it('handles public local initialization failure and permits the next reading', async () => {
    mockGetVoices.mockRejectedValueOnce(new Error('Local speech initialization failed'))
    expect(speakTextLocally('Unavailable public local speech')).toBeUndefined()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(mockSpeak).not.toHaveBeenCalled()

    await speakText('Recovered local answer', localProvider)
    expect(mockSpeak).toHaveBeenCalledTimes(1)
    expect(mockSpeak).toHaveBeenCalledWith('Recovered local answer', expect.any(Object))
  })
})

it.each(['ios', 'web'] as const)('keeps public local speech synchronous on %s', runtime => {
  const platform = jest.replaceProperty(Platform, 'OS', runtime)
  const restoreApis = installWebSpeechApis({ speak: jest.fn() }, class {})
  try {
    expect(speakTextLocally('Immediate local answer')).toBeUndefined()
    expect(mockSpeak).toHaveBeenCalledWith('Immediate local answer', expect.any(Object))
    expect(mockGetVoices).not.toHaveBeenCalled()
  } finally { restoreApis(); platform.restore() }
})

describe('Web local speech availability', () => {
  const localProvider: AIProvider = { ...provider, capabilities: { ...DEFAULT_PROVIDER_CAPABILITIES, speech: false } }
  beforeEach(() => { jest.replaceProperty(Platform, 'OS', 'web') })
  afterEach(() => { jest.restoreAllMocks() })

  it.each([
    { missing: 'synthesizer', synthesis: undefined, utterance: class {} },
    { missing: 'speak method', synthesis: {}, utterance: class {} },
    { missing: 'utterance constructor', synthesis: { speak: jest.fn() }, utterance: undefined },
  ])('rejects an unavailable Web $missing before calling the SDK and releases the owner', async ({ synthesis, utterance }) => {
    const restoreApis = installWebSpeechApis(synthesis, utterance)
    const controller = new AbortController()
    const removeListener = jest.spyOn(controller.signal, 'removeEventListener')
    try {
      await expect(speakText('Unsupported browser reading', localProvider, controller.signal)).rejects.toThrow('Local speech synthesis is unavailable in this browser.')
      expect(mockSpeak).not.toHaveBeenCalled()
      expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
      mockStop.mockClear()
      controller.abort()
      expect(mockStop).not.toHaveBeenCalled()
    } finally { restoreApis() }
  })

  it('keeps local reading available when both Web speech APIs exist', async () => {
    const restoreApis = installWebSpeechApis({ speak: jest.fn() }, class {})
    try {
      await expect(speakText('Supported browser reading', localProvider)).resolves.toBeUndefined()
      expect(mockSpeak).toHaveBeenCalledWith('Supported browser reading', expect.objectContaining({ language: 'zh-CN' }))
    } finally { restoreApis() }
  })

  it('reports unavailable Web speech through the synchronous local API', () => {
    const restoreApis = installWebSpeechApis(undefined, undefined)
    try {
      expect(() => speakTextLocally('Unsupported public reading')).toThrow('Local speech synthesis is unavailable in this browser.')
      expect(mockSpeak).not.toHaveBeenCalled()
    } finally { restoreApis() }
  })
})

it.each(['lookup', 'synthesis'] as const)('cancels only the superseded %s when two readings share an owner', async phase => {
  const owner = new AbortController()
  const lookup = deferred<AIProvider>()
  const synthesis = deferred<string>()
  mockGetPrimaryConfiguredProvider.mockReturnValueOnce(lookup.promise)
  if (phase === 'synthesis') mockSynthesizeSpeech.mockReturnValueOnce(synthesis.promise)
  mockSynthesizeSpeech.mockResolvedValueOnce('TkVX')
  const first = speakText('First message', phase === 'lookup' ? undefined : provider, owner.signal)
  const previous = (phase === 'lookup' ? mockGetPrimaryConfiguredProvider : mockSynthesizeSpeech).mock.calls[0][0].signal
  expect(previous.aborted).toBe(false)
  await speakText('Next message', provider, owner.signal)
  const current = mockSynthesizeSpeech.mock.calls.at(-1)![0].signal
  lookup.resolve(provider)
  synthesis.resolve('T0xE')
  await first

  expect(previous.aborted).toBe(true)
  expect(owner.signal.aborted).toBe(false)
  expect(current.aborted).toBe(false)
  expect(mockWrite).toHaveBeenCalledTimes(1)
  expect(mockWrite).toHaveBeenCalledWith(expect.any(String), 'TkVX', { encoding: 'base64' })
  expect(mockSpeak).not.toHaveBeenCalled()
  owner.abort()
  expect(mockCreatePlayer.mock.results[0].value.pause).toHaveBeenCalledTimes(1)
})

it('does not fall back for an outdated request whose provider lookup fails late', async () => {
  const lookup = deferred<AIProvider>()
  mockGetPrimaryConfiguredProvider.mockReturnValueOnce(lookup.promise)
  mockSynthesizeSpeech.mockResolvedValueOnce('U0VDT05E')
  const older = speakText('Old answer')
  await speakText('New answer', provider)
  const latest = mockCreatePlayer.mock.results[0].value
  const settled = expect(older).resolves.toBeUndefined()
  lookup.reject(new Error('Provider configuration changed'))
  await settled
  expect(mockSpeak).not.toHaveBeenCalled()
  expect(latest.pause).not.toHaveBeenCalled()
})

it.each([['modern', AbortController], ['React Native', NativeAbortController]] as const)(
  'passes %s owner cancellation to the default provider lookup for speech', async (_runtime, Controller) => {
    const controller = new Controller()
    const signal = controller.signal as unknown as AbortSignal
    const lookup = deferred<AIProvider>()
    mockGetPrimaryConfiguredProvider.mockReturnValueOnce(lookup.promise)
    const reading = speakText('Leave before provider lookup finishes', undefined, signal)
    try {
      const request = mockGetPrimaryConfiguredProvider.mock.calls[0][0]
      expect(request.signal.aborted).toBe(false)
      controller.abort()
      expect(request.signal.aborted).toBe(true)
    } finally {
      lookup.resolve(provider)
      await expect(reading).resolves.toBeUndefined()
    }
    expect(mockSynthesizeSpeech).not.toHaveBeenCalled()
    expect(mockSpeak).not.toHaveBeenCalled()
  },
)

it('passes the voice cancellation signal together with the locally read recording', async () => {
  const controller = new AbortController()
  mockTranscribe.mockResolvedValue('Synthetic transcript')
  await expect(transcribeLocalAudio('file:///speech-cache/recording.wav', provider, controller.signal)).resolves.toBe('Synthetic transcript')
  expect(mockTranscribe).toHaveBeenCalledWith(expect.objectContaining({
    audioBase64: 'AQID', mimeType: 'audio/wav', fileName: 'recording.wav', signal: controller.signal,
  }))
})

it.each([['modern', AbortController], ['React Native', NativeAbortController]] as const)(
  'does not read the recording after %s cancellation during provider selection', async (_runtime, Controller) => {
    const controller = new Controller()
    const signal = controller.signal as unknown as AbortSignal
    const lookupStarted = deferred<void>()
    const lookup = deferred<AIProvider>()
    mockGetPrimaryConfiguredProvider.mockImplementationOnce(() => {
      lookupStarted.resolve(undefined)
      return lookup.promise
    })
    const transcription = transcribeLocalAudio('file:///speech-cache/recording.wav', undefined, signal)
    const cancelled = expect(transcription).rejects.toMatchObject({ name: 'AbortError' })
    await lookupStarted.promise
    controller.abort()
    lookup.resolve(provider)
    await cancelled

    expect(mockRead).not.toHaveBeenCalled()
    expect(mockTranscribe).not.toHaveBeenCalled()
    expect(mockGetPrimaryConfiguredProvider).toHaveBeenCalledWith({ signal })
  },
)

it('keeps the cancellation signal while selecting a provider for an active transcription', async () => {
  const controller = new AbortController()
  mockGetPrimaryConfiguredProvider.mockResolvedValueOnce(provider)
  mockTranscribe.mockResolvedValueOnce('Selected provider transcript')
  await expect(transcribeLocalAudio('file:///speech-cache/recording.wav', undefined, controller.signal))
    .resolves.toBe('Selected provider transcript')
  expect(mockGetPrimaryConfiguredProvider).toHaveBeenCalledWith({ signal: controller.signal })
  expect(mockRead).toHaveBeenCalledTimes(1)
  expect(mockTranscribe).toHaveBeenCalledWith(expect.objectContaining({ provider, signal: controller.signal }))
})

describe('transcription audio size limit', () => {
  const uri = 'file:///speech-cache/recording.m4a'
  function audioBase64(size: number): string {
    return 'AAAA'.repeat(Math.floor(size / 3)) + (size % 3 === 1 ? 'AA==' : size % 3 === 2 ? 'AAA=' : '')
  }

  it('rejects an empty recording before selecting a provider or reading its contents', async () => {
    mockGetInfo.mockResolvedValueOnce({ exists: true, size: 0 })
    mockGetPrimaryConfiguredProvider.mockResolvedValueOnce(provider)

    await expect(transcribeLocalAudio(uri)).rejects.toThrow('Audio recording is empty')
    expect(mockGetPrimaryConfiguredProvider).not.toHaveBeenCalled()
    expect(mockRead).not.toHaveBeenCalled()
    expect(mockTranscribe).not.toHaveBeenCalled()
  })

  it.each([undefined, 3])('does not send an empty read even when the reported size is %s', async size => {
    mockGetInfo.mockResolvedValueOnce({ exists: true, size })
    mockRead.mockResolvedValueOnce('')

    await expect(transcribeLocalAudio(uri, provider)).rejects.toThrow('Audio recording is empty')
    expect(mockRead).toHaveBeenCalledTimes(1)
    expect(mockTranscribe).not.toHaveBeenCalled()
  })

  it.each(['unavailable', 'missing', 'unknown', 'underreported'] as const)(
    'rejects oversized audio before transcription when file information is %s', async information => {
      if (information === 'unavailable') mockGetInfo.mockRejectedValueOnce(new Error('File information is unavailable'))
      else mockGetInfo.mockResolvedValueOnce(information === 'missing' ? { exists: false }
        : information === 'unknown' ? { exists: true } : { exists: true, size: 3 })
      mockRead.mockResolvedValueOnce(audioBase64(MAX_IMPORT_TEXT_FILE_BYTES + 1))
      mockTranscribe.mockResolvedValueOnce('Oversized audio must not be sent')

      await expect(transcribeLocalAudio(uri, provider)).rejects.toThrow('error.fileTooLarge')

      expect(mockRead).toHaveBeenCalledTimes(1)
      expect(mockTranscribe).not.toHaveBeenCalled()
    },
  )

  it.each([MAX_IMPORT_TEXT_FILE_BYTES - 1, MAX_IMPORT_TEXT_FILE_BYTES])(
    'preserves padded audio within the actual byte limit (%i bytes)', async size => {
      mockGetInfo.mockRejectedValueOnce(new Error('File information is unavailable'))
      const base64 = audioBase64(size)
      mockRead.mockResolvedValueOnce(base64)
      mockTranscribe.mockResolvedValueOnce('Within the audio limit')

      await expect(transcribeLocalAudio(uri, provider)).resolves.toBe('Within the audio limit')

      expect(mockTranscribe).toHaveBeenCalledTimes(1)
      expect(mockTranscribe).toHaveBeenCalledWith(expect.objectContaining({ audioBase64: base64 }))
    },
  )

  it('rejects oversized file information before reading audio or selecting a provider', async () => {
    mockGetInfo.mockResolvedValueOnce({ exists: true, size: MAX_IMPORT_TEXT_FILE_BYTES + 1 })

    await expect(transcribeLocalAudio(uri)).rejects.toThrow('error.fileTooLarge')

    expect(mockGetPrimaryConfiguredProvider).not.toHaveBeenCalled()
    expect(mockRead).not.toHaveBeenCalled()
    expect(mockTranscribe).not.toHaveBeenCalled()
  })

  it.each(['oversized', 'rejected'] as const)('stops waiting for cancelled recording metadata before a late %s result', async outcome => {
    const controller = new NativeAbortController()
    const metadata = deferred<{ exists: true; size: number }>()
    mockGetInfo.mockReturnValueOnce(metadata.promise)
    const pending = transcribeLocalAudio(uri, undefined, controller.signal as unknown as AbortSignal)
    expect(mockGetInfo).toHaveBeenCalledWith(uri)
    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    if (outcome === 'oversized') metadata.resolve({ exists: true, size: MAX_IMPORT_TEXT_FILE_BYTES + 1 })
    else metadata.reject(new Error('Recording already removed'))
    await Promise.resolve()
    expect(mockGetPrimaryConfiguredProvider).not.toHaveBeenCalled()
    expect(mockRead).not.toHaveBeenCalled()
    expect(mockTranscribe).not.toHaveBeenCalled()
  })

  it('preserves cancellation when an oversized read finishes after the owner leaves', async () => {
    const controller = new AbortController()
    mockRead.mockImplementationOnce(async () => {
      controller.abort()
      return audioBase64(MAX_IMPORT_TEXT_FILE_BYTES + 1)
    })

    await expect(transcribeLocalAudio(uri, provider, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })

    expect(mockRead).toHaveBeenCalledTimes(1)
    expect(mockTranscribe).not.toHaveBeenCalled()
  })
})

it('starts recording with the React Native cancellation signal', async () => {
  const controller = new NativeAbortController()
  const signal = controller.signal as unknown as AbortSignal
  const recorder = { uri: null, prepareToRecordAsync: jest.fn(async () => undefined), record: jest.fn(), stop: jest.fn(async () => undefined) }
  await expect(startLocalAudioRecording(recorder as unknown as Parameters<typeof startLocalAudioRecording>[0], signal)).resolves.toBeUndefined()
  expect(mockSetAudioMode).toHaveBeenCalledWith({ allowsRecording: true, playsInSilentMode: true })
  expect(recorder.prepareToRecordAsync).toHaveBeenCalledTimes(1)
  expect(recorder.record).toHaveBeenCalledTimes(1)
  await cancelLocalAudioRecording(recorder as unknown as Parameters<typeof cancelLocalAudioRecording>[0], true)
})

it.each([['modern', AbortController], ['React Native', NativeAbortController]] as const)(
  'releases a recorder prepared after %s cancellation without activating the microphone', async (_runtime, Controller) => {
    const controller = new Controller()
    const startedPreparing = deferred<void>()
    const finishPreparing = deferred<void>()
    const recorder = {
      uri: 'file:///speech-cache/cancelled.wav',
      prepareToRecordAsync: jest.fn(() => { startedPreparing.resolve(undefined); return finishPreparing.promise }),
      record: jest.fn(),
      stop: jest.fn(async () => { throw new Error('Recording did not start') }),
    }
    const signal = controller.signal as unknown as AbortSignal
    const preparing = startLocalAudioRecording(recorder as unknown as Parameters<typeof startLocalAudioRecording>[0], signal)
    const pending = preparing.then(() => undefined, (error: unknown) => error)
    await Promise.race([startedPreparing.promise, pending.then(error => { throw error ?? new Error('Recorder preparation was skipped') })])
    controller.abort()
    finishPreparing.resolve(undefined)
    expect(await pending).toMatchObject({ name: 'AbortError' })

    expect(recorder.record).not.toHaveBeenCalled()
    expect(recorder.stop).toHaveBeenCalledTimes(1)
    expect(mockSetAudioMode).toHaveBeenLastCalledWith({ allowsRecording: false, playsInSilentMode: true })
    expect(mockDelete).toHaveBeenCalledWith(recorder.uri, { idempotent: true })
  },
)

it('deletes the recording and restores audio mode when native stopping fails', async () => {
  const error = new Error('Native recorder could not stop')
  const recorder = { uri: 'file:///speech-cache/interrupted.wav', stop: jest.fn().mockRejectedValue(error) }
  await expect(stopLocalAudioRecording(recorder as unknown as Parameters<typeof stopLocalAudioRecording>[0])).rejects.toBe(error)
  expect(mockDelete).toHaveBeenCalledWith(recorder.uri, { idempotent: true })
  expect(mockSetAudioMode).toHaveBeenLastCalledWith({ allowsRecording: false, playsInSilentMode: true })
})

describe('native recording stop result', () => {
  afterEach(() => jest.restoreAllMocks())

  it('rejects an Android stop failure returned as a status instead of a rejected promise', async () => {
    jest.replaceProperty(Platform, 'OS', 'android')
    const uri = 'file:///speech-cache/failed-android-stop.m4a'
    const recorder = {
      uri,
      stop: jest.fn(async () => ({ canRecord: false, isRecording: false, durationMillis: 0 })),
    }

    await expect(stopLocalAudioRecording(recorder as unknown as Parameters<typeof stopLocalAudioRecording>[0]))
      .rejects.toThrow('Audio recording could not be saved')

    expect(mockDelete).toHaveBeenCalledWith(uri, { idempotent: true })
    expect(mockSetAudioMode).toHaveBeenLastCalledWith({ allowsRecording: false, playsInSilentMode: true })
  })

  it.each(['android', 'ios'] as const)('preserves a successful %s recording', async platform => {
    jest.replaceProperty(Platform, 'OS', platform)
    const uri = `file:///speech-cache/successful-${platform}-stop.m4a`
    const recorder = {
      uri,
      stop: jest.fn(async () => platform === 'android'
        ? { canRecord: false, isRecording: false, durationMillis: 1200, url: uri }
        : undefined),
    }

    await expect(stopLocalAudioRecording(recorder as unknown as Parameters<typeof stopLocalAudioRecording>[0]))
      .resolves.toBe(uri)

    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockSetAudioMode).toHaveBeenLastCalledWith({ allowsRecording: false, playsInSilentMode: true })
  })
})

it.each(['resolved', 'rejected'] as const)('retains the recording URI when the recorder is released during a %s stop', async outcome => {
  const stopped = deferred<void>()
  const failure = new Error('Native recorder could not stop')
  const uri = 'file:///speech-cache/released-during-stop.m4a'
  let released = false
  const recorder = {
    get uri() { if (released) throw new Error('Native recorder already released'); return uri },
    stop: jest.fn(() => stopped.promise),
  }
  const result = stopLocalAudioRecording(recorder as unknown as Parameters<typeof stopLocalAudioRecording>[0])
    .then(value => ({ uri: value }), error => ({ error }))
  released = true
  if (outcome === 'resolved') stopped.resolve(undefined)
  else stopped.reject(failure)

  await expect(result).resolves.toEqual(outcome === 'resolved' ? { uri } : { error: failure })
  if (outcome === 'rejected') expect(mockDelete).toHaveBeenCalledWith(uri, { idempotent: true })
  expect(mockSetAudioMode).toHaveBeenLastCalledWith({ allowsRecording: false, playsInSilentMode: true })
})

it('deletes the captured recording when cancellation outlives the native recorder', async () => {
  const stopped = deferred<void>()
  const uri = 'file:///speech-cache/released-during-cancel.m4a'
  let released = false
  const recorder = {
    get uri() { if (released) throw new Error('Native recorder already released'); return uri },
    stop: jest.fn(() => stopped.promise),
  }
  const cancelled = cancelLocalAudioRecording(recorder as unknown as Parameters<typeof cancelLocalAudioRecording>[0], true)
    .then(() => undefined, error => error)
  released = true
  stopped.resolve(undefined)

  await expect(cancelled).resolves.toBeUndefined()
  expect(mockDelete).toHaveBeenCalledWith(uri, { idempotent: true })
  expect(mockSetAudioMode).toHaveBeenLastCalledWith({ allowsRecording: false, playsInSilentMode: true })
})

describe('recording audio mode ownership', () => {
  let allowsRecording: boolean

  beforeEach(() => {
    allowsRecording = false
    mockSetAudioMode.mockImplementation(async (mode: { allowsRecording: boolean }) => { allowsRecording = mode.allowsRecording })
  })

  function recorder(uri: string) {
    return {
      uri,
      prepareToRecordAsync: jest.fn(async (): Promise<void> => undefined),
      record: jest.fn(() => { if (!allowsRecording) throw new Error('Recording mode is disabled') }),
      stop: jest.fn(async (): Promise<void> => undefined),
    }
  }

  it('keeps a new recording enabled when an aborted preparation finishes cleanup', async () => {
    const older = recorder('file:///speech-cache/older-preparation.m4a')
    const newer = recorder('file:///speech-cache/newer-preparation.m4a')
    const controller = new AbortController()
    const preparationStarted = deferred<void>()
    const preparationFinished = deferred<void>()
    const stopStarted = deferred<void>()
    const stopFinished = deferred<void>()
    older.prepareToRecordAsync.mockImplementation(() => { preparationStarted.resolve(undefined); return preparationFinished.promise })
    older.stop.mockImplementation(() => { stopStarted.resolve(undefined); return stopFinished.promise })
    const olderStart = startLocalAudioRecording(older as unknown as Parameters<typeof startLocalAudioRecording>[0], controller.signal)
      .then(() => null, error => error)
    await preparationStarted.promise
    controller.abort()
    preparationFinished.resolve(undefined)
    await stopStarted.promise

    let finishNewMode!: () => void
    mockSetAudioMode.mockImplementationOnce((mode: { allowsRecording: boolean }) => new Promise<void>(resolve => {
      finishNewMode = () => { allowsRecording = mode.allowsRecording; resolve() }
    }))
    const newerStart = startLocalAudioRecording(newer as unknown as Parameters<typeof startLocalAudioRecording>[0])
      .then(() => null, error => error)
    // Native FIFO completes the old stop before the new mode change; the old JS cleanup resumes afterward.
    stopFinished.resolve(undefined)
    finishNewMode()

    try {
      expect(await olderStart).toMatchObject({ name: 'AbortError' })
      expect(await newerStart).toBeNull()
      expect(newer.record).toHaveBeenCalledTimes(1)
      expect(allowsRecording).toBe(true)
      expect(mockDelete).toHaveBeenCalledWith(older.uri, { idempotent: true })
    } finally {
      await cancelLocalAudioRecording(newer as unknown as Parameters<typeof cancelLocalAudioRecording>[0], true)
    }
    expect(allowsRecording).toBe(false)
  })

  it.each(['stop', 'cancel'] as const)('keeps a new preparation enabled when an older %s finishes', async action => {
    const older = recorder('file:///speech-cache/older-recording.m4a')
    const newer = recorder('file:///speech-cache/newer-recording.m4a')
    await startLocalAudioRecording(older as unknown as Parameters<typeof startLocalAudioRecording>[0])
    const stopFinished = deferred<void>()
    older.stop.mockReturnValueOnce(stopFinished.promise)
    const cleanup = action === 'stop'
      ? stopLocalAudioRecording(older as unknown as Parameters<typeof stopLocalAudioRecording>[0])
      : cancelLocalAudioRecording(older as unknown as Parameters<typeof cancelLocalAudioRecording>[0], true)

    let finishNewMode!: () => void
    mockSetAudioMode.mockImplementationOnce((mode: { allowsRecording: boolean }) => new Promise<void>(resolve => {
      finishNewMode = () => { allowsRecording = mode.allowsRecording; resolve() }
    }))
    const starting = startLocalAudioRecording(newer as unknown as Parameters<typeof startLocalAudioRecording>[0])
      .then(() => null, error => error)
    stopFinished.resolve(undefined)
    finishNewMode()

    try {
      await cleanup
      expect(await starting).toBeNull()
      expect(newer.record).toHaveBeenCalledTimes(1)
      expect(allowsRecording).toBe(true)
      await cancelLocalAudioRecording(older as unknown as Parameters<typeof cancelLocalAudioRecording>[0], false)
      expect(allowsRecording).toBe(true)
    } finally {
      await cancelLocalAudioRecording(newer as unknown as Parameters<typeof cancelLocalAudioRecording>[0], true)
    }
    expect(allowsRecording).toBe(false)
  })

  it('preserves the earlier recording when a newer preparation fails', async () => {
    const older = recorder('file:///speech-cache/retained-recording.m4a')
    const newer = recorder('file:///speech-cache/failed-preparation.m4a')
    const failure = new Error('Native preparation failed')
    newer.prepareToRecordAsync.mockRejectedValueOnce(failure)
    await startLocalAudioRecording(older as unknown as Parameters<typeof startLocalAudioRecording>[0])

    try {
      await expect(startLocalAudioRecording(newer as unknown as Parameters<typeof startLocalAudioRecording>[0])).rejects.toBe(failure)
      expect(allowsRecording).toBe(true)
      expect(older.stop).not.toHaveBeenCalled()
    } finally {
      await cancelLocalAudioRecording(older as unknown as Parameters<typeof cancelLocalAudioRecording>[0], true)
    }
    expect(allowsRecording).toBe(false)
  })
})
