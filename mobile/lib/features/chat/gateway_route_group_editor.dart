import 'package:material_ui/material_ui.dart';
import 'package:rsfl/src/rust/api/gateway.dart' as native;

import 'chat_gateway.dart';

class GatewayRouteGroupEditor extends StatefulWidget {
  const GatewayRouteGroupEditor({
    super.key,
    required this.snapshot,
    this.original,
  });

  final native.GatewayRouting snapshot;
  final native.GatewayRoute? original;

  @override
  State<GatewayRouteGroupEditor> createState() =>
      _GatewayRouteGroupEditorState();
}

class _GatewayRouteGroupEditorState extends State<GatewayRouteGroupEditor> {
  late final _name = TextEditingController(text: widget.original?.name);
  late String? _model = widget.original?.modelId;
  late final List<String> _members = [
    if (widget.original case final group?) ...[
      group.baseUrl,
      ...?group.groupAlternates,
    ],
  ];
  Map<String, List<String>>? _candidates;
  String? _error;
  bool _busy = true;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final byModel = <String, List<String>>{};
      for (final profile in widget.snapshot.connections) {
        final base = profile.baseUrl;
        final library = await native.gatewayLibrary(baseUrl: base);
        if (!mounted) return;
        for (final entry in library) {
          if (entry.listed && entry.enabled) {
            byModel.putIfAbsent(entry.id, () => []).add(base);
          }
        }
      }
      byModel.removeWhere((_, bases) => bases.length < 2);
      setState(() => _candidates = byModel);
    } catch (error) {
      if (mounted) setState(() => _error = gatewayMessage(error));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _changeModel(String? id) {
    if (id == null || id == _model) return;
    setState(() {
      _model = id;
      _members.clear();
      _error = null;
    });
  }

  void _move(int from, int to) => setState(() {
    final member = _members.removeAt(from);
    _members.insert(to, member);
  });

  Future<void> _save() async {
    final model = _model;
    if (_busy || model == null) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await native.saveGatewayRouteGroup(
        name: _name.text,
        modelId: model,
        bases: List.of(_members),
        original: widget.original,
        connectionRevision: widget.snapshot.connectionRevision,
      );
      if (mounted && ModalRoute.of(context)?.isCurrent == true) {
        Navigator.pop(context, true);
      }
    } catch (error) {
      if (mounted) setState(() => _error = gatewayMessage(error));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final models = _candidates?.keys.toList() ?? <String>[];
    if (_model case final old? when !models.contains(old)) models.add(old);
    models.sort();
    final available = _candidates?[_model] ?? const <String>[];
    final canSave =
        !_busy &&
        _name.text.trim().isNotEmpty &&
        _members.length >= 2 &&
        _members.every(available.contains);
    return Scaffold(
      appBar: AppBar(title: Text(widget.original == null ? '新建路由组' : '编辑路由组')),
      body: SafeArea(
        child: ListView(
          keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
          padding: const EdgeInsets.all(16),
          children: [
            if (_busy) const LinearProgressIndicator(semanticsLabel: '正在处理路由组'),
            if (_error case final error?)
              Semantics(liveRegion: true, child: Text(error)),
            if (_candidates == null && !_busy)
              OutlinedButton(onPressed: _load, child: const Text('重试')),
            if (_candidates case final candidates?) ...[
              if (candidates.isEmpty)
                const Text('没有两个已保存的连接列出同一个可用模型。请先检查模型库。'),
              TextField(
                controller: _name,
                maxLength: 60,
                enabled: !_busy,
                onChanged: (_) => setState(() {}),
                decoration: const InputDecoration(labelText: '路由组名称'),
              ),
              if (models.isNotEmpty)
                DropdownButtonFormField<String>(
                  initialValue: _model,
                  isExpanded: true,
                  decoration: const InputDecoration(labelText: '共同模型'),
                  onChanged: _busy ? null : _changeModel,
                  items: [
                    for (final id in models)
                      DropdownMenuItem(
                        value: id,
                        enabled: candidates.containsKey(id),
                        child: Text(id, overflow: TextOverflow.ellipsis),
                      ),
                  ],
                ),
              if (_model != null) ...[
                const SizedBox(height: 16),
                Text('连接顺序', style: Theme.of(context).textTheme.titleMedium),
                for (final (index, base) in _members.indexed)
                  ListTile(
                    contentPadding: EdgeInsets.zero,
                    title: Text(index == 0 ? '首选' : '备用 $index'),
                    subtitle: Text(
                      available.contains(base) ? base : '$base\n模型不可用',
                    ),
                    trailing: PopupMenuButton<int>(
                      tooltip: '排序或移除 ${index == 0 ? '首选' : '备用 $index'}',
                      enabled: !_busy,
                      onSelected: (action) {
                        if (action == 0) {
                          setState(() => _members.removeAt(index));
                        } else {
                          _move(index, index + action);
                        }
                      },
                      itemBuilder: (_) => [
                        if (index > 0)
                          const PopupMenuItem(value: -1, child: Text('上移')),
                        if (index + 1 < _members.length)
                          const PopupMenuItem(value: 1, child: Text('下移')),
                        const PopupMenuItem(value: 0, child: Text('移除')),
                      ],
                    ),
                  ),
                if (_members.length < 5)
                  for (final base in available.where(
                    (b) => !_members.contains(b),
                  ))
                    ListTile(
                      contentPadding: EdgeInsets.zero,
                      leading: const Icon(Icons.add),
                      title: Text(base),
                      onTap: _busy
                          ? null
                          : () => setState(() => _members.add(base)),
                    ),
                const Text('首选回复前返回 503 时，每次询问是否改用备用。备用只会收到本轮普通问题。'),
              ],
              const SizedBox(height: 12),
              FilledButton(
                onPressed: canSave ? _save : null,
                child: const Text('保存路由组'),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
