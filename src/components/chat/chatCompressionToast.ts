import { useEffect, useRef } from 'react'
import type { TFunction } from 'i18next'

import { renderCompressionMessage, type CompressionSummary } from './compressionSummary'

type ChatCompressionToastDialog = {
  toast: (options: { title: string; message: string; tone: 'mint' | 'amber' }) => void
}

export function useChatCompressionToast({
  active,
  conversationId,
  compression,
  dialog,
  t,
}: {
  active: boolean
  conversationId: string | undefined
  compression: CompressionSummary | null
  dialog: ChatCompressionToastDialog
  t: TFunction
}) {
  const lastCompressionToastSignature = useRef('')

  useEffect(() => {
    if (!active) return
    if (!compression?.metadata) return
    // A single reply may receive a more authoritative receipt after its first
    // projection. Include every user-visible compression discriminator so a
    // changed ratio, policy mode, or fallback explanation is not swallowed by
    // the first toast for that message.
    const signature = JSON.stringify([conversationId, compression.messageId, compression.mode, compression.remoteMode,
      compression.titleKey, compression.messageKey, compression.messageParams, compression.reasonKey,
      compression.metadata.strategy, compression.metadata.sourceMessageCount, compression.metadata.keptMessageCount,
      compression.metadata.compressionRatio, compression.ratio, compression.savedTokens])
    if (lastCompressionToastSignature.current === signature) return
    lastCompressionToastSignature.current = signature
    dialog.toast({
      title: t(compression.titleKey),
      message: renderCompressionMessage(compression, t),
      tone: compression.mode === 'remote' ? 'mint' : 'amber',
    })
  }, [active, conversationId, compression, dialog, t])
}
