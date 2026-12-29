import 'package:flutter/services.dart'
    show MaxLengthEnforcement, PlatformException;
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/backup_files.dart';
import 'package:rsfl/app/rust_error_code.dart';
import 'package:rsfl/src/rust/api/agent_workspace.dart';

typedef SkillChoice = ({WorkspaceSkill? skill});

String? skillMessage(Object error) => switch (rustErrorCode(error) ?? error) {
  'skill_changed' => '技能已更新或删除，请重新选择。',
  'skill_name' => '请输入不超过 60 字的技能名称。',
  'skill_instructions' => '请输入不超过 1,200 字的纯文本回答指令。',
  'skill_limit' => '此工作区最多保存 30 个回答技能。',
  'skill_import_format' => '无法读取此技能。请选择从旧版单独导出的普通技能文件。',
  'skill_import_size' => '技能文件超过 64 KiB，请选择较小的单个技能文件。',
  'skill_import_workflow' => '此文件包含工作流，不能导入为回答技能。',
  'workspace_changed' => '工作区已改变，请返回资料库。',
  _ => null,
};

class WorkspaceSkillPicker extends StatefulWidget {
  const WorkspaceSkillPicker({super.key, required this.workspaceId});

  final String workspaceId;

  @override
  State<WorkspaceSkillPicker> createState() => _WorkspaceSkillPickerState();
}

enum _SkillAction { edit, delete }

class _WorkspaceSkillPickerState extends State<WorkspaceSkillPicker> {
  late Future<List<WorkspaceSkill>> _items = _read();
  bool _importing = false;
  String? _importError;

  Future<List<WorkspaceSkill>> _read([WorkspaceSkill? delete]) async {
    if (delete != null) {
      await deleteWorkspaceSkill(
        workspaceId: widget.workspaceId,
        original: delete,
      );
    }
    return listWorkspaceSkills(workspaceId: widget.workspaceId);
  }

  void _reload([WorkspaceSkill? delete]) {
    final request = _read(delete);
    setState(() {
      _items = request;
    });
  }

  Future<void> _edit({
    WorkspaceSkill? original,
    LegacyWorkspaceSkillDraft? imported,
  }) async {
    final saved = await Navigator.push<bool>(
      context,
      MaterialPageRoute(
        builder: (_) => _SkillEditor(
          workspaceId: widget.workspaceId,
          original: original,
          imported: imported,
        ),
      ),
    );
    if (mounted && saved == true) _reload();
  }

  Future<void> _import() async {
    if (_importing) return;
    final owner = ModalRoute.of(context);
    final scope = widget.workspaceId;
    bool stillOpen() =>
        mounted && owner?.isCurrent == true && widget.workspaceId == scope;
    setState(() {
      _importing = true;
      _importError = null;
    });
    try {
      final bytes = await const BackupFiles().openSkillDefinition();
      if (bytes == null || !stillOpen()) return;
      final draft = await previewLegacyWorkspaceSkillJson(bytes: bytes);
      if (stillOpen()) await _edit(imported: draft);
    } catch (error) {
      if (stillOpen()) {
        final code = error is PlatformException && error.code == 'backup_size'
            ? 'skill_import_size'
            : error;
        setState(() {
          _importError = skillMessage(code) ?? '无法打开技能文件，请重新选择。';
        });
      }
    } finally {
      if (mounted) setState(() => _importing = false);
    }
  }

  Future<void> _remove(WorkspaceSkill skill) async {
    final remove = await showDialog<bool>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: Text('删除「${skill.name}」？'),
        content: const Text('以前的问答仍会保留。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialog),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(dialog, true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (mounted && remove == true) _reload(skill);
  }

  void _select(WorkspaceSkill? skill) =>
      Navigator.pop<SkillChoice>(context, (skill: skill));

  @override
  Widget build(BuildContext context) => FutureBuilder(
    future: _items,
    builder: (context, snapshot) {
      final ready = snapshot.connectionState == ConnectionState.done;
      final skills = ready ? snapshot.data : null;
      final error = ready ? snapshot.error : null;
      final manage = skills != null && !_importing;
      return Scaffold(
        appBar: AppBar(
          title: const Text('回答技能'),
          actions: [
            IconButton(
              tooltip: '导入旧版回答技能',
              icon: const Icon(Icons.file_open_outlined),
              onPressed: manage ? _import : null,
            ),
            IconButton(
              tooltip: '新建回答技能',
              icon: const Icon(Icons.add),
              onPressed: manage ? () => _edit() : null,
            ),
          ],
        ),
        body: SafeArea(
          child: ListView(
            children: [
              if (!ready)
                const LinearProgressIndicator(semanticsLabel: '正在读取回答技能'),
              if (_importing)
                const LinearProgressIndicator(semanticsLabel: '正在打开技能文件'),
              if (error != null)
                ListTile(
                  title: Semantics(
                    liveRegion: true,
                    child: Text(skillMessage(error) ?? '无法读取回答技能，请重试。'),
                  ),
                  trailing: TextButton(
                    onPressed: _reload,
                    child: const Text('重试'),
                  ),
                ),
              if (_importError case final problem?)
                ListTile(
                  title: Semantics(liveRegion: true, child: Text(problem)),
                ),
              ListTile(
                leading: const Icon(Icons.not_interested_outlined),
                title: const Text('不使用技能'),
                onTap: ready && !_importing ? () => _select(null) : null,
              ),
              if (skills != null && skills.isEmpty)
                const ListTile(title: Text('还没有回答技能')),
              for (final skill in skills ?? const <WorkspaceSkill>[])
                ListTile(
                  leading: const Icon(Icons.description_outlined),
                  title: Text(skill.name),
                  subtitle: Text(
                    skill.instructions,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                  onTap: manage ? () => _select(skill) : null,
                  trailing: PopupMenuButton<_SkillAction>(
                    tooltip: '管理 ${skill.name}',
                    enabled: manage,
                    onSelected: (action) => switch (action) {
                      _SkillAction.edit => _edit(original: skill),
                      _SkillAction.delete => _remove(skill),
                    },
                    itemBuilder: (_) => const [
                      PopupMenuItem(
                        value: _SkillAction.edit,
                        child: Text('编辑'),
                      ),
                      PopupMenuItem(
                        value: _SkillAction.delete,
                        child: Text('删除'),
                      ),
                    ],
                  ),
                ),
            ],
          ),
        ),
      );
    },
  );
}

class _SkillEditor extends StatefulWidget {
  const _SkillEditor({required this.workspaceId, this.original, this.imported});

  final String workspaceId;
  final WorkspaceSkill? original;
  final LegacyWorkspaceSkillDraft? imported;

  @override
  State<_SkillEditor> createState() => _SkillEditorState();
}

class _SkillEditorState extends State<_SkillEditor> {
  late final _name = TextEditingController(
    text: widget.original?.name ?? widget.imported?.name,
  );
  late final _instructions = TextEditingController(
    text: widget.original?.instructions ?? widget.imported?.instructions,
  );
  bool _busy = false;
  String? _error;

  bool get _valid {
    final name = _name.text.trim().runes.length;
    final instructions = _instructions.text.trim().runes.length;
    return name > 0 && name <= 60 && instructions > 0 && instructions <= 1200;
  }

  Future<void> _save() async {
    if (_busy || !_valid) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await saveWorkspaceSkill(
        workspaceId: widget.workspaceId,
        original: widget.original,
        name: _name.text,
        instructions: _instructions.text,
      );
      if (mounted && ModalRoute.of(context)?.isCurrent == true) {
        Navigator.pop(context, true);
      }
    } catch (error) {
      if (mounted) {
        setState(() => _error = skillMessage(error) ?? '无法保存技能，请重试。');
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
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(
      title: Text(
        widget.imported != null
            ? '预览导入回答技能'
            : widget.original == null
            ? '新建回答技能'
            : '编辑回答技能',
      ),
    ),
    body: SafeArea(
      child: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          if (widget.imported != null) ...[
            const Text('只导入名称与回答指令。旧模型、工具、资料关联、变量和授权不会迁入。'),
            const SizedBox(height: 12),
          ],
          TextField(
            controller: _name,
            enabled: !_busy,
            maxLength: 60,
            maxLengthEnforcement: widget.imported == null
                ? null
                : MaxLengthEnforcement.none,
            decoration: const InputDecoration(labelText: '技能名称'),
            onChanged: (_) => setState(() {}),
          ),
          TextField(
            controller: _instructions,
            enabled: !_busy,
            maxLength: 1200,
            maxLengthEnforcement: widget.imported == null
                ? null
                : MaxLengthEnforcement.none,
            minLines: 3,
            maxLines: 8,
            decoration: const InputDecoration(labelText: '回答指令'),
            onChanged: (_) => setState(() {}),
          ),
          if (_error case final error?)
            Semantics(liveRegion: true, child: Text(error)),
          if (widget.imported != null && !_valid)
            const Text('保存前请将名称缩短至 60 字以内，回答指令缩短至 1,200 字以内。'),
          FilledButton(
            onPressed: _busy || !_valid ? null : _save,
            child: Text(_busy ? '正在保存…' : '保存技能'),
          ),
        ],
      ),
    ),
  );
}
