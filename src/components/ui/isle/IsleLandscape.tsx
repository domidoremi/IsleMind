import { useId } from 'react'
import { View, type StyleProp, type ViewStyle } from 'react-native'
import Svg, { Circle, Defs, Ellipse, G, LinearGradient, Path, RadialGradient, Rect, Stop } from 'react-native-svg'
import type { AppPalette } from '@/theme/colors'

/** Static, theme-owned artwork. It never owns input, navigation, or work state. */
export function IsleLandscape({ colors, style, testID = 'isle-landscape' }: {
  colors: AppPalette
  style?: StyleProp<ViewStyle>
  testID?: string
}) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const family = colors.design?.family ?? 'minimal'
  const accent = colors.ui.icon.accentForeground
  const soft = colors.ui.icon.accentBackground
  const paper = colors.ui.semantic.surface.base
  const warm = colors.design?.reference.warm ?? colors.tertiary
  const secondary = colors.design?.reference.tertiary ?? colors.tertiary
  return <View testID={testID} pointerEvents="none" accessible={false} accessibilityElementsHidden
    importantForAccessibility="no-hide-descendants" style={[{ width: '100%', aspectRatio: 400 / 180, overflow: 'hidden' }, style]}>
    <Svg width="100%" height="100%" viewBox="0 0 400 180" preserveAspectRatio="xMidYMid meet">
      {family === 'minimal' ? <G fill="none" stroke={accent} strokeWidth={1}>
        <Path d="M18 148c52-13 58-88 111-88s57 83 106 83 63-56 144-35" />
        <Path d="M18 160c53-11 63-74 111-74s62 69 106 69 66-43 144-26" opacity={0.4} />
        <Path d="M18 172c66-8 75-60 112-60s60 55 105 55 79-28 144-17" opacity={0.2} />
        <Circle cx={298} cy={55} r={27} />
        <Circle cx={130} cy={60} r={3} fill={accent} stroke="none" />
        <Path d="M19 30h70m-70 6h32M298 18v-8m0 90v-8M261 55h-8m90 0h-8" opacity={0.25} />
      </G> : null}
      {family === 'monet' ? <>
        <Defs>
          <RadialGradient id={id + '-pigment'}><Stop offset="0%" stopColor={accent} stopOpacity={0.45} /><Stop offset="100%" stopColor={accent} stopOpacity={0} /></RadialGradient>
          <RadialGradient id={id + '-warm'}><Stop offset="0%" stopColor={warm} stopOpacity={0.6} /><Stop offset="100%" stopColor={warm} stopOpacity={0} /></RadialGradient>
          <RadialGradient id={id + '-leaf'}><Stop offset="0%" stopColor={secondary} stopOpacity={0.45} /><Stop offset="100%" stopColor={secondary} stopOpacity={0} /></RadialGradient>
        </Defs>
        <Ellipse cx={125} cy={115} rx={110} ry={55} fill={'url(#' + id + '-leaf)'} />
        <Ellipse cx={250} cy={75} rx={105} ry={60} fill={'url(#' + id + '-pigment)'} />
        <Ellipse cx={298} cy={125} rx={82} ry={45} fill={'url(#' + id + '-warm)'} />
        <G stroke={accent} fill="none" opacity={0.45}>
          <Path d="M34 145c79-38 103 9 179-23s104-27 153-8" />
          <Ellipse cx={100} cy={133} rx={28} ry={6} /><Ellipse cx={257} cy={142} rx={41} ry={7} />
          <Path d="M188 100c-1-26 11-38 22-43-2 24-11 38-22 43Zm-1 0c-25-5-37-17-39-31 23 4 37 14 39 31Z" />
        </G>
        <Circle cx={317} cy={43} r={17} fill={warm} opacity={0.5} />
      </> : null}
      {family === 'material' ? <>
        <Path d="M26 154a90 90 0 0 1 180 0Z" fill={soft} />
        <Path d="M57 154a59 59 0 0 1 118 0Z" fill={accent} opacity={0.72} />
        <Rect x={196} y={85} width={89} height={69} rx={14} fill={accent} opacity={0.12} />
        <Circle cx={297} cy={63} r={38} fill={secondary} /><Circle cx={297} cy={63} r={17} fill={paper} />
        <Path d="M302 154h65V89a65 65 0 0 0-65 65Z" fill={secondary} opacity={0.38} />
        <Path d="M34 164h332" stroke={accent} opacity={0.15} />
      </> : null}
      {family === 'liquid-glass' ? <>
        <Defs><LinearGradient id={id + '-lens'} x1="0%" y1="0%" x2="100%" y2="100%">
          <Stop stopColor={paper} stopOpacity={0.8} /><Stop offset="48%" stopColor={accent} stopOpacity={0.12} /><Stop offset="100%" stopColor={soft} stopOpacity={0.8} />
        </LinearGradient></Defs>
        <Ellipse cx={201} cy={150} rx={132} ry={12} fill={accent} opacity={0.08} />
        <Path d="M63 134c22-56 59-39 81-61 32-34 72-28 96 7 24 36 60 15 101 54-89 37-193 35-278 0Z" fill={'url(#' + id + '-lens)'} stroke={paper} strokeOpacity={0.65} />
        <Path d="M80 130c60 20 168 33 243 0M122 86c41 27 89 32 136 12" fill="none" stroke={paper} strokeOpacity={0.7} />
        <Circle cx={294} cy={49} r={29} fill={'url(#' + id + '-lens)'} stroke={paper} strokeOpacity={0.8} />
        <Path d="M275 36a22 22 0 0 1 31-3" fill="none" stroke={paper} strokeWidth={2} />
        <Path d="M89 39h9m-4-4v8M347 93h7m-3-3v7" stroke={accent} opacity={0.35} />
      </> : null}
      {family === 'animal-island-ui' ? <>
        <Path d="M56 139c28-25 65-9 81-37 23-41 65-41 91-2 20 29 55 16 110 38-79 29-181 28-282 1Z" fill={soft} stroke={accent} strokeWidth={1.3} />
        <Path d="M109 138c36 13 72 13 110 8" fill="none" stroke={accent} strokeOpacity={0.46} />
        <Path d="M198 112V59m0 24c-29 0-31-23-31-23 29-3 31 23 31 23Zm0-13c1-29 29-29 29-29 3 25-29 29-29 29Z" fill={paper} stroke={accent} strokeWidth={1.8} strokeLinejoin="round" />
        <Circle cx={291} cy={44} r={20} fill={warm} opacity={0.5} />
      </> : null}
    </Svg>
  </View>
}
