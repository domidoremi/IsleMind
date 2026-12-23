import type { ReactNode } from 'react'
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { AccessibilityInfo, Keyboard, KeyboardAvoidingView, Platform, StyleSheet, View, useWindowDimensions, type StyleProp, type ViewStyle } from 'react-native'
import { ScrollView } from '@/components/ui/AppScrollView'
import { Modal } from '@/components/ui/AppModal'
import { AppFontContext, Text } from '@/components/ui/AppText'
import { AnimatePresence, MotiView } from 'moti'
import { Modal as NativeModal } from 'animal-island-ui-rn'
import { useTranslation } from 'react-i18next'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { StatusBar } from 'expo-status-bar'
import { IsleButton } from './Controls'
import { IslePanel } from './Panel'
import { IslePressable } from './Pressable'
import { AppBackdrop } from '../AppBackdrop'
import { AppIcon, appIconStroke } from '@/components/ui/AppIcon'
import {
  createAppConfirmSettlementRegistry,
  dismissActiveAppToast,
  EMPTY_APP_TOAST_QUEUE,
  enqueueAppToast,
  type AppFeedbackItem,
  type AppFeedbackOptions,
} from '@/components/ui/appFeedbackState'
import { resolveAppFeedbackTimeout } from '@/components/ui/appFeedbackTimeout'
import { useAppTheme } from '@/hooks/useAppTheme'
import { glassShadowStyle } from '@/components/ui/isle/glassShadowStyle'
import { useThemeMotion } from '@/hooks/useThemeMotion'
import { resolveThemeComponentExpression } from '@/theme/themeExpression'
import { IsleDialogContext } from './isleDialogContext'
import type { BannerOptions, ConfirmOptions, DialogTone, IsleDialogApi, IsleDialogChip, IsleDialogMetric, NoticeOptions, ToastOptions } from './isleDialogTypes'
export { IsleLocalFeedbackProvider } from './isleDialogContext'
export type { BannerOptions, IsleDialogApi, IsleDialogChip, IsleDialogMetric, ToastOptions } from './isleDialogTypes'

const DIALOG_ACTION_LAYOUT: ViewStyle = {
  flexBasis: 160,
  flexGrow: 1,
  flexShrink: 1,
  minWidth: 0,
  maxWidth: '100%',
  alignSelf: 'stretch',
}

interface DialogState extends ConfirmOptions {
  id: number
  validationFeedback?: ReactNode
  kind: 'confirm' | 'notice'
  resolve?: (value: boolean) => void
  actionLabel?: string
}

interface BannerState extends BannerOptions {
  id: string
}

const missingProviderWarnings = new Set<string>()

function warnMissingProvider(method: keyof IsleDialogApi) {
  if (!__DEV__ || missingProviderWarnings.has(method)) return
  missingProviderWarnings.add(method)
  console.warn(`[IsleDialog] ${method} called outside IsleDialogProvider; using fallback behavior.`)
}

const fallbackDialogApi: IsleDialogApi = {
  confirm: async () => {
    warnMissingProvider('confirm')
    return false
  },
  notice: () => warnMissingProvider('notice'),
  toast: () => warnMissingProvider('toast'),
  banner: () => {
    warnMissingProvider('banner')
    return ''
  },
  dismissBanner: () => warnMissingProvider('dismissBanner'),
  hasPendingDialogs: () => true,
  subscribeDialogs: () => () => undefined,
}

function dialogBorderWidth(colors: ReturnType<typeof useAppTheme>['colors']) {
  return colors.ui.monet ? 1 : StyleSheet.hairlineWidth
}

export function IsleDialogProvider({ children, updateNotice }: { children: ReactNode; updateNotice?: string | null }) {
  const { colors, canonicalThemeId, design, isDark } = useAppTheme()
  const overlayMotion = useThemeMotion('overlay', { readable: true })
  const feedbackMotion = useThemeMotion('accent', { readable: true })
  const motion = overlayMotion.intensity
  const { t } = useTranslation()
  const insets = useSafeAreaInsets()
  const { height, width } = useWindowDimensions()
  const modalPaddingHorizontal = width < 380 ? 14 : 18
  const modalPaddingTop = Math.max(insets.top, 12)
  const modalPaddingBottom = Math.max(insets.bottom, 12)
  const dialogMaxWidth = Math.min(460, Math.max(240, width - modalPaddingHorizontal * 2))
  const dialogMaxHeight = Math.max(240, height - modalPaddingTop - modalPaddingBottom)
  const routeDialog = canonicalThemeId === 'monet'
  const toastMaxWidth = Math.min(design.component.toast.maxWidth, Math.max(0, width - 32))
  const dialogExpression = resolveThemeComponentExpression(canonicalThemeId, 'dialog')
  const dialogEnter = dialogExpression.motion === 'precision'
    ? { opacity: 0, translateY: 4, scale: 1 }
    : dialogExpression.motion === 'organic'
      ? { opacity: 0, translateY: 24, scale: 0.99 }
      : dialogExpression.motion === 'material'
        ? { opacity: 0, translateY: 14, scale: 0.96 }
        : { opacity: 0, translateY: 18, scale: 0.94 }
  const [dialogQueue, setDialogQueue] = useState<DialogState[]>([])
  const [validation, setValidation] = useState<{ id: number; message: string }>()
  const [toastQueue, setToastQueue] = useState(EMPTY_APP_TOAST_QUEUE)
  const toastQueueRef = useRef(toastQueue)
  const [banners, setBanners] = useState<BannerState[]>([])
  const bannersRef = useRef(banners)
  const toastTopOffset = 18 + insets.top
  const idRef = useRef(0)
  const lastUpdateNotice = useRef<string | null>(null)
  const dialogQueueRef = useRef(dialogQueue)
  const dialogListenersRef = useRef(new Set<() => void>())
  const dialogSettlementsRef = useRef(createAppConfirmSettlementRegistry())
  const head = dialogQueue[0]
  const dialog = head && validation?.id === head.id ? {
    ...head,
    renderBody: head.renderBody && (() => head.renderBody?.(() => setValidation(current => current === validation ? undefined : current))),
    // Keep errors beside the actions, even when the offending field is off screen.
    validationFeedback: <Text accessibilityRole="alert" accessibilityLiveRegion="polite" numberOfLines={3}
      style={{ color: colors.error, paddingHorizontal: 16, paddingVertical: 6 }}>{validation.message}</Text>,
  } : head
  const islandDialog = canonicalThemeId === 'animal-island-ui' ? dialog : null
  const activeToast = toastQueue.active

  const publishToasts = useCallback((next: typeof toastQueue) => {
    toastQueueRef.current = next
    setToastQueue(next)
  }, [])

  const publishBanners = useCallback((next: BannerState[]) => {
    bannersRef.current = next
    setBanners(next)
  }, [])

  const handleBannerPress = (banner: BannerState, action: 'onAction' | 'onDismiss') => {
    // A newer banner can reuse the same id before this press reaches the UI.
    const current = bannersRef.current
    if (!current.includes(banner)) return
    publishBanners(current.filter(item => item !== banner))
    banner[action]?.()
  }

  const publishDialogs = useCallback((next: DialogState[]) => {
    if (dialogQueueRef.current[0]?.id !== next[0]?.id) setValidation(undefined)
    dialogQueueRef.current = next
    setDialogQueue(next)
    for (const listener of [...dialogListenersRef.current]) listener()
  }, [])

  const closeDialog = useCallback((id: number, value: boolean) => {
    const active = dialogQueueRef.current[0]
    if (active?.id !== id) return
    if (value && active.kind === 'confirm' && !active.signal?.aborted) {
      const message = active.validate?.()
      if (dialogQueueRef.current[0] !== active) return
      if (message !== undefined) { setValidation({ id, message }); return }
      if (Platform.OS !== 'web') Keyboard.dismiss()
      active.onConfirm?.()
    }
    // The synchronous receipt can cancel this dialog or change the pending queue.
    if (dialogQueueRef.current[0]?.id === id) publishDialogs(dialogQueueRef.current.slice(1))
    dialogSettlementsRef.current.settle(id, value)
  }, [publishDialogs])
  const closeRenderedDialog = (value: boolean) => {
    if (dialog) closeDialog(dialog.id, value)
  }

  const api = useMemo<IsleDialogApi>(() => ({
    confirm: (options) =>
      new Promise<boolean>((resolve) => {
        if (options.signal?.aborted) { resolve(false); return }
        const id = idRef.current++
        const abort = () => {
          const remaining = dialogQueueRef.current.filter((item) => item.id !== id)
          publishDialogs(remaining)
          dialogSettlementsRef.current.settle(id, false)
        }
        dialogSettlementsRef.current.register(id, (value) => {
          options.signal?.removeEventListener('abort', abort)
          resolve(value && !options.signal?.aborted)
        })
        const next = [...dialogQueueRef.current, { ...options, id, kind: 'confirm' as const }]
        publishDialogs(next)
        options.signal?.addEventListener('abort', abort, { once: true })
        if (options.signal?.aborted) abort()
      }),
    notice: (options) => {
      if (options.signal?.aborted) return
      const id = idRef.current++
      const abort = () => {
        publishDialogs(dialogQueueRef.current.filter((item) => item.id !== id))
        dialogSettlementsRef.current.settle(id, false)
      }
      dialogSettlementsRef.current.register(id, () => options.signal?.removeEventListener('abort', abort))
      const next = [...dialogQueueRef.current, { ...options, id, kind: 'notice' as const }]
      publishDialogs(next)
      options.signal?.addEventListener('abort', abort, { once: true })
      if (options.signal?.aborted) abort()
    },
    toast: (options) => {
      const next: AppFeedbackItem = { ...options, position: 'top', bottomOffset: undefined, id: idRef.current++, occurrences: 1 }
      publishToasts(enqueueAppToast(toastQueueRef.current, next))
    },
    banner: (options) => {
      const id = options.id?.trim() || options.dedupeKey?.trim() || `banner-${idRef.current++}`
      const current = bannersRef.current
      const next = { ...options, id }
      const existingIndex = current.findIndex((item) => item.id === id)
      publishBanners(existingIndex < 0 ? [next, ...current].slice(0, 2)
        : current.map((item, index) => index === existingIndex ? next : item))
      return id
    },
    dismissBanner: (id) => {
      const current = bannersRef.current
      const next = current.filter((item) => item.id !== id)
      if (next.length !== current.length) publishBanners(next)
    },
    hasPendingDialogs: () => dialogQueueRef.current.length > 0,
    subscribeDialogs: (listener) => {
      dialogListenersRef.current.add(listener)
      return () => { dialogListenersRef.current.delete(listener) }
    },
  }), [publishBanners, publishDialogs, publishToasts])

  const dismissToast = useCallback((id: number, reason: 'action' | 'dismiss' = 'dismiss') => {
    const current = toastQueueRef.current
    const toast = current.active
    if (toast?.id !== id) return
    // Consume before callbacks so queued presses and newly published feedback keep their owners.
    publishToasts(dismissActiveAppToast(current))
    if (reason === 'action') toast.onAction?.()
    toast.onDismiss?.()
  }, [publishToasts])

  useEffect(() => {
    const activeToast = toastQueue.active
    if (!activeToast) return undefined
    const durationMs = activeToast.durationMs ?? defaultToastDuration(activeToast)
    if (durationMs <= 0) return undefined
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    void resolveAppFeedbackTimeout(durationMs, AccessibilityInfo)
      .then((recommendedDurationMs) => {
        if (cancelled) return
        timer = setTimeout(() => dismissToast(activeToast.id), recommendedDurationMs)
      })
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [dismissToast, toastQueue.active])

  useEffect(() => {
    if (!updateNotice || lastUpdateNotice.current === updateNotice) return
    lastUpdateNotice.current = updateNotice
    api.toast({ title: t('app.newVersion'), message: updateNotice, tone: 'amber', durationMs: 4200 })
  }, [api, t, updateNotice])

  useEffect(() => () => {
    dialogSettlementsRef.current.settleAll(false)
    dialogListenersRef.current.clear()
  }, [])

  const islandBody = islandDialog ? <View accessibilityRole="alert" style={{ gap: 10, width: '100%' }}>
    {islandDialog.message ? <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 21 }}>{islandDialog.message}</Text> : null}
    {islandDialog.chips?.map((chip, index) => <DialogChip key={index} chip={chip} />)}
    {islandDialog.renderBody?.()}
    {islandDialog.metrics?.map((metric, index) => <DialogMetricRow key={index} metric={metric} />)}
  </View> : null
  const islandActions = islandDialog ? <View testID="dialog-actions" style={{ width: '100%', flexDirection: 'row', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
    {islandDialog.validationFeedback ? <View style={{ width: '100%' }}>{islandDialog.validationFeedback}</View> : null}
    {islandDialog.kind === 'confirm' ? <IsleButton label={islandDialog.cancelLabel ?? t('common.cancel')} multiline
      onPress={() => closeRenderedDialog(false)} style={{ minWidth: 0, maxWidth: '100%', flexShrink: 1 }} /> : null}
    <IsleButton label={islandDialog.kind === 'confirm' ? islandDialog.confirmLabel ?? t('common.confirm') : islandDialog.actionLabel ?? t('dialog.ok')}
      multiline tone={dialogActionTone(islandDialog)} onPress={() => closeRenderedDialog(true)} style={{ minWidth: 0, maxWidth: '100%', flexShrink: 1 }} />
  </View> : null

  return (
    <IsleDialogContext.Provider value={api}>
      {children}
      {/* Mount on demand so Web's portal is above already-open editor modals. */}
      {dialog && (islandDialog && Platform.OS !== 'web' ? (
        <NativeModal open variant="game" typewriter={false} title={islandDialog.title ? <Text>{islandDialog.title}</Text> : undefined}
          onClose={() => closeRenderedDialog(false)} testID="animal-island-dialog"
          contentInsets={{ top: modalPaddingTop, right: modalPaddingHorizontal, bottom: modalPaddingBottom, left: modalPaddingHorizontal }}
          width={dialogMaxWidth} style={{ maxHeight: dialogMaxHeight }} footer={islandActions}>
          {islandBody}
        </NativeModal>
      ) : (
      <Modal
        transparent
        visible={!!dialog}
        accessibilityLabel={dialog.title}
        animationType="none"
        onRequestClose={() => closeRenderedDialog(false)}
        statusBarTranslucent
      >
        <StatusBar style={isDark ? 'light' : 'dark'} />
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={{
            flex: 1,
            justifyContent: routeDialog ? 'flex-end' : 'center',
            paddingHorizontal: modalPaddingHorizontal,
            paddingTop: modalPaddingTop,
            paddingBottom: modalPaddingBottom,
          }}
        >
          <AppBackdrop
            onPress={() => closeRenderedDialog(false)}
            testID={islandDialog ? 'animal-island-dialog-mask-hit' : undefined}
            style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.backdrop }}
          />
          {dialog ? (
            <MotiView
              key={dialog.id}
              from={motion === 'full' ? { ...dialogEnter, opacity: overlayMotion.from.opacity } : overlayMotion.from}
              animate={overlayMotion.animate}
              transition={overlayMotion.transition}
              style={{ width: '100%', maxWidth: routeDialog ? Math.min(520, width - modalPaddingHorizontal * 2) : dialogMaxWidth, maxHeight: dialogMaxHeight, alignSelf: 'center' }}
            >
              <View accessibilityViewIsModal style={{ maxHeight: '100%' }} testID={islandDialog ? 'animal-island-dialog-panel' : undefined}>
                {islandDialog ? (
                  <IslePanel material="raised" radius={colors.ui.radius.modal}
                    style={{ maxHeight: dialogMaxHeight, gap: 12 }}>
                    <DialogScrollableContent contentStyle={{ gap: 10 }}>
                      <Text accessibilityRole="header" style={[design.semantic.typography.title, { color: colors.text }]}>{islandDialog.title}</Text>
                      {islandBody}
                    </DialogScrollableContent>
                    {islandActions}
                  </IslePanel>
                ) : <ThemeDialogSurface dialog={dialog} onClose={closeRenderedDialog} />}
              </View>
            </MotiView>
          ) : null}
        </KeyboardAvoidingView>
      </Modal>
      ))}
      <AppBannerViewport
        banners={banners}
        onAction={(banner) => handleBannerPress(banner, 'onAction')}
        onDismiss={(banner) => handleBannerPress(banner, 'onDismiss')}
      />
      <View
        testID="app-toast-viewport"
        pointerEvents="box-none"
        style={{
          position: 'absolute',
          top: Math.max(toastTopOffset, activeToast?.topOffset ?? 0),
          left: 0,
          right: 0,
          zIndex: 999,
          alignItems: 'center',
          paddingHorizontal: 16,
        }}
      >
        <AnimatePresence>
          {activeToast ? (
            <MotiView
              // Reuse one surface so queued feedback never overlaps or re-enters.
              key="app-toast"
              testID="app-toast-motion"
              from={{ opacity: feedbackMotion.from.opacity }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ ...feedbackMotion.transition, duration: Math.min(feedbackMotion.transition.duration, 160) }}
              style={{ width: '100%', maxWidth: toastMaxWidth }}
            >
              <AppToastSurface
                toast={activeToast}
                onAction={() => dismissToast(activeToast.id, 'action')}
                onDismiss={() => dismissToast(activeToast.id)}
              />
            </MotiView>
          ) : null}
        </AnimatePresence>
      </View>
    </IsleDialogContext.Provider>
  )
}

function AppToastSurface({
  toast,
  onAction,
  onDismiss,
}: {
  toast: AppFeedbackItem
  onAction: () => void
  onDismiss: () => void
}) {
  const { colors, canonicalThemeId, design } = useAppTheme()
  const fontFamily = useContext(AppFontContext)
  const typography = design.semantic.typography
  const { t } = useTranslation()
  const tone = toast.tone ?? 'default'
  const toneToken = dialogToneToken(colors, tone === 'default' ? 'info' : tone)
  const toastExpression = resolveThemeComponentExpression(canonicalThemeId, 'toast')
  const grammar = toastExpression.motion
  const radius = toastExpression.shape === 'capsule'
    ? design.component.toast.radius
    : toastExpression.shape === 'material'
      ? colors.ui.radius.controlMiddle
      : toastExpression.shape === 'soft'
        ? colors.ui.radius.controlLarge
        : 2
  const surface = grammar === 'precision'
    ? colors.ui.semantic.surface.base
    : grammar === 'organic'
      ? colors.ui.semantic.surface.base
      : grammar === 'material'
        ? colors.ui.semantic.surface.raised
        : colors.ui.semantic.surface.overlay
  const material = grammar === 'fluid' ? 'glass' : grammar === 'material' ? 'raised' : 'chrome'

  return (
    <IslePanel
      material={material}
      blur={grammar === 'fluid'}
      elevated={grammar === 'fluid' || grammar === 'material'}
      radius={radius}
      style={{
        backgroundColor: surface,
        borderColor: toneToken.border,
        borderWidth: grammar === 'precision' ? 0 : grammar === 'organic' || grammar === 'fluid' ? StyleSheet.hairlineWidth : 0,
        borderLeftWidth: grammar === 'precision' || grammar === 'material' ? 3 : undefined,
        borderLeftColor: toneToken.foreground,
      }}
      contentStyle={{ padding: 0 }}
    >
      <View testID={`theme-toast-${canonicalThemeId}`} style={{ overflow: 'hidden', borderRadius: radius }}>
      {grammar === 'precision' ? <View style={{ height: 1, backgroundColor: toneToken.foreground }} /> : null}
      {grammar === 'organic' ? <View pointerEvents="none" style={{ position: 'absolute', top: 0, left: 28, right: 28, height: 2, backgroundColor: colors.ui.control.focus, opacity: 0.26 }} /> : null}
      {grammar === 'material' ? <View pointerEvents="none" style={{ ...StyleSheet.absoluteFill, backgroundColor: toneToken.foreground, opacity: 0.035 }} /> : null}
      <View
        accessible
        accessibilityRole="alert"
        accessibilityLiveRegion={isDangerTone(tone) ? 'assertive' : 'polite'}
        accessibilityLabel={[toast.title, toast.message, toast.occurrences > 1 ? String(toast.occurrences) : null].filter(Boolean).join('. ')}
        style={{ flexDirection: 'row', alignItems: 'center', gap: design.component.toast.gap, paddingLeft: design.component.toast.paddingHorizontal, paddingRight: 7, paddingVertical: design.component.toast.paddingVertical, minHeight: design.component.toast.minHeight }}
      >
        <View style={{ width: grammar === 'precision' ? 22 : 30, height: grammar === 'precision' ? 22 : 30, alignItems: 'center', justifyContent: 'center', borderRadius: grammar === 'precision' ? 2 : grammar === 'material' ? 15 : 8, backgroundColor: grammar === 'fluid' ? toastToneSurface(tone, colors) : 'transparent', borderWidth: grammar === 'fluid' ? StyleSheet.hairlineWidth : 0, borderColor: toneToken.border }}>
          <AppIcon name={toastIconName(tone)} color={toastToneForeground(tone, colors)} size={16} strokeWidth={appIconStroke.strong} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Text numberOfLines={2} style={[typography.title, { fontFamily, flexShrink: 1, color: colors.text }]}>{toast.title}</Text>
            {toast.occurrences > 1 ? (
              <View style={{ minWidth: 22, minHeight: 20, paddingHorizontal: 6, borderRadius: 7, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.ui.semantic.surface.muted }}>
                <Text style={[typography.caption, { fontFamily, color: colors.textSecondary }]}>{toast.occurrences}</Text>
              </View>
            ) : null}
          </View>
          {toast.message ? <Text style={[typography.body, { fontFamily, color: colors.textSecondary, marginTop: 2 }]}>{toast.message}</Text> : null}
        </View>
        {toast.actionLabel ? (
          <IslePressable
            accessibilityRole="button"
            onPress={onAction}
            style={{
              minHeight: 44,
              maxWidth: 112,
              justifyContent: 'center',
              paddingHorizontal: 9,
            }}
          >
            <Text numberOfLines={2} style={[typography.label, { fontFamily, color: colors.ui.control.link, textAlign: 'center' }]}>{toast.actionLabel}</Text>
          </IslePressable>
        ) : null}
        <IslePressable
          accessibilityRole="button"
          accessibilityLabel={t('common.close')}
          hitSlop={4}
          onPress={onDismiss}
          style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
        >
          <AppIcon name="close" color={colors.textTertiary} size={17} strokeWidth={appIconStroke.strong} />
        </IslePressable>
      </View>
      </View>
    </IslePanel>
  )
}

function AppBannerViewport({
  banners,
  onAction,
  onDismiss,
}: {
  banners: BannerState[]
  onAction: (banner: BannerState) => void
  onDismiss: (banner: BannerState) => void
}) {
  const { colors } = useAppTheme()
  const feedbackMotion = useThemeMotion('accent', { readable: true })
  const insets = useSafeAreaInsets()
  const { t } = useTranslation()

  return (
    <>
      {banners.length ? (
        <MotiView
          key="app-feedback-banners"
          pointerEvents="box-none"
          from={feedbackMotion.from}
          animate={feedbackMotion.animate}
          transition={feedbackMotion.transition}
          style={{ position: 'absolute', bottom: insets.bottom + 14, left: 0, right: 0, zIndex: 980, elevation: colors.ui.liquidGlass ? 0 : 11, alignItems: 'center', paddingHorizontal: 16, gap: 8 }}
        >
          {banners.map((banner) => {
            const tone = banner.tone ?? 'default'
            const token = dialogToneToken(colors, tone === 'default' ? 'info' : tone)
            return (
              <View
                key={banner.id}
                accessible
                accessibilityRole="alert"
                accessibilityLiveRegion={isDangerTone(tone) ? 'assertive' : 'polite'}
                style={{ width: '100%', maxWidth: 560, minHeight: 60, flexDirection: 'row', alignItems: 'center', gap: 10, borderWidth: 0, borderLeftWidth: 3, borderColor: token.border, borderLeftColor: token.foreground, borderRadius: 6, backgroundColor: colors.ui.semantic.chrome.background, paddingLeft: 11, paddingRight: 6, paddingVertical: 8, shadowColor: colors.shadowTint, shadowOpacity: 0.06, shadowRadius: 8, shadowOffset: { width: 0, height: 3 }, ...(colors.ui.liquidGlass ? glassShadowStyle(colors) : {}) }}
              >
                <AppIcon name={toastIconName(tone)} color={token.foreground} size={17} strokeWidth={appIconStroke.strong} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ color: colors.text, fontSize: 13, lineHeight: 18, fontWeight: '900' }}>{banner.title}</Text>
                  {banner.message ? <Text numberOfLines={3} style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 17, marginTop: 1 }}>{banner.message}</Text> : null}
                </View>
                {banner.actionLabel ? (
                  <IslePressable accessibilityRole="button" onPress={() => onAction(banner)} style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 8 }}>
                    <Text numberOfLines={2} style={{ maxWidth: 112, color: colors.ui.control.link, fontSize: 12, lineHeight: 16, fontWeight: '900', textAlign: 'center' }}>{banner.actionLabel}</Text>
                  </IslePressable>
                ) : null}
                <IslePressable accessibilityRole="button" accessibilityLabel={t('common.close')} onPress={() => onDismiss(banner)} style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}>
                  <AppIcon name="close" color={colors.textTertiary} size={17} strokeWidth={appIconStroke.strong} />
                </IslePressable>
              </View>
            )
          })}
        </MotiView>
      ) : null}
    </>
  )
}

function defaultToastDuration(toast: AppFeedbackOptions): number {
  if (toast.actionLabel) return 6200
  if (toast.tone === 'danger' || toast.tone === 'error') return 5200
  if (toast.message) return 3600
  return 2600
}

function toastIconName(tone: ToastOptions['tone']): 'check' | 'warning' | 'zap' | 'info' {
  if (tone === 'danger' || tone === 'error') return 'warning'
  if (tone === 'amber' || tone === 'warning') return 'zap'
  if (tone === 'mint' || tone === 'success') return 'check'
  return 'info'
}

function isDangerTone(tone: DialogTone | undefined): boolean {
  return tone === 'danger' || tone === 'error'
}

function toastToneForeground(tone: DialogTone, colors: ReturnType<typeof useAppTheme>['colors']): string {
  if (tone === 'danger' || tone === 'error') return colors.ui.tone.danger.foreground
  if (tone === 'amber' || tone === 'warning') return colors.ui.tone.warning.foreground
  if (tone === 'mint' || tone === 'success') return colors.ui.tone.success.foreground
  return colors.textSecondary
}

function toastToneSurface(tone: DialogTone, colors: ReturnType<typeof useAppTheme>['colors']): string {
  if (tone === 'danger' || tone === 'error') return colors.ui.tone.danger.background
  if (tone === 'amber' || tone === 'warning') return colors.ui.tone.warning.background
  if (tone === 'mint' || tone === 'success') return colors.ui.tone.success.background
  return colors.ui.semantic.surface.muted
}

export function useIsleDialog(): IsleDialogApi {
  const context = useContext(IsleDialogContext)
  return context ?? fallbackDialogApi
}

function ThemeDialogSurface({ dialog, onClose }: { dialog: DialogState; onClose: (value: boolean) => void }) {
  const { canonicalThemeId } = useAppTheme()
  switch (canonicalThemeId) {
    case 'monet': return <MonetDialogSurface dialog={dialog} onClose={onClose} />
    case 'material': return <MaterialDialogSurface dialog={dialog} onClose={onClose} />
    case 'liquid-glass': return <LiquidGlassDialogSurface dialog={dialog} onClose={onClose} />
    case 'minimal':
    default: return <MinimalDialogSurface dialog={dialog} onClose={onClose} />
  }
}

function MinimalDialogSurface({ dialog, onClose }: { dialog: DialogState; onClose: (value: boolean) => void }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const material = colors.material.sheet
  const tone = dialogToneToken(colors, dialog.tone === 'default' || !dialog.tone ? 'info' : dialog.tone)
  return (
    <View
      testID="dialog-experience-minimal"
      accessibilityRole="alert"
      style={{
        maxHeight: '100%',
        overflow: 'hidden',
        borderRadius: 12,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: material.border,
        backgroundColor: colors.ui.semantic.surface.base,
      }}
    >
      <DialogScrollableContent contentStyle={{ paddingHorizontal: 16, paddingTop: 16 }}>
        <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 11 }}>
          <View style={{ width: 3, minHeight: 48, alignSelf: 'stretch', borderRadius: 2, backgroundColor: tone.foreground }} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ color: colors.text, fontSize: 18, lineHeight: 23, fontWeight: '800' }}>{dialog.title}</Text>
            {dialog.message ? (
              <Text style={{ color: colors.textSecondary, fontSize: 13, lineHeight: 19, marginTop: 6 }}>{dialog.message}</Text>
            ) : null}
          </View>
          <DialogCloseButton onPress={() => onClose(false)} />
        </View>
        {dialog.chips?.length ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7, marginTop: 14 }}>
            {dialog.chips.map((chip, index) => <DialogChip key={`${chip.label}-${index}`} chip={chip} />)}
          </View>
        ) : null}
        {dialog.renderBody ? <View style={{ marginTop: 14 }}>{dialog.renderBody()}</View> : null}
        {dialog.metrics?.length ? (
          <View style={{ gap: 6, marginTop: 14 }}>
            {dialog.metrics.map((metric, index) => <DialogMetricRow key={`${metric.label}-${index}`} metric={metric} />)}
          </View>
        ) : null}
      </DialogScrollableContent>
      {dialog.validationFeedback}
      <View testID="dialog-actions" style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8, padding: 16 }}>
        {dialog.kind === 'confirm' ? (
          <IsleButton
            label={dialog.cancelLabel ?? t('common.cancel')}
            multiline
            onPress={() => onClose(false)}
            style={DIALOG_ACTION_LAYOUT}
          />
        ) : null}
        <IsleButton
          label={dialog.kind === 'confirm' ? dialog.confirmLabel ?? t('common.confirm') : dialog.actionLabel ?? t('dialog.ok')}
          multiline
          tone={dialogActionTone(dialog)}
          onPress={() => onClose(true)}
          style={DIALOG_ACTION_LAYOUT}
        />
      </View>
    </View>
  )
}

function MonetDialogSurface({ dialog, onClose }: { dialog: DialogState; onClose: (value: boolean) => void }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const material = colors.material.sheet
  const tone = dialogToneToken(colors, dialog.tone === 'default' || !dialog.tone ? 'info' : dialog.tone)
  return (
    <View testID="dialog-experience-monet" accessibilityRole="alert" style={{ maxHeight: '100%' }}>
      <IslePanel
        material="raised"
        elevated
        radius={colors.ui.radius.modal}
        style={{ maxHeight: '100%', backgroundColor: material.surface, borderColor: colors.material.strokeStrong }}
        contentStyle={{ maxHeight: '100%', padding: 0, backgroundColor: colors.ui.semantic.surface.base }}
      >
      <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ height: 5, flexDirection: 'row', gap: 5, paddingHorizontal: 14, paddingTop: 2 }}>
        <View style={{ flex: 1.2, height: 2, borderRadius: 2, backgroundColor: colors.primary }} />
        <View style={{ flex: 0.46, height: 2, borderRadius: 2, backgroundColor: colors.tertiary }} />
        <View style={{ flex: 0.74, height: 2, borderRadius: 2, backgroundColor: tone.foreground }} />
      </View>
      <DialogScrollableContent contentStyle={{ padding: 18, borderLeftWidth: 2, borderLeftColor: tone.foreground }}>
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}>
            <Text style={{ flex: 1, minWidth: 0, color: colors.text, fontSize: 21, lineHeight: 28, fontWeight: '700' }}>{dialog.title}</Text>
            <DialogCloseButton onPress={() => onClose(false)} compact />
          </View>
          {dialog.message ? (
            <Text style={{ color: colors.textSecondary, fontSize: 13, lineHeight: 20, marginTop: 7, fontWeight: '700' }}>{dialog.message}</Text>
          ) : null}
          {dialog.chips?.length ? (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7, marginTop: 13 }}>
              {dialog.chips.map((chip, index) => <DialogChip key={`${chip.label}-${index}`} chip={chip} />)}
            </View>
          ) : null}
          {dialog.metrics?.length ? (
            <View style={{ gap: 7, marginTop: 13 }}>
              {dialog.metrics.map((metric, index) => <DialogMetricRow key={`${metric.label}-${index}`} metric={metric} />)}
            </View>
          ) : null}
          {dialog.renderBody ? <View style={{ marginTop: 13 }}>{dialog.renderBody()}</View> : null}
      </DialogScrollableContent>
      {dialog.validationFeedback}
      <View testID="dialog-actions" style={{ padding: 14, flexDirection: 'row', flexWrap: 'wrap', gap: 9, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.material.stroke, backgroundColor: material.chrome }}>
        {dialog.kind === 'confirm' ? (
          <IsleButton label={dialog.cancelLabel ?? t('common.cancel')} multiline onPress={() => onClose(false)} style={{ ...DIALOG_ACTION_LAYOUT, flexGrow: 0.82, borderRadius: 18 }} />
        ) : null}
        <IsleButton
          label={dialog.kind === 'confirm' ? dialog.confirmLabel ?? t('common.confirm') : dialog.actionLabel ?? t('dialog.ok')}
          multiline
          tone={dialogActionTone(dialog)}
          onPress={() => onClose(true)}
          style={{ ...DIALOG_ACTION_LAYOUT, flexGrow: 1.18, borderRadius: 18 }}
        />
      </View>
      </IslePanel>
    </View>
  )
}

function MaterialDialogSurface({ dialog, onClose }: { dialog: DialogState; onClose: (value: boolean) => void }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const surface = colors.ui.semantic.surface.muted
  const actionStyle: ViewStyle = { ...DIALOG_ACTION_LAYOUT, flexBasis: 'auto', flexGrow: 0, borderRadius: 22 }
  return (
    <View
      testID="dialog-experience-material"
      accessibilityRole="alert"
      style={{ maxHeight: '100%', overflow: 'hidden', borderRadius: 28, backgroundColor: surface }}
    >
      <DialogScrollableContent contentStyle={{ paddingHorizontal: 24, paddingTop: 24, paddingBottom: 20 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <Text accessibilityRole="header" style={{ flex: 1, minWidth: 0, color: colors.text, fontSize: 20, lineHeight: 28, fontWeight: '700' }}>{dialog.title}</Text>
          <DialogCloseButton onPress={() => onClose(false)} compact />
        </View>
        {dialog.message ? (
            <Text style={{ color: colors.textSecondary, fontSize: 14, lineHeight: 21, marginTop: 9 }}>{dialog.message}</Text>
        ) : null}
        {dialog.chips?.length ? (
          <View style={{ marginTop: 16, paddingVertical: 10, gap: 7, borderTopWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.material.stroke }}>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7 }}>
              {dialog.chips.map((chip, index) => <DialogChip key={`${chip.label}-${index}`} chip={chip} />)}
            </View>
          </View>
        ) : null}
        {dialog.metrics?.length ? (
          <View style={{ gap: 8, marginTop: 16 }}>
            {dialog.metrics.map((metric, index) => <DialogMetricRow key={`${metric.label}-${index}`} metric={metric} />)}
          </View>
        ) : null}
        {dialog.renderBody ? <View style={{ marginTop: 16 }}>{dialog.renderBody()}</View> : null}
      </DialogScrollableContent>
      {dialog.validationFeedback}
      <View testID="dialog-actions" style={{ paddingHorizontal: 24, paddingBottom: 20, flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8, backgroundColor: surface }}>
        {dialog.kind === 'confirm' ? (
          <IsleButton
            testID="dialog-cancel-action"
            label={dialog.cancelLabel ?? t('common.cancel')}
            multiline
            onPress={() => onClose(false)}
            style={{ ...actionStyle, backgroundColor: 'transparent', borderWidth: 0 }}
            textStyle={{ color: colors.primary }}
          />
        ) : null}
        <IsleButton
          testID="dialog-confirm-action"
          label={dialog.kind === 'confirm' ? dialog.confirmLabel ?? t('common.confirm') : dialog.actionLabel ?? t('dialog.ok')}
          multiline
          tone={dialogActionTone(dialog)}
          onPress={() => onClose(true)}
          style={actionStyle}
        />
      </View>
    </View>
  )
}

function LiquidGlassDialogSurface({ dialog, onClose }: { dialog: DialogState; onClose: (value: boolean) => void }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const tone = dialogToneToken(colors, dialog.tone === 'default' || !dialog.tone ? 'info' : dialog.tone)
  return (
    <View testID="dialog-experience-liquid-glass" accessibilityRole="alert" style={{ maxHeight: '100%' }}>
      <IslePanel
        material="chrome"
        blur
        elevated
        radius={28}
        style={{ maxHeight: '100%', borderColor: colors.ui.semantic.chrome.border }}
        contentStyle={{ maxHeight: '100%', padding: 0 }}
      >
        <DialogScrollableContent contentStyle={{ paddingHorizontal: 20, paddingTop: 20, paddingBottom: 16 }}>
          <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={{ color: colors.text, fontSize: 21, lineHeight: 28, fontWeight: '700' }}>{dialog.title}</Text>
              {dialog.message ? <Text style={{ color: colors.textSecondary, fontSize: 13, lineHeight: 20, marginTop: 7 }}>{dialog.message}</Text> : null}
            </View>
            <DialogCloseButton onPress={() => onClose(false)} />
          </View>
          {dialog.chips?.length ? (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 7, marginTop: 15 }}>
              {dialog.chips.map((chip, index) => <DialogChip key={`${chip.label}-${index}`} chip={chip} />)}
            </View>
          ) : null}
          {dialog.renderBody ? <View style={{ marginTop: 15 }}>{dialog.renderBody()}</View> : null}
          {dialog.metrics?.length ? (
            <View style={{ gap: 8, marginTop: 15 }}>
              {dialog.metrics.map((metric, index) => <DialogMetricRow key={`${metric.label}-${index}`} metric={metric} />)}
            </View>
          ) : null}
        </DialogScrollableContent>
        {dialog.validationFeedback}
        <View testID="dialog-actions" style={{ padding: 12, flexDirection: 'row', flexWrap: 'wrap', gap: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.ui.semantic.chrome.border }}>
          {dialog.kind === 'confirm' ? <IsleButton label={dialog.cancelLabel ?? t('common.cancel')} multiline onPress={() => onClose(false)} style={{ ...DIALOG_ACTION_LAYOUT, borderRadius: 22 }} /> : null}
          <IsleButton label={dialog.kind === 'confirm' ? dialog.confirmLabel ?? t('common.confirm') : dialog.actionLabel ?? t('dialog.ok')} multiline tone={dialogActionTone(dialog)} onPress={() => onClose(true)} style={{ ...DIALOG_ACTION_LAYOUT, borderRadius: 22 }} />
        </View>
      </IslePanel>
    </View>
  )
}

function DialogScrollableContent({ children, contentStyle }: { children: ReactNode; contentStyle: StyleProp<ViewStyle> }) {
  return (
    <ScrollView
      bounces={false}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      style={{ flexShrink: 1 }}
      contentContainerStyle={contentStyle}
    >
      {children}
    </ScrollView>
  )
}

function DialogCloseButton({ onPress, compact = false }: { onPress: () => void; compact?: boolean }) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  return (
    <IslePressable
      testID="dialog-close-action"
      accessibilityRole="button"
      accessibilityLabel={t('dialog.close')}
      onPress={onPress}
      style={{ width: 44, minHeight: 44, flexShrink: 0, alignItems: 'center', justifyContent: 'center', borderRadius: 22, backgroundColor: 'transparent' }}
    >
      <AppIcon name="close" color={colors.textTertiary} size={compact ? 18 : 20} strokeWidth={appIconStroke.strong} />
    </IslePressable>
  )
}

function dialogActionTone(dialog: DialogState): 'danger' | 'amber' | 'primary' {
  return dialog.tone === 'danger' ? 'danger' : dialog.tone === 'amber' ? 'amber' : 'primary'
}

function ToneBadge({ tone, small = false }: { tone: DialogTone; small?: boolean }) {
  const { colors } = useAppTheme()
  const size = small ? 28 : 42
  const toneToken = dialogToneToken(colors, tone === 'default' ? 'info' : tone)
  const borderWidth = dialogBorderWidth(colors)
  return (
    <View style={{
      width: size,
      height: size,
      borderRadius: size / 2,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: toneToken.background,
      borderWidth,
      borderColor: toneToken.border,
      shadowColor: colors.shadowTint,
      shadowOpacity: 0,
      shadowRadius: 0,
      shadowOffset: { width: 0, height: 0 },
      elevation: 0,
    }}>
      {tone === 'danger'
        ? <AppIcon name="warning" color={toneToken.foreground} size={small ? 15 : 21} strokeWidth={appIconStroke.strong} />
        : tone === 'mint'
          ? <AppIcon name="check" color={toneToken.foreground} size={small ? 15 : 21} strokeWidth={appIconStroke.bold} />
          : <AppIcon name="info" color={toneToken.foreground} size={small ? 15 : 21} strokeWidth={appIconStroke.strong} />}
    </View>
  )
}

function DialogChip({ chip }: { chip: IsleDialogChip }) {
  const { colors } = useAppTheme()
  const tone = chip.tone ?? 'default'
  const toneToken = dialogToneToken(colors, tone)
  const isLiquidGlass = colors.ui.liquidGlass
  const backgroundColor = tone === 'default' && isLiquidGlass ? colors.ui.actionBar.itemBackground : toneToken.background
  const borderColor = tone === 'default' && isLiquidGlass ? colors.ui.actionBar.itemBorder : toneToken.border
  const foreground = tone === 'default' && isLiquidGlass ? colors.textSecondary : toneToken.foreground
  const borderWidth = dialogBorderWidth(colors)
  return (
    <View style={{
      minHeight: 30,
      borderRadius: colors.ui.radius.chip,
      paddingHorizontal: 11,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor,
      borderWidth,
      borderColor,
    }}>
      <Text numberOfLines={1} style={{ color: foreground, fontSize: 11, fontWeight: '800' }}>{chip.label}</Text>
    </View>
  )
}

function DialogMetricRow({ metric }: { metric: IsleDialogMetric }) {
  const { colors } = useAppTheme()
  const backgroundColor = colors.ui.liquidGlass ? colors.ui.semantic.surface.overlay : colors.ui.semantic.surface.base
  const borderWidth = dialogBorderWidth(colors)
  return (
    <View style={{
      borderRadius: Math.min(colors.ui.radius.card, 8),
      padding: 11,
      backgroundColor,
      borderWidth,
      borderColor: colors.ui.semantic.chrome.border,
    }}>
      <Text style={{ color: colors.text, fontSize: 12, fontWeight: '800' }}>{metric.label}</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 5 }}>
        {metric.before ? <Text numberOfLines={1} style={{ color: colors.textTertiary, fontSize: 11, fontWeight: '800', flex: 1, minWidth: 0 }}>{metric.before}</Text> : null}
        {metric.after ? <Text style={{ color: colors.ui.icon.accentForeground, fontSize: 12, fontWeight: '800' }}>→</Text> : null}
        {metric.after ? <Text numberOfLines={1} style={{ color: colors.textSecondary, fontSize: 11, fontWeight: '700', flex: 1, minWidth: 0 }}>{metric.after}</Text> : null}
      </View>
    </View>
  )
}

function dialogToneToken(colors: ReturnType<typeof useAppTheme>['colors'], tone: DialogTone | 'info') {
  if (tone === 'mint' || tone === 'success') return colors.ui.tone.success
  if (tone === 'amber' || tone === 'warning') return colors.ui.tone.warning
  if (tone === 'danger' || tone === 'error') return colors.ui.tone.danger
  if (tone === 'info') return colors.ui.tone.info
  return colors.ui.tone.neutral
}
