import 'dart:async';

import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/gateway_credentials.dart';
import 'package:rsfl/app/rust_error_code.dart';
import 'package:rsfl/src/rust/api/agent.dart' show AgentState;
import 'package:rsfl/src/rust/api/agent_workspace.dart';
import 'package:rsfl/src/rust/api/library.dart' show ChatSource;

import '../chat/chat_gateway.dart' show knownGatewayMessage;
import 'library_actions.dart';
import 'library_editor.dart' show libraryNameDialog, singleLineLibraryName;
import 'library_source_page.dart';
import 'workspace_agent_page.dart';
import 'workspace_assistant_picker.dart';
import 'workspace_skill_picker.dart';

String workspaceAgentProblem(Object error) =>
    switch (rustErrorCode(error) ?? error) {
      'binding' => '请先为当前会话选择可用模型。',
      'agent_question' => '请输入不超过 600 字的问题。',
      'query_limit' => '请输入不超过 120 字的检索词。',
      'agent_sources' => '请选择 1 至 4 段摘录。',
      'agent_rename_source' => '请至少勾选一份可重命名的文档摘录。',
      'busy' => '当前有聊天回复或资料任务正在运行，请等它结束后再试。',
      'agent_note_limit' => '未发送：待审批的写入或可续答任务已满。可前往 Agent 任务处理，或取消上方勾选后继续问答。',
      'agent_approval_interrupted' => '原保存建议已失效。',
      'source_changed' => '原文已更新或删除。请重新检索后再发起。',
      'agent_stale' => '此次选择已过期，或模型连接已变化。请重新检索。',
      'workspace_changed' => '工作区已改变，请返回资料库。',
      'agent_tool' => '模型未完成原生工具调用。请核对模型库，或换一个模型。',
      'agent_budget' => '任务已达读取上限。请缩小问题范围。',
      'agent_evidence' => '模型没有给出可对应到所读摘录的回答。请核对资料或换一个模型。',
      'agent_brief' => '模型未给出可核对的简报。可重新发起、改用引用回答或换一个模型。',
      'agent_more_sources' => '现有摘录不足。可用新的检索词补查资料。',
      'agent_follow_up' => '这条任务无法补查，请返回任务记录重新打开。',
      'agent_answer_unavailable' => '此任务没有可保存的已完成回答。请核对任务状态。',
      'agent_brief_unavailable' => '此任务没有可保存的简报。请核对任务记录。',
      'agent_rename_unavailable' => '此任务没有可处理的重命名建议。请核对任务状态。',
      'invalid_text' => '无法保存。请核对状态后确认标题为不超过 180 个字符的单行文字。',
      'agent_storage' => '无法保存任务状态。请重新打开应用，从记录核对。',
      _ =>
        assistantMessage(error) ??
            skillMessage(error) ??
            knownGatewayMessage(error) ??
            '无法确认任务状态，请查看任务记录。',
    };

String _status(AgentState state) => switch (state) {
  AgentState.answering => '正在读取资料并回答',
  AgentState.awaitingApproval => '等待你决定是否保存',
  AgentState.receiptReady => '保存结果',
  AgentState.finished => '已完成',
  AgentState.cancelled => '已停止',
  AgentState.interrupted => '已中断，未自动续跑',
  AgentState.stale => '资料或环境已变化',
  _ => '未完成',
};

String _renameStatus(WorkspaceAgentStepState state) => switch (state) {
  WorkspaceAgentStepState.pending => '等待你审批重命名',
  WorkspaceAgentStepState.completed => '已重命名文档',
  WorkspaceAgentStepState.rejected => '已拒绝重命名',
  WorkspaceAgentStepState.cancelled => '已取消重命名',
  WorkspaceAgentStepState.stale => '重命名建议已失效',
  WorkspaceAgentStepState.interrupted => '重命名已中断，未自动执行',
  WorkspaceAgentStepState.failed => '重命名未完成',
  WorkspaceAgentStepState.running ||
  WorkspaceAgentStepState.unverified => '重命名结果待核对',
};

String _stepLabel(WorkspaceAgentStep step) {
  final action = switch (step.kind) {
    WorkspaceAgentStepKind.review => '确认资料与发送目标',
    WorkspaceAgentStepKind.modelRequest => '模型请求',
    WorkspaceAgentStepKind.sourceRead => '读取本机摘录',
    WorkspaceAgentStepKind.noteApproval => '笔记审批',
    WorkspaceAgentStepKind.noteWrite => '写入笔记',
    WorkspaceAgentStepKind.continuation => '续答',
    WorkspaceAgentStepKind.result => '生成结果',
  };
  return _checkpointLabel(action, step.state, step.sourceNumber);
}

String _checkpointLabel(
  String action,
  WorkspaceAgentStepState state,
  int? source,
) {
  final status = switch (state) {
    WorkspaceAgentStepState.pending => '等待处理',
    WorkspaceAgentStepState.running => '已尝试，结果待确认',
    WorkspaceAgentStepState.completed => '已完成',
    WorkspaceAgentStepState.rejected => '已拒绝',
    WorkspaceAgentStepState.cancelled => '已取消',
    WorkspaceAgentStepState.failed => '未完成',
    WorkspaceAgentStepState.stale => '已失效',
    WorkspaceAgentStepState.interrupted => '已中断，未确认结果',
    WorkspaceAgentStepState.unverified => '待核对',
  };
  return '$action${source == null ? '' : ' [$source]'}：$status';
}

class WorkspaceAgentRunPage extends StatefulWidget {
  const WorkspaceAgentRunPage({
    super.key,
    required this.scope,
    required this.actions,
    required this.credentials,
    required this.id,
    this.initial,
  });
  final LibraryScope scope;
  final LibraryActions actions;
  final GatewayCredentials credentials;
  final String id;
  final AgentWorkspaceRun? initial;

  @override
  State<WorkspaceAgentRunPage> createState() => _WorkspaceAgentRunPageState();
}

class _WorkspaceAgentRunPageState extends State<WorkspaceAgentRunPage> {
  AgentWorkspaceRun? _run;
  Timer? _poll;
  String? _error;
  int _generation = 0, _view = 0;
  bool _changing = false;
  List<WorkspaceAgentStep>? _steps;
  int _stepGeneration = 0;
  bool _stepsOpen = false, _stepReadFailed = false;
  late final AppLifecycleListener _lifecycle;

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(
      onStateChange: (state) {
        if (state != AppLifecycleState.resumed) {
          _view++;
        } else if (_run?.state == AgentState.awaitingApproval) {
          unawaited(_read());
        }
      },
    );
    _run = widget.initial;
    if (_run == null) {
      unawaited(_read());
    } else {
      _schedule();
    }
  }

  void _schedule() {
    _poll?.cancel();
    if (_run?.state == AgentState.answering && _error == null) {
      _poll = Timer(const Duration(milliseconds: 600), _read);
    }
  }

  Future<void> _read({bool blockActions = false}) => _request(
    () => workspaceAgentRun(workspaceId: widget.scope.id, runId: widget.id),
    change: blockActions,
  );

  Future<void> _request(
    Future<AgentWorkspaceRun?> Function() action, {
    bool change = false,
  }) async {
    if (_changing || (change && ModalRoute.of(context)?.isCurrent != true)) {
      return;
    }
    final generation = ++_generation;
    _poll?.cancel();
    if (change) setState(() => _changing = true);
    try {
      final next = await action();
      if (!mounted || generation != _generation) return;
      if (next != null) {
        setState(() {
          _run = next;
          _error = null;
        });
        if (_stepsOpen) unawaited(_readSteps());
      }
      _schedule();
    } catch (error) {
      if (mounted && generation == _generation) {
        setState(() => _error = workspaceAgentProblem(error));
      }
    } finally {
      if (mounted && change) setState(() => _changing = false);
    }
  }

  Future<void> _readSteps() async {
    final generation = ++_stepGeneration;
    if (_stepReadFailed) setState(() => _stepReadFailed = false);
    try {
      final steps = await listWorkspaceAgentSteps(
        workspaceId: widget.scope.id,
        runId: widget.id,
      );
      if (mounted && generation == _stepGeneration) {
        setState(() => _steps = steps);
      }
    } catch (_) {
      if (mounted && generation == _stepGeneration) {
        setState(() {
          _steps = null;
          _stepReadFailed = true;
        });
      }
    }
  }

  Iterable<String> _checkpointLabels(
    List<WorkspaceAgentStep> steps,
    WorkspaceDocumentRename? rename,
  ) sync* {
    final result =
        rename != null &&
            steps.lastOrNull?.kind == WorkspaceAgentStepKind.result
        ? steps.last
        : null;
    for (final step in steps.take(steps.length - (result == null ? 0 : 1))) {
      yield _stepLabel(step);
    }
    // The receipt is the authority for this terminal operation; no second
    // write record is created or inferred from the generic result.
    if (rename != null) {
      yield _checkpointLabel('重命名审批', rename.state, rename.sourceNumber);
      if (rename.state == WorkspaceAgentStepState.completed &&
          rename.committedRevision != null) {
        yield _checkpointLabel('写入新标题', rename.state, rename.sourceNumber);
      }
    }
    if (result != null) yield _stepLabel(result);
  }

  Widget _stepsTile(WorkspaceDocumentRename? rename) => ExpansionTile(
    key: PageStorageKey(('workspace-agent-steps', widget.scope.id, widget.id)),
    tilePadding: EdgeInsets.zero,
    title: const Text('执行记录'),
    expandedCrossAxisAlignment: CrossAxisAlignment.start,
    onExpansionChanged: (expanded) {
      _stepsOpen = expanded;
      if (expanded) unawaited(_readSteps());
    },
    children: [
      if (_stepReadFailed) ...[
        const Text('无法读取执行记录。'),
        TextButton(onPressed: _readSteps, child: const Text('重新读取记录')),
      ] else if (_steps case final steps?) ...[
        if (steps.isEmpty && rename == null) const Text('本次任务没有执行记录。'),
        for (final label in _checkpointLabels(steps, rename))
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Text(label),
          ),
      ] else
        const LinearProgressIndicator(semanticsLabel: '正在读取执行记录'),
    ],
  );

  void _decide(NoteTask note, bool allow) => _request(
    () => decideWorkspaceNoteForTask(
      workspaceId: widget.scope.id,
      runId: widget.id,
      noteId: note.id,
      allow: allow,
    ),
    change: true,
  );

  void _decideRename(bool allow) => _request(
    () => decideWorkspaceDocumentRename(
      workspaceId: widget.scope.id,
      runId: widget.id,
      allow: allow,
    ),
    change: true,
  );

  void _stop() => _request(
    () => stopWorkspaceAgent(workspaceId: widget.scope.id, runId: widget.id),
    change: true,
  );

  void _continue(AgentWorkspaceRun run, NoteTask note) => _request(() async {
    final route = ModalRoute.of(context);
    final view = _view;
    bool reviewing() =>
        mounted &&
        _view == view &&
        route?.isCurrent == true &&
        (WidgetsBinding.instance.lifecycleState ?? AppLifecycleState.resumed) ==
            AppLifecycleState.resumed;
    if (!reviewing()) return null;
    final key = await widget.credentials.loadActiveKey(run.connection.baseUrl);
    if (!reviewing()) return null;
    return continueWorkspaceAgentForTask(
      workspaceId: widget.scope.id,
      runId: widget.id,
      noteId: note.id,
      apiKey: key,
    );
  }, change: true);

  Future<void> _saveResult(AgentWorkspaceRun run) async {
    if (_changing ||
        _error != null ||
        ModalRoute.of(context)?.isCurrent != true) {
      return;
    }
    final isBrief = run.mode == WorkspaceAgentMode.brief;
    final title = await libraryNameDialog(
      context,
      label: isBrief ? '简报文档标题' : '回答笔记标题',
      action: isBrief ? '保存文档' : '保存笔记',
      description: isBrief
          ? '新文档将保存到「${widget.scope.name}」，并附上已引用的历史摘录。'
          : null,
      initial: String.fromCharCodes(
        singleLineLibraryName(run.question).runes.take(24),
      ),
    );
    if (title == null || !mounted || _error != null) return;
    await _request(
      () => isBrief
          ? saveWorkspaceAgentBriefDocument(
              workspaceId: widget.scope.id,
              runId: widget.id,
              title: title,
            )
          : saveWorkspaceAgentAnswer(
              workspaceId: widget.scope.id,
              runId: widget.id,
              title: title,
            ),
      change: true,
    );
  }

  Future<void> _copyBrief(
    List<WorkspaceBriefItem> items,
    Map<int, ChatSource> sourceByNumber,
  ) async {
    final numbers = <int>{};
    final text = StringBuffer();
    for (final (index, item) in items.indexed) {
      text.write('${index + 1}. ${item.text}');
      for (final number in item.sources) {
        text.write(' [$number]');
        numbers.add(number);
      }
      text.writeln();
    }
    text.writeln('\n来源');
    for (final number in numbers) {
      if (sourceByNumber[number] case final source?) {
        text.writeln('[$number] ${source.title}');
      }
    }
    var message = '已复制简报和来源标题。';
    try {
      await Clipboard.setData(ClipboardData(text: text.toString().trimRight()));
    } catch (_) {
      message = '无法复制简报，可长按摘要选择文字。';
    }
    if (mounted) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(message)));
    }
  }

  Future<void> _askAgain(AgentWorkspaceRun run, {String? query}) async {
    if (ModalRoute.of(context)?.isCurrent != true) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => WorkspaceAgentPage(
          scope: widget.scope,
          actions: widget.actions,
          credentials: widget.credentials,
          initialQuestion: run.question,
          initialQuery: query ?? '',
          initialMode: run.mode,
          followUpTo: query == null ? null : run.id,
          previousSources: query == null
              ? const []
              : [for (final entry in run.sources) entry.source],
        ),
      ),
    );
    if (query != null && mounted) await _read();
  }

  void _openRelatedRun(String id) {
    if (ModalRoute.of(context)?.isCurrent != true) return;
    Navigator.of(context).pushReplacement<void, void>(
      MaterialPageRoute(
        builder: (_) => WorkspaceAgentRunPage(
          scope: widget.scope,
          actions: widget.actions,
          credentials: widget.credentials,
          id: id,
        ),
      ),
    );
  }

  Future<void> _showSource(ChatSource source) => _openItem(
    source.itemId,
    excerpt: source.excerpt,
    revision: source.revision,
    offset: source.offset,
  );

  Future<void> _showApprovalSource(ChatSource source) async {
    if (_changing ||
        _error != null ||
        ModalRoute.of(context)?.isCurrent != true) {
      return;
    }
    await _showSource(source);
    if (mounted) await _read(blockActions: true);
  }

  Future<void> _openItem(
    String id, {
    String? excerpt,
    int? revision,
    int offset = 0,
    bool readOnly = true,
  }) => Navigator.push<void>(
    context,
    MaterialPageRoute(
      builder: (_) => LibrarySourcePage(
        workspaceId: widget.scope.id,
        itemId: id,
        expectedRevision: revision,
        offset: offset,
        excerpt: excerpt,
        readOnly: readOnly,
        scopeName: widget.scope.name,
        actions: widget.actions,
      ),
    ),
  );

  void _openApprovedNote(String id, String body) => Navigator.push<void>(
    context,
    MaterialPageRoute(
      builder: (_) => LibrarySourcePage.savedNote(
        workspaceId: widget.scope.id,
        itemId: id,
        expectedBody: body,
        actions: widget.actions,
      ),
    ),
  );

  Widget _savedNoteReceipt(
    NoteTask note, {
    int? ordinal,
    required bool enabled,
  }) {
    final id = note.resultId;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          ordinal == null
              ? '已保存一份笔记：${note.title}'
              : '第 $ordinal 项已保存：${note.title}',
        ),
        if (id != null)
          OutlinedButton.icon(
            onPressed: enabled
                ? () => _openApprovedNote(id, note.excerpt)
                : null,
            icon: const Icon(Icons.open_in_new),
            label: Text(ordinal == null ? '打开已保存笔记' : '打开第 $ordinal 项已保存笔记'),
          ),
      ],
    );
  }

  Widget _renameCard(
    WorkspaceDocumentRename rename,
    ChatSource? source, {
    required bool enabled,
    required bool awaitingApproval,
  }) {
    final exactSource =
        source?.workspaceId == widget.scope.id &&
            source?.title == rename.previousTitle
        ? source
        : null;
    final pending =
        rename.state == WorkspaceAgentStepState.pending && awaitingApproval;
    final revision = rename.committedRevision;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const Divider(),
        Text('文档重命名', style: Theme.of(context).textTheme.titleMedium),
        Text('原标题：${rename.previousTitle}'),
        Text('新标题：${rename.proposedTitle}'),
        if (pending) ...[
          if (exactSource != null) ...[
            Text('已读摘录 [${rename.sourceNumber}]'),
            SelectableText(exactSource.excerpt),
            TextButton.icon(
              onPressed: enabled
                  ? () => _showApprovalSource(exactSource)
                  : null,
              icon: const Icon(Icons.menu_book_outlined),
              label: const Text('查看原文'),
            ),
          ],
          const Text('只更改标题，不修改正文。'),
          FilledButton(
            onPressed: enabled && exactSource != null
                ? () => _decideRename(true)
                : null,
            child: const Text('允许本次重命名'),
          ),
          OutlinedButton(
            onPressed: enabled ? () => _decideRename(false) : null,
            child: const Text('拒绝重命名'),
          ),
        ] else if (rename.state == WorkspaceAgentStepState.completed &&
            exactSource != null &&
            revision != null)
          OutlinedButton.icon(
            onPressed: enabled
                ? () => _openItem(
                    exactSource.itemId,
                    revision: revision,
                    excerpt: exactSource.excerpt,
                    offset: exactSource.offset,
                  )
                : null,
            icon: const Icon(Icons.open_in_new),
            label: const Text('打开已重命名的文档'),
          ),
      ],
    );
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    _poll?.cancel();
    super.dispose();
  }

  void _reviewNote(ChatSource source, NoteTask note) {
    if (ModalRoute.of(context)?.isCurrent != true) return;
    Navigator.push<void>(
      context,
      MaterialPageRoute(
        builder: (_) => LibrarySourcePage.reviewNote(
          workspaceId: widget.scope.id,
          itemId: source.itemId,
          revision: source.revision,
          offset: source.offset,
          excerpt: source.excerpt,
          noteTitle: note.title,
          scopeName: widget.scope.name,
          actions: widget.actions,
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final run = _run;
    final note = run?.note;
    final rename = run?.renameApproval;
    final approvals = run?.noteApprovals ?? const <WorkspaceNoteApproval>[];
    final latestApproval = approvals.lastOrNull;
    final multiNote = approvals.length > 1;
    final brief = run?.brief;
    final sourcesByNumber = {
      for (final entry in run?.sources ?? const <AgentWorkspaceSource>[])
        entry.number: entry.source,
    };
    final approvalSource = sourcesByNumber[latestApproval?.sourceNumber];
    final interruptedNote =
        run?.state == AgentState.interrupted &&
            run?.issue == 'agent_approval_interrupted' &&
            note?.state == NoteState.cancelled
        ? note
        : null;
    final noteSource = sourcesByNumber[run?.noteSourceNumber];
    final suggestedQuery =
        run?.state == AgentState.failed && run?.issue == 'agent_more_sources'
        ? run?.suggestedQuery
        : null;
    final enabled = !_changing && _error == null;
    final title = Theme.of(context).textTheme.titleMedium;
    return Scaffold(
      appBar: AppBar(
        title: Text(run?.mode == WorkspaceAgentMode.brief ? '资料简报' : '资料问答'),
      ),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            if (_error case final error?) ...[
              Semantics(liveRegion: true, child: Text(error)),
              OutlinedButton(onPressed: _read, child: const Text('核对状态')),
            ],
            if (_changing || (run == null && _error == null))
              const LinearProgressIndicator(semanticsLabel: '正在读取任务'),
            if (run != null) ...[
              Text(run.question, style: title),
              if (run.assistantName case final name?) Text('资料助理：$name'),
              if (run.skillName case final name?) Text('回答技能：$name'),
              const SizedBox(height: 8),
              Semantics(
                liveRegion: true,
                child: Text(
                  rename != null
                      ? _renameStatus(rename.state)
                      : suggestedQuery == null
                      ? _status(run.state)
                      : '现有摘录不足',
                ),
              ),
              if (suggestedQuery != null) ...[
                Text('建议检索词：$suggestedQuery'),
                FilledButton.icon(
                  onPressed: enabled
                      ? () => _askAgain(run, query: suggestedQuery)
                      : null,
                  icon: const Icon(Icons.search),
                  label: const Text('按建议补查'),
                ),
              ] else if (run.issue case final issue?)
                Text(workspaceAgentProblem(issue)),
              if (run.followUpTo case final id?)
                TextButton.icon(
                  onPressed: enabled ? () => _openRelatedRun(id) : null,
                  icon: const Icon(Icons.history),
                  label: const Text('查看上次任务'),
                ),
              if (run.latestFollowUpId case final id?)
                TextButton.icon(
                  onPressed: enabled ? () => _openRelatedRun(id) : null,
                  icon: const Icon(Icons.arrow_forward),
                  label: const Text('查看最近补查'),
                ),
              if (run.state == AgentState.answering ||
                  run.state == AgentState.awaitingApproval) ...[
                if (run.state == AgentState.answering && _error == null)
                  const LinearProgressIndicator(semanticsLabel: '模型正在回答'),
                OutlinedButton.icon(
                  onPressed: enabled ? _stop : null,
                  icon: const Icon(Icons.stop_circle_outlined),
                  label: const Text('停止任务'),
                ),
              ],
              if (rename != null)
                _renameCard(
                  rename,
                  sourcesByNumber[rename.sourceNumber],
                  enabled: enabled,
                  awaitingApproval: run.state == AgentState.awaitingApproval,
                ),
              if (run.state == AgentState.awaitingApproval && note != null) ...[
                const Divider(),
                Text(
                  multiNote
                      ? '第 ${latestApproval!.ordinal} 项待审批：${note.title}'
                      : '新笔记：${note.title}',
                  style: title,
                ),
                if (latestApproval?.sourceNumber case final number?
                    when multiNote)
                  Text('使用已读摘录 [$number]'),
                SelectableText(note.excerpt),
                if (note.state == NoteState.proposed &&
                    latestApproval?.state == WorkspaceAgentStepState.pending &&
                    latestApproval?.note.id == note.id &&
                    approvalSource != null &&
                    approvalSource.workspaceId == widget.scope.id &&
                    approvalSource.excerpt == note.excerpt)
                  TextButton.icon(
                    onPressed: enabled
                        ? () => _showApprovalSource(approvalSource)
                        : null,
                    icon: const Icon(Icons.menu_book_outlined),
                    label: const Text('查看原文'),
                  ),
                Text('在「${widget.scope.name}」新增一份笔记，不覆盖原文或已有笔记。'),
                FilledButton.icon(
                  onPressed: enabled ? () => _decide(note, true) : null,
                  icon: const Icon(Icons.save_outlined),
                  label: const Text('允许本次保存'),
                ),
                OutlinedButton(
                  onPressed: enabled ? () => _decide(note, false) : null,
                  child: const Text('拒绝保存'),
                ),
              ],
              if (multiNote) ...[
                const Divider(),
                Text('笔记审批结果', style: title),
                for (final approval in approvals)
                  if (approval.note.state == NoteState.completed)
                    _savedNoteReceipt(
                      approval.note,
                      ordinal: approval.ordinal,
                      enabled: enabled,
                    ),
                if (note?.state == NoteState.cancelled ||
                    note?.state == NoteState.expired)
                  Text(
                    latestApproval!.state == WorkspaceAgentStepState.rejected
                        ? '第 ${latestApproval.ordinal} 项已拒绝：${note!.title}'
                        : '第 ${latestApproval.ordinal} 项未保存：${note!.title}',
                  ),
              ] else ...[
                if (note?.state == NoteState.completed)
                  _savedNoteReceipt(note!, enabled: enabled),
                if (note?.state == NoteState.cancelled) const Text('未保存笔记。'),
              ],
              if (interruptedNote != null) ...[
                const Divider(),
                Text('旧笔记建议：${interruptedNote.title}', style: title),
                SelectableText(interruptedNote.excerpt),
                if (noteSource != null &&
                    noteSource.workspaceId == widget.scope.id &&
                    noteSource.excerpt == interruptedNote.excerpt)
                  OutlinedButton.icon(
                    onPressed: enabled
                        ? () => _reviewNote(noteSource, interruptedNote)
                        : null,
                    icon: const Icon(Icons.menu_book_outlined),
                    label: const Text('核对原文并另存'),
                  ),
              ],
              if (note?.state == NoteState.unverified) ...[
                Text(
                  multiNote
                      ? '第 ${latestApproval!.ordinal} 项尚未确认写入：${note!.title}'
                      : '尚未确认笔记是否写入。',
                ),
                if (run.state == AgentState.receiptReady && _error == null)
                  OutlinedButton.icon(
                    onPressed: enabled ? () => _read(blockActions: true) : null,
                    icon: const Icon(Icons.refresh),
                    label: const Text('核对保存结果'),
                  ),
              ],
              if (run.state == AgentState.receiptReady &&
                  run.canContinue &&
                  note != null) ...[
                Text(
                  '继续发送到 ${run.connection.modelId}\n${run.connection.baseUrl}',
                ),
                Text(
                  '发送原问题、所选标题、已读摘录和笔记建议及处理结果'
                  '${run.assistantName == null ? '' : '，以及本次任务的助理指令'}'
                  '${run.skillName == null ? '' : '，并带上已审阅的技能指令'}。',
                ),
                FilledButton(
                  onPressed: enabled ? () => _continue(run, note) : null,
                  child: const Text('发送结果并继续回答'),
                ),
                TextButton(
                  onPressed: enabled ? _stop : null,
                  child: const Text('结束续答'),
                ),
              ],
              if (suggestedQuery == null &&
                  note?.state != NoteState.unverified &&
                  (run.state == AgentState.interrupted ||
                      run.state == AgentState.failed ||
                      run.state == AgentState.stale ||
                      (run.state == AgentState.receiptReady &&
                          !run.canContinue)))
                OutlinedButton.icon(
                  onPressed: enabled ? () => _askAgain(run) : null,
                  icon: const Icon(Icons.refresh),
                  label: const Text('用原问题重新发起'),
                ),
              if (run.answer case final answer?) ...[
                const SizedBox(height: 12),
                if (note != null) Text('模型回答', style: title),
                SelectableText(answer),
              ],
              if (brief != null) ...[
                const SizedBox(height: 12),
                const Text('请对照原文核实模型摘要。'),
                for (final (index, item) in brief.indexed) ...[
                  const Divider(),
                  SelectableText('${index + 1}. ${item.text}'),
                  for (final number in item.sources)
                    if (sourcesByNumber[number] case final source?)
                      ListTile(
                        contentPadding: EdgeInsets.zero,
                        leading: const Icon(Icons.menu_book_outlined),
                        title: Text('[$number] ${source.title}'),
                        onTap: () => _showSource(source),
                      ),
                ],
                OutlinedButton.icon(
                  onPressed: enabled
                      ? () => _copyBrief(brief, sourcesByNumber)
                      : null,
                  icon: const Icon(Icons.copy_outlined),
                  label: const Text('复制简报'),
                ),
              ],
              if (brief == null && run.sources.isNotEmpty) ...[
                const Divider(),
                Text(
                  run.state == AgentState.finished ? '来源' : '尝试发送的摘录',
                  style: title,
                ),
                for (final entry in run.sources)
                  ListTile(
                    contentPadding: EdgeInsets.zero,
                    title: Text('[${entry.number}] ${entry.source.title}'),
                    subtitle: Text(entry.source.excerpt),
                    trailing: const Icon(Icons.menu_book_outlined),
                    onTap: () => _showSource(entry.source),
                  ),
              ],
              if (run.savedBriefDocumentId case final id?)
                FilledButton.icon(
                  onPressed: enabled
                      ? () => _openItem(id, readOnly: false)
                      : null,
                  icon: const Icon(Icons.open_in_new),
                  label: const Text('打开简报文档'),
                )
              else if (run.savedAnswerId case final id?)
                OutlinedButton.icon(
                  onPressed: enabled ? () => _openItem(id) : null,
                  icon: const Icon(Icons.open_in_new),
                  label: Text(brief == null ? '打开回答笔记' : '打开简报笔记'),
                )
              else if (run.state == AgentState.finished &&
                  (brief != null || run.answer?.trim().isNotEmpty == true))
                FilledButton.icon(
                  onPressed: enabled ? () => _saveResult(run) : null,
                  icon: const Icon(Icons.save_outlined),
                  label: Text(brief == null ? '将回答保存为笔记' : '将简报保存为文档'),
                ),
              _stepsTile(rename),
              if (!run.canContinue)
                ExpansionTile(
                  tilePadding: EdgeInsets.zero,
                  title: const Text('任务模型'),
                  expandedCrossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    SelectableText(
                      '${run.connection.modelId}\n${run.connection.baseUrl}',
                    ),
                  ],
                ),
            ],
          ],
        ),
      ),
    );
  }
}
