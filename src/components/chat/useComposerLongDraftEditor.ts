import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Platform, type TextInput } from "react-native";

import {
  createComposerEditHistory,
  recordComposerEdit,
  redoComposerEdit,
  resetComposerEditHistory,
  undoComposerEdit,
  type ComposerEditHistory,
  type ComposerEditKind,
} from "./composerEditHistory";
import {
  applyComposerMarkdownAction,
  normalizeComposerSelection,
  type ComposerMarkdownAction,
  type ComposerTextSelection,
} from "./composerMarkdownEditing";
import {
  createComposerSizeState,
  resolveComposerSizeState,
  type ComposerSizeEvent,
  type ComposerSizeState,
} from "./composerLongDraftState";

export interface ComposerSendRecovery {
  sizeState: ComposerSizeState;
  history: ComposerEditHistory;
  selection: ComposerTextSelection;
  text: string;
}

interface UseComposerLongDraftEditorInput {
  value: string;
  readCurrentContent: () => string;
  onValueChange: (value: string) => void;
  markDraftChanged: (text: string) => void;
  lineHeight: number;
  verticalPadding: number;
  now?: () => number;
}

interface ComposerMeasurementFrame {
  value: string;
  resolveSize: (
    event: ComposerSizeEvent,
    measuredContentHeight?: number,
  ) => void;
}

function readWebInputSelection(input: TextInput | null, text: string): ComposerTextSelection | undefined {
  if (Platform.OS !== "web" || !input) return;
  const field = input as unknown as HTMLInputElement | HTMLTextAreaElement;
  if (field.value !== text || typeof field.selectionStart !== "number" || typeof field.selectionEnd !== "number") return;
  return { start: field.selectionStart, end: field.selectionEnd };
}

function mapWebComposerSelection(
  text: string,
  selection: ComposerTextSelection,
  direction: "from-input" | "to-input",
): ComposerTextSelection {
  if (Platform.OS !== "web" || !text.includes("\r\n")) return selection;
  // Textareas expose LF offsets even when the restored draft still contains CRLF.
  // Keep edit history in original-text offsets and translate only at the input boundary.
  const fromInput = direction === "from-input";
  const mapOffset = (position: number) => {
    let raw = 0, displayed = 0;
    while (raw < text.length && (fromInput ? displayed : raw) < position) {
      raw += text[raw] === "\r" && text[raw + 1] === "\n" ? 2 : 1;
      displayed += 1;
    }
    return fromInput ? raw : displayed;
  };
  return { start: mapOffset(selection.start), end: mapOffset(selection.end) };
}

function nextTypingSelection(
  previousText: string,
  nextText: string,
  selection: ComposerTextSelection,
): ComposerTextSelection {
  const selectedLength = selection.end - selection.start;
  const insertedLength = Math.max(
    0,
    nextText.length - (previousText.length - selectedLength),
  );
  const cursor = Math.min(nextText.length, selection.start + insertedLength);
  return { start: cursor, end: cursor };
}

function editKind(
  previousText: string,
  nextText: string,
  selection: ComposerTextSelection,
): ComposerEditKind {
  const replacedLength = selection.end - selection.start;
  const insertedLength = Math.max(
    0,
    nextText.length - (previousText.length - replacedLength),
  );
  return insertedLength >= 8 ? "paste" : "typing";
}

export function useComposerLongDraftEditor({
  value,
  readCurrentContent,
  onValueChange,
  markDraftChanged,
  lineHeight,
  verticalPadding,
  now = Date.now,
}: UseComposerLongDraftEditorInput) {
  const inputRef = useRef<TextInput>(null);
  const valueRef = useRef(value);
  const selectionRef = useRef<ComposerTextSelection>({
    start: value.length,
    end: value.length,
  });
  const [selection, setSelection] = useState(selectionRef.current);
  const initialHistory = createComposerEditHistory({
    text: value,
    selection: selectionRef.current,
  });
  const historyRef = useRef(initialHistory);
  const [history, setHistory] = useState(initialHistory);
  const initialSizeState = createComposerSizeState();
  const sizeStateRef = useRef(initialSizeState);
  const [sizeState, setSizeState] = useState(initialSizeState);
  const sendPendingRef = useRef(false);
  const newDraftDuringSendRef = useRef(false);
  const committedMeasurementFrameRef = useRef<ComposerMeasurementFrame | null>(
    null,
  );
  const committedMeasurementFramesRef = useRef(
    new WeakSet<ComposerMeasurementFrame>(),
  );
  const pendingMeasurementsRef = useRef(
    new WeakMap<ComposerMeasurementFrame, number>(),
  );

  const updateHistory = useCallback((next: ComposerEditHistory) => {
    historyRef.current = next;
    setHistory(next);
  }, []);

  const updateSize = useCallback((next: ComposerSizeState) => {
    const previous = sizeStateRef.current;
    // Fabric can report the same content measurement again during a commit.
    // Keep that notification idempotent instead of scheduling another layout.
    if (previous.mode === next.mode && previous.largeOverride === next.largeOverride &&
      previous.lastValidContentHeight === next.lastValidContentHeight &&
      previous.visualLineCount === next.visualLineCount) return;
    sizeStateRef.current = next;
    setSizeState(next);
  }, []);

  const changeSelection = useCallback((next: ComposerTextSelection) => {
    const normalized = normalizeComposerSelection(
      next,
      valueRef.current.length,
    );
    selectionRef.current = normalized;
    historyRef.current = {
      ...historyRef.current,
      present: {
        text: valueRef.current,
        selection: normalized,
      },
    };
    setSelection(normalized);
  }, []);

  const changeInputSelection = useCallback((next: ComposerTextSelection) => {
    changeSelection(mapWebComposerSelection(valueRef.current, next, "from-input"));
  }, [changeSelection]);

  const focusAfterTool = useCallback(() => {
    requestAnimationFrame(() => inputRef.current?.focus());
  }, []);

  const resolveSize = useCallback(
    (
      event: ComposerSizeEvent,
      measuredContentHeight = sizeStateRef.current.lastValidContentHeight,
    ) => {
      if (
        sendPendingRef.current &&
        !newDraftDuringSendRef.current &&
        event === "measure"
      )
        return;
      updateSize(
        resolveComposerSizeState({
          content: valueRef.current,
          measuredContentHeight,
          lineHeight,
          verticalPadding,
          state: sizeStateRef.current,
          event,
        }),
      );
    },
    [lineHeight, updateSize, verticalPadding],
  );

  const measurementFrame = useMemo(
    () => ({ value, resolveSize }),
    [resolveSize, value],
  );
  const measureContentHeight = useCallback(
    (height: number) => {
      if (committedMeasurementFrameRef.current === measurementFrame) {
        if (valueRef.current === measurementFrame.value)
          resolveSize("measure", height);
      } else if (!committedMeasurementFramesRef.current.has(measurementFrame)) {
        // Native commit measurements can arrive before the parent's layout effects.
        pendingMeasurementsRef.current.set(measurementFrame, height);
      }
    },
    [measurementFrame, resolveSize],
  );

  const commitSnapshot = useCallback(
    (
      text: string,
      nextSelection: ComposerTextSelection,
      kind: ComposerEditKind,
      refocus: boolean,
      baseText = valueRef.current,
    ) => {
      let baseline = historyRef.current;
      if (baseText !== valueRef.current) {
        // An external append can precede this tool action in the same commit.
        const base = { text: baseText, selection: { start: baseText.length, end: baseText.length } };
        baseline = resetComposerEditHistory(baseline, base);
        if (baseText.length === 0) updateSize(createComposerSizeState());
      }
      if (sendPendingRef.current && !newDraftDuringSendRef.current) {
        updateSize(createComposerSizeState());
        newDraftDuringSendRef.current = true;
      }
      const normalized = normalizeComposerSelection(nextSelection, text.length);
      const nextHistory = recordComposerEdit(
        baseline,
        { text, selection: normalized },
        { kind, timestamp: now() },
      );
      valueRef.current = text;
      selectionRef.current = normalized;
      setSelection(normalized);
      updateHistory(nextHistory);
      markDraftChanged(text);
      onValueChange(text);
      if (refocus) focusAfterTool();
    },
    [focusAfterTool, markDraftChanged, now, onValueChange, updateHistory, updateSize],
  );

  const changeText = useCallback(
    (nextText: string, nextSelection?: ComposerTextSelection, append?: { previousNativeText: string; text: string; baseText: string }) => {
      // Caret and edit kind refer to the native text. Undo starts from the complete draft.
      const previousText = append?.previousNativeText ?? valueRef.current;
      commitSnapshot(
        append?.text ?? nextText,
        nextSelection ?? readWebInputSelection(inputRef.current, nextText) ??
          nextTypingSelection(previousText, nextText, selectionRef.current),
        editKind(previousText, nextText, selectionRef.current),
        false,
        append?.baseText,
      );
    },
    [commitSnapshot],
  );

  const applyHistory = useCallback(
    (next: ComposerEditHistory) => {
      // External changes reset the history at commit. Do not replay it in the meantime.
      if (next === historyRef.current || readCurrentContent() !== valueRef.current) return;
      updateHistory(next);
      valueRef.current = next.present.text;
      changeSelection(next.present.selection);
      markDraftChanged(next.present.text);
      onValueChange(next.present.text);
      focusAfterTool();
    },
    [
      changeSelection,
      focusAfterTool,
      markDraftChanged,
      onValueChange,
      readCurrentContent,
      updateHistory,
    ],
  );

  const resetDraft = useCallback(() => {
    sendPendingRef.current = false;
    newDraftDuringSendRef.current = false;
    valueRef.current = "";
    const empty = { text: "", selection: { start: 0, end: 0 } };
    changeSelection(empty.selection);
    updateHistory(resetComposerEditHistory(historyRef.current, empty));
    updateSize(createComposerSizeState());
  }, [changeSelection, updateHistory, updateSize]);

  useLayoutEffect(() => {
    // Clearing then appending identical text in one batch changes the editor ref but not the prop.
    if (valueRef.current === value) return;
    valueRef.current = value;
    const externalSelection = {
      start: value.length,
      end: value.length,
    };
    changeSelection(externalSelection);
    updateHistory(
      resetComposerEditHistory(historyRef.current, {
        text: value,
        selection: externalSelection,
      }),
    );
    if (!sendPendingRef.current) {
      if (value.length === 0) updateSize(createComposerSizeState());
    } else if (value.length > 0 && !newDraftDuringSendRef.current) {
      newDraftDuringSendRef.current = true;
      updateSize(createComposerSizeState());
    }
  });

  useLayoutEffect(() => {
    committedMeasurementFrameRef.current = measurementFrame;
    committedMeasurementFramesRef.current.add(measurementFrame);
    const height = pendingMeasurementsRef.current.get(measurementFrame);
    pendingMeasurementsRef.current.delete(measurementFrame);
    if (height !== undefined && valueRef.current === measurementFrame.value) {
      resolveSize("measure", height);
    }
    return () => {
      if (committedMeasurementFrameRef.current === measurementFrame) {
        committedMeasurementFrameRef.current = null;
      }
    };
  }, [measurementFrame, resolveSize]);

  return {
    inputRef,
    selection: mapWebComposerSelection(valueRef.current, selection, "to-input"),
    sizeState,
    sizeMode: sizeState.mode,
    visualLineCount: sizeState.visualLineCount,
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    currentText: () => valueRef.current,
    refocus: focusAfterTool,
    changeSelection: changeInputSelection,
    changeText,
    measureContentHeight,
    notifyBlur: () => resolveSize("blur"),
    notifyKeyboardHide: () => resolveSize("keyboard-hide"),
    expandLarge: () => resolveSize("manual-expand"),
    collapseLarge: () => resolveSize("manual-collapse"),
    applyToolText: (text: string, baseText?: string) => {
      commitSnapshot(text, { start: text.length, end: text.length }, "tool", false, baseText);
    },
    applyMarkdown: (action: ComposerMarkdownAction) => {
      const text = readCurrentContent();
      const cursor = text === valueRef.current
        ? selectionRef.current
        : { start: text.length, end: text.length };
      const edit = applyComposerMarkdownAction(text, cursor, action);
      commitSnapshot(edit.text, edit.selection, "tool", true, text);
    },
    undo: () => applyHistory(undoComposerEdit(historyRef.current)),
    redo: () => applyHistory(redoComposerEdit(historyRef.current)),
    resetDraft,
    captureSendRecovery: (): ComposerSendRecovery => ({
      sizeState: sizeStateRef.current,
      history: historyRef.current,
      selection: selectionRef.current,
      text: valueRef.current,
    }),
    beginOptimisticSend: () => {
      sendPendingRef.current = true;
      newDraftDuringSendRef.current = false;
      valueRef.current = "";
      const empty = { text: "", selection: { start: 0, end: 0 } };
      changeSelection(empty.selection);
      updateHistory(resetComposerEditHistory(historyRef.current, empty));
      onValueChange("");
    },
    completeSuccessfulSend: () => {
      if (!sendPendingRef.current) return;
      sendPendingRef.current = false;
      if (valueRef.current.length === 0) {
        if (!newDraftDuringSendRef.current) {
          const empty = { text: "", selection: { start: 0, end: 0 } };
          updateHistory(resetComposerEditHistory(historyRef.current, empty));
        }
        updateSize(createComposerSizeState());
      }
      newDraftDuringSendRef.current = false;
    },
    restoreRejectedSend: (
      recovery: ComposerSendRecovery,
      restoredText: string,
    ) => {
      sendPendingRef.current = false;
      newDraftDuringSendRef.current = false;
      // A nonempty draft typed during the send owns its selection and history,
      // even when the user typed the same message again.
      if (restoredText && restoredText === valueRef.current) {
        markDraftChanged(restoredText);
        return;
      }
      const restoringOriginal = restoredText === recovery.text;
      valueRef.current = restoredText;
      const restoredSelection = normalizeComposerSelection(
        restoringOriginal
          ? recovery.selection
          : { start: restoredText.length, end: restoredText.length },
        restoredText.length,
      );
      changeSelection(restoredSelection);
      updateHistory(
        restoringOriginal
          ? recovery.history
          : createComposerEditHistory({
              text: restoredText,
              selection: restoredSelection,
            }),
      );
      if (restoringOriginal) updateSize(recovery.sizeState);
      markDraftChanged(restoredText);
      onValueChange(restoredText);
    },
    clearText: () => {
      resetDraft();
      markDraftChanged("");
      onValueChange("");
      focusAfterTool();
    },
  };
}
