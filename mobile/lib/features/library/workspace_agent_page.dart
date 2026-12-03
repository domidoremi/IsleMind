import 'dart:async';

import 'package:flutter/services.dart' show MaxLengthEnforcement;
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/gateway_credentials.dart';
import 'package:rsfl/app/rust_error_code.dart';
import 'package:rsfl/src/rust/api/agent_workspace.dart';
import 'package:rsfl/src/rust/api/library.dart' show ChatSource;

import 'agent_tasks_page.dart';
import 'library_actions.dart';
import 'workspace_assistant_picker.dart';
import 'workspace_skill_picker.dart';
import 'workspace_agent_run_page.dart';

class WorkspaceAgentPage extends StatefulWidget {
  const WorkspaceAgentPage({
    super.key,
    required this.scope,
    required this.actions,
    this.initialQuestion = '',
    this.initialQuery = '',
    this.initialMode = WorkspaceAgentMode.answer,
    this.followUpTo,
    this.previousSources = const [],
    this.credentials = const GatewayCredentials(),
  });

  final LibraryScope scope;
  final LibraryActions actions;
  final String initialQuestion;
  final String initialQuery;
  final WorkspaceAgentMode initialMode;
  final String? followUpTo;
  final List<ChatSource> previousSources;
  final GatewayCredentials credentials;

  @override
  State<WorkspaceAgentPage> createState() => _WorkspaceAgentPageState();
}

class _WorkspaceAgentPageState extends State<WorkspaceAgentPage> {
  static const _questionLimit = 600;
  late final _question = TextEditingController(text: widget.initialQuestion);
  late final _query = TextEditingController(text: widget.initialQuery);
  late WorkspaceAgentMode _mode = widget.initialMode;
  final _selected = <int>{};
  AgentWorkspacePreview? _preview;
  WorkspaceAssistant? _assistant;
  WorkspaceSkill? _skill;
  String? _error;
  bool _busy = false, _uncertainSend = false;
  bool _dispatching = false;
  bool _suggestNote = false, _suggestTwoNotes = false, _noteLimit = false;
  bool _suggestRename = false;
  int _view = 0;
  late final AppLifecycleListener _lifecycle;

  bool get _questionTooLong =>
      _question.text.trim().runes.length > _questionLimit;
  bool get _canSearch =>
      !_busy &&
      !_uncertainSend &&
      !_questionTooLong &&
      _question.text.trim().isNotEmpty &&
      _query.text.trim().isNotEmpty;

  bool _canSuggestRename(AgentWorkspacePreview preview) =>
      widget.followUpTo == null &&
      _mode == WorkspaceAgentMode.answer &&
      preview.assistant == null &&
      (preview.documentSourceIndexes?.any(_selected.contains) ?? false);

  @override
  void initState() {
    super.initState();
    _lifecycle = AppLifecycleListener(
      onStateChange: (state) {
        if (state != AppLifecycleState.resumed) _view++;
      },
    );
  }

  void _edited(String _) => setState(() {
    _preview = null;
    _selected.clear();
    _suggestNote = false;
    _suggestTwoNotes = false;
    _suggestRename = false;
    _noteLimit = false;
    _error = null;
  });

  Future<void> _chooseAssistant() async {
    final choice = await Navigator.push<AssistantChoice>(
      context,
      MaterialPageRoute(
        builder: (_) => WorkspaceAssistantPicker(workspaceId: widget.scope.id),
      ),
    );
    if (!mounted || choice == null) return;
    _edited('');
    setState(() => _assistant = choice.assistant);
  }

  Future<void> _chooseSkill() async {
    final choice = await Navigator.push<SkillChoice>(
      context,
      MaterialPageRoute(
        builder: (_) => WorkspaceSkillPicker(workspaceId: widget.scope.id),
      ),
    );
    if (!mounted || choice == null || choice.skill == _skill) return;
    _edited('');
    setState(() => _skill = choice.skill);
  }

  Future<void> _search() async {
    if (!_canSearch) return;
    FocusScope.of(context).unfocus();
    _edited('');
    setState(() => _busy = true);
    try {
      final preview = await previewWorkspaceAgent(
        workspaceId: widget.scope.id,
        question: _question.text,
        query: _query.text,
        assistantId: _assistant?.id,
        skillId: _skill?.id,
        mode: _mode,
        followUpTo: widget.followUpTo,
      );
      if (mounted) {
        setState(() {
          _preview = preview;
          _assistant = preview.assistant;
          _skill = preview.skill;
        });
      }
    } catch (error) {
      if (mounted) setState(() => _error = workspaceAgentProblem(error));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _send(AgentWorkspacePreview preview) async {
    if (_busy || _uncertainSend || _selected.isEmpty) return;
    final route = ModalRoute.of(context);
    final view = _view;
    final sourceIndexes = _selected.toList();
    final suggestRename = _suggestRename && _canSuggestRename(preview);
    final noteLimit = _suggestNote ? (_suggestTwoNotes ? 2 : 1) : 0;
    bool reviewing() =>
        mounted &&
        _view == view &&
        route?.isCurrent == true &&
        (WidgetsBinding.instance.lifecycleState ?? AppLifecycleState.resumed) ==
            AppLifecycleState.resumed;
    if (!reviewing()) return;
    setState(() {
      _busy = true;
      _error = null;
      _noteLimit = false;
    });
    var dispatched = false;
    try {
      final key = await widget.credentials.loadActiveKey(
        preview.connection.baseUrl,
      );
      if (!reviewing()) return;
      dispatched = true;
      final AgentWorkspaceRun run;
      setState(() => _dispatching = true);
      try {
        run = suggestRename
            ? await startWorkspaceAgentWithDocumentRename(
                ticket: preview.ticket,
                sourceIndexes: sourceIndexes,
                apiKey: key,
              )
            : await startWorkspaceAgentWithNoteLimit(
                ticket: preview.ticket,
                sourceIndexes: sourceIndexes,
                apiKey: key,
                noteLimit: noteLimit,
              );
      } finally {
        if (mounted) setState(() => _dispatching = false);
      }
      if (!mounted) return;
      _edited('');
      if (reviewing()) {
        await _openRun(run.id, run);
      } else {
        setState(() => _error = '任务已发起，可在任务记录中查看。');
      }
    } catch (error) {
      if (!mounted) return;
      final code = rustErrorCode(error);
      if (code == 'agent_note_limit') {
        // Rust refused before consuming the preview or sending a request.
        setState(() => _noteLimit = true);
        return;
      }
      final rejected = const {
        'agent_stale',
        'agent_follow_up',
        'source_changed',
        'agent_sources',
        'agent_rename_source',
        'workspace_changed',
        'assistant_changed',
        'assistant_scope',
        'skill_changed',
        'busy',
      }.contains(code);
      if (dispatched) _edited('');
      setState(() {
        _uncertainSend = dispatched && !rejected;
        _error = workspaceAgentProblem(error);
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _openRun(String id, [AgentWorkspaceRun? run]) =>
      Navigator.push<void>(
        context,
        MaterialPageRoute(
          builder: (_) => WorkspaceAgentRunPage(
            scope: widget.scope,
            actions: widget.actions,
            credentials: widget.credentials,
            id: id,
            initial: run,
          ),
        ),
      );

  Future<void> _history() async {
    if (_busy) return;
    setState(() => _busy = true);
    var historyLoaded = false;
    try {
      await Navigator.push<void>(
        context,
        MaterialPageRoute(
          builder: (_) => AgentTasksPage(
            scope: widget.scope,
            actions: widget.actions,
            credentials: widget.credentials,
            onWorkspaceHistoryLoaded: () => historyLoaded = true,
          ),
        ),
      );
    } finally {
      if (mounted) {
        setState(() {
          _busy = false;
          if (_uncertainSend && historyLoaded) {
            _uncertainSend = false;
            _error = null;
          }
        });
      }
    }
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    _question.dispose();
    _query.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final preview = _preview;
    final enabled = !_busy && !_uncertainSend;
    final followUp = widget.followUpTo != null;
    return PopScope<void>(
      canPop: !followUp || !_dispatching,
      child: Scaffold(
        appBar: AppBar(
          title: Text(followUp ? '补查资料' : '询问资料'),
          actions: [
            IconButton(
              tooltip: 'Agent 任务',
              icon: const Icon(Icons.history),
              onPressed: _busy ? null : _history,
            ),
          ],
        ),
        body: SafeArea(
          child: ListView(
            padding: const EdgeInsets.all(16),
            children: [
              Text('工作区：${widget.scope.name}'),
              ListTile(
                contentPadding: EdgeInsets.zero,
                title: const Text('资料助理'),
                subtitle: Text(_assistant?.name ?? '临时问答'),
                trailing: const Icon(Icons.chevron_right),
                onTap: enabled ? _chooseAssistant : null,
              ),
              ListTile(
                contentPadding: EdgeInsets.zero,
                title: const Text('回答技能（可选）'),
                subtitle: Text(_skill?.name ?? '不使用技能'),
                trailing: const Icon(Icons.chevron_right),
                onTap: enabled ? _chooseSkill : null,
              ),
              TextField(
                controller: _question,
                enabled: enabled,
                readOnly: followUp,
                onChanged: _edited,
                maxLength: _questionLimit,
                maxLengthEnforcement: MaxLengthEnforcement.none,
                minLines: 2,
                maxLines: 5,
                decoration: InputDecoration(
                  labelText: '想问的问题',
                  errorText: _questionTooLong ? '问题最多 600 个字符，请先缩短。' : null,
                ),
              ),
              const SizedBox(height: 8),
              if (followUp)
                Text(_mode == WorkspaceAgentMode.brief ? '资料简报' : '引用回答')
              else
                DropdownButtonFormField<WorkspaceAgentMode>(
                  initialValue: _mode,
                  isExpanded: true,
                  decoration: const InputDecoration(labelText: '成果形式'),
                  items: const [
                    DropdownMenuItem(
                      value: WorkspaceAgentMode.answer,
                      child: Text('引用回答'),
                    ),
                    DropdownMenuItem(
                      value: WorkspaceAgentMode.brief,
                      child: Text('资料简报'),
                    ),
                  ],
                  onChanged: !enabled
                      ? null
                      : (mode) {
                          if (mode == null || mode == _mode) return;
                          _mode = mode;
                          _edited('');
                        },
                ),
              TextField(
                controller: _query,
                enabled: enabled,
                onChanged: _edited,
                maxLength: 120,
                textInputAction: TextInputAction.search,
                onSubmitted: (_) => _search(),
                decoration: const InputDecoration(labelText: '本机检索词'),
              ),
              OutlinedButton.icon(
                onPressed: _canSearch ? _search : null,
                icon: const Icon(Icons.search),
                label: const Text('查找摘录'),
              ),
              if (_busy)
                const LinearProgressIndicator(semanticsLabel: '正在处理问答'),
              if (_error case final issue?)
                Semantics(liveRegion: true, child: Text(issue)),
              if (preview != null) ...[
                const Divider(),
                if (preview.sources.isEmpty)
                  const Text('未找到匹配摘录。请修改检索词。')
                else ...[
                  Text(
                    '选择可发送的摘录（${_selected.length} / 4）',
                    style: Theme.of(context).textTheme.titleMedium,
                  ),
                  for (final (index, source) in preview.sources.indexed)
                    CheckboxListTile(
                      value: _selected.contains(index),
                      title: Text(source.title),
                      subtitle: widget.previousSources.contains(source)
                          ? Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                const Text('上次已读'),
                                Text(source.excerpt),
                              ],
                            )
                          : Text(source.excerpt),
                      controlAffinity: ListTileControlAffinity.leading,
                      contentPadding: EdgeInsets.zero,
                      onChanged:
                          !enabled ||
                              (_selected.length == 4 &&
                                  !_selected.contains(index))
                          ? null
                          : (checked) => setState(() {
                              if (checked == true) {
                                _selected.add(index);
                              } else {
                                _selected.remove(index);
                                if (!_canSuggestRename(preview)) {
                                  _suggestRename = false;
                                }
                                if (_selected.length < 2) {
                                  _suggestTwoNotes = false;
                                  _noteLimit = false;
                                }
                              }
                            }),
                    ),
                  const SizedBox(height: 8),
                  Text(
                    '发送到 ${preview.connection.modelId}\n${preview.connection.baseUrl}',
                  ),
                  const Text('问题与所选标题会发送给模型。模型只能读取勾选的摘录。'),
                  if (preview.assistant case final assistant?)
                    ExpansionTile(
                      tilePadding: EdgeInsets.zero,
                      title: const Text('随问题发送的助理指令'),
                      expandedCrossAxisAlignment: CrossAxisAlignment.start,
                      children: [SelectableText(assistant.instructions)],
                    ),
                  if (preview.skill case final skill?)
                    ExpansionTile(
                      tilePadding: EdgeInsets.zero,
                      title: Text('随问题发送的技能：${skill.name}'),
                      initiallyExpanded: true,
                      expandedCrossAxisAlignment: CrossAxisAlignment.start,
                      children: [SelectableText(skill.instructions)],
                    ),
                  if (!followUp &&
                      _mode == WorkspaceAgentMode.answer &&
                      (preview.assistant?.canSuggestNote ?? true))
                    CheckboxListTile(
                      contentPadding: EdgeInsets.zero,
                      controlAffinity: ListTileControlAffinity.leading,
                      title: const Text('允许模型提出笔记建议'),
                      subtitle: const Text('保存摘录仍需你单独批准。'),
                      value: _suggestNote,
                      onChanged: enabled
                          ? (checked) => setState(() {
                              _suggestNote = checked == true;
                              if (_suggestNote) _suggestRename = false;
                              if (!_suggestNote) _suggestTwoNotes = false;
                              _noteLimit = false;
                            })
                          : null,
                    ),
                  if (_suggestNote && _selected.length >= 2)
                    CheckboxListTile(
                      contentPadding: EdgeInsets.zero,
                      controlAffinity: ListTileControlAffinity.leading,
                      title: const Text('允许第二项笔记建议'),
                      subtitle: const Text('仅在首项保存并主动续答后，另一段已读摘录才可单独审批。'),
                      value: _suggestTwoNotes,
                      onChanged: enabled
                          ? (checked) => setState(() {
                              _suggestTwoNotes = checked == true;
                              _noteLimit = false;
                            })
                          : null,
                    ),
                  if (_canSuggestRename(preview))
                    CheckboxListTile(
                      contentPadding: EdgeInsets.zero,
                      controlAffinity: ListTileControlAffinity.leading,
                      title: const Text('建议重命名文档'),
                      subtitle: const Text('仅限本次临时问答已勾选的文档，需批准才更改标题。'),
                      value: _suggestRename,
                      onChanged: enabled
                          ? (checked) => setState(() {
                              _suggestRename = checked == true;
                              if (_suggestRename) {
                                _suggestNote = _suggestTwoNotes = false;
                                _noteLimit = false;
                              }
                            })
                          : null,
                    ),
                  if (_noteLimit)
                    Semantics(
                      liveRegion: true,
                      child: Text(workspaceAgentProblem('agent_note_limit')),
                    ),
                  FilledButton(
                    onPressed: enabled && _selected.isNotEmpty
                        ? () => _send(preview)
                        : null,
                    child: Text(_suggestRename ? '发送并请求重命名建议' : '确认并发送问题'),
                  ),
                ],
              ],
            ],
          ),
        ),
      ),
    );
  }
}
