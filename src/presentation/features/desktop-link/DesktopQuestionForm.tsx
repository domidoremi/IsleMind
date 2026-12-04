import { useState } from 'react'
import { View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton, IsleInput, IsleSelect } from '@/components/ui/isle'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { FieldAnswer, QuestionField, QuestionRequestedEvent } from '@/modules/desktop-link'

function answer(field: QuestionField, value: string): FieldAnswer | null {
  const input = field.input
  if (!input || (!value && !field.required)) return null
  if ('textInput' in input) return { fieldId: field.fieldId, value: { value: { text: value } } }
  if ('singleSelect' in input) return value ? { fieldId: field.fieldId, value: { value: { optionId: value } } } : null
  if ('booleanInput' in input) return value ? { fieldId: field.fieldId, value: { value: { boolean: value === 'true' } } } : null
  if ('integerInput' in input && /^(?:0|-[1-9]\d*|[1-9]\d*)$/.test(value)) return { fieldId: field.fieldId, value: { value: { integer: value } } }
  if ('decimalInput' in input && value.trim() && Number.isFinite(Number(value))) return { fieldId: field.fieldId, value: { value: { decimal: Number(value) } } }
  if ('multiSelect' in input) return { fieldId: field.fieldId, value: { value: { optionIds: { values: value ? value.split('\n') : [] } } } }
  return null
}
export function DesktopQuestionForm({ question, disabled, onAnswer }: { question: QuestionRequestedEvent; disabled: boolean; onAnswer(answers: ReadonlyArray<FieldAnswer>): void }) {
  const { t } = useTranslation(); const { colors } = useAppTheme(); const [values, setValues] = useState<Record<string, string>>({})
  const answers = question.fields.map(field => answer(field, values[field.fieldId] ?? '')).filter((v): v is FieldAnswer => v !== null)
  const complete = question.fields.every(field => !field.required || answers.some(a => a.fieldId === field.fieldId))
  return <View style={{ gap: 10 }}>
    <Text selectable style={{ color: colors.text }}>{question.prompt}</Text>
    {question.fields.map(field => {
      const value = values[field.fieldId] ?? ''; const input = field.input
      const change = (next: string) => setValues(old => ({ ...old, [field.fieldId]: next }))
      if (input && 'singleSelect' in input) return <View key={field.fieldId} style={{ gap: 6 }}>
        <Text style={{ color: colors.text }}>{field.label}</Text>
        <IsleSelect accessibilityLabel={field.label} placeholder={t('desktopAgent.chooseOption')} value={value} disabled={disabled}
          options={input.singleSelect.options.map(o => ({ value: o.optionId, label: o.label }))} onChange={change} />
      </View>
      if (input && 'booleanInput' in input) return <View key={field.fieldId} style={{ gap: 6 }}>
        <Text style={{ color: colors.text }}>{field.label}</Text>
        <IsleSelect accessibilityLabel={field.label} placeholder={t('desktopAgent.chooseOption')} value={value} disabled={disabled}
          options={[{ value: 'true', label: t('desktopAgent.yes') }, { value: 'false', label: t('desktopAgent.no') }]} onChange={change} />
      </View>
      if (input && 'multiSelect' in input) return <View key={field.fieldId} style={{ gap: 6 }}>
        <Text style={{ color: colors.text }}>{field.label}</Text>
        {input.multiSelect.options.map(option => {
          const selected = value.split('\n').includes(option.optionId)
          return <IsleButton key={option.optionId} label={`${selected ? '☑' : '☐'} ${option.label}`} disabled={disabled}
            onPress={() => change((selected ? value.split('\n').filter(v => v !== option.optionId) : [...value.split('\n').filter(Boolean), option.optionId]).join('\n'))} />
        })}
      </View>
      return <IsleInput key={field.fieldId} label={field.label} accessibilityLabel={field.label} value={value} onChangeText={change} editable={!disabled}
        maxLength={input && 'textInput' in input ? Math.min(input.textInput.maxTextBytes, 12000) : 100} />
    })}
    <IsleButton label={t('desktopAgent.answer')} disabled={disabled || !complete} onPress={() => onAnswer(answers)} />
  </View>
}
