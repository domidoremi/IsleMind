/** Keep a useful content canvas and switch back to the mobile menu for large type. */
export function resolveAppNavigationLayout(width: number, height: number, fontScale = 1, collapsed = false) {
  const scale = Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1
  const desktop = width / scale >= 1180 && height / scale >= 520
  const sidebarWidth = desktop ? (collapsed ? 72 : 224) * scale : 0
  return { desktop, sidebarWidth, contentWidth: Math.max(0, width - sidebarWidth) }
}
