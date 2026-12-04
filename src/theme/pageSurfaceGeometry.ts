import type { ThemeDesignTokens } from './themeTokens'

/** Shared page geometry; colors and interaction policy still come from the theme. */
export function pageSurfaceGeometry(
  design: ThemeDesignTokens,
  role: 'reading' | 'support' | 'task' | 'panel',
  explicitRadius?: number,
) {
  const radii = design.semantic.radius
  const reading = role === 'reading'
  const base = explicitRadius ?? (reading ? radii.large : role === 'support' ? radii.extraLarge : radii.large)
  const radius = Math.max(0, Number.isFinite(base) ? base : radii.large)
  if (design.family === 'minimal') {
    return { borderRadius: Math.min(radius, reading ? radii.small : radii.medium) }
  }
  if (design.family === 'monet') {
    return {
      borderRadius: radius,
      borderTopLeftRadius: radius * 1.4,
      borderTopRightRadius: radius * 0.7,
      borderBottomRightRadius: radius * 1.5,
      borderBottomLeftRadius: radius * 0.8,
    }
  }
  if (design.family === 'animal-island-ui') {
    const edge = Math.min(radius, reading ? 6 : 8)
    return { borderRadius: edge, borderBottomRightRadius: reading ? edge : Math.min(radius, 18) }
  }
  return { borderRadius: radius }
}
