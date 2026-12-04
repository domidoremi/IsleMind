import { View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { AppIcon } from '@/components/ui/AppIcon'
import { IslePressable } from '@/components/ui/isle'
import { switchKeyboardProps as toggleKeyboardProps } from '@/components/ui/isle/switchKeyboard'
import { useAppTheme } from '@/hooks/useAppTheme'

export function ProviderModelSelectionRow({ model, label, selected, disabled, onPress }: {
  model: string; label: string; selected: boolean; disabled: boolean; onPress(): void
}) {
  const { colors } = useAppTheme()
  const { t } = useTranslation()
  const semantic = colors.design!.semantic
  const foreground = selected ? semantic.color.onPrimaryContainer : colors.text
  return <IslePressable testID={`provider-select-model-${model}`} haptic accessibilityRole="checkbox"
    accessibilityLabel={`${label} · ${model}`} accessibilityState={{ checked: selected, disabled }}
    disabled={disabled} onPress={onPress} {...toggleKeyboardProps(onPress, disabled)}
    style={{ minHeight: 56, padding: 12, gap: 10, flexDirection: 'row', alignItems: 'center',
      borderRadius: semantic.radius.medium, borderWidth: 1,
      borderColor: selected ? colors.primary : colors.ui.semantic.chrome.border,
      backgroundColor: selected ? semantic.color.primaryContainer : colors.ui.semantic.surface.base,
      opacity: disabled ? 0.5 : 1 }}>
    <View style={{ width: 22, height: 22, borderRadius: 5, borderWidth: 1, borderColor: foreground,
      alignItems: 'center', justifyContent: 'center' }}>
      {selected ? <AppIcon name="check" color={foreground} size={16} /> : null}
    </View>
    <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
      <Text style={{ color: foreground, fontSize: 15, lineHeight: 22, fontWeight: '700' }}>{label}</Text>
      {label !== model ? <Text style={{ color: foreground, fontSize: 12, lineHeight: 18 }}>{model}</Text> : null}
      <Text style={{ color: foreground, fontSize: 13, lineHeight: 18 }}>{t(selected ? 'apiKeyPanel.modelSelected' : 'apiKeyPanel.modelUnselected')}</Text>
    </View>
  </IslePressable>
}
