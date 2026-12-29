import 'dart:math' as math;

import 'package:flutter/rendering.dart' show RenderParagraph;
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/rust_error_code.dart';
import 'package:rsfl/src/rust/api/agent.dart' show previewAgentNote;

import 'agent_note_page.dart';
import 'library_actions.dart';
import 'library_editor.dart';
import 'note_tasks_page.dart';

class LibrarySourcePage extends StatefulWidget {
  const LibrarySourcePage({
    super.key,
    required this.workspaceId,
    required this.itemId,
    this.expectedRevision,
    this.offset = 0,
    this.excerpt,
    this.readOnly = true,
    this.scopeName,
    this.actions = const LibraryActions(),
  }) : _expectedNoteBody = null,
       _reviewNoteTitle = null;

  /// A completed task points to the note as originally written (revision 1).
  const LibrarySourcePage.savedNote({
    super.key,
    required this.workspaceId,
    required this.itemId,
    required String expectedBody,
    required this.actions,
  }) : _expectedNoteBody = expectedBody,
       _reviewNoteTitle = null,
       expectedRevision = 1,
       offset = 0,
       excerpt = null,
       scopeName = null,
       readOnly = true;

  /// Review an exact excerpt before starting a new, manual save request.
  const LibrarySourcePage.reviewNote({
    super.key,
    required this.workspaceId,
    required this.itemId,
    required int revision,
    required this.offset,
    required this.excerpt,
    required String noteTitle,
    required this.scopeName,
    required this.actions,
  }) : expectedRevision = revision,
       _reviewNoteTitle = noteTitle,
       _expectedNoteBody = null,
       readOnly = true;

  final String workspaceId, itemId;
  final int? expectedRevision;
  final int offset;
  final String? excerpt, scopeName;
  final bool readOnly;
  final LibraryActions actions;
  final String? _expectedNoteBody;
  final String? _reviewNoteTitle;
  @override
  State<LibrarySourcePage> createState() => _LibrarySourcePageState();
}

enum _ItemAction { edit, exportText, exportDocument, delete }

class _LibrarySourcePageState extends State<LibrarySourcePage> {
  final _paragraph = GlobalKey();
  final _selection = SelectionListenerNotifier();
  LibraryItem? _item;
  String? _error;
  int? _start, _end;
  bool _loading = true, _busy = false;
  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
      _item = null;
      _start = _end = null;
    });
    try {
      final item = await widget.actions.read(widget.workspaceId, widget.itemId);
      final quote = widget.excerpt;
      final noteBody = widget._expectedNoteBody;
      int? start, end;
      if (item.id != widget.itemId ||
          (widget._reviewNoteTitle != null &&
              (quote == null || quote.isEmpty)) ||
          (widget.expectedRevision != null &&
              item.revision != widget.expectedRevision) ||
          (noteBody != null &&
              (item.kind != LibraryKind.note || item.body != noteBody))) {
        throw StateError('source changed');
      }
      if (quote != null && quote.isNotEmpty) {
        start = citationStart(
          item,
          widget.expectedRevision,
          widget.offset,
          quote,
        );
        if (start == null) throw StateError('excerpt changed');
        end = start + quote.length;
      } else if (widget.offset != 0) {
        if (widget.offset < 0) throw StateError('bad offset');
        var i = 0;
        for (final rune in item.body.runes) {
          if (i++ == widget.offset) {
            end = (start ?? 0) + (rune > 0xffff ? 2 : 1);
            break;
          }
          start = (start ?? 0) + (rune > 0xffff ? 2 : 1);
        }
        if (end == null) throw StateError('missing location');
      }
      if (!mounted) return;
      setState(() {
        _item = item;
        _start = start;
        _end = end;
      });
      if (start != null && end != null) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (!mounted) return;
          final render = _paragraph.currentContext?.findRenderObject();
          if (render is RenderParagraph) {
            final boxes = render.getBoxesForSelection(
              TextSelection(baseOffset: start!, extentOffset: end!),
            );
            if (boxes.isNotEmpty) {
              render.showOnScreen(rect: boxes.first.toRect().inflate(4));
            }
          }
        });
      }
    } catch (_) {
      if (mounted) {
        setState(() {
          _error = widget._expectedNoteBody == null
              ? '原文不可用，可能已更改、删除或不在此工作区。'
              : '回执对应的笔记版本不可用。笔记可能已编辑、删除或不在当前工作区。';
        });
      }
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _manageItem(_ItemAction action) async {
    final item = _item;
    if (_busy || widget.readOnly || item == null) return;
    setState(() => _busy = true);
    try {
      if (action == _ItemAction.exportText ||
          action == _ItemAction.exportDocument) {
        await _exportItem(item, legacy: action == _ItemAction.exportDocument);
      } else if (action == _ItemAction.edit) {
        final saved = await Navigator.push<LibraryItem>(
          context,
          MaterialPageRoute(
            builder: (_) => LibraryEditor(
              actions: widget.actions,
              scope: widget.workspaceId,
              kind: item.kind,
              original: item,
            ),
          ),
        );
        if (mounted && saved != null) {
          setState(() {
            _item = saved;
            _start = _end = null;
            _error = null;
          });
        }
      } else {
        final ok = await showDialog<bool>(
          context: context,
          builder: (dialog) => AlertDialog(
            title: const Text('删除这项内容？'),
            content: Text('「${item.title}」将从此工作区移除；原有引用将不能再打开这份原文。'),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(dialog, false),
                child: const Text('取消'),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(dialog, true),
                child: const Text('删除'),
              ),
            ],
          ),
        );
        if (!mounted || ok != true) return;
        await widget.actions.delete(widget.workspaceId, item);
        if (mounted && ModalRoute.of(context)?.isCurrent == true) {
          Navigator.pop(context);
        }
      }
    } catch (_) {
      if (mounted) setState(() => _error = '无法确认变更，请返回资料列表核对。不会覆盖新版本。');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _exportItem(LibraryItem shown, {required bool legacy}) async {
    final scope = widget.workspaceId;
    final actions = widget.actions;
    bool stillViewing() =>
        mounted &&
        ModalRoute.of(context)?.isCurrent == true &&
        widget.workspaceId == scope &&
        widget.itemId == shown.id &&
        !widget.readOnly;
    setState(() => _error = null);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: Text(legacy ? '导出给旧版' : '导出为文本'),
        scrollable: true,
        content: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              legacy
                  ? '将此文档的标题和正文保存为旧版可导入的明文备份。不包含原件身份、出处或授权，请选择可信的位置。'
                  : '仅将以下标题和正文保存为 UTF-8 明文。不含授权或任务信息，请选择可信的位置。',
            ),
            const Divider(),
            Text(shown.title, style: Theme.of(dialog).textTheme.titleMedium),
            if (!legacy) ...[const SizedBox(height: 8), Text(shown.body)],
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialog, false),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(dialog, true),
            child: const Text('选择位置并保存'),
          ),
        ],
      ),
    );
    if (confirmed != true || !stillViewing()) return;
    late final Future<bool> Function() write;
    try {
      // Rust rejects an inactive workspace; also bind the bytes to the exact
      // content the user approved, even if a caller supplies inconsistent data.
      final current = await actions.read(scope, shown.id);
      if (!stillViewing()) return;
      if (current.id != shown.id ||
          current.revision != shown.revision ||
          current.title != shown.title ||
          current.body != shown.body) {
        throw StateError('source changed');
      }
      if (legacy) {
        final bytes = await actions.prepareDocumentBackup(scope, shown);
        write = () => actions.saveDocumentBackup(bytes);
      } else {
        write = () => actions.saveText('${shown.title}\n\n${shown.body}');
      }
    } catch (error) {
      if (stillViewing()) {
        setState(
          () => _error = rustErrorCode(error) == 'limit'
              ? '标题或正文超过旧版格式上限。可以改用「导出为文本」保留原文。'
              : '无法核对刚才确认的原文，未导出。请返回资料库重新打开后再试。',
        );
      }
      return;
    }
    if (!stillViewing()) return;
    try {
      final saved = await write();
      if (saved && mounted && stillViewing()) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(legacy ? '文档备份已保存。' : '文本已保存。')));
      }
    } catch (_) {
      if (stillViewing()) {
        setState(
          () => _error = legacy
              ? '未能确认文档备份已保存。请检查所选位置；若文件不完整，请另选新文件保存。'
              : '未能确认文本已保存。请检查所选位置；若文件不完整，请另选新文件保存。',
        );
      }
    }
  }

  ({int offset, String excerpt})? _selectedExcerpt(LibraryItem item) {
    final range = _selection.registered ? _selection.selection.range : null;
    int? a, b;
    if (range != null && range.startOffset != range.endOffset) {
      a = math.min(range.startOffset, range.endOffset);
      b = math.max(range.startOffset, range.endOffset);
    } else {
      a = _start;
      b = _end;
    }
    if (a == null || b == null || a < 0 || b > item.body.length || a >= b) {
      setState(() => _error = '请先长按选中一段原文。');
      return null;
    }
    final quote = item.body.substring(a, b);
    if (quote.trim().isEmpty) {
      setState(() => _error = '选区只有空白，请选中一段有内容的原文。');
      return null;
    }
    if (quote.runes.take(4001).length > 4000) {
      setState(() => _error = '选区最多 4,000 个字符，请缩短后再继续。');
      return null;
    }
    return (offset: item.body.substring(0, a).runes.length, excerpt: quote);
  }

  LibrarySourcePage _openSavedNote(String id, String body) =>
      LibrarySourcePage.savedNote(
        workspaceId: widget.workspaceId,
        itemId: id,
        expectedBody: body,
        actions: widget.actions,
      );

  Future<void> _agentNote() async {
    final item = _item;
    if (_busy || widget.readOnly || item == null) return;
    final selected = _selectedExcerpt(item);
    if (selected == null) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final preview = await previewAgentNote(
        workspaceId: widget.workspaceId,
        itemId: item.id,
        revision: item.revision,
        offset: selected.offset,
        excerpt: selected.excerpt,
      );
      if (!mounted || ModalRoute.of(context)?.isCurrent != true) return;
      await Navigator.push<void>(
        context,
        MaterialPageRoute(
          builder: (_) => AgentNotePage.preview(
            preview: preview,
            resultBuilder: _openSavedNote,
          ),
        ),
      );
    } catch (error) {
      if (mounted) setState(() => _error = agentNoteMessage(error));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _propose() async {
    final item = _item;
    final reviewTitle = widget._reviewNoteTitle;
    if (_busy || item == null || (widget.readOnly && reviewTitle == null)) {
      return;
    }
    final selected = reviewTitle == null
        ? _selectedExcerpt(item)
        : (offset: widget.offset, excerpt: widget.excerpt!);
    if (selected == null) return;
    final (offset: offset, excerpt: quote) = selected;
    final titleWords = singleLineLibraryName(quote);
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final title = await libraryNameDialog(
        context,
        label: '新笔记标题',
        action: '查看保存请求',
        initial: reviewTitle ?? String.fromCharCodes(titleWords.runes.take(24)),
      );
      if (title == null ||
          !mounted ||
          ModalRoute.of(context)?.isCurrent != true) {
        return;
      }
      final task = await widget.actions.propose(
        widget.workspaceId,
        item,
        offset,
        quote,
        title,
      );
      if (!mounted || ModalRoute.of(context)?.isCurrent != true) return;
      await Navigator.push<void>(
        context,
        MaterialPageRoute(
          builder: (_) => NoteTaskPage(
            actions: widget.actions,
            scope: widget.workspaceId,
            scopeName: widget.scopeName ?? '当前工作区',
            task: task,
            resultBuilder: _openSavedNote,
          ),
        ),
      );
    } catch (_) {
      if (mounted) setState(() => _error = '未能确认请求，请核对原文及「笔记任务」。不会自动保存笔记。');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  void dispose() {
    _selection.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final item = _item;
    final start = _start, end = _end;
    final theme = Theme.of(context);
    return Scaffold(
      appBar: AppBar(
        title: Text(widget._expectedNoteBody == null ? '查看原文' : '已保存笔记'),
        actions: [
          if (item != null && !widget.readOnly)
            PopupMenuButton<_ItemAction>(
              tooltip: '管理内容',
              enabled: !_busy,
              onSelected: _manageItem,
              itemBuilder: (_) => [
                const PopupMenuItem(value: _ItemAction.edit, child: Text('编辑')),
                const PopupMenuItem(
                  value: _ItemAction.exportText,
                  child: Text('导出为文本'),
                ),
                if (item.kind == LibraryKind.document)
                  const PopupMenuItem(
                    value: _ItemAction.exportDocument,
                    child: Text('导出给旧版'),
                  ),
                const PopupMenuItem(
                  value: _ItemAction.delete,
                  child: Text('删除'),
                ),
              ],
            ),
        ],
      ),
      body: SafeArea(
        child: _loading
            ? const Center(
                child: CircularProgressIndicator(semanticsLabel: '正在读取原文'),
              )
            : item == null
            ? Center(
                child: SingleChildScrollView(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(_error ?? '原文不可用。'),
                      if (widget.excerpt case final excerpt?) ...[
                        const SizedBox(height: 16),
                        Semantics(
                          header: true,
                          child: Text(
                            '已保存的历史摘录（非当前原文）',
                            style: theme.textTheme.titleMedium,
                          ),
                        ),
                        const SizedBox(height: 8),
                        SelectableText(excerpt),
                      ],
                      TextButton(onPressed: _load, child: const Text('重新读取')),
                    ],
                  ),
                ),
              )
            : Column(
                children: [
                  Expanded(
                    child: SingleChildScrollView(
                      padding: const EdgeInsets.all(20),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          Semantics(
                            header: true,
                            child: Text(
                              item.title,
                              style: theme.textTheme.titleLarge,
                            ),
                          ),
                          const SizedBox(height: 12),
                          SelectionArea(
                            child: SelectionListener(
                              selectionNotifier: _selection,
                              child: Builder(
                                builder: (context) => RichText(
                                  key: _paragraph,
                                  selectionRegistrar:
                                      SelectionContainer.maybeOf(context),
                                  selectionColor:
                                      theme.colorScheme.primaryContainer,
                                  textScaler: MediaQuery.textScalerOf(context),
                                  text: TextSpan(
                                    style: theme.textTheme.bodyLarge?.copyWith(
                                      color: theme.colorScheme.onSurface,
                                    ),
                                    children: [
                                      if (start == null || end == null)
                                        TextSpan(text: item.body)
                                      else ...[
                                        TextSpan(
                                          text: item.body.substring(0, start),
                                        ),
                                        TextSpan(
                                          text: item.body.substring(start, end),
                                          style: TextStyle(
                                            backgroundColor: theme
                                                .colorScheme
                                                .tertiaryContainer,
                                            color: theme
                                                .colorScheme
                                                .onTertiaryContainer,
                                          ),
                                        ),
                                        TextSpan(
                                          text: item.body.substring(end),
                                        ),
                                      ],
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                  if (_error != null)
                    Semantics(liveRegion: true, child: Text(_error!)),
                  if (widget._reviewNoteTitle != null)
                    Padding(
                      padding: const EdgeInsets.all(8),
                      child: OutlinedButton.icon(
                        onPressed: _busy ? null : _propose,
                        icon: const Icon(Icons.save_outlined),
                        label: const Text('将高亮摘录另存为笔记'),
                      ),
                    )
                  else if (!widget.readOnly)
                    Padding(
                      padding: const EdgeInsets.all(8),
                      child: Wrap(
                        alignment: WrapAlignment.center,
                        spacing: 8,
                        children: [
                          OutlinedButton(
                            key: const Key('library-propose'),
                            onPressed: _busy ? null : _propose,
                            child: Text(
                              start != null ? '将选区或高亮摘录存为笔记' : '将选中文字存为笔记',
                            ),
                          ),
                          TextButton.icon(
                            onPressed: _busy ? null : _agentNote,
                            icon: const Icon(Icons.auto_awesome_outlined),
                            label: const Text('让 Agent 建议笔记'),
                          ),
                        ],
                      ),
                    ),
                ],
              ),
      ),
    );
  }
}
