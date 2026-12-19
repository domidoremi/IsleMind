import { useRef, useState } from 'react'
import { View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { Text } from '@/components/ui/AppText'
import { IsleButton, IsleInput, IsleSelect } from '@/components/ui/isle'
import { switchKeyboardProps } from '@/components/ui/isle/switchKeyboard'
import { useAppTheme } from '@/hooks/useAppTheme'
import type { FieldAnswer, QuestionField, QuestionRequestedEvent } from '@/modules/desktop-link'

// Only this form writes encoded selections; single-select tokens also become selector DOM IDs.
function selectedOptionIds(value: string): string[] {
  return value ? JSON.parse(value) as string[] : []
}

function answer(field: QuestionField, value: string): FieldAnswer | null {
  const input = field.input
  if (!input || (!value && !field.required)) return null
  if ('textInput' in input) return { fieldId: field.fieldId, value: { value: { text: value } } }
  if ('singleSelect' in input) return value ? { fieldId: field.fieldId, value: { value: { optionId: JSON.parse(decodeURIComponent(value)) as string } } } : null
  if ('booleanInput' in input) return value ? { fieldId: field.fieldId, value: { value: { boolean: value === 'true' } } } : null
  if ('integerInput' in input) return { fieldId: field.fieldId, value: { value: { integer: value } } }
  if ('decimalInput' in input) return { fieldId: field.fieldId, value: { value: { decimal: Number(value) } } }
  if ('multiSelect' in input) return { fieldId: field.fieldId, value: { value: { optionIds: { values: selectedOptionIds(value) } } } }
  return null
}
type QuestionError = {
  key: 'desktopAgent.questionTextRequired' | 'desktopAgent.questionTextTooLong' | 'desktopAgent.questionIntegerInvalid'
    | 'desktopAgent.questionNumberInvalid' | 'desktopAgent.questionNumberMinimum' | 'desktopAgent.questionNumberMaximum'
  limit?: string | number
}
function fieldError(field: QuestionField, value: string): QuestionError | null {
  const input = field.input
  if (!input || (!value && !field.required)) return null
  if ('textInput' in input) {
    if (field.required && !value.trim()) return { key: 'desktopAgent.questionTextRequired' }
    if (new TextEncoder().encode(value).byteLength > input.textInput.maxTextBytes) return { key: 'desktopAgent.questionTextTooLong' }
  }
  if ('integerInput' in input) {
    if (!/^(?:0|-[1-9]\d*|[1-9]\d*)$/.test(value)) return { key: 'desktopAgent.questionIntegerInvalid' }
    const integer = BigInt(value)
    const minimum = input.integerInput.minimum ?? '-9223372036854775808'
    const maximum = input.integerInput.maximum ?? '9223372036854775807'
    if (integer < BigInt(minimum)) return { key: 'desktopAgent.questionNumberMinimum', limit: minimum }
    if (integer > BigInt(maximum)) return { key: 'desktopAgent.questionNumberMaximum', limit: maximum }
  }
  if ('decimalInput' in input) {
    const decimal = Number(value)
    if (!value.trim() || !Number.isFinite(decimal)) return { key: 'desktopAgent.questionNumberInvalid' }
    const { minimum, maximum } = input.decimalInput
    if (minimum !== null && decimal < minimum) return { key: 'desktopAgent.questionNumberMinimum', limit: minimum }
    if (maximum !== null && decimal > maximum) return { key: 'desktopAgent.questionNumberMaximum', limit: maximum }
  }
  return null
}
function evaluateQuestion(question: QuestionRequestedEvent, values: ReadonlyMap<string, string>) {
  const fields = question.fields.map(field => {
    const value = values.get(field.fieldId) ?? ''
    const error = fieldError(field, value)
    return { field, value, error, answer: error ? null : answer(field, value) }
  })
  const answers = fields.map(field => field.answer).filter((v): v is FieldAnswer => v !== null)
  const complete = fields.every(({ field, error }) => !error && (!field.required || answers.some(a => a.fieldId === field.fieldId)))
  return { fields, answers, complete }
}
export function DesktopQuestionForm({ question, disabled, onAnswer }: { question: QuestionRequestedEvent; disabled: boolean; onAnswer(answers: ReadonlyArray<FieldAnswer>): void }) {
  const { t } = useTranslation(); const { colors } = useAppTheme(); const [values, setValues] = useState(() => new Map<string, string>())
  const valuesRef = useRef(values)
  const latest = useRef({ question, disabled, onAnswer }); latest.current = { question, disabled, onAnswer }
  const { fields, complete } = evaluateQuestion(question, values)
  const submit = () => {
    const current = latest.current
    if (current.disabled) return
    const next = evaluateQuestion(current.question, valuesRef.current)
    if (next.complete) current.onAnswer(next.answers)
  }
  return <View style={{ gap: 10 }}>
    <Text selectable style={{ color: colors.text }}>{question.prompt}</Text>
    {fields.map(({ field, value, error }) => {
      const input = field.input
      const change = (next: string) => {
        valuesRef.current = new Map(valuesRef.current).set(field.fieldId, next)
        setValues(valuesRef.current)
      }
      if (input && 'singleSelect' in input) return <View key={field.fieldId} style={{ gap: 6 }}>
        <Text style={{ color: colors.text }}>{field.label}</Text>
        <IsleSelect accessibilityLabel={field.label} placeholder={t('desktopAgent.chooseOption')} value={value} disabled={disabled}
          options={input.singleSelect.options.map(o => ({ value: encodeURIComponent(JSON.stringify(o.optionId)), label: o.label }))} onChange={change} />
      </View>
      if (input && 'booleanInput' in input) return <View key={field.fieldId} style={{ gap: 6 }}>
        <Text style={{ color: colors.text }}>{field.label}</Text>
        <IsleSelect accessibilityLabel={field.label} placeholder={t('desktopAgent.chooseOption')} value={value} disabled={disabled}
          options={[{ value: 'true', label: t('desktopAgent.yes') }, { value: 'false', label: t('desktopAgent.no') }]} onChange={change} />
      </View>
      if (input && 'multiSelect' in input) {
        const selectedOptions = selectedOptionIds(value)
        return <View key={field.fieldId} style={{ gap: 6 }}>
          <Text style={{ color: colors.text }}>{field.label}</Text>
          <Text style={{ color: colors.textSecondary }}>{t('desktopAgent.questionSelectionLimit', { count: input.multiSelect.maxSelections })}</Text>
          {input.multiSelect.options.map(option => {
            const selected = selectedOptions.includes(option.optionId)
            const toggle = () => {
              if (latest.current.disabled) return
              const currentValue = valuesRef.current.get(field.fieldId) ?? ''
              const currentOptions = selectedOptionIds(currentValue)
              const currentSelected = currentOptions.includes(option.optionId)
              if (!currentSelected && currentOptions.length >= input.multiSelect.maxSelections) return
              const nextOptions = currentSelected ? currentOptions.filter(v => v !== option.optionId) : [...currentOptions, option.optionId]
              change(nextOptions.length ? JSON.stringify(nextOptions) : '')
            }
            const optionDisabled = disabled || (!selected && selectedOptions.length >= input.multiSelect.maxSelections)
            return <View key={option.optionId} {...switchKeyboardProps(toggle, optionDisabled)}>
              <IsleButton label={`${selected ? '☑' : '☐'} ${option.label}`} disabled={optionDisabled}
                accessibilityLabel={option.label} accessibilityRole="checkbox" accessibilityState={{ checked: selected }}
                onPress={toggle} />
            </View>
          })}
        </View>
      }
      if (input && 'textInput' in input) return <View key={field.fieldId} style={{ gap: 6 }}>
        <IsleInput label={field.label} accessibilityLabel={field.label} value={value} onChangeText={change} editable={!disabled} status={error ? 'error' : undefined} />
        {error ? <Text accessibilityRole="alert" style={{ color: colors.error }}>{t(error.key, { field: field.label, limit: error.limit })}</Text> : null}
      </View>
      return <View key={field.fieldId} style={{ gap: 6 }}>
        <IsleInput label={field.label} accessibilityLabel={field.label} value={value} onChangeText={change} editable={!disabled}
          maxLength={100} status={error ? 'error' : undefined} />
        {error ? <Text accessibilityRole="alert" style={{ color: colors.error }}>{t(error.key, { field: field.label, limit: error.limit })}</Text> : null}
      </View>
    })}
    <IsleButton label={t('desktopAgent.answer')} disabled={disabled || !complete} onPress={submit} />
  </View>
}
