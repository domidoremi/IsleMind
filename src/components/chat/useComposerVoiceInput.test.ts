import { act, renderHook } from '@testing-library/react-native'
import { Linking } from 'react-native'
import { useComposerVoiceInput } from './useComposerVoiceInput'

const mockRecorder = {}
let mockDurationMillis = 0
const mockPermission = jest.fn()
const mockStart = jest.fn()
const mockCancel = jest.fn()
const mockStop = jest.fn()
const mockTranscribe = jest.fn()
const mockDelete = jest.fn()

jest.mock('@/services/speech', () => ({
  useLocalAudioRecorder: () => ({ recorder: mockRecorder, durationMillis: mockDurationMillis }),
  getAudioRecordingAvailability: () => 'available',
  requestMicrophonePermission: () => mockPermission(),
  startLocalAudioRecording: (...args: unknown[]) => mockStart(...args),
  cancelLocalAudioRecording: (...args: unknown[]) => mockCancel(...args),
  stopLocalAudioRecording: (...args: unknown[]) => mockStop(...args),
  transcribeLocalAudio: (...args: unknown[]) => mockTranscribe(...args),
  deleteLocalAudioRecording: (...args: unknown[]) => mockDelete(...args),
}))

function deferred<T>() {
  let resolve!: (result: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  jest.resetAllMocks()
  mockDurationMillis = 0
  mockPermission.mockResolvedValue({ granted: true })
  mockStart.mockResolvedValue(undefined)
  mockCancel.mockResolvedValue(undefined)
  mockStop.mockResolvedValue('file:///recording.m4a')
  mockDelete.mockResolvedValue(undefined)
})

afterEach(() => jest.restoreAllMocks())

it('retries a failed transcription from the same local recording without recording or appending twice', async () => {
  mockTranscribe.mockRejectedValueOnce(new Error('Synthetic transcription unavailable'))
    .mockResolvedValueOnce('Recovered dictation')
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))
  await act(() => view.result.current.begin())
  await act(() => view.result.current.stop())
  expect(view.result.current.canRetryTranscription).toBe(true)
  expect(mockDelete).not.toHaveBeenCalled()
  expect(onTranscript).not.toHaveBeenCalled()

  const retry = view.result.current.retry
  await act(async () => { await Promise.all([retry(), retry()]) })
  await act(() => retry())
  expect(mockTranscribe.mock.calls.map(([uri]) => uri)).toEqual(['file:///recording.m4a', 'file:///recording.m4a'])
  expect(mockPermission).toHaveBeenCalledTimes(1)
  expect(mockStart).toHaveBeenCalledTimes(1)
  expect(mockStop).toHaveBeenCalledTimes(1)
  expect(onTranscript.mock.calls).toEqual([['Recovered dictation']])
  expect(mockDelete.mock.calls).toEqual([['file:///recording.m4a']])
  expect(view.result.current.canRetryTranscription).toBe(false)
  expect(view.result.current.state.phase).toBe('success')
  await view.unmount()
  expect(mockDelete).toHaveBeenCalledTimes(1)
})

it('requires a fresh retry action after another transcription failure', async () => {
  mockTranscribe.mockRejectedValueOnce(new Error('First synthetic outage'))
    .mockRejectedValueOnce(new Error('Second synthetic outage')).mockResolvedValueOnce('Recovered dictation')
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))
  await act(() => view.result.current.begin())
  await act(() => view.result.current.stop())
  const oldRetry = view.result.current.retry
  await act(() => oldRetry())
  expect(view.result.current.canRetryTranscription).toBe(true)
  await act(() => oldRetry())
  expect(mockTranscribe).toHaveBeenCalledTimes(2)
  expect(mockDelete).not.toHaveBeenCalled()
  expect(onTranscript).not.toHaveBeenCalled()
  await act(() => view.result.current.retry())
  expect(onTranscript.mock.calls).toEqual([['Recovered dictation']])
  expect(mockDelete).toHaveBeenCalledTimes(1)
  await view.unmount()
})

it.each(['resolved', 'rejected'] as const)('ignores a cancelled retry that is later %s without deleting a new recording', async outcome => {
  let finish!: (transcript: string) => void
  let fail!: (error: Error) => void
  const transcription = new Promise<string>((resolve, reject) => { finish = resolve; fail = reject })
  mockTranscribe.mockRejectedValueOnce(new Error('Synthetic transcription unavailable')).mockReturnValueOnce(transcription)
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))
  await act(() => view.result.current.begin())
  mockDurationMillis = 8400
  await view.rerender({})
  await act(() => view.result.current.stop())
  let retrying!: Promise<void>
  await act(() => { retrying = view.result.current.retry() })
  expect(view.result.current.state).toEqual({ phase: 'transcribing', durationMillis: 8400 })
  const signal = mockTranscribe.mock.calls[1][2] as AbortSignal
  await act(() => view.result.current.cancel())
  expect(signal.aborted).toBe(true)
  expect(view.result.current.state.phase).toBe('idle')
  expect(mockDelete).toHaveBeenCalledTimes(1)
  await act(() => view.result.current.begin())
  try {
    await act(async () => {
      if (outcome === 'resolved') finish('Outdated dictation')
      else fail(new Error('Synthetic cancelled retry'))
      await retrying
    })
    expect(onTranscript).not.toHaveBeenCalled()
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(view.result.current.state.phase).toBe('recording')
  } finally {
    await act(async () => { finish(''); await retrying })
    await view.unmount()
  }
})

it.each(['cancel', 'disable', 'unmount'] as const)('discards a failed recording on %s without another transcription', async exit => {
  mockTranscribe.mockRejectedValueOnce(new Error('Synthetic transcription unavailable'))
  const view = await renderHook(({ enabled }: { enabled: boolean }) => useComposerVoiceInput({ enabled, onTranscript: jest.fn() }), {
    initialProps: { enabled: true },
  })
  await act(() => view.result.current.begin())
  await act(() => view.result.current.stop())
  expect(mockDelete).not.toHaveBeenCalled()
  expect(view.result.current.canRetryTranscription).toBe(true)
  if (exit === 'cancel') await act(() => view.result.current.cancel())
  else if (exit === 'disable') await view.rerender({ enabled: false })
  else await view.unmount()
  expect(mockDelete.mock.calls).toEqual([['file:///recording.m4a']])
  expect(mockTranscribe).toHaveBeenCalledTimes(1)
  if (exit !== 'unmount') {
    expect(view.result.current.canRetryTranscription).toBe(false)
    expect(view.result.current.state.phase).toBe('idle')
    await view.unmount()
  }
  expect(mockDelete).toHaveBeenCalledTimes(1)
})

it.each(['begin', 'retry', 'stop', 'cancel'] as const)('ignores a late %s callback after the voice input owner unmounts', async action => {
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))
  if (action === 'stop' || action === 'cancel') await act(() => view.result.current.begin())
  const callback = view.result.current[action]
  await view.unmount()
  jest.clearAllMocks()

  await act(() => callback())

  expect(mockPermission).not.toHaveBeenCalled()
  expect(mockStart).not.toHaveBeenCalled()
  expect(mockStop).not.toHaveBeenCalled()
  expect(mockCancel).not.toHaveBeenCalled()
  expect(mockTranscribe).not.toHaveBeenCalled()
  expect(mockDelete).not.toHaveBeenCalled()
  expect(onTranscript).not.toHaveBeenCalled()
})

it('keeps microphone permission recovery available when system settings fails to open', async () => {
  mockPermission.mockResolvedValueOnce({ granted: false, canAskAgain: false })
  const openSettings = jest.spyOn(Linking, 'openSettings').mockRejectedValueOnce(new Error('Cannot open settings'))
    .mockResolvedValueOnce(undefined)
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript: jest.fn() }))

  await act(() => view.result.current.begin())
  await act(async () => { await expect(view.result.current.openSettings()).resolves.toBeUndefined() })
  expect(view.result.current.state).toMatchObject({ phase: 'error', kind: 'permission', canAskAgain: false, settingsStatus: 'failed' })
  expect(mockStart).not.toHaveBeenCalled()

  await act(() => view.result.current.openSettings())
  expect(openSettings).toHaveBeenCalledTimes(2)
  expect(view.result.current.state.phase).toBe('idle')
  expect(mockPermission).toHaveBeenCalledTimes(1)
  expect(mockStart).not.toHaveBeenCalled()
})

it('ignores a late Settings result after dismissing the old permission error and starting again', async () => {
  mockPermission.mockResolvedValueOnce({ granted: false, canAskAgain: false })
  const settings = deferred<void>()
  const openSettings = jest.spyOn(Linking, 'openSettings').mockReturnValue(settings.promise)
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript: jest.fn() }))

  await act(() => view.result.current.begin())
  let opening!: Promise<void>
  await act(() => { opening = view.result.current.openSettings() })
  try {
    await act(() => { void view.result.current.openSettings() })
    await act(() => view.result.current.cancel())
    await act(() => view.result.current.begin())
    expect(view.result.current.state.phase).toBe('recording')
  } finally {
    await act(async () => { settings.resolve(undefined); await opening })
  }
  expect(view.result.current.state.phase).toBe('recording')
  expect(openSettings).toHaveBeenCalledTimes(1)
  expect(mockStart).toHaveBeenCalledTimes(1)
})

it.each(['error', 'success'] as const)('waits for %s cancellation cleanup before retrying the recorder', async (phase) => {
  jest.useFakeTimers()
  mockTranscribe.mockResolvedValueOnce(phase === 'error' ? '' : 'Dictated text')
  const cleanup = deferred<void>()
  mockDelete.mockReturnValueOnce(cleanup.promise)
  let stopping: Promise<void> | undefined
  try {
    const view = await renderHook(({ enabled }: { enabled: boolean }) => useComposerVoiceInput({ enabled, onTranscript: jest.fn() }), {
      initialProps: { enabled: true },
    })
    await act(() => view.result.current.begin())
    await act(() => { stopping = view.result.current.stop() })
    expect(view.result.current.state.phase).toBe(phase)

    let cancelling: Promise<void> | undefined
    if (phase === 'error') {
      await act(() => { cancelling = view.result.current.cancel() })
    } else {
      await view.rerender({ enabled: false })
      await view.rerender({ enabled: true })
    }
    await act(() => { jest.advanceTimersByTime(1200) })
    await act(() => view.result.current.retry())
    expect(mockDelete).toHaveBeenCalledTimes(1)
    expect(mockCancel).not.toHaveBeenCalled()
    expect(mockStart).toHaveBeenCalledTimes(1)
    expect(mockPermission).toHaveBeenCalledTimes(1)

    await act(async () => { cleanup.resolve(undefined); await Promise.all([stopping, cancelling]) })
    expect(view.result.current.state.phase).toBe('idle')
    await act(() => view.result.current.retry())
    expect(mockStart).toHaveBeenCalledTimes(2)
    expect(view.result.current.state.phase).toBe('recording')
  } finally {
    await act(async () => { cleanup.resolve(undefined); await stopping })
    jest.useRealTimers()
  }
})

it('does not let a new recording compete with a cancelled native preparation', async () => {
  const startEntered = deferred<AbortSignal | undefined>()
  const finishStart = deferred<void>()
  mockStart.mockImplementationOnce(async (_recorder: unknown, signal?: AbortSignal) => {
    startEntered.resolve(signal)
    await finishStart.promise
    signal?.throwIfAborted()
  })
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript: jest.fn() }))
  let starting!: Promise<void>
  await act(async () => { starting = view.result.current.begin(); await startEntered.promise })
  const signal = await startEntered.promise
  let cancelling!: Promise<void>
  await act(async () => { cancelling = view.result.current.cancel() })
  expect(view.result.current.state.phase).toBe('cancelling')
  expect(signal?.aborted).toBe(true)
  await act(async () => { await view.result.current.begin() })
  expect(mockStart).toHaveBeenCalledTimes(1)

  await act(async () => { finishStart.resolve(undefined); await Promise.all([starting, cancelling]) })
  expect(view.result.current.state.phase).toBe('idle')
  expect(mockCancel).not.toHaveBeenCalled()
  await act(async () => { await view.result.current.begin() })
  expect(view.result.current.state.phase).toBe('recording')
  expect(mockStart).toHaveBeenCalledTimes(2)
})

it('can cancel a still-unanswered permission request without waiting on the system prompt', async () => {
  const permission = deferred<{ granted: boolean }>()
  mockPermission.mockReturnValueOnce(permission.promise)
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript: jest.fn() }))
  let starting!: Promise<void>
  await act(() => { starting = view.result.current.begin() })
  expect(view.result.current.state.phase).toBe('permission-request')
  await act(async () => { await view.result.current.cancel() })
  expect(view.result.current.state.phase).toBe('idle')

  await act(async () => { permission.resolve({ granted: true }); await starting })
  expect(mockStart).not.toHaveBeenCalled()
})

it('waits for a cancelled native stop before letting the recorder start again', async () => {
  const nativeStop = deferred<string>()
  const finishCleanup = deferred<void>()
  mockStop.mockReturnValueOnce(nativeStop.promise)
  mockDelete.mockReturnValueOnce(finishCleanup.promise)
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))

  await act(async () => { await view.result.current.begin() })
  let stopping!: Promise<void>
  await act(() => { stopping = view.result.current.stop() })
  expect(view.result.current.state.phase).toBe('stopping')
  let cancelling!: Promise<void>
  await act(async () => { cancelling = view.result.current.cancel() })
  expect(view.result.current.state.phase).toBe('cancelling')
  expect(mockCancel).not.toHaveBeenCalled()

  await act(async () => { await view.result.current.begin() })
  expect(mockStart).toHaveBeenCalledTimes(1)

  await act(async () => { nativeStop.resolve('file:///cancelled.m4a') })
  expect(mockDelete).toHaveBeenCalledWith('file:///cancelled.m4a')
  expect(view.result.current.state.phase).toBe('cancelling')
  await act(async () => { finishCleanup.resolve(undefined); await Promise.all([stopping, cancelling]) })
  expect(mockTranscribe).not.toHaveBeenCalled()
  expect(onTranscript).not.toHaveBeenCalled()
  expect(view.result.current.state.phase).toBe('idle')

  await act(async () => { await view.result.current.begin() })
  expect(view.result.current.state.phase).toBe('recording')
  expect(mockStart).toHaveBeenCalledTimes(2)
})

it.each(['cancel', 'transcription failure'] as const)('resets the timer when recording again after %s before the next recorder poll', async (outcome) => {
  mockTranscribe.mockResolvedValueOnce('')
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript: jest.fn() }))
  await act(() => view.result.current.begin())
  mockDurationMillis = 8400
  await view.rerender({})
  expect(view.result.current.state).toEqual({ phase: 'recording', durationMillis: 8400 })

  if (outcome === 'cancel') {
    await act(() => view.result.current.cancel())
    expect(view.result.current.state.phase).toBe('idle')
  } else {
    await act(() => view.result.current.stop())
    expect(view.result.current.state).toMatchObject({ phase: 'error', kind: 'transcription' })
    await act(() => view.result.current.cancel())
  }

  await act(() => view.result.current.retry())
  expect(view.result.current.state).toEqual({ phase: 'recording', durationMillis: 0 })
  mockDurationMillis = 200
  await view.rerender({})
  expect(view.result.current.state).toEqual({ phase: 'recording', durationMillis: 200 })
})

it('cancels a pending transcription without waiting for the provider', async () => {
  const transcription = deferred<string>()
  mockTranscribe.mockReturnValueOnce(transcription.promise)
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))

  await act(async () => { await view.result.current.begin() })
  let stopping!: Promise<void>
  await act(async () => { stopping = view.result.current.stop() })
  expect(view.result.current.state.phase).toBe('transcribing')
  const signal = mockTranscribe.mock.calls[0][2] as AbortSignal
  await act(async () => { await view.result.current.cancel() })
  expect(signal.aborted).toBe(true)
  expect(view.result.current.state.phase).toBe('idle')

  await act(async () => { transcription.resolve('Outdated text'); await stopping })
  expect(onTranscript).not.toHaveBeenCalled()
  expect(view.result.current.state.phase).toBe('idle')
})

it.each(['', ' \t\n '])('keeps the draft unchanged and allows retry after an empty transcript (%j)', async (emptyTranscript) => {
  mockTranscribe.mockResolvedValueOnce(emptyTranscript).mockResolvedValueOnce('Dictated text')
  const onTranscript = jest.fn()
  const view = await renderHook(() => useComposerVoiceInput({ enabled: true, onTranscript }))

  await act(async () => { await view.result.current.begin() })
  await act(async () => { await view.result.current.stop() })
  expect(onTranscript).not.toHaveBeenCalled()
  expect(view.result.current.state).toMatchObject({ phase: 'error', kind: 'transcription' })

  await act(async () => { await view.result.current.retry() })
  await act(async () => { await view.result.current.stop() })
  expect(onTranscript).toHaveBeenCalledTimes(1)
  expect(onTranscript).toHaveBeenCalledWith('Dictated text')
  expect(view.result.current.state.phase).toBe('success')
})
