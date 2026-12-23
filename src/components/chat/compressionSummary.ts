import type { TFunction } from 'i18next'

import type { PackedCompressionMetadata } from '@/modules/assistant-runtime'
import type { ConversationAnswerGroup } from '@/modules/conversations'
import type { Message } from '@/types/chatContracts'

import { collectMessageTraces } from './tracePresentation'

export interface CompressionSummary {
  messageId: string
  titleKey: string
  messageKey: string
  messageParams?: Record<string, string | number | undefined>
  mode: 'local' | 'remote' | 'application'
  remoteMode?: 'auto' | 'required'
  ratio?: number
  savedTokens?: number
  metadata: Partial<PackedCompressionMetadata> | null
  reasonKey?: string
}

export function findLatestCompressionSummary(group?: ConversationAnswerGroup<Message>): CompressionSummary | null {
  const latest = group?.messages.at(-1)
  const current = latest?.status === 'sending' || latest?.status === 'streaming' ? latest : group?.selected
  if (current?.role !== 'assistant' || current.status === 'error' || current.status === 'cancelled') return null
  return findCompressionSummaryFromMessage(current)
}

export function renderCompressionMessage(summary: CompressionSummary, t: TFunction): string {
  const params = summary.messageParams
  if (!params) return t(summary.messageKey)
  const resolved = Object.fromEntries(Object.entries(params).map(([key, value]) => {
    if (typeof value === 'string' && value.startsWith('chat.')) return [key, t(value)]
    return [key, value]
  }))
  return t(summary.messageKey, resolved)
}

/** The displayed answer owns these figures; the newest conversation receipt can belong to another version. */
export function renderCompressionDetails(summary: CompressionSummary, t: TFunction): string {
  const { metadata, messageParams, ratio, remoteMode, savedTokens } = summary
  const lines = [renderCompressionMessage(summary, t)]
  if (remoteMode && !messageParams?.mode) {
    lines.unshift(t(remoteMode === 'required' ? 'chat.compressionModeRequired' : 'chat.compressionModeAuto'))
  }
  if (metadata?.keptMessageCount !== undefined && !messageParams?.total) {
    lines.push(t('chat.contextCapacity.compressionKept', { count: metadata.keptMessageCount }))
  }
  const measured = metadata?.sourceTokens !== undefined && metadata.compressedTokens !== undefined
  if (measured) {
    lines.push([metadata.sourceTokens, metadata.compressedTokens].map(count => t('chat.contextCapacity.tokens', { count })).join(' → '))
  }
  const statistics: string[] = []
  if (ratio !== undefined && messageParams?.ratio === undefined) {
    statistics.push(t('trace.meta.contextCompressionRatio', { value: Math.round(ratio * 100) }))
  }
  if (savedTokens !== undefined) statistics.push(t('chat.contextCapacity.compressionSaved', { count: Math.round(savedTokens) }))
  if (statistics.length) lines.push(statistics.join(' · '))
  if (summary.mode !== 'remote' && (measured || ratio !== undefined || savedTokens !== undefined)) {
    lines.push(t('chat.contextCapacity.estimatedOnly'))
  }
  return lines.join('\n')
}

function findCompressionSummaryFromMessage(message: Message): CompressionSummary | null {
  const traces = collectMessageTraces(message).filter(({ type, status, metadata }) => type === 'system' && status === 'done'
    && (metadata?.compressionTriggered === true || typeof metadata?.compactMode === 'string'))
  const metadata = traces.at(-1)?.metadata
  if (!metadata || (metadata.compressionTriggered !== true && metadata.compactMode !== 'local'
    && metadata.compactMode !== 'application' && metadata.compactMode !== 'remote')) return null
  if (metadata.compactMode === 'remote') {
    // The policy trace may also contain the local plan's savings and budget pressure.
    // Neither is evidence of an actual reduction by the provider.
    const remoteMode = metadata.remoteCompactMode === 'auto' || metadata.remoteCompactMode === 'required' ? metadata.remoteCompactMode : undefined
    const ratio = nonNegative(metadata.remoteCompactRatio) ?? nonNegative(metadata.compressionRatio)
    const reasonKey = ratio === undefined ? 'chatRunner.trace.compactRemoteEligible' : 'chat.compressionReasonRemote'
    const messageParams = ratio !== undefined && remoteMode ? {
      mode: remoteMode === 'required' ? 'chat.compressionModeRequired' : 'chat.compressionModeAuto',
      ratio: Math.round(ratio * 100), reason: reasonKey,
    } : undefined
    return {
      messageId: message.id, mode: 'remote', remoteMode, ratio, reasonKey,
      titleKey: 'chat.compressionBannerRemoteTitle',
      messageKey: messageParams ? 'chat.compressionBannerRemoteMessage' : reasonKey,
      messageParams,
      metadata: { compressionRatio: ratio },
    }
  }
  const policy = metadata.compressionTriggered === true ? traces.at(-2)?.metadata : undefined
  const strategy = normalizeCompressionStrategy(metadata.compressionStrategy ?? metadata.localCompressionStrategy ?? metadata.strategy)
  const application =
    metadata.compactMode === 'application'
    || metadata.applicationSummaryApplied === true
    || strategy === 'application-model-summary'
  const applicationFallback = metadata.applicationSummaryFailed === true || Boolean(metadata.applicationSummaryFailure)
    || (!application && policy?.compactMode === 'local' && policy.applicationSummaryFailed === true)
  const sourceTokens = nonNegative(metadata.compressionSourceTokens) ?? nonNegative(metadata.localSourceTokens)
  const compressedTokens = nonNegative(metadata.compressionCompressedTokens) ?? nonNegative(metadata.localCompressedTokens)
  const ratio = nonNegative(metadata.compressionRatio) ?? nonNegative(metadata.localCompressionRatio)
    ?? (sourceTokens && compressedTokens !== undefined ? nonNegative(compressedTokens / sourceTokens) : undefined)
  const savedTokens = nonNegative(metadata.compressionEstimatedSavedTokens) ?? nonNegative(metadata.localEstimatedSavedTokens)
    ?? nonNegative(metadata.estimatedSavedTokens)
    ?? (sourceTokens !== undefined && compressedTokens !== undefined ? Math.max(0, sourceTokens - compressedTokens) : undefined)
  const packedSource = nonNegative(metadata.summarySourceMessageCount) ?? nonNegative(metadata.localSourceMessageCount)
  const keptCount = nonNegative(metadata.summaryKeptMessageCount) ?? nonNegative(metadata.localKeptMessageCount) ?? nonNegative(metadata.recentMessageCount)
  // Older model traces sometimes counted the entire transcript as the packed source.
  // Only reinterpret it when the matching summary explicitly reports that split.
  const older = application && policy?.compactMode === 'application' ? nonNegative(policy.olderMessageCount) : undefined
  const sourceCount = older !== undefined && keptCount !== undefined && policy?.recentMessageCount === keptCount
    && packedSource === older + keptCount ? older : packedSource ?? nonNegative(metadata.olderMessageCount)
  const total = sourceCount !== undefined && keptCount !== undefined ? keptCount + sourceCount : undefined
  const reasonKey = compressionReasonKey(metadata.reason, { application, applicationFallback })
  const titleKey = application && !applicationFallback
    ? 'chat.compressionBannerApplicationTitle'
    : strategy === 'single-message-truncation'
      ? 'chat.compressionBannerSingleTitle'
      : 'chat.compressionBannerLocalTitle'
  let messageKey: string
  let messageParams: CompressionSummary['messageParams']
  if (strategy === 'single-message-truncation') {
    const reason = reasonKey ?? 'chat.compressionReasonSingleMessage'
    messageKey = ratio === undefined ? reason : 'chat.compressionBannerSingleMessage'
    if (ratio !== undefined) messageParams = { ratio: Math.round(ratio * 100), reason }
  } else {
    const reason = reasonKey ?? 'chat.compressionReasonLocalSummary'
    messageKey = !total ? reason
      : application && !applicationFallback ? 'chat.compressionBannerApplicationMessage' : 'chat.compressionBannerLocalMessage'
    messageParams = { kept: keptCount, total, reason }
  }
  return {
    messageId: message.id,
    titleKey,
    messageKey,
    messageParams,
    mode: application && !applicationFallback ? 'application' : 'local',
    ratio,
    savedTokens,
    reasonKey,
    metadata: {
      schemaVersion: metadata.compressionSchemaVersion === 2 || metadata.localCompressionSchemaVersion === 2 ? 2 : undefined,
      strategy,
      triggerReason: normalizeCompressionTriggerReason(metadata.compressionTriggerReason ?? metadata.localCompressionTriggerReason),
      sourceMessageCount: sourceCount,
      keptMessageCount: keptCount,
      sourceRoleCounts: normalizeCompressionRoleCounts(metadata.summarySourceRoleCounts ?? metadata.localSourceRoleCounts),
      keptRoleCounts: normalizeCompressionRoleCounts(metadata.summaryKeptRoleCounts ?? metadata.localKeptRoleCounts),
      sourceTokens,
      compressedTokens,
      estimatedSavedTokens: savedTokens,
      compressionRatio: ratio,
      summaryTokenBudget: nonNegative(metadata.summaryTokenBudget) ?? nonNegative(metadata.localSummaryTokenBudget),
      summaryTokens: nonNegative(metadata.summaryTokens) ?? nonNegative(metadata.localSummaryTokens),
      summarySectionCount: nonNegative(metadata.summarySectionCount) ?? nonNegative(metadata.localSummarySectionCount),
      summaryItemCount: nonNegative(metadata.summaryItemCount) ?? nonNegative(metadata.localSummaryItemCount),
      summarySections: Array.isArray(metadata.summarySections) ? metadata.summarySections.filter(isSummarySection) : undefined,
    },
  }
}

function compressionReasonKey(
  value: unknown,
  flags?: { application?: boolean; applicationFallback?: boolean },
): string | undefined {
  switch (value) {
    case 'below_threshold':
      return 'chat.compressionReasonBelowThreshold'
    case 'provider_capability_missing':
      return 'chat.compressionReasonProviderCapabilityMissing'
    case 'disabled':
      return 'chat.compressionReasonDisabled'
    case 'supported':
    case 'native_openai_responses':
    case 'native_anthropic_messages':
      return 'chat.compressionReasonRemote'
    case 'application_model_summary':
      return flags?.applicationFallback
        ? 'chat.compressionReasonApplicationSummaryFallback'
        : 'chat.compressionReasonApplicationSummary'
    default:
      if (flags?.applicationFallback) return 'chat.compressionReasonApplicationSummaryFallback'
      if (flags?.application) return 'chat.compressionReasonApplicationSummary'
      return undefined
  }
}

function isSummarySection(value: unknown): value is PackedCompressionMetadata['summarySections'][number] {
  return Boolean(value && typeof value === 'object' && 'id' in value && typeof value.id === 'string'
    && ['constraints', 'decisions', 'failures', 'actions', 'references', 'recent'].includes(value.id)
    && 'title' in value && typeof value.title === 'string' && 'itemCount' in value && nonNegative(value.itemCount) !== undefined)
}

function normalizeCompressionRoleCounts(value: unknown): PackedCompressionMetadata['sourceRoleCounts'] | undefined {
  if (!value || typeof value !== 'object' || !('user' in value) || !('assistant' in value)) return undefined
  const user = nonNegative(value.user)
  const assistant = nonNegative(value.assistant)
  return user !== undefined && assistant !== undefined ? { user, assistant } : undefined
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function normalizeCompressionTriggerReason(value: unknown): PackedCompressionMetadata['triggerReason'] | undefined {
  if (value === 'single_message_budget_exceeded' || value === 'disabled_or_unneeded' || value === 'message_budget_exceeded') return value
  return undefined
}

function normalizeCompressionStrategy(value: unknown): PackedCompressionMetadata['strategy'] | undefined {
  if (value === 'none' || value === 'structured-v2' || value === 'single-message-truncation' || value === 'application-model-summary') return value
  return undefined
}
