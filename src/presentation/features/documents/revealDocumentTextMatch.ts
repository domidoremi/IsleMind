import type { DocumentTextMatch } from './documentTextSearch'

/** Measure the real wrapped text without changing the textarea value or its undo history. */
export function revealDocumentTextMatch(input: HTMLTextAreaElement, match: DocumentTextMatch) {
  const document = input.ownerDocument
  const computed = document?.defaultView?.getComputedStyle(input)
  if (!computed || !document.body) return
  const mirror = document.createElement('div')
  const marker = document.createElement('span')
  for (const property of ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant', 'fontStretch', 'lineHeight',
    'fontKerning', 'fontFeatureSettings', 'fontVariationSettings', 'letterSpacing', 'wordSpacing', 'textTransform',
    'textIndent', 'textAlign', 'direction', 'tabSize', 'whiteSpace', 'wordBreak', 'overflowWrap',
    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'] as const) mirror.style[property] = computed[property]
  Object.assign(mirror.style, { position: 'fixed', visibility: 'hidden', pointerEvents: 'none', left: '0', top: '0',
    width: `${input.clientWidth}px`, boxSizing: 'border-box', border: '0', margin: '0' })
  mirror.setAttribute('aria-hidden', 'true')
  mirror.textContent = input.value.slice(0, match.start)
  marker.textContent = input.value.slice(match.start, match.end) || '\u200b'
  mirror.append(marker, document.createTextNode(input.value.slice(match.end)))
  document.body.appendChild(mirror)
  try {
    const bounds = mirror.getBoundingClientRect()
    const target = marker.getClientRects()[0] ?? marker.getBoundingClientRect()
    const lineHeight = Number.parseFloat(computed.lineHeight) || Number.parseFloat(computed.fontSize) * 1.2
    input.scrollTop = Math.max(0, target.top - bounds.top - (input.clientHeight - lineHeight) / 2)
    input.scrollLeft = Math.max(0, target.left - bounds.left - (input.clientWidth - Math.min(target.width, input.clientWidth)) / 2)
  } finally {
    mirror.remove()
  }
}
