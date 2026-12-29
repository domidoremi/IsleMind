import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/rust_error_code.dart';
import 'package:rsfl/src/rust/api/gateway.dart' as native;

import 'chat_controller.dart';
import 'chat_gateway.dart' show matchesModel;

class ModelSelectionPage extends StatefulWidget {
  const ModelSelectionPage({super.key, required this.chat, required this.base});

  final ChatController chat;
  final String base;

  @override
  State<ModelSelectionPage> createState() => _ModelSelectionPageState();
}

class _ModelSelectionPageState extends State<ModelSelectionPage> {
  late var _snapshot = _load();
  Set<String> _selected = {};
  String _query = '';
  String? _error;
  bool _saving = false;
  bool _needsReload = false;

  Future<native.GatewayModelSelection> _load() async {
    final snapshot = await native.gatewayModelSelection(baseUrl: widget.base);
    _selected = {
      for (final model in snapshot.models)
        if (model.enabled) model.id,
    };
    return snapshot;
  }

  void _reload() => setState(() {
    _error = null;
    _query = '';
    _needsReload = false;
    _snapshot = _load();
  });

  Future<void> _save(native.GatewayModelSelection snapshot) async {
    if (_saving || _needsReload) return;
    FocusScope.of(context).unfocus();
    setState(() {
      _error = null;
      _saving = true;
    });
    try {
      await widget.chat.changeLibrary(
        () => native.saveGatewayModelSelection(
          baseUrl: widget.base,
          connectionRevision: snapshot.connectionRevision,
          enabledModelIds: _selected.toList(),
        ),
      );
      if (!mounted) return;
      Navigator.of(context).pop(true);
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _needsReload = switch (rustErrorCode(error)) {
          'model_selection_stale' || 'binding' || 'model' => true,
          _ => false,
        };
        _error = _needsReload ? '连接或模型列表已变更。重新读取后再选择。' : gatewayMessage(error);
      });
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) => PopScope<bool>(
    canPop: !_saving,
    child: Scaffold(
      appBar: AppBar(title: const Text('选择可用模型')),
      body: SafeArea(
        child: FutureBuilder(
          future: _snapshot,
          builder: (context, result) {
            if (result.connectionState != ConnectionState.done) {
              return const Center(child: CircularProgressIndicator());
            }
            if (!result.hasData) {
              return ListTile(
                title: const Text('无法读取此连接的模型'),
                trailing: TextButton(
                  onPressed: _reload,
                  child: const Text('重试'),
                ),
              );
            }
            return _editor(result.requireData);
          },
        ),
      ),
    ),
  );

  Widget _editor(native.GatewayModelSelection snapshot) {
    final models = snapshot.models;
    final visible = models
        .where((model) => matchesModel(model, _query))
        .toList();
    final allChecked = visible.every((model) => _selected.contains(model.id));
    final someChecked = visible.any((model) => _selected.contains(model.id));
    final editable = !_saving && !_needsReload;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Expanded(
          child: CustomScrollView(
            keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
            slivers: [
              SliverToBoxAdapter(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    ListTile(
                      title: Text(widget.base),
                      subtitle: Text(
                        snapshot.explicit ? '新模型默认停用' : '保存后，新模型默认停用',
                      ),
                    ),
                    if (_error case final message?)
                      ListTile(
                        title: Semantics(
                          liveRegion: true,
                          child: Text(message),
                        ),
                        trailing: _needsReload
                            ? TextButton(
                                onPressed: _reload,
                                child: const Text('重新读取'),
                              )
                            : null,
                      ),
                    if (models.isNotEmpty) ...[
                      Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 16),
                        child: TextField(
                          enabled: editable,
                          onChanged: (text) => setState(() => _query = text),
                          decoration: const InputDecoration(
                            labelText: '搜索模型',
                            prefixIcon: Icon(Icons.search),
                          ),
                        ),
                      ),
                      if (visible.isNotEmpty)
                        CheckboxListTile(
                          title: const Text('全选当前结果'),
                          value: allChecked
                              ? true
                              : someChecked
                              ? null
                              : false,
                          tristate: true,
                          onChanged: editable
                              ? (_) => setState(() {
                                  final ids = visible.map((model) => model.id);
                                  if (allChecked) {
                                    _selected.removeAll(ids);
                                  } else {
                                    _selected.addAll(ids);
                                  }
                                })
                              : null,
                        ),
                    ],
                    if (visible.isEmpty)
                      ListTile(
                        title: Text(models.isEmpty ? '此连接没有模型' : '没有匹配的模型'),
                      ),
                  ],
                ),
              ),
              SliverList.builder(
                itemCount: visible.length,
                itemBuilder: (context, index) {
                  final model = visible[index];
                  return CheckboxListTile(
                    key: ValueKey(model.id),
                    title: Text(model.name),
                    subtitle: Text(
                      model.listed ? model.id : '${model.id}\n手动补录',
                    ),
                    value: _selected.contains(model.id),
                    onChanged: editable
                        ? (checked) => setState(() {
                            if (checked == true) {
                              _selected.add(model.id);
                            } else {
                              _selected.remove(model.id);
                            }
                          })
                        : null,
                  );
                },
              ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.all(12),
          child: FilledButton(
            onPressed: editable && models.isNotEmpty
                ? () => _save(snapshot)
                : null,
            child: Text(_saving ? '正在保存…' : '保存（已选 ${_selected.length} 个）'),
          ),
        ),
      ],
    );
  }
}
