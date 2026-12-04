const allowedParams = new Set(['conversationId', 'messageId', 'citationId', 'excerptScope', 'documentId', 'chunkId', 'capturedAt'])

export function isSourceExcerptLink(url: URL): boolean {
  return url.protocol === 'islemind:' && url.hostname === 'source' && url.searchParams.has('excerptScope')
}

/** Accept only captured source identity; never let an excerpt link override the reader's URL. */
export function readSourceExcerptLinkParams(url: URL): Record<string, string> | undefined {
  if (!isSourceExcerptLink(url) || (url.pathname && url.pathname !== '/') || url.username || url.password || url.port || url.hash) return undefined
  const params: Record<string, string> = {}
  for (const [key, value] of url.searchParams) {
    if (!allowedParams.has(key) || key in params || !value || value.length > 240 || /[\u0000-\u001f]/.test(value)) return undefined
    params[key] = value
  }
  if (!params.conversationId || !params.messageId || !params.citationId || !['saved', 'captured'].includes(params.excerptScope)) return undefined
  if (params.capturedAt && (!Number.isFinite(Number(params.capturedAt)) || Number(params.capturedAt) < 0)) return undefined
  // The router serializes the URL and its local params hook decodes it again.
  return Object.fromEntries(Object.entries(params).map(([key, value]) => [key, encodeURIComponent(value)]))
}
