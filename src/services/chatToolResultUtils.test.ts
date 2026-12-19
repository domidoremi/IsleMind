import type { MessageUsage } from '@/types/chatContracts'
import { mergeUsage } from './chatToolResultUtils'

jest.mock('@/modules/providers', () => ({ stripProviderTextToolCallBlocks: jest.fn() }))
jest.mock('@/modules/integrations', () => ({ MCP_TOOL_CALL_TAG: 'mcp', resolveMcpConversationToolIdentity: jest.fn() }))
jest.mock('@/bootstrap/workflowToolCallTrace', () => ({ stripWorkflowToolRequestBlocks: jest.fn() }))
jest.mock('@/core', () => ({ redactSensitiveText: jest.fn(), formatToolBlocks: jest.fn() }))

describe('mergeUsage', () => {
  it.each([
    [10, 7],
    [10, undefined],
    [undefined, 7],
    [undefined, undefined],
  ])('includes both responses when their totals are %s and %s', (baseTotal, extraTotal) => {
    const base: MessageUsage = Object.freeze({ source: 'provider', inputTokens: 6, outputTokens: 4, totalTokens: baseTotal })
    const extra: MessageUsage = Object.freeze({ source: 'provider', inputTokens: 4, outputTokens: 3, totalTokens: extraTotal })

    expect(mergeUsage(base, extra)).toEqual({
      source: 'provider', inputTokens: 10, outputTokens: 7, totalTokens: 17,
    })
  })

  it('preserves explicit provider totals and aggregates their optional breakdowns', () => {
    expect(mergeUsage({
      source: 'provider', inputTokens: 6, outputTokens: 4, totalTokens: 12,
      cacheCreationInputTokens: 1, cacheReadInputTokens: 2, cachedInputTokens: 3, reasoningTokens: 2,
    }, {
      source: 'provider', inputTokens: 4, outputTokens: 3, totalTokens: 9,
      cacheCreationInputTokens: 2, cacheReadInputTokens: 1, cachedInputTokens: 3, reasoningTokens: 2,
    })).toEqual({
      source: 'provider', inputTokens: 10, outputTokens: 7, totalTokens: 21,
      cacheCreationInputTokens: 3, cacheReadInputTokens: 3, cachedInputTokens: 6, reasoningTokens: 4,
    })
  })

  it('retains an explicit zero total while counting the other response', () => {
    expect(mergeUsage({ source: 'provider', inputTokens: 6, outputTokens: 4, totalTokens: 0 }, {
      source: 'provider', inputTokens: 4, outputTokens: 3,
    })?.totalTokens).toBe(7)
  })

  it('keeps missing counts unknown and marks mixed sources as estimated', () => {
    expect(mergeUsage({ source: 'provider' }, { source: 'estimated' })).toEqual({
      source: 'estimated', inputTokens: undefined, outputTokens: undefined, totalTokens: undefined,
    })
  })

  it('returns the available usage unchanged when the other response has none', () => {
    const usage: MessageUsage = { source: 'provider', totalTokens: 10 }
    expect(mergeUsage(usage, undefined)).toBe(usage)
    expect(mergeUsage(undefined, usage)).toBe(usage)
    expect(mergeUsage(undefined, undefined)).toBeUndefined()
  })
})
