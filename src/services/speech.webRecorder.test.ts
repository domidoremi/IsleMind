import { renderHook } from '@testing-library/react-native'
import { AudioModule, RecordingPresets, useAudioRecorder, useAudioRecorderState } from 'expo-audio'
import { getAudioRecordingAvailability, useLocalAudioRecorder } from './speech'

const mockWebRecorder = { uri: null }

jest.mock('expo-audio', () => ({
  // Expo's Web module exports AudioRecorderWeb, without the native AudioRecorder constructor.
  AudioModule: {},
  RecordingPresets: { HIGH_QUALITY: {} },
  useAudioRecorder: jest.fn(() => mockWebRecorder),
  useAudioRecorderState: jest.fn(() => ({ durationMillis: 1250, isRecording: false })),
}))
jest.mock('expo-file-system/legacy', () => ({}))
jest.mock('expo-speech', () => ({}))
jest.mock('@/bootstrap/providerRuntime', () => ({}))
jest.mock('@/bootstrap/providerModelAccess', () => ({}))
jest.mock('@/store/settingsStore', () => ({}))
jest.mock('@/modules/providers', () => ({}))
jest.mock('@/i18n/service', () => ({ st: (key: string) => key }))
jest.mock('react-native', () => ({ Platform: { OS: 'web' }, Linking: {} }))

beforeEach(() => jest.clearAllMocks())

it('mounts the Web recorder without a native AudioRecorder constructor', async () => {
  expect(AudioModule).not.toHaveProperty('AudioRecorder')

  const view = await renderHook(() => useLocalAudioRecorder())

  expect(view.result.current).toEqual({
    recorder: mockWebRecorder,
    durationMillis: 1250,
    isRecording: false,
  })
  expect(useAudioRecorder).toHaveBeenCalledWith(RecordingPresets.HIGH_QUALITY)
  expect(useAudioRecorderState).toHaveBeenCalledWith(mockWebRecorder, 200)
})

it('keeps local audio recording unavailable on Web', () => {
  expect(getAudioRecordingAvailability()).toBe('web-unsupported')
})
