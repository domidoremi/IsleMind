import { useShallow } from 'zustand/react/shallow'
import { useChatStore } from '@/store/chatStore'
import { useChatStreamingStore } from '@/store/chatStreamingStore'
import { resolveGlobalGenerationStatus } from './globalGenerationStatusState'

/** Read the existing runtime projection; navigation owns no execution state. */
export function useGlobalGenerationStatus() {
  const activeStreams = useChatStreamingStore(state => state.activeStreams)
  return useChatStore(useShallow(state => resolveGlobalGenerationStatus(state.conversations, activeStreams)))
}
