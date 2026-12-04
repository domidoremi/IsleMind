import { AbortController as NativeAbortController } from 'abort-controller'
import type { AIProvider } from '@/types/providerContracts'
import { DEFAULT_PROVIDER_CAPABILITIES } from '@/modules/providers'
import { speakText, startLocalAudioRecording, stopLocalAudioRecording, stopSpeaking, transcribeLocalAudio } from './speech'

const mockSynthesizeSpeech = jest.fn()
const mockTranscribe = jest.fn()
const mockWrite = jest.fn()
const mockDelete = jest.fn()
const mockCreatePlayer = jest.fn()
const mockSetAudioMode = jest.fn()
const mockSpeak = jest.fn()
const mockStop = jest.fn()
const mockGetPrimaryConfiguredProvider = jest.fn()

jest.mock('expo-file-system/legacy', () => ({
  cacheDirectory: 'file:///speech-cache/', EncodingType: { Base64: 'base64' },
  getInfoAsync: async () => ({ exists: true, size: 3 }),
  readAsStringAsync: async () => 'AQID',
  writeAsStringAsync: (...args: unknown[]) => mockWrite(...args),
  deleteAsync: (...args: unknown[]) => mockDelete(...args),
}))
jest.mock('expo-speech', () => ({ speak: (...args: unknown[]) => mockSpeak(...args), stop: () => mockStop() }))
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
  settings: {},
  getPrimaryConfiguredProvider: () => mockGetPrimaryConfiguredProvider(),
}) } }))
jest.mock('@/i18n/service', () => ({}))
jest.mock('@/modules/providers', () => ({
  DEFAULT_PROVIDER_CAPABILITIES: jest.requireActual('@/modules/providers/providerRegistry').DEFAULT_PROVIDER_CAPABILITIES,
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

beforeEach(() => {
  jest.resetAllMocks()
  mockWrite.mockResolvedValue(undefined)
  mockDelete.mockResolvedValue(undefined)
  mockCreatePlayer.mockImplementation(player)
  mockSetAudioMode.mockResolvedValue(undefined)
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
  stopSpeaking()
  synthesis.resolve('U1RPVA==')
  await reading
  expect(mockWrite).not.toHaveBeenCalled()
  expect(mockCreatePlayer).not.toHaveBeenCalled()
  expect(mockSpeak).not.toHaveBeenCalled()
})

it('cleans only the superseded cache file when its write finishes after a newer playback', async () => {
  const writeStarted = deferred<string>()
  const finishWrite = deferred<void>()
  mockSynthesizeSpeech.mockResolvedValue('SUQz')
  mockWrite.mockImplementationOnce((uri: string) => { writeStarted.resolve(uri); return finishWrite.promise })
  const clock = jest.spyOn(Date, 'now').mockReturnValue(4_000)
  try {
    const older = speakText('First answer', provider)
    const oldUri = await writeStarted.promise
    await speakText('Second answer', provider)
    const newUri = mockWrite.mock.calls[1][0]
    expect(newUri).not.toBe(oldUri)
    finishWrite.resolve(undefined)
    await older
    expect(mockCreatePlayer).toHaveBeenCalledTimes(1)
    expect(mockCreatePlayer).toHaveBeenCalledWith({ uri: newUri })
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockDelete).toHaveBeenCalledWith(oldUri, { idempotent: true })
  } finally { clock.mockRestore() }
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

it('passes the voice cancellation signal together with the locally read recording', async () => {
  const controller = new AbortController()
  mockTranscribe.mockResolvedValue('Synthetic transcript')
  await expect(transcribeLocalAudio('file:///speech-cache/recording.wav', provider, controller.signal)).resolves.toBe('Synthetic transcript')
  expect(mockTranscribe).toHaveBeenCalledWith(expect.objectContaining({
    audioBase64: 'AQID', mimeType: 'audio/wav', fileName: 'recording.wav', signal: controller.signal,
  }))
})

it('starts recording with the React Native cancellation signal', async () => {
  const controller = new NativeAbortController()
  const signal = controller.signal as unknown as AbortSignal
  const recorder = { prepareToRecordAsync: jest.fn(async () => undefined), record: jest.fn() }
  await expect(startLocalAudioRecording(recorder as unknown as Parameters<typeof startLocalAudioRecording>[0], signal)).resolves.toBeUndefined()
  expect(mockSetAudioMode).toHaveBeenCalledWith({ allowsRecording: true, playsInSilentMode: true })
  expect(recorder.prepareToRecordAsync).toHaveBeenCalledTimes(1)
  expect(recorder.record).toHaveBeenCalledTimes(1)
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
