import type { ComposerSizeMode } from './composerLongDraftState'

export type ComposerActivityState = 'idle' | 'focused' | 'typing' | 'sending'

export const COMPOSER_SIDE_CONTROL_SIZE = 44
export const COMPOSER_INPUT_MIN_HEIGHT = 48
export const COMPOSER_LARGE_HEADER_HEIGHT = 30
export const COMPOSER_TOOLBAR_HEIGHT = 40
export const COMPOSER_TOOLBAR_BOTTOM_PADDING = 6
export const COMPOSER_LARGE_MAX_VIEWPORT_RATIO = 0.46
// Leave room for a readable draft beside the model rail, tools and send target.
const COMPOSER_INLINE_MIN_WIDTH = 420
export const COMPOSER_CONTROL_ROW_GAP = 8

interface FloatingComposerGeometryInput {
  compactEditing?: boolean
  viewportWidth: number
  viewportHeight: number
  horizontalPadding: number
  /**
   * Outer width of the conversation canvas. Passed in rather than imported so
   * this module stays pure geometry: a layout import here would place a module
   * constant on the first-paint path, where Metro bundle splitting can evaluate
   * it before initialization.
   */
  readingColumnMaxWidth: number
  safeAreaTop: number
  safeAreaBottom: number
  keyboardLift: number
  measuredContentHeight: number
  lineHeight: number
  verticalPadding: number
  visualLineCount: number
  minimumMessageAreaHeight: number
  sizeMode: ComposerSizeMode
  activityState: ComposerActivityState
}

export interface FloatingComposerGeometry {
  overlayWidth: number
  horizontalInset: number
  messageInputHeight: number
  bodyViewportHeight: number
  bodyScrollEnabled: boolean
  toolbarVisible: boolean
  toolbarBottomPadding: number
  reviewExpandVisible: boolean
  largeHeightCap: number
  sideControlSize: number
  sideControlTop: number
  controlsStacked: boolean
  controlRowHeight: number
}

interface FloatingComposerWidthInput {
  viewportWidth: number
  horizontalPadding: number
  readingColumnMaxWidth: number
  sizeMode: ComposerSizeMode
  activityState: ComposerActivityState
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, value))
}

/**
 * The composer shares the canvas reading column, so a wide window keeps the
 * input aligned with the transcript instead of stretching to both screen edges.
 */
export function resolveFloatingComposerWidth({
  viewportWidth,
  horizontalPadding,
  readingColumnMaxWidth,
  sizeMode,
  activityState,
}: FloatingComposerWidthInput): number {
  const columnWidth = Math.min(viewportWidth, Math.max(0, readingColumnMaxWidth))
  const fullWidth = Math.max(0, columnWidth - Math.max(8, horizontalPadding) * 2)
  // Narrow canvases need the full row for model, reasoning, tools and send.
  if (viewportWidth < 430 || sizeMode !== 'compact' || activityState !== 'idle') return fullWidth
  const idleTarget = viewportWidth < 430
    ? viewportWidth - 84
    : viewportWidth * 0.58
  return Math.min(fullWidth, Math.max(248, Math.min(idleTarget, 520)))
}

export function resolveFloatingComposerGeometry(
  input: FloatingComposerGeometryInput,
): FloatingComposerGeometry {
  const overlayWidth = resolveFloatingComposerWidth(input)
  const controlsStacked = overlayWidth < COMPOSER_INLINE_MIN_WIDTH
  const controlRowHeight = controlsStacked ? COMPOSER_SIDE_CONTROL_SIZE + COMPOSER_CONTROL_ROW_GAP : 0
  const horizontalInset = Math.max(0, (input.viewportWidth - overlayWidth) / 2)
  const contentHeight = Number.isFinite(input.measuredContentHeight) &&
    input.measuredContentHeight > 0
    ? input.measuredContentHeight
    : COMPOSER_INPUT_MIN_HEIGHT
  // Android can retain the old content-size measurement after system text scaling.
  // A complete current-font row must fit even before native layout reports wrapping.
  const minimumBodyHeight = Math.max(COMPOSER_INPUT_MIN_HEIGHT, input.lineHeight + input.verticalPadding)
  const compactBodyCap = input.lineHeight * 3 + input.verticalPadding
  const reviewBodyCap = input.lineHeight * 7 + input.verticalPadding
  const reviewFooterHeight = input.visualLineCount >= 4 ? 36 : 0
  const largeChromeHeight =
    COMPOSER_LARGE_HEADER_HEIGHT +
    COMPOSER_TOOLBAR_HEIGHT +
    COMPOSER_TOOLBAR_BOTTOM_PADDING
  const availableViewportHeight = Math.max(
    0,
    input.viewportHeight -
      input.safeAreaTop -
      input.safeAreaBottom -
      Math.max(0, input.keyboardLift),
  )
  const ratioCap = availableViewportHeight * COMPOSER_LARGE_MAX_VIEWPORT_RATIO - controlRowHeight
  const messageAreaCap =
    availableViewportHeight - input.minimumMessageAreaHeight - 16 - controlRowHeight
  const largeHeightCap = Math.max(
    largeChromeHeight + minimumBodyHeight,
    Math.min(ratioCap, messageAreaCap),
  )

  let messageInputHeight = minimumBodyHeight
  let bodyViewportHeight = minimumBodyHeight
  let bodyScrollEnabled = false
  if (input.compactEditing) {
    // Retain the editor state and selection while limiting the visible body to
    // one readable row; the IME owns most of the landscape screen.
    bodyViewportHeight = minimumBodyHeight
    messageInputHeight = bodyViewportHeight
    bodyScrollEnabled = contentHeight > bodyViewportHeight
  } else if (input.sizeMode === 'compact') {
    bodyViewportHeight = clamp(
      contentHeight,
      minimumBodyHeight,
      compactBodyCap,
    )
    messageInputHeight = bodyViewportHeight
  } else if (input.sizeMode === 'review') {
    bodyViewportHeight = clamp(
      contentHeight,
      minimumBodyHeight,
      reviewBodyCap,
    )
    bodyScrollEnabled = contentHeight > bodyViewportHeight
    messageInputHeight = bodyViewportHeight + reviewFooterHeight
  } else {
    const naturalHeight =
      largeChromeHeight + Math.max(minimumBodyHeight, contentHeight)
    messageInputHeight = Math.min(naturalHeight, largeHeightCap)
    bodyViewportHeight = Math.max(
      minimumBodyHeight,
      messageInputHeight - largeChromeHeight,
    )
    bodyScrollEnabled = contentHeight > bodyViewportHeight
  }

  return {
    overlayWidth,
    horizontalInset,
    messageInputHeight,
    bodyViewportHeight,
    bodyScrollEnabled,
    toolbarVisible: !input.compactEditing && input.sizeMode === 'large',
    toolbarBottomPadding: COMPOSER_TOOLBAR_BOTTOM_PADDING,
    reviewExpandVisible:
      !input.compactEditing && input.sizeMode === 'review' && input.visualLineCount >= 4,
    largeHeightCap,
    sideControlSize: COMPOSER_SIDE_CONTROL_SIZE,
    sideControlTop: (messageInputHeight - COMPOSER_SIDE_CONTROL_SIZE) / 2,
    controlsStacked,
    controlRowHeight,
  }
}

export interface ModelMenuAnchor {
  x: number
  y: number
  width: number
  height: number
}

export const MODEL_MENU_VIEWPORT_MARGIN = 12

interface ModelMenuPlacementInput {
  safeAreaInsets?: Partial<{ top: number; right: number; bottom: number; left: number }>
  anchor: ModelMenuAnchor | null
  windowWidth: number
  windowHeight: number
  estimatedMenuHeight: number
}

export interface ModelMenuPlacement {
  left: number
  width: number
  maxHeight: number
  openAbove: boolean
  top?: number
  bottom?: number
}

export function resolveModelMenuPlacement({
  safeAreaInsets = {},
  anchor,
  windowWidth,
  windowHeight,
  estimatedMenuHeight,
}: ModelMenuPlacementInput): ModelMenuPlacement {
  const inset = (value: number | undefined) => Number.isFinite(value) ? Math.max(0, value!) : 0
  const safeLeft = inset(safeAreaInsets.left)
  const safeRight = inset(safeAreaInsets.right)
  const safeTop = inset(safeAreaInsets.top)
  const safeBottom = inset(safeAreaInsets.bottom)
  const usableWidth = Math.max(0, windowWidth - safeLeft - safeRight)
  const horizontalMargin = Math.min(MODEL_MENU_VIEWPORT_MARGIN, usableWidth / 2)
  const minimumLeft = safeLeft + horizontalMargin
  const maximumRight = windowWidth - safeRight - horizontalMargin
  const width = Math.min(272, Math.max(240, usableWidth - 32), Math.max(0, maximumRight - minimumLeft))
  const left = anchor
    ? clamp(anchor.x + anchor.width / 2 - width / 2, minimumLeft, maximumRight - width)
    : minimumLeft + (maximumRight - minimumLeft - width) / 2
  const usableHeight = Math.max(0, windowHeight - safeTop - safeBottom)
  const verticalMargin = Math.min(MODEL_MENU_VIEWPORT_MARGIN, usableHeight / 2)
  const minimumTop = safeTop + verticalMargin
  const maximumBottom = windowHeight - safeBottom - verticalMargin
  const top = anchor
    ? clamp(anchor.y + anchor.height + 10, minimumTop, maximumBottom)
    : clamp(safeTop + 24, minimumTop, maximumBottom)
  const bottom = anchor
    ? clamp(windowHeight - anchor.y + 10, windowHeight - maximumBottom, windowHeight - minimumTop)
    : windowHeight - maximumBottom
  const roomAbove = Math.max(0, windowHeight - bottom - minimumTop)
  const roomBelow = Math.max(0, maximumBottom - top)
  const openAbove = !!anchor && (roomAbove >= estimatedMenuHeight || roomAbove >= roomBelow)
  if (openAbove) {
    return {
      left,
      width,
      maxHeight: roomAbove,
      openAbove: true,
      bottom,
    }
  }
  return {
    left,
    width,
    maxHeight: roomBelow,
    openAbove: false,
    top,
  }
}
