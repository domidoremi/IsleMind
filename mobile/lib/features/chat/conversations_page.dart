import 'package:material_ui/material_ui.dart';
import 'package:rsfl/src/rust/api/chat.dart' show ConversationSummary;

import 'chat_controller.dart';
import 'conversation_backup_page.dart';
import 'rename_conversation_dialog.dart';

class ConversationsPage extends StatefulWidget {
  const ConversationsPage({super.key, required this.chat});

  final ChatController chat;

  @override
  State<ConversationsPage> createState() => _ConversationsPageState();
}

class _ConversationsPageState extends State<ConversationsPage> {
  late Future<List<ConversationSummary>> _rows;
  bool _changing = false;
  bool _searching = false;
  final _search = TextEditingController();
  String? _error;

  void _closeSearch() {
    _search.clear();
    setState(() => _searching = false);
  }

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  Future<void> _rename(ConversationSummary row) async {
    if (_changing || !widget.chat.canSwitch) return;
    final title = await showDialog<String>(
      context: context,
      builder: (_) => RenameConversationDialog(original: row.title),
    );
    if (!mounted ||
        title == null ||
        ModalRoute.of(context)?.isCurrent != true) {
      return;
    }
    setState(() {
      _changing = true;
      _error = null;
    });
    try {
      await widget.chat.renameConversation(row, title);
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(const SnackBar(content: Text('会话名称已保存。')));
      }
    } catch (_) {
      if (mounted) {
        _error = '未能确认改名，已重新读取列表。请核对现在的名称再修改。';
      }
    } finally {
      if (mounted) {
        setState(() {
          _changing = false;
          _rows = widget.chat.listConversations();
        });
      }
    }
  }

  Future<void> _openBackup() async {
    if (_changing || !widget.chat.canSwitch) return;
    final count = await Navigator.of(context).push<int>(
      MaterialPageRoute(builder: (_) => const ConversationBackupPage()),
    );
    if (!mounted) return;
    // Refresh local rows, including after an unconfirmed import. Do not select one.
    setState(() {
      _rows = widget.chat.listConversations();
    });
    if (count != null) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text('已导入 $count 个会话副本。')));
    }
  }

  @override
  void initState() {
    super.initState();
    // Read once on entry, not on rebuilds and never as part of app startup.
    _rows = widget.chat.listConversations();
  }

  Future<void> _choose(String? id) async {
    final chat = widget.chat;
    if (_changing || !chat.canSwitch) return;
    if (id != null && id == chat.conversationId) {
      Navigator.pop(context);
      return;
    }
    setState(() {
      _changing = true;
      _error = null;
    });
    final previous = chat.conversationId;
    try {
      if (id == null) {
        await chat.newConversation();
      } else {
        await chat.switchConversation(id);
      }
      if (!mounted) return;
      final selected = chat.conversationId;
      if (selected == null ||
          (id == null ? selected == previous : selected != id)) {
        throw StateError('Selection not confirmed');
      }
      if (ModalRoute.of(context)?.isCurrent == true) Navigator.pop(context);
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = chat.error ?? '未能确认当前会话，请检查列表后再操作。';
        _rows = chat.listConversations(); // Read back; never replay the change.
      });
    } finally {
      if (mounted) setState(() => _changing = false);
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: widget.chat,
    builder: (context, _) => Scaffold(
      appBar: AppBar(
        leading: _searching
            ? IconButton(
                tooltip: '结束搜索',
                onPressed: _closeSearch,
                icon: const Icon(Icons.arrow_back),
              )
            : null,
        title: _searching
            ? TextField(
                key: const Key('conversation-search-input'),
                controller: _search,
                autofocus: true,
                onChanged: (_) => setState(() {}),
                textInputAction: TextInputAction.search,
                decoration: const InputDecoration(hintText: '按会话名称查找'),
              )
            : const Text('会话列表'),
        actions: _searching
            ? [
                if (_search.text.isNotEmpty)
                  IconButton(
                    tooltip: '清除搜索',
                    onPressed: () => setState(_search.clear),
                    icon: const Icon(Icons.clear),
                  ),
              ]
            : [
                IconButton(
                  key: const Key('conversation-search'),
                  tooltip: '查找会话',
                  icon: const Icon(Icons.search),
                  onPressed: !_changing
                      ? () => setState(() => _searching = true)
                      : null,
                ),
                IconButton(
                  key: const Key('conversation-backup'),
                  tooltip: '备份与恢复',
                  icon: const Icon(Icons.settings_backup_restore_outlined),
                  onPressed: !_changing && widget.chat.canSwitch
                      ? _openBackup
                      : null,
                ),
                TextButton.icon(
                  key: const Key('conversation-new'),
                  onPressed: !_changing && widget.chat.canSwitch
                      ? () => _choose(null)
                      : null,
                  icon: const Icon(Icons.add),
                  label: const Text('新建会话'),
                ),
              ],
      ),
      body: SafeArea(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 760),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (_error case final String message)
                  Semantics(
                    liveRegion: true,
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: Text(message),
                    ),
                  ),
                Expanded(
                  child: FutureBuilder(
                    future: _rows,
                    builder: (context, snapshot) {
                      if (snapshot.connectionState != ConnectionState.done) {
                        return const Center(
                          child: CircularProgressIndicator(
                            semanticsLabel: '正在读取会话列表',
                          ),
                        );
                      }
                      if (snapshot.hasError || !snapshot.hasData) {
                        return Center(
                          child: SingleChildScrollView(
                            child: Column(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                const Text('暂时读不到本机的会话列表。'),
                                TextButton(
                                  onPressed: () => setState(() {
                                    _rows = widget.chat.listConversations();
                                  }),
                                  child: const Text('重新读取'),
                                ),
                              ],
                            ),
                          ),
                        );
                      }
                      final all = snapshot.requireData;
                      final query = _search.text.trim().toLowerCase();
                      final rows = query.isEmpty
                          ? all
                          : all
                                .where(
                                  (r) => r.title.toLowerCase().contains(query),
                                )
                                .toList(growable: false);
                      if (rows.isEmpty) {
                        if (query.isNotEmpty) {
                          return const Center(child: Text('没有匹配的会话，请换一个名称查找。'));
                        }
                        return const Center(child: Text('还没有会话。点「新建会话」开始。'));
                      }
                      return ListView.builder(
                        key: const Key('conversation-list'),
                        itemCount: rows.length,
                        itemBuilder: (context, index) {
                          final row = rows[index];
                          final selected = row.id == widget.chat.conversationId;
                          return ListTile(
                            key: ValueKey('conversation-${row.id}'),
                            title: Text(
                              row.title.trim().isEmpty ? '未命名会话' : row.title,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                            ),
                            selected: selected,
                            enabled: !_changing && widget.chat.canSwitch,
                            leading: selected
                                ? const Icon(Icons.check, semanticLabel: '当前会话')
                                : null,
                            trailing: PopupMenuButton<String>(
                              tooltip: '会话操作',
                              key: ValueKey('manage-${row.id}'),
                              enabled: !_changing && widget.chat.canSwitch,
                              itemBuilder: (_) => const [
                                PopupMenuItem(
                                  value: 'rename',
                                  child: Text('重命名'),
                                ),
                              ],
                              onSelected: (_) => _rename(row),
                            ),
                            onTap: () => _choose(row.id),
                          );
                        },
                      );
                    },
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    ),
  );
}
