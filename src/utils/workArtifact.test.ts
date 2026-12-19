import { summarizeWorkArtifact, validateWorkArtifactQuality } from './workArtifact'

const template = [
  '## Summary', '- Example summary',
  '## Decision log', '- Example decision',
  '## Action items', '- Next step: Verify sample output',
  '## Risks', '- Example risk',
  '## Open questions', '- Example question',
  '## Evidence', '- Example evidence',
]

it.each([
  { name: 'backticks', open: '```markdown', close: '```' },
  { name: 'tildes', open: '~~~markdown', close: '~~~' },
  { name: 'indented backticks', open: '   ```markdown', close: '  ``` \t' },
  { name: 'indented tildes', open: ' ~~~markdown', close: '   ~~~\t' },
])('does not recognize a template fenced with $name as a work artifact', ({ open, close }) => {
  const content = ['Example only:', open, ...template, close].join('\r\n')
  const summary = summarizeWorkArtifact(content)
  expect(summary.hasWorkArtifact).toBe(false)
  expect(summary.quality).toBe('none')
  expect(summary.sections).toEqual([])
  expect(summary.itemCount).toBe(0)
  expect(summary.primaryNextStep).toBeUndefined()
  expect(validateWorkArtifactQuality(summary).ok).toBe(false)
})

it.each(['```', '~~~'])('preserves real sections and line numbers around an embedded %s example', fence => {
  const content = [
    '## Summary', '- Real summary', fence,
    '## Action items', '- Next step: Example only', fence,
    '- Continued real summary',
    '## Decision log', '- Keep the real decision',
    '## Action items', '- Next step: Verify the real result',
    '## Risks', '- Review pending',
    '## Open questions', '- Confirm schedule',
    '## Evidence', '- Saved notes',
  ].join('\n')
  const summary = summarizeWorkArtifact(content)
  expect(summary.sections.map(section => ({
    kind: section.kind,
    items: section.items.map(item => [item.text, item.lineNumber]),
  }))).toEqual([
    { kind: 'summary', items: [['Real summary', 2], ['Continued real summary', 7]] },
    { kind: 'decision', items: [['Keep the real decision', 9]] },
    { kind: 'action', items: [['Next step: Verify the real result', 11]] },
    { kind: 'risk', items: [['Review pending', 13]] },
    { kind: 'question', items: [['Confirm schedule', 15]] },
    { kind: 'evidence', items: [['Saved notes', 17]] },
  ])
  expect(summary.itemCount).toBe(7)
  expect(summary.primaryNextStep).toBe('Verify the real result')
  expect(summary.quality).toBe('complete')
  expect(validateWorkArtifactQuality(summary).ok).toBe(true)
  expect(summary.shareableText).not.toContain('Example only')
  expect(summary.handoffText).not.toContain(fence)
})

it.each([
  { name: 'four-space backtick', indent: '    ', fence: '```' },
  { name: 'tab-indented tilde', indent: '\t', fence: '~~~' },
])('ignores a $name template nested in a list and resumes real sections', ({ indent, fence }) => {
  const summary = summarizeWorkArtifact([
    '- Example only:', '', `${indent}${fence}markdown`,
    ...template.map(line => `${indent}${line}`), `${indent}${fence}`,
    '## Summary', '- Real summary',
    '## Action items', '- Next step: Verify real output',
  ].join('\n'))
  expect(summary.itemCount).toBe(2)
  expect(summary.sections.map(section => ({ kind: section.kind, line: section.items[0].lineNumber }))).toEqual([
    { kind: 'summary', line: 18 }, { kind: 'action', line: 20 },
  ])
  expect(summary.evidenceCount).toBe(0)
  expect(summary.primaryNextStep).toBe('Verify real output')
  expect(summary.handoffText).not.toContain('Example')
})

it.each([
  { open: '````markdown', short: '```', other: '~~~~', suffix: '````text', close: '`````' },
  { open: '~~~~markdown', short: '~~~', other: '````', suffix: '~~~~text', close: '~~~~~' },
])('closes $open only with a matching fence of sufficient length and no suffix', ({ open, short, other, suffix, close }) => {
  const summary = summarizeWorkArtifact([
    open, short, '## Decision log', '- Example short close',
    other, '## Risks', '- Example wrong marker',
    suffix, '## Evidence', '- Example close suffix', close,
    '## Summary', '- Actual summary',
    '## Action items', '- Next step: Verify actual output',
  ].join('\n'))
  expect(summary.itemCount).toBe(2)
  expect(summary.sections.map(section => section.kind)).toEqual(['summary', 'action'])
  expect(summary.primaryNextStep).toBe('Verify actual output')
  expect(summary.sections[0].items[0].lineNumber).toBe(13)
})

it('does not parse the remainder of an unclosed code block as work items', () => {
  const summary = summarizeWorkArtifact([
    '## Summary', '- Real summary', '```markdown', ...template,
  ].join('\n'))
  expect(summary.hasWorkArtifact).toBe(false)
  expect(summary.itemCount).toBe(1)
  expect(summary.actionItemCount).toBe(0)
  expect(summary.primaryNextStep).toBeUndefined()
})

it.each([
  { language: 'en', headings: ['1. Summary', '2. Decision log', '3. Action items', '4. Risks', '5. Open questions', '6. Evidence'], action: 'Next step: Verify output', next: 'Verify output' },
  { language: 'zh-CN', headings: ['## 摘要', '## 决策记录', '## 行动项', '## 风险', '## 待确认问题', '## 证据'], action: '下一步：核对结果', next: '核对结果' },
  { language: 'ja', headings: ['## 要約', '## 決定ログ', '## アクション項目', '## リスク', '## 確認事項', '## 根拠'], action: '次の一歩：結果を確認', next: '結果を確認' },
])('keeps unfenced $language artifacts actionable', ({ language, headings, action, next }) => {
  const summary = summarizeWorkArtifact(headings.flatMap((heading, index) => [
    heading, index === 2 ? `- ${action}` : '- Retained detail',
  ]).join('\n'))
  expect(summary.language).toBe(language)
  expect(summary.hasWorkArtifact).toBe(true)
  expect(summary.itemCount).toBe(6)
  expect(summary.primaryNextStep).toBe(next)
  expect(summary.quality).toBe('complete')
  expect(validateWorkArtifactQuality(summary).ok).toBe(true)
})

it('does not use the language of a fenced example to localize the real artifact', () => {
  const summary = summarizeWorkArtifact([
    '## Summary', '- Real summary',
    '## Action items', '- Next step: Verify output',
    '```markdown', '## 要約', '- これは例です', '```',
  ].join('\n'))
  expect(summary.language).toBe('en')
  expect(summary.itemCount).toBe(2)
  expect(summary.primaryNextStep).toBe('Verify output')
})
