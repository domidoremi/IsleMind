import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { ConversationDisplay } from '@/modules/conversations'
import { speakText, stopSpeaking } from '@/services/speech'
import type { Message } from '@/types/chatContracts'
import type { AIProvider } from '@/types/providerContracts'

// The player is shared and can outlive a recycled message row. Keep no message text here.
interface Reading {
  conversationId: string
  rowId: string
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

function currentReadingStop(conversationId: string, owner: AbortSignal, messageId?: string) {
  return reading?.conversationId === conversationId && reading.owner === owner &&
    (messageId === undefined || reading.messageId === messageId) ? reading.stop : undefined
}

export function useChatSpeechStop(conversationId: string, getOwner: () => AbortSignal, messageId?: string) {
  const currentStop = () => currentReadingStop(conversationId, getOwner(), messageId)
  return useSyncExternalStore(subscribe, currentStop, currentStop)
}

// A recycled row cannot observe deletion or a version change elsewhere in the list.
export function useChatSpeechVisibility(
  conversationId: string, display: ConversationDisplay<Message>, getOwner: () => AbortSignal, multiSelectActive: boolean,
) {
  useLayoutEffect(() => {
    if (reading?.conversationId !== conversationId || reading.owner !== getOwner()) return
    const { rowId, messageId } = reading
    if (multiSelectActive) reading.stop()
    else if (display.messages.some(item => item.id === messageId)) {
      // A preview can become the selected version without changing the spoken answer.
      reading.rowId = messageId
    } else if (!display.groupsBySelectedId.get(rowId)?.messages.some(item => item.id === messageId)) {
      reading.stop()
    }
  }, [conversationId, display, getOwner, multiSelectActive])
}

export function useChatMessageSpeech(
  conversationId: string, messageId: string, getOwner: () => AbortSignal,
  provider: AIProvider | undefined, onFailure: () => void, rowId = messageId,
) {
  const onStopSpeaking = useChatSpeechStop(conversationId, getOwner, messageId)
  const currentStart = useRef<typeof onSpeak | null>(null)
  useLayoutEffect(() => {
    currentStart.current = onSpeak
    // A link or local preview can replace the answer without changing the list projection.
    if (reading?.conversationId === conversationId && reading.rowId === rowId &&
      reading.messageId !== messageId && reading.owner === getOwner()) reading.stop()
    // Recycling alone retires the button, not the audio.
    return () => { currentStart.current = null }
  })

  function onSpeak(text: string) {
    if (currentStart.current !== onSpeak) return
    const owner = getOwner()
    if (owner.aborted || !text.trim() || currentReadingStop(conversationId, owner, messageId)) return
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
    setReading({ conversationId, rowId, messageId, owner, stop })
    void speakText(text, provider, owner, fail, finish).catch(fail)
  }

  return { onSpeak, onStopSpeaking }
}
