import { summarizeWorkArtifact, validateWorkArtifactQuality } from './workArtifact'

const template = [
  '## Summary', '- Example summary',
  '## Decision log', '- Example decision',
  '## Action items', '- Next step: Verify sample output',
  '## Risks', '- Example risk',
  '## Open questions', '- Example question',
  '## Evidence', '- Example evidence',
]

it.each(['-', '*', '+', '•', '1.', '2)', '3、', ''])('preserves a %s checklist and continues only pending actions after copying', marker => {
  const summary = summarizeWorkArtifact(template.join('\n').replace('- Next step: Verify sample output', [
    marker + ' [x] Owner: Lee / Next step: Publish the note / Due: Friday',
    marker + ' [X] Verify publication',
    marker + ' [ ] Next step: Check the receipt',
    marker + ' [ ]',
  ].join('\n')))
  expect(summary.sections[2].items.map(item => [item.text, item.lineNumber])).toEqual([
    ['[x] Owner: Lee / Next step: Publish the note / Due: Friday', 6],
    ['[X] Verify publication', 7],
    ['[ ] Next step: Check the receipt', 8],
  ])
  expect(summary.sections[2].items[0]).toMatchObject({ owner: 'Lee', due: 'Friday' })
  expect(summary.sections[2].items[0].nextStep).toBeUndefined()
  expect(summary).toMatchObject({ actionItemCount: 3, executableActionCount: 1, primaryNextStep: 'Check the receipt' })
  expect(validateWorkArtifactQuality(summary).ok).toBe(true)
  expect(summary.followUpPrompt).not.toContain('Publish')
  const copied = summarizeWorkArtifact(summary.shareableText)
  expect(copied.shareableText).toBe(summary.shareableText)
  expect(copied.primaryNextStep).toBe(summary.primaryNextStep)
  expect(copied.executableActionCount).toBe(1)
})

it('distinguishes compact CJK checklist items from headings and Markdown links', () => {
  const summary = summarizeWorkArtifact([
    '摘要', '- 反馈', '行动项', '[x]下一步：发布通知', '[ ]下一步：核对回执', '- [x](link) 验证引用',
  ].join('\n'))
  expect(summary).toMatchObject({ actionItemCount: 3, executableActionCount: 2, primaryNextStep: '核对回执' })
  expect(summary.shareableText).toContain('- [x]下一步：发布通知')
  expect(summary.shareableText).toContain('- [x](link) 验证引用')
})

it('recomputes the checklist from the copied body, ignoring the old next step and continuation prompt', () => {
  const original = summarizeWorkArtifact(template.join('\n').replace('- Next step:', '- [ ] Next step:'))
  const edited = original.handoffText.replace('- [ ] Next step:', '- [x] Next step:')
  const summary = summarizeWorkArtifact(edited)
  expect(summary).toMatchObject({ actionItemCount: 1, executableActionCount: 0, quality: 'partial' })
  expect(summary.sections[2].items[0].lineNumber).toBe(edited.split('\n').indexOf('- [x] Next step: Verify sample output') + 1)
  expect(summary.shareableText).toBe(original.shareableText.replace('[ ]', '[x]'))
  expect(summary.followUpPrompt).not.toContain('Verify sample output')
  expect(validateWorkArtifactQuality(summary).ok).toBe(false)
})

it('chooses an executable pending action over a checked step and an unassigned note', () => {
  const summary = summarizeWorkArtifact([
    '## Action items: [x] Next step: Publish', '- [ ] Owner: Lee', '- [ ] Verify the receipt',
    '## Open questions', '- Follow-up?',
  ].join('\n'))
  expect(summary.executableActionCount).toBe(1)
  expect(summary.primaryNextStep).toBe('Verify the receipt')
})

it.each([
  { language: 'en', headings: ['Summary', 'Action items'], review: 'Review', avoid: 'Do not repeat' },
  { language: 'zh-CN', headings: ['摘要', '行动项'], review: '核对', avoid: '不要重复执行' },
  { language: 'ja', headings: ['要約', 'アクション項目'], review: '確認', avoid: '再実行しない' },
])('offers review rather than execution for an entirely checked $language list', ({ language, headings, review, avoid }) => {
  const summary = summarizeWorkArtifact([
    headings[0], '- Draft', headings[1], '- [X] Next step: Publish the note',
    '## Evidence', '- Check example', '## Open questions', '- Which date?',
  ].join('\n'))
  expect(summary).toMatchObject({ language, quality: 'partial', executableActionCount: 0 })
  expect(summary.primaryNextStep).toContain(review)
  expect(summary.followUpPrompt).toContain(avoid)
  expect(summary.followUpPrompt).not.toContain('Publish')
  expect(summary.handoffText).toContain('- [X] Next step: Publish the note')
  expect(summarizeWorkArtifact(summary.handoffText).handoffText).toBe(summary.handoffText)
  expect(validateWorkArtifactQuality(summary, { requireCompleteCoverage: false }).ok).toBe(false)
})

it.each([
  ['Owner: Lee / Next step: Verify https://example.invalid/a/b / Due: 2026/10/03 / Trigger: on A/B', 'Verify https://example.invalid/a/b'],
  ['负责人：Lee/下一步：核对 /notes/资料/回执.md/截止：2026/10/03/触发条件：on A/B', '核对 /notes/资料/回执.md'],
  ['担当者：Lee；次の一歩：A/B を確認 | 期限：2026/10/03 / 発火条件：on A/B', 'A/B を確認'],
])('keeps slashes inside action metadata: %s', (action, nextStep) => {
  const summary = summarizeWorkArtifact(['## Summary', '- Request', '## Action items', '- ' + action].join('\n'))
  expect(summary.sections[1].items[0]).toMatchObject({ owner: 'Lee', nextStep, due: '2026/10/03', trigger: 'on A/B' })
  expect(summary.primaryNextStep).toBe(nextStep)
})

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
