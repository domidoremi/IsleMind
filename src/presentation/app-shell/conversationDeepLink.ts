import { encodeDynamicRouteParam } from './routeParams'

export { encodeDynamicRouteParam as encodeConversationRouteParam } from './routeParams'

/** Append the saved ID as one segment to the platform's chat base URL. */
export function buildConversationDeepLink(chatBaseUrl: string, conversationId: string): string {
  const url = new URL(chatBaseUrl)
  url.pathname += `/${encodeURIComponent(encodeDynamicRouteParam(conversationId))}`
  return url.href
}
