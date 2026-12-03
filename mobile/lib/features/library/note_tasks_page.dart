import 'package:material_ui/material_ui.dart';

import 'library_actions.dart';

String _label(NoteState s) => switch (s) {
  NoteState.proposed => '待你确认',
  NoteState.cancelled => '已取消',
  NoteState.expired => '已过期',
  NoteState.unverified => '结果待核对',
  NoteState.completed => '已完成',
};

typedef NoteResultBuilder = Widget Function(String itemId, String excerpt);

class NoteTasksPage extends StatefulWidget {
  const NoteTasksPage({
    super.key,
    required this.actions,
    required this.scope,
    required this.scopeName,
    required this.resultBuilder,
  });
  final LibraryActions actions;
  final String scope, scopeName;
  final NoteResultBuilder resultBuilder;
  @override
  State<NoteTasksPage> createState() => _NoteTasksPageState();
}

class _NoteTasksPageState extends State<NoteTasksPage> {
  late Future<List<NoteTask>> _rows;
  @override
  void initState() {
    super.initState();
    _rows = widget.actions.tasks(widget.scope);
  }

  void _refresh() => setState(() {
    _rows = widget.actions.tasks(widget.scope);
  });
  Future<void> _open(NoteTask t) async {
    await Navigator.push<void>(
      context,
      MaterialPageRoute(
        builder: (_) => NoteTaskPage(
          actions: widget.actions,
          scope: widget.scope,
          scopeName: widget.scopeName,
          task: t,
          resultBuilder: widget.resultBuilder,
        ),
      ),
    );
    if (mounted) _refresh();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('笔记任务')),
    body: SafeArea(
      child: FutureBuilder(
        future: _rows,
        builder: (context, snapshot) {
          if (snapshot.hasError) {
            return Center(
              child: TextButton(
                onPressed: _refresh,
                child: const Text('读取任务失败，重新读取'),
              ),
            );
          }
          if (!snapshot.hasData) {
            return const Center(
              child: CircularProgressIndicator(semanticsLabel: '正在读取任务'),
            );
          }
          final rows = snapshot.requireData;
          if (rows.isEmpty) return const Center(child: Text('此工作区还没有笔记任务。'));
          return ListView.builder(
            itemCount: rows.length,
            itemBuilder: (_, i) => ListTile(
              title: Text(rows[i].title),
              subtitle: Text(_label(rows[i].state)),
              onTap: () => _open(rows[i]),
            ),
          );
        },
      ),
    ),
  );
}

class NoteTaskPage extends StatefulWidget {
  const NoteTaskPage({
    super.key,
    required this.actions,
    required this.scope,
    required this.scopeName,
    required this.task,
    required this.resultBuilder,
  });
  final LibraryActions actions;
  final String scope, scopeName;
  final NoteTask task;
  final NoteResultBuilder resultBuilder;
  @override
  State<NoteTaskPage> createState() => _NoteTaskPageState();
}

class _NoteTaskPageState extends State<NoteTaskPage> {
  late NoteTask _task = widget.task;
  bool _busy = false, _unknown = false;
  String? _error;
  Future<void> _run(Future<NoteTask> Function(String, String) op) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final next = await op(widget.scope, _task.id);
      if (next.id != _task.id) throw StateError('Unexpected task');
      if (mounted) {
        setState(() {
          _task = next;
          _unknown = false;
        });
      }
    } catch (_) {
      if (mounted) {
        setState(() {
          _unknown = true;
          _error = '没有收到确定回执。请核对结果，不会自动执行或再次保存。';
        });
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _openResult(String id) {
    if (_busy || ModalRoute.of(context)?.isCurrent != true) return;
    final excerpt = _task.excerpt;
    Navigator.push<void>(
      context,
      MaterialPageRoute(builder: (_) => widget.resultBuilder(id, excerpt)),
    );
  }

  @override
  Widget build(BuildContext context) {
    final state = _unknown ? NoteState.unverified : _task.state;
    return Scaffold(
      appBar: AppBar(title: const Text('保存笔记请求')),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(20),
          children: [
            Semantics(
              liveRegion: true,
              child: Text(
                _label(state),
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ),
            Text('工作区：${widget.scopeName}'),
            Text('新笔记：${_task.title}'),
            const SizedBox(height: 12),
            const Text('选中的原文'),
            SelectableText(_task.excerpt),
            if (_error != null) Text(_error!),
            if (state == NoteState.proposed) ...[
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 12),
                child: Text('只在此工作区新增一份笔记，不覆盖已有笔记。拒绝不会写入。'),
              ),
              FilledButton(
                key: const Key('note-permit'),
                onPressed: _busy ? null : () => _run(widget.actions.permit),
                child: const Text('允许本次保存'),
              ),
              OutlinedButton(
                key: const Key('note-reject'),
                onPressed: _busy ? null : () => _run(widget.actions.cancel),
                child: const Text('拒绝并取消'),
              ),
            ],
            if (state == NoteState.unverified)
              FilledButton(
                key: const Key('note-check'),
                onPressed: _busy ? null : () => _run(widget.actions.check),
                child: const Text('核对结果'),
              ),
            if (state == NoteState.completed)
              if (_task.resultId case final id? when id.isNotEmpty)
                FilledButton(
                  onPressed: _busy ? null : () => _openResult(id),
                  child: const Text('打开已保存笔记'),
                )
              else
                const Text('可在此工作区的「笔记」列表中查看。'),
          ],
        ),
      ),
    );
  }
}
