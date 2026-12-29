import { DOCUMENT_BODY_LIMIT, DOCUMENT_TITLE_LIMIT } from './document'
import { documentDraftFromTextFile, DocumentTextImportError } from './documentTextImport'

it.each(['md', 'markdown', 'txt', 'MD', 'Markdown'])('imports .%s without changing whitespace or attaching context', extension => {
  const body = '  # 草稿\r\n\r\n**résumé** 🏝️  \r\n後記\n'
  expect(documentDraftFromTextFile('  计划  .' + extension, body, 'Untitled')).toEqual({ title: '计划', body })
})

it.each(['', '\uFEFF', '\uFEFF  first\r\nsecond\n', '\n\uFEFFcontent'])('removes only an initial UTF-8 BOM from %j', text => {
  expect(documentDraftFromTextFile('note.txt', text, 'Untitled').body).toBe(text.replace(/^\uFEFF/, ''))
})

it.each(['.md', ' .txt', '/dir/.markdown', 'C:\\folder\\.MD'])('uses the localized untitled name for %j', name => {
  expect(documentDraftFromTextFile(name, '', '无标题文档').title).toBe('无标题文档')
})

it('uses only the basename and truncates a long title without splitting an emoji', () => {
  const title = 'a'.repeat(DOCUMENT_TITLE_LIMIT - 1)
  expect(documentDraftFromTextFile('C:\\folder\\' + title + '🏝️.md', '', 'Untitled').title).toBe(title)
  expect(documentDraftFromTextFile('/dir/plan.v2.txt', '', 'Untitled').title).toBe('plan.v2')
})

it('retains the entire allowed body and refuses to silently truncate a larger one', () => {
  const body = '文'.repeat(DOCUMENT_BODY_LIMIT)
  expect(documentDraftFromTextFile('note.md', '\uFEFF' + body, 'Untitled').body).toBe(body)
  expect(() => documentDraftFromTextFile('note.md', body + 'a', 'Untitled')).toThrow(expect.objectContaining({ reason: 'too-large' }))
})

it.each(['note.pdf', 'note.md.exe', 'note', 'note.txt '])('rejects unsupported file %j', name => {
  expect(() => documentDraftFromTextFile(name, 'content', 'Untitled')).toThrow(expect.objectContaining({ reason: 'unsupported-type' }))
})

it('rejects NUL-containing input rather than creating an apparent binary document', () => {
  expect(() => documentDraftFromTextFile('note.txt', 'part\0tail', 'Untitled')).toThrow(DocumentTextImportError)
})
