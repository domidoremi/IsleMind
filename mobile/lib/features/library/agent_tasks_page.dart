import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/gateway_credentials.dart';
import 'package:rsfl/src/rust/api/agent.dart';
import 'package:rsfl/src/rust/api/agent_workspace.dart';

import 'agent_note_page.dart';
import 'library_actions.dart';
import 'library_source_page.dart';
import 'workspace_agent_run_page.dart';

enum _Kind {
  workspace('资料问答'),
  excerpt('摘录笔记建议');

  const _Kind(this.label);
  final String label;
}

typedef _Task = ({
  String id,
  String title,
  AgentState state,
  _Kind kind,
  String label,
});

typedef _TaskPage = ({List<_Task> active, List<_Task> rows, String? next});

class _History {
  var rows = <String, _Task>{};
  List<_Task> active = const [];
  String? next;
  bool loaded = false, loading = false;
  bool failed = false, retryLatest = false;
}

String _status(AgentState state) => switch (state) {
  AgentState.proposing => '等待模型建议',
  AgentState.answering => '正在回答',
  AgentState.awaitingApproval => '待你审批',
  AgentState.receiptReady => '可查看本机结果',
  AgentState.finished => '已结束',
  AgentState.failed => '请求未完成',
  AgentState.cancelled => '已停止',
  AgentState.stale => '任务已失效',
  AgentState.interrupted => '已中断，未自动继续',
};

int _priority(AgentState state) => switch (state) {
  AgentState.awaitingApproval => 0,
  AgentState.proposing || AgentState.answering => 1,
  _ => 2,
};

class AgentTasksPage extends StatefulWidget {
  const AgentTasksPage({
    super.key,
    required this.scope,
    this.actions = const LibraryActions(),
    this.credentials = const GatewayCredentials(),
    this.onWorkspaceHistoryLoaded,
  });

  final LibraryScope scope;
  final LibraryActions actions;
  final GatewayCredentials credentials;
  final VoidCallback? onWorkspaceHistoryLoaded;

  @override
  State<AgentTasksPage> createState() => _AgentTasksPageState();
}

class _AgentTasksPageState extends State<AgentTasksPage> {
  final _histories = <_Kind, _History>{};
  _Kind _selected = _Kind.workspace;
  bool _opening = false;
  _Task? _recheckAfterDetail;

  @override
  void initState() {
    super.initState();
    _refresh();
  }

  @override
  void didUpdateWidget(AgentTasksPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.scope.id != widget.scope.id) {
      _selected = _Kind.workspace;
      _recheckAfterDetail = null;
      _refresh();
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final visible = ModalRoute.isCurrentOf(context);
    final viewed = _recheckAfterDetail;
    if (visible == true && viewed != null) {
      _recheckAfterDetail = null;
      final history = _histories[viewed.kind];
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && identical(_histories[viewed.kind], history)) {
          unawaited(_loadPage(viewed.kind, latest: true, viewed: viewed));
        }
      });
    }
  }

  Future<_TaskPage> _readPage(_Kind kind, String? before) async {
    final id = widget.scope.id;
    switch (kind) {
      case _Kind.workspace:
        final page = await workspaceAgentRunsPage(
          workspaceId: id,
          before: before,
        );
        _Task task(AgentWorkspaceSummary row) => (
          id: row.id,
          title: row.question,
          state: row.state,
          kind: kind,
          label: row.mode == WorkspaceAgentMode.brief ? '资料简报' : kind.label,
        );
        return (
          active: page.active.map(task).toList(),
          rows: page.rows.map(task).toList(),
          next: page.nextCursor,
        );
      case _Kind.excerpt:
        final page = await agentRunsPage(workspaceId: id, before: before);
        _Task task(AgentRunSummary row) => (
          id: row.id,
          title: row.sourceTitle,
          state: row.state,
          kind: kind,
          label: kind.label,
        );
        return (
          active: page.active.map(task).toList(),
          rows: page.rows.map(task).toList(),
          next: page.nextCursor,
        );
    }
  }

  void _refresh() {
    for (final kind in _Kind.values) {
      _histories[kind] = _History();
      unawaited(_loadPage(kind));
    }
  }

  Future<void> _loadPage(
    _Kind kind, {
    bool latest = false,
    _Task? viewed,
  }) async {
    final history = _histories[kind]!;
    final scope = widget.scope.id;
    final before = latest ? null : history.next;
    if (history.loading || (!latest && history.loaded && before == null)) {
      return;
    }
    setState(() {
      history.loading = true;
      history.failed = false;
    });
    try {
      final page = await _readPage(kind, before);
      if (!mounted || !identical(_histories[kind], history)) return;
      final pageRows = {for (final row in page.rows) row.id: row};
      final checksOlder =
          viewed != null &&
          history.rows.containsKey(viewed.id) &&
          !pageRows.containsKey(viewed.id) &&
          !page.active.any((row) => row.id == viewed.id);
      final updated = checksOlder ? await _readStatus(scope, viewed) : null;
      if (!mounted || !identical(_histories[kind], history)) return;
      setState(() {
        if (latest && pageRows.keys.any(history.rows.containsKey)) {
          // Reconcile the head after a decision without discarding older rows.
          if (updated != null) history.rows[updated.id] = updated;
          history.rows = {
            ...pageRows,
            for (final entry in history.rows.entries)
              if (!pageRows.containsKey(entry.key)) entry.key: entry.value,
          };
        } else {
          if (latest) history.rows.clear();
          history.rows.addAll(pageRows);
          history.next = page.next;
        }
        history.loaded = true;
        history.loading = false;
        history.active = page.active;
      });
      if (kind == _Kind.workspace && before == null) {
        widget.onWorkspaceHistoryLoaded?.call();
      }
    } catch (_) {
      if (!mounted || !identical(_histories[kind], history)) return;
      setState(() {
        history.loading = false;
        history.failed = true;
        history.retryLatest = latest;
      });
    }
  }

  Future<_Task> _readStatus(String scope, _Task row) async {
    final state = switch (row.kind) {
      _Kind.workspace => (await workspaceAgentRun(
        workspaceId: scope,
        runId: row.id,
      )).state,
      _Kind.excerpt => (await agentRun(
        workspaceId: scope,
        runId: row.id,
      )).state,
    };
    return (
      id: row.id,
      title: row.title,
      state: state,
      kind: row.kind,
      label: row.label,
    );
  }

  Future<void> _open(_Task row, {required bool active}) async {
    if (_opening || ModalRoute.of(context)?.isCurrent != true) return;
    final scope = widget.scope;
    _opening = true;
    if (active) _recheckAfterDetail = row;
    try {
      await Navigator.of(context).push<void>(
        MaterialPageRoute(
          builder: (_) => switch (row.kind) {
            _Kind.workspace => WorkspaceAgentRunPage(
              scope: scope,
              actions: widget.actions,
              credentials: widget.credentials,
              id: row.id,
            ),
            _Kind.excerpt => AgentNotePage.saved(
              scope: scope.id,
              scopeName: scope.name,
              runId: row.id,
              resultBuilder: (id, body) => LibrarySourcePage.savedNote(
                workspaceId: scope.id,
                itemId: id,
                expectedBody: body,
                actions: widget.actions,
              ),
            ),
          },
        ),
      );
    } finally {
      _opening = false;
    }
  }

  Widget _tile(_Task row, {bool active = false}) => ListTile(
    key: ValueKey((row.kind, row.id)),
    title: Text(row.title, maxLines: 3, overflow: TextOverflow.ellipsis),
    subtitle: Text('${row.label} · ${_status(row.state)}'),
    trailing: const Icon(Icons.chevron_right),
    onTap: () => _open(row, active: active),
  );

  @override
  Widget build(BuildContext context) {
    final kind = _selected;
    final history = _histories[kind]!;
    final active = [for (final page in _histories.values) ...page.active];
    final empty = _histories.values.every(
      (page) =>
          page.loaded &&
          !page.failed &&
          page.rows.isEmpty &&
          page.active.isEmpty,
    );
    final activeIds = {for (final row in history.active) row.id};
    final rows = [
      for (final row in history.rows.values)
        if (!activeIds.contains(row.id)) row,
    ];
    final title = Theme.of(context).textTheme.titleMedium;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Agent 任务'),
        actions: [
          IconButton(
            tooltip: '刷新任务',
            onPressed: _refresh,
            icon: const Icon(Icons.refresh),
          ),
        ],
      ),
      body: SafeArea(
        child: CustomScrollView(
          slivers: [
            SliverList.list(
              children: [
                ListTile(title: Text('工作区：${widget.scope.name}')),
                for (final MapEntry(key: other, value: page)
                    in _histories.entries)
                  if (other != kind && !page.loaded && page.failed)
                    ListTile(
                      title: Text('无法读取${other.label}任务'),
                      trailing: const Icon(Icons.refresh),
                      onTap: () => _loadPage(other),
                    ),
                if (active.isNotEmpty) ...[
                  ListTile(title: Text('待处理', style: title)),
                  for (var priority = 0; priority <= 2; priority++)
                    for (final row in active)
                      if (_priority(row.state) == priority)
                        _tile(row, active: true),
                ],
                if (empty)
                  const ListTile(title: Text('此工作区还没有 Agent 任务。'))
                else ...[
                  Padding(
                    padding: const EdgeInsets.fromLTRB(16, 12, 16, 8),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Semantics(
                          header: true,
                          child: Text('任务历史', style: title),
                        ),
                        const SizedBox(height: 8),
                        Wrap(
                          spacing: 8,
                          runSpacing: 4,
                          children: [
                            for (final tab in _Kind.values)
                              ChoiceChip(
                                label: Text(tab.label),
                                selected: tab == kind,
                                onSelected: (_) =>
                                    setState(() => _selected = tab),
                              ),
                          ],
                        ),
                      ],
                    ),
                  ),
                  if (rows.isEmpty &&
                      history.loaded &&
                      history.next == null &&
                      !history.failed)
                    ListTile(title: Text('暂无${kind.label}历史记录')),
                ],
              ],
            ),
            SliverList.builder(
              itemCount: rows.length,
              itemBuilder: (_, index) => _tile(rows[index]),
            ),
            SliverToBoxAdapter(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
                child: history.loading
                    ? Semantics(liveRegion: true, child: const Text('正在读取任务…'))
                    : history.failed
                    ? OutlinedButton.icon(
                        onPressed: () =>
                            _loadPage(kind, latest: history.retryLatest),
                        icon: const Icon(Icons.refresh),
                        label: Text(
                          history.loaded ? '读取失败，重试' : '无法读取${kind.label}任务',
                        ),
                      )
                    : history.next != null
                    ? OutlinedButton.icon(
                        onPressed: () => _loadPage(kind),
                        icon: const Icon(Icons.expand_more),
                        label: const Text('查看更早任务'),
                      )
                    : const SizedBox.shrink(),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
