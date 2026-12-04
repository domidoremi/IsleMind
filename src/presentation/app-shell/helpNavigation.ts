type HelpStack = { routes: readonly { name: string }[]; index?: number }

export function helpSessionHasContents(stack: HelpStack): boolean {
  for (let index = stack.index ?? stack.routes.length - 1; index >= 0; index -= 1) {
    const name = stack.routes[index]?.name
    if (name === 'help/index') return true
    if (name !== 'help/[slug]') return false
  }
  return false
}

/** Close this contiguous reading session, retaining its caller and local draft. */
export function helpCloseCount(stack: HelpStack): number {
  const index = stack.index ?? stack.routes.length - 1
  let previous = index
  while (previous >= 0 && ['help/index', 'help/[slug]'].includes(stack.routes[previous]?.name)) previous -= 1
  return previous >= 0 ? index - previous : 0
}
