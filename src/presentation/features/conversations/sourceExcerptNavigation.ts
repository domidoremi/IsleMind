import { router } from 'expo-router'
import { isSourceExcerptLink, readSourceExcerptLinkParams } from '@/presentation/app-shell/sourceExcerptLink'

/** Only the excerpt's source identity enters navigation; the reader resolves its original citation. */
export function openSourceExcerptLink(href: string): boolean {
  let url: URL
  try { url = new URL(href) } catch { return true }
  if (!isSourceExcerptLink(url)) return true
  const params = readSourceExcerptLinkParams(url)
  if (params) router.push({ pathname: '/source', params })
  return false
}
