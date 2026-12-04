import {
  COMPOSER_TOOLBAR_BOTTOM_PADDING,
  resolveFloatingComposerGeometry,
  resolveFloatingComposerWidth,
  resolveModelMenuPlacement,
} from './floatingComposerGeometry'

const READING_COLUMN_MAX_WIDTH = 880

const base = {
  viewportWidth: 393,
  viewportHeight: 852,
  horizontalPadding: 12,
  readingColumnMaxWidth: READING_COLUMN_MAX_WIDTH,
  safeAreaTop: 47,
  safeAreaBottom: 34,
  keyboardLift: 0,
  measuredContentHeight: 48,
  lineHeight: 22,
  verticalPadding: 16,
  visualLineCount: 1,
  minimumMessageAreaHeight: 180,
} as const

describe('resolveFloatingComposerGeometry', () => {
  it.each(['compact', 'review', 'large'] as const)('reserves a full scaled text row before a new native measurement in %s mode', sizeMode => {
    const lineHeight = 26 * 1.6
    const geometry = resolveFloatingComposerGeometry({ ...base, lineHeight, sizeMode, activityState: 'idle', measuredContentHeight: 48 })
    expect(geometry.bodyViewportHeight).toBeGreaterThanOrEqual(lineHeight + base.verticalPadding)
    expect(geometry.messageInputHeight).toBeGreaterThanOrEqual(geometry.bodyViewportHeight)
    expect(geometry.bodyScrollEnabled).toBe(false)
  })

  it.each(['review', 'large'] as const)('keeps a long %s draft scrollable above a landscape keyboard', sizeMode => {
    const geometry = resolveFloatingComposerGeometry({ ...base, viewportWidth: 873, viewportHeight: 393,
      keyboardLift: 255, compactEditing: true, sizeMode, activityState: 'typing', measuredContentHeight: 900, visualLineCount: 30 })
    expect(geometry.messageInputHeight).toBe(48)
    expect(geometry.bodyScrollEnabled).toBe(true)
    expect(geometry.reviewExpandVisible).toBe(false)
    expect(geometry.toolbarVisible).toBe(false)
    expect(geometry.controlsStacked).toBe(false)
  })

  it.each([320, 360])('moves controls below the input at %spx in every activity state', (viewportWidth) => {
    for (const activityState of ['idle', 'focused', 'typing', 'sending'] as const) {
      const geometry = resolveFloatingComposerGeometry({ ...base, viewportWidth, sizeMode: 'compact', activityState })
      expect(geometry.controlsStacked).toBe(true)
      expect(geometry.controlRowHeight).toBeGreaterThanOrEqual(44)
      expect(geometry.overlayWidth - 32).toBeGreaterThanOrEqual(200)
    }
  })

  it('keeps controls inline on a wide canvas and reserves stacked controls in the large height cap', () => {
    const narrow = resolveFloatingComposerGeometry({ ...base, sizeMode: 'large', activityState: 'typing', measuredContentHeight: 2000 })
    const wide = resolveFloatingComposerGeometry({ ...base, viewportWidth: 1280, sizeMode: 'large', activityState: 'typing', measuredContentHeight: 2000 })
    expect(wide.controlsStacked).toBe(false)
    expect(wide.controlRowHeight).toBe(0)
    expect(narrow.largeHeightCap + narrow.controlRowHeight).toBeCloseTo(wide.largeHeightCap)
  })

  it.each([320, 360, 390])('keeps the complete control row available while idle at %spx', viewportWidth => {
    const geometry = resolveFloatingComposerGeometry({ ...base, viewportWidth, sizeMode: 'compact', activityState: 'idle' })
    expect(geometry.overlayWidth).toBe(viewportWidth - base.horizontalPadding * 2)
    expect(geometry.controlsStacked).toBe(true)
  })

  it('centers a visibly compact Idle composer and expands Focused on a wide canvas', () => {
    const idle = resolveFloatingComposerGeometry({
      ...base,
      viewportWidth: 600,
      sizeMode: 'compact',
      activityState: 'idle',
    })
    const focused = resolveFloatingComposerGeometry({
      ...base,
      viewportWidth: 600,
      sizeMode: 'compact',
      activityState: 'focused',
    })
    expect(idle.overlayWidth).toBeLessThan(focused.overlayWidth)
    expect(idle.horizontalInset).toBeCloseTo(
      (600 - idle.overlayWidth) / 2,
    )
    expect(focused.overlayWidth).toBe(600 - base.horizontalPadding * 2)
  })

  it('keeps Review full width even when activity returns to Idle', () => {
    const review = resolveFloatingComposerGeometry({
      ...base,
      sizeMode: 'review',
      activityState: 'idle',
      measuredContentHeight: 4 * 22 + 16,
      visualLineCount: 4,
    })
    expect(review.overlayWidth).toBe(base.viewportWidth - base.horizontalPadding * 2)
    expect(review.reviewExpandVisible).toBe(true)
  })

  it('lets a short Large editor fit content instead of forcing half-screen height', () => {
    const geometry = resolveFloatingComposerGeometry({
      ...base,
      sizeMode: 'large',
      activityState: 'typing',
      measuredContentHeight: 4 * 22 + 16,
      visualLineCount: 4,
    })
    expect(geometry.messageInputHeight).toBeLessThan(geometry.largeHeightCap)
    expect(geometry.bodyScrollEnabled).toBe(false)
    expect(geometry.toolbarBottomPadding).toBe(COMPOSER_TOOLBAR_BOTTOM_PADDING)
  })

  it('caps a huge draft and scrolls only its body', () => {
    const geometry = resolveFloatingComposerGeometry({
      ...base,
      sizeMode: 'large',
      activityState: 'typing',
      measuredContentHeight: 2000,
      visualLineCount: 90,
    })
    expect(geometry.messageInputHeight).toBe(geometry.largeHeightCap)
    expect(geometry.bodyScrollEnabled).toBe(true)
    expect(geometry.bodyViewportHeight).toBeLessThan(2000)
    expect(geometry.toolbarVisible).toBe(true)
  })

  it('reduces the Large cap when IME consumes available height', () => {
    const open = resolveFloatingComposerGeometry({
      ...base,
      sizeMode: 'large',
      activityState: 'typing',
      measuredContentHeight: 2000,
      visualLineCount: 90,
      keyboardLift: 310,
    })
    const closed = resolveFloatingComposerGeometry({
      ...base,
      sizeMode: 'large',
      activityState: 'typing',
      measuredContentHeight: 2000,
      visualLineCount: 90,
    })
    expect(open.largeHeightCap).toBeLessThan(closed.largeHeightCap)
  })

  it('places side surfaces on the MessageInput vertical center', () => {
    const geometry = resolveFloatingComposerGeometry({
      ...base,
      sizeMode: 'large',
      activityState: 'typing',
      measuredContentHeight: 500,
      visualLineCount: 20,
    })
    expect(geometry.sideControlTop + geometry.sideControlSize / 2)
      .toBe(geometry.messageInputHeight / 2)
  })
})

describe('resolveFloatingComposerWidth', () => {
  it('keeps a wide window inside the reading column and centers the remainder', () => {
    const wide = resolveFloatingComposerGeometry({
      ...base,
      viewportWidth: 1280,
      sizeMode: 'compact',
      activityState: 'focused',
    })
    expect(wide.overlayWidth).toBe(READING_COLUMN_MAX_WIDTH - base.horizontalPadding * 2)
    expect(wide.horizontalInset).toBeCloseTo((1280 - wide.overlayWidth) / 2)
  })

  it('leaves viewports narrower than the column untouched', () => {
    expect(resolveFloatingComposerWidth({
      viewportWidth: 393,
      horizontalPadding: 12,
      readingColumnMaxWidth: READING_COLUMN_MAX_WIDTH,
      sizeMode: 'review',
      activityState: 'idle',
    })).toBe(393 - 24)
  })

  it('tracks the column width it is given instead of a private constant', () => {
    const narrowColumn = resolveFloatingComposerWidth({
      viewportWidth: 1280,
      horizontalPadding: 12,
      readingColumnMaxWidth: 640,
      sizeMode: 'review',
      activityState: 'idle',
    })
    expect(narrowColumn).toBe(640 - 24)
  })
})

describe('resolveModelMenuPlacement', () => {
  it('keeps configuration reachable above a raised long-draft composer in a short window', () => {
    const placement = resolveModelMenuPlacement({
      anchor: { x: 24, y: 327, width: 44, height: 44 },
      windowWidth: 800, windowHeight: 480, estimatedMenuHeight: 320,
    })
    expect(placement.openAbove).toBe(true)
    expect(placement.maxHeight).toBeGreaterThan(240)
    expect(placement.bottom! + placement.maxHeight).toBeLessThanOrEqual(480 - 12)
  })

  it.each([40, 205, 327, 450])('bounds an oversized menu within the viewport for anchor y=%s', y => {
    const placement = resolveModelMenuPlacement({
      anchor: { x: 24, y, width: 44, height: 44 },
      windowWidth: 800, windowHeight: 480, estimatedMenuHeight: 1000,
    })
    const top = placement.top ?? 480 - placement.bottom! - placement.maxHeight
    expect(top).toBeGreaterThanOrEqual(12)
    expect(top + placement.maxHeight).toBeLessThanOrEqual(480 - 12)
    expect(placement.maxHeight).toBeGreaterThan(0)
  })

  it('anchors an upward menu by its bottom edge independent of measured height', () => {
    const anchor = { x: 20, y: 700, width: 44, height: 44 }
    const short = resolveModelMenuPlacement({
      anchor,
      windowWidth: 393,
      windowHeight: 852,
      estimatedMenuHeight: 260,
    })
    const tall = resolveModelMenuPlacement({
      anchor,
      windowWidth: 393,
      windowHeight: 852,
      estimatedMenuHeight: 400,
    })
    expect(short.openAbove).toBe(true)
    expect(short.bottom).toBe(tall.bottom)
    expect(short.top).toBeUndefined()
  })

  it('uses a stable top edge when there is no room above', () => {
    const placement = resolveModelMenuPlacement({
      anchor: { x: 20, y: 40, width: 44, height: 44 },
      windowWidth: 393,
      windowHeight: 852,
      estimatedMenuHeight: 300,
    })
    expect(placement.openAbove).toBe(false)
    expect(placement.top).toBe(94)
    expect(placement.bottom).toBeUndefined()
  })
})
