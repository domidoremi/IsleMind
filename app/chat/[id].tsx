import { useCallback, useState } from 'react'
import { BackHandler, Platform, View } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { Text } from '@/components/ui/AppText'
import { router, useFocusEffect, useLocalSearchParams, useNavigation } from 'expo-router'
import { useTranslation } from 'react-i18next'
import { useIsFocused, type NavigationProp, type ParamListBase } from 'expo-router/react-navigation'
import { ChatWorkspace } from '@/components/chat/ChatWorkspace'
import { IsleButton, IsleEmptyState } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { RuntimeRepairChatParams } from '@/presentation/features/conversations/RuntimeRepairConversationWorkspace'
import { useChatStore } from '@/store/chatStore'
import { ThemeDetailFrame } from '@/presentation/app-shell/ThemeDetailFrame'
import { resolveConversationReturnAction } from '@/presentation/app-shell/routeReturnPolicy'
import { useRouteRecovery } from '@/presentation/app-shell/useRouteRecovery'
import { createLazyComponent } from '@/utils/lazyLoad'

const RuntimeRepairConversationWorkspace = createLazyComponent(
  () => import('@/presentation/features/conversations/RuntimeRepairConversationWorkspace')
    .then((module) => ({ default: module.RuntimeRepairConversationWorkspace })),
)

export default function ConversationDeepLinkScreen() {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const openHistory = useRouteRecovery('history')
  const params = useLocalSearchParams() as RuntimeRepairChatParams & { messageId?: string | string[] }
  const focused = useIsFocused()
  const navigation = useNavigation<NavigationProp<ParamListBase>>()
  const dismissMessageFocus = useCallback(() => navigation.setParams({ messageId: undefined }), [navigation])
  const id = routeParamText(params.id)
  const isRuntimeRepair = routeParamText(params.source) === 'runtime-repair'
  const conversation = useChatStore(
    (state) => state.conversations.find((item) => item.id === id) ?? null,
  )
  const select = useChatStore((state) => state.select)
  const ensureLoaded = useChatStore((state) => state.ensureLoaded)
  const conversationId = conversation?.id
  const [readState, setReadState] = useState<{ id?: string; status: 'loading' | 'missing' | 'failed' }>({ status: 'loading' })
  const [retry, setRetry] = useState(0)

  const returnToPreviousSurface = useCallback(() => {
    const action = resolveConversationReturnAction(params.returnTo, router.canGoBack())
    if (action.kind === 'back') {
      router.back()
      return
    }
    router.replace(action.pathname)
  }, [params.returnTo])

  // A hidden source route can still receive stream updates. Only the focused
  // route may select a chat (and thereby discard another unsent draft).
  useFocusEffect(useCallback(() => {
    if (conversationId) select(conversationId)
  }, [conversationId, select]))

  useFocusEffect(useCallback(() => {
    if (!id || conversationId) return
    const controller = new AbortController()
    setReadState({ id, status: 'loading' })
    void ensureLoaded(id, controller.signal).then(() => {
      if (!controller.signal.aborted) setReadState({ id, status: 'missing' })
    }).catch(() => {
      if (!controller.signal.aborted) setReadState({ id, status: 'failed' })
    })
    return () => controller.abort()
  }, [id, conversationId, ensureLoaded, retry]))

  useFocusEffect(useCallback(() => {
    if (Platform.OS !== 'android' || conversationId) return undefined
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      returnToPreviousSurface()
      return true
    })
    return () => subscription.remove()
  }, [conversationId, returnToPreviousSurface]))

  if (conversation) {
    if (isRuntimeRepair) {
      return (
        <RuntimeRepairConversationWorkspace
          conversation={conversation}
          active={focused}
          params={params}
          onHistory={returnToPreviousSurface}
        />
      )
    }

    return (
      <ChatWorkspace
        conversation={conversation}
        active={focused}
        focusMessageId={routeParamText(params.messageId)}
        onDismissMessageFocus={dismissMessageFocus}
        showBack
        onHistory={returnToPreviousSurface}
      />
    )
  }

  const status = !id ? 'missing' : readState.id === id ? readState.status : 'loading'
  if (status !== 'missing') return (
    <ThemeDetailFrame kind="missing-chat" title={t(status === 'loading' ? 'common.loading' : 'conversation.loadFailed')}
      subtitle={id} onBack={returnToPreviousSurface} backLabel={t('common.back')}>
      <View style={{ padding: 24, gap: 16 }}>
        <Text accessibilityRole={status === 'failed' ? 'alert' : undefined} accessibilityLiveRegion="polite" style={{ color: colors.text }}>
          {t(status === 'loading' ? 'common.loading' : 'conversation.loadFailed')}
        </Text>
        {status === 'failed' ? <IsleButton label={t('common.retry')} onPress={() => setRetry(value => value + 1)} /> : null}
      </View>
    </ThemeDetailFrame>
  )

  return (
    <ThemeDetailFrame
      kind="missing-chat"
      title={t('conversation.unavailable')}
      subtitle={id || t('conversation.missingId')}
      onBack={returnToPreviousSurface}
      backLabel={t('common.back')}
    >
      <ScrollView contentContainerStyle={{ flexGrow: 1, width: '100%', maxWidth: 760, alignSelf: 'center', paddingVertical: 24 }}>
        <IsleEmptyState contextual compact icon="conversation" testID="missing-conversation"
          title={t('conversation.notFound')} description={t('routeUnavailable.conversationHint')}
          actionLabel={t('conversation.viewHistory')} onAction={openHistory} />
      </ScrollView>
    </ThemeDetailFrame>
  )
}

function routeParamText(value: string | string[] | undefined): string | undefined {
  const text = Array.isArray(value) ? value[0] : value
  return typeof text === 'string' && text.trim() ? text : undefined
}
