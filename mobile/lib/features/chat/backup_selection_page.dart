import 'package:material_ui/material_ui.dart';
import 'package:rsfl/src/rust/api/backup.dart' show ChatBackupExportChoice;

/// Selection is local to this visit. Opening the list never reads message
/// bodies, changes the active conversation, or starts a file write.
class BackupSelectionPage extends StatefulWidget {
  const BackupSelectionPage({
    super.key,
    required this.rows,
    required this.saved,
    required this.initial,
  });

  final List<ChatBackupExportChoice> rows;
  final Set<String> saved;
  final List<String> initial;

  @override
  State<BackupSelectionPage> createState() => _BackupSelectionPageState();
}

class _BackupSelectionPageState extends State<BackupSelectionPage> {
  static const _pageSize = 100;
  static const _fileLimit = 500;
  final _selected = <String>{};
  final _nameOrdinals = <String, String>{};
  int _page = 0;

  static String _title(ChatBackupExportChoice row) {
    final title = row.title.trim();
    return title.isEmpty ? '未命名会话' : title;
  }

  @override
  void initState() {
    super.initState();
    final totals = <String, int>{};
    final seen = <String, int>{};
    for (final row in widget.rows) {
      totals.update(_title(row), (total) => total + 1, ifAbsent: () => 1);
    }
    for (final row in widget.rows) {
      final title = _title(row);
      final total = totals[title]!;
      if (total > 1) {
        final ordinal = seen.update(title, (n) => n + 1, ifAbsent: () => 1);
        _nameOrdinals[row.id] = '同名 $ordinal/$total';
      }
    }
    final available = widget.rows.map((row) => row.id).toSet();
    _selected.addAll(widget.initial.where(available.contains));
    final start = widget.rows.indexWhere(
      (row) => _selected.isEmpty
          ? !widget.saved.contains(row.id)
          : _selected.contains(row.id),
    );
    if (start >= 0) _page = start ~/ _pageSize;
  }

  @override
  Widget build(BuildContext context) {
    final localizations = MaterialLocalizations.of(context);
    final rows = widget.rows;
    final start = _page * _pageSize;
    final page = rows.skip(start).take(_pageSize).toList(growable: false);
    // A batch shortcut should not silently select conversations already saved
    // into another file this visit. They can still be reselected individually.
    final remaining = page
        .map((row) => row.id)
        .where((id) => !widget.saved.contains(id) && !_selected.contains(id));
    final canAddPage =
        remaining.isNotEmpty &&
        _selected.length + remaining.length <= _fileLimit;
    final canRemovePage = page.any((row) => _selected.contains(row.id));
    return Scaffold(
      appBar: AppBar(title: const Text('选择要导出的会话')),
      body: SafeArea(
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Align(
                alignment: AlignmentDirectional.centerStart,
                child: Text(
                  _selected.length == _fileLimit
                      ? '已选 500 个，已达单文件上限。其余会话可另存一份。'
                      : '已选 ${_selected.length} 个会话',
                ),
              ),
            ),
            if (rows.length > 1)
              Wrap(
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  if (rows.length > _pageSize)
                    IconButton(
                      tooltip: '上一页',
                      onPressed: _page == 0
                          ? null
                          : () => setState(() => _page--),
                      icon: const Icon(Icons.chevron_left),
                    ),
                  Text('${start + 1}–${start + page.length} / ${rows.length}'),
                  if (rows.length > _pageSize)
                    IconButton(
                      tooltip: '下一页',
                      onPressed: start + page.length == rows.length
                          ? null
                          : () => setState(() => _page++),
                      icon: const Icon(Icons.chevron_right),
                    ),
                  TextButton(
                    onPressed: canAddPage
                        ? () => setState(() => _selected.addAll(remaining))
                        : canRemovePage
                        ? () => setState(
                            () =>
                                _selected.removeAll(page.map((row) => row.id)),
                          )
                        : null,
                    child: Text(
                      !canAddPage && canRemovePage ? '撤销本页选择' : '选中本页未保存的会话',
                    ),
                  ),
                ],
              ),
            Expanded(
              child: ListView.builder(
                key: ValueKey(_page),
                itemCount: page.length,
                itemBuilder: (context, index) {
                  final row = page[index];
                  final checked = _selected.contains(row.id);
                  final updated =
                      row.updatedAtMs > 0 && row.updatedAtMs <= 8640000000000000
                      ? DateTime.fromMillisecondsSinceEpoch(row.updatedAtMs)
                      : null;
                  final updatedLabel = updated == null
                      ? null
                      : '${localizations.formatCompactDate(updated)} '
                            '${localizations.formatTimeOfDay(TimeOfDay.fromDateTime(updated), alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context))}';
                  return CheckboxListTile(
                    value: checked,
                    title: Text(
                      _title(row),
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                    subtitle: Text(
                      [
                        ?_nameOrdinals[row.id],
                        '${row.messageCount} 条消息',
                        ?updatedLabel,
                        if (widget.saved.contains(row.id)) '本次已保存',
                      ].join(' · '),
                    ),
                    onChanged: !checked && _selected.length == _fileLimit
                        ? null
                        : (on) => setState(() {
                            if (on == true) {
                              _selected.add(row.id);
                            } else {
                              _selected.remove(row.id);
                            }
                          }),
                  );
                },
              ),
            ),
            Padding(
              padding: const EdgeInsets.all(8),
              child: FilledButton(
                onPressed: _selected.isEmpty
                    ? null
                    : () => Navigator.pop(context, _selected.toList()),
                child: const Text('预览所选会话'),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
