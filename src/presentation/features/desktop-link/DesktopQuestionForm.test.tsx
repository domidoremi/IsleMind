import { fireEvent, render } from '@testing-library/react-native'
import type { QuestionRequestedEvent } from '@/modules/desktop-link'
import { DesktopQuestionForm } from './DesktopQuestionForm'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
jest.mock('@/hooks/useAppTheme', () => ({ useAppTheme: () => ({ colors: require('@/theme/colors').getColors('light', 'minimal') }) }))
jest.mock('@/components/ui/AppText', () => ({ Text: require('react-native').Text }))
jest.mock('@/components/ui/isle', () => {
  const { Pressable, Text, TextInput } = require('react-native')
  return {
    IsleButton: ({ label, ...props }: { label: string }) => <Pressable accessibilityRole="button" accessibilityLabel={label} {...props}><Text>{label}</Text></Pressable>,
    IsleInput: TextInput,
    IsleSelect: ({ accessibilityLabel, placeholder, value, options, onChange, disabled }: {
      accessibilityLabel: string; placeholder: string; value: string; options: ReadonlyArray<{ value: string; label: string }>; onChange(value: string): void; disabled: boolean
    }) => <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} disabled={disabled} onPress={() => onChange(options[0].value)}>
      <Text>{options.find(option => option.value === value)?.label ?? placeholder}</Text>
    </Pressable>,
  }
})

const question: QuestionRequestedEvent = {
  questionId: 'question-1', schemaRevision: '1', prompt: 'Confirm the next step',
  fields: [
    { fieldId: 'choice', label: 'Preferred option', required: true, input: { singleSelect: { options: [{ optionId: 'first', label: 'First option' }] } } },
    { fieldId: 'confirm', label: 'Continue?', required: true, input: { booleanInput: {} } },
    { fieldId: 'text', label: 'Details', required: false, input: { textInput: { maxTextBytes: 100 } } },
    { fieldId: 'integer', label: 'Count', required: false, input: { integerInput: { minimum: null, maximum: null } } },
    { fieldId: 'decimal', label: 'Amount', required: false, input: { decimalInput: { minimum: null, maximum: null } } },
    { fieldId: 'multiple', label: 'Additional options', required: false, input: { multiSelect: { options: [{ optionId: 'extra', label: 'Extra' }], maxSelections: 1 } } },
  ],
}

it('shows each select question with a localized prompt and submits the chosen answers', async () => {
  const onAnswer = jest.fn()
  const screen = await render(<DesktopQuestionForm question={question} disabled={false} onAnswer={onAnswer} />)
  expect(screen.getByText('Preferred option')).toBeTruthy()
  expect(screen.getByText('Continue?')).toBeTruthy()
  expect(screen.getAllByText('desktopAgent.chooseOption')).toHaveLength(2)
  expect(screen.getByRole('button', { name: 'desktopAgent.answer' })).toBeDisabled()
  await fireEvent.press(screen.getByRole('button', { name: 'Preferred option' }))
  await fireEvent.press(screen.getByRole('button', { name: 'Continue?' }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(onAnswer).toHaveBeenCalledWith([
    { fieldId: 'choice', value: { value: { optionId: 'first' } } },
    { fieldId: 'confirm', value: { value: { boolean: true } } },
  ])
  await screen.unmount()
})

it('disables selection, typing and submission while the form is unavailable', async () => {
  const onAnswer = jest.fn()
  const screen = await render(<DesktopQuestionForm question={question} disabled onAnswer={onAnswer} />)
  for (const label of ['Preferred option', 'Continue?', '☐ Extra', 'desktopAgent.answer']) {
    expect(screen.getByRole('button', { name: label })).toBeDisabled()
  }
  for (const label of ['Details', 'Count', 'Amount']) {
    expect(screen.getByLabelText(label)).toHaveProp('editable', false)
  }
  await fireEvent.press(screen.getByRole('button', { name: 'Preferred option' }))
  await fireEvent.press(screen.getByRole('button', { name: 'Continue?' }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(onAnswer).not.toHaveBeenCalled()
  await screen.unmount()
})
