import { HISTORY_ASSISTANT_SLICE_SIZE as SLICE_SIZE, scanHistoryAssistantDiagnostic } from './historyAssistantDiagnostics'
import type { HistoryTextSource } from './historyTextSearch'

const LONG_TEXT = 'a'.repeat(2 * SLICE_SIZE)

function scan(source: HistoryTextSource) {
  const iterator = scanHistoryAssistantDiagnostic(source)
  let yields = 0
  let result = iterator.next()
  while (!result.done) {
    yields++
    result = iterator.next()
  }
  return { diagnostic: result.value, yields }
}

it.each([
  ['an embedded context marker', 'prefix "missingEvidence" : [] suffix', true],
  ['a fenced diagnostic', '```JSON\n{"sourceCount":2,"citationCount":1,"confidence":0.5}\n```', true],
  ['an Android receipt', '{"target":"alarm","opened":true,"hour":6,"minutes":30}', true],
  ['an unrelated example', '```json\n{"answer":true}\n```', false],
  ['an incomplete Android lookalike', '{"target":"alarm","opened":true}', false],
])('uses the existing guard for short output: %s', (_name, text, diagnostic) => {
  expect(scan(text)).toEqual({ diagnostic, yields: 0 })
})

it.each(['contextPrompt', 'missingEvidence', 'fallbackReasons'])('reads %s across slices and across a long gap before the colon', key => {
  const prefix = 'a'.repeat(2 * SLICE_SIZE - 4)
  const gap = '\u3000'.repeat(2 * SLICE_SIZE)
  expect(scan(`${prefix}"${key}"${gap}: "internal"`)).toEqual({ diagnostic: true, yields: 4 })
  expect(scan(`${prefix}"${key}"${gap}. not a diagnostic`)).toEqual({ diagnostic: false, yields: 4 })
})

it('recognizes an overlapping, mixed-case warning across slices without consuming a distant suffix', () => {
  const prefix = `${'a'.repeat(SLICE_SIZE - 7)}islem`
  const gap = '\t'.repeat(2 * SLICE_SIZE)
  expect(scan(`${prefix}ISLEMIND MOBILE RUNTIME.${gap}mCp stdIo is disabled ${LONG_TEXT}`)).toEqual({ diagnostic: true, yields: 3 })
  expect(scan(`${prefix}ISLEMIND MOBILE RUNTIME.${gap}! MCP stdio is disabled`)).toEqual({ diagnostic: false, yields: 3 })
})

it.each([
  ['an escaped settings key', String.raw`"theme\u0049d":"system"`],
  ['a literal nested settings key', '"other":{"memoryEnabled":true}'],
  ['the full evidence signature', '"sourceCount":2,"citationCount":1,"confidence":0.5'],
  ['an Android open result', '"target":"alarm","opened":true'],
  ['an Android request result with an escaped target', String.raw`"target":"calendar-\u0074odo","requestSent":true,"opened":false`],
  ['an escaped context key', String.raw`"\u0063ontextPrompt":null`],
])('hides a long whole object with %s', (_name, keys) => {
  // Separate the object fences from the contents by more than a slice.
  const space = '\r\u00a0'.repeat(SLICE_SIZE)
  const text = `${space}\`\`\`JSONc${space}{"long":"${LONG_TEXT}",${keys}}${space}\`\`\`${space}`
  expect(scan(text).diagnostic).toBe(true)
  expect(scan(`${text} public suffix`).diagnostic).toBe(false)
})

it('preserves unrelated large JSON including strings and nested records with lookalike evidence keys', () => {
  const text = JSON.stringify({ text: LONG_TEXT, readme: '"confidence":', sourceCount: 1, details: { citationCount: 1, confidence: 1 } })
  expect(scan(text)).toEqual({ diagnostic: false, yields: 2 })
  expect(scan(`Example: {"themeId":"light","example":"${LONG_TEXT}"}`).diagnostic).toBe(false)
})

it('retains distant evidence keys until the whole object ends', () => {
  const text = `{"sourceCount":1,"summary":"${LONG_TEXT}","citationCount":1,"other":"${LONG_TEXT}","confidence":1}`
  expect(scan(text)).toEqual({ diagnostic: true, yields: 4 })
  expect(scan(text.replace('citationCount', 'total'))).toEqual({ diagnostic: false, yields: 4 })
})

it('does not combine evidence fields from separate objects', () => {
  const first = `{"sourceCount":1,"summary":"${LONG_TEXT}"}`
  const second = '{"citationCount":1,"confidence":0.5}'
  expect(scan(`${first}\n${second}`).diagnostic).toBe(false)
  expect(scan(`\`\`\`json\n${first}\n${second}\n\`\`\``).diagnostic).toBe(false)
  const complete = first.replace('}', ',"citationCount":1,"confidence":0.5}')
  expect(scan(`${complete}\n${second}`).diagnostic).toBe(false)
  expect(scan(`${complete.slice(0, -1)}]`).diagnostic).toBe(false)
})

it('preserves raw marker behavior independently of the single-root check', () => {
  const prefix = `{"summary":"${LONG_TEXT}"}`
  expect(scan(`${prefix}\n{"memoryEnabled":true}`).diagnostic).toBe(true)
  expect(scan(`${prefix}\nmore: "missingEvidence": []`).diagnostic).toBe(true)
})

it.each([
  ['an unsupported target', '"target":"sidebar","opened":true'],
  ['an invalid target suffix', '"target":"alarm" /* invalid */,"opened":true'],
  ['a false status', '"target":"alarm","opened":false,"requestSent":false'],
  ['a string status', '"target":"alarm","opened":"true"'],
  ['a non-literal status', '"target":"alarm","opened":trueField'],
  ['an invalid status suffix', '"target":"alarm","opened":true /* invalid */'],
  ['a nested status', '"target":"alarm","nested":{"opened":true}'],
  ['a nested target', '"opened":true,"nested":{"target":"alarm"}'],
  ['an overwritten target', '"target":"alarm","opened":true,"target":"sidebar"'],
  ['an overwritten status', '"target":"alarm","requestSent":true,"requestSent":false'],
])('preserves a long Android lookalike with %s', (_name, keys) => {
  expect(scan(`{"summary":"${LONG_TEXT}",${keys}}`).diagnostic).toBe(false)
})

it('recognizes an Android target and literal true spanning different slice boundaries', () => {
  const start = '{"summary":"'
  const targetStart = '","target":"calendar-'
  const targetEnd = 'event","requestSent":'
  const text = `${start}${'a'.repeat(SLICE_SIZE - start.length - targetStart.length)}${targetStart}${targetEnd}${' '.repeat(SLICE_SIZE - targetEnd.length - 2)}true}`
  expect(scan(text)).toEqual({ diagnostic: true, yields: 2 })
})

it('does not check ahead of the scheduled slice or publish a negative result before reaching the end', () => {
  const text = `${LONG_TEXT}${LONG_TEXT}"fallbackReasons": []`
  const slice = jest.fn((start: number, end: number) => text.slice(start, end))
  const source = { length: text.length, slice, charCodeAt: (index: number) => text.charCodeAt(index) }
  const iterator = scanHistoryAssistantDiagnostic(source)
  for (let step = 0; step < 4; step++) {
    expect(iterator.next().done).toBe(false)
    expect(slice).toHaveBeenCalledTimes(step + 1)
    expect(slice).toHaveBeenLastCalledWith(step * SLICE_SIZE, (step + 1) * SLICE_SIZE)
  }
  expect(iterator.next()).toEqual({ done: true, value: true })
})
