import * as FileSystem from 'expo-file-system/legacy'
import * as Speech from 'expo-speech'
import {
  AudioModule,
  RecordingPresets,
  createAudioPlayer,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
  type AudioRecorder,
} from 'expo-audio'
import { useReleasingSharedObjectWithLifecycle } from 'expo-modules-core'
import { Platform } from 'react-native'
import { throwIfAborted } from '@/core/abortSignal'
import type { AIProvider } from '@/types/providerContracts'
import { synthesizeProviderSpeech, transcribeProviderAudio } from '@/bootstrap/providerRuntime'
import { useSettingsStore } from '@/store/settingsStore'
import { st } from '@/i18n/service'
import { getPolicyPreferredProviderModel } from '@/bootstrap/providerModelAccess'
import { assertImportFileSize, assertImportFileSizeByUri, MAX_IMPORT_TEXT_FILE_BYTES } from '@/platform/native/boundedImportFile'
import { MAX_PROVIDER_SPEECH_INPUT_LENGTH, providerCompatibilityCapabilityCanBeSentForProvider } from '@/modules/providers'

type LocalAudioRecorder = AudioRecorder

interface RecordingSession {
  uri?: string | null
  interruption?: { uri: string | null }
  subscription?: { remove: () => void }
}

const pendingRecorderOperations = new WeakMap<LocalAudioRecorder, Set<Promise<unknown>>>()
const recordingAudioModeOwners = new Map<LocalAudioRecorder, RecordingSession>()

export type AudioRecordingAvailability = 'available' | 'unavailable' | 'web-insecure' | 'web-unsupported'

export interface MicrophonePermissionResult {
  status: 'granted' | 'denied' | 'undetermined'
  granted: boolean
  canAskAgain: boolean
}

let activeProviderAudioPlayer: ReturnType<typeof createAudioPlayer> | null = null
let activeProviderAudioUri: string | null = null
let activeProviderAudioStatusSubscription: { remove?: () => void } | null = null
let speechRequestId = 0
interface SpeechRequest {
  id: number
  controller: AbortController
  onPlaybackError?: (error: unknown) => void
  onFinish?: () => void
  removeAbortListener?: () => void
}
let pendingSpeechRequest: SpeechRequest | null = null
let activeSpeechRequest: SpeechRequest | null = null

export function getAudioRecordingAvailability(): AudioRecordingAvailability {
  if (Platform.OS === 'web') {
    return globalThis.isSecureContext === false ? 'web-insecure' : 'web-unsupported'
  }
  const permissionRequest = (AudioModule as { requestRecordingPermissionsAsync?: unknown }).requestRecordingPermissionsAsync
  return typeof permissionRequest === 'function' ? 'available' : 'unavailable'
}

export function isAudioRecordingAvailable(): boolean {
  return getAudioRecordingAvailability() === 'available'
}

function useNativeAudioRecorder(): LocalAudioRecorder {
  return useReleasingSharedObjectWithLifecycle({
    factory: () => {
      const { android, ios, web, ...common } = RecordingPresets.HIGH_QUALITY
      return new AudioModule.AudioRecorder({
        ...common,
        isMeteringEnabled: common.isMeteringEnabled ?? false,
        ...(Platform.OS === 'android' ? android : Platform.OS === 'ios' ? ios : web),
      })
    },
    release: releaseLocalAudioRecorder,
  }, [])
}

function useWebAudioRecorder(): LocalAudioRecorder {
  return useAudioRecorder(RecordingPresets.HIGH_QUALITY)
}

const usePlatformAudioRecorder = Platform.OS === 'web' ? useWebAudioRecorder : useNativeAudioRecorder

export function useLocalAudioRecorder(): { recorder: LocalAudioRecorder; durationMillis: number; isRecording: boolean } {
  const recorder = usePlatformAudioRecorder()
  const recorderState = useAudioRecorderState(recorder, 200)
  return {
    recorder,
    durationMillis: recorderState.durationMillis,
    isRecording: recorderState.isRecording,
  }
}

function trackRecorderOperation<T>(recorder: LocalAudioRecorder, operation: () => Promise<T>): Promise<T> {
  let pending = pendingRecorderOperations.get(recorder)
  if (!pending) {
    pending = new Set()
    pendingRecorderOperations.set(recorder, pending)
  }
  const result = operation()
  pending.add(result)
  void result.then(() => pending.delete(result), () => pending.delete(result))
  return result
}

function releaseLocalAudioRecorder(recorder: LocalAudioRecorder): void {
  const pending = pendingRecorderOperations.get(recorder)
  if (!pending?.size) {
    recorder.release()
    return
  }
  // Preparation may assign the URI after unmount; keep the object alive for its cancellation cleanup.
  void Promise.allSettled([...pending]).then(() => releaseLocalAudioRecorder(recorder))
}

export async function requestMicrophonePermission(): Promise<MicrophonePermissionResult> {
  if (getAudioRecordingAvailability() !== 'available') {
    return { status: 'denied', granted: false, canAskAgain: false }
  }
  const result = await AudioModule.requestRecordingPermissionsAsync()
  const status = result.granted
    ? 'granted'
    : result.status === 'denied'
      ? 'denied'
      : 'undetermined'
  return {
    status,
    granted: result.granted,
    canAskAgain: result.canAskAgain,
  }
}

export function startLocalAudioRecording(
  recorder: LocalAudioRecorder, signal?: AbortSignal, onInterrupted?: () => void,
): Promise<void> {
  return trackRecorderOperation(recorder, async () => {
    throwIfAborted(signal)
    const session: RecordingSession = {}
    recordingAudioModeOwners.set(recorder, session)
    let prepared = false
    try {
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true })
      throwIfAborted(signal)
      await recorder.prepareToRecordAsync()
      prepared = true
      throwIfAborted(signal)
      session.uri = recorder.uri
      if (onInterrupted) {
        session.subscription = recorder.addListener('recordingStatusUpdate', status => {
          if (!status.hasError && !status.mediaServicesDidReset) return
          // Expo Android includes the recorder id only on explicit stop events, which can arrive after retry.
          if (Platform.OS === 'android' && status.id) return
          if (recordingAudioModeOwners.get(recorder) !== session || session.interruption) return
          session.interruption = { uri: recorder.uri }
          onInterrupted()
        })
      }
      recorder.record()
    } catch (error) {
      // Android needs stop() to release a prepared recorder even before record().
      await cancelLocalAudioRecording(recorder, prepared)
      throw error
    }
  })
}

export function stopLocalAudioRecording(recorder: LocalAudioRecorder): Promise<string | null> {
  return trackRecorderOperation(recorder, async () => {
    const session = recordingAudioModeOwners.get(recorder)
    const uri = recorder.uri
    try {
      const status: unknown = await recorder.stop()
      if (session?.interruption || (session?.uri && session.uri !== uri)) {
        throw new Error('Audio recording was interrupted')
      }
      // Android resolves with a status bundle even when stopping fails; only success includes a URL.
      if (Platform.OS === 'android' && status !== null && typeof status === 'object' &&
        (!('url' in status) || typeof status.url !== 'string' || status.url.length === 0)) {
        throw new Error('Audio recording could not be saved')
      }
      return uri
    } catch (error) {
      await discardRecordingFiles(session, uri)
      throw error
    } finally {
      await restoreLocalAudioMode(recorder)
    }
  })
}

export function cancelLocalAudioRecording(recorder: LocalAudioRecorder, shouldStopRecorder: boolean): Promise<void> {
  return trackRecorderOperation(recorder, async () => {
    const session = recordingAudioModeOwners.get(recorder)
    const uri = recorder.uri
    try {
      if (shouldStopRecorder) await recorder.stop()
    } catch {
    } finally {
      await restoreLocalAudioMode(recorder)
      await discardRecordingFiles(session, uri)
    }
  })
}

async function discardRecordingFiles(session: RecordingSession | undefined, uri: string | null): Promise<void> {
  // An iOS media reset can replace the native recorder and its URL before notifying JS.
  const files = new Set([session?.uri, uri, session?.interruption?.uri])
  for (const file of files) if (file) await deleteLocalAudioRecording(file)
}

export async function deleteLocalAudioRecording(uri: string | null | undefined): Promise<void> {
  if (!uri || Platform.OS === 'web') return
  await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined)
}

async function restoreLocalAudioMode(recorder: LocalAudioRecorder): Promise<void> {
  recordingAudioModeOwners.get(recorder)?.subscription?.remove()
  recordingAudioModeOwners.delete(recorder)
  // Recording mode is global on iOS; older cleanup must preserve another recorder's preparation or recording.
  if (recordingAudioModeOwners.size > 0) return
  await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true }).catch(() => undefined)
}

export async function transcribeLocalAudio(uri: string, provider?: AIProvider | null, signal?: AbortSignal): Promise<string> {
  if (Platform.OS === 'web') throw new Error('Web audio transcription is unsupported')
  throwIfTranscriptionAborted(signal)
  const size = await assertImportFileSizeByUri(uri, { limitBytes: MAX_IMPORT_TEXT_FILE_BYTES, signal })
  throwIfTranscriptionAborted(signal)
  if (size === 0) throw new Error('Audio recording is empty')
  const settings = useSettingsStore.getState().settings
  const sourceProvider = provider ?? await useSettingsStore.getState().getPrimaryConfiguredProvider({ signal })
  throwIfTranscriptionAborted(signal)
  if (!sourceProvider) throw new Error(st('speech.transcriptionNeedsProvider'))
  const base64 = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 })
  throwIfTranscriptionAborted(signal)
  if (!base64) throw new Error('Audio recording is empty')
  // Expo returns padded Base64 without line wrapping, even when file metadata is unavailable.
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  assertImportFileSize(base64.length / 4 * 3 - padding, MAX_IMPORT_TEXT_FILE_BYTES)
  const transcript = await transcribeProviderAudio({
    provider: sourceProvider,
    audioBase64: base64,
    mimeType: guessAudioMime(uri),
    fileName: uri.split('/').pop() || 'recording.m4a',
    model: sourceProvider.type === 'google' ? getPolicyPreferredProviderModel(sourceProvider, settings) : undefined,
    signal,
  })
  throwIfTranscriptionAborted(signal)
  return transcript
}

// The promise covers startup; onFinish also covers playback and any local fallback.
export async function speakText(
  text: string, provider?: AIProvider | null, owner?: AbortSignal,
  onPlaybackError?: (error: unknown) => void, onFinish?: () => void,
): Promise<void> {
  if (!text.trim() || owner?.aborted) return
  cancelPendingSpeech()
  // Each reading can be stopped independently of the conversation's other actions.
  const controller = new AbortController()
  const { signal } = controller
  const request: SpeechRequest = { id: ++speechRequestId, controller, onPlaybackError, onFinish }
  pendingSpeechRequest = request
  if (owner) {
    const cancel = () => {
      if (request.id === speechRequestId) speechRequestId += 1
      controller.abort()
      if (activeSpeechRequest === request) stopActiveSpeech()
      releaseSpeechRequest(request)
    }
    request.removeAbortListener = () => owner.removeEventListener('abort', cancel)
    owner.addEventListener('abort', cancel, { once: true })
  }
  try {
    // Use the device's segmented reader rather than sending a prefix or making extra paid requests.
    if (text.length > MAX_PROVIDER_SPEECH_INPUT_LENGTH) {
      await startLocalSpeech(text, request)
      return
    }
    const sourceProvider = provider ?? await useSettingsStore.getState().getPrimaryConfiguredProvider({ signal }).catch(() => null)
    if (!isSpeechRequestCurrent(request)) return
    const providerSpeechSupported = !!sourceProvider &&
      sourceProvider.capabilities?.speech === true &&
      providerCompatibilityCapabilityCanBeSentForProvider(sourceProvider, 'audio', true)
    const cacheDirectory = FileSystem.cacheDirectory
    if (providerSpeechSupported && cacheDirectory) {
      try {
        const base64 = await synthesizeProviderSpeech({ provider: sourceProvider, text, signal })
        if (!isSpeechRequestCurrent(request)) return
        if (base64) {
          await playProviderSpeechBase64(base64, cacheDirectory, text, request)
          return
        }
      } catch {
        // Remote TTS is optional; a current request can use the local voice instead.
      }
    }
    await startLocalSpeech(text, request)
  } finally {
    if (activeSpeechRequest !== request) releaseSpeechRequest(request)
  }
}

async function startLocalSpeech(text: string, request: SpeechRequest): Promise<void> {
  let started = false
  try {
    if (isSpeechRequestCurrent(request)) {
      // Playback setup can fail after the remote player already claimed this request.
      pendingSpeechRequest = request
      if (Platform.OS === 'android') {
        // Android's pre-initialization utterance queue survives Speech.stop().
        try { await Speech.getAvailableVoicesAsync() } catch (error) {
          reportSpeechPlaybackError(request, error)
          return
        }
        if (!isSpeechRequestCurrent(request)) return
      }
      stopActiveSpeech(request)
      activeSpeechRequest = request
      pendingSpeechRequest = null
      speakWithLocalVoice(text, request)
      started = true
    }
  } finally {
    if (!started) {
      if (activeSpeechRequest === request) activeSpeechRequest = null
      releaseSpeechRequest(request)
    }
  }
}

export function speakTextLocally(text: string): void {
  stopSpeaking()
  if (Platform.OS === 'android') {
    const requestId = speechRequestId
    void Speech.getAvailableVoicesAsync().then(() => {
      if (requestId === speechRequestId) speakWithLocalVoice(text)
    }).catch(() => undefined)
    return
  }
  speakWithLocalVoice(text)
}

function speakWithLocalVoice(text: string, request?: SpeechRequest): void {
  const requestId = speechRequestId
  let finished = false
  const isCurrent = () => !finished && requestId === speechRequestId &&
    (!request || (activeSpeechRequest === request && isSpeechRequestCurrent(request)))
  const finish = () => {
    finished = true
    if (!request || activeSpeechRequest !== request) return
    activeSpeechRequest = null
    releaseSpeechRequest(request)
  }
  const fail = (error: unknown) => {
    const current = request && isCurrent()
    finish()
    if (current) reportSpeechPlaybackError(request, error)
  }
  try {
    if (Platform.OS === 'web' && (
      typeof globalThis.SpeechSynthesisUtterance !== 'function' ||
      typeof globalThis.speechSynthesis?.speak !== 'function'
    )) {
      throw new Error('Local speech synthesis is unavailable in this browser.')
    }
    const language = useSettingsStore.getState().settings.language
    const maxLength = Math.min(4000, Speech.maxSpeechInputLength)
    let offset = 0
    const speakNext = () => {
      let end = Math.min(text.length, offset + maxLength)
      // Native limits count UTF-16 units; keep surrogate pairs in the same segment.
      if (end < text.length && (text.codePointAt(end - 1) ?? 0) > 0xffff) end -= 1
      const segment = text.slice(offset, end)
      offset = end
      let settled = false
      Speech.speak(segment, {
        language, rate: 0.96, pitch: 1,
        onDone: () => {
          if (settled) return
          settled = true
          if (offset >= text.length || !isCurrent()) { finish(); return }
          try { speakNext() } catch (error) { fail(error) }
        },
        onStopped: () => {
          if (settled) return
          settled = true
          finish()
        },
        onError: (error) => {
          if (settled) return
          settled = true
          fail(error)
        },
      })
    }
    speakNext()
  } catch (error) {
    finish()
    throw error
  }
}

function isSpeechRequestCurrent(request: SpeechRequest): boolean {
  return request.id === speechRequestId && !request.controller.signal.aborted
}

function reportSpeechPlaybackError(request: SpeechRequest, error: unknown): void {
  if (isSpeechRequestCurrent(request)) request.onPlaybackError?.(error)
}

function releaseSpeechRequest(request: SpeechRequest | null): void {
  if (!request) return
  request.removeAbortListener?.()
  request.removeAbortListener = undefined
  if (pendingSpeechRequest === request) pendingSpeechRequest = null
  const finish = request.onFinish
  request.onFinish = undefined
  finish?.()
}

function cancelPendingSpeech(): void {
  const request = pendingSpeechRequest
  request?.controller.abort()
  releaseSpeechRequest(request)
}

export function stopSpeaking(): void {
  speechRequestId += 1
  cancelPendingSpeech()
  stopActiveSpeech()
}

function stopActiveSpeech(preserveRequest?: SpeechRequest): void {
  const request = activeSpeechRequest
  activeSpeechRequest = null
  if (request !== preserveRequest) releaseSpeechRequest(request)
  activeProviderAudioStatusSubscription?.remove?.()
  activeProviderAudioStatusSubscription = null
  try { activeProviderAudioPlayer?.pause?.() } catch {}
  try { activeProviderAudioPlayer?.remove?.() } catch {}
  activeProviderAudioPlayer = null
  void clearActiveProviderAudioFile()
  void Speech.stop().catch(() => undefined)
}

async function playProviderSpeechBase64(base64: string, cacheDirectory: string, text: string, request: SpeechRequest): Promise<void> {
  const uri = `${cacheDirectory}islemind-tts-${Date.now()}-${request.id}.mp3`
  let adopted = false
  try {
    await FileSystem.writeAsStringAsync(uri, base64, { encoding: FileSystem.EncodingType.Base64 })
    if (!isSpeechRequestCurrent(request)) return
    stopActiveSpeech()
    const player = createAudioPlayer({ uri })
    activeProviderAudioPlayer = player
    activeProviderAudioUri = uri
    activeSpeechRequest = request
    pendingSpeechRequest = null
    adopted = true
    activeProviderAudioStatusSubscription = player.addListener?.('playbackStatusUpdate', (status: { didJustFinish?: boolean; error?: string | null }) => {
      if (activeProviderAudioPlayer !== player || (!status?.didJustFinish && !status?.error)) return
      activeProviderAudioStatusSubscription?.remove?.()
      activeProviderAudioStatusSubscription = null
      try { player.remove?.() } catch {}
      activeProviderAudioPlayer = null
      void clearActiveProviderAudioFile()
      if (status.error && isSpeechRequestCurrent(request)) {
        void startLocalSpeech(text, request).catch(error => reportSpeechPlaybackError(request, error))
      } else {
        activeSpeechRequest = null
        releaseSpeechRequest(request)
      }
    }) ?? null
    player.play()
  } catch (error) {
    if (adopted) stopActiveSpeech(request)
    throw error
  } finally {
    if (!adopted) await deleteProviderAudioFile(uri)
  }
}

function clearActiveProviderAudioFile(): Promise<void> {
  const uri = activeProviderAudioUri
  activeProviderAudioUri = null
  return uri ? deleteProviderAudioFile(uri) : Promise.resolve()
}

async function deleteProviderAudioFile(uri: string): Promise<void> {
  await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined)
}

function guessAudioMime(uri: string): string {
  const lower = uri.split(/[?#]/, 1)[0].toLowerCase()
  if (lower.endsWith('.mp3')) return 'audio/mpeg'
  if (lower.endsWith('.wav')) return 'audio/wav'
  if (lower.endsWith('.webm')) return 'audio/webm'
  return 'audio/mp4'
}

function throwIfTranscriptionAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  const error = new Error('Audio transcription was cancelled')
  error.name = 'AbortError'
  throw error
}
