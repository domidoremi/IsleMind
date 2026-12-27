import { useSyncExternalStore } from 'react'
import { speakText, stopSpeaking } from '@/services/speech'
import type { AIProvider } from '@/types/providerContracts'

// The player is shared and can outlive a recycled message row. Keep no message text here.
interface Reading {
  conversationId: string
  messageId: string
  owner: AbortSignal
  stop: () => void
}

let reading: Reading | undefined
let generation = 0
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function setReading(next?: Reading) {
  reading = next
  for (const listener of listeners) listener()
}

export function useChatMessageSpeech(
  conversationId: string, messageId: string, getOwner: () => AbortSignal,
  provider: AIProvider | undefined, onFailure: () => void,
) {
  const currentStop = () => reading?.conversationId === conversationId && reading.messageId === messageId &&
    reading.owner === getOwner() ? reading.stop : undefined
  const onStopSpeaking = useSyncExternalStore(subscribe, currentStop, currentStop)

  function onSpeak(text: string) {
    const owner = getOwner()
    if (owner.aborted || !text.trim() || currentStop()) return
    reading?.stop()
    const id = ++generation
    const finish = () => {
      if (reading?.stop === stop) setReading(undefined)
    }
    const stop = () => {
      if (reading?.stop !== stop) return
      generation += 1
      finish()
      stopSpeaking()
    }
    const fail = () => {
      // A startup rejection can arrive after the service already signalled completion.
      if (generation !== id || owner.aborted) return
      finish()
      onFailure()
    }
    setReading({ conversationId, messageId, owner, stop })
    void speakText(text, provider, owner, fail, finish).catch(fail)
  }

  return { onSpeak, onStopSpeaking }
}
