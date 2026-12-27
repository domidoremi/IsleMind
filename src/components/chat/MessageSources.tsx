import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Platform, StyleSheet, View, type GestureResponderEvent } from 'react-native'
import { Text } from '@/components/ui/AppText'
import { useRouter } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { AppIcon, appIconStroke } from '@/components/ui/AppIcon'
import { ISLE_MIN_TOUCH_TARGET, IslePressable } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import { capturedSourceLabels, resolveCapturedCitation } from '@/presentation/features/conversations/sourceCitationSelection'
import type { MessageCitation } from '@/types/contextContracts'

const SOURCE_PAGE_SIZE = 3

export function MessageSources({ conversationId, messageId, citations, onLayoutChangeRequest }: {
  conversationId: string
  messageId: string
  citations: readonly MessageCitation[]
  onLayoutChangeRequest?: () => void
}) {
  const router = useRouter()
  const { colors, isLiquidGlass } = useAppTheme()
  const { t } = useTranslation()
  const [visibleCount, setVisibleCount] = useState(SOURCE_PAGE_SIZE)
  const labels = useMemo(() => capturedSourceLabels(citations, t), [citations, t])
  const visible = citations.slice(0, visibleCount)
  const remaining = citations.length - visible.length
  const moreControl = useRef<View>(null)
  const fewerControl = useRef<View>(null)
  const revealedControl = useRef<View>(null)
  const pendingFocus = useRef<{ trigger: HTMLElement; focus: 'reveal' | 'collapse'; conversationId: string; messageId: string } | null>(null)
  const web = Platform.OS === 'web'
  const firstNewSource = web && !remaining && visible.length > SOURCE_PAGE_SIZE
    ? visible.slice(visibleCount - SOURCE_PAGE_SIZE).find(citation => resolveCapturedCitation(citations, citation.id) === citation)
    : undefined

  function moveFocusAfterRemoval(event: GestureResponderEvent, focus: 'reveal' | 'collapse') {
    if (!web || !event) return
    // RN Web can deliver the keyup from a document listener.
    const candidates = [event.currentTarget, event.target] as unknown as (HTMLElement | undefined)[]
    const trigger = candidates.find(node => node?.ownerDocument?.activeElement === node && node?.isConnected)
    pendingFocus.current = trigger ? { trigger, focus, conversationId, messageId } : null
  }

  useLayoutEffect(() => {
    const request = pendingFocus.current
    pendingFocus.current = null
    if (!request || request.trigger.isConnected || request.conversationId !== conversationId || request.messageId !== messageId) return
    const control = request.focus === 'collapse' ? moreControl.current : revealedControl.current ?? fewerControl.current
    const target = control as unknown as HTMLElement | null
    const { ownerDocument } = request.trigger
    if (target?.isConnected && target.ownerDocument === ownerDocument &&
        (!ownerDocument.activeElement || ownerDocument.activeElement === ownerDocument.body)) target.focus()
  }, [conversationId, messageId, visibleCount])

  if (!citations.length) return null

  return (
    <View onLayout={onLayoutChangeRequest} style={{ width: '100%', minWidth: 0, maxWidth: '100%', marginTop: 9, gap: 6 }}>
      <Text style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 17, fontWeight: '700' }}>
        {t('messageBubble.capturedSources', { count: citations.length })}
      </Text>
      <Text style={{ color: colors.textTertiary, fontSize: 11, lineHeight: 16 }}>
        {t('messageBubble.capturedSourcesNotice')}
      </Text>
      {visible.map((citation, index) => {
        const canOpen = resolveCapturedCitation(citations, citation.id) === citation
        const { title, sameTitle, section } = labels[index]
        const detail = sameTitle ? section ?? t('taskWorkspace.source.position', { index: index + 1, count: citations.length }) : undefined
        const kind = t(citation.type === 'knowledge' ? 'source.knowledge' : citation.type === 'memory' ? 'source.memory' : 'source.web')
        return (
          <IslePressable
            key={`${citation.id}:${index}`}
            ref={citation === firstNewSource ? revealedControl : undefined}
            haptic
            disabled={!canOpen}
            accessibilityRole="button"
            accessibilityLabel={t('messageBubble.openCapturedSource', { title: detail ? title + ' · ' + detail : title, type: kind })}
            accessibilityState={{ disabled: !canOpen }}
            onPress={() => {
              if (canOpen) router.push({
                pathname: '/source',
                params: {
                  conversationId: encodeURIComponent(conversationId),
                  messageId: encodeURIComponent(messageId),
                  citationId: encodeURIComponent(citation.id),
                },
              })
            }}
            style={{
              minHeight: ISLE_MIN_TOUCH_TARGET, paddingHorizontal: 10, paddingVertical: 7,
              flexDirection: 'row', alignItems: 'center', gap: 8,
              borderRadius: colors.ui.radius.controlSmall, borderWidth: StyleSheet.hairlineWidth,
              borderColor: isLiquidGlass ? colors.ui.actionBar.itemBorder : colors.material.stroke,
              backgroundColor: isLiquidGlass ? colors.ui.actionBar.itemBackground : colors.ui.icon.accentBackground,
            }}
          >
            <AppIcon name="knowledge" color={canOpen ? colors.ui.icon.accentForeground : colors.textTertiary} size={15} strokeWidth={appIconStroke.strong} />
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text numberOfLines={2} style={{ color: canOpen ? colors.text : colors.textTertiary, fontSize: 12, lineHeight: 17, fontWeight: '600' }}>{title}</Text>
              <Text style={{ color: colors.textTertiary, fontSize: 11, lineHeight: 16 }}>
                {canOpen ? kind : t('messageBubble.capturedSourceUnavailable')}
                {detail ? ' · ' + detail : null}
              </Text>
            </View>
          </IslePressable>
        )
      })}
      {remaining > 0 || visible.length > SOURCE_PAGE_SIZE ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
          {remaining > 0 ? (
            <IslePressable
              ref={web ? moreControl : undefined}
              accessibilityRole="button"
              onPress={event => {
                if (remaining <= SOURCE_PAGE_SIZE) moveFocusAfterRemoval(event, 'reveal')
                setVisibleCount(count => count + SOURCE_PAGE_SIZE)
              }}
              style={{ minHeight: ISLE_MIN_TOUCH_TARGET, justifyContent: 'center' }}
            >
              <Text style={{ color: colors.ui.control.link, fontSize: 12, fontWeight: '600' }}>
                {t('messageBubble.showMoreSources', { count: Math.min(SOURCE_PAGE_SIZE, remaining) })}
              </Text>
            </IslePressable>
          ) : null}
          {visible.length > SOURCE_PAGE_SIZE ? (
            <IslePressable
              ref={web ? fewerControl : undefined}
              accessibilityRole="button"
              onPress={event => {
                moveFocusAfterRemoval(event, 'collapse')
                setVisibleCount(SOURCE_PAGE_SIZE)
              }}
              style={{ minHeight: ISLE_MIN_TOUCH_TARGET, justifyContent: 'center' }}
            >
              <Text style={{ color: colors.ui.control.link, fontSize: 12, fontWeight: '600' }}>{t('messageBubble.collapseSources')}</Text>
            </IslePressable>
          ) : null}
        </View>
      ) : null}
    </View>
  )
}
