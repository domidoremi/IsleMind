import { act, renderHook } from '@testing-library/react-native'
import { useComposerVoiceInput } from './useComposerVoiceInput'

const recordingUri = 'file:///speech-cache/composer-lifecycle.m4a'
const mockFiles = new Set<string>()
const mockDelete = jest.fn(async (uri: string) => { mockFiles.delete(uri) })
const mockSetAudioMode = jest.fn(async (_mode: unknown): Promise<void> => undefined)
const mockRead = jest.fn(async () => 'AQID')
const mockTranscribe = jest.fn(async () => 'Offline transcript')
let mockPrepareResult: Promise<void> | undefined
let mockStopResult: Promise<void> | undefined
let mockRecorder: ReturnType<typeof createNativeRecorder>

jest.mock('expo-audio', () => ({
  AudioModule: {
    AudioRecorder: jest.fn(() => mockRecorder),
    requestRecordingPermissionsAsync: async () => ({ granted: true, status: 'granted', canAskAgain: true }),
  },
  RecordingPresets: { HIGH_QUALITY: {} },
  setAudioModeAsync: (mode: unknown) => mockSetAudioMode(mode),
  useAudioRecorderState: () => ({ durationMillis: 0, isRecording: false }),
}))
jest.mock('expo-file-system/legacy', () => ({
  EncodingType: { Base64: 'base64' },
  deleteAsync: (uri: string) => mockDelete(uri),
  getInfoAsync: async () => ({ exists: true, size: 3 }),
  readAsStringAsync: (...args: unknown[]) => mockRead(...args as []),
}))
jest.mock('expo-speech', () => ({}))
jest.mock('@/bootstrap/providerRuntime', () => ({
  transcribeProviderAudio: (...args: unknown[]) => mockTranscribe(...args as []),
}))
jest.mock('@/bootstrap/providerModelAccess', () => ({}))
jest.mock('@/store/settingsStore', () => ({
  useSettingsStore: { getState: () => ({
    settings: {},
    getPrimaryConfiguredProvider: async () => ({ id: 'offline-provider', type: 'openai' }),
  }) },
}))
jest.mock('@/modules/providers', () => ({}))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))
jest.mock('react-native', () => ({ Platform: { OS: 'android' }, Linking: {} }))

function createNativeRecorder() {
  let released = false
  let uri: string | null = null
  const assertLive = () => {
    if (released) throw new Error('Native recorder already released')
  }
  return {
    prepareToRecordAsync: jest.fn(async () => {
      assertLive()
      await mockPrepareResult
      assertLive()
      uri = recordingUri
      mockFiles.add(uri)
    }),
    record: jest.fn(assertLive),
    stop: jest.fn(() => {
      assertLive()
      return mockStopResult ?? Promise.resolve()
    }),
    release: jest.fn(() => { released = true }),
    get uri() { assertLive(); return uri },
  }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockFiles.clear()
  mockSetAudioMode.mockReset().mockResolvedValue(undefined)
  mockPrepareResult = undefined
  mockStopResult = undefined
  mockRecorder = createNativeRecorder()
})

it('deletes its recording and restores audio mode before releasing the recorder on unmount', async () => {
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript: jest.fn() }))
  await act(() => view.result.current.begin())
  expect(view.result.current.state.phase).toBe('recording')
  expect(mockFiles.has(recordingUri)).toBe(true)

  await view.unmount()
  expect(mockRecorder.release).toHaveBeenCalledTimes(1)
  expect(mockSetAudioMode).toHaveBeenLastCalledWith({ allowsRecording: false, playsInSilentMode: true })
  expect(mockDelete).toHaveBeenCalledWith(recordingUri)
  expect(mockFiles.has(recordingUri)).toBe(false)
  expect(mockDelete.mock.invocationCallOrder[0]).toBeLessThan(mockRecorder.release.mock.invocationCallOrder[0])
  expect(mockRead).not.toHaveBeenCalled()
  expect(mockTranscribe).not.toHaveBeenCalled()
})

it('cleans an in-flight stop after unmount without starting transcription', async () => {
  const nativeStop = deferred()
  mockStopResult = nativeStop.promise
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))
  await act(() => view.result.current.begin())
  let stopping!: Promise<void>
  await act(() => { stopping = view.result.current.stop() })
  expect(view.result.current.state.phase).toBe('stopping')

  try {
    await view.unmount()
    expect(mockRecorder.release).not.toHaveBeenCalled()
  } finally {
    await act(async () => { nativeStop.resolve(); await stopping })
  }
  expect(mockRecorder.release).toHaveBeenCalledTimes(1)
  expect(mockSetAudioMode).toHaveBeenLastCalledWith({ allowsRecording: false, playsInSilentMode: true })
  expect(mockDelete).toHaveBeenCalledWith(recordingUri)
  expect(mockFiles.has(recordingUri)).toBe(false)
  expect(mockRead).not.toHaveBeenCalled()
  expect(mockTranscribe).not.toHaveBeenCalled()
  expect(onTranscript).not.toHaveBeenCalled()
})

it('cleans a native preparation that finishes after unmount without starting recording', async () => {
  const nativePrepare = deferred()
  mockPrepareResult = nativePrepare.promise
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))
  let starting!: Promise<void>
  await act(() => { starting = view.result.current.begin() })
  expect(mockRecorder.prepareToRecordAsync).toHaveBeenCalledTimes(1)
  expect(mockFiles.has(recordingUri)).toBe(false)

  try {
    await view.unmount()
    expect(mockRecorder.release).not.toHaveBeenCalled()
  } finally {
    await act(async () => { nativePrepare.resolve(); await starting })
  }
  expect({
    recordingStarted: mockRecorder.record.mock.calls.length,
    restoredMode: mockSetAudioMode.mock.calls.some(([mode]) => !(mode as { allowsRecording: boolean }).allowsRecording),
    deleted: mockDelete.mock.calls.some(([uri]) => uri === recordingUri),
    fileRetained: mockFiles.has(recordingUri),
  }).toEqual({ recordingStarted: 0, restoredMode: true, deleted: true, fileRetained: false })
  expect(mockRecorder.release).toHaveBeenCalledTimes(1)
  expect(mockRead).not.toHaveBeenCalled()
  expect(mockTranscribe).not.toHaveBeenCalled()
  expect(onTranscript).not.toHaveBeenCalled()
})

it('restores a pending audio-mode change after unmount without preparing or starting recording', async () => {
  const audioMode = deferred()
  mockSetAudioMode.mockImplementationOnce(() => audioMode.promise)
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))
  let starting!: Promise<void>
  await act(() => { starting = view.result.current.begin() })
  expect(mockSetAudioMode).toHaveBeenCalledWith({ allowsRecording: true, playsInSilentMode: true })
  expect(mockRecorder.prepareToRecordAsync).not.toHaveBeenCalled()

  try {
    await view.unmount()
    expect(mockRecorder.release).not.toHaveBeenCalled()
  } finally {
    await act(async () => { audioMode.resolve(); await starting })
  }
  expect(mockSetAudioMode).toHaveBeenLastCalledWith({ allowsRecording: false, playsInSilentMode: true })
  expect(mockRecorder.prepareToRecordAsync).not.toHaveBeenCalled()
  expect(mockRecorder.record).not.toHaveBeenCalled()
  expect(mockFiles.size).toBe(0)
  expect(mockRecorder.release).toHaveBeenCalledTimes(1)
  expect(mockRead).not.toHaveBeenCalled()
  expect(mockTranscribe).not.toHaveBeenCalled()
  expect(onTranscript).not.toHaveBeenCalled()
})
