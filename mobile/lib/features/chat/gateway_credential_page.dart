import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/gateway_credentials.dart';

import 'chat_controller.dart';

class GatewayCredentialPage extends StatefulWidget {
  const GatewayCredentialPage({
    super.key,
    required this.chat,
    required this.base,
  });

  final ChatController chat;
  final String base;

  @override
  State<GatewayCredentialPage> createState() => _GatewayCredentialPageState();
}

class _GatewayCredentialPageState extends State<GatewayCredentialPage> {
  GatewayCredentialSettings? _settings;
  String? _error;
  bool _working = true;

  @override
  void initState() {
    super.initState();
    _reload();
  }

  Future<void> _reload([Future<void> Function()? change]) async {
    try {
      await change?.call();
      final next = await widget.chat.credentialSettings(widget.base);
      if (mounted) setState(() => _settings = next.registered ? next : null);
    } catch (error) {
      if (mounted) setState(() => _error = gatewayMessage(error));
    } finally {
      if (mounted) setState(() => _working = false);
    }
  }

  Future<void> _change([Future<void> Function()? action]) async {
    if (!mounted || _working || ModalRoute.of(context)?.isCurrent != true) {
      return;
    }
    setState(() {
      _working = true;
      _error = null;
    });
    await _reload(action);
  }

  Future<void> _add(GatewayCredentialSettings settings) async {
    final entry = await showDialog<({String label, String key})>(
      context: context,
      builder: (_) => const _NewCredentialDialog(),
    );
    if (entry == null) return;
    await _change(
      () => widget.chat.addCredential(
        widget.base,
        entry.label,
        entry.key,
        settings.revision,
      ),
    );
  }

  Future<void> _choose(
    GatewayCredentialSettings settings,
    GatewayCredentialSlot slot,
    _KeyAction action,
  ) async {
    if (action == _KeyAction.activate) {
      final route = ModalRoute.of(context);
      await _change(() async {
        final preview = await widget.chat.previewCredentialSwitch(
          widget.base,
          slot.id,
          settings.revision,
          stillViewing: () => mounted && route?.isCurrent == true,
        );
        try {
          if (!mounted || route?.isCurrent != true) return;
          final model = await Navigator.of(context).push<String>(
            MaterialPageRoute(
              builder: (_) => _CredentialSwitchPage(
                label: slot.label,
                base: widget.base,
                preview: preview,
              ),
            ),
          );
          if (model != null && mounted && route?.isCurrent == true) {
            await widget.chat.commitCredentialSwitch(preview.ticket, model);
          }
        } finally {
          await widget.chat.discardCredentialSwitch(preview.ticket);
        }
      });
      return;
    }
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: Text('移除「${slot.label}」？'),
        scrollable: true,
        content: const Text('密钥将从此设备移除。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialog),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(dialog, true),
            child: const Text('移除'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    await _change(
      () =>
          widget.chat.removeCredential(widget.base, slot.id, settings.revision),
    );
  }

  @override
  Widget build(BuildContext context) {
    final settings = _settings;
    final theme = Theme.of(context);
    return PopScope(
      canPop: !_working,
      child: Scaffold(
        appBar: AppBar(title: const Text('本机密钥')),
        body: SafeArea(
          child: Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 640),
              child: ListView(
                padding: const EdgeInsets.fromLTRB(20, 12, 20, 24),
                children: [
                  Text(widget.base, style: theme.textTheme.bodyMedium),
                  const SizedBox(height: 16),
                  if (_working)
                    const LinearProgressIndicator(semanticsLabel: '正在处理密钥'),
                  if (_error case final error?) ...[
                    Semantics(
                      liveRegion: true,
                      child: Text(
                        error,
                        style: TextStyle(color: theme.colorScheme.error),
                      ),
                    ),
                    Align(
                      alignment: AlignmentDirectional.centerStart,
                      child: TextButton(
                        onPressed: _working ? null : () => _change(),
                        child: const Text('重新读取'),
                      ),
                    ),
                  ],
                  if (settings == null && !_working && _error == null)
                    const Text('此连接已移除。'),
                  if (settings != null) ...[
                    Align(
                      alignment: AlignmentDirectional.centerStart,
                      child: FilledButton.icon(
                        onPressed: _working ? null : () => _add(settings),
                        icon: const Icon(Icons.add),
                        label: const Text('添加密钥'),
                      ),
                    ),
                    for (final slot in settings.slots)
                      ListTile(
                        contentPadding: EdgeInsets.zero,
                        title: Text(slot.label),
                        subtitle: slot.id == settings.activeId
                            ? const Text('正在使用')
                            : null,
                        trailing: slot.id == settings.activeId
                            ? const Icon(Icons.check)
                            : PopupMenuButton<_KeyAction>(
                                tooltip: '管理 ${slot.label}',
                                enabled: !_working,
                                onSelected: (action) =>
                                    _choose(settings, slot, action),
                                itemBuilder: (_) => [
                                  const PopupMenuItem(
                                    value: _KeyAction.activate,
                                    child: Text('查看此密钥的模型'),
                                  ),
                                  if (slot.id != GatewayCredentials.anonymous)
                                    const PopupMenuItem(
                                      value: _KeyAction.remove,
                                      child: Text('移除密钥'),
                                    ),
                                ],
                              ),
                      ),
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

enum _KeyAction { activate, remove }

class _CredentialSwitchPage extends StatefulWidget {
  const _CredentialSwitchPage({
    required this.label,
    required this.base,
    required this.preview,
  });

  final String label;
  final String base;
  final GatewayCredentialSwitchPreview preview;

  @override
  State<_CredentialSwitchPage> createState() => _CredentialSwitchPageState();
}

class _CredentialSwitchPageState extends State<_CredentialSwitchPage> {
  late final _disabled = widget.preview.disabledModelIds.toSet();
  late final _canKeep =
      !_disabled.contains(widget.preview.currentModelId) &&
      widget.preview.models.any(
        (model) => model.id == widget.preview.currentModelId,
      );
  late String? _model = _canKeep ? widget.preview.currentModelId : null;
  String _query = '';

  @override
  Widget build(BuildContext context) {
    final models = widget.preview.models
        .where(
          (model) =>
              model.id.toLowerCase().contains(_query) ||
              model.name.toLowerCase().contains(_query),
        )
        .toList();
    final selected = _model;
    return Scaffold(
      appBar: AppBar(title: Text('切换到「${widget.label}」')),
      body: SafeArea(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 640),
            child: RadioGroup<String>(
              groupValue: selected,
              onChanged: (model) => setState(() => _model = model),
              child: ListView.builder(
                padding: const EdgeInsets.fromLTRB(20, 12, 20, 24),
                itemCount: models.isEmpty ? 2 : models.length + 1,
                itemBuilder: (context, index) {
                  if (index == 0) {
                    return Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Text(widget.base),
                        const SizedBox(height: 12),
                        Text(
                          _canKeep
                              ? '可以保留当前模型，或换一个。'
                              : '请选择此密钥下的模型。当前模型不可继续使用。',
                        ),
                        const SizedBox(height: 8),
                        const Text(
                          '原问答留在本机，不会附到新请求中。原备用许可与待续答资格会失效；已固定的会话路由不改绑。',
                        ),
                        if (widget.preview.models.length > 8) ...[
                          const SizedBox(height: 12),
                          TextField(
                            onChanged: (query) => setState(
                              () => _query = query.trim().toLowerCase(),
                            ),
                            decoration: const InputDecoration(
                              labelText: '搜索模型',
                            ),
                          ),
                        ],
                      ],
                    );
                  }
                  if (models.isEmpty) {
                    return const ListTile(title: Text('没有匹配的模型'));
                  }
                  final model = models[index - 1];
                  return RadioListTile<String>(
                    value: model.id,
                    contentPadding: EdgeInsets.zero,
                    title: Text(model.name),
                    subtitle: Text(
                      '${model.id}${_disabled.contains(model.id) ? '\n目前未启用' : ''}',
                    ),
                  );
                },
              ),
            ),
          ),
        ),
      ),
      bottomNavigationBar: SafeArea(
        minimum: const EdgeInsets.fromLTRB(20, 8, 20, 12),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.end,
          children: [
            TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text('取消'),
            ),
            const SizedBox(width: 8),
            Flexible(
              child: FilledButton(
                onPressed: selected == null
                    ? null
                    : () => Navigator.pop(context, selected),
                child: Text(
                  _disabled.contains(selected) ? '启用模型并切换密钥' : '确认切换密钥',
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _NewCredentialDialog extends StatefulWidget {
  const _NewCredentialDialog();

  @override
  State<_NewCredentialDialog> createState() => _NewCredentialDialogState();
}

class _NewCredentialDialogState extends State<_NewCredentialDialog> {
  final _label = TextEditingController(), _key = TextEditingController();

  @override
  void dispose() {
    _label.dispose();
    _key.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('添加本机密钥'),
    scrollable: true,
    content: Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        TextField(
          controller: _label,
          maxLength: 60,
          textInputAction: TextInputAction.next,
          onChanged: (_) => setState(() {}),
          decoration: const InputDecoration(labelText: '密钥名称'),
        ),
        TextField(
          controller: _key,
          obscureText: true,
          keyboardType: TextInputType.visiblePassword,
          enableSuggestions: false,
          autocorrect: false,
          enableIMEPersonalizedLearning: false,
          enableInteractiveSelection: false,
          autofillHints: null,
          onChanged: (_) => setState(() {}),
          decoration: const InputDecoration(labelText: '访问密钥'),
        ),
      ],
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('取消'),
      ),
      FilledButton(
        onPressed: _label.text.trim().isEmpty || _key.text.isEmpty
            ? null
            : () => Navigator.pop(context, (
                label: _label.text.trim(),
                key: _key.text,
              )),
        child: const Text('添加'),
      ),
    ],
  );
}
