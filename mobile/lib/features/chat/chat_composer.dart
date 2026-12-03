import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';
import 'package:rsfl/features/appearance/isle_surface.dart';

import 'chat_controller.dart';

class ChatComposer extends StatefulWidget {
  const ChatComposer({
    super.key,
    required this.chat,
    required this.maxLines,
    required this.chooseTarget,
    required this.compact,
  });

  final ChatController chat;
  final int maxLines;
  final Future<void> Function() chooseTarget;
  final bool compact;

  @override
  State<ChatComposer> createState() => _ChatComposerState();
}

class _ChatComposerState extends State<ChatComposer> {
  final _draft = TextEditingController();
  String? _displayedId;
  bool _submitting = false;

  @override
  void initState() {
    super.initState();
    widget.chat.addListener(_restore);
    _restore();
  }

  @override
  void didUpdateWidget(covariant ChatComposer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.chat != widget.chat) {
      oldWidget.chat.removeListener(_restore);
      widget.chat.addListener(_restore);
      _restore();
    }
  }

  // Do not reset the selection or IME composition on ordinary notifications.
  // A different conversation, even with identical text, owns a fresh editor.
  void _restore() {
    final chat = widget.chat;
    if (_displayedId == chat.conversationId && _draft.text == chat.draft) {
      return;
    }
    _displayedId = chat.conversationId;
    _draft.value = TextEditingValue(
      text: chat.draft,
      selection: TextSelection.collapsed(offset: chat.draft.length),
    );
  }

  Future<void> _send() async {
    final value = _draft.value;
    if (_submitting || !_canSend(value)) return;
    setState(() => _submitting = true);
    try {
      if (widget.chat.connection == null) {
        await widget.chooseTarget();
        return; // Returning to a draft is not consent to send it.
      }
      await widget.chat.send(value.text);
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  bool _canSend(TextEditingValue value) =>
      widget.chat.canConfigure &&
      (value.text.trim().isNotEmpty ||
          (widget.compact && widget.chat.connection == null)) &&
      !(value.isComposingRangeValid && !value.composing.isCollapsed);

  @override
  void dispose() {
    widget.chat.removeListener(_restore);
    _draft.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final chat = widget.chat;
    final owner = chat.conversationId;
    final showStop = chat.busy && !chat.sending;
    final connectFirst = chat.connection == null;
    final shortEditor = widget.maxLines == 1;
    final verticalPadding = widget.compact ? 4.0 : 12.0;
    final inputStyle = theme.textTheme.bodyLarge;
    final maxInputHeight = shortEditor
        ? math.max(
            kMinInteractiveDimension,
            MediaQuery.textScalerOf(context).scale(inputStyle?.fontSize ?? 16) *
                    (inputStyle?.height ?? 1.5) +
                verticalPadding * 2,
          )
        : double.infinity;
    return IsleSurface(
      child: DecoratedBox(
        decoration: BoxDecoration(
          border: Border(top: BorderSide(color: colors.outlineVariant)),
        ),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              Expanded(
                key: ValueKey(
                  owner,
                ), // End the previous conversation's IME client.
                child: TextField(
                  key: const Key('chat-input'),
                  controller: _draft,
                  readOnly: !chat.canEditDraft,
                  onChanged: (value) {
                    if (owner != null) chat.editDraft(owner, value);
                  },
                  minLines: 1,
                  // A single-line EditableText filters out line breaks. Keep
                  // the editor multiline and constrain only its visible height.
                  maxLines: shortEditor ? 2 : widget.maxLines,
                  keyboardType: TextInputType.multiline,
                  textInputAction: TextInputAction.newline,
                  decoration: InputDecoration(
                    hintText: chat.otherConversationRunning
                        ? '其他会话正在回复，可先写草稿'
                        : '输入消息',
                    filled: true,
                    fillColor: colors.surfaceContainerHigh,
                    constraints: shortEditor
                        ? BoxConstraints(maxHeight: maxInputHeight)
                        : null,
                    contentPadding: EdgeInsets.symmetric(
                      horizontal: 16,
                      vertical: verticalPadding,
                    ),
                    border: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(20),
                    ),
                    focusedBorder: OutlineInputBorder(
                      borderSide: BorderSide(color: colors.primary, width: 2),
                      borderRadius: BorderRadius.circular(20),
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 8),
              ValueListenableBuilder<TextEditingValue>(
                valueListenable: _draft,
                builder: (context, value, _) => IconButton.filled(
                  key: const Key('chat-submit'),
                  tooltip: showStop
                      ? '停止'
                      : chat.otherConversationRunning
                      ? '其他会话正在回复'
                      : connectFirst
                      ? '选择模型'
                      : '发送',
                  constraints: const BoxConstraints.tightFor(
                    width: 48,
                    height: 48,
                  ),
                  onPressed: showStop
                      ? (chat.stopping ? null : chat.stop)
                      : (!_submitting && _canSend(value) ? _send : null),
                  icon: (chat.sending || chat.stopping)
                      ? SizedBox.square(
                          dimension: 18,
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            semanticsLabel: chat.stopping ? '正在停止' : '正在发送',
                          ),
                        )
                      : Icon(
                          showStop
                              ? Icons.stop_rounded
                              : connectFirst
                              ? Icons.link
                              : Icons.arrow_upward_rounded,
                        ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
