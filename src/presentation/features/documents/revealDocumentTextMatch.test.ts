import { revealDocumentTextMatch } from './revealDocumentTextMatch'

function fixture() {
  const marker = { textContent: '', getClientRects: () => [{ top: 1010, left: 510, width: 40 }] }
  const mirror = { style: {}, textContent: '', append: jest.fn(), setAttribute: jest.fn(),
    getBoundingClientRect: () => ({ top: 10, left: 10 }), remove: jest.fn() }
  const document = { body: { appendChild: jest.fn() },
    createElement: jest.fn((tag: string) => tag === 'span' ? marker : mirror), createTextNode: (value: string) => ({ textContent: value }),
    defaultView: { getComputedStyle: () => ({ lineHeight: '20px', fontSize: '16px', whiteSpace: 'pre-wrap', direction: 'ltr', fontFamily: 'system-ui' }) } }
  const input = { ownerDocument: document, value: '🏝️ text to find after wrap', clientWidth: 300, clientHeight: 200, scrollTop: 0, scrollLeft: 0 }
  const reveal = () => revealDocumentTextMatch(input as unknown as HTMLTextAreaElement, { start: 4, end: 8 })
  return { input, mirror, marker, document, reveal }
}

it('reveals the measured wrapped line without changing the text and removes its measurement node', () => {
  const { input, mirror, marker, document, reveal } = fixture()
  const body = input.value
  reveal()
  expect(input.scrollTop).toBe(910)
  expect(input.scrollLeft).toBe(370)
  expect(input.value).toBe(body)
  expect(mirror.textContent).toBe(body.slice(0, 4))
  expect(marker.textContent).toBe(body.slice(4, 8))
  expect(mirror.style).toEqual(expect.objectContaining({ width: '300px', whiteSpace: 'pre-wrap', visibility: 'hidden', pointerEvents: 'none' }))
  expect(document.body.appendChild).toHaveBeenCalledWith(mirror)
  expect(mirror.remove).toHaveBeenCalledTimes(1)
})

it('removes the measurement node if layout fails', () => {
  const { mirror, reveal } = fixture()
  mirror.getBoundingClientRect = () => { throw new Error('Layout unavailable') }
  expect(reveal).toThrow('Layout unavailable')
  expect(mirror.remove).toHaveBeenCalledTimes(1)
})

it('does nothing for a detached non-DOM input', () => {
  expect(() => revealDocumentTextMatch({} as HTMLTextAreaElement, { start: 0, end: 0 })).not.toThrow()
})
