import { useCallback, useEffect, useLayoutEffect, useReducer, useRef } from 'react'
import { Linking } from 'react-native'

import {
  cancelLocalAudioRecording,
  deleteLocalAudioRecording,
  getAudioRecordingAvailability,
  requestMicrophonePermission,
  startLocalAudioRecording,
  stopLocalAudioRecording,
  transcribeLocalAudio,
  useLocalAudioRecorder,
} from '@/services/speech'

import {
  INITIAL_COMPOSER_VOICE_STATE,
  composerVoiceIsBusy,
  reduceComposerVoiceState,
  type ComposerVoiceEvent,
  type ComposerVoiceFailureKind,
} from './composerVoiceState'

type RecordingCleanup = { uri: string; durationMillis: number; retryable?: boolean; completion?: Promise<void> }

function cleanupRecording(recording: RecordingCleanup): Promise<void> {
  recording.completion ??= deleteLocalAudioRecording(recording.uri)
  return recording.completion
}

export function useComposerVoiceInput({
  enabled,
  onTranscript,
}: {
  enabled: boolean
  onTranscript: (transcript: string) => void
}) {
  const { recorder, durationMillis } = useLocalAudioRecorder()
  const [state, dispatch] = useReducer(reduceComposerVoiceState, INITIAL_COMPOSER_VOICE_STATE)
  const stateRef = useRef(state)
  const mountedRef = useRef(true)
  const operationRef = useRef(0)
  const appendedOperationRef = useRef<number | null>(null)
  const activeRecordingRef = useRef<RecordingCleanup | null>(null)
  const transcriptionAbortRef = useRef<AbortController | null>(null)
  const preparationRef = useRef<{ controller: AbortController; settled: Promise<void> } | null>(null)
  const stopCompletionRef = useRef<Promise<void> | null>(null)

  useEffect(() => {
    stateRef.current = state
  }, [state])

  const transition = useCallback((event: ComposerVoiceEvent) => {
    stateRef.current = reduceComposerVoiceState(stateRef.current, event)
    dispatch(event)
  }, [])

  useEffect(() => {
    // A new recording may start before Expo polls again; consume only new duration samples.
    if (stateRef.current.phase === 'recording') {
      transition({ type: 'duration', durationMillis })
    }
  }, [durationMillis, transition])

  useEffect(() => {
    if (state.phase !== 'success') return
    const timeout = setTimeout(() => transition({ type: 'reset' }), 1200)
    return () => clearTimeout(timeout)
  }, [state.phase, transition])

  const isCurrentOperation = useCallback((operation: number) => {
    return mountedRef.current && operationRef.current === operation
  }, [])

  const isActive = useCallback(() => composerVoiceIsBusy(stateRef.current) || stateRef.current.phase === 'recording', [])

  const discard = useCallback(async (interrupted: boolean) => {
    if (!mountedRef.current) return
    const previousState = stateRef.current
    if (previousState.phase === 'idle' || previousState.phase === 'cancelling') return

    const operation = operationRef.current + 1
    operationRef.current = operation
    transcriptionAbortRef.current?.abort()
    transcriptionAbortRef.current = null
    transition({ type: 'cancel' })

    const shouldStopRecorder = previousState.phase === 'recording'
    const recording = activeRecordingRef.current
    activeRecordingRef.current = null
    const preparation = previousState.phase === 'permission-request' ? preparationRef.current : null
    if (recording) {
      await cleanupRecording(recording)
    } else if (preparation) {
      preparation.controller.abort()
      await preparation.settled.catch(() => undefined)
    } else if (previousState.phase === 'stopping' && stopCompletionRef.current) {
      // The invalidated stop will clean up locally without starting transcription.
      await stopCompletionRef.current
    } else if (shouldStopRecorder) {
      await cancelLocalAudioRecording(recorder, true)
    }
    if (isCurrentOperation(operation)) {
      transition(interrupted ? { type: 'fail', kind: 'recording' } : { type: 'reset' })
    }
  }, [isCurrentOperation, recorder, transition])

  const cancel = useCallback(() => discard(false), [discard])

  const begin = useCallback(async () => {
    if (!mountedRef.current || !enabled || activeRecordingRef.current || isActive()) return

    const operation = operationRef.current + 1
    operationRef.current = operation
    appendedOperationRef.current = null
    transition({ type: 'request-permission' })

    const availability = getAudioRecordingAvailability()
    if (availability !== 'available') {
      transition({ type: 'fail', kind: availability as ComposerVoiceFailureKind, canAskAgain: false })
      return
    }

    try {
      const permission = await requestMicrophonePermission()
      if (!isCurrentOperation(operation)) return
      if (!permission.granted) {
        transition({ type: 'fail', kind: 'permission', canAskAgain: permission.canAskAgain })
        return
      }

      const controller = new AbortController()
      const settled = (async () => {
        await startLocalAudioRecording(recorder, controller.signal, () => {
          // An in-flight stop checks the interruption itself and already owns cleanup.
          if (isCurrentOperation(operation) && stateRef.current.phase !== 'stopping') void discard(true)
        })
        if (!isCurrentOperation(operation)) {
          await cancelLocalAudioRecording(recorder, true)
          return
        }
        transition({ type: 'recording-started' })
      })()
      preparationRef.current = { controller, settled }
      try { await settled }
      finally { if (preparationRef.current?.controller === controller) preparationRef.current = null }
    } catch {
      if (isCurrentOperation(operation)) {
        transition({ type: 'fail', kind: 'recording' })
      }
    }
  }, [discard, enabled, isActive, isCurrentOperation, recorder, transition])

  const transcribeRecording = useCallback(async (operation: number, recording: RecordingCleanup) => {
    recording.retryable = false
    transition({ type: 'transcribe', durationMillis: recording.durationMillis })
    try {
      const abortController = new AbortController()
      transcriptionAbortRef.current = abortController
      const transcript = await transcribeLocalAudio(recording.uri, undefined, abortController.signal)
      if (!isCurrentOperation(operation) || abortController.signal.aborted) return

      if (!transcript.trim()) {
        recording.retryable = true
        transition({ type: 'fail', kind: 'transcription' })
        return
      }
      if (appendedOperationRef.current !== operation) {
        appendedOperationRef.current = operation
        onTranscript(transcript)
      }
      transition({ type: 'succeed' })
    } catch {
      if (isCurrentOperation(operation)) {
        recording.retryable = appendedOperationRef.current !== operation
        transition({ type: 'fail', kind: 'transcription' })
      }
    } finally {
      if (operationRef.current === operation) {
        transcriptionAbortRef.current = null
      }
      if (!recording.retryable && activeRecordingRef.current === recording) {
        // Cancellation can take ownership before a newer recording reuses this URI.
        try { await cleanupRecording(recording) }
        finally { if (activeRecordingRef.current === recording) activeRecordingRef.current = null }
      }
    }
  }, [isCurrentOperation, onTranscript, transition])

  const stopAndTranscribe = useCallback(async (operation: number) => {
    let uri: string | null = null
    let recording: RecordingCleanup | null = null
    try {
      uri = await stopLocalAudioRecording(recorder)
      if (!isCurrentOperation(operation)) return
      if (!uri) throw new Error('Audio recorder returned no local URI')
      const current = stateRef.current
      recording = { uri, durationMillis: 'durationMillis' in current ? current.durationMillis : 0 }
      activeRecordingRef.current = recording
      await transcribeRecording(operation, recording)
    } catch {
      if (isCurrentOperation(operation)) transition({ type: 'fail', kind: 'transcription' })
    } finally {
      if (!recording) await deleteLocalAudioRecording(uri)
    }
  }, [isCurrentOperation, recorder, transcribeRecording, transition])

  const stop = useCallback(async () => {
    if (!mountedRef.current || stateRef.current.phase !== 'recording') return
    transition({ type: 'stop' })
    const completion = stopAndTranscribe(operationRef.current)
    stopCompletionRef.current = completion
    try { await completion }
    finally { if (stopCompletionRef.current === completion) stopCompletionRef.current = null }
  }, [stopAndTranscribe, transition])

  const retryOperation = operationRef.current
  const retry = useCallback(async () => {
    // A delayed retry action belongs to the failed attempt the user reviewed.
    if (!mountedRef.current || !enabled || operationRef.current !== retryOperation || isActive()) return
    const recording = activeRecordingRef.current
    if (stateRef.current.phase === 'error' && stateRef.current.kind === 'transcription' && recording?.retryable) {
      const operation = ++operationRef.current
      await transcribeRecording(operation, recording)
    } else {
      await begin()
    }
  }, [begin, enabled, isActive, retryOperation, transcribeRecording])

  const openSettings = useCallback(async () => {
    const current = stateRef.current
    if (!mountedRef.current || !enabled || current.phase !== 'error' || current.kind !== 'permission' ||
      current.canAskAgain || current.settingsStatus === 'opening') return

    const operation = operationRef.current
    transition({ type: 'settings-opening' })
    try {
      await Linking.openSettings()
      if (isCurrentOperation(operation)) transition({ type: 'reset' })
    } catch {
      if (isCurrentOperation(operation)) transition({ type: 'settings-failed' })
    }
  }, [enabled, isCurrentOperation, transition])

  useEffect(() => {
    if (!enabled && state.phase !== 'idle') void cancel()
  }, [cancel, enabled, state.phase])

  // Register cancellation before the native recorder's passive release cleanup.
  useLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      operationRef.current += 1
      transcriptionAbortRef.current?.abort()
      preparationRef.current?.controller.abort()
      const shouldStopRecorder = stateRef.current.phase === 'recording'
      const recording = activeRecordingRef.current
      activeRecordingRef.current = null
      if (shouldStopRecorder) {
        void cancelLocalAudioRecording(recorder, true)
      } else if (recording) {
        void cleanupRecording(recording)
      }
    }
  }, [recorder])

  return {
    state,
    isActive,
    begin,
    stop,
    cancel,
    retry,
    canRetryTranscription: state.phase === 'error' && state.kind === 'transcription' && activeRecordingRef.current?.retryable === true,
    openSettings,
  }
}
