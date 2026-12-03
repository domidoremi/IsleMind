import 'package:material_ui/material_ui.dart';

import 'library_actions.dart';

class LibraryEditor extends StatefulWidget {
  const LibraryEditor({
    super.key,
    required this.actions,
    required this.scope,
    required this.kind,
    this.original,
    this.initialBody = '',
  });
  final LibraryActions actions;
  final String scope;
  final LibraryKind kind;
  final LibraryItem? original;
  final String initialBody;
  @override
  State<LibraryEditor> createState() => _LibraryEditorState();
}

class _LibraryEditorState extends State<LibraryEditor> {
  late final _title = TextEditingController(text: widget.original?.title);
  late final _body = TextEditingController(
    text: widget.original?.body ?? widget.initialBody,
  );
  bool _busy = false;
  bool _dirty = false;
  bool _asking = false;
  String? _error;

  void _edited(String _) {
    final dirty =
        _title.text != (widget.original?.title ?? '') ||
        _body.text != (widget.original?.body ?? widget.initialBody);
    if (dirty != _dirty) setState(() => _dirty = dirty);
  }

  Future<void> _leave(bool didPop, LibraryItem? _) async {
    if (didPop || !_dirty || _busy || _asking) return;
    _asking = true;
    try {
      final discard = await showDialog<bool>(
        context: context,
        builder: (dialog) => AlertDialog(
          title: const Text('放弃未保存的更改？'),
          content: const Text('返回后，本次修改不会保存。'),
          scrollable: true,
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialog, false),
              child: const Text('继续编辑'),
            ),
            TextButton(
              onPressed: () => Navigator.pop(dialog, true),
              child: const Text('放弃更改'),
            ),
          ],
        ),
      );
      if (discard == true &&
          mounted &&
          ModalRoute.of(context)?.isCurrent == true) {
        Navigator.pop(context);
      }
    } finally {
      _asking = false;
    }
  }

  Future<void> _save() async {
    if (_busy) return;
    if (_title.text.trim().isEmpty || _body.text.trim().isEmpty) {
      setState(() => _error = '请填写标题和正文。');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final result = await widget.actions.save(
        widget.scope,
        widget.original,
        widget.kind,
        _title.text.trim(),
        _body.text,
      );
      if (mounted && ModalRoute.of(context)?.isCurrent == true) {
        Navigator.pop(context, result);
      }
    } catch (_) {
      if (mounted) setState(() => _error = '未能确认保存。当前输入仍在；请核对资料是否已变更，不会强制覆盖。');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  void dispose() {
    _title.dispose();
    _body.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => PopScope<LibraryItem>(
    canPop: !_busy && !_dirty,
    onPopInvokedWithResult: _leave,
    child: Scaffold(
      appBar: AppBar(
        title: Text(
          '${widget.original == null ? '新增' : '编辑'}${libraryKindName(widget.kind)}',
        ),
      ),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            TextField(
              key: const Key('library-edit-title'),
              controller: _title,
              onChanged: _edited,
              enabled: !_busy,
              decoration: const InputDecoration(labelText: '标题'),
            ),
            TextField(
              key: const Key('library-edit-body'),
              controller: _body,
              onChanged: _edited,
              enabled: !_busy,
              minLines: 5,
              maxLines: null,
              decoration: const InputDecoration(labelText: '正文'),
            ),
            if (_error != null)
              Semantics(liveRegion: true, child: Text(_error!)),
            const SizedBox(height: 16),
            FilledButton(
              key: const Key('library-save'),
              onPressed: _busy ? null : _save,
              child: Text(_busy ? '正在保存…' : '保存'),
            ),
          ],
        ),
      ),
    ),
  );
}

// Native titles reject Unicode control characters. Only the derived title
// goes through this helper; the selected excerpt is saved verbatim.
final _controlCharacters = RegExp(r'[\x00-\x1f\x7f-\x9f]');

String singleLineLibraryName(String text) =>
    text.replaceAll(RegExp(r'[\s\x00-\x1f\x7f-\x9f]+'), ' ').trim();

Future<String?> libraryNameDialog(
  BuildContext context, {
  required String label,
  required String action,
  String? description,
  int limit = 180,
  String initial = '',
}) {
  var name = initial;
  String? validationError(String value) => _controlCharacters.hasMatch(value)
      ? '请输入单行名称。'
      : value.runes.take(limit + 1).length > limit
      ? '最多 $limit 个字符。'
      : null;
  return showDialog<String>(
    context: context,
    builder: (dialog) => StatefulBuilder(
      builder: (context, update) {
        final value = name.trim();
        final error = validationError(value);
        final input = TextFormField(
          initialValue: initial,
          autofocus: true,
          decoration: InputDecoration(labelText: label, errorText: error),
          onChanged: (v) => update(() => name = v),
        );
        return AlertDialog(
          title: Text(label),
          scrollable: true,
          content: description == null
              ? input
              : Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(description),
                    const SizedBox(height: 12),
                    input,
                  ],
                ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialog),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: value.isEmpty || error != null
                  ? null
                  : () {
                      final submitted = name.trim();
                      if (submitted.isNotEmpty &&
                          validationError(submitted) == null) {
                        Navigator.pop(dialog, submitted);
                      }
                    },
              child: Text(action),
            ),
          ],
        );
      },
    ),
  );
}
