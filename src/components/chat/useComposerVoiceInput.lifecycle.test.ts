import { act, renderHook } from '@testing-library/react-native'
import type { RecordingStatus } from 'expo-audio'
import { Platform } from 'react-native'
import { useComposerVoiceInput } from './useComposerVoiceInput'

const recordingUri = 'file:///speech-cache/composer-lifecycle.m4a'
const mockFiles = new Set<string>()
const mockDelete = jest.fn(async (uri: string) => { mockFiles.delete(uri) })
const mockSetAudioMode = jest.fn(async (_mode: unknown): Promise<void> => undefined)
const mockRead = jest.fn(async () => 'AQID')
const mockGetInfo = jest.fn(async () => ({ exists: true, size: 3 }))
const mockTranscribe = jest.fn(async () => 'Offline transcript')
let mockPrepareResult: Promise<void> | undefined
let mockStopResult: Promise<unknown> | undefined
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
  getInfoAsync: () => mockGetInfo(),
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

// Expo Android emits recorder errors without an id, unlike the explicit stop event.
type RecorderUpdate = Omit<RecordingStatus, 'id'> & { id?: string }
const nativeFailure = { isFinished: true, hasError: true, error: 'Recording failed', url: null }

function createNativeRecorder() {
  let released = false
  let uri: string | null = null
  const listeners = new Set<(status: RecorderUpdate) => void>()
  const assertLive = () => {
    if (released) throw new Error('Native recorder already released')
  }
  return {
    id: 'composer-recorder',
    addListener: jest.fn((event: string, listener: (status: RecorderUpdate) => void) => {
      assertLive()
      if (event !== 'recordingStatusUpdate') throw new Error('Unknown event')
      listeners.add(listener)
      return { remove: () => { assertLive(); listeners.delete(listener) } }
    }),
    listeners,
    emit: (status: RecorderUpdate) => { for (const listener of listeners) listener(status) },
    replaceFile: (nextUri: string) => { uri = nextUri; mockFiles.add(uri) },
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
  mockDelete.mockReset().mockImplementation(async (uri: string) => { mockFiles.delete(uri) })
  mockSetAudioMode.mockReset().mockResolvedValue(undefined)
  mockTranscribe.mockReset().mockResolvedValue('Offline transcript')
  mockPrepareResult = undefined
  mockStopResult = undefined
  mockRecorder = createNativeRecorder()
})

afterEach(() => jest.restoreAllMocks())

it.each(['recorder error', 'file limit', 'encoding error', 'media reset'] as const)(
  'discards a recording on a native %s and only transcribes a fresh retry', async reason => {
    const ios = reason === 'encoding error' || reason === 'media reset'
    if (ios) jest.replaceProperty(Platform, 'OS', 'ios')
    const onTranscript = jest.fn()
    const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))
    try {
      await act(() => view.result.current.begin())
      const [oldListener] = mockRecorder.listeners
      const { id } = mockRecorder
      if (reason === 'media reset') mockRecorder.replaceFile('file:///speech-cache/new-recorder.m4a')
      const failure = reason === 'media reset'
        ? { id, isFinished: true, hasError: false, error: null, url: null, mediaServicesDidReset: true }
        : reason === 'file limit' ? { ...nativeFailure, error: null, url: recordingUri }
        : ios ? { ...nativeFailure, id } : nativeFailure
      await act(async () => { mockRecorder.emit(failure); mockRecorder.emit(failure) })
      expect(view.result.current.state).toMatchObject({ phase: 'error', kind: 'recording' })
      expect(mockRecorder.listeners.size).toBe(0)
      expect(mockRecorder.stop).toHaveBeenCalledTimes(1)
      expect(mockDelete).toHaveBeenCalledTimes(reason === 'media reset' ? 2 : 1)
      expect(mockFiles.size).toBe(0)
      expect(mockSetAudioMode).toHaveBeenLastCalledWith({ allowsRecording: false, playsInSilentMode: true })
      await act(() => view.result.current.stop())
      expect(mockRead).not.toHaveBeenCalled()
      expect(mockTranscribe).not.toHaveBeenCalled()
      expect(onTranscript).not.toHaveBeenCalled()

      await act(() => view.result.current.retry())
      await act(async () => {
        oldListener(failure)
        mockRecorder.emit({ id, isFinished: true, hasError: false, error: null, url: recordingUri })
        if (!ios) mockRecorder.emit({ ...nativeFailure, id })
      })
      expect(view.result.current.state.phase).toBe('recording')
      expect(mockFiles.has(recordingUri)).toBe(true)
      await act(() => view.result.current.stop())
      expect(view.result.current.state.phase).toBe('success')
      expect(mockRecorder.listeners.size).toBe(0)
      expect(onTranscript).toHaveBeenCalledTimes(1)
      expect(onTranscript).toHaveBeenCalledWith('Offline transcript')
    } finally {
      await view.unmount()
    }
  },
)

it('keeps an interrupted recording alive for cleanup on unmount without stopping it twice', async () => {
  const stop = deferred()
  mockStopResult = stop.promise
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript: jest.fn() }))
  await act(() => view.result.current.begin())
  try {
    await act(async () => { mockRecorder.emit(nativeFailure) })
    expect(view.result.current.state.phase).toBe('cancelling')
    await act(() => view.result.current.retry())
    expect(mockRecorder.prepareToRecordAsync).toHaveBeenCalledTimes(1)
  } finally {
    await view.unmount()
    expect(mockRecorder.release).not.toHaveBeenCalled()
    await act(async () => { stop.resolve(); await stop.promise })
  }
  expect(mockRecorder.listeners.size).toBe(0)
  expect(mockRecorder.release).toHaveBeenCalledTimes(1)
  expect(mockRecorder.stop).toHaveBeenCalledTimes(1)
  expect(mockDelete).toHaveBeenCalledTimes(1)
  expect(mockTranscribe).not.toHaveBeenCalled()
})

it('discards a recording interrupted while native stop is still settling', async () => {
  const stop = deferred()
  mockStopResult = stop.promise
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))
  let stopping!: Promise<void>
  try {
    await act(() => view.result.current.begin())
    await act(() => { stopping = view.result.current.stop() })
    await act(async () => { mockRecorder.emit(nativeFailure); stop.resolve(); await stopping })
    expect(view.result.current.state.phase).toBe('error')
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1)
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockRead).not.toHaveBeenCalled()
    expect(mockTranscribe).not.toHaveBeenCalled()
    expect(onTranscript).not.toHaveBeenCalled()
  } finally {
    stop.resolve()
    await view.unmount()
  }
})

it('cleans up a synchronous error from record() instead of entering the recording phase', async () => {
  mockRecorder.record.mockImplementationOnce(() => mockRecorder.emit(nativeFailure))
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript: jest.fn() }))
  try {
    await act(() => view.result.current.begin())
    expect(view.result.current.state).toMatchObject({ phase: 'error', kind: 'recording' })
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1)
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockRecorder.listeners.size).toBe(0)
    expect(mockTranscribe).not.toHaveBeenCalled()
  } finally {
    await view.unmount()
  }
})

it('keeps explicit cancellation in control when a native error arrives during stop', async () => {
  const stop = deferred()
  mockStopResult = stop.promise
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript: jest.fn() }))
  let cancelling!: Promise<void>
  try {
    await act(() => view.result.current.begin())
    await act(() => { cancelling = view.result.current.cancel() })
    await act(async () => { mockRecorder.emit(nativeFailure); stop.resolve(); await cancelling })
    expect(view.result.current.state.phase).toBe('idle')
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1)
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockRecorder.listeners.size).toBe(0)
    expect(mockTranscribe).not.toHaveBeenCalled()
  } finally {
    stop.resolve()
    await view.unmount()
  }
})

it.each(['retry', 'discard', 'disable', 'unmount'] as const)('retains failed dictation until an explicit %s through the native audio service', async action => {
  mockTranscribe.mockRejectedValueOnce(new Error('Synthetic transcription unavailable'))
  const onTranscript = jest.fn()
  const view = await renderHook(({ enabled }: { enabled: boolean }) => useComposerVoiceInput({ enabled, onTranscript }), {
    initialProps: { enabled: true },
  })
  let unmounted = false
  try {
    await act(() => view.result.current.begin())
    await act(() => view.result.current.stop())
    expect(view.result.current.canRetryTranscription).toBe(true)
    expect(mockFiles.has(recordingUri)).toBe(true)
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockTranscribe).toHaveBeenCalledTimes(1)
    expect(onTranscript).not.toHaveBeenCalled()
    expect(mockSetAudioMode).toHaveBeenLastCalledWith({ allowsRecording: false, playsInSilentMode: true })
    if (action === 'retry') {
      await act(() => view.result.current.retry())
      expect(mockTranscribe).toHaveBeenCalledTimes(2)
      expect(onTranscript.mock.calls).toEqual([['Offline transcript']])
    } else {
      if (action === 'discard') await act(() => view.result.current.cancel())
      else if (action === 'disable') await view.rerender({ enabled: false })
      else { await view.unmount(); unmounted = true }
      expect(mockTranscribe).toHaveBeenCalledTimes(1)
      expect(onTranscript).not.toHaveBeenCalled()
    }
    expect(mockRecorder.prepareToRecordAsync).toHaveBeenCalledTimes(1)
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1)
    expect(mockDelete.mock.calls).toEqual([[recordingUri]])
    expect(mockFiles.size).toBe(0)
  } finally {
    if (!unmounted) await view.unmount()
  }
  expect(mockDelete).toHaveBeenCalledTimes(1)
})

it('keeps a failed audio read available for retry and cleans the recording after success', async () => {
  mockRead.mockResolvedValueOnce('')
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))
  try {
    await act(() => view.result.current.begin())
    await act(() => view.result.current.stop())
    expect(view.result.current.state).toMatchObject({ phase: 'error', kind: 'transcription' })
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockFiles.has(recordingUri)).toBe(true)
    expect(view.result.current.canRetryTranscription).toBe(true)
    expect(mockTranscribe).not.toHaveBeenCalled()
    expect(onTranscript).not.toHaveBeenCalled()

    await act(() => view.result.current.retry())
    await act(() => view.result.current.stop())
    expect(onTranscript).toHaveBeenCalledTimes(1)
    expect(onTranscript).toHaveBeenCalledWith('Offline transcript')
    expect(mockRecorder.prepareToRecordAsync).toHaveBeenCalledTimes(1)
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1)
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockFiles.size).toBe(0)
  } finally {
    await view.unmount()
  }
})

it('deletes its recording and restores audio mode before releasing the recorder on unmount', async () => {
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript: jest.fn() }))
  await act(() => view.result.current.begin())
  expect(view.result.current.state.phase).toBe('recording')
  expect(mockFiles.has(recordingUri)).toBe(true)

  await view.unmount()
  expect(mockRecorder.listeners.size).toBe(0)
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

it('keeps an Android stop failure out of transcription and allows a new recording', async () => {
  mockStopResult = Promise.resolve({ canRecord: false, isRecording: false, durationMillis: 0 })
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))
  try {
    await act(() => view.result.current.begin())
    await act(() => view.result.current.stop())

    expect(view.result.current.state).toMatchObject({ phase: 'error', kind: 'transcription' })
    expect(mockFiles.has(recordingUri)).toBe(false)
    expect(mockSetAudioMode).toHaveBeenLastCalledWith({ allowsRecording: false, playsInSilentMode: true })
    expect(mockRead).not.toHaveBeenCalled()
    expect(mockTranscribe).not.toHaveBeenCalled()
    expect(onTranscript).not.toHaveBeenCalled()

    mockStopResult = Promise.resolve({ canRecord: false, isRecording: false, durationMillis: 1200, url: recordingUri })
    await act(() => view.result.current.retry())
    expect(view.result.current.state.phase).toBe('recording')
    await act(() => view.result.current.stop())
    expect(view.result.current.state.phase).toBe('success')
    expect(onTranscript).toHaveBeenCalledWith('Offline transcript')
  } finally {
    await view.unmount()
  }
})

it('settles a cancelled stop before recording metadata returns and leaves the retry intact', async () => {
  const metadata = deferred()
  mockGetInfo.mockImplementationOnce(async () => { await metadata.promise; return { exists: true, size: 3 } })
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))
  await act(() => view.result.current.begin())
  let stopping!: Promise<void>
  await act(() => { stopping = view.result.current.stop() })
  expect(mockGetInfo).toHaveBeenCalledTimes(1)

  try {
    await act(() => view.result.current.cancel())
    await stopping
    expect(mockFiles.has(recordingUri)).toBe(false)
    await act(() => view.result.current.retry())
    await act(async () => { metadata.resolve(); await metadata.promise })
    expect(view.result.current.state.phase).toBe('recording')
    expect(mockFiles.has(recordingUri)).toBe(true)
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockRead).not.toHaveBeenCalled()
    expect(mockTranscribe).not.toHaveBeenCalled()
    expect(onTranscript).not.toHaveBeenCalled()
  } finally {
    metadata.resolve()
    await view.unmount()
  }
})

it.each(['resolved', 'rejected'] as const)('keeps a new recording when a cancelled transcription is %s after retry', async (outcome) => {
  let finishTranscription!: (transcript: string) => void
  let failTranscription!: (error: Error) => void
  mockTranscribe.mockReturnValueOnce(new Promise<string>((resolve, reject) => {
    finishTranscription = resolve
    failTranscription = reject
  }))
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))
  await act(() => view.result.current.begin())
  let stopping!: Promise<void>
  await act(() => { stopping = view.result.current.stop() })
  expect(view.result.current.state.phase).toBe('transcribing')

  try {
    await act(() => view.result.current.cancel())
    expect(mockFiles.has(recordingUri)).toBe(false)
    await act(() => view.result.current.retry())
    expect(view.result.current.state.phase).toBe('recording')
    expect(mockFiles.has(recordingUri)).toBe(true)

    await act(async () => {
      if (outcome === 'resolved') finishTranscription('Cancelled transcript')
      else failTranscription(new Error('Cancelled transcription failed'))
      await stopping
    })
    expect(view.result.current.state.phase).toBe('recording')
    expect(mockFiles.has(recordingUri)).toBe(true)
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1)
    expect(mockRecorder.release).not.toHaveBeenCalled()
    expect(onTranscript).not.toHaveBeenCalled()
  } finally {
    await act(async () => { finishTranscription('Cancelled transcript'); await stopping })
    await view.unmount()
  }
})

it.each(['success', 'error'] as const)('waits for the %s recording file to be deleted before recording again', async (phase) => {
  const deletion = deferred()
  mockDelete.mockImplementationOnce(async (uri: string) => {
    await deletion.promise
    mockFiles.delete(uri)
  })
  if (phase === 'error') mockTranscribe.mockRejectedValueOnce(new Error('Transcription unavailable'))
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript: jest.fn() }))
  await act(() => view.result.current.begin())
  let stopping!: Promise<void>
  await act(() => { stopping = view.result.current.stop() })
  let cancelling: Promise<void> | undefined

  try {
    expect(view.result.current.state.phase).toBe(phase)
    if (phase === 'error') {
      expect(mockDelete).not.toHaveBeenCalled()
      await act(() => { cancelling = view.result.current.cancel() })
      expect(view.result.current.state.phase).toBe('cancelling')
    }
    expect(mockDelete).toHaveBeenCalledTimes(1)
    await act(() => view.result.current.retry())
    expect(mockRecorder.prepareToRecordAsync).toHaveBeenCalledTimes(1)
    expect(mockFiles.has(recordingUri)).toBe(true)

    await act(async () => { deletion.resolve(); await Promise.all([stopping, cancelling]) })
    expect(mockFiles.has(recordingUri)).toBe(false)
    await act(() => view.result.current.retry())
    expect(view.result.current.state.phase).toBe('recording')
    expect(mockRecorder.prepareToRecordAsync).toHaveBeenCalledTimes(2)
    expect(mockFiles.has(recordingUri)).toBe(true)
  } finally {
    await act(async () => { deletion.resolve(); await Promise.all([stopping, cancelling]) })
    await view.unmount()
  }
})

it.each(['resolved', 'rejected'] as const)('keeps a replacement recording when an unmounted transcription is %s', async (outcome) => {
  let finishTranscription!: (transcript: string) => void
  let failTranscription!: (error: Error) => void
  mockTranscribe.mockReturnValueOnce(new Promise<string>((resolve, reject) => {
    finishTranscription = resolve
    failTranscription = reject
  }))
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))
  await act(() => view.result.current.begin())
  let stopping!: Promise<void>
  await act(() => { stopping = view.result.current.stop() })
  const previousRecorder = mockRecorder
  await view.unmount()

  mockRecorder = createNativeRecorder()
  const replacement = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript: jest.fn() }))
  try {
    expect(previousRecorder.release).toHaveBeenCalledTimes(1)
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockFiles.has(recordingUri)).toBe(false)
    await act(() => replacement.result.current.begin())
    expect(mockFiles.has(recordingUri)).toBe(true)

    await act(async () => {
      if (outcome === 'resolved') finishTranscription('Unmounted transcript')
      else failTranscription(new Error('Unmounted transcription failed'))
      await stopping
    })
    expect(replacement.result.current.state.phase).toBe('recording')
    expect(mockFiles.has(recordingUri)).toBe(true)
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(onTranscript).not.toHaveBeenCalled()
  } finally {
    await act(async () => { finishTranscription('Unmounted transcript'); await stopping })
    await replacement.unmount()
  }
})

it.each(['cancel', 'unmount'] as const)('reuses an in-flight recording deletion on %s', async (action) => {
  const deletion = deferred()
  mockDelete.mockImplementationOnce(async (uri: string) => {
    await deletion.promise
    mockFiles.delete(uri)
  })
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript: jest.fn() }))
  await act(() => view.result.current.begin())
  let stopping!: Promise<void>
  await act(() => { stopping = view.result.current.stop() })
  expect(view.result.current.state.phase).toBe('success')

  let cancelling: Promise<void> | undefined
  let unmounted = false
  try {
    if (action === 'cancel') {
      await act(() => { cancelling = view.result.current.cancel() })
      expect(view.result.current.state.phase).toBe('cancelling')
      await act(() => view.result.current.retry())
      expect(mockRecorder.prepareToRecordAsync).toHaveBeenCalledTimes(1)
    } else {
      await view.unmount()
      unmounted = true
    }
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1)
    expect(mockSetAudioMode).toHaveBeenCalledTimes(2)

    await act(async () => { deletion.resolve(); await Promise.all([stopping, cancelling]) })
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockFiles.has(recordingUri)).toBe(false)
    if (!unmounted) {
      expect(view.result.current.state.phase).toBe('idle')
      await act(() => view.result.current.retry())
      expect(view.result.current.state.phase).toBe('recording')
      expect(mockFiles.has(recordingUri)).toBe(true)
    }
  } finally {
    await act(async () => { deletion.resolve(); await Promise.all([stopping, cancelling]) })
    if (!unmounted) await view.unmount()
  }
})

it('allows another recording after native file deletion fails', async () => {
  mockDelete.mockRejectedValueOnce(new Error('Audio cache unavailable'))
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript: jest.fn() }))
  try {
    await act(() => view.result.current.begin())
    await act(() => view.result.current.stop())
    expect(view.result.current.state.phase).toBe('success')
    expect(mockDelete).toHaveBeenCalledTimes(1)

    await act(() => view.result.current.retry())
    expect(view.result.current.state.phase).toBe('recording')
    expect(mockRecorder.prepareToRecordAsync).toHaveBeenCalledTimes(2)
    expect(mockFiles.has(recordingUri)).toBe(true)
  } finally {
    await view.unmount()
  }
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
