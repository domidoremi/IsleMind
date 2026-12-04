/** Expo encodes an href param once, then decodes it in both path matching and useLocalSearchParams. */
export function encodeDynamicRouteParam(id: string): string {
  // Escape dot-only IDs as well so URL parsing does not remove the segment.
  return id === '.' || id === '..' ? '%2E'.repeat(id.length) : encodeURIComponent(id)
}
