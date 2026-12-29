import 'package:flutter/services.dart'
    show MaxLengthEnforcement, PlatformException;
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/backup_files.dart';
import 'package:rsfl/app/rust_error_code.dart';
import 'package:rsfl/src/rust/api/agent_workspace.dart';
import 'package:rsfl/src/rust/api/gateway.dart' as gateway;

import 'workspace_task_model_picker.dart';

typedef AssistantChoice = ({WorkspaceAssistant? assistant});

String? assistantMessage(Object error) =>
    switch (rustErrorCode(error) ?? error) {
      'assistant_changed' => '助理已更新或删除，请重新读取后再选择。',
      'assistant_scope' => '这个助理只读，不能提出笔记建议。',
      'assistant_model' => '助理的任务模型不可用。请检查模型库，或编辑助理选择其他模型。',
      'assistant_name' => '请输入不超过 60 字的名称。',
      'assistant_instructions' => '请输入不超过 1,200 字的指令。',
      'assistant_limit' => '此工作区最多保存 30 个助理。',
      'assistant_import_format' => '无法读取此定义。请选择从旧版单独导出的 Agent 定义 JSON。',
      'assistant_import_size' => '定义文件超过 64 KiB，请选择较小的单个定义文件。',
      'workspace_changed' => '工作区已改变，请返回资料库。',
      _ => null,
    };

class WorkspaceAssistantPicker extends StatefulWidget {
  const WorkspaceAssistantPicker({super.key, required this.workspaceId});

  final String workspaceId;

  @override
  State<WorkspaceAssistantPicker> createState() =>
      _WorkspaceAssistantPickerState();
}

enum _Manage { edit, delete }

class _WorkspaceAssistantPickerState extends State<WorkspaceAssistantPicker> {
  List<WorkspaceAssistant> _items = const [];
  String? _error;
  String? _importError;
  bool _busy = true;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load({WorkspaceAssistant? delete}) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      if (delete != null) {
        await deleteWorkspaceAssistant(
          workspaceId: widget.workspaceId,
          original: delete,
        );
      }
      final rows = await listWorkspaceAssistants(
        workspaceId: widget.workspaceId,
      );
      if (mounted) setState(() => _items = rows);
    } catch (error) {
      if (mounted) {
        setState(() => _error = assistantMessage(error) ?? '无法更新助理列表，请重试。');
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _edit({
    WorkspaceAssistant? original,
    LegacyWorkspaceAssistantDraft? imported,
  }) async {
    final saved = await Navigator.push<WorkspaceAssistant>(
      context,
      MaterialPageRoute(
        builder: (_) => _Editor(
          workspaceId: widget.workspaceId,
          original: original,
          imported: imported,
        ),
      ),
    );
    if (mounted && saved != null) await _load();
  }

  Future<void> _import() async {
    if (_busy) return;
    final owner = ModalRoute.of(context);
    final scope = widget.workspaceId;
    bool stillOpen() =>
        mounted && owner?.isCurrent == true && widget.workspaceId == scope;
    setState(() {
      _busy = true;
      _importError = null;
    });
    try {
      final bytes = await const BackupFiles().openAgentDefinition();
      if (!stillOpen() || bytes == null) return;
      final draft = await previewLegacyWorkspaceAssistantJson(bytes: bytes);
      if (stillOpen()) await _edit(imported: draft);
    } catch (error) {
      if (stillOpen()) {
        final code = error is PlatformException && error.code == 'backup_size'
            ? 'assistant_import_size'
            : error;
        setState(
          () => _importError = assistantMessage(code) ?? '未能读取定义文件，请重新选择。',
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _remove(WorkspaceAssistant assistant) async {
    final remove = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text('删除「${assistant.name}」？'),
        content: const Text('保留以前的问答和笔记。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (mounted && remove == true) await _load(delete: assistant);
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: const Text('资料助理'),
      actions: [
        IconButton(
          tooltip: '导入旧版 Agent 定义',
          icon: const Icon(Icons.file_open_outlined),
          onPressed: _busy || _error != null ? null : _import,
        ),
        IconButton(
          tooltip: '新建资料助理',
          icon: const Icon(Icons.add),
          onPressed: _busy || _error != null ? null : () => _edit(),
        ),
      ],
    ),
    body: SafeArea(
      child: ListView(
        children: [
          if (_busy) const LinearProgressIndicator(semanticsLabel: '正在读取资料助理'),
          if (_error case final error?)
            ListTile(
              title: Semantics(liveRegion: true, child: Text(error)),
              trailing: TextButton(
                onPressed: _busy ? null : () => _load(),
                child: const Text('重试'),
              ),
            ),
          if (_importError case final error?)
            ListTile(title: Semantics(liveRegion: true, child: Text(error))),
          ListTile(
            leading: const Icon(Icons.chat_bubble_outline),
            title: const Text('临时问答'),
            onTap: _busy
                ? null
                : () => Navigator.pop<AssistantChoice>(context, (
                    assistant: null,
                  )),
          ),
          if (!_busy && _error == null && _items.isEmpty)
            const ListTile(title: Text('还没有保存的资料助理')),
          for (final row in _items)
            ListTile(
              leading: const Icon(Icons.bookmark_outline),
              title: Text(row.name),
              subtitle: Text(row.canSuggestNote ? '可请求笔记建议' : '只读'),
              onTap: _busy || _error != null
                  ? null
                  : () => Navigator.pop<AssistantChoice>(context, (
                      assistant: row,
                    )),
              trailing: PopupMenuButton<_Manage>(
                tooltip: '管理 ${row.name}',
                enabled: !_busy && _error == null,
                onSelected: (action) => action == _Manage.edit
                    ? _edit(original: row)
                    : _remove(row),
                itemBuilder: (_) => const [
                  PopupMenuItem(value: _Manage.edit, child: Text('编辑')),
                  PopupMenuItem(value: _Manage.delete, child: Text('删除')),
                ],
              ),
            ),
        ],
      ),
    ),
  );
}

class _Editor extends StatefulWidget {
  const _Editor({required this.workspaceId, this.original, this.imported});

  final String workspaceId;
  final WorkspaceAssistant? original;
  final LegacyWorkspaceAssistantDraft? imported;

  @override
  State<_Editor> createState() => _EditorState();
}

class _EditorState extends State<_Editor> {
  late final _name = TextEditingController(
    text: widget.original?.name ?? widget.imported?.name,
  );
  late final _instructions = TextEditingController(
    text: widget.original?.instructions ?? widget.imported?.instructions,
  );
  late bool _canSuggest = widget.original?.canSuggestNote ?? false;
  late gateway.GatewayConnection? _connection = widget.original?.connection;
  bool _busy = false;
  String? _error;

  Future<void> _chooseModel() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final profiles = await gateway.gatewayConnections();
      if (!mounted || ModalRoute.of(context)?.isCurrent != true) return;
      if (profiles.isEmpty) {
        setState(() => _error = '没有已保存的连接。请先配置模型连接。');
        return;
      }
      final chosen = await Navigator.push<gateway.GatewayConnection>(
        context,
        MaterialPageRoute(
          builder: (_) => WorkspaceTaskModelPicker(
            connections: profiles,
            initialBase: _connection?.baseUrl ?? profiles.first.baseUrl,
          ),
        ),
      );
      if (mounted && chosen != null) setState(() => _connection = chosen);
    } catch (_) {
      if (mounted) setState(() => _error = '无法读取已保存的连接，请重试。');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _save() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final saved = await saveWorkspaceAssistant(
        workspaceId: widget.workspaceId,
        original: widget.original,
        name: _name.text,
        instructions: _instructions.text,
        canSuggestNote: _canSuggest,
        connection: _connection,
      );
      if (mounted && ModalRoute.of(context)?.isCurrent == true) {
        Navigator.pop(context, saved);
      }
    } catch (error) {
      if (mounted) {
        setState(() => _error = assistantMessage(error) ?? '未能保存助理，请重试。');
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  void dispose() {
    _name.dispose();
    _instructions.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final connection = _connection;
    final isImport = widget.imported != null;
    final lengthEnforcement = isImport ? MaxLengthEnforcement.none : null;
    final name = _name.text.trim();
    final instructions = _instructions.text.trim();
    final tooLong = name.runes.length > 60 || instructions.runes.length > 1200;
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.original == null ? '新建资料助理' : '编辑资料助理'),
      ),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            if (isImport)
              const Padding(
                padding: EdgeInsets.only(bottom: 16),
                child: Text('已带入名称和指令。旧模型、工具、技能、委派及授权未带入。'),
              ),
            TextField(
              controller: _name,
              enabled: !_busy,
              maxLength: 60,
              maxLengthEnforcement: lengthEnforcement,
              decoration: const InputDecoration(labelText: '名称'),
              onChanged: (_) => setState(() {}),
            ),
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('任务模型'),
              subtitle: Text(
                connection == null
                    ? '跟随会话'
                    : '${connection.modelId}\n${connection.baseUrl}',
              ),
              onTap: _busy ? null : _chooseModel,
              trailing: connection == null
                  ? const Icon(Icons.chevron_right)
                  : IconButton(
                      tooltip: '改为跟随会话',
                      onPressed: _busy
                          ? null
                          : () => setState(() {
                              _connection = null;
                              _error = null;
                            }),
                      icon: const Icon(Icons.clear),
                    ),
            ),
            TextField(
              controller: _instructions,
              enabled: !_busy,
              maxLength: 1200,
              maxLengthEnforcement: lengthEnforcement,
              minLines: 3,
              maxLines: 8,
              decoration: const InputDecoration(
                labelText: '回答指令',
                hintText: '例如：先列结论，再列出处。',
              ),
              onChanged: (_) => setState(() {}),
            ),
            CheckboxListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('可请求笔记建议'),
              value: _canSuggest,
              onChanged: _busy
                  ? null
                  : (v) => setState(() => _canSuggest = v == true),
            ),
            if (_error case final error?)
              Semantics(liveRegion: true, child: Text(error)),
            if (tooLong) const Text('请将名称缩至 60 字内、指令缩至 1,200 字内。'),
            const SizedBox(height: 12),
            FilledButton(
              onPressed:
                  _busy || tooLong || name.isEmpty || instructions.isEmpty
                  ? null
                  : _save,
              child: Text(_busy ? '正在保存…' : '保存助理'),
            ),
          ],
        ),
      ),
    );
  }
}
