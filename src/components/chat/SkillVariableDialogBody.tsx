import { useState } from 'react'
import { View } from 'react-native'
import { useTranslation } from 'react-i18next'

import { Text } from '@/components/ui/AppText'
import { IsleField, IsleSelect } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { SkillVariable } from '@/types/skillContracts'

export function SkillVariableDialogBody({
  fields,
  initialValues,
  onChange,
}: {
  fields: SkillVariable[]
  initialValues: Record<string, string>
  onChange: (name: string, value: string) => void
}) {
  const { t } = useTranslation()
  const { colors } = useAppTheme()
  const [values, setValues] = useState(() => ({ ...initialValues }))

  function updateValue(name: string, value: string) {
    onChange(name, value)
    setValues(current => ({ ...current, [name]: value }))
  }

  return (
    <View style={{ gap: 10 }}>
      {fields.map(field => {
        const { name, type, required } = field
        const title = field.label?.trim() || name
        const label = required ? [title, t('scenes.required')].join(' · ') : title
        const value = values[name]
        if (type === 'boolean' || type === 'choice') {
          const options = type === 'boolean'
            ? [{ value: 'true', label: t('scenes.true') }, { value: 'false', label: t('scenes.false') }]
            : (field.options ?? []).map(option => ({ value: option, label: option }))
          if (!required) options.unshift({ value: '', label: t('common.none') })
          return <View key={name} style={{ gap: 6 }}>
            <Text style={{ ...colors.design?.semantic.typography.label, color: colors.textSecondary }}>{label}</Text>
            <IsleSelect accessibilityLabel={label} options={options} value={value}
              placeholder={t('common.none')} onChange={next => updateValue(name, next)} />
          </View>
        }
        return <IsleField key={name} label={label} inputProps={{ value, placeholder: title,
          onChangeText: next => updateValue(name, next), keyboardType: type === 'number' ? 'decimal-pad' : 'default',
          autoCapitalize: 'none', autoCorrect: false }} />
      })}
    </View>
  )
}
