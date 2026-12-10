import { estimateTextTokens, type ToolContentBlock } from '@/core'
import { normalizeMcpToolContent } from '@/modules/integrations'
import { formatToolBlocks } from '@/services/chatToolResultUtils'

import { createContextArtifactPolicy, createInMemoryContextArtifactStore } from './contextArtifactPolicy'
import { createToolOutputContextPolicy } from './toolOutputContextPolicy'

function setup(artifactId = 'tool-output-artifact') {
  const artifacts = createContextArtifactPolicy({
    store: createInMemoryContextArtifactStore(),
    estimateTextTokens,
    now: () => 1_000,
    id: () => artifactId,
  })
  const policy = createToolOutputContextPolicy({ artifacts, estimateTextTokens, outputTruncatedLabel: () => '[output truncated]' })
  return { artifacts, policy }
}

it.each([undefined, 'Report entry'])('counts resource URIs when their body is %s', text => {
  const { artifacts, policy } = setup()
  const blocks = normalizeMcpToolContent([0, 1].map(index => ({
    type: 'resource', uri: `file:///${index}/${'part/'.repeat(810)}`, ...(text ? { text } : {}),
  })))
  const result = policy.truncate(blocks, 1200, { conversationId: 'chat-resource-budget' })

  expect(estimateTextTokens(formatToolBlocks(result.blocks))).toBeLessThanOrEqual(1200)
  expect(result.artifactPointers).toHaveLength(1)
  expect(result.blocks.every(block => !blocks.some(original => original.uri === block.uri))).toBe(true)
  expect(artifacts.readContextArtifact({ pointer: result.artifactPointers[0], conversationId: 'chat-resource-budget' }))
    .toBe(formatToolBlocks(blocks))
})

it('charges cumulative URI and separator costs without shortening resource identities', () => {
  const { policy } = setup()
  const blocks = normalizeMcpToolContent([0, 1, 2].map(index => ({
    type: 'resource', uri: `file:///${index}/${'segment/'.repeat(240)}`, text: 'Entry',
  })))
  const originalUris = blocks.map(block => block.uri)
  const result = policy.truncate(blocks, 1200, { conversationId: 'chat-resource-budget' })
  const keptUris = result.blocks.filter(block => originalUris.includes(block.uri)).map(block => block.uri)

  expect(keptUris.length).toBeGreaterThan(0)
  expect(keptUris.length).toBeLessThan(originalUris.length)
  expect(result.blocks.filter(block => block.type === 'resource').every(block =>
    originalUris.includes(block.uri) || result.artifactPointers.some(pointer => pointer.uri === block.uri))).toBe(true)
  expect(estimateTextTokens(formatToolBlocks(result.blocks))).toBeLessThanOrEqual(1200)
})

it('retains a complete short URI and truncates its body within the rendered budget', () => {
  const { artifacts, policy } = setup()
  const text = 'Detailed report entry. '.repeat(600)
  const result = policy.truncate([{ type: 'resource', uri: 'file:///report.txt', text }], 1200, { conversationId: 'chat-resource-budget' })
  const resource = result.blocks.find(block => block.uri === 'file:///report.txt')

  expect(resource).toBeDefined()
  expect(resource?.text?.length).toBeGreaterThan(0)
  expect(resource?.text?.length).toBeLessThan(text.length)
  expect(estimateTextTokens(formatToolBlocks(result.blocks))).toBeLessThanOrEqual(1200)
  expect(artifacts.readContextArtifact({ pointer: result.artifactPointers[0], conversationId: 'chat-resource-budget' }))
    .toBe(`file:///report.txt\n${text}`)
})

it('uses the existing truncation label when no artifact scope is available', () => {
  const { policy } = setup()
  const uri = `file:///${'part/'.repeat(810)}`
  const result = policy.truncate([{ type: 'resource', uri }, { type: 'text', text: 'Later report summary' }], 128)

  expect(result.artifactPointers).toEqual([])
  expect(formatToolBlocks(result.blocks)).toContain('[output truncated]')
  expect(result.blocks.some(block => block.uri)).toBe(false)
  expect(formatToolBlocks(result.blocks)).toContain('Later report summary')
  expect(estimateTextTokens(formatToolBlocks(result.blocks))).toBeLessThanOrEqual(128)
})

it('keeps the marker within the budget when a full artifact pointer does not fit', () => {
  const { artifacts, policy } = setup('artifact-' + 'segment/'.repeat(60))
  const content = 'Long tool output. '.repeat(600)
  const result = policy.truncate([{ type: 'text', text: content }], 128, { conversationId: 'chat-resource-budget' })

  expect(result.artifactPointers).toHaveLength(1)
  expect(formatToolBlocks(result.blocks)).toContain('[output truncated]')
  expect(estimateTextTokens(formatToolBlocks(result.blocks))).toBeLessThanOrEqual(128)
  expect(artifacts.readContextArtifact({ pointer: result.artifactPointers[0], conversationId: 'chat-resource-budget' })).toBe(content)
})

it('includes image placeholders in the rendered budget and preserves retained image fields', () => {
  const { policy } = setup()
  const images: ToolContentBlock[] = Array.from({ length: 63 }, (_, index) => ({
    type: 'image', mimeType: `image/png;variant=${index}`, data: `image-${index}`,
  }))
  const result = policy.truncate([{ type: 'text', text: 'Observation' }, ...images], 256, { conversationId: 'chat-resource-budget' })
  const retained = result.blocks.filter(block => block.type === 'image')

  expect(retained.length).toBeGreaterThan(0)
  expect(retained.length).toBeLessThan(images.length)
  for (const image of retained) expect(images).toContainEqual(image)
  expect(estimateTextTokens(formatToolBlocks(result.blocks))).toBeLessThanOrEqual(256)
})

it('preserves short blocks and exact deduplication without creating an artifact', () => {
  const { policy } = setup()
  const blocks: ToolContentBlock[] = [
    { type: 'resource', uri: 'file:///report.txt', text: 'Report entry' },
    { type: 'text', text: 'Summary 🙂' },
    { type: 'image', mimeType: 'image/png', data: 'image-data' },
  ]
  const result = policy.truncate([...blocks, blocks[0]], 1200, { conversationId: 'chat-resource-budget' })

  expect(result.blocks).toEqual(blocks)
  expect(result.artifactPointers).toEqual([])
  expect(result.deduplicatedBlockCount).toBe(1)
})

it.each(['text', 'resource'] as const)('does not split emoji when truncating a %s body', type => {
  const { policy } = setup()
  const text = '中' + '🙂'.repeat(1000)
  const uri = type === 'resource' ? 'file:///report.txt' : undefined
  const result = policy.truncate([{ type, text, ...(uri ? { uri } : {}) }], 128)
  const body = result.blocks.find(block => block.type === type)?.text ?? ''

  expect(body.length).toBeGreaterThan(1)
  expect(body.length).toBeLessThan(text.length)
  expect(text.startsWith(body)).toBe(true)
  expect(Buffer.from(body, 'utf8').toString('utf8')).toBe(body)
  if (uri) expect(result.blocks.find(block => block.type === type)?.uri).toBe(uri)
  expect(estimateTextTokens(formatToolBlocks(result.blocks))).toBeLessThanOrEqual(128)
})

it('does not split emoji when the truncation label itself exceeds the budget', () => {
  const { artifacts } = setup()
  const policy = createToolOutputContextPolicy({
    artifacts,
    estimateTextTokens,
    outputTruncatedLabel: () => '中' + '🙂'.repeat(1000),
  })
  const result = policy.truncate([{ type: 'text', text: 'Detailed report entry. '.repeat(600) }], 128)
  const rendered = formatToolBlocks(result.blocks)

  expect(rendered).toContain('🙂')
  expect(Buffer.from(rendered, 'utf8').toString('utf8')).toBe(rendered)
  expect(estimateTextTokens(rendered)).toBeLessThanOrEqual(128)
})
