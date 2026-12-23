import { useContext, type ReactNode, type Ref } from 'react'
import { Platform, StyleSheet, View, useWindowDimensions, type StyleProp, type TextInputProps, type ViewStyle } from 'react-native'
import { AppFontContext, Text, type TextInput } from '@/components/ui/AppText'
import { AnimatePresence, MotiView } from 'moti'
import { useTranslation } from 'react-i18next'
import { AppIcon } from '@/components/ui/AppIcon'
import { useAppTheme } from '@/hooks/useAppTheme'
import { useThemeMotion } from '@/hooks/useThemeMotion'
import { resolveThemeComponentExpression } from '@/theme/themeExpression'
import { PressableScale } from '@/components/ui/PressableScale'
import { IslePanel, type IsleMaterial } from './Panel'
import { IsleButton, IsleInput, IsleSwitch as IsleStyledSwitch, type IsleButtonIcon } from './IsleKit'
import { switchKeyboardProps } from './switchKeyboard'
import { GlassSurface } from './GlassSurface'
import { PageFeedbackIndicator } from '@/components/ui/PageFeedback'
export type IsleTone = 'default' | 'mint' | 'amber' | 'danger' | 'sky' | 'ink'
export type IsleSize = 'sm' | 'md' | 'lg'

export function IsleIconButton({
  label,
  children,
  onPress,
  hitSlop,
  tone = 'default',
  disabled = false,
  size = 'md',
  style,
}: {
  label: string
  children: IsleButtonIcon
  onPress?: () => void
  hitSlop?: Parameters<typeof PressableScale>[0]['hitSlop']
  tone?: IsleTone
  disabled?: boolean
  size?: IsleSize
  style?: StyleProp<ViewStyle>
}) {
  const { colors, canonicalThemeId } = useAppTheme()
  const iconButtonExpression = resolveThemeComponentExpression(canonicalThemeId, 'iconButton')
  const dimension = size === 'lg' ? 50 : 44
  const radius = iconButtonExpression.shape === 'angular'
    ? 2
    : iconButtonExpression.shape === 'soft'
      ? Math.round(dimension * 0.38)
      : dimension / 2
  const defaultSurface = iconButtonExpression.surface === 'boundary'
    ? 'transparent'
    : iconButtonExpression.surface === 'atmosphere'
      ? colors.ui.semantic.surface.base
      : iconButtonExpression.surface === 'tonal'
        ? colors.ui.semantic.surface.muted
        : colors.ui.semantic.chrome.background
  const defaultBorder = iconButtonExpression.surface === 'atmosphere'
    ? colors.ui.control.focus
    : iconButtonExpression.surface === 'lens'
      ? colors.ui.actionBar.itemBorder
      : colors.ui.semantic.chrome.border
  const borderWidth = iconButtonExpression.border === 'none'
    ? 0
    : iconButtonExpression.border === 'outline' || iconButtonExpression.border === 'edge-highlight'
      ? 1
      : StyleSheet.hairlineWidth
  const elevated = iconButtonExpression.elevation !== 'none'
  const webLensStyle = tone === 'default' && iconButtonExpression.surface === 'lens' && Platform.OS === 'web'
    ? ({ backdropFilter: 'blur(10px) saturate(1.06)', WebkitBackdropFilter: 'blur(10px) saturate(1.06)' } as unknown as ViewStyle)
    : undefined
  if (canonicalThemeId === 'liquid-glass' && tone === 'default') {
    return (
      <PressableScale
        haptic
        interactionProfile="fluid"
        accessibilityRole="button"
        accessibilityLabel={label}
        disabled={disabled}
        onPress={onPress}
        hitSlop={hitSlop}
        testID={`theme-icon-button-${canonicalThemeId}-${size}`}
        style={[{ width: dimension, height: dimension, minHeight: dimension, borderRadius: radius }, style]}
      >
        <GlassSurface colors={colors} variant="navigation" borderRadius={radius} style={{ flex: 1, alignSelf: 'stretch', alignItems: 'center', justifyContent: 'center' }}>
          {/* Inline SVGs otherwise paint underneath the positioned Web blur. */}
          <View testID="glass-icon-content" pointerEvents="none" style={{ position: 'relative', zIndex: 1 }}>
            {typeof children === 'function' ? children(disabled ? colors.ui.control.disabledForeground : colors.text) : children}
          </View>
        </GlassSurface>
      </PressableScale>
    )
  }
  return (
    <IsleButton
      type={tone === 'ink' || tone === 'mint' || tone === 'amber' ? 'primary' : 'default'}
      danger={tone === 'danger'}
      disabled={disabled}
      onPress={onPress}
      hitSlop={hitSlop}
      label={label}
      icon={children}
      testID={`theme-icon-button-${canonicalThemeId}-${size}`}
      style={[
        {
          width: dimension,
          height: dimension,
          borderRadius: radius,
          minHeight: dimension,
          paddingHorizontal: 0,
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
          backgroundColor: tone === 'default'
            ? disabled
              ? colors.ui.control.disabledBackground
              : defaultSurface
            : undefined,
          borderWidth: tone === 'default' ? borderWidth : undefined,
          borderColor: tone === 'default'
            ? disabled
              ? colors.ui.control.disabledBorder
              : defaultBorder
            : undefined,
          shadowColor: colors.shadowTint,
          shadowOpacity: tone === 'default' && elevated ? (iconButtonExpression.elevation === 'layered' ? 0.08 : 0.03) : 0,
          shadowRadius: iconButtonExpression.elevation === 'layered' ? 9 : elevated ? 5 : 0,
          shadowOffset: { width: 0, height: elevated ? 2 : 0 },
          elevation: tone === 'default' && iconButtonExpression.elevation === 'layered' ? 1 : 0,
        },
        webLensStyle,
        style,
      ]}
      textStyle={{ display: 'none' }}
    />
  )
}

export function IsleSection({
  title,
  subtitle,
  children,
  action,
  material,
  elevated = false,
  style,
  contentStyle,
}: {
  title?: string
  subtitle?: string
  children: ReactNode
  action?: ReactNode
  material?: IsleMaterial
  elevated?: boolean
  style?: StyleProp<ViewStyle>
  contentStyle?: StyleProp<ViewStyle>
}) {
  const { colors } = useAppTheme()
  const resolvedMaterial = material ?? 'transparent'
  const sectionPadding = resolvedMaterial === 'transparent' ? 0 : 10
  return (
    <IslePanel material={resolvedMaterial} elevated={elevated} radius={Math.min(colors.ui.radius.panel, 8)} style={style} contentStyle={[{ padding: sectionPadding }, contentStyle]}>
      {title || subtitle || action ? (
        <View style={{ flexDirection: 'row', alignItems: subtitle ? 'flex-start' : 'center', gap: 10, marginBottom: children ? 10 : 0 }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            {title ? <Text style={{ color: colors.text, fontSize: 15, lineHeight: 20, fontWeight: '700', includeFontPadding: false, textAlignVertical: 'center' }}>{title}</Text> : null}
            {subtitle ? (
              <Text numberOfLines={2} style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 17, marginTop: title ? 3 : 0, fontWeight: '500', includeFontPadding: false }}>
                {subtitle}
              </Text>
            ) : null}
          </View>
          {action}
        </View>
      ) : null}
      {children}
    </IslePanel>
  )
}

export function IsleField({
  label,
  labelAccessory,
  note,
  inputRef,
  status,
  inputProps,
  style,
}: {
  label: string
  labelAccessory?: ReactNode
  note?: string
  inputRef?: Ref<TextInput | null>
  status?: 'error' | 'warning'
  inputProps: TextInputProps
  style?: StyleProp<ViewStyle>
}) {
  const { colors } = useAppTheme()
  return (
    <View style={style}>
      {labelAccessory ? <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 20, marginBottom: 6 }}>
        <Text style={{ ...colors.design?.semantic.typography.label, flex: 1, minWidth: 0, color: colors.textSecondary }}>{label}</Text>
        {labelAccessory}
      </View> : null}
      <IsleInput
        label={labelAccessory ? undefined : label}
        inputRef={inputRef}
        status={status}
        accessibilityLabel={inputProps.accessibilityLabel ?? label}
        {...inputProps}
        size="middle"
        inputStyle={inputProps.style}
      />
      {note ? <Text style={{ ...colors.design?.semantic.typography.body, color: colors.textSecondary, marginTop: 6, includeFontPadding: false }}>{note}</Text> : null}
    </View>
  )
}

export function IsleToggle({
  title,
  description,
  active,
  icon,
  onPress,
  disabled = false,
}: {
  title: string
  description?: string
  active: boolean
  icon?: ReactNode | ((foreground: string) => ReactNode)
  onPress: () => void
  disabled?: boolean
}) {
  const { colors } = useAppTheme()
  const accentMotion = useThemeMotion('accent')
  const playful = colors.ui.monet && colors.ui.ornamented
  const family = colors.design?.family ?? 'minimal'
  const switchExpression = resolveThemeComponentExpression(family, 'switch')
  const toggleSurface = disabled
    ? colors.ui.control.disabledBackground
    : active
    ? colors.ui.liquidGlass
      ? colors.ui.semantic.chrome.background
      : colors.design?.semantic.color.surfaceContainer ?? colors.ui.semantic.surface.muted
    : colors.ui.liquidGlass || playful
      ? colors.ui.actionBar.itemBackground
      : 'transparent'
  const toggleBorder = disabled
    ? colors.ui.control.disabledBorder
    : active
    ? colors.ui.control.primaryBorder
    : colors.ui.liquidGlass || playful
      ? colors.ui.actionBar.itemBorder
      : 'transparent'
  const toggleShadowOpacity = active
    ? playful
      ? colors.ui.card.shadowOpacity
      : 0
    : 0
  const iconForeground = disabled ? colors.ui.control.disabledForeground : active ? colors.ui.control.primaryForeground : colors.ui.icon.accentForeground
  const iconNode = typeof icon === 'function' ? icon(iconForeground) : icon
  const iconBackground = disabled
    ? colors.ui.control.disabledBackground
    : active
    ? colors.ui.control.primaryBackground
    : colors.ui.liquidGlass
      ? colors.ui.actionBar.itemActiveBackground
      : colors.ui.icon.accentBackground
  return (
    <PressableScale
      haptic
      onPress={onPress}
      disabled={disabled}
      disabledOpacity={colors.ui.control.disabledOpacity}
      interactionProfile={switchExpression.motion}
      {...switchKeyboardProps(onPress, disabled)}
      accessibilityRole="switch"
      accessibilityLabel={description ? `${title}. ${description}` : title}
      accessibilityState={{ checked: active, disabled }}
      style={{
         borderRadius: family === 'liquid-glass' ? colors.ui.radius.panel : (colors.design?.semantic.radius.small ?? colors.ui.radius.controlSmall),
      }}
      >
      <MotiView
        animate={{
          backgroundColor: toggleSurface,
          borderColor: toggleBorder,
          translateY: 0,
        }}
        transition={accentMotion.transition}
        style={{
          minHeight: 56,
           borderRadius: family === 'liquid-glass' ? colors.ui.radius.panel : (colors.design?.semantic.radius.small ?? colors.ui.radius.controlSmall),
          paddingHorizontal: family === 'minimal' ? 4 : 10,
          paddingVertical: 8,
          justifyContent: 'center',
          borderWidth: active && (playful || family === 'liquid-glass') ? 1 : 0,
          borderBottomWidth: family === 'minimal' && !active ? StyleSheet.hairlineWidth : undefined,
          shadowColor: active ? colors.ui.control.shadow : colors.shadowTint,
          shadowOpacity: 0,
          shadowRadius: 0,
          shadowOffset: { width: 0, height: 0 },
          elevation: 0,
        }}
      >
        <View style={{ minHeight: 38, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          {iconNode ? (
            <MotiView
              animate={{ backgroundColor: iconBackground, rotate: '0deg' }}
              transition={accentMotion.transition}
              style={{ width: 32, height: 32, borderRadius: family === 'minimal' ? 2 : Math.min(colors.ui.radius.controlLarge, 10), alignItems: 'center', justifyContent: 'center' }}
            >
              {iconNode}
            </MotiView>
          ) : null}
          <View style={{ flex: 1, minWidth: 0, minHeight: description ? 38 : 40, justifyContent: 'center' }}>
          <Text style={{ ...colors.design?.semantic.typography.label, color: disabled ? colors.ui.control.disabledForeground : colors.text, includeFontPadding: false, textAlignVertical: 'center' }}>{title}</Text>
            {description ? <Text style={{ ...colors.design?.semantic.typography.body, color: disabled ? colors.ui.control.disabledForeground : colors.textSecondary, marginTop: 3, includeFontPadding: false, textAlignVertical: 'center' }}>{description}</Text> : null}
          </View>
          <View accessible={false} pointerEvents="none" style={{ height: 44, justifyContent: 'center' }}>
            <IsleSwitch active={active} disabled={disabled} />
          </View>
        </View>
      </MotiView>
    </PressableScale>
  )
}

export function IsleSwitch({ active, onChange, disabled = false }: { active: boolean; onChange?: () => void; disabled?: boolean }) {
  return <IsleStyledSwitch checked={active} disabled={disabled} decorative={!onChange}
    onChange={onChange ? () => onChange() : undefined} />
}

export function IsleListItem({
  title,
  description,
  leading,
  trailing,
  onPress,
  danger = false,
  style,
}: {
  title: string
  description?: string
  leading?: ReactNode
  trailing?: ReactNode
  onPress?: () => void
  danger?: boolean
  style?: StyleProp<ViewStyle>
}) {
  const { colors } = useAppTheme()
  const { width } = useWindowDimensions()
  const compact = width < 430
  const stackTrailing = compact && !!trailing
  const family = colors.design?.family ?? 'minimal'
  const borderWidth = colors.ui.monet ? 1 : StyleSheet.hairlineWidth
  const itemBackground = danger
    ? colors.ui.tone.danger.background
    : colors.ui.monet
      ? colors.ui.semantic.surface.base
      : colors.ui.liquidGlass
        ? colors.ui.actionBar.itemBackground
        : colors.ui.semantic.surface.base
  const listBackground = family === 'minimal' || family === 'monet' ? 'transparent' : itemBackground
  const itemBorderColor = danger
    ? colors.ui.tone.danger.border
    : colors.ui.liquidGlass
      ? colors.ui.actionBar.itemBorder
      : colors.ui.semantic.chrome.border
  const itemShadowOpacity = 0
  const content = (
    <View style={{ minHeight: 44, flexDirection: stackTrailing ? 'column' : 'row', alignItems: stackTrailing ? 'stretch' : 'center', gap: stackTrailing ? 10 : 12 }}>
      <View style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 12, flex: stackTrailing ? undefined : 1, minWidth: 0 }}>
        {leading ? <View style={{ flexShrink: 0, maxWidth: compact ? '42%' : undefined }}>{leading}</View> : null}
        <View style={{ flex: 1, minWidth: 0, minHeight: description ? 40 : 44, justifyContent: 'center' }}>
        <Text numberOfLines={1} style={{ ...colors.design?.semantic.typography.label, color: danger ? colors.ui.tone.danger.foreground : colors.text, includeFontPadding: false, textAlignVertical: 'center' }}>{title}</Text>
          {description ? <Text numberOfLines={compact ? 3 : 2} style={{ ...colors.design?.semantic.typography.body, color: colors.textSecondary, marginTop: 3, includeFontPadding: false, textAlignVertical: 'center' }}>{description}</Text> : null}
        </View>
      </View>
      {trailing ? (
        <View style={stackTrailing ? { alignSelf: 'stretch', minWidth: 0 } : { flexShrink: 0 }}>
          {trailing}
        </View>
      ) : null}
    </View>
  )

  if (onPress) {
    return (
      <PressableScale
        haptic
        onPress={onPress}
        interactionProfile={resolveThemeComponentExpression(family, 'button').motion}
        accessibilityLabel={description ? `${title}. ${description}` : title}
        style={[
          {
            minHeight: 52,
            borderRadius: family === 'liquid-glass' ? colors.ui.radius.card : family === 'monet' ? (colors.design?.semantic.radius.small ?? colors.ui.radius.controlSmall) : 0,
            paddingHorizontal: family === 'minimal' ? 4 : 10,
            paddingVertical: 8,
            justifyContent: 'center',
            backgroundColor: listBackground,
            borderWidth: danger ? borderWidth : 0,
            borderBottomWidth: danger ? 0 : family === 'liquid-glass' ? 0 : StyleSheet.hairlineWidth,
            borderColor: itemBorderColor,
            shadowColor: danger ? colors.ui.tone.danger.foreground : colors.shadowTint,
            shadowOpacity: itemShadowOpacity,
            shadowRadius: 0,
            shadowOffset: { width: 0, height: 0 },
            elevation: 0,
          },
          style,
        ]}
      >
        {content}
      </PressableScale>
    )
  }

  return (
    <View
      style={[
        {
          minHeight: 52,
          borderRadius: family === 'liquid-glass' ? colors.ui.radius.card : family === 'monet' ? (colors.design?.semantic.radius.small ?? colors.ui.radius.controlSmall) : 0,
          paddingHorizontal: family === 'minimal' ? 4 : 10,
          paddingVertical: 8,
          justifyContent: 'center',
          backgroundColor: listBackground,
          borderWidth: danger ? borderWidth : 0,
          borderBottomWidth: danger ? 0 : family === 'liquid-glass' ? 0 : StyleSheet.hairlineWidth,
          borderColor: itemBorderColor,
          shadowColor: danger ? colors.ui.tone.danger.foreground : colors.shadowTint,
          shadowOpacity: itemShadowOpacity,
          shadowRadius: 0,
          shadowOffset: { width: 0, height: 0 },
          elevation: 0,
        },
        style,
      ]}
    >
      {content}
    </View>
  )
}

export function IsleHeader({
  title,
  subtitle,
  leading,
  trailing,
  collapsed = false,
  material = 'transparent',
  elevated = false,
}: {
  title: string
  subtitle?: string
  leading?: ReactNode
  trailing?: ReactNode
  collapsed?: boolean
  material?: IsleMaterial
  elevated?: boolean
}) {
  const { colors } = useAppTheme()
  const { width, fontScale } = useWindowDimensions()
  const typography = colors.design!.semantic.typography
  const titleWidth = Math.min(136 * fontScale, Math.max(0, width - 84))
  return (
    <IslePanel material={material} elevated={elevated} radius={colors.ui.radius.panel} contentStyle={{ paddingHorizontal: 2, paddingVertical: collapsed ? 6 : 8 }}>
      <View testID="isle-header-layout" style={{ minHeight: 44, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
        {leading}
        <View style={{ flex: 1, flexBasis: titleWidth, minWidth: titleWidth }}>
          <Text testID="isle-header-title" accessibilityRole="header" style={[typography.title, { color: colors.text, includeFontPadding: false, textAlignVertical: 'center' }]}>
            {title}
          </Text>
          {subtitle ? <Text style={[typography.caption, { color: colors.textSecondary, marginTop: 2, includeFontPadding: false }]}>{subtitle}</Text> : null}
        </View>
        <View style={{ minWidth: 0, maxWidth: '100%', marginLeft: 'auto', flexShrink: 1, flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', alignItems: 'center', gap: 8 }}>
          <PageFeedbackIndicator />
          {trailing}
        </View>
      </View>
    </IslePanel>
  )
}

export function IsleSheet({
  children,
  style,
  contentStyle,
}: {
  children: ReactNode
  style?: StyleProp<ViewStyle>
  contentStyle?: StyleProp<ViewStyle>
}) {
  const overlayMotion = useThemeMotion('overlay', { readable: true })
  const { colors, canonicalThemeId } = useAppTheme()
  const sheetMaterial = colors.material.sheet
  const sheetExpression = resolveThemeComponentExpression(canonicalThemeId, 'bottomSheet')
  const fullMotion = overlayMotion.intensity === 'full'
  const enterFrame = sheetExpression.motion === 'organic'
    ? { opacity: 0, translateY: 18, scale: 0.99 }
    : sheetExpression.motion === 'material'
      ? { opacity: 0, translateY: 24, scale: 0.98 }
      : sheetExpression.motion === 'fluid'
        ? { opacity: 0, translateY: 18, scale: 0.96 }
        : { opacity: 0, translateY: 5, scale: 1 }
  const panelRadius = sheetExpression.shape === 'capsule'
    ? colors.ui.radius.panel
    : sheetExpression.shape === 'material'
      ? Math.min(colors.ui.radius.panel, 28)
      : sheetExpression.shape === 'soft'
        ? Math.min(colors.ui.radius.panel, 22)
        : Math.min(colors.ui.radius.panel, 6)
  const panelMaterial: IsleMaterial = sheetExpression.surface === 'lens'
    ? 'glass'
    : sheetExpression.surface === 'tonal'
      ? 'raised'
      : 'chrome'
  const panelBackground = sheetExpression.surface === 'lens'
    ? colors.ui.semantic.surface.overlay
    : sheetExpression.surface === 'tonal'
      ? colors.ui.semantic.surface.raised
      : sheetExpression.surface === 'atmosphere'
        ? colors.ui.semantic.surface.base
        : colors.ui.semantic.chrome.background
  return (
    <MotiView
      testID={`theme-bottom-sheet-${canonicalThemeId}`}
      from={fullMotion ? { ...enterFrame, opacity: overlayMotion.from.opacity } : overlayMotion.from}
      animate={overlayMotion.animate}
      transition={overlayMotion.transition}
      style={style}
    >
      <IslePanel
        material={panelMaterial}
        blur={sheetExpression.surface === 'lens'}
        elevated
        radius={panelRadius}
        style={{
          backgroundColor: panelBackground,
          borderColor: sheetExpression.border === 'edge-highlight' ? colors.ui.control.focus : sheetMaterial.border,
          borderTopWidth: sheetExpression.border === 'divider' ? 1 : StyleSheet.hairlineWidth,
        }}
        contentStyle={[{ padding: 12, backgroundColor: sheetExpression.surface === 'lens' ? 'transparent' : sheetMaterial.body }, contentStyle]}
      >
        {sheetExpression.motion === 'precision' ? (
          <View pointerEvents="none" style={{ height: 1, marginHorizontal: -12, marginTop: -12, marginBottom: 10, backgroundColor: colors.ui.semantic.chrome.border }} />
        ) : sheetExpression.motion === 'organic' ? (
          <View pointerEvents="none" style={{ alignSelf: 'center', width: 78, height: 4, marginTop: -7, marginBottom: 10, borderRadius: 4, backgroundColor: colors.ui.control.focus, opacity: 0.24 }} />
        ) : sheetExpression.motion === 'material' ? (
          <View pointerEvents="none" style={{ alignSelf: 'center', width: 32, height: 4, marginTop: -4, marginBottom: 10, borderRadius: 4, backgroundColor: colors.textTertiary, opacity: 0.48 }} />
        ) : (
          <View pointerEvents="none" style={{ alignSelf: 'center', width: 96, height: 1, marginTop: -8, marginBottom: 10, borderRadius: 1, backgroundColor: colors.ui.semantic.content.inverse, opacity: 0.62 }} />
        )}
        {children}
      </IslePanel>
    </MotiView>
  )
}

export function IsleDisclosure({
  title,
  summary,
  expanded,
  onPress,
  danger = false,
}: {
  title: string
  summary?: string
  expanded: boolean
  onPress: () => void
  danger?: boolean
}) {
  const { colors } = useAppTheme()
  const fontFamily = useContext(AppFontContext)
  const accentMotion = useThemeMotion('accent')
  const summaryMotion = useThemeMotion('section', { readable: true })
  const { t } = useTranslation()
  const playful = colors.ui.monet && colors.ui.ornamented
  const collapsedBackground = danger
    ? colors.ui.tone.danger.background
    : colors.ui.liquidGlass || playful
      ? colors.ui.actionBar.itemBackground
      : 'transparent'
  const expandedBackground = danger
    ? colors.ui.tone.danger.background
    : colors.ui.liquidGlass
      ? colors.ui.semantic.chrome.background
      : colors.design?.semantic.color.surfaceContainer ?? colors.ui.semantic.surface.muted
  const collapsedBorderColor = danger
    ? colors.ui.tone.danger.border
    : colors.ui.liquidGlass || playful
      ? colors.ui.actionBar.itemBorder
      : 'transparent'
  return (
    <PressableScale
      haptic
      onPress={onPress}
      interactionProfile={resolveThemeComponentExpression(colors.design?.family ?? 'minimal', 'button').motion}
      accessibilityLabel={`${expanded ? t('common.collapse') : t('common.expand')}${title}`}
      accessibilityState={{ expanded }}
      style={{
        borderRadius: Math.min(colors.ui.radius.panel, 8),
      }}
    >
      <MotiView
        animate={{
          backgroundColor: expanded ? expandedBackground : collapsedBackground,
          borderColor: danger ? colors.ui.tone.danger.border : expanded ? colors.ui.section.divider : collapsedBorderColor,
        }}
        transition={accentMotion.transition}
        style={{
          minHeight: 48,
          borderRadius: Math.min(colors.ui.radius.panel, 8),
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderWidth: playful ? 1 : StyleSheet.hairlineWidth,
          borderStyle: danger || !playful ? 'solid' : 'dashed',
        }}
      >
      <View style={{ minHeight: 30, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        <View style={{ flex: 1, minWidth: 0, minHeight: summary && !expanded ? 32 : 28, justifyContent: 'center' }}>
          <Text numberOfLines={1} style={[colors.design?.semantic.typography.label, { fontFamily, color: danger ? colors.ui.tone.danger.foreground : colors.text, includeFontPadding: false, textAlignVertical: 'center' }]}>{title}</Text>
          {summary && !expanded ? <Text numberOfLines={1} style={[colors.design?.semantic.typography.caption, { fontFamily, color: colors.textTertiary, marginTop: 2, includeFontPadding: false, textAlignVertical: 'center' }]}>{summary}</Text> : null}
        </View>
        <MotiView animate={{ rotate: expanded ? '180deg' : '0deg' }} transition={accentMotion.intensity === 'full' ? accentMotion.transition : { type: 'timing', duration: 1 }}>
          <AppIcon name="collapse" color={danger ? colors.ui.tone.danger.foreground : colors.textTertiary} size={19} />
        </MotiView>
      </View>
      <AnimatePresence>
        {expanded && summary ? (
          <MotiView
            key="isle-disclosure-summary"
            from={summaryMotion.from}
            animate={summaryMotion.animate}
            exit={summaryMotion.exit}
            transition={summaryMotion.transition}
          >
            <Text style={[colors.design?.semantic.typography.body, { fontFamily, color: colors.textSecondary, marginTop: 8, includeFontPadding: false, textAlignVertical: 'center' }]}>{summary}</Text>
          </MotiView>
        ) : null}
      </AnimatePresence>
      </MotiView>
    </PressableScale>
  )
}

function toneBackground(tone: IsleTone, colors: ReturnType<typeof useAppTheme>['colors']) {
  switch (tone) {
    case 'mint':
      return colors.ui.tone.success.background
    case 'amber':
      return colors.ui.tone.warning.background
    case 'danger':
      return colors.ui.tone.danger.background
    case 'sky':
      return colors.ui.tone.info.background
    case 'ink':
      return colors.ui.tone.ink.background
    case 'default':
    default:
      return colors.ui.tone.neutral.background
  }
}
