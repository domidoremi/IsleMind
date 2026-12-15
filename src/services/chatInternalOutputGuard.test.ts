import type { Message } from '@/types/chatContracts'
import { st } from '@/i18n/service'
import { internalOutputHiddenMessage, sanitizeInternalChatOutputText, sanitizeMessageInternalOutput } from './chatInternalOutputGuard'

function assistantReply(text: string): Message {
  return { id: 'answer', role: 'assistant', content: text, responseText: text, timestamp: 1, status: 'done' }
}

it.each([
  ['plain text with long interior spacing', `Summary: ${' '.repeat(16 * 1024)}Done.`],
  ['ordinary fenced code', '```json\n{"example":true}\n\t```'],
  ['ordinary XML and escaped protocol examples', '```xml\n<example>Keep this.</example>\n```\n\nUse `&lt;think&gt;` in documentation.'],
])('preserves ordinary assistant output: %s', (_name, text) => {
  const message = assistantReply(text)
  expect(sanitizeMessageInternalOutput(message)).toBe(message)
  expect(sanitizeInternalChatOutputText(text)).toBe(text)
})

it.each([
  ['thinking', '<THINK>Outer thinking. <think>Inner thinking.</THINK> Still private.</think>'],
  ['tool', '<tool_call>Outer payload. <tool_call>Inner payload.</tool_call> Still private.</tool_call>'],
  ['model operation', '<islemind_tool_call>Outer action. <tool_call>Inner action.</tool_call> Still private.</islemind_tool_call>'],
  ['delegation', '<IsleMind_Delegate>Outer task. <tool_call>Inner action.</tool_call> Still private.</islemind_delegate>'],
])('removes the whole nested %s block and keeps the answer', (_name, block) => {
  expect(sanitizeInternalChatOutputText(`${block} Visible reply.`)).toBe('Visible reply.')
})

it.each(['islemind_tool_call', 'islemind_delegate'])('keeps streaming %s hidden while its body is incomplete', tag => {
  const prefix = 'Visible reply. '
  for (const frame of [`<${tag}`, `<${tag}>private input`, `<${tag}>private input</islemind_`]) {
    expect(sanitizeInternalChatOutputText(prefix + frame)).toBe(prefix)
  }
})

it('hides the entire unsupported channel envelope', () => {
  const text = 'Synthetic prefix <|channel|>analysis Synthetic private reasoning. <|channel|>final Synthetic reply.'
  expect(sanitizeInternalChatOutputText(text)).toBe('')
})

it('removes a status preamble that follows a private tool block', () => {
  const text = '<tool_call>Synthetic payload.</tool_call>\nThinking:...\nVisible reply.'
  expect(sanitizeInternalChatOutputText(text)).toBe('Visible reply.')
})

it('does not expose protocol text decoded from an Android receipt label', () => {
  const text = String.raw`{"target":"alarm","opened":true,"hour":6,"minutes":30,"message":"Wake up \u003cthink\u003eSynthetic private label\u003c/think\u003e","diagnosticField":"Synthetic internal receipt field"}`
  const visible = sanitizeInternalChatOutputText(text)
  expect(visible).toContain('06:30')
  expect(visible).toContain('Wake up')
  expect(visible).not.toContain('Synthetic private label')
  expect(visible).not.toContain('Synthetic internal receipt field')
})

it.each(['', '<think>private preamble</think>\nThinking: ...\n'])('keeps the system confirmation in an alarm receipt after %j', prefix => {
  const receipt = { target: 'alarm', opened: true, hour: 6, minutes: 30, message: 'Wake up <think>private label', diagnosticField: 'private metadata' }
  const messageSuffix = st('androidTool.alarmMessageSuffix', { message: 'Wake up' })
  expect(sanitizeInternalChatOutputText(`${prefix}\`\`\`json\n${JSON.stringify(receipt)}\n\`\`\``))
    .toBe(st('androidTool.alarmIntentOpened', { time: '06:30', messageSuffix }))
})

it('keeps a legacy alarm receipt intact when a private block follows it', () => {
  const receipt = { target: 'alarm', opened: true, hour: 6, minutes: 30, message: 'Wake up <think>private label "}', details: { marker: 'private metadata' } }
  const text = `<think>private preamble</think>\n\`\`\`json\n${JSON.stringify(receipt)}\n\`\`\`\n<tool_call>private tail with }</tool_call>`
  const messageSuffix = st('androidTool.alarmMessageSuffix', { message: 'Wake up' })
  expect(sanitizeInternalChatOutputText(text)).toBe(st('androidTool.alarmIntentOpened', { time: '06:30', messageSuffix }))
})

it.each(['```json', '```JSONc', '```'])('hides a fenced diagnostic that requires JSON parsing (%s)', opening => {
  const text = ` \n${opening}\n{"sourceCount":2,"citationCount":1,"confidence":0.5}\n\t\u00a0\u3000\x60\x60\x60\r\n `
  const hidden = internalOutputHiddenMessage()
  expect(sanitizeMessageInternalOutput(assistantReply(text))).toMatchObject({ content: hidden, responseText: hidden })
  expect(sanitizeInternalChatOutputText(text)).toBe(hidden)
})
