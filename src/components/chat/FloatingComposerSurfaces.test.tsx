import { act, fireEvent, render } from '@testing-library/react-native'
import { KeyboardState, makeMutable } from 'react-native-reanimated'
import { Keyboard, Platform, StyleSheet, View } from 'react-native'
import { getColors } from '@/theme/colors'

import {
  ComposerOverlay,
  MessageInput,
  SendButton,
} from './FloatingComposerSurfaces'

jest.mock('react-native-reanimated', () => {
  const runtime = jest.requireActual('react-native-reanimated')
  return { ...runtime, useAnimatedReaction: jest.fn(runtime.useAnimatedReaction) }
})

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

jest.mock('@/components/ui/AppIcon', () => ({
  AppIcon: () => null,
  appIconStroke: { strong: 2, bold: 2 },
}))

jest.mock('@/components/ui/HighFrameSpinner', () => ({
  HighFrameSpinner: () => null,
}))

jest.mock('@/components/ui/ProviderBrandIcon', () => ({
  ProviderBrandIcon: () => null,
}))

jest.mock('@/components/ui/isle', () => {
  const { Pressable } = jest.requireActual('react-native')
  return {
    ISLE_MIN_TOUCH_TARGET: 44,
    IslePressable: Pressable,
  }
})

const colors = getColors('light', 'minimal')

const toolLabels = {
  characterCount: '120 characters',
  undo: 'Undo',
  undoHint: 'Restore the previous draft edit',
  redo: 'Redo',
  redoHint: 'Restore the next draft edit',
  unorderedList: 'Bulleted list',
  unorderedListHint: 'Toggle bullets on the selected lines',
  orderedList: 'Numbered list',
  orderedListHint: 'Toggle numbering on the selected lines',
  quote: 'Quote',
  quoteHint: 'Toggle quote prefixes on the selected lines',
  codeBlock: 'Code block',
  codeBlockHint: 'Wrap the selection in a fenced code block',
  collapse: 'Collapse editor',
  collapseHint: 'Keep the draft in Review size',
  expand: 'Expand editor',
  expandHint: 'Open the large draft editor',
  more: 'More tools',
  moreHint: 'Show copy and clear actions',
  back: 'Back to formatting',
  backHint: 'Return to Markdown formatting actions',
  copyAll: 'Copy all',
  copyAllHint: 'Copy the complete draft without changing focus',
  clearText: 'Clear text',
  clearTextHint: 'Ask before clearing text while keeping attachments',
}

const inputProps = {
  value: 'draft',
  onChangeText: jest.fn(),
  surfaceHeight: 48,
  bodyHeight: 48,
  paddingVertical: 8,
  toolbarBottomPadding: 6,
  sizeMode: 'compact' as const,
  motion: 'full' as const,
  focused: false,
  colors,
  placeholder: 'Message',
  accessibilityLabel: 'Message input',
  accessibilityHint: 'Edit message',
  accessibilityState: {},
  editable: true,
  multiline: true,
  scrollEnabled: false,
  submitBehavior: 'newline' as const,
  selection: { start: 0, end: 0 },
  inputRef: { current: null },
  onSelectionChange: jest.fn(),
  onSubmitEditing: jest.fn(),
  onContentHeightChange: jest.fn(),
  onFocus: jest.fn(),
  onBlur: jest.fn(),
  reviewExpandVisible: false,
  tools: {
    labels: toolLabels,
    canUndo: true,
    canRedo: false,
    onUndo: jest.fn(),
    onRedo: jest.fn(),
    onMarkdown: jest.fn(),
    onCopyAll: jest.fn(),
    onClearText: jest.fn(),
    onExpand: jest.fn(),
    onCollapse: jest.fn(),
  },
}

describe('composer draft measurement', () => {
  it('forwards each native edit once without reusing its caret for later text-only edits', async () => {
    const changed = jest.fn()
    const nativeChanged = jest.fn()
    const screen = await render(<MessageInput {...inputProps} onChangeText={changed} inputProps={{ onChange: nativeChanged }} />)
    const input = screen.getByTestId('message-input')
    const selection = { start: 1, end: 1 }
    await fireEvent(input, 'change', { nativeEvent: { text: 'ac', selection, eventCount: 1 } })
    expect(changed).not.toHaveBeenCalled()
    await fireEvent.changeText(input, 'ac')
    expect(changed).toHaveBeenLastCalledWith('ac', selection)
    await fireEvent.changeText(input, 'aYc')
    expect(changed).toHaveBeenLastCalledWith('aYc', undefined)
    await fireEvent(input, 'change', { nativeEvent: { text: 'aYZc', eventCount: 2 } })
    await fireEvent.changeText(input, 'aYZc')
    expect(changed).toHaveBeenLastCalledWith('aYZc', undefined)
    expect(changed).toHaveBeenCalledTimes(3)
    expect(nativeChanged).toHaveBeenCalledTimes(2)
  })

  it('measures Android draft text outside the fixed input viewport while retaining its input', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(Platform, 'OS')!
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' })
    try {
      const measured = jest.fn()
      const screen = await render(<MessageInput {...inputProps} onContentHeightChange={measured} />)
      const input = screen.getByTestId('message-input')
      const measurement = screen.getByTestId('composer-text-measurement', { includeHiddenElements: true })
      expect(input.props.onContentSizeChange).toBeUndefined()
      expect(measurement.props.accessible).toBe(false)
      expect(measurement.props.importantForAccessibility).toBe('no-hide-descendants')
      expect(measurement.props.pointerEvents).toBe('none')
      expect(StyleSheet.flatten(measurement.props.style).height).toBeUndefined()
      await fireEvent(measurement, 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 333, height: 68.363647 } } })
      expect(measured).toHaveBeenLastCalledWith(68.363647)
      await screen.rerender(<MessageInput {...inputProps} value="A longer restored draft" bodyHeight={68.363647} surfaceHeight={68.363647} onContentHeightChange={measured} />)
      expect(screen.getByTestId('message-input')).toBe(input)
      const next = screen.getByTestId('composer-text-measurement', { includeHiddenElements: true })
      expect(next.props.children).toBe('A longer restored draft')
      expect(StyleSheet.flatten(next.props.style).height).toBeUndefined()
      await fireEvent(next, 'layout', { nativeEvent: { layout: { x: 0, y: 0, width: 333, height: 224 } } })
      expect(measured).toHaveBeenLastCalledWith(224)
      await screen.unmount()
    } finally { Object.defineProperty(Platform, 'OS', descriptor) }
  })

  it.each(['ios', 'web'])('uses input content measurements on %s', async platform => {
    const descriptor = Object.getOwnPropertyDescriptor(Platform, 'OS')!
    Object.defineProperty(Platform, 'OS', { configurable: true, value: platform })
    try {
      const measured = jest.fn()
      const screen = await render(<MessageInput {...inputProps} onContentHeightChange={measured} />)
      expect(screen.queryByTestId('composer-text-measurement', { includeHiddenElements: true })).toBeNull()
      await fireEvent(screen.getByTestId('message-input'), 'contentSizeChange', { nativeEvent: { contentSize: { width: 300, height: 140 } } })
      expect(measured).toHaveBeenCalledWith(140)
      await screen.unmount()
    } finally { Object.defineProperty(Platform, 'OS', descriptor) }
  })
})

describe('FloatingComposerSurfaces', () => {
  it('follows a resized open native keyboard before the completed JS event arrives', async () => {
    const nativeFrame = { height: makeMutable(337), state: makeMutable(KeyboardState.OPEN) }
    const surface = () => <ComposerOverlay viewportWidth={393} horizontalPadding={12} keyboardLift={337}
      keyboardMotion={{ durationMs: 0, easing: 'keyboard', phase: 'show', nativeFrame }}
      sizeMode="compact" activityState="typing" motion="full"><MessageInput {...inputProps} /></ComposerOverlay>
    const screen = await render(surface())
    const input = screen.getByTestId('message-input')
    await act(() => { nativeFrame.height.value = 257 })
    await screen.rerender(surface())
    expect(screen.getByTestId('composer-keyboard-frame')).toHaveAnimatedStyle({ transform: [{ translateY: -257 }] })
    expect(screen.getByTestId('message-input')).toBe(input)
    expect(input.props.selection).toEqual(inputProps.selection)
    await screen.unmount()
  })

  it.each([false, true])('reconciles a late closing frame after rotation with keyboard visibility %s', async shown => {
    jest.useFakeTimers()
    let reactToFrame = () => {}
    let previous: unknown = null
    const reanimated = require('react-native-reanimated') as typeof import('react-native-reanimated')
    const reaction = jest.spyOn(reanimated, 'useAnimatedReaction').mockImplementation((prepare, react) => {
      reactToFrame = () => {
        const current = prepare()
        react(current, previous as typeof current | null)
        previous = current
      }
    })
    const visible = jest.spyOn(Keyboard, 'isVisible').mockReturnValue(shown)
    const nativeFrame = { height: makeMutable(258), state: makeMutable(KeyboardState.OPEN) }
    const surface = (width: number) => <ComposerOverlay viewportWidth={width} horizontalPadding={12} keyboardLift={0}
      keyboardMotion={{ durationMs: 0, easing: 'keyboard', phase: 'hide', nativeFrame }}
      sizeMode="compact" activityState="typing" motion="full"><MessageInput {...inputProps} /></ComposerOverlay>
    try {
      const screen = await render(surface(873))
      await act(() => reactToFrame())
      await screen.rerender(surface(873))
      const input = screen.getByTestId('message-input')
      await act(() => { nativeFrame.state.value = KeyboardState.CLOSING; reactToFrame() })
      await screen.rerender(surface(393))
      await act(() => { nativeFrame.state.value = KeyboardState.OPEN; reactToFrame() })
      await act(() => jest.advanceTimersByTime(81))
      await screen.rerender(surface(393))
      expect(screen.getByTestId('composer-keyboard-frame')).toHaveAnimatedStyle({ transform: [{ translateY: shown ? -258 : 0 }] })
      expect(screen.getByTestId('message-input')).toBe(input)
      await screen.unmount()
    } finally { reaction.mockRestore(); visible.mockRestore(); jest.useRealTimers() }
  })

  it('resumes native frames on reopening before the next completed keyboard event', async () => {
    // Reanimated's Jest mock does not schedule reactions. Drive just that UI
    // scheduler here while preserving the real consumer and shared values.
    let reactToFrame = () => {}
    let previous: unknown = null
    const reanimated = require('react-native-reanimated') as typeof import('react-native-reanimated')
    const reaction = jest.spyOn(reanimated, 'useAnimatedReaction').mockImplementation((prepare, react) => {
      reactToFrame = () => {
        const current = prepare()
        react(current, previous as typeof current | null)
        previous = current
      }
    })
    const nativeFrame = { height: makeMutable(315), state: makeMutable(KeyboardState.OPEN) }
    const surface = () => <ComposerOverlay viewportWidth={393} horizontalPadding={12} keyboardLift={0}
      keyboardMotion={{ durationMs: 0, easing: 'keyboard', phase: 'hide', nativeFrame }}
      sizeMode="compact" activityState="typing" motion="full"><MessageInput {...inputProps} /></ComposerOverlay>
    try {
      const screen = await render(surface())
      await act(() => reactToFrame())
      await screen.rerender(surface())
      expect(screen.getByTestId('composer-keyboard-frame')).toHaveAnimatedStyle({ transform: [{ translateY: 0 }] })
      const input = screen.getByTestId('message-input')
      for (const [state, height] of [[KeyboardState.CLOSING, 80], [KeyboardState.OPEN, 337]]) {
        await act(() => { nativeFrame.state.value = state; nativeFrame.height.value = height; reactToFrame() })
        await screen.rerender(surface())
        expect(screen.getByTestId('composer-keyboard-frame')).toHaveAnimatedStyle({ transform: [{ translateY: -height }] })
        expect(screen.getByTestId('message-input')).toBe(input)
      }
    } finally { reaction.mockRestore() }
  })

  it('settles a cancelled native close at the hidden IME position without replacing the input', async () => {
    const nativeFrame = { height: makeMutable(337), state: makeMutable(KeyboardState.OPEN) }
    const surface = (shown: boolean) => <ComposerOverlay viewportWidth={393} horizontalPadding={12}
      keyboardLift={shown ? 338 : 0}
      keyboardMotion={{ durationMs: 0, easing: 'keyboard', phase: shown ? 'show' : 'hide', nativeFrame }}
      sizeMode="compact" activityState="typing" motion="full"><MessageInput {...inputProps} /></ComposerOverlay>
    const screen = await render(surface(true))
    const input = screen.getByTestId('message-input')
    // Observed on Android with TalkBack: a cancelled transition ends at OPEN,
    // 315dp, while the completed hide event and system IME both report zero.
    await act(() => { nativeFrame.height.value = 315 })
    await screen.rerender(surface(false))
    await screen.rerender(surface(false))
    expect(screen.getByTestId('composer-keyboard-frame')).toHaveAnimatedStyle({ transform: [{ translateY: 0 }] })
    expect(screen.getByTestId('message-input')).toBe(input)
    expect(input.props.value).toBe('draft')
    expect(input.props.selection).toEqual(inputProps.selection)
  })

  it('follows native IME frames before the completed event and retains the input through closing', async () => {
    const nativeFrame = { height: makeMutable(0), state: makeMutable(KeyboardState.OPENING) }
    const surface = () => (
      <ComposerOverlay viewportWidth={393} horizontalPadding={12} keyboardLift={0}
        keyboardMotion={{ durationMs: 0, easing: 'keyboard', phase: 'show', nativeFrame }}
        sizeMode="compact" activityState="typing" motion="full">
        <MessageInput {...inputProps} />
      </ComposerOverlay>
    )
    const screen = await render(surface())
    const input = screen.getByTestId('message-input')
    for (const [state, height] of [
      [KeyboardState.OPENING, 80], [KeyboardState.OPENING, 200], [KeyboardState.OPEN, 320],
      [KeyboardState.CLOSING, 120], [KeyboardState.CLOSED, 0],
    ]) {
      await act(() => {
        nativeFrame.state.value = state
        nativeFrame.height.value = height
      })
      await screen.rerender(surface())
      expect(screen.getByTestId('composer-keyboard-frame')).toHaveAnimatedStyle({ transform: [{ translateY: -height }] })
      expect(screen.getByTestId('message-input')).toBe(input)
      expect(input.props.value).toBe('draft')
      expect(input.props.selection).toEqual(inputProps.selection)
    }
  })

  it('keeps native text padding stable across compact height measurements', async () => {
    const screen = await render(<MessageInput {...inputProps} />)
    const input = screen.getByTestId('message-input')
    for (const height of [48, 64, 48, 64]) {
      await screen.rerender(<MessageInput {...inputProps} bodyHeight={height} surfaceHeight={height} />)
      // Content-size notifications include padding; changing the measured height
      // must not change that padding and start another layout feedback cycle.
      expect(input).toHaveStyle({ paddingTop: 8, paddingBottom: 8 })
      expect(screen.getByTestId('message-input')).toBe(input)
      expect(input.props.selection).toEqual(inputProps.selection)
    }
  })

  it('only mounts editing actions that are visible in the current size', async () => {
    const screen = await render(<MessageInput {...inputProps} />)
    const input = screen.getByTestId('message-input')
    expect(screen.queryByLabelText('Expand editor')).toBeNull()
    expect(screen.queryByLabelText('Collapse editor')).toBeNull()
    expect(screen.queryByLabelText('Undo')).toBeNull()
    expect(screen.queryByText('120 characters')).toBeNull()

    await screen.rerender(<MessageInput {...inputProps} sizeMode="review" reviewExpandVisible />)
    expect(screen.getByLabelText('Expand editor')).toBeTruthy()
    expect(screen.queryByLabelText('Collapse editor')).toBeNull()

    await screen.rerender(<MessageInput {...inputProps} sizeMode="large" />)
    expect(screen.queryByLabelText('Expand editor')).toBeNull()
    expect(screen.getByLabelText('Collapse editor')).toBeTruthy()
    expect(screen.getByLabelText('Undo')).toBeTruthy()
    expect(screen.getByText('120 characters')).toBeTruthy()
    expect(screen.getByTestId('message-input')).toBe(input)
  })

  it('keeps the same native TextInput mounted while its geometry changes', async () => {
    const screen = await render(<MessageInput {...inputProps} />)
    const input = screen.getByTestId('message-input')
    const compactStyle = StyleSheet.flatten(input.props.style)
    expect(compactStyle.paddingTop).toBe(8)
    expect(compactStyle.paddingBottom).toBe(8)
    expect(compactStyle.textAlignVertical).toBe('center')
    expect(compactStyle.height).toBe(48)
    expect(compactStyle.backgroundColor).toBe('transparent')
    expect(input.props.underlineColorAndroid).toBe('transparent')
    await screen.rerender(
      <MessageInput
        {...inputProps}
        sizeMode="large"
        surfaceHeight={260}
        bodyHeight={184}
        scrollEnabled
      />,
    )
    const expandedInput = screen.getByTestId('message-input')
    const expandedStyle = StyleSheet.flatten(expandedInput.props.style)
    expect(expandedInput).toBe(input)
    expect(expandedStyle.paddingTop).toBe(8)
    expect(expandedStyle.paddingBottom).toBe(8)
    expect(expandedStyle.textAlignVertical).toBe('top')
    expect(expandedStyle.height).toBe(184)
    expect(expandedStyle.backgroundColor).toBe('transparent')
    expect(expandedInput.props.value).toBe('draft')
    expect(expandedInput.props.selection).toEqual(inputProps.selection)
  })

  it('centers all independent surfaces on the overlay row', async () => {
    const screen = await render(
      <ComposerOverlay
        viewportWidth={393}
        horizontalPadding={12}
        keyboardLift={0}
        keyboardMotion={{ durationMs: 232, easing: 'keyboard', phase: 'show' }}
        sizeMode="large"
        activityState="typing"
        motion="full"
      >
        <View />
      </ComposerOverlay>,
    )
    const style = StyleSheet.flatten(screen.getByTestId('composer-overlay').props.style)
    expect(style.alignItems).toBe('center')
    expect(style.flexDirection).toBe('row')
  })

  it('keeps Large tools in one row with only 6dp below them', async () => {
    const screen = await render(
      <MessageInput
        {...inputProps}
        sizeMode="large"
        surfaceHeight={260}
        bodyHeight={184}
        scrollEnabled
      />,
    )
    const toolbarStyle = StyleSheet.flatten(
      screen.getByTestId('composer-long-draft-toolbar').props.style,
    )
    expect(toolbarStyle.paddingBottom).toBe(6)
    expect(toolbarStyle.flexDirection).toBe('row')
    expect(screen.getByTestId('composer-tool-track').props.horizontal).toBe(true)
    expect(screen.queryByTestId('composer-empty-tool-tail')).toBeNull()
  })

  it('shows an in-surface Review expansion action without adding a Surface', async () => {
    const screen = await render(
      <MessageInput
        {...inputProps}
        sizeMode="review"
        surfaceHeight={172}
        bodyHeight={136}
        reviewExpandVisible
      />,
    )
    expect(screen.getByTestId('composer-expand-draft')).toBeTruthy()
    expect(screen.getAllByTestId('message-input-surface')).toHaveLength(1)
  })

  it('routes the Stop state through the same send button surface', async () => {
    const onStop = jest.fn()
    const stopScreen = await render(
      <SendButton
        visible
        canSend={false}
        sending={false}
        streaming
        hasSendableDraft={false}
        activityState="sending"
        motion="full"
        onSend={jest.fn()}
        onStop={onStop}
        colors={colors}
        accessibilityLabel="Stop generating"
        accessibilityHint="Stop the active response"
      />,
    )
    expect(stopScreen.getByTestId('send-button').props.accessibilityState.disabled)
      .toBe(false)
    await fireEvent.press(stopScreen.getByTestId('send-button'))
    expect(onStop).toHaveBeenCalledTimes(1)
  })

  it('keeps editor focus until a Web mouse press activates Send, without intercepting native presses', async () => {
    const originalPlatform = Platform.OS
    const onSend = jest.fn()
    const preventDefault = jest.fn()
    const button = (
      <SendButton
        visible
        canSend
        sending={false}
        streaming={false}
        hasSendableDraft
        activityState="typing"
        motion="none"
        onSend={onSend}
        colors={colors}
        accessibilityLabel="Send message"
        accessibilityHint="Send the current draft"
      />
    )
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' })
    try {
      const screen = await render(button)
      await fireEvent(screen.getByTestId('send-button'), 'mouseDown', { button: 0, preventDefault })
      expect(preventDefault).toHaveBeenCalledTimes(1)
      expect(onSend).not.toHaveBeenCalled()
      await fireEvent.press(screen.getByTestId('send-button'))
      expect(onSend).toHaveBeenCalledTimes(1)

      preventDefault.mockClear()
      await fireEvent(screen.getByTestId('send-button'), 'mouseDown', { button: 2, preventDefault })
      expect(preventDefault).not.toHaveBeenCalled()
      await screen.unmount()

      Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' })
      const native = await render(button)
      await fireEvent(native.getByTestId('send-button'), 'mouseDown', { button: 0, preventDefault })
      expect(preventDefault).not.toHaveBeenCalled()
      await fireEvent.press(native.getByTestId('send-button'))
      expect(onSend).toHaveBeenCalledTimes(2)
      await native.unmount()
    } finally {
      Object.defineProperty(Platform, 'OS', { configurable: true, value: originalPlatform })
    }
  })

  it('keeps Disabled, Send, and Sending semantics on one button', async () => {
    const onSend = jest.fn()
    const onStop = jest.fn()
    const baseButtonProps = {
      visible: true,
      canSend: false,
      sending: false,
      streaming: false,
      hasSendableDraft: false,
      activityState: 'idle' as const,
      motion: 'full' as const,
      onSend,
      onStop,
      colors,
      accessibilityLabel: 'Send message',
      accessibilityHint: 'Send the current draft',
    }
    const screen = await render(<SendButton {...baseButtonProps} />)
    expect(screen.getByTestId('send-button').props.accessibilityState.disabled)
      .toBe(true)

    await screen.rerender(
      <SendButton
        {...baseButtonProps}
        canSend
        hasSendableDraft
        activityState="typing"
      />,
    )
    await fireEvent.press(screen.getByTestId('send-button'))
    expect(onSend).toHaveBeenCalledTimes(1)

    await screen.rerender(
      <SendButton
        {...baseButtonProps}
        sending
        activityState="sending"
        accessibilityLabel="Sending"
      />,
    )
    expect(screen.getByTestId('send-button').props.accessibilityState.busy)
      .toBe(true)
    await screen.unmount()

  })

  it('keeps the send control at least the shared minimum touch-target size', async () => {
    const screen = await render(
      <SendButton
        visible
        canSend={false}
        sending={false}
        streaming={false}
        hasSendableDraft={false}
        activityState="idle"
        motion="none"
        onSend={jest.fn()}
        colors={colors}
        accessibilityLabel="Send message"
        accessibilityHint="Write a message before sending"
      />,
    )
    const surface = StyleSheet.flatten(screen.getByTestId('send-button').parent?.props.style)
    const target = StyleSheet.flatten(screen.getByTestId('send-button').props.style)
    expect(surface.width).toBeGreaterThanOrEqual(44)
    expect(surface.height).toBeGreaterThanOrEqual(44)
    expect(target.minWidth).toBe(44)
    expect(target.minHeight).toBe(44)
    await screen.unmount()
  })

})
