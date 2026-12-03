import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/gateway_credentials.dart';
import 'package:rsfl/app/rust_error_code.dart';
import 'package:rsfl/src/rust/api/agent.dart';

import '../chat/chat_gateway.dart' show knownGatewayMessage;
import 'note_tasks_page.dart' show NoteResultBuilder;
import 'library_actions.dart' show NoteState;

String agentNoteMessage(Object error) =>
    switch (rustErrorCode(error) ?? error) {
      'agent_stale' => '任务已过期，或会话、模型连接已变化。请从原文重新发起。',
      'source_changed' => '原文已变化。请重新打开原文并选择摘录。',
      'workspace_changed' => '当前工作区已改变，请返回资料库。',
      'binding' => '请先为当前对话选择可用模型。',
      'agent_response' => '模型没有给出可用的笔记建议，没有执行写入。',
      _ => knownGatewayMessage(error) ?? '未能确认任务状态，请核对 Agent 任务。',
    };

String _status(AgentState state) => switch (state) {
  AgentState.proposing => '等待模型建议',
  AgentState.awaitingApproval => '等待你决定是否保存',
  AgentState.receiptReady => '本机结果',
  AgentState.answering => '模型正在说明结果',
  AgentState.finished => '已结束',
  AgentState.failed => '模型请求未完成',
  AgentState.cancelled => '已停止',
  AgentState.stale => '任务已失效',
  AgentState.interrupted => '已中断，未自动继续',
};

bool _waiting(AgentState? state) =>
    state == AgentState.proposing || state == AgentState.answering;

class AgentNotePage extends StatefulWidget {
  AgentNotePage.preview({
    super.key,
    required AgentPreview this.preview,
    required this.resultBuilder,
  }) : scope = preview.source.workspaceId,
       scopeName = preview.workspaceName,
       runId = null;

  const AgentNotePage.saved({
    super.key,
    required this.scope,
    required this.scopeName,
    required String this.runId,
    required this.resultBuilder,
  }) : preview = null;

  final String scope, scopeName;
  final AgentPreview? preview;
  final String? runId;
  final NoteResultBuilder resultBuilder;

  @override
  State<AgentNotePage> createState() => _AgentNotePageState();
}

class _AgentNotePageState extends State<AgentNotePage> {
  AgentRun? _run;
  Timer? _poll;
  late final AppLifecycleListener _lifecycle;
  String? _error;
  bool _busy = false, _unknown = false, _starting = false;
  bool _useNativeTool = false;
  int _view = 0, _operation = 0;
  String? get _id => _run?.id ?? widget.runId;

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(
      onStateChange: (state) {
        if (state != AppLifecycleState.resumed) _view++;
      },
    );
    if (_id != null) unawaited(_read());
  }

  Future<void> _read() async {
    _poll?.cancel();
    final id = _id;
    if (_busy || id == null) return;
    final generation = ++_operation;
    try {
      final row = await agentRun(workspaceId: widget.scope, runId: id);
      if (!mounted || generation != _operation) return;
      setState(() {
        _run = row;
        _error = null;
        _unknown = false;
      });
      _scheduleRead();
    } catch (error) {
      if (!mounted || generation != _operation) return;
      setState(() {
        _unknown = true;
        _error = agentNoteMessage(error);
      });
    }
  }

  void _scheduleRead() {
    if (_waiting(_run?.state)) {
      _poll = Timer(const Duration(milliseconds: 450), _read);
    }
  }

  Future<void> _change(Future<AgentRun?> Function() operation) async {
    if (_busy || _unknown || ModalRoute.of(context)?.isCurrent != true) return;
    _operation++;
    _poll?.cancel();
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final next = await operation();
      if (mounted && next != null) setState(() => _run = next);
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _unknown = _id != null;
        _error = agentNoteMessage(error);
      });
    } finally {
      if (mounted) {
        setState(() => _busy = false);
        if (!_unknown) _scheduleRead();
      }
    }
  }

  Future<AgentRun?> _withKey(
    String address,
    Future<AgentRun> Function(String) dispatch,
  ) async {
    final view = _view;
    final route = ModalRoute.of(context);
    bool reviewing() =>
        mounted &&
        _view == view &&
        route?.isCurrent == true &&
        (WidgetsBinding.instance.lifecycleState ?? AppLifecycleState.resumed) ==
            AppLifecycleState.resumed;
    if (!reviewing()) return null;
    final key = await const GatewayCredentials().loadActiveKey(address);
    if (!reviewing()) return null;
    return dispatch(key);
  }

  void _start(AgentPreview preview) {
    final nativeTool = _useNativeTool;
    _change(
      () => _withKey(preview.connection.baseUrl, (key) {
        // If the bridge loses the reply, look in history instead of resending.
        _starting = true;
        return startAgentNote(
          ticket: preview.ticket,
          apiKey: key,
          nativeTool: nativeTool,
        );
      }),
    );
  }

  @override
  void dispose() {
    _poll?.cancel();
    _lifecycle.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final p = widget.preview, run = _run;
    final note = run?.note;
    final connection = run?.connection ?? p?.connection;
    final heading = Theme.of(context).textTheme.titleMedium;
    return Scaffold(
      appBar: AppBar(title: const Text('Agent 笔记任务')),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(20),
          children: [
            Text('工作区：${widget.scopeName}'),
            if (connection != null) ...[
              Text('模型：${connection.modelId}'),
              Text('网关：${connection.baseUrl}'),
            ],
            const SizedBox(height: 16),
            if (_busy || (_id != null && run == null && !_unknown))
              const LinearProgressIndicator(semanticsLabel: '正在处理任务'),
            if (_error case final issue?)
              Semantics(liveRegion: true, child: Text(issue)),
            if (_unknown)
              OutlinedButton(onPressed: _read, child: const Text('核对结果'))
            else if (run == null && p != null) ...[
              Text('将发送的摘录', style: heading),
              Text(p.source.title),
              SelectableText(p.source.excerpt),
              const SizedBox(height: 12),
              const Text('只向上方模型发送所选摘录来获取标题建议。保存笔记需要另行同意。'),
              if (!_starting) ...[
                FilledButton(
                  onPressed: _busy ? null : () => _start(p),
                  child: const Text('发送摘录并获取建议'),
                ),
                ExpansionTile(
                  tilePadding: EdgeInsets.zero,
                  title: const Text('高级选项'),
                  children: [
                    CheckboxListTile(
                      contentPadding: EdgeInsets.zero,
                      title: const Text('使用原生工具建议（实验）'),
                      value: _useNativeTool,
                      onChanged: _busy
                          ? null
                          : (value) =>
                                setState(() => _useNativeTool = value == true),
                    ),
                  ],
                ),
              ],
            ] else if (run != null) ...[
              Semantics(
                liveRegion: true,
                child: Text(_status(run.state), style: heading),
              ),
              Text('来源：${run.sourceTitle}'),
              if (run.issue case final issue?) Text(agentNoteMessage(issue)),
              if (_waiting(run.state))
                OutlinedButton(
                  onPressed: _busy
                      ? null
                      : () => _change(
                          () => stopAgentNote(
                            workspaceId: widget.scope,
                            runId: run.id,
                          ),
                        ),
                  child: const Text('停止任务'),
                ),
              if (run.state == AgentState.awaitingApproval && note != null) ...[
                const SizedBox(height: 12),
                Text('新笔记：${note.title}', style: heading),
                SelectableText(note.excerpt),
                const Text('仅在此工作区新增一份笔记，不覆盖已有笔记。'),
                FilledButton(
                  onPressed: _busy
                      ? null
                      : () => _change(
                          () => decideAgentNote(
                            workspaceId: widget.scope,
                            runId: run.id,
                            allow: true,
                          ),
                        ),
                  child: const Text('允许本次保存'),
                ),
                OutlinedButton(
                  onPressed: _busy
                      ? null
                      : () => _change(
                          () => decideAgentNote(
                            workspaceId: widget.scope,
                            runId: run.id,
                            allow: false,
                          ),
                        ),
                  child: const Text('拒绝保存'),
                ),
              ],
              if (note?.state == NoteState.completed) ...[
                Text('已保存一份笔记：${note!.title}'),
                if (note.resultId case final id?)
                  OutlinedButton(
                    onPressed: _busy
                        ? null
                        : () => Navigator.of(context).push<void>(
                            MaterialPageRoute(
                              builder: (_) =>
                                  widget.resultBuilder(id, note.excerpt),
                            ),
                          ),
                    child: const Text('打开已保存笔记'),
                  ),
              ],
              if (note?.state == NoteState.cancelled) const Text('未保存笔记。'),
              if (note?.state == NoteState.unverified)
                const Text('无法确认笔记是否写入。请在当前工作区的笔记列表核对，不要重复执行。'),
              if (run.canContinue) ...[
                const Text('续轮只向同一模型发送保存状态，不会再次发送摘录。'),
                FilledButton(
                  onPressed: _busy
                      ? null
                      : () => _change(
                          () => _withKey(
                            run.connection.baseUrl,
                            (key) => continueAgentNote(
                              workspaceId: widget.scope,
                              runId: run.id,
                              apiKey: key,
                            ),
                          ),
                        ),
                  child: const Text('请模型说明结果'),
                ),
              ],
              if (run.answer case final answer?) ...[
                const SizedBox(height: 16),
                Text('模型答复', style: heading),
                SelectableText(answer),
              ],
            ],
          ],
        ),
      ),
    );
  }
}
