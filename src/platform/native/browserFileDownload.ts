/** Dispatches a local browser download; the browser owns the final save. */
export function downloadBrowserTextFile(text: string, filename: string, mimeType: string): string {
  const uri = URL.createObjectURL(new Blob([text], { type: mimeType }))
  let link: HTMLAnchorElement | undefined
  try {
    link = document.createElement('a')
    link.href = uri
    link.download = filename
    document.body.appendChild(link)
    link.click()
    return uri
  } finally {
    try { link?.remove() } finally {
      // Download dispatch is synchronous; the browser consumes the URL later.
      setTimeout(() => URL.revokeObjectURL(uri), 30_000)
    }
  }
}
