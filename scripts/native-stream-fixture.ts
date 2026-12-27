import type { TextLayoutEvent } from 'react-native'
import { ProviderStreamEventBuffer, streamEventCount } from '../src/modules/providers/providerStreamEventBuffer'

// Identical text bursts for the isolated bubble and the full app's visible history tail.
const batches = 25, eventsPerBatch = 40, batchDelayMs = 16
const sentence = '海岛上的松树迎风摇曳。云影掠过浅湾，远处亮起一盏灯。'
const expected = sentence.repeat(Math.ceil(batches * eventsPerBatch / sentence.length)).slice(0, batches * eventsPerBatch)

export interface StreamSurface {
  commandId: string
  ready(render: (text: string) => void): void
  fail(error: Error): void
}

export function createStreamFixture(inspectVisibleIndex?: () => number | undefined) {
  const buffer = new ProviderStreamEventBuffer()
  let timer: ReturnType<typeof setTimeout> | undefined
  let content = '', events = 0, batch = 0, lastLayout = 0, intermediateLayouts = 0
  let firstIntermediateLayoutBatch: number | undefined
  let firstIntermediateVisibleIndex: number | undefined
  let complete: (() => void) | undefined
  let fail: ((error: Error) => void) | undefined

  // Android supplies the actual laid-out line substrings. The listener is bound
  // at render time, so a delayed callback still belongs to its original attempt.
  function onTextLayout({ nativeEvent }: TextLayoutEvent) {
    if (!complete) return
    const text = nativeEvent.lines.map(line => line.text).join('')
    // Prefixes are valid while streaming, but cannot replace the complete
    // layout while presentation or the retained history check is pending.
    if (!text || !content.startsWith(text) || (lastLayout === expected.length && text !== expected)) {
      return fail?.(new Error('Unexpected streaming text layout'))
    }
    if (text.length <= lastLayout) return
    // A recycled row can still lay out offscreen between list commits. Check
    // every growing layout now, not just the viewport after presentation.
    let visibleIndex: number | undefined
    try { visibleIndex = inspectVisibleIndex?.() }
    catch (error) { return fail?.(error instanceof Error ? error : new Error(String(error))) }
    lastLayout = text.length
    if (text !== expected) {
      // A throttled bubble can keep displaying prefixes after all input has
      // arrived. Record when we actually observed the first growing layout.
      firstIntermediateLayoutBatch ??= batch
      firstIntermediateVisibleIndex ??= visibleIndex
      intermediateLayouts++
      return
    }
    if (!firstIntermediateLayoutBatch || firstIntermediateLayoutBatch >= batches
      || batch !== batches || events !== batches * eventsPerBatch || buffer.length) {
      return fail?.(new Error('Incomplete streaming refresh workload'))
    }
    complete()
  }

  async function play(render: (text: string) => void, invalidateSample: StreamSurface['fail']) {
    await new Promise<void>((resolve, reject) => {
      // Presentation and the retained-fixture check outlive this promise.
      // A bad layout must still invalidate the command until disposal.
      complete = () => { fail = invalidateSample; resolve() }
      fail = reject
      function appendBatch() {
        try {
          for (let i = 0; i < eventsPerBatch; i++) {
            buffer.push({ type: 'text-delta', text: expected[batch * eventsPerBatch + i] }, () => undefined)
          }
          const event = buffer.shift()?.event
          const count = event && streamEventCount(event)
          if (event?.type !== 'text-delta' || count !== eventsPerBatch || buffer.length) {
            throw new Error('Stream buffer did not preserve a full text batch')
          }
          events += count
          content += event.text
          batch++
          render(content)
          if (batch < batches) timer = setTimeout(appendBatch, batchDelayMs)
        } catch (error) { reject(error) }
      }
      appendBatch()
    })
    return { fixture: 'island-text-v1', batches: batch, eventsPerBatch, batchDelayMs, streamEvents: events,
      renderedCodeUnits: lastLayout, intermediateLayouts, firstIntermediateLayoutBatch, finalTextVerified: true,
      ...(firstIntermediateVisibleIndex !== undefined && { firstIntermediateVisibleIndex }) }
  }

  function dispose() {
    if (timer !== undefined) clearTimeout(timer)
    complete = fail = undefined
  }
  return { play, onTextLayout, dispose }
}
