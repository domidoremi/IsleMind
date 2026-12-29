import { act, render, renderHook } from "@testing-library/react-native";
import { createElement, useLayoutEffect, useRef, useState } from "react";
import { Platform, View } from "react-native";

import { useComposerLongDraftEditor } from "./useComposerLongDraftEditor";

function useHarness(
  initialValue: string,
  onValueChange: (value: string) => void = jest.fn(),
  now: () => number = Date.now,
) {
  const [value, setValue] = useState(initialValue);
  const draft = useRef(initialValue);
  const editor = useComposerLongDraftEditor({
    value,
    readCurrentContent: () => draft.current,
    onValueChange(nextValue) {
      draft.current = nextValue;
      onValueChange(nextValue);
      setValue(nextValue);
    },
    markDraftChanged: jest.fn(),
    lineHeight: 22,
    verticalPadding: 16,
    now,
  });
  return { value, editor };
}

interface CommitMeasurement {
  value: string;
  currentText: string;
  height: number;
}

function NativeCommitMeasurement({
  value,
  height,
  editor,
  events,
}: {
  value: string;
  height: number | undefined;
  editor: ReturnType<typeof useComposerLongDraftEditor>;
  events: CommitMeasurement[];
}) {
  const previous = useRef<{ value: string; height: number } | null>(null);
  useLayoutEffect(() => {
    if (height === undefined) return;
    if (previous.current?.value === value && previous.current.height === height)
      return;
    // Native notifications are not repeated just because the editor size state rerenders.
    previous.current = { value, height };
    events.push({ value, currentText: editor.currentText(), height });
    editor.measureContentHeight(height);
  }, [editor, events, height, value]);
  return createElement(View);
}

async function renderCommitHarness(
  initialValue: string,
  heights: Record<string, number | undefined>,
) {
  const events: CommitMeasurement[] = [];
  const onValueChange = jest.fn();
  const markDraftChanged = jest.fn();
  let current!: {
    value: string;
    editor: ReturnType<typeof useComposerLongDraftEditor>;
    setExternalValue: (value: string) => void;
  };
  function Harness({ lineHeight = 22 }: { lineHeight?: number }) {
    const [value, setValue] = useState(initialValue);
    const draft = useRef(initialValue);
    function setExternalValue(next: string) {
      draft.current = next;
      setValue(next);
    }
    const editor = useComposerLongDraftEditor({
      value,
      readCurrentContent: () => draft.current,
      onValueChange(nextValue) {
        onValueChange(nextValue);
        setExternalValue(nextValue);
      },
      markDraftChanged,
      lineHeight,
      verticalPadding: 16,
    });
    useLayoutEffect(() => {
      current = { value, editor, setExternalValue };
    });
    return createElement(NativeCommitMeasurement, {
      value,
      height: heights[value],
      editor,
      events,
    });
  }
  const view = await render(createElement(Harness, {}));
  return {
    get current() {
      return current;
    },
    events,
    onValueChange,
    markDraftChanged,
    rerenderLineHeight: (lineHeight: number) =>
      view.rerender(createElement(Harness, { lineHeight })),
  };
}

describe("useComposerLongDraftEditor", () => {
  it("settles repeated native measurements without scheduling another render", async () => {
    let renders = 0;
    const { result } = await renderHook(() => {
      renders += 1;
      return useHarness("Retained native draft");
    });
    await act(async () => result.current.editor.measureContentHeight(48));
    const settled = renders;
    for (let index = 0; index < 8; index += 1) {
      await act(async () => result.current.editor.measureContentHeight(48));
    }
    expect(renders).toBe(settled);
    await act(async () => result.current.editor.measureContentHeight(104));
    expect(result.current.editor.sizeMode).toBe("review");
    expect(result.current.value).toBe("Retained native draft");
  });

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(async () => {
    await act(async () => jest.runOnlyPendingTimers());
    jest.useRealTimers();
  });

  it("keeps Review and Large after blur or keyboard hide", async () => {
    const { result } = await renderHook(() => useHarness("draft"));
    await act(async () =>
      result.current.editor.measureContentHeight(4 * 22 + 16),
    );
    expect(result.current.editor.sizeMode).toBe("review");
    await act(async () => result.current.editor.notifyBlur());
    expect(result.current.editor.sizeMode).toBe("review");
    await act(async () =>
      result.current.editor.measureContentHeight(8 * 22 + 16),
    );
    expect(result.current.editor.sizeMode).toBe("large");
    await act(async () => result.current.editor.notifyKeyboardHide());
    expect(result.current.editor.sizeMode).toBe("large");
  });

  it("holds Review after manual collapse until the draft becomes short", async () => {
    const { result } = await renderHook(() => useHarness("long draft"));
    await act(async () =>
      result.current.editor.measureContentHeight(8 * 22 + 16),
    );
    await act(async () => result.current.editor.collapseLarge());
    await act(async () =>
      result.current.editor.measureContentHeight(12 * 22 + 16),
    );
    expect(result.current.editor.sizeMode).toBe("review");

    await act(async () => result.current.editor.changeText("short"));
    await act(async () =>
      result.current.editor.measureContentHeight(2 * 22 + 16),
    );
    expect(result.current.editor.sizeMode).toBe("compact");
  });

  it("keeps the browser caret between a committed IME candidate and the unchanged suffix", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(Platform, "OS")!;
    Object.defineProperty(Platform, "OS", { configurable: true, value: "web" });
    try {
      const { result, unmount } = await renderHook(() => useHarness("前后"));
      const input = { value: "前ni后", selectionStart: 3, selectionEnd: 3 };
      Object.assign(result.current.editor.inputRef, { current: input });
      await act(async () => result.current.editor.changeText(input.value));
      expect(result.current.editor.selection).toEqual({ start: 3, end: 3 });
      Object.assign(input, { value: "前你后", selectionStart: 2, selectionEnd: 2 });
      await act(async () => result.current.editor.changeText(input.value));
      expect(result.current.editor.selection).toEqual({ start: 2, end: 2 });
      expect(result.current.editor.captureSendRecovery().history.present.selection).toEqual({ start: 2, end: 2 });
      await unmount();
    } finally {
      Object.defineProperty(Platform, "OS", descriptor);
    }
  });

  it.each(["quote", "code-block"] as const)("formats only browser-selected text in a restored CRLF draft with %s and preserves undo", async action => {
    const descriptor = Object.getOwnPropertyDescriptor(Platform, "OS")!;
    Object.defineProperty(Platform, "OS", { configurable: true, value: "web" });
    const original = "top\r\nmiddle\r\ntail";
    const input = { value: "top\nmiddle\ntail", selectionStart: 4, selectionEnd: 10, focus: jest.fn() };
    try {
      const { result, unmount } = await renderHook(() => useHarness(original));
      Object.assign(result.current.editor.inputRef, { current: input });
      await act(() => result.current.editor.changeSelection({ start: 4, end: 10 }));
      await act(() => result.current.editor.applyMarkdown(action));
      const expected = action === "quote" ? "top\r\n> middle\r\ntail" : "top\r\n```\r\nmiddle\r\n```\r\ntail";
      const selection = action === "quote" ? { start: 6, end: 12 } : { start: 8, end: 14 };
      expect(result.current.value).toBe(expected);
      expect(result.current.editor.selection).toEqual(selection);
      expect(expected.replace(/\r\n/g, "\n").slice(selection.start, selection.end)).toBe("middle");
      await act(() => result.current.editor.undo());
      expect(result.current.value).toBe(original);
      expect(result.current.editor.selection).toEqual({ start: 4, end: 10 });
      await act(() => result.current.editor.redo());
      expect(result.current.value).toBe(expected);
      expect(result.current.editor.selection).toEqual(selection);
      await unmount();
    } finally {
      Object.defineProperty(Platform, "OS", descriptor);
    }
  });

  it("keeps the browser caret when typing normalizes a restored CRLF draft and undo restores it", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(Platform, "OS")!;
    Object.defineProperty(Platform, "OS", { configurable: true, value: "web" });
    const original = "top\r\nmiddle\r\ntail";
    const input = { value: "top\nmiddle\ntail", selectionStart: 7, selectionEnd: 7, focus: jest.fn() };
    try {
      const { result, unmount } = await renderHook(() => useHarness(original));
      Object.assign(result.current.editor.inputRef, { current: input });
      await act(() => result.current.editor.changeSelection({ start: 7, end: 7 }));
      Object.assign(input, { value: "top\nmidXdle\ntail", selectionStart: 8, selectionEnd: 8 });
      await act(() => result.current.editor.changeText(input.value));
      expect(result.current.value).toBe(input.value);
      expect(result.current.editor.selection).toEqual({ start: 8, end: 8 });
      await act(() => result.current.editor.undo());
      expect(result.current.value).toBe(original);
      expect(result.current.editor.selection).toEqual({ start: 7, end: 7 });
      await act(() => result.current.editor.redo());
      expect(result.current.value).toBe(input.value);
      expect(result.current.editor.selection).toEqual({ start: 8, end: 8 });
      await unmount();
    } finally {
      Object.defineProperty(Platform, "OS", descriptor);
    }
  });

  it.each(["android", "ios"] as const)("keeps native CRLF selection offsets unchanged on %s", async platform => {
    const descriptor = Object.getOwnPropertyDescriptor(Platform, "OS")!;
    Object.defineProperty(Platform, "OS", { configurable: true, value: platform });
    try {
      const { result, unmount } = await renderHook(() => useHarness("top\r\nmiddle\r\ntail"));
      await act(() => result.current.editor.changeSelection({ start: 5, end: 11 }));
      await act(() => result.current.editor.applyMarkdown("quote"));
      expect(result.current.value).toBe("top\r\n> middle\r\ntail");
      expect(result.current.editor.selection).toEqual({ start: 7, end: 13 });
      await act(() => result.current.editor.undo());
      expect(result.current.value).toBe("top\r\nmiddle\r\ntail");
      expect(result.current.editor.selection).toEqual({ start: 5, end: 11 });
      await unmount();
    } finally {
      Object.defineProperty(Platform, "OS", descriptor);
    }
  });

  it("applies a Markdown action as an independent undo checkpoint", async () => {
    let now = 100;
    const onValueChange = jest.fn();
    const { result } = await renderHook(() =>
      useHarness("alpha", onValueChange, () => now),
    );
    await act(async () =>
      result.current.editor.changeSelection({ start: 0, end: 5 }),
    );
    await act(async () => result.current.editor.applyMarkdown("quote"));
    expect(result.current.value).toBe("> alpha");
    expect(onValueChange).toHaveBeenLastCalledWith("> alpha");

    now += 1;
    await act(async () => result.current.editor.undo());
    expect(result.current.value).toBe("alpha");
    expect(result.current.editor.selection).toEqual({ start: 0, end: 5 });
    expect(onValueChange).toHaveBeenLastCalledWith("alpha");
  });

  it("keeps the selection boundary through a multiline list edit and undo or redo", async () => {
    const original = "- alpha\n- beta";
    const originalSelection = { start: 0, end: 9 };
    const { result } = await renderHook(() => useHarness(original));
    await act(() => result.current.editor.changeSelection(originalSelection));

    await act(() => result.current.editor.applyMarkdown("unordered-list"));
    expect(result.current.value).toBe("alpha\nbeta");
    expect(result.current.editor.selection).toEqual({ start: 0, end: 6 });
    expect(result.current.value.slice(result.current.editor.selection.start, result.current.editor.selection.end)).toBe("alpha\n");

    await act(() => result.current.editor.undo());
    expect(result.current.value).toBe(original);
    expect(result.current.editor.selection).toEqual(originalSelection);

    await act(() => result.current.editor.redo());
    expect(result.current.value).toBe("alpha\nbeta");
    expect(result.current.editor.selection).toEqual({ start: 0, end: 6 });
  });

  it("formats an external append before commit and keeps it as the undo baseline", async () => {
    const view = await renderCommitHarness("Original", {});
    const appended = "Original\nSpoken next";
    await act(() => {
      view.current.editor.changeSelection({ start: 0, end: 8 });
      view.current.setExternalValue(appended);
      view.current.editor.applyMarkdown("quote");
    });
    expect(view.current.value).toBe("Original\n> Spoken next");
    expect(view.onValueChange).toHaveBeenCalledTimes(1);
    await act(() => view.current.editor.undo());
    expect(view.current.value).toBe(appended);
    expect(view.current.editor.canUndo).toBe(false);
    await act(() => view.current.editor.redo());
    expect(view.current.value).toBe("Original\n> Spoken next");
  });

  it.each(["undo", "redo"] as const)("does not let %s replace an external append before commit", async action => {
    const view = await renderCommitHarness("Original", {});
    await act(() => view.current.editor.changeText("Revised"));
    if (action === "redo") await act(() => view.current.editor.undo());
    const appended = view.current.value + "\nSpoken next";
    view.onValueChange.mockClear();
    await act(() => {
      view.current.setExternalValue(appended);
      view.current.editor[action]();
    });
    expect(view.current.value).toBe(appended);
    expect(view.onValueChange).not.toHaveBeenCalled();
    expect(view.current.editor.canUndo).toBe(false);
    expect(view.current.editor.canRedo).toBe(false);
  });

  it("records a tool edit against the latest external draft without writing an intermediate value", async () => {
    const onValueChange = jest.fn();
    const { result } = await renderHook(() => useHarness("Original draft", onValueChange));
    const baseline = "Original draft\n\n> Selected source";
    const inserted = baseline + "\nworkspace/qa.txt";

    await act(() => result.current.editor.applyToolText(inserted, baseline));
    expect(onValueChange).toHaveBeenCalledTimes(1);
    expect(onValueChange).toHaveBeenLastCalledWith(inserted);
    await act(() => result.current.editor.undo());
    expect(result.current.value).toBe(baseline);
    expect(result.current.editor.selection).toEqual({ start: baseline.length, end: baseline.length });
    await act(() => result.current.editor.redo());
    expect(result.current.value).toBe(inserted);
  });

  it.each(["accepted", "rejected"] as const)("keeps an external draft and tool history when an earlier send is %s", async outcome => {
    const { result } = await renderHook(() => useHarness("Submitted draft"));
    const recovery = result.current.editor.captureSendRecovery();
    await act(() => result.current.editor.beginOptimisticSend());
    const baseline = "> Next source";
    const inserted = baseline + "\nworkspace/qa.txt";
    await act(() => result.current.editor.applyToolText(inserted, baseline));

    await act(() => outcome === "accepted"
      ? result.current.editor.completeSuccessfulSend()
      : result.current.editor.restoreRejectedSend(recovery, inserted));
    expect(result.current.value).toBe(inserted);
    await act(() => result.current.editor.undo());
    expect(result.current.value).toBe(baseline);
    await act(() => result.current.editor.redo());
    expect(result.current.value).toBe(inserted);
  });

  it("isolates a tool's external baseline from earlier pending draft history", async () => {
    const { result } = await renderHook(() => useHarness("Submitted draft"));
    await act(() => result.current.editor.beginOptimisticSend());
    await act(() => result.current.editor.changeText("earlier draft"));
    await act(() => result.current.editor.changeText("earlier draft revised"));
    await act(() => result.current.editor.undo());
    expect(result.current.editor.canUndo).toBe(true);
    expect(result.current.editor.canRedo).toBe(true);
    const baseline = "earlier draft\nDictated note";
    const inserted = baseline + "\nworkspace/qa.txt";

    await act(() => result.current.editor.applyToolText(inserted, baseline));
    await act(() => result.current.editor.undo());
    expect(result.current.value).toBe(baseline);
    expect(result.current.editor.canUndo).toBe(false);
    await act(() => result.current.editor.undo());
    expect(result.current.value).toBe(baseline);
    await act(() => result.current.editor.redo());
    expect(result.current.value).toBe(inserted);
  });

  it("drops the old draft geometry when a tool follows an external clear before commit", async () => {
    const { result } = await renderHook(() => useHarness("Old large draft"));
    await act(() => result.current.editor.measureContentHeight(8 * 22 + 16));
    expect(result.current.editor.sizeMode).toBe("large");
    await act(() => result.current.editor.applyToolText("workspace/qa.txt", ""));
    expect(result.current.editor.sizeMode).toBe("compact");
    await act(() => result.current.editor.undo());
    expect(result.current.value).toBe("");
  });

  it("restores the prior Large geometry after a rejected optimistic send", async () => {
    const onValueChange = jest.fn();
    const { result } = await renderHook(() =>
      useHarness("eight-line draft", onValueChange),
    );
    await act(async () =>
      result.current.editor.measureContentHeight(8 * 22 + 16),
    );
    const recovery = result.current.editor.captureSendRecovery();
    await act(async () => result.current.editor.beginOptimisticSend());
    expect(result.current.value).toBe("");
    expect(result.current.editor.sizeMode).toBe("large");

    await act(async () =>
      result.current.editor.restoreRejectedSend(recovery, "eight-line draft"),
    );
    expect(result.current.value).toBe("eight-line draft");
    expect(result.current.editor.sizeMode).toBe("large");
  });

  it.each(["undo", "redo"] as const)("isolates %s during a send and restores its history if rejected", async (action) => {
    const { result } = await renderHook(() => useHarness("sent draft"));
    await act(async () => result.current.editor.changeText("edited sent draft"));
    if (action === "redo") await act(async () => result.current.editor.undo());
    await act(async () => result.current.editor.measureContentHeight(8 * 22 + 16));
    const recovery = result.current.editor.captureSendRecovery();

    await act(async () => result.current.editor.beginOptimisticSend());
    await act(async () => result.current.editor[action]());
    expect(result.current.value).toBe("");
    expect(result.current.editor.canUndo).toBe(false);
    expect(result.current.editor.canRedo).toBe(false);
    expect(result.current.editor.sizeMode).toBe("large");

    await act(async () => result.current.editor.restoreRejectedSend(recovery, recovery.text));
    expect(result.current.value).toBe(recovery.text);
    expect(result.current.editor.captureSendRecovery()).toEqual(recovery);
  });

  it.each(["different", "identical"] as const)("keeps the cursor and undo history of a new draft with %s text when sending fails", async (text) => {
    const sent = "The previous message";
    const remaining = text === "identical" ? sent : "The next draft";
    const firstParagraph = "A paragraph to recover.\n";
    const { result } = await renderHook(() => useHarness(sent));
    const recovery = result.current.editor.captureSendRecovery();
    await act(async () => result.current.editor.beginOptimisticSend());
    await act(async () => result.current.editor.changeText(firstParagraph + remaining));
    await act(async () => result.current.editor.changeSelection({ start: 0, end: firstParagraph.length }));
    await act(async () => result.current.editor.changeText(remaining));

    await act(async () => result.current.editor.restoreRejectedSend(recovery, remaining));
    expect(result.current.editor.selection).toEqual({ start: 0, end: 0 });
    await act(async () => result.current.editor.undo());
    expect(result.current.value).toBe(firstParagraph + remaining);
    expect(result.current.editor.selection).toEqual({ start: 0, end: firstParagraph.length });
    await act(async () => result.current.editor.redo());
    expect(result.current.value).toBe(remaining);
  });

  it("does not clear or resize a new draft when an earlier send completes", async () => {
    const onValueChange = jest.fn();
    const { result } = await renderHook(() =>
      useHarness("sent text", onValueChange),
    );
    await act(async () => result.current.editor.beginOptimisticSend());
    await act(async () =>
      result.current.editor.changeText("next\ndraft\nkeeps\nreview"),
    );
    await act(async () =>
      result.current.editor.measureContentHeight(4 * 22 + 16),
    );
    expect(result.current.editor.sizeMode).toBe("review");
    await act(async () => result.current.editor.completeSuccessfulSend());
    expect(result.current.value).toBe("next\ndraft\nkeeps\nreview");
    expect(result.current.editor.currentText()).toBe(
      "next\ndraft\nkeeps\nreview",
    );
    expect(result.current.editor.sizeMode).toBe("review");
  });

  it.each(["typing", "Markdown"] as const)("preserves an undone next draft from %s after the send succeeds", async (entry) => {
    const { result } = await renderHook(() => useHarness("sent draft"));
    await act(async () => result.current.editor.beginOptimisticSend());
    await act(async () => {
      if (entry === "typing") result.current.editor.changeText("next draft");
      else result.current.editor.applyMarkdown("quote");
    });
    const nextDraft = result.current.value;
    await act(async () => result.current.editor.undo());
    expect(result.current.value).toBe("");
    expect(result.current.editor.canRedo).toBe(true);

    await act(async () => result.current.editor.completeSuccessfulSend());
    expect(result.current.editor.canRedo).toBe(true);
    await act(async () => result.current.editor.redo());
    expect(result.current.value).toBe(nextDraft);
    await act(async () => result.current.editor.undo());
    expect(result.current.value).toBe("");
    expect(result.current.editor.canUndo).toBe(false);
  });

  it("keeps a formatted next draft independent of the sent edit history", async () => {
    const { result } = await renderHook(() => useHarness("sent draft"));
    await act(async () => result.current.editor.changeText("sent draft edited"));
    await act(async () => result.current.editor.beginOptimisticSend());
    await act(async () => result.current.editor.applyMarkdown("quote"));
    expect(result.current.value).toBe("> ");

    await act(async () => result.current.editor.undo());
    expect(result.current.value).toBe("");
    expect(result.current.editor.canUndo).toBe(false);
    await act(async () => result.current.editor.undo());
    expect(result.current.value).toBe("");
    await act(async () => result.current.editor.redo());
    expect(result.current.value).toBe("> ");

    await act(async () => result.current.editor.completeSuccessfulSend());
    expect(result.current.value).toBe("> ");
    await act(async () => result.current.editor.undo());
    expect(result.current.value).toBe("");
    expect(result.current.editor.canUndo).toBe(false);
  });

  it("accepts new draft measurements and retains formatting history while a send is pending", async () => {
    const { result } = await renderHook(() => useHarness("sent long draft"));
    await act(async () => result.current.editor.measureContentHeight(8 * 22 + 16));
    await act(async () => result.current.editor.beginOptimisticSend());
    await act(async () => result.current.editor.applyMarkdown("quote"));
    await act(async () => result.current.editor.measureContentHeight(22 + 16));
    expect(result.current.editor.sizeMode).toBe("compact");
    expect(result.current.editor.sizeState.lastValidContentHeight).toBe(22 + 16);

    await act(async () => result.current.editor.changeText("> next draft"));
    await act(async () => result.current.editor.undo());
    expect(result.current.value).toBe("> ");
  });

  it("clears text and history without touching attachment state", async () => {
    const onValueChange = jest.fn();
    const { result } = await renderHook(() =>
      useHarness("draft", onValueChange),
    );
    await act(async () => result.current.editor.changeText("draft!"));
    expect(result.current.editor.canUndo).toBe(true);
    await act(async () => result.current.editor.clearText());
    expect(result.current.value).toBe("");
    expect(onValueChange).toHaveBeenLastCalledWith("");
    expect(result.current.editor.sizeMode).toBe("compact");
    expect(result.current.editor.canUndo).toBe(false);
  });

  it("retains a restored draft measurement delivered before the parent synchronizes its value", async () => {
    const restored = "restored wrapped draft";
    const harness = await renderCommitHarness("", {
      "": 48,
      [restored]: 4 * 22 + 16,
    });
    await act(async () => harness.current.setExternalValue(restored));

    expect(harness.events.find((event) => event.value === restored)).toEqual({
      value: restored,
      currentText: "",
      height: 4 * 22 + 16,
    });
    expect(harness.current.editor.currentText()).toBe(restored);
    expect(harness.current.editor.sizeMode).toBe("review");
    expect(harness.current.editor.sizeState.lastValidContentHeight).toBe(
      4 * 22 + 16,
    );
    expect(harness.current.editor.selection).toEqual({
      start: restored.length,
      end: restored.length,
    });
    expect(harness.current.editor.canUndo).toBe(false);
    expect(harness.onValueChange).not.toHaveBeenCalled();
    expect(harness.markDraftChanged).not.toHaveBeenCalled();
  });

  it.each(["accepted", "rejected"] as const)("keeps externally appended draft geometry and edits when the earlier send is %s", async (outcome) => {
    const sent = "sent long draft";
    const transcript = "next dictated draft\nwith separate lines\nkept for later\nafter the send";
    const harness = await renderCommitHarness(sent, {
      [sent]: 8 * 22 + 16,
      "": 48,
      [transcript]: 4 * 22 + 16,
      [`${transcript}!`]: 4 * 22 + 16,
    });
    const recovery = harness.current.editor.captureSendRecovery();
    const oldMeasure = harness.current.editor.measureContentHeight;
    await act(async () => harness.current.editor.beginOptimisticSend());
    const emptyMeasure = harness.current.editor.measureContentHeight;
    expect(harness.current.editor.sizeState).toEqual(recovery.sizeState);

    await act(async () => harness.current.setExternalValue(transcript));
    expect(harness.events.find((event) => event.value === transcript)).toEqual({
      value: transcript,
      currentText: "",
      height: 4 * 22 + 16,
    });
    expect(harness.current.editor.currentText()).toBe(transcript);
    expect(harness.current.editor.sizeMode).toBe("review");
    expect(harness.current.editor.sizeState.lastValidContentHeight).toBe(4 * 22 + 16);
    const transcriptSize = harness.current.editor.sizeState;
    await act(async () => { oldMeasure(12 * 22 + 16); emptyMeasure(48); });
    expect(harness.current.editor.sizeState).toEqual(transcriptSize);

    await act(async () => harness.current.editor.changeText(`${transcript}!`));
    await act(async () => harness.current.editor.undo());
    expect(harness.current.editor.currentText()).toBe(transcript);
    if (outcome === "accepted") {
      await act(async () => harness.current.editor.completeSuccessfulSend());
    } else {
      await act(async () => harness.current.editor.restoreRejectedSend(recovery, transcript));
    }
    expect(harness.current.editor.currentText()).toBe(transcript);
    expect(harness.current.editor.sizeState).toEqual(transcriptSize);
    await act(async () => harness.current.editor.redo());
    expect(harness.current.editor.currentText()).toBe(`${transcript}!`);
  });

  it.each(["accepted", "rejected"] as const)("invalidates old redo when external text arrives during a send that is %s", async outcome => {
    const transcript = "dictated draft";
    const harness = await renderCommitHarness("sent draft", {});
    const recovery = harness.current.editor.captureSendRecovery();
    await act(() => harness.current.editor.beginOptimisticSend());
    await act(() => harness.current.editor.changeText("next draft"));
    await act(() => harness.current.editor.undo());
    expect(harness.current.value).toBe("");
    expect(harness.current.editor.canRedo).toBe(true);
    harness.onValueChange.mockClear();
    harness.markDraftChanged.mockClear();

    await act(() => harness.current.setExternalValue(transcript));
    expect(harness.current.editor.canUndo).toBe(false);
    expect(harness.current.editor.canRedo).toBe(false);
    expect(harness.current.editor.selection).toEqual({ start: transcript.length, end: transcript.length });
    await act(() => harness.current.editor.redo());
    expect(harness.current.value).toBe(transcript);
    expect(harness.onValueChange).not.toHaveBeenCalled();
    expect(harness.markDraftChanged).not.toHaveBeenCalled();

    await act(() => outcome === "accepted"
      ? harness.current.editor.completeSuccessfulSend()
      : harness.current.editor.restoreRejectedSend(recovery, transcript));
    await act(() => harness.current.editor.redo());
    expect(harness.current.editor.currentText()).toBe(transcript);
    await act(() => harness.current.editor.changeText(`${transcript}!`));
    await act(() => harness.current.editor.undo());
    expect(harness.current.value).toBe(transcript);
    expect(harness.current.editor.canUndo).toBe(false);
    await act(() => harness.current.editor.redo());
    expect(harness.current.value).toBe(`${transcript}!`);
  });

  it("resets externally cleared draft geometry even when native sends no empty measurement", async () => {
    const harness = await renderCommitHarness("long draft", {
      "long draft": 8 * 22 + 16,
    });
    expect(harness.current.editor.sizeMode).toBe("large");
    await act(async () => harness.current.setExternalValue(""));

    expect(harness.current.editor.currentText()).toBe("");
    expect(harness.current.editor.sizeState).toEqual({
      mode: "compact",
      largeOverride: "auto",
      lastValidContentHeight: 0,
      visualLineCount: 1,
    });
    expect(harness.current.editor.selection).toEqual({ start: 0, end: 0 });
    expect(harness.current.editor.canUndo).toBe(false);
    expect(harness.onValueChange).not.toHaveBeenCalled();
  });

  it("ignores an old draft measurement after external clear and a new draft commit", async () => {
    const harness = await renderCommitHarness("long draft", {
      "long draft": 8 * 22 + 16,
      "": 48,
      "next draft": 2 * 22 + 16,
    });
    const lateMeasure = harness.current.editor.measureContentHeight;
    await act(async () => harness.current.setExternalValue(""));
    await act(async () => harness.current.setExternalValue("next draft"));
    const currentSize = harness.current.editor.sizeState;
    await act(async () => lateMeasure(12 * 22 + 16));

    expect(harness.current.editor.currentText()).toBe("next draft");
    expect(harness.current.editor.sizeState).toEqual(currentSize);
    expect(harness.current.editor.sizeMode).toBe("compact");
    expect(harness.current.editor.sizeState.lastValidContentHeight).toBe(
      2 * 22 + 16,
    );
  });

  it("does not revive a retired measurement frame when the same text is restored again", async () => {
    const harness = await renderCommitHarness("same draft", {
      "same draft": 4 * 22 + 16,
      "other draft": 2 * 22 + 16,
    });
    const retiredMeasure = harness.current.editor.measureContentHeight;
    await act(async () => harness.current.setExternalValue("other draft"));
    await act(async () => harness.current.setExternalValue("same draft"));
    const currentSize = harness.current.editor.sizeState;
    await act(async () => retiredMeasure(8 * 22 + 16));

    expect(harness.current.editor.sizeState).toEqual(currentSize);
    expect(harness.current.editor.sizeMode).toBe("review");
    expect(harness.current.editor.currentText()).toBe("same draft");
  });

  it("rejects late measurements resolved with a retired line-height frame", async () => {
    const harness = await renderCommitHarness("draft", { draft: 4 * 22 + 16 });
    const retiredMeasure = harness.current.editor.measureContentHeight;
    await harness.rerenderLineHeight(44);
    await act(async () =>
      harness.current.editor.measureContentHeight(4 * 22 + 16),
    );
    const currentSize = harness.current.editor.sizeState;
    await act(async () => retiredMeasure(8 * 22 + 16));

    expect(harness.current.editor.sizeState).toEqual(currentSize);
    expect(harness.current.editor.sizeMode).toBe("compact");
  });

  it("preserves rejected-send recovery across empty commit measurements and their late callbacks", async () => {
    const harness = await renderCommitHarness("sent draft", {
      "sent draft": 8 * 22 + 16,
      "": 48,
    });
    const recovery = harness.current.editor.captureSendRecovery();
    await act(async () => harness.current.editor.beginOptimisticSend());
    const emptyFrameMeasure = harness.current.editor.measureContentHeight;
    expect(harness.current.editor.sizeState).toEqual(recovery.sizeState);
    await act(async () =>
      harness.current.editor.restoreRejectedSend(recovery, recovery.text),
    );
    await act(async () => emptyFrameMeasure(48));

    expect(harness.current.editor.currentText()).toBe(recovery.text);
    expect(harness.current.editor.sizeState).toEqual(recovery.sizeState);
    expect(harness.current.editor.sizeMode).toBe("large");
  });

  it("keeps a new draft commit measurement when a retired send frame measures or completes", async () => {
    const harness = await renderCommitHarness("sent draft", {
      "sent draft": 8 * 22 + 16,
      "": 48,
      "next draft": 4 * 22 + 16,
    });
    const oldSendMeasure = harness.current.editor.measureContentHeight;
    await act(async () => harness.current.editor.beginOptimisticSend());
    await act(async () => harness.current.editor.changeText("next draft"));
    const currentSize = harness.current.editor.sizeState;
    await act(async () => oldSendMeasure(8 * 22 + 16));
    await act(async () => harness.current.editor.completeSuccessfulSend());

    expect(harness.current.editor.currentText()).toBe("next draft");
    expect(harness.current.editor.sizeState).toEqual(currentSize);
    expect(harness.current.editor.sizeMode).toBe("review");
    expect(harness.current.editor.sizeState.lastValidContentHeight).toBe(
      4 * 22 + 16,
    );
  });
});
