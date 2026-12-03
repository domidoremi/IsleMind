import 'package:material_ui/material_ui.dart';
import 'package:rsfl/src/rust/api/gateway.dart' as native;

import 'chat_controller.dart';
import 'chat_gateway.dart' show matchesModel;
import 'gateway_route_group_editor.dart';
import 'model_library_page.dart';

class GatewayRoutingPage extends StatefulWidget {
  const GatewayRoutingPage({super.key, required this.chat});
  final ChatController chat;

  @override
  State<GatewayRoutingPage> createState() => _GatewayRoutingPageState();
}

enum _EditAction { edit, library, remove }

bool _sameVersion(native.GatewayRoute a, native.GatewayRoute? b) =>
    a.id == b?.id && a.revision == b?.revision;

String? _primaryProblem(native.GatewayPrimaryStatus? status) =>
    switch (status) {
      native.GatewayPrimaryStatus.missingGateway => '网关未连接',
      native.GatewayPrimaryStatus.disabled => '首选模型已停用',
      native.GatewayPrimaryStatus.delisted => '首选模型不在可用目录',
      _ => null,
    };

bool _canRecoverInLibrary(native.GatewayPrimaryStatus? status) =>
    status == native.GatewayPrimaryStatus.disabled ||
    status == native.GatewayPrimaryStatus.delisted;

String _routeTargets(native.GatewayRoute route) {
  final fallback = route.fallback?.connection;
  final alternates = route.groupAlternates;
  return [
    route.modelId,
    alternates == null ? route.baseUrl : '首选：${route.baseUrl}',
    if (fallback != null) ...[
      '备用：${fallback.modelId}',
      if (fallback.baseUrl != route.baseUrl) fallback.baseUrl,
    ],
    if (alternates != null)
      for (final (index, base) in alternates.indexed) '备用 ${index + 1}：$base',
  ].join('\n');
}

class _GatewayRoutingPageState extends State<GatewayRoutingPage> {
  native.GatewayRouting? _routing;
  bool _busy = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _read();
  }

  Future<void> _read({Future<void> Function()? write}) async {
    try {
      if (write != null) await write();
      final routing = await widget.chat.routing();
      if (mounted) setState(() => _routing = routing);
    } catch (error) {
      if (mounted) setState(() => _error = gatewayMessage(error));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _start() => setState(() {
    _busy = true;
    _error = null;
  });

  Future<void> _use(
    native.GatewayRouting snapshot,
    native.GatewayRoute? route,
  ) async {
    if (!_isCurrent(snapshot)) return;
    await _apply(() => widget.chat.applyRoute(snapshot, route));
  }

  bool _isCurrent(native.GatewayRouting snapshot) =>
      mounted && !_busy && identical(_routing, snapshot);

  Future<void> _apply(Future<void> Function() apply) async {
    if (_busy) return;
    _start();
    try {
      await apply();
      if (mounted && ModalRoute.of(context)?.isCurrent == true) {
        Navigator.of(context).pop();
      }
    } catch (error) {
      if (!mounted) return;
      try {
        final updated = await widget.chat.routing();
        if (mounted) setState(() => _routing = updated);
      } catch (_) {
        if (mounted) setState(() => _routing = null);
      }
      if (mounted) {
        setState(() {
          _busy = false;
          _error = gatewayMessage(error);
        });
      }
    }
  }

  Future<void> _edit(
    native.GatewayRouting snapshot, [
    native.GatewayRoute? original,
    bool group = false,
  ]) async {
    if (!_isCurrent(snapshot) || snapshot.connections.isEmpty) return;
    final route = await Navigator.of(context).push<bool>(
      MaterialPageRoute(
        builder: (_) => group || original?.groupAlternates != null
            ? GatewayRouteGroupEditor(snapshot: snapshot, original: original)
            : _RouteEditor(snapshot: snapshot, original: original),
      ),
    );
    if (route == true && _isCurrent(snapshot)) {
      _start();
      await _read();
    }
  }

  Future<void> _remove(
    native.GatewayRouting snapshot,
    native.GatewayRoute route,
  ) async {
    if (!_isCurrent(snapshot)) return;
    final remove = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text('删除「${route.name}」？'),
        content: const Text('只删除模板。要停用已在会话中使用的方案，请在该会话改选默认模型或其他方案。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('删除模板'),
          ),
        ],
      ),
    );
    if (remove != true || !_isCurrent(snapshot)) return;
    _start();
    await _read(write: () => native.deleteGatewayRoute(route: route));
  }

  Future<void> _openLibrary(
    native.GatewayRouting snapshot,
    String base,
    String modelId,
  ) async {
    if (!_isCurrent(snapshot)) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => ModelLibraryPage(
          chat: widget.chat,
          base: base,
          initialModelId: modelId,
        ),
      ),
    );
    if (_isCurrent(snapshot)) {
      _start();
      await _read();
    }
  }

  Widget? _libraryButton(
    native.GatewayRouting snapshot,
    native.GatewayPrimaryStatus? status,
    String base,
    String modelId,
  ) => !_canRecoverInLibrary(status)
      ? null
      : IconButton(
          tooltip: '查看此连接的模型库',
          icon: const Icon(Icons.list_alt_outlined),
          onPressed: _busy ? null : () => _openLibrary(snapshot, base, modelId),
        );

  Widget _routeTile(
    native.GatewayRouting routing,
    native.GatewayRoute route,
    native.GatewayPrimaryStatus templateStatus,
  ) {
    final selected = _sameVersion(route, routing.selectedRoute);
    final status = selected
        ? routing.primaryAvailability.selectedStatus
        : templateStatus;
    final problem = _primaryProblem(status);
    return ListTile(
      leading: Icon(selected ? Icons.check_circle_outline : Icons.hub_outlined),
      title: Text(route.name),
      subtitle: Text(
        '${_routeTargets(route)}${problem == null ? '' : '\n$problem'}',
      ),
      selected: selected,
      onTap:
          _busy || status != native.GatewayPrimaryStatus.available || selected
          ? null
          : () => _use(routing, route),
      trailing: PopupMenuButton<_EditAction>(
        enabled: !_busy,
        tooltip: '管理 ${route.name}',
        onSelected: (action) {
          if (!_isCurrent(routing) ||
              !routing.routes.any((current) => _sameVersion(current, route))) {
            return;
          }
          switch (action) {
            case _EditAction.edit:
              _edit(routing, route);
            case _EditAction.library:
              _openLibrary(routing, route.baseUrl, route.modelId);
            case _EditAction.remove:
              _remove(routing, route);
          }
        },
        itemBuilder: (_) => [
          if (routing.connections.isNotEmpty)
            const PopupMenuItem(value: _EditAction.edit, child: Text('编辑模板')),
          if (_canRecoverInLibrary(status))
            const PopupMenuItem(
              value: _EditAction.library,
              child: Text('查看此连接的模型库'),
            ),
          const PopupMenuItem(value: _EditAction.remove, child: Text('删除模板')),
        ],
      ),
    );
  }

  Widget _importedTile(
    native.GatewayRouting routing,
    native.GatewayImportedRoute imported,
  ) {
    final standby = imported.standby;
    final alternates = imported.groupAlternates ?? const [];
    final ready =
        imported.primary.available &&
        (standby?.available ?? true) &&
        alternates.every((target) => target.available);
    String describe(String role, native.GatewayImportedRouteTarget target) {
      final base = target.localBaseUrl;
      return '$role：${target.modelId}\n'
          '${base ?? '未找到匹配的本机网关'}'
          '${base != null && !target.available ? '\n模型不可用，请检查该网关的模型库' : ''}';
    }

    return ListTile(
      leading: const Icon(Icons.restore_outlined),
      title: Text(
        alternates.isEmpty
            ? '从备份带入：${imported.name}'
            : '从备份带入路由组：${imported.name}',
      ),
      subtitle: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(describe('首选', imported.primary)),
          if (standby != null) Text(describe('备用', standby)),
          for (final (index, target) in alternates.indexed)
            Text(describe('备用 ${index + 1}', target)),
          if ((standby != null || alternates.isNotEmpty) && ready)
            const Text('切换到备用前每次询问。'),
          TextButton(
            onPressed: _busy || !ready
                ? null
                : () {
                    if (!_isCurrent(routing)) return;
                    _apply(
                      () => widget.chat.applyImportedRoute(routing, imported),
                    );
                  },
            child: const Text('在本会话使用'),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final routing = _routing;
    final connection = routing?.defaultConnection;
    final active = routing?.selectedRoute;
    final routes = routing?.routes ?? const <native.GatewayRoute>[];
    final availability = routing?.primaryAvailability;
    final defaultProblem = _primaryProblem(availability?.defaultStatus);
    final selectedProblem = _primaryProblem(availability?.selectedStatus);
    return Scaffold(
      appBar: AppBar(
        title: const Text('会话路由'),
        actions: [
          IconButton(
            tooltip: '新建路由组',
            onPressed:
                _busy || routing == null || routing.connections.length < 2
                ? null
                : () => _edit(routing, null, true),
            icon: const Icon(Icons.account_tree_outlined),
          ),
          IconButton(
            tooltip: '新建路由方案',
            onPressed: _busy || routing == null || routing.connections.isEmpty
                ? null
                : () => _edit(routing),
            icon: const Icon(Icons.add),
          ),
        ],
      ),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 12),
          children: [
            if (_busy)
              const LinearProgressIndicator(semanticsLabel: '正在读取会话路由'),
            if (_error case final error?)
              ListTile(
                title: Semantics(liveRegion: true, child: Text(error)),
                trailing: routing == null
                    ? TextButton(
                        onPressed: _busy
                            ? null
                            : () {
                                _start();
                                _read();
                              },
                        child: const Text('重试'),
                      )
                    : null,
              ),
            if (routing != null) ...[
              ListTile(
                title: const Text('默认模型'),
                leading: Icon(
                  active == null
                      ? Icons.check_circle_outline
                      : Icons.hub_outlined,
                ),
                subtitle: Text(
                  connection == null
                      ? '尚未连接模型'
                      : '${connection.modelId}\n${connection.baseUrl}'
                            '${defaultProblem == null ? '' : '\n$defaultProblem'}',
                ),
                selected: active == null,
                onTap:
                    _busy ||
                        active == null ||
                        availability?.defaultStatus !=
                            native.GatewayPrimaryStatus.available
                    ? null
                    : () => _use(routing, null),
                trailing: connection == null
                    ? null
                    : _libraryButton(
                        routing,
                        availability?.defaultStatus,
                        connection.baseUrl,
                        connection.modelId,
                      ),
              ),
              if (active != null && !routes.any((r) => _sameVersion(r, active)))
                ListTile(
                  selected: true,
                  leading: const Icon(Icons.check_circle_outline),
                  title: Text(active.name),
                  subtitle: Text(
                    '${_routeTargets(active)}\n'
                    '当前会话保存的版本'
                    '${selectedProblem == null ? '' : '\n$selectedProblem'}',
                  ),
                  trailing: _libraryButton(
                    routing,
                    availability?.selectedStatus,
                    active.baseUrl,
                    active.modelId,
                  ),
                ),
              if (active != null &&
                  availability?.defaultStatus !=
                      native.GatewayPrimaryStatus.available)
                ListTile(
                  leading: const Icon(Icons.link_off),
                  title: const Text('取消本会话的路由'),
                  onTap: _busy ? null : () => _use(routing, null),
                ),
              if (routing.importedRoute case final imported?)
                _importedTile(routing, imported),
              const Divider(),
              for (final (index, route) in routes.indexed)
                _routeTile(
                  routing,
                  route,
                  routing.primaryAvailability.templateStatuses[index],
                ),
              if (routes.isEmpty) const ListTile(title: Text('暂无路由方案')),
            ],
          ],
        ),
      ),
    );
  }
}

class _RouteEditor extends StatefulWidget {
  const _RouteEditor({required this.snapshot, this.original});
  final native.GatewayRouting snapshot;
  final native.GatewayRoute? original;

  @override
  State<_RouteEditor> createState() => _RouteEditorState();
}

class _RouteEditorState extends State<_RouteEditor> {
  late final _name = TextEditingController(text: widget.original?.name);
  late native.GatewayConnection _primary = switch (widget.original) {
    final route? => native.GatewayConnection(
      baseUrl: route.baseUrl,
      modelId: route.modelId,
    ),
    null =>
      widget.snapshot.defaultConnection ?? widget.snapshot.connections.first,
  };
  late native.GatewayConnection? _standby =
      widget.original?.fallback?.connection;
  late bool _consent = widget.original?.fallback?.allowCrossConnection ?? false;
  bool _busy = false;
  String? _error;

  bool get _crossesDestination {
    final standby = _standby;
    return standby != null &&
        (standby.baseUrl != _primary.baseUrl ||
            standby.modelId.split('/').first !=
                _primary.modelId.split('/').first);
  }

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  Future<void> _choose({required bool standby}) async {
    final target = await Navigator.of(context).push<native.GatewayConnection>(
      MaterialPageRoute(
        builder: (_) => GatewayTargetPicker(
          title: standby ? '选择备用模型' : '选择首选模型',
          connections: widget.snapshot.connections,
          initialBase:
              (standby ? _standby : _primary)?.baseUrl ?? _primary.baseUrl,
          excluding: standby ? _primary : null,
        ),
      ),
    );
    if (!mounted ||
        target == null ||
        target == (standby ? _standby : _primary)) {
      return;
    }
    setState(() {
      if (standby) {
        _standby = target;
      } else {
        _primary = target;
        if (_standby == target) _standby = null;
      }
      _consent = false;
      _error = null;
    });
  }

  Future<void> _save() async {
    final standby = _standby;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await native.saveGatewayRoute(
        name: _name.text,
        baseUrl: _primary.baseUrl,
        modelId: _primary.modelId,
        original: widget.original,
        fallback: standby == null
            ? null
            : native.GatewayFallback(
                connection: standby,
                allowCrossConnection: _crossesDestination && _consent,
              ),
        connectionRevision: widget.snapshot.connectionRevision,
      );
      if (mounted && ModalRoute.of(context)?.isCurrent == true) {
        Navigator.of(context).pop(true);
      }
    } catch (error) {
      if (mounted) setState(() => _error = gatewayMessage(error));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final standby = _standby;
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.original == null ? '新建路由方案' : '编辑路由方案'),
      ),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            TextField(
              controller: _name,
              enabled: !_busy,
              maxLength: 60,
              onChanged: (_) => setState(() {}),
              decoration: const InputDecoration(labelText: '方案名称'),
            ),
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('首选模型'),
              subtitle: Text('${_primary.modelId}\n${_primary.baseUrl}'),
              trailing: const Icon(Icons.chevron_right),
              onTap: _busy ? null : () => _choose(standby: false),
            ),
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('备用模型（选填）'),
              subtitle: Text(
                standby == null
                    ? '不使用备用'
                    : '${standby.modelId}\n${standby.baseUrl}',
              ),
              trailing: standby == null
                  ? const Icon(Icons.add)
                  : IconButton(
                      tooltip: '移除备用目标',
                      onPressed: _busy
                          ? null
                          : () => setState(() {
                              _standby = null;
                              _consent = false;
                            }),
                      icon: const Icon(Icons.clear),
                    ),
              onTap: _busy ? null : () => _choose(standby: true),
            ),
            if (standby != null) ...[
              Text(
                _crossesDestination
                    ? '首选回复前返回 503 时才使用备用，只发送本轮问题。'
                    : '首选回复前返回 503 时可切换；限流（429）时须确认。备用只收到本轮问题。',
              ),
              if (_crossesDestination)
                CheckboxListTile(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('预先允许自动切换'),
                  subtitle: Text(_consent ? '只授权此方案的备用目标' : '切换前每次询问'),
                  value: _consent,
                  onChanged: _busy
                      ? null
                      : (value) => setState(() => _consent = value == true),
                ),
            ],
            if (_error case final error?)
              Semantics(liveRegion: true, child: Text(error)),
            const SizedBox(height: 16),
            FilledButton(
              onPressed: _busy || _name.text.trim().isEmpty ? null : _save,
              child: Text(_busy ? '正在保存…' : '保存模板'),
            ),
          ],
        ),
      ),
    );
  }
}

class GatewayTargetPicker extends StatefulWidget {
  const GatewayTargetPicker({
    super.key,
    required this.title,
    required this.connections,
    required this.initialBase,
    this.excluding,
  });

  final String title;
  final List<native.GatewayConnection> connections;
  final String initialBase;
  final native.GatewayConnection? excluding;

  @override
  State<GatewayTargetPicker> createState() => _GatewayTargetPickerState();
}

class _GatewayTargetPickerState extends State<GatewayTargetPicker> {
  late native.GatewayConnection _profile = widget.connections.firstWhere(
    (p) => p.baseUrl == widget.initialBase,
    orElse: () => widget.connections.first,
  );
  late Future<List<native.GatewayLibraryEntry>> _models = native.gatewayLibrary(
    baseUrl: _profile.baseUrl,
  );
  String _query = '';

  @override
  Widget build(BuildContext context) {
    final profile = _profile;
    final excluding = widget.excluding;
    return Scaffold(
      appBar: AppBar(title: Text(widget.title)),
      body: SafeArea(
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  if (widget.connections.length > 1)
                    DropdownButton<native.GatewayConnection>(
                      value: profile,
                      isExpanded: true,
                      onChanged: (chosen) {
                        if (chosen == null || chosen == _profile) return;
                        setState(() {
                          _profile = chosen;
                          _models = native.gatewayLibrary(
                            baseUrl: chosen.baseUrl,
                          );
                        });
                      },
                      items: [
                        for (final connection in widget.connections)
                          DropdownMenuItem(
                            value: connection,
                            child: Text(
                              connection.baseUrl,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ),
                      ],
                    )
                  else
                    Text(profile.baseUrl),
                  TextField(
                    onChanged: (value) => setState(() => _query = value),
                    decoration: const InputDecoration(
                      labelText: '搜索模型',
                      prefixIcon: Icon(Icons.search),
                    ),
                  ),
                ],
              ),
            ),
            Expanded(
              child: FutureBuilder(
                future: _models,
                builder: (context, snapshot) {
                  if (snapshot.connectionState != ConnectionState.done) {
                    return const Center(
                      child: CircularProgressIndicator(
                        semanticsLabel: '正在读取模型库',
                      ),
                    );
                  }
                  if (snapshot.hasError) {
                    return Center(
                      child: TextButton(
                        onPressed: () => setState(
                          () => _models = native.gatewayLibrary(
                            baseUrl: profile.baseUrl,
                          ),
                        ),
                        child: const Text('读取失败，重新读取'),
                      ),
                    );
                  }
                  final matching = snapshot.requireData
                      .where(
                        (model) =>
                            model.enabled &&
                            matchesModel(model, _query) &&
                            (excluding == null ||
                                model.listed &&
                                    (excluding.baseUrl != profile.baseUrl ||
                                        excluding.modelId != model.id)),
                      )
                      .toList();
                  final models = [
                    ...matching.where((model) => model.favorite),
                    ...matching.where((model) => !model.favorite),
                  ];
                  if (models.isEmpty) {
                    return const Center(child: Text('没有符合条件的模型。'));
                  }
                  return ListView.builder(
                    itemCount: models.length,
                    keyboardDismissBehavior:
                        ScrollViewKeyboardDismissBehavior.onDrag,
                    itemBuilder: (context, index) {
                      final model = models[index];
                      return ListTile(
                        leading: model.favorite
                            ? const Icon(Icons.star, semanticLabel: '常用')
                            : null,
                        title: Text(model.name),
                        subtitle: model.name == model.id
                            ? null
                            : Text(model.id),
                        onTap: () => Navigator.pop(
                          context,
                          native.GatewayConnection(
                            baseUrl: profile.baseUrl,
                            modelId: model.id,
                          ),
                        ),
                      );
                    },
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}
