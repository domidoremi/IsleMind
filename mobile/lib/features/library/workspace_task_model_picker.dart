import 'package:material_ui/material_ui.dart';
import 'package:rsfl/src/rust/api/gateway.dart';

import '../chat/chat_gateway.dart' show matchesModel;

class WorkspaceTaskModelPicker extends StatefulWidget {
  const WorkspaceTaskModelPicker({
    super.key,
    required this.connections,
    required this.initialBase,
  });

  final List<GatewayConnection> connections;
  final String initialBase;

  @override
  State<WorkspaceTaskModelPicker> createState() =>
      _WorkspaceTaskModelPickerState();
}

class _WorkspaceTaskModelPickerState extends State<WorkspaceTaskModelPicker> {
  late GatewayConnection _connection = widget.connections.firstWhere(
    (profile) => profile.baseUrl == widget.initialBase,
    orElse: () => widget.connections.first,
  );
  late Future<List<GatewayLibraryEntry>> _models = _load();
  bool _verifiedOnly = false;
  String _query = '';

  Future<List<GatewayLibraryEntry>> _load() =>
      gatewayLibrary(baseUrl: _connection.baseUrl);

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('选择任务模型')),
    body: SafeArea(
      child: CustomScrollView(
        keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
        slivers: [
          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 4),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  if (widget.connections.length > 1)
                    DropdownButton<GatewayConnection>(
                      value: _connection,
                      isExpanded: true,
                      onChanged: (connection) {
                        if (connection == null || connection == _connection) {
                          return;
                        }
                        setState(() {
                          _connection = connection;
                          _models = _load();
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
                    Text(_connection.baseUrl),
                  TextField(
                    onChanged: (value) => setState(() => _query = value),
                    decoration: const InputDecoration(
                      labelText: '搜索模型',
                      prefixIcon: Icon(Icons.search),
                    ),
                  ),
                  FilterChip(
                    label: const Text('仅显示已验证'),
                    selected: _verifiedOnly,
                    onSelected: (value) =>
                        setState(() => _verifiedOnly = value),
                  ),
                ],
              ),
            ),
          ),
          FutureBuilder(
            future: _models,
            builder: (context, snapshot) {
              if (snapshot.connectionState != ConnectionState.done) {
                return const SliverToBoxAdapter(
                  child: LinearProgressIndicator(semanticsLabel: '正在读取模型库'),
                );
              }
              if (snapshot.hasError) {
                return SliverToBoxAdapter(
                  child: Center(
                    child: TextButton(
                      onPressed: () => setState(() {
                        _models = _load();
                      }),
                      child: const Text('读取失败，重新读取'),
                    ),
                  ),
                );
              }
              final groups = List.generate(4, (_) => <GatewayLibraryEntry>[]);
              for (final entry in snapshot.requireData) {
                final verified = entry.nativeToolsChecked == true;
                if (entry.enabled &&
                    (!_verifiedOnly || verified) &&
                    matchesModel(entry, _query)) {
                  final priority =
                      (verified ? 0 : 2) + (entry.favorite ? 0 : 1);
                  groups[priority].add(entry);
                }
              }
              final entries = [for (final group in groups) ...group];
              if (entries.isEmpty) {
                return SliverToBoxAdapter(
                  child: ListTile(
                    title: Text(_verifiedOnly ? '没有符合条件的已验证模型。' : '没有符合条件的模型。'),
                  ),
                );
              }
              final base = _connection.baseUrl;
              return SliverList.builder(
                itemCount: entries.length,
                itemBuilder: (context, index) {
                  final entry = entries[index];
                  return ListTile(
                    leading: entry.favorite
                        ? const Icon(Icons.star, semanticLabel: '常用')
                        : null,
                    title: Text(entry.name),
                    subtitle: Text(
                      [
                        if (entry.name != entry.id) entry.id,
                        if (!entry.listed) '手动补录',
                        if (entry.nativeToolsChecked == true)
                          '资料问答已验证'
                        else if (entry.nativeToolsAdvertised == true)
                          '网关声明支持工具 · 资料问答未验证'
                        else
                          '资料问答未验证',
                      ].join('\n'),
                    ),
                    onTap: () => Navigator.pop(
                      context,
                      GatewayConnection(baseUrl: base, modelId: entry.id),
                    ),
                  );
                },
              );
            },
          ),
        ],
      ),
    ),
  );
}
