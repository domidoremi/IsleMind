import 'dart:async';
import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/backup_files.dart';
import 'package:rsfl/app/rust_error_code.dart';
import 'package:rsfl/src/rust/api/backup.dart' as native;

import 'backup_selection_page.dart';

class ConversationBackups {
  const ConversationBackups();

  Future<native.ChatBackupPreview> preview(Uint8List bytes) =>
      native.previewChatBackup(bytes: bytes);
  Future<int> commit(String ticket, {required bool onlyNew}) => onlyNew
      ? native.commitNewChatBackup(ticket: ticket)
      : native.commitChatBackup(ticket: ticket);
  Future<void> discard(String ticket) =>
      Future<void>.sync(() => native.discardChatBackup(ticket: ticket));
  Future<native.ChatBackupExport> prepareExport() => native.exportChatBackup();
  Future<List<native.ChatBackupExportChoice>> choices() =>
      native.listChatBackupExportChoices();
  Future<native.ChatBackupExport> prepareSelected(List<String> ids) =>
      native.exportSelectedChatBackup(conversationIds: ids);
}

/// Pops with the number of imported copies only after Rust confirms the commit.
class ConversationBackupPage extends StatefulWidget {
  const ConversationBackupPage({
    super.key,
    this.files = const BackupFiles(),
    this.backups = const ConversationBackups(),
  });

  final BackupFiles files;
  final ConversationBackups backups;

  @override
  State<ConversationBackupPage> createState() => _ConversationBackupPageState();
}

enum _Work { open, discard, commit, choose, prepare, save }

class _ConversationBackupPageState extends State<ConversationBackupPage> {
  native.ChatBackupPreview? _preview;
  native.ChatBackupExport? _export;
  List<String>? _exportIds;
  List<String> _lastSelection = const [];
  final _savedSelections = <String>{};
  _Work? _work;
  String? _notice;

  bool get _idle => _work == null;
  bool get _writing => _work == _Work.commit || _work == _Work.save;

  void _begin(_Work work) => setState(() {
    _work = work;
    _notice = null;
  });

  void _finish() {
    if (mounted) setState(() => _work = null);
  }

  static Future<void> _forget(
    ConversationBackups backups,
    String ticket,
  ) async {
    try {
      await backups.discard(ticket);
    } catch (_) {
      // Leaving the page never commits a preview. Never replay a failed write.
    }
  }

  Future<void> _open() async {
    if (!_idle || _preview != null || _export != null) return;
    final backups = widget.backups;
    _begin(_Work.open);
    try {
      final bytes = await widget.files.open();
      if (!mounted ||
          bytes == null ||
          ModalRoute.of(context)?.isCurrent == false) {
        return;
      }
      final preview = await backups.preview(bytes);
      if (!mounted || ModalRoute.of(context)?.isCurrent == false) {
        await _forget(backups, preview.ticket);
        return;
      }
      setState(() => _preview = preview);
    } catch (_) {
      if (mounted) {
        setState(() => _notice = '无法读取或识别这份备份。请检查文件是否完整、格式是否受支持，再重新选择。');
      }
    } finally {
      _finish();
    }
  }

  Future<void> _cancelPreview() async {
    final preview = _preview;
    if (!_idle || preview == null) return;
    _begin(_Work.discard);
    _preview = null;
    await _forget(widget.backups, preview.ticket);
    if (mounted) setState(() => _notice = '已取消预览，没有导入会话。');
    _finish();
  }

  Future<void> _commit({required bool onlyNew}) async {
    final preview = _preview;
    if (!_idle || preview == null || preview.conversationCount == 0) return;
    final backups = widget.backups;
    _begin(_Work.commit);
    _preview = null; // This ticket must not be used for a second commit.
    try {
      final count = await backups.commit(preview.ticket, onlyNew: onlyNew);
      if (!mounted) return;
      if (count == 0) {
        setState(() => _notice = '没有新会话，未修改本机记录。');
        return;
      }
      setState(() => _notice = '已导入 $count 个会话副本。');
      final navigator = Navigator.of(context);
      if (navigator.canPop() && ModalRoute.of(context)?.isCurrent == true) {
        navigator.pop<int>(count);
      }
    } catch (error) {
      await _forget(backups, preview.ticket);
      if (mounted) {
        setState(() {
          _notice = switch (rustErrorCode(error)) {
            'preview_changed' => '工作区里的会话已变化，没有导入。请重新选择备份。',
            'preview_gone' => '预览已失效，没有导入。请重新选择备份。',
            _ => '未能确认导入结果。请返回会话列表核对，再决定是否重新选择备份。不会自动重试。',
          };
        });
      }
    } finally {
      _finish();
    }
  }

  Future<void> _prepare({bool choose = false}) async {
    if (!_idle || _preview != null || _export != null) return;
    _begin(choose ? _Work.choose : _Work.prepare);
    List<String>? ids;
    try {
      if (choose) {
        final rows = await widget.backups.choices();
        if (!mounted || ModalRoute.of(context)?.isCurrent != true) return;
        ids = await Navigator.push<List<String>>(
          context,
          MaterialPageRoute(
            builder: (_) => BackupSelectionPage(
              rows: rows,
              saved: _savedSelections,
              initial: _lastSelection,
            ),
          ),
        );
        if (ids == null ||
            !mounted ||
            ModalRoute.of(context)?.isCurrent != true) {
          return;
        }
        _lastSelection = ids;
        setState(() => _work = _Work.prepare);
      }
      final data = ids == null
          ? await widget.backups.prepareExport()
          : await widget.backups.prepareSelected(ids);
      if (mounted && ModalRoute.of(context)?.isCurrent == true) {
        setState(() {
          _export = data;
          _exportIds = ids;
        });
      }
    } catch (error) {
      if (mounted) {
        final code = rustErrorCode(error);
        setState(() {
          _notice = code == 'limit'
              ? (ids?.length == 1
                    ? '这一个会话也超过单文件限制，未截断或导出。请保留本机记录，不要卸载应用。'
                    : '这些会话超过单文件限制。请选择较少会话，分次另存。每份最多 500 个会话、25,000 条消息和 16 MiB。')
              : '无法准备会话备份。请返回会话列表核对后重新选择。';
        });
      }
    } finally {
      _finish();
    }
  }

  Future<void> _save() async {
    final data = _export;
    if (!_idle || data == null) return;
    _begin(_Work.save);
    try {
      final saved = await widget.files.save(data.bytes);
      if (!mounted) return;
      setState(() {
        if (!saved) {
          _notice = '已取消保存，仍可重新选择保存位置。';
          return;
        }
        final ids = _exportIds;
        _export = null;
        _exportIds = null;
        _lastSelection = const [];
        if (ids == null) {
          _notice = '备份已保存。';
        } else {
          _savedSelections.addAll(ids);
          _notice = '所选的 ${ids.length} 个会话已保存。可以继续选择其他会话，另存为新文件。';
        }
      });
    } catch (_) {
      if (mounted) {
        setState(() => _notice = '未能确认备份已保存。请检查所选位置；若文件不完整，可另选新文件保存。');
      }
    } finally {
      _finish();
    }
  }

  @override
  void dispose() {
    final preview = _preview;
    if (preview != null) unawaited(_forget(widget.backups, preview.ticket));
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final preview = _preview;
    final newCount = preview == null
        ? 0
        : preview.conversationCount - preview.duplicateCount;
    final export = _export;
    final status = switch (_work) {
      _Work.open => '正在读取备份…',
      _Work.discard => '正在取消预览…',
      _Work.commit => '正在导入会话副本…',
      _Work.choose => '正在读取会话列表…',
      _Work.prepare => '正在准备备份…',
      _Work.save => '正在保存备份…',
      null => _notice,
    };
    final heading = Theme.of(context).textTheme.titleMedium;
    return PopScope<int>(
      canPop: !_writing,
      child: Scaffold(
        appBar: AppBar(title: const Text('备份与恢复')),
        body: SafeArea(
          child: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 640),
              child: ListView(
                padding: const EdgeInsets.fromLTRB(20, 16, 20, 24),
                children: [
                  if (status != null)
                    Semantics(
                      liveRegion: true,
                      child: Padding(
                        padding: const EdgeInsets.only(bottom: 16),
                        child: Text(status),
                      ),
                    ),
                  if (preview != null) ...[
                    Semantics(
                      header: true,
                      child: Text('导入预览', style: heading),
                    ),
                    Text('导入到：${preview.workspaceName}'),
                    Text(
                      '${preview.conversationCount} 个会话 · ${preview.messageCount} 条消息',
                    ),
                    const Text('导入会创建副本，不覆盖已有会话。'),
                    if (preview.duplicateCount > 0)
                      Text('已有 ${preview.duplicateCount} 个会话来自同一记录，内容可能不同。'),
                    if (preview.conversations.isNotEmpty)
                      _ImportReviewRows(rows: preview.conversations),
                    if (preview.skippedCategories.isNotEmpty)
                      Text('不会导入：${preview.skippedCategories.join('、')}'),
                    for (final warning in preview.warnings) Text(warning),
                    if (preview.conversationCount == 0)
                      const Text('没有可以导入的会话。')
                    else if (newCount == 0)
                      const Text('这份备份没有新会话。'),
                    const SizedBox(height: 16),
                    if (newCount > 0)
                      FilledButton(
                        key: const Key('backup-confirm-import'),
                        onPressed: _idle ? () => _commit(onlyNew: true) : null,
                        child: Text(
                          preview.duplicateCount == 0
                              ? '导入 $newCount 个会话'
                              : '仅导入 $newCount 个新会话',
                        ),
                      ),
                    if (preview.duplicateCount > 0)
                      OutlinedButton(
                        key: const Key('backup-import-all-copies'),
                        onPressed: _idle ? () => _commit(onlyNew: false) : null,
                        child: const Text('全部另存为副本'),
                      ),
                    TextButton(
                      onPressed: _idle ? _cancelPreview : null,
                      child: const Text('取消预览'),
                    ),
                  ] else if (export != null) ...[
                    Semantics(
                      header: true,
                      child: Text('导出预览', style: heading),
                    ),
                    Text('导出自：${export.workspaceName}'),
                    Text(
                      '${export.conversationCount} 个会话 · ${export.messageCount} 条消息',
                    ),
                    if (_exportIds != null)
                      const Text('本文件只包含你选中的会话，不是整个工作区的备份。'),
                    const Text(
                      '导出会话、消息和引用摘录；有路由的会话另含模型与路由提示。不含连接地址、UA、密钥、执行授权、文档原文、记忆、任务或草稿。文件未加密，请保存到你信任的位置。',
                    ),
                    const SizedBox(height: 8),
                    const Text(
                      '首次导入旧版会保留原会话，另建副本。若已在旧版修改副本，再导入同一文件遇到冲突时请取消；如需继续，请先把修改后的会话另存为新备份。确认导入会替换副本，不会同步改动。',
                    ),
                    for (final warning in export.warnings) Text(warning),
                    const SizedBox(height: 16),
                    FilledButton(
                      key: const Key('backup-save'),
                      onPressed: _idle ? _save : null,
                      child: const Text('选择位置并保存'),
                    ),
                    TextButton(
                      onPressed: !_idle
                          ? null
                          : () => setState(() {
                              _export = null;
                              _exportIds = null;
                              _notice = null;
                            }),
                      child: const Text('取消导出'),
                    ),
                  ] else if (!_writing && _work != _Work.discard) ...[
                    Semantics(
                      header: true,
                      child: Text('从备份恢复会话', style: heading),
                    ),
                    const Text('先查看可恢复的内容，再决定是否导入。'),
                    const SizedBox(height: 8),
                    FilledButton(
                      key: const Key('backup-open'),
                      onPressed: _idle ? _open : null,
                      child: const Text('选择备份文件'),
                    ),
                    const SizedBox(height: 24),
                    Semantics(
                      header: true,
                      child: Text('备份本机会话', style: heading),
                    ),
                    const Text('先查看本次导出范围，再选择文件保存位置。'),
                    const SizedBox(height: 8),
                    OutlinedButton(
                      key: const Key('backup-export'),
                      onPressed: _idle ? () => _prepare() : null,
                      child: const Text('准备导出'),
                    ),
                    TextButton(
                      key: const Key('backup-export-selected'),
                      onPressed: _idle ? () => _prepare(choose: true) : null,
                      child: const Text('选择部分会话导出'),
                    ),
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _ImportReviewRows extends StatelessWidget {
  const _ImportReviewRows({required this.rows});

  final List<native.ChatBackupReviewRow> rows;
  static const _inlineLimit = 4;

  Widget _row(native.ChatBackupReviewRow row) => ListTile(
    dense: true,
    contentPadding: EdgeInsets.zero,
    title: Text(
      row.title.trim().isEmpty ? '未命名会话' : row.title,
      maxLines: 2,
      overflow: TextOverflow.ellipsis,
    ),
    subtitle: Text(
      '${row.duplicate ? '已有同源会话，仅在全部另存时导入' : '新会话'} · ${row.messageCount} 条消息',
    ),
  );

  @override
  Widget build(BuildContext context) {
    if (rows.length <= _inlineLimit) {
      return Column(children: [for (final row in rows) _row(row)]);
    }
    return Align(
      alignment: AlignmentDirectional.centerStart,
      child: TextButton(
        onPressed: () => Navigator.of(context).push<void>(
          MaterialPageRoute(
            builder: (context) => Scaffold(
              appBar: AppBar(title: Text('${rows.length} 个待核对会话')),
              body: SafeArea(
                child: Center(
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 640),
                    child: ListView.builder(
                      padding: const EdgeInsets.symmetric(horizontal: 20),
                      itemCount: rows.length,
                      itemBuilder: (_, index) => _row(rows[index]),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
        child: Text('查看 ${rows.length} 个会话'),
      ),
    );
  }
}
