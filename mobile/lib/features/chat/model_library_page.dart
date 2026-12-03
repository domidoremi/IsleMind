import 'package:material_ui/material_ui.dart';
import 'package:rsfl/src/rust/api/gateway.dart' as native;

import 'chat_controller.dart';
import 'chat_gateway.dart' show matchesModel;
import 'model_selection_page.dart';

/// A local model list. Looking at it never probes a model or reads a key.
class ModelLibraryPage extends StatefulWidget {
  const ModelLibraryPage({
    super.key,
    required this.chat,
    required this.base,
    this.initialModelId,
    this.retainMissingBase = false,
  });
  final ChatController chat;
  final String base;
  final String? initialModelId;
  final bool retainMissingBase;

  @override
  State<ModelLibraryPage> createState() => _ModelLibraryPageState();
}

enum _ModelAction { check, toggle, remove }

enum _ModelFamily {
  all('全部'),
  workBuddy('WorkBuddy', 'workbuddy/'),
  workBuddyAi('WorkBuddy AI', 'workbuddy-ai/');

  const _ModelFamily(this.label, [this.prefix = '']);
  final String label;
  final String prefix;

  bool includes(native.GatewayLibraryEntry model) =>
      model.id.startsWith(prefix);
}

class _ModelLibraryPageState extends State<ModelLibraryPage> {
  late String _base = widget.base;
  late final _search = TextEditingController(text: widget.initialModelId);
  List<native.GatewayConnection> _profiles = const [];
  List<native.GatewayLibraryEntry>? _models;
  _ModelFamily _family = _ModelFamily.all;
  bool _favoritesOnly = false;
  bool _verifiedToolsOnly = false;
  String get _query => _search.text;
  String? _error;
  bool _busy = true;
  bool _retryDirectory = false;
  bool get _connected => _profiles.any((profile) => profile.baseUrl == _base);

  @override
  void initState() {
    super.initState();
    _loadProfiles();
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  Future<void> _loadProfiles() async {
    try {
      _profiles = await native.gatewayConnections();
      if (!mounted) return;
      if (!_connected &&
          (widget.retainMissingBase || widget.initialModelId != null)) {
        setState(() {
          _models = null;
          _error = '网关未连接：$_base';
          _retryDirectory = false;
          _busy = false;
        });
        return;
      }
      if (!_connected && _profiles.isNotEmpty) _base = _profiles.first.baseUrl;
      await _read();
    } catch (error) {
      if (mounted) {
        setState(() {
          _error = gatewayMessage(error);
          _busy = false;
        });
      }
    }
  }

  Future<void> _read({
    Future<void> Function()? update,
    bool fromGateway = false,
  }) async {
    try {
      if (update != null) await update();
      final models = await native.gatewayLibrary(baseUrl: _base);
      if (mounted) setState(() => _models = models);
    } catch (error) {
      if (mounted) {
        setState(() {
          _error = gatewayMessage(error);
          _retryDirectory = fromGateway;
        });
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _refresh() {
    setState(() {
      _busy = true;
      _error = null;
    });
    _loadProfiles();
  }

  Future<void> _refreshDirectory() async {
    if (_busy || !_connected) return;
    final route = ModalRoute.of(context);
    setState(() {
      _busy = true;
      _error = null;
    });
    await _read(
      fromGateway: true,
      update: () => widget.chat.refreshLibrary(
        _base,
        stillViewing: () => mounted && route?.isCurrent == true,
      ),
    );
  }

  Future<void> _chooseAvailability() async {
    if (_busy || !_connected) return;
    final changed = await Navigator.of(context).push<bool>(
      MaterialPageRoute(
        builder: (_) => ModelSelectionPage(chat: widget.chat, base: _base),
      ),
    );
    if (mounted && changed == true) {
      setState(() {
        _busy = true;
        _error = null;
      });
      await _read();
    }
  }

  Future<void> _edit([native.GatewayLibraryEntry? original]) async {
    final base = _base;
    final draft = await showDialog<({String id, String name})>(
      context: context,
      builder: (context) => _ModelEntryDialog(original: original),
    );
    if (draft == null || !mounted || _busy || base != _base) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    await _read(
      update: original != null
          ? () => native.renameGatewayLibraryModel(
              baseUrl: base,
              modelId: original.id,
              name: draft.name,
            )
          : () => widget.chat.changeLibrary(
              () => native.saveGatewayLibraryModel(
                baseUrl: base,
                modelId: draft.id,
                name: draft.name,
              ),
            ),
    );
  }

  Future<void> _remove(native.GatewayLibraryEntry entry) async {
    final remove = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        scrollable: true,
        title: Text(entry.listed ? '移除手动补录？' : '移除并停用模型？'),
        content: Text(
          entry.listed
              ? '该模型仍会显示在网关目录；目录下架后不能继续使用。'
              : '使用这个模型的连接和路由需要改选模型。重新添加或发现该模型后，可以手动启用。',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('移除'),
          ),
        ],
      ),
    );
    if (remove != true || !mounted || _busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    await _read(
      update: () => widget.chat.changeLibrary(
        () =>
            native.deleteGatewayLibraryModel(baseUrl: _base, modelId: entry.id),
      ),
    );
  }

  Future<void> _toggle(native.GatewayLibraryEntry entry) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    await _read(
      update: () => widget.chat.changeLibrary(
        () => native.setGatewayModelEnabled(
          baseUrl: _base,
          modelId: entry.id,
          enabled: !entry.enabled,
        ),
      ),
    );
  }

  Future<void> _toggleFavorite(native.GatewayLibraryEntry entry) async {
    if (_busy || !_connected) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    await _read(
      update: () => native.setGatewayModelFavorite(
        baseUrl: _base,
        modelId: entry.id,
        favorite: !entry.favorite,
      ),
    );
  }

  Future<void> _check(native.GatewayLibraryEntry entry) async {
    final route = ModalRoute.of(context);
    final base = _base;
    final confirm = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('测试模型连接'),
        scrollable: true,
        content: Text('向 ${entry.id} 发送一条固定测试消息。\n$base'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('发送测试'),
          ),
        ],
      ),
    );
    if (confirm != true || !mounted || _busy || base != _base) return;
    setState(() {
      _busy = true;
      _error = null;
      _retryDirectory = false;
    });
    await _read(
      update: () async {
        try {
          await widget.chat.checkModel(
            base,
            entry.id,
            stillViewing: () => mounted && route?.isCurrent == true,
          );
        } catch (error) {
          if (mounted) setState(() => _error = gatewayMessage(error));
        }
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final query = _query;
    final locating = query == widget.initialModelId;
    final familyModels = _models?.where(_family.includes).toList();
    final results = familyModels
        ?.where(
          (m) =>
              (!_favoritesOnly || m.favorite) &&
              (!_verifiedToolsOnly || m.nativeToolsChecked == true) &&
              (locating ? m.id == query : matchesModel(m, query)),
        )
        .toList();
    final listed = familyModels?.where((m) => m.listed).length ?? 0;
    final unlisted = (familyModels?.length ?? 0) - listed;
    return Scaffold(
      appBar: AppBar(
        title: const Text('模型库'),
        actions: [
          if (_connected)
            IconButton(
              tooltip: '刷新网关目录',
              onPressed: _busy ? null : _refreshDirectory,
              icon: const Icon(Icons.refresh),
            ),
          IconButton(
            tooltip: '手动补录模型',
            onPressed: _busy || !_connected ? null : _edit,
            icon: const Icon(Icons.add),
          ),
        ],
      ),
      body: SafeArea(
        child: CustomScrollView(
          keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
          slivers: [
            SliverToBoxAdapter(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  if (_busy)
                    const LinearProgressIndicator(semanticsLabel: '正在读取模型库'),
                  if (_profiles.length > 1 ||
                      (!_connected && _profiles.isNotEmpty))
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 16),
                      child: DropdownButton<String>(
                        value: _connected ? _base : null,
                        hint: const Text('选择已连接的网关'),
                        isExpanded: true,
                        onChanged: _busy ? null : _changeBase,
                        items: [
                          for (final profile in _profiles)
                            DropdownMenuItem(
                              value: profile.baseUrl,
                              child: Text(
                                profile.baseUrl,
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                        ],
                      ),
                    ),
                  if (_error case final error?)
                    ListTile(
                      title: Semantics(liveRegion: true, child: Text(error)),
                      trailing: TextButton(
                        onPressed: _busy
                            ? null
                            : _retryDirectory
                            ? _refreshDirectory
                            : _refresh,
                        child: Text(_retryDirectory ? '重试刷新' : '重新读取'),
                      ),
                    ),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
                    child: TextField(
                      controller: _search,
                      onChanged: (_) => setState(() {}),
                      decoration: const InputDecoration(
                        labelText: '搜索模型',
                        prefixIcon: Icon(Icons.search),
                      ),
                    ),
                  ),
                  if (familyModels != null)
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 16),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Wrap(
                            spacing: 8,
                            children: [
                              for (final family in _ModelFamily.values)
                                ChoiceChip(
                                  label: Text(family.label),
                                  selected: _family == family,
                                  onSelected: (selected) {
                                    if (selected) {
                                      setState(() => _family = family);
                                    }
                                  },
                                ),
                              FilterChip(
                                label: const Text('常用'),
                                selected: _favoritesOnly,
                                onSelected: (selected) =>
                                    setState(() => _favoritesOnly = selected),
                              ),
                              FilterChip(
                                label: const Text('资料问答验证成功'),
                                selected: _verifiedToolsOnly,
                                onSelected: (selected) => setState(
                                  () => _verifiedToolsOnly = selected,
                                ),
                              ),
                            ],
                          ),
                          const SizedBox(height: 4),
                          Text(
                            '网关目录 $listed 个${unlisted > 0 ? ' · 手动补录 $unlisted 个' : ''}',
                            style: Theme.of(context).textTheme.bodySmall,
                          ),
                        ],
                      ),
                    ),
                  if (_connected && (_models?.isNotEmpty ?? false))
                    ListTile(
                      leading: const Icon(Icons.checklist),
                      title: const Text('选择可用模型'),
                      trailing: const Icon(Icons.chevron_right),
                      onTap: _busy ? null : _chooseAvailability,
                    ),
                ],
              ),
            ),
            if (results != null && results.isEmpty)
              SliverToBoxAdapter(
                child: Padding(
                  padding: const EdgeInsets.all(24),
                  child: Column(
                    children: [
                      Text(
                        _verifiedToolsOnly
                            ? '没有符合当前筛选且通过资料问答验证的模型'
                            : _favoritesOnly
                            ? '没有匹配的常用模型'
                            : !_connected
                            ? '请先在模型连接中保存网关'
                            : _family == _ModelFamily.all &&
                                  _query.trim().isEmpty
                            ? '此网关尚无已保存的模型'
                            : '没有匹配的模型',
                        textAlign: TextAlign.center,
                      ),
                      if (_verifiedToolsOnly)
                        TextButton(
                          onPressed: () =>
                              setState(() => _verifiedToolsOnly = false),
                          child: const Text('取消资料问答筛选'),
                        ),
                    ],
                  ),
                ),
              )
            else if (results != null)
              SliverList.builder(
                itemCount: results.length,
                itemBuilder: (_, index) => _modelTile(results[index]),
              ),
          ],
        ),
      ),
    );
  }

  void _changeBase(String? next) {
    if (next == null || next == _base) return;
    setState(() {
      _base = next;
      _models = null;
      _busy = true;
      _error = null;
    });
    _read();
  }

  Widget _modelTile(native.GatewayLibraryEntry model) => ListTile(
    leading: IconButton(
      tooltip: '${model.favorite ? '取消常用' : '设为常用'}：${model.name}',
      isSelected: model.favorite,
      icon: const Icon(Icons.star_outline),
      selectedIcon: const Icon(Icons.star),
      onPressed: _busy || !_connected ? null : () => _toggleFavorite(model),
    ),
    title: Text(model.name),
    subtitle: Text(
      [
        model.id,
        model.listed ? '网关目录' : '手动记录 · 网关未列出',
        if (!model.enabled) '已停用',
        if (model.nativeToolsChecked == true)
          '资料问答：已成功'
        else
          switch (model.nativeToolsAdvertised) {
            true => '网关声明支持工具 · 资料问答未验证',
            false => '网关声明不支持工具 · 资料问答未验证',
            null => '资料问答：未验证',
          },
        if (model.checkPassed case final passed?)
          passed ? '聊天测试：已响应' : '聊天测试：未通过',
      ].join('\n'),
    ),
    onTap: _busy ? null : () => _edit(model),
    trailing: PopupMenuButton<_ModelAction>(
      tooltip: '管理 ${model.name}',
      enabled: !_busy,
      onSelected: (action) {
        switch (action) {
          case _ModelAction.check:
            _check(model);
          case _ModelAction.toggle:
            _toggle(model);
          case _ModelAction.remove:
            _remove(model);
        }
      },
      itemBuilder: (_) => [
        if (_connected && model.enabled)
          const PopupMenuItem(value: _ModelAction.check, child: Text('测试连接')),
        PopupMenuItem(
          value: _ModelAction.toggle,
          child: Text(model.enabled ? '停用模型' : '启用模型'),
        ),
        if (model.manual)
          const PopupMenuItem(
            value: _ModelAction.remove,
            child: Text('移除手动记录'),
          ),
      ],
    ),
  );
}

class _ModelEntryDialog extends StatefulWidget {
  const _ModelEntryDialog({this.original});
  final native.GatewayLibraryEntry? original;

  @override
  State<_ModelEntryDialog> createState() => _ModelEntryDialogState();
}

class _ModelEntryDialogState extends State<_ModelEntryDialog> {
  late final _id = TextEditingController(text: widget.original?.id);
  late final _name = TextEditingController(text: widget.original?.name);

  @override
  void dispose() {
    _id.dispose();
    _name.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text(widget.original == null ? '手动补录模型' : '编辑模型名称'),
    scrollable: true,
    content: Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        TextField(
          controller: _id,
          readOnly: widget.original != null,
          autocorrect: false,
          enableSuggestions: false,
          onChanged: (_) => setState(() {}),
          decoration: const InputDecoration(labelText: '完整模型 ID'),
        ),
        const SizedBox(height: 12),
        TextField(
          controller: _name,
          maxLength: 80,
          decoration: const InputDecoration(labelText: '显示名称（选填）'),
        ),
      ],
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('取消'),
      ),
      FilledButton(
        onPressed: _id.text.trim().isEmpty
            ? null
            : () => Navigator.pop(context, (
                id: _id.text.trim(),
                name: _name.text.trim(),
              )),
        child: const Text('保存'),
      ),
    ],
  );
}
