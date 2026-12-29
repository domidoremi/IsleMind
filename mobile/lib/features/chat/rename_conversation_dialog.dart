import 'package:material_ui/material_ui.dart';

class RenameConversationDialog extends StatefulWidget {
  const RenameConversationDialog({super.key, required this.original});
  final String original;

  @override
  State<RenameConversationDialog> createState() =>
      _RenameConversationDialogState();
}

class _RenameConversationDialogState extends State<RenameConversationDialog> {
  late final _edit = TextEditingController.fromValue(
    TextEditingValue(
      text: widget.original,
      selection: TextSelection(
        baseOffset: 0,
        extentOffset: widget.original.length,
      ),
    ),
  );

  @override
  void dispose() {
    _edit.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) =>
      ValueListenableBuilder<TextEditingValue>(
        valueListenable: _edit,
        builder: (context, value, _) {
          final title = value.text.trim();
          final tooLong = title.runes.length > 120;
          final controls = value.text.runes.any(
            (c) => c < 0x20 || (c >= 0x7f && c <= 0x9f),
          );
          final canSave =
              title.isNotEmpty &&
              !tooLong &&
              !controls &&
              title != widget.original &&
              !(value.isComposingRangeValid && !value.composing.isCollapsed);
          return AlertDialog(
            scrollable: true,
            title: const Text('重命名会话'),
            content: TextField(
              key: const Key('conversation-title-input'),
              autofocus: true,
              controller: _edit,
              textInputAction: TextInputAction.done,
              decoration: InputDecoration(
                labelText: '会话名称',
                errorText: tooLong
                    ? '名称最多 120 个字符。'
                    : controls
                    ? '名称不能包含控制字符。'
                    : null,
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context),
                child: const Text('取消'),
              ),
              FilledButton(
                onPressed: canSave ? () => Navigator.pop(context, title) : null,
                child: const Text('保存名称'),
              ),
            ],
          );
        },
      );
}
