import 'dart:async';

import 'package:flutter/services.dart' show PlatformException;
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/rust_error_code.dart';

import 'agent_tasks_page.dart';
import 'library_actions.dart';
import 'library_editor.dart';
import 'library_source_page.dart';
import 'note_tasks_page.dart';
import 'workspace_agent_page.dart';

export 'library_actions.dart' show LibraryRow;
export 'library_source_page.dart' show LibrarySourcePage;

class LibraryPage extends StatefulWidget {
  const LibraryPage({
    super.key,
    this.onCite,
    this.actions = const LibraryActions(),
  });
  final Future<void> Function(String workspaceId, LibraryRow row)? onCite;
  final LibraryActions actions;
  @override
  State<LibraryPage> createState() => _LibraryPageState();
}

enum _LibraryAction { import, importDocuments, memory, tasks, agentTasks }

class _LibraryPageState extends State<LibraryPage> {
  final _query = TextEditingController();
  LibraryScope? _scope;
  LibraryKind? _kind;
  List<LibraryRow> _rows = [];
  String? _error;
  bool _loading = true, _busy = false;
  int _generation = 0;
  Timer? _debounce;
  bool get _choose => widget.onCite != null;

  @override
  void initState() {
    super.initState();
    _initialize();
  }

  Future<void> _initialize() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final scope = await widget.actions.current();
      if (!mounted) return;
      _scope = scope;
      await _search();
    } catch (_) {
      if (mounted) {
        setState(() {
          _loading = false;
          _error = '读不到当前工作区，请重试。';
        });
      }
    }
  }

  void _invalidate() {
    _generation++;
    _debounce?.cancel();
    _rows = [];
    _error = null;
    _loading = true;
  }

  Future<void> _search() async {
    final scope = _scope;
    if (scope == null) return;
    setState(_invalidate);
    final token = _generation;
    try {
      final rows = await widget.actions.search(
        scope.id,
        _query.text.trim(),
        _kind,
      );
      if (mounted && token == _generation) setState(() => _rows = rows);
    } catch (_) {
      if (mounted && token == _generation) {
        setState(() => _error = '暂时读不到本工作区的内容，请重试。');
      }
    } finally {
      if (mounted && token == _generation) setState(() => _loading = false);
    }
  }

  void _queryChanged(String _) {
    setState(_invalidate);
    _debounce = Timer(const Duration(milliseconds: 180), _search);
  }

  Future<void> _chooseScope() async {
    if (_choose || _busy) return;
    setState(() => _busy = true);
    try {
      final all = await widget.actions.scopes();
      if (!mounted) return;
      // null means dismiss; the empty value is a user action, not a database ID.
      final id = await showModalBottomSheet<String>(
        context: context,
        builder: (sheet) => SafeArea(
          child: ListView(
            shrinkWrap: true,
            children: [
              for (final s in all)
                ListTile(
                  title: Text(s.name),
                  selected: s.id == _scope?.id,
                  onTap: () => Navigator.pop(sheet, s.id),
                ),
              ListTile(
                leading: const Icon(Icons.add),
                title: const Text('新建工作区'),
                onTap: () => Navigator.pop(sheet, ''),
              ),
            ],
          ),
        ),
      );
      if (id == null || id == _scope?.id || !mounted) return;
      final String? name = id.isEmpty
          ? await libraryNameDialog(
              context,
              label: '工作区名称',
              action: '创建',
              limit: 80,
            )
          : null;
      if (!mounted || (id.isEmpty && name == null)) return;
      setState(() {
        _invalidate();
        _scope = null;
      });
      final scope = id.isEmpty
          ? await widget.actions.createScope(name!)
          : await widget.actions.selectScope(id);
      if (!mounted) return;
      _scope = scope;
      _kind = null;
      _query.clear();
      await _search();
    } catch (_) {
      if (mounted) {
        setState(() {
          _loading = false;
          _error = '无法确认工作区，请重新读取。';
        });
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _openSource(LibraryRow row) async {
    final scope = _scope;
    if (scope == null || _busy) return;
    await Navigator.push<void>(
      context,
      MaterialPageRoute(
        builder: (_) => LibrarySourcePage(
          workspaceId: scope.id,
          scopeName: scope.name,
          itemId: row.id,
          expectedRevision: row.revision,
          offset: _query.text.trim().isEmpty ? 0 : row.offset,
          excerpt: _query.text.trim().isEmpty ? null : row.excerpt,
          readOnly: _choose,
          actions: widget.actions,
        ),
      ),
    );
    if (mounted && scope.id == _scope?.id) await _search();
  }

  Future<void> _cite(LibraryRow row) async {
    final scope = _scope;
    final callback = widget.onCite;
    if (scope == null || callback == null || _busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final item = await widget.actions.read(scope.id, row.id);
      if (!mounted || ModalRoute.of(context)?.isCurrent != true) return;
      if (item.id != row.id ||
          citationStart(item, row.revision, row.offset, row.excerpt) == null) {
        throw StateError('Stale citation');
      }
      await callback(scope.id, row);
      if (mounted &&
          ModalRoute.of(context)?.isCurrent == true &&
          Navigator.canPop(context)) {
        Navigator.pop(context);
      }
    } catch (_) {
      if (mounted) setState(() => _error = '无法引用这段内容，请重新检索并核对原文。');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _manage(_LibraryAction action) async {
    final scope = _scope;
    if (scope == null || _choose || _busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      if (action == _LibraryAction.importDocuments) {
        await _importDocuments(scope);
        return;
      } else if (action == _LibraryAction.tasks ||
          action == _LibraryAction.agentTasks) {
        LibrarySourcePage result(String id, String body) =>
            LibrarySourcePage.savedNote(
              workspaceId: scope.id,
              itemId: id,
              expectedBody: body,
              actions: widget.actions,
            );
        await Navigator.push<void>(
          context,
          MaterialPageRoute(
            builder: (_) => action == _LibraryAction.agentTasks
                ? AgentTasksPage(scope: scope, actions: widget.actions)
                : NoteTasksPage(
                    actions: widget.actions,
                    scope: scope.id,
                    scopeName: scope.name,
                    resultBuilder: result,
                  ),
          ),
        );
      } else {
        final text = action == _LibraryAction.import
            ? await widget.actions.openText()
            : '';
        if (text == null ||
            !mounted ||
            ModalRoute.of(context)?.isCurrent != true) {
          return;
        }
        await Navigator.push<LibraryItem>(
          context,
          MaterialPageRoute(
            builder: (_) => LibraryEditor(
              actions: widget.actions,
              scope: scope.id,
              kind: action == _LibraryAction.import
                  ? LibraryKind.document
                  : LibraryKind.memory,
              initialBody: text,
            ),
          ),
        );
      }
      if (mounted && scope.id == _scope?.id) await _search();
    } catch (_) {
      if (mounted) {
        setState(() => _error = '无法读取内容。导入时请选择不超过 512 KiB 的 UTF-8 纯文本文件。');
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _importDocuments(LibraryScope scope) async {
    final actions = widget.actions;
    bool stillViewing() =>
        mounted &&
        _scope?.id == scope.id &&
        ModalRoute.of(context)?.isCurrent == true;
    DocumentBackupPreview? preview;
    var committing = false;
    try {
      final bytes = await actions.openDocumentBackup();
      if (bytes == null || !stillViewing()) return;
      preview = await actions.previewDocumentBackup(scope.id, bytes);
      if (!mounted || !stillViewing()) return;
      final reviewed = preview;
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (dialog) => AlertDialog(
          title: const Text('导入旧版文档'),
          scrollable: true,
          content: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text('目标工作区：${reviewed.workspaceName}'),
              Text('${reviewed.titles.length} 篇文档。只带入标题和正文，每次确认都新增副本，不覆盖已有资料。'),
              if (reviewed.warnings.isNotEmpty) ...[
                const SizedBox(height: 8),
                for (final warning in reviewed.warnings) Text(warning),
              ],
              const Divider(),
              for (final title in reviewed.titles)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  child: Text(title),
                ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialog, false),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(dialog, true),
              child: const Text('导入为副本'),
            ),
          ],
        ),
      );
      if (confirmed != true || !stillViewing()) return;
      committing = true;
      final count = await actions.commitDocumentBackup(reviewed.ticket);
      if (!stillViewing()) return;
      _kind = LibraryKind.document;
      _query.clear();
      await _search();
      if (mounted && stillViewing()) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text('已导入 $count 篇文档。')));
      }
    } catch (error) {
      if (!stillViewing()) return;
      final code = error is PlatformException
          ? error.code
          : rustErrorCode(error);
      setState(() {
        _error = switch (code) {
          'workspace_changed' || 'preview_gone' => '工作区或预览已变化，没有导入。请重新选择备份。',
          'backup_size' ||
          'limit' => '每份最多 100 篇文档、16 MiB。文件或内容超限时不会截断，请保留旧版备份。',
          'no_documents' => '这份备份没有选择已保存文档。请从旧版重新导出文档。',
          'invalid_text' =>
            '没有导入。每篇需要有效标题（最多 180 个字符）及非空正文（最多 512 KiB）。请保留旧版备份。',
          _ when committing => '未能确认导入结果。请先在资料库核对，应用不会自动重试。',
          _ => '无法读取这份备份。请选择旧版包含已保存文档的 JSON 文件。',
        };
      });
    } finally {
      if (preview != null && !committing) {
        try {
          await actions.discardDocumentBackup(preview.ticket);
        } catch (_) {
          // The ticket expires without writing if cleanup is unavailable.
        }
      }
    }
  }

  Future<void> _ask(LibraryScope scope) async {
    await Navigator.push<void>(
      context,
      MaterialPageRoute(
        builder: (_) => WorkspaceAgentPage(
          scope: scope,
          actions: widget.actions,
          initialQuery: _query.text,
        ),
      ),
    );
    if (mounted && scope.id == _scope?.id) await _search();
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _query.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final scope = _scope;
    return Scaffold(
      appBar: AppBar(
        title: Text(_choose ? '选择引用' : '资料库'),
        actions: [
          if (!_choose && scope != null)
            PopupMenuButton<_LibraryAction>(
              key: const Key('library-more'),
              tooltip: '资料操作',
              enabled: !_busy,
              onSelected: _manage,
              itemBuilder: (_) => [
                const PopupMenuItem(
                  value: _LibraryAction.import,
                  child: Text('导入文本'),
                ),
                const PopupMenuItem(
                  value: _LibraryAction.importDocuments,
                  child: Text('导入旧版文档'),
                ),
                const PopupMenuItem(
                  value: _LibraryAction.memory,
                  child: Text('新增记忆'),
                ),
                const PopupMenuItem(
                  value: _LibraryAction.tasks,
                  child: Text('笔记任务'),
                ),
                const PopupMenuItem(
                  value: _LibraryAction.agentTasks,
                  child: Text('Agent 任务'),
                ),
              ],
            ),
        ],
      ),
      body: SafeArea(
        child: CustomScrollView(
          slivers: [
            SliverPadding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
              sliver: SliverList.list(
                children: [
                  if (scope != null)
                    Wrap(
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        _choose
                            ? Text('工作区：${scope.name}')
                            : TextButton.icon(
                                key: const Key('library-scope'),
                                onPressed: _busy ? null : _chooseScope,
                                icon: const Icon(Icons.folder_outlined),
                                label: Text('${scope.name} ▾'),
                              ),
                        if (!_choose)
                          TextButton.icon(
                            onPressed: _busy ? null : () => _ask(scope),
                            icon: const Icon(Icons.question_answer_outlined),
                            label: const Text('询问资料'),
                          ),
                      ],
                    ),
                  TextField(
                    key: const Key('library-search'),
                    controller: _query,
                    enabled: scope != null && !_busy,
                    onChanged: _queryChanged,
                    onSubmitted: (_) => _search(),
                    decoration: const InputDecoration(
                      labelText: '在此工作区搜索',
                      prefixIcon: Icon(Icons.search),
                    ),
                  ),
                  Wrap(
                    spacing: 6,
                    children: [
                      for (final kind in <LibraryKind?>[
                        null,
                        LibraryKind.document,
                        LibraryKind.memory,
                        LibraryKind.note,
                      ])
                        ChoiceChip(
                          label: Text(
                            kind == null ? '全部' : libraryKindName(kind),
                          ),
                          selected: kind == _kind,
                          onSelected: scope == null || _busy
                              ? null
                              : (_) {
                                  _kind = kind;
                                  _search();
                                },
                        ),
                    ],
                  ),
                  if (_error != null)
                    Semantics(
                      liveRegion: true,
                      child: Column(
                        children: [
                          Text(_error!),
                          TextButton(
                            onPressed: _busy
                                ? null
                                : scope == null
                                ? _initialize
                                : _search,
                            child: const Text('重新读取'),
                          ),
                        ],
                      ),
                    ),
                ],
              ),
            ),
            if (_loading)
              const SliverToBoxAdapter(
                child: Center(
                  child: CircularProgressIndicator(semanticsLabel: '正在读取资料'),
                ),
              )
            else if (_rows.isEmpty && _error == null)
              SliverToBoxAdapter(
                child: Padding(
                  padding: const EdgeInsets.all(20),
                  child: Column(
                    children: [
                      Text(
                        _query.text.trim().isEmpty
                            ? '此范围还没有内容。'
                            : '没有找到相关内容，可换个词或调整类别。',
                      ),
                      if (!_choose && _query.text.trim().isEmpty)
                        TextButton(
                          onPressed: _busy
                              ? null
                              : () => _manage(
                                  _kind == LibraryKind.memory
                                      ? _LibraryAction.memory
                                      : _LibraryAction.import,
                                ),
                          child: Text(
                            _kind == LibraryKind.memory ? '新增记忆' : '导入文本',
                          ),
                        ),
                    ],
                  ),
                ),
              )
            else
              SliverList.builder(
                itemCount: _rows.length,
                itemBuilder: (_, i) {
                  final row = _rows[i];
                  return ListTile(
                    key: ValueKey('library-row-${row.id}'),
                    title: Text(
                      row.title,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                    subtitle: Text(
                      '${libraryKindName(row.kind)} · ${row.excerpt}',
                      maxLines: 3,
                      overflow: TextOverflow.ellipsis,
                    ),
                    onTap: _busy ? null : () => _openSource(row),
                    trailing: _choose
                        ? TextButton(
                            key: ValueKey('library-cite-${row.id}'),
                            onPressed: _busy ? null : () => _cite(row),
                            child: const Text('引用'),
                          )
                        : null,
                  );
                },
              ),
          ],
        ),
      ),
    );
  }
}
