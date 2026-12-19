import { act, fireEvent, render } from '@testing-library/react-native'
import type { QuestionRequestedEvent } from '@/modules/desktop-link'
import { DesktopQuestionForm } from './DesktopQuestionForm'

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { field?: string; count?: number; limit?: string | number }) =>
  key === 'desktopAgent.questionSelectionLimit' ? `${key}:${values?.count}`
    : key === 'desktopAgent.questionNumberMinimum' || key === 'desktopAgent.questionNumberMaximum' ? `${key}:${values?.field}:${values?.limit}`
      : ['desktopAgent.questionTextRequired', 'desktopAgent.questionTextTooLong', 'desktopAgent.questionIntegerInvalid', 'desktopAgent.questionNumberInvalid'].includes(key) ? `${key}:${values?.field}` : key,
}) }))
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

function retainedPress(element: ReturnType<Awaited<ReturnType<typeof render>>['getByRole']>): () => void {
  let fiber = element.unstable_fiber
  while (fiber !== null) {
    const props: unknown = fiber.memoizedProps
    if (props && typeof props === 'object' && 'onPress' in props && typeof props.onPress === 'function') {
      const handler = props.onPress
      return () => { handler() }
    }
    if (fiber.return === null || typeof fiber.return.type === 'string') break
    fiber = fiber.return
  }
  throw new Error('Press handler unavailable')
}

it.each([
  { fieldId: 'constructor', kind: 'text', input: { textInput: { maxTextBytes: 100 } }, expected: { text: 'Proceed' } },
  { fieldId: 'hasOwnProperty', kind: 'single', input: { singleSelect: { options: [{ optionId: 'first', label: 'First' }] } }, expected: { optionId: 'first' } },
  { fieldId: 'toString', kind: 'multiple', input: { multiSelect: { options: [{ optionId: 'extra', label: 'Extra' }], maxSelections: 1 } }, expected: { optionIds: { values: ['extra'] } } },
])('starts the $kind field $fieldId unanswered and submits the chosen value', async ({ fieldId, kind, input, expected }) => {
  const onAnswer = jest.fn()
  const currentQuestion: QuestionRequestedEvent = { ...question, fields: [
    { fieldId, label: 'Response', required: true, input },
  ] }
  const screen = await render(<DesktopQuestionForm question={currentQuestion} disabled={false} onAnswer={onAnswer} />)
  try {
    const submit = () => screen.getByRole('button', { name: 'desktopAgent.answer' })
    if (kind === 'multiple') {
      await fireEvent.press(screen.getByRole('checkbox', { name: 'Extra', checked: false }))
    } else {
      expect(submit()).toBeDisabled()
      await fireEvent.press(submit())
      expect(onAnswer).not.toHaveBeenCalled()
      if (kind === 'text') {
        expect(screen.getByLabelText('Response')).toHaveProp('value', '')
        await fireEvent.changeText(screen.getByLabelText('Response'), 'Proceed')
      } else {
        expect(screen.getByText('desktopAgent.chooseOption')).toBeTruthy()
        await fireEvent.press(screen.getByRole('button', { name: 'Response' }))
      }
    }
    await fireEvent.press(submit())
    expect(onAnswer).toHaveBeenCalledWith([{ fieldId, value: { value: expected } }])
  } finally { await screen.unmount() }
})

it('keeps an optional field named toString empty until an answer is entered', async () => {
  const onAnswer = jest.fn()
  const currentQuestion: QuestionRequestedEvent = { ...question, fields: [
    { fieldId: 'toString', label: 'Details', required: false, input: { textInput: { maxTextBytes: 100 } } },
  ] }
  const screen = await render(<DesktopQuestionForm question={currentQuestion} disabled={false} onAnswer={onAnswer} />)
  try {
    expect(screen.getByLabelText('Details')).toHaveProp('value', '')
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
    expect(onAnswer).toHaveBeenLastCalledWith([])
    await fireEvent.changeText(screen.getByLabelText('Details'), 'More details')
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
    expect(onAnswer).toHaveBeenLastCalledWith([{ fieldId: 'toString', value: { value: { text: 'More details' } } }])
  } finally { await screen.unmount() }
})

it.each([true, false])('keeps an empty single-choice ID distinct from an unanswered field (required: %s)', async required => {
  const onAnswer = jest.fn()
  const currentQuestion: QuestionRequestedEvent = { ...question, fields: [
    { fieldId: 'choice', label: 'Connection', required, input: { singleSelect: { options: [
      { optionId: '', label: 'Default connection' }, { optionId: 'other', label: 'Other connection' },
    ] } } },
  ] }
  const screen = await render(<DesktopQuestionForm question={currentQuestion} disabled={false} onAnswer={onAnswer} />)
  try {
    expect(screen.getByText('desktopAgent.chooseOption')).toBeTruthy()
    expect(screen.queryByText('Default connection')).toBeNull()
    const submit = () => screen.getByRole('button', { name: 'desktopAgent.answer' })
    if (required) {
      expect(submit()).toBeDisabled()
      await fireEvent.press(submit())
      expect(onAnswer).not.toHaveBeenCalled()
    } else {
      await fireEvent.press(submit())
      expect(onAnswer).toHaveBeenLastCalledWith([])
    }
    await fireEvent.press(screen.getByRole('button', { name: 'Connection' }))
    expect(screen.getByText('Default connection')).toBeTruthy()
    expect(submit()).toBeEnabled()
    await fireEvent.press(submit())
    expect(onAnswer).toHaveBeenLastCalledWith([{ fieldId: 'choice', value: { value: { optionId: '' } } }])
    expect(onAnswer).toHaveBeenCalledTimes(required ? 1 : 2)
  } finally { await screen.unmount() }
})

it('submits the latest answers when typing and pressing arrive before a render', async () => {
  const onAnswer = jest.fn()
  const textQuestion: QuestionRequestedEvent = { ...question, fields: ['first', 'second'].map(fieldId => ({
    fieldId, label: fieldId, required: true, input: { textInput: { maxTextBytes: 100 } },
  })) }
  const screen = await render(<DesktopQuestionForm question={textQuestion} disabled={false} onAnswer={onAnswer} />)
  try {
    await fireEvent.changeText(screen.getByLabelText('first'), 'Earlier first answer')
    await fireEvent.changeText(screen.getByLabelText('second'), 'Earlier second answer')
    const first = screen.getByLabelText('first'); const second = screen.getByLabelText('second')
    const press = retainedPress(screen.getByRole('button', { name: 'desktopAgent.answer' }))
    await act(async () => {
      first.props.onChangeText('Current first answer')
      second.props.onChangeText('Current second answer')
      press()
    })
    expect(onAnswer).toHaveBeenCalledTimes(1)
    expect(onAnswer).toHaveBeenCalledWith([
      { fieldId: 'first', value: { value: { text: 'Current first answer' } } },
      { fieldId: 'second', value: { value: { text: 'Current second answer' } } },
    ])
  } finally { await screen.unmount() }
})

it.each([
  { name: 'blank required text', input: { textInput: { maxTextBytes: 10 } }, valid: 'Valid', invalid: '   ' },
  { name: 'text beyond its byte limit', input: { textInput: { maxTextBytes: 5 } }, valid: 'Valid', invalid: 'Too long' },
  { name: 'an invalid integer', input: { integerInput: { minimum: null, maximum: null } }, valid: '2', invalid: '1.5' },
  { name: 'an invalid decimal', input: { decimalInput: { minimum: null, maximum: null } }, valid: '2', invalid: 'Infinity' },
])('does not submit the earlier answer when it changes to $name before a render', async ({ input, valid, invalid }) => {
  const onAnswer = jest.fn()
  const currentQuestion: QuestionRequestedEvent = { ...question, fields: [
    { fieldId: 'value', label: 'Value', required: true, input },
  ] }
  const screen = await render(<DesktopQuestionForm question={currentQuestion} disabled={false} onAnswer={onAnswer} />)
  try {
    await fireEvent.changeText(screen.getByLabelText('Value'), valid)
    const field = screen.getByLabelText('Value')
    const press = retainedPress(screen.getByRole('button', { name: 'desktopAgent.answer' }))
    await act(async () => { field.props.onChangeText(invalid); press() })
    expect(onAnswer).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Value')).toHaveProp('value', invalid)
    expect(screen.getByRole('button', { name: 'desktopAgent.answer' })).toBeDisabled()
  } finally { await screen.unmount() }
})

it('ignores an earlier submit handler after the form becomes unavailable', async () => {
  const onAnswer = jest.fn()
  const currentQuestion: QuestionRequestedEvent = { ...question, fields: [] }
  const screen = await render(<DesktopQuestionForm question={currentQuestion} disabled={false} onAnswer={onAnswer} />)
  try {
    const press = retainedPress(screen.getByRole('button', { name: 'desktopAgent.answer' }))
    await screen.rerender(<DesktopQuestionForm question={currentQuestion} disabled onAnswer={onAnswer} />)
    await act(async () => { press() })
    expect(onAnswer).not.toHaveBeenCalled()
  } finally { await screen.unmount() }
})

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
  for (const label of ['Preferred option', 'Continue?', 'desktopAgent.answer']) {
    expect(screen.getByRole('button', { name: label })).toBeDisabled()
  }
  expect(screen.getByRole('checkbox', { name: 'Extra', checked: false })).toBeDisabled()
  for (const label of ['Details', 'Count', 'Amount']) {
    expect(screen.getByLabelText(label)).toHaveProp('editable', false)
  }
  await fireEvent.press(screen.getByRole('button', { name: 'Preferred option' }))
  await fireEvent.press(screen.getByRole('button', { name: 'Continue?' }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(onAnswer).not.toHaveBeenCalled()
  await screen.unmount()
})

it('exposes checkbox states as selections reach the limit, are cleared and become unavailable', async () => {
  const onAnswer = jest.fn()
  const multiQuestion: QuestionRequestedEvent = { ...question, fields: [
    { fieldId: 'choices', label: 'Choose extras', required: false, input: { multiSelect: {
      options: [{ optionId: 'first', label: 'First' }, { optionId: 'second', label: 'Second' }], maxSelections: 1,
    } } },
  ] }
  const screen = await render(<DesktopQuestionForm question={multiQuestion} disabled={false} onAnswer={onAnswer} />)
  try {
    expect(screen.getByRole('checkbox', { name: 'First', checked: false })).toBeEnabled()
    expect(screen.getByRole('checkbox', { name: 'Second', checked: false })).toBeEnabled()
    await fireEvent.press(screen.getByRole('checkbox', { name: 'First' }))
    expect(screen.getByRole('checkbox', { name: 'First', checked: true })).toBeEnabled()
    expect(screen.getByRole('checkbox', { name: 'Second', checked: false })).toBeDisabled()
    await fireEvent.press(screen.getByRole('checkbox', { name: 'First' }))
    expect(screen.getByRole('checkbox', { name: 'First', checked: false })).toBeEnabled()
    expect(screen.getByRole('checkbox', { name: 'Second', checked: false })).toBeEnabled()
    await fireEvent.press(screen.getByRole('checkbox', { name: 'Second' }))
    await screen.rerender(<DesktopQuestionForm question={multiQuestion} disabled onAnswer={onAnswer} />)
    expect(screen.getByRole('checkbox', { name: 'First', checked: false })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: 'Second', checked: true })).toBeDisabled()
    await fireEvent.press(screen.getByRole('checkbox', { name: 'Second' }))
    expect(screen.getByRole('checkbox', { name: 'Second', checked: true })).toBeDisabled()
    expect(onAnswer).not.toHaveBeenCalled()
  } finally { await screen.unmount() }
})

it.each(['first\nsecond', ''])('preserves the exact multiple-choice option ID %j through selection and removal', async optionId => {
  const onAnswer = jest.fn()
  const multiQuestion: QuestionRequestedEvent = { ...question, fields: [
    { fieldId: 'choices', label: 'Choose extras', required: false, input: { multiSelect: {
      options: [{ optionId, label: 'Exact choice' }, { optionId: 'first', label: 'First fragment' }, { optionId: 'second', label: 'Second fragment' }],
      maxSelections: 1,
    } } },
  ] }
  const screen = await render(<DesktopQuestionForm question={multiQuestion} disabled={false} onAnswer={onAnswer} />)
  try {
    await fireEvent.press(screen.getByRole('checkbox', { name: 'Exact choice', checked: false }))
    expect(screen.getByRole('checkbox', { name: 'Exact choice', checked: true })).toBeEnabled()
    for (const label of ['First fragment', 'Second fragment']) {
      expect(screen.getByRole('checkbox', { name: label, checked: false })).toBeDisabled()
    }
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
    expect(onAnswer).toHaveBeenLastCalledWith([{ fieldId: 'choices', value: { value: { optionIds: { values: [optionId] } } } }])

    await fireEvent.press(screen.getByRole('checkbox', { name: 'Exact choice', checked: true }))
    expect(screen.getByRole('checkbox', { name: 'Exact choice', checked: false })).toBeEnabled()
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
    expect(onAnswer).toHaveBeenLastCalledWith([])
    expect(onAnswer).toHaveBeenCalledTimes(2)
    for (const label of ['First fragment', 'Second fragment']) {
      expect(screen.getByRole('checkbox', { name: label, checked: false })).toBeEnabled()
    }
  } finally { await screen.unmount() }
})

it.each([1, 2])('keeps multiple-choice answers within the limit of %i and allows replacing a selection', async maxSelections => {
  const onAnswer = jest.fn()
  const options = ['First', 'Second', 'Third'].map(label => ({ optionId: label.toLowerCase(), label }))
  const multiQuestion: QuestionRequestedEvent = { ...question, fields: [
    { fieldId: 'choices', label: 'Choose extras', required: true, input: { multiSelect: { options, maxSelections } } },
  ] }
  const screen = await render(<DesktopQuestionForm question={multiQuestion} disabled={false} onAnswer={onAnswer} />)
  expect(screen.getByText(`desktopAgent.questionSelectionLimit:${maxSelections}`)).toBeTruthy()
  for (const option of options.slice(0, maxSelections)) {
    await fireEvent.press(screen.getByRole('checkbox', { name: option.label, checked: false }))
  }
  const remaining = options[2]
  expect(screen.getByRole('checkbox', { name: remaining.label, checked: false })).toBeDisabled()
  await fireEvent.press(screen.getByRole('checkbox', { name: remaining.label }))
  expect(screen.queryByRole('checkbox', { name: remaining.label, checked: true })).toBeNull()
  for (const option of options.slice(0, maxSelections)) {
    expect(screen.getByRole('checkbox', { name: option.label, checked: true })).toBeEnabled()
  }

  await fireEvent.press(screen.getByRole('checkbox', { name: options[0].label, checked: true }))
  expect(screen.getByRole('checkbox', { name: remaining.label, checked: false })).toBeEnabled()
  await fireEvent.press(screen.getByRole('checkbox', { name: remaining.label }))
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(onAnswer).toHaveBeenCalledWith([{ fieldId: 'choices', value: { value: { optionIds: {
    values: [...options.slice(1, maxSelections), remaining].map(option => option.optionId),
  } } } }])
  await screen.unmount()
})

it.each([
  { name: 'both distinct choices', maxSelections: 2, clicks: ['First', 'Second'], expected: ['first', 'second'] },
  { name: 'a choice toggled twice', maxSelections: 2, clicks: ['First', 'First'], expected: [] },
  { name: 'the first choice when the limit is reached', maxSelections: 1, clicks: ['First', 'Second'], expected: ['first'] },
])('preserves $name when selection events arrive before a render', async ({ maxSelections, clicks, expected }) => {
  const onAnswer = jest.fn()
  const options = ['First', 'Second', 'Third'].map(label => ({ optionId: label.toLowerCase(), label }))
  const multiQuestion: QuestionRequestedEvent = { ...question, fields: [
    { fieldId: 'choices', label: 'Choose extras', required: true, input: { multiSelect: { options, maxSelections } } },
  ] }
  const screen = await render(<DesktopQuestionForm question={multiQuestion} disabled={false} onAnswer={onAnswer} />)
  try {
    const presses = clicks.map(label => retainedPress(screen.getByRole('checkbox', { name: label, checked: false })))
    await act(async () => { for (const press of presses) press() })
    await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
    expect(onAnswer).toHaveBeenCalledWith([{ fieldId: 'choices', value: { value: { optionIds: { values: expected } } } }])
    for (const option of options) {
      expect(screen.getByRole('checkbox', { name: option.label, checked: expected.includes(option.optionId) })).toBeTruthy()
      expect(screen.getByText(`${expected.includes(option.optionId) ? '☑' : '☐'} ${option.label}`)).toBeTruthy()
    }
  } finally { await screen.unmount() }
})

it('leaves an optional multiple-choice field unanswered when no selections are allowed', async () => {
  const onAnswer = jest.fn()
  const multiQuestion: QuestionRequestedEvent = { ...question, fields: [
    { fieldId: 'choices', label: 'Choose extras', required: false, input: { multiSelect: {
      options: [{ optionId: 'extra', label: 'Extra' }], maxSelections: 0,
    } } },
  ] }
  const screen = await render(<DesktopQuestionForm question={multiQuestion} disabled={false} onAnswer={onAnswer} />)
  expect(screen.getByRole('checkbox', { name: 'Extra', checked: false })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'desktopAgent.answer' })).toBeEnabled()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(onAnswer).toHaveBeenCalledWith([])
  await screen.unmount()
})

it.each([true, false].flatMap(required => [
  { required, kind: 'integer', input: { integerInput: { minimum: null, maximum: null } }, invalid: '1.5', error: 'questionIntegerInvalid', expected: { integer: '2' } },
  { required, kind: 'decimal', input: { decimalInput: { minimum: null, maximum: null } }, invalid: 'Infinity', error: 'questionNumberInvalid', expected: { decimal: 2 } },
]))('keeps an invalid $kind answer visible until corrected (required: $required)', async ({ required, input, invalid, error, expected }) => {
  const onAnswer = jest.fn()
  const numberQuestion: QuestionRequestedEvent = { ...question, fields: [
    { fieldId: 'number', label: 'Amount', required, input },
  ] }
  const screen = await render(<DesktopQuestionForm question={numberQuestion} disabled={false} onAnswer={onAnswer} />)
  const submit = () => screen.getByRole('button', { name: 'desktopAgent.answer' })
  if (required) expect(submit()).toBeDisabled()
  else expect(submit()).toBeEnabled()
  await fireEvent.changeText(screen.getByLabelText('Amount'), invalid)
  expect(screen.getByLabelText('Amount')).toHaveProp('value', invalid)
  expect(screen.getByLabelText('Amount')).toHaveProp('status', 'error')
  expect(screen.getByRole('alert')).toHaveTextContent(`desktopAgent.${error}:Amount`)
  expect(submit()).toBeDisabled()
  await fireEvent.press(submit())
  expect(onAnswer).not.toHaveBeenCalled()

  await fireEvent.changeText(screen.getByLabelText('Amount'), '2')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(submit()).toBeEnabled()
  await fireEvent.press(submit())
  expect(onAnswer).toHaveBeenCalledWith([{ fieldId: 'number', value: { value: expected } }])

  onAnswer.mockClear()
  await fireEvent.changeText(screen.getByLabelText('Amount'), '')
  if (required) expect(submit()).toBeDisabled()
  else {
    expect(screen.queryByRole('alert')).toBeNull()
    expect(submit()).toBeEnabled()
    await fireEvent.press(submit())
    expect(onAnswer).toHaveBeenCalledWith([])
  }
  await screen.unmount()
})

it.each([
  { name: 'integer minimum beyond Number precision', input: { integerInput: { minimum: '9007199254740993', maximum: null } }, invalid: '9007199254740992', valid: '9007199254740993', bound: 'Minimum', limit: '9007199254740993', expected: { integer: '9007199254740993' } },
  { name: 'integer maximum of zero', input: { integerInput: { minimum: null, maximum: '0' } }, invalid: '1', valid: '0', bound: 'Maximum', limit: '0', expected: { integer: '0' } },
  { name: 'decimal minimum of zero', input: { decimalInput: { minimum: 0, maximum: null } }, invalid: '-0.5', valid: '0', bound: 'Minimum', limit: 0, expected: { decimal: 0 } },
  { name: 'decimal maximum', input: { decimalInput: { minimum: null, maximum: 1.5 } }, invalid: '1.5001', valid: '1.5', bound: 'Maximum', limit: 1.5, expected: { decimal: 1.5 } },
  { name: 'signed 64-bit minimum', input: { integerInput: { minimum: null, maximum: null } }, invalid: '-9223372036854775809', valid: '-9223372036854775808', bound: 'Minimum', limit: '-9223372036854775808', expected: { integer: '-9223372036854775808' } },
  { name: 'signed 64-bit maximum', input: { integerInput: { minimum: null, maximum: null } }, invalid: '9223372036854775808', valid: '9223372036854775807', bound: 'Maximum', limit: '9223372036854775807', expected: { integer: '9223372036854775807' } },
])('checks $name before submitting and accepts its exact boundary', async ({ input, invalid, valid, bound, limit, expected }) => {
  const onAnswer = jest.fn()
  const numberQuestion: QuestionRequestedEvent = { ...question, fields: [
    { fieldId: 'number', label: 'Amount', required: false, input },
  ] }
  const screen = await render(<DesktopQuestionForm question={numberQuestion} disabled={false} onAnswer={onAnswer} />)
  await fireEvent.changeText(screen.getByLabelText('Amount'), invalid)
  expect(screen.getByRole('button', { name: 'desktopAgent.answer' })).toBeDisabled()
  expect(screen.getByRole('alert')).toHaveTextContent(`desktopAgent.questionNumber${bound}:Amount:${limit}`)
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(onAnswer).not.toHaveBeenCalled()

  await fireEvent.changeText(screen.getByLabelText('Amount'), valid)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('button', { name: 'desktopAgent.answer' })).toBeEnabled()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(onAnswer).toHaveBeenCalledWith([{ fieldId: 'number', value: { value: expected } }])
  await screen.unmount()
})

it('requires nonblank text and preserves the surrounding spaces of a valid answer', async () => {
  const onAnswer = jest.fn()
  const textQuestion: QuestionRequestedEvent = { ...question, fields: [
    { fieldId: 'text', label: 'Details', required: true, input: { textInput: { maxTextBytes: 100 } } },
  ] }
  const screen = await render(<DesktopQuestionForm question={textQuestion} disabled={false} onAnswer={onAnswer} />)
  expect(screen.getByRole('button', { name: 'desktopAgent.answer' })).toBeDisabled()
  expect(screen.getByLabelText('Details')).toHaveProp('status', 'error')
  expect(screen.getByRole('alert')).toHaveTextContent('desktopAgent.questionTextRequired:Details')
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(onAnswer).not.toHaveBeenCalled()

  await fireEvent.changeText(screen.getByLabelText('Details'), ' \t\n ')
  expect(screen.getByRole('button', { name: 'desktopAgent.answer' })).toBeDisabled()
  expect(screen.getByRole('alert')).toHaveTextContent('desktopAgent.questionTextRequired:Details')
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(onAnswer).not.toHaveBeenCalled()

  const value = '  Proceed as written  '
  await fireEvent.changeText(screen.getByLabelText('Details'), value)
  expect(screen.getByRole('button', { name: 'desktopAgent.answer' })).toBeEnabled()
  expect(screen.getByLabelText('Details').props.status).toBeUndefined()
  expect(screen.queryByRole('alert')).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(onAnswer).toHaveBeenCalledWith([{ fieldId: 'text', value: { value: { text: value } } }])
  await screen.unmount()
})

it('allows an optional text field to stay empty and omits it from the submitted answers', async () => {
  const onAnswer = jest.fn()
  const textQuestion: QuestionRequestedEvent = { ...question, fields: [
    { fieldId: 'required', label: 'Required details', required: true, input: { textInput: { maxTextBytes: 100 } } },
    { fieldId: 'optional', label: 'Optional details', required: false, input: { textInput: { maxTextBytes: 1 } } },
  ] }
  const screen = await render(<DesktopQuestionForm question={textQuestion} disabled={false} onAnswer={onAnswer} />)
  await fireEvent.changeText(screen.getByLabelText('Required details'), 'Proceed')
  expect(screen.getByRole('button', { name: 'desktopAgent.answer' })).toBeEnabled()
  expect(screen.queryByRole('alert')).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(onAnswer).toHaveBeenCalledWith([{ fieldId: 'required', value: { value: { text: 'Proceed' } } }])
  await screen.unmount()
})

it.each([
  { required: true, kind: 'Chinese', value: '汉字', excess: '汉字文', maxTextBytes: 6 },
  { required: false, kind: 'Chinese', value: '汉字', excess: '汉字文', maxTextBytes: 6 },
  { required: true, kind: 'emoji', value: '😀😀', excess: '😀😀😀', maxTextBytes: 8 },
  { required: false, kind: 'emoji', value: '😀😀', excess: '😀😀😀', maxTextBytes: 8 },
])('enforces the UTF-8 limit for $kind text (required: $required) and accepts a corrected answer', async ({ required, value, excess, maxTextBytes }) => {
  const onAnswer = jest.fn()
  const textQuestion: QuestionRequestedEvent = { ...question, fields: [
    { fieldId: 'text', label: 'Details', required, input: { textInput: { maxTextBytes } } },
  ] }
  const screen = await render(<DesktopQuestionForm question={textQuestion} disabled={false} onAnswer={onAnswer} />)
  await fireEvent.changeText(screen.getByLabelText('Details'), value)
  expect(screen.getByRole('button', { name: 'desktopAgent.answer' })).toBeEnabled()
  expect(screen.queryByRole('alert')).toBeNull()

  await fireEvent.changeText(screen.getByLabelText('Details'), excess)
  expect(screen.getByLabelText('Details')).toHaveProp('value', excess)
  expect(screen.getByLabelText('Details')).toHaveProp('status', 'error')
  expect(screen.getByRole('button', { name: 'desktopAgent.answer' })).toBeDisabled()
  expect(screen.getByRole('alert')).toHaveTextContent('desktopAgent.questionTextTooLong:Details')
  expect(screen.getByLabelText('Details').props.maxLength).toBeUndefined()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(onAnswer).not.toHaveBeenCalled()

  await fireEvent.changeText(screen.getByLabelText('Details'), value)
  expect(screen.getByRole('button', { name: 'desktopAgent.answer' })).toBeEnabled()
  expect(screen.getByLabelText('Details').props.status).toBeUndefined()
  expect(screen.queryByRole('alert')).toBeNull()
  await fireEvent.press(screen.getByRole('button', { name: 'desktopAgent.answer' }))
  expect(onAnswer).toHaveBeenCalledWith([{ fieldId: 'text', value: { value: { text: value } } }])
  await screen.unmount()
})
