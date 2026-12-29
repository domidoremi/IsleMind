import 'package:material_ui/material_ui.dart';

import 'chat_controller.dart';

class GatewayUserAgentDialog extends StatefulWidget {
  const GatewayUserAgentDialog({
    super.key,
    required this.chat,
    required this.base,
  });

  final ChatController chat;
  final String base;

  @override
  State<GatewayUserAgentDialog> createState() => _GatewayUserAgentDialogState();
}

class _GatewayUserAgentDialogState extends State<GatewayUserAgentDialog> {
  final _agent = TextEditingController();
  String? _revision, _original, _error;
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final settings = await widget.chat.credentialSettings(widget.base);
      if (!settings.registered) throw 'binding';
      final userAgent = await widget.chat.savedUserAgent(widget.base);
      if (!mounted) return;
      _agent.text = userAgent;
      setState(() {
        _revision = settings.revision;
        _original = userAgent;
      });
    } catch (error) {
      if (mounted) setState(() => _error = gatewayMessage(error));
    }
  }

  Future<void> _save() async {
    final revision = _revision;
    if (revision == null || _saving || _agent.text == _original) return;
    FocusScope.of(context).unfocus();
    final route = ModalRoute.of(context);
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await widget.chat.saveUserAgent(
        widget.base,
        _agent.text,
        revision,
        stillViewing: () => mounted && route?.isCurrent == true,
      );
      if (mounted && route?.isCurrent == true) Navigator.pop(context, true);
    } catch (error) {
      if (mounted) setState(() => _error = gatewayMessage(error));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  void dispose() {
    _agent.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => PopScope(
    canPop: !_saving,
    child: AlertDialog(
      title: const Text('修改 User-Agent'),
      scrollable: true,
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(widget.base),
          if (_revision != null) ...[
            const SizedBox(height: 12),
            TextField(
              controller: _agent,
              enabled: !_saving,
              autocorrect: false,
              enableSuggestions: false,
              onChanged: (_) => setState(() => _error = null),
              decoration: const InputDecoration(
                labelText: '自定义 User-Agent',
                hintText: '留空使用默认值',
              ),
            ),
          ] else if (_error == null)
            const LinearProgressIndicator(semanticsLabel: '正在读取请求标识'),
          if (_error case final error?) ...[
            const SizedBox(height: 12),
            Semantics(
              liveRegion: true,
              child: Text(
                error,
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            ),
          ],
        ],
      ),
      actions: [
        TextButton(
          onPressed: _saving ? null : () => Navigator.pop(context),
          child: const Text('取消'),
        ),
        FilledButton(
          onPressed: _revision != null && !_saving && _agent.text != _original
              ? _save
              : null,
          child: Text(_saving ? '正在验证…' : '验证并保存'),
        ),
      ],
    ),
  );
}
