import { sanitizeTraceDisplayText } from './trace'

describe('trace display privacy', () => {
  it('removes the whole nested tool payload and preserves the public result', () => {
    expect(sanitizeTraceDisplayText(
      '<tool_call>Outer payload. <tool_call>Inner payload.</tool_call> Still private.</tool_call> Operation completed.',
      120,
    )).toBe('Operation completed.')
  })

  it('does not let a mismatched closing tag make private text visible', () => {
    expect(sanitizeTraceDisplayText(
      'Operation started. <tool_call><islemind_mcp_call>Inner payload.</tool_call> Still private.</islemind_mcp_call>',
      120,
    )).toBe('Operation started.')
  })
})
