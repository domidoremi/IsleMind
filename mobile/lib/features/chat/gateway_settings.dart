import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:rsfl/src/rust/api/gateway.dart' show GatewayConnection;

import 'chat_controller.dart';
import 'gateway_credential_page.dart';
import 'gateway_user_agent_dialog.dart';

class GatewaySettings extends StatefulWidget {
  const GatewaySettings({
    super.key,
    required this.chat,
    this.initialUserAgent = '',
  });

  final ChatController chat;
  final String initialUserAgent;
  static const usbAddress = 'http://127.0.0.1:3425/v1';

  @override
  State<GatewaySettings> createState() => _GatewaySettingsState();
}

class _GatewaySettingsState extends State<GatewaySettings> {
  static final _literalLoopback = RegExp(
    r'^(?:127\.0\.0\.1|\[::1\])(?::([0-9]+))?$',
  );
  static const _providers = {
    'workbuddy-ai': 'WorkBuddy AI',
    'workbuddy': 'WorkBuddy',
  };
  late final TextEditingController _address, _userAgent;
  final _key = TextEditingController();
  final _models = <String, String>{};
  Timer? _lookupTimer;
  Future<void>? _readingUserAgent;
  int _addressRevision = 0, _catalogRevision = 0;
  bool _savedKey = false, _fetching = false, _saving = false;
  bool _needsUserAgent = false;
  bool _makeDefault = false;
  String? _selected, _error, _notice;

  @override
  void initState() {
    super.initState();
    _address = TextEditingController(
      text:
          widget.chat.defaultConnection?.baseUrl ?? GatewaySettings.usbAddress,
    );
    _userAgent = TextEditingController(text: widget.initialUserAgent);
    _checkSavedKey(); // Local presence only. Discovery always requires a tap.
  }

  String get _endpoint => _address.text.trim();

  bool get _validAddress {
    final address = _endpoint;
    final uri = Uri.tryParse(address);
    final separator = address.indexOf('://');
    if (uri == null ||
        separator < 0 ||
        uri.host.isEmpty ||
        uri.hasQuery ||
        uri.hasFragment ||
        address.contains(RegExp(r'[\s\\]'))) {
      return false;
    }
    // Uri may normalize aliases. Only the original authority can grant HTTP.
    final authority = address.substring(separator + 3).split('/').first;
    if (authority.contains('@') || authority.endsWith(':')) return false;
    if (uri.scheme == 'https') return true;
    final match = _literalLoopback.firstMatch(authority);
    if (uri.scheme != 'http' || match == null) return false;
    final portText = match.group(1);
    if (portText == null) return true;
    final port = int.tryParse(portText);
    return port != null && port > 0 && port <= 65535;
  }

  void _checkSavedKey() {
    final revision = ++_addressRevision;
    _lookupTimer?.cancel();
    if (!_validAddress) return;
    final endpoint = _endpoint;
    _lookupTimer = Timer(const Duration(milliseconds: 180), () async {
      try {
        final saved = await widget.chat.hasSavedKey(endpoint);
        if (mounted && revision == _addressRevision) {
          setState(() => _savedKey = saved);
        }
      } catch (error) {
        if (mounted && revision == _addressRevision && _error == null) {
          setState(() => _error = gatewayMessage(error));
        }
      }
    });
  }

  void _invalidateCatalog() {
    _catalogRevision++;
    _fetching = false;
    _models.clear();
    _selected = _error = _notice = null;
  }

  void _addressChanged(String _) {
    // Even if the user edits back to the previous URL, do not reuse its input.
    widget.chat.endDiscovery();
    _key.clear();
    _userAgent.clear();
    setState(() {
      _savedKey = false;
      _makeDefault = false;
      _invalidateCatalog();
    });
    _checkSavedKey();
    _readingUserAgent = null;
    _needsUserAgent = _validAddress;
    if (_needsUserAgent) _readSavedUserAgent();
  }

  void _readSavedUserAgent() {
    final revision = _addressRevision;
    _readingUserAgent = widget.chat
        .savedUserAgent(_endpoint)
        .then(
          (saved) {
            if (!mounted || revision != _addressRevision || !_needsUserAgent) {
              return;
            }
            _userAgent.text = saved;
            _needsUserAgent = false;
          },
          onError: (Object _) {
            // Discovery reports an error if it cannot resolve the saved value.
          },
        )
        .whenComplete(() {
          if (mounted && revision == _addressRevision) _readingUserAgent = null;
        });
  }

  void _userAgentChanged(String value) {
    _needsUserAgent = false;
    _requestOptionsChanged(value);
  }

  void _requestOptionsChanged(String _) {
    widget.chat.endDiscovery();
    setState(_invalidateCatalog);
  }

  static String _displayName(String id, String? name) =>
      name == null || name.trim().isEmpty || name == id
      ? id.substring(id.indexOf('/') + 1)
      : name;

  Future<void> _discover() async {
    if (_saving || _fetching || !_validAddress) return;
    FocusScope.of(context).unfocus();
    setState(() {
      _invalidateCatalog();
      _fetching = true;
    });
    final revision = _catalogRevision;
    try {
      if (_needsUserAgent) {
        if (_readingUserAgent == null) _readSavedUserAgent();
        await _readingUserAgent;
        if (!mounted || revision != _catalogRevision) return;
        if (_needsUserAgent) {
          setState(() => _error = '无法读取此地址的 User-Agent，请重新获取或填写请求标识。');
          return;
        }
      }
      final models = await widget.chat.findModels(
        _endpoint,
        _key.text,
        userAgent: _userAgent.text,
      );
      if (!mounted || revision != _catalogRevision) return;
      setState(() {
        for (final model in models) {
          final id = model.id;
          final slash = id.indexOf('/');
          if (slash < 1 ||
              slash == id.length - 1 ||
              !_providers.containsKey(id.substring(0, slash))) {
            continue;
          }
          _models[id] = _displayName(id, model.name);
        }
        if (_models.isEmpty) {
          _notice = '此连接没有可选的 WorkBuddy AI 或 WorkBuddy 模型。请检查地址和密钥。';
        }
      });
    } catch (error) {
      if (mounted && revision == _catalogRevision) {
        setState(() => _error = gatewayMessage(error));
      }
    } finally {
      if (mounted && revision == _catalogRevision) {
        setState(() => _fetching = false);
      }
    }
  }

  Future<void> _apply({bool cleanup = false}) async {
    if (_saving) return;
    final id = _selected;
    if (!cleanup &&
        (!_validAddress || id == null || !_models.containsKey(id))) {
      return;
    }
    FocusScope.of(context).unfocus();
    setState(() {
      _saving = true;
      _fetching = false;
      _catalogRevision++;
      _error = _notice = null;
    });
    try {
      if (cleanup) {
        await widget.chat.retryCredentialRemoval();
      } else {
        await widget.chat.connectModel(
          _endpoint,
          _key.text,
          id!,
          userAgent: _userAgent.text,
          makeDefault: _saveAsDefault,
        );
      }
      if (!mounted) return;
      _key.clear();
      setState(() {
        _invalidateCatalog();
        _savedKey = false;
        _notice = cleanup ? '已移除本机密钥。' : '已保存网关连接。';
      });
      final navigator = Navigator.of(context);
      if (ModalRoute.of(context)?.isCurrent == true && navigator.canPop()) {
        navigator.pop();
      } else {
        _checkSavedKey();
      }
    } catch (error) {
      if (mounted) setState(() => _error = gatewayMessage(error));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  bool get _saveAsDefault =>
      _makeDefault ||
      widget.chat.defaultConnection == null ||
      widget.chat.defaultConnection?.baseUrl == _endpoint;

  Future<void> _savedConnections() async {
    if (_saving) return;
    final active = widget.chat.defaultConnection;
    final reading = widget.chat.savedConnections();
    final choice =
        await showModalBottomSheet<({String base, _ConnectionAction action})>(
          context: context,
          showDragHandle: true,
          builder: (sheet) {
            void choose(String base, _ConnectionAction action) =>
                Navigator.pop(sheet, (base: base, action: action));
            return SafeArea(
              child: FutureBuilder<List<GatewayConnection>>(
                future: reading,
                builder: (context, snapshot) {
                  if (snapshot.hasError) {
                    return const ListTile(title: Text('无法读取已保存的连接，请关闭后重试。'));
                  }
                  final rows = snapshot.data;
                  if (rows == null) {
                    return const LinearProgressIndicator(
                      semanticsLabel: '正在读取连接',
                    );
                  }
                  if (rows.isEmpty) {
                    return const ListTile(title: Text('还没有已保存的连接。'));
                  }
                  return ListView.builder(
                    shrinkWrap: true,
                    padding: const EdgeInsets.only(bottom: 12),
                    itemCount: rows.length,
                    itemBuilder: (context, index) {
                      final row = rows[index];
                      final isDefault = row.baseUrl == active?.baseUrl;
                      return ListTile(
                        title: Text(row.baseUrl),
                        subtitle: Text(
                          isDefault ? '${row.modelId} · 默认' : row.modelId,
                        ),
                        onTap: () =>
                            choose(row.baseUrl, _ConnectionAction.edit),
                        trailing: PopupMenuButton<_ConnectionAction>(
                          tooltip: '管理 ${row.baseUrl}',
                          onSelected: (action) => choose(row.baseUrl, action),
                          itemBuilder: (_) => [
                            const PopupMenuItem(
                              value: _ConnectionAction.keys,
                              child: Text('管理本机密钥'),
                            ),
                            const PopupMenuItem(
                              value: _ConnectionAction.userAgent,
                              child: Text('修改 User-Agent'),
                            ),
                            if (!isDefault)
                              const PopupMenuItem(
                                value: _ConnectionAction.activate,
                                child: Text('设为默认连接'),
                              ),
                            const PopupMenuItem(
                              value: _ConnectionAction.remove,
                              child: Text('移除连接'),
                            ),
                          ],
                        ),
                      );
                    },
                  );
                },
              ),
            );
          },
        );
    if (choice == null ||
        !mounted ||
        _saving ||
        ModalRoute.of(context)?.isCurrent != true) {
      return;
    }
    final (base: base, action: action) = choice;
    if (action == _ConnectionAction.edit) {
      _address.text = base;
      _addressChanged(base);
      return;
    }
    if (action == _ConnectionAction.keys) {
      widget.chat.endDiscovery();
      _key.clear();
      setState(_invalidateCatalog);
      await Navigator.push<void>(
        context,
        MaterialPageRoute(
          builder: (_) => GatewayCredentialPage(chat: widget.chat, base: base),
        ),
      );
      if (mounted) _checkSavedKey();
      return;
    }
    if (action == _ConnectionAction.userAgent) {
      final saved = await showDialog<bool>(
        context: context,
        barrierDismissible: false,
        builder: (_) => GatewayUserAgentDialog(chat: widget.chat, base: base),
      );
      if (saved == true && mounted) {
        setState(() {
          _invalidateCatalog();
          _notice = '已保存 User-Agent。';
        });
        if (_endpoint == base) {
          _checkSavedKey(); // Invalidate any in-flight read of the old UA.
          _needsUserAgent = true;
          _readSavedUserAgent();
        }
      }
      return;
    }
    if (action == _ConnectionAction.remove) {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (dialog) => AlertDialog(
          title: const Text('移除这个连接？'),
          scrollable: true,
          content: Text('$base\n将移除此地址的本机凭据和备用授权。对话记录会保留。'),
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
      if (confirmed != true ||
          !mounted ||
          ModalRoute.of(context)?.isCurrent != true) {
        return;
      }
    }
    widget.chat.endDiscovery();
    setState(() {
      _invalidateCatalog();
      _key.clear();
      _saving = true;
    });
    try {
      if (action == _ConnectionAction.activate) {
        await widget.chat.activateConnection(base);
      } else {
        await widget.chat.removeConnection(base);
      }
      if (mounted && ModalRoute.of(context)?.isCurrent == true) {
        Navigator.maybePop(context);
      }
    } catch (error) {
      if (mounted) setState(() => _error = gatewayMessage(error));
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  void dispose() {
    _lookupTimer?.cancel();
    _address.dispose();
    _userAgent.dispose();
    _key.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final active = widget.chat.defaultConnection;
    return Scaffold(
      appBar: AppBar(
        title: const Text('模型连接'),
        actions: [
          IconButton(
            tooltip: '已保存的连接',
            onPressed: _saving || _fetching ? null : _savedConnections,
            icon: const Icon(Icons.storage_outlined),
          ),
        ],
      ),
      body: SafeArea(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 640),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Expanded(
                  child: ListView(
                    padding: const EdgeInsets.fromLTRB(20, 12, 20, 24),
                    keyboardDismissBehavior:
                        ScrollViewKeyboardDismissBehavior.onDrag,
                    children: [
                      if (active != null) Text('默认模型：${active.modelId}'),
                      if (widget.chat.hasPendingRemoval)
                        Align(
                          alignment: AlignmentDirectional.centerStart,
                          child: TextButton(
                            onPressed: _saving
                                ? null
                                : () => _apply(cleanup: true),
                            child: const Text('重试移除密钥'),
                          ),
                        ),
                      TextField(
                        key: const Key('gateway-address'),
                        controller: _address,
                        enabled: !_saving,
                        onChanged: _addressChanged,
                        keyboardType: TextInputType.url,
                        textInputAction: TextInputAction.next,
                        autocorrect: false,
                        enableSuggestions: false,
                        decoration: const InputDecoration(
                          labelText: '网关地址',
                          helperText: '默认地址用于已转发端口的 USB 连接。其他网关请填写 HTTPS 地址。',
                          helperMaxLines: 3,
                        ),
                      ),
                      const SizedBox(height: 12),
                      TextField(
                        key: const Key('gateway-key'),
                        controller: _key,
                        enabled: !_saving,
                        onChanged: _requestOptionsChanged,
                        obscureText: true,
                        keyboardType: TextInputType.visiblePassword,
                        textInputAction: TextInputAction.done,
                        autocorrect: false,
                        enableSuggestions: false,
                        enableIMEPersonalizedLearning: false,
                        autofillHints: null,
                        enableInteractiveSelection: false,
                        decoration: InputDecoration(
                          labelText: '网关密钥（选填）',
                          helperText: _savedKey ? '已保存，留空继续用' : '网关无需密钥时留空。',
                        ),
                      ),
                      const SizedBox(height: 16),
                      OutlinedButton(
                        key: const Key('gateway-discover'),
                        onPressed: _saving || _fetching || !_validAddress
                            ? null
                            : _discover,
                        child: Text(_fetching ? '正在获取模型…' : '获取模型'),
                      ),
                      ExpansionTile(
                        title: const Text('高级连接选项'),
                        tilePadding: EdgeInsets.zero,
                        children: [
                          TextField(
                            key: const Key('gateway-user-agent'),
                            controller: _userAgent,
                            enabled: !_saving,
                            onChanged: _userAgentChanged,
                            autocorrect: false,
                            enableSuggestions: false,
                            decoration: const InputDecoration(
                              labelText: '自定义 User-Agent',
                              hintText: '留空使用默认值',
                            ),
                          ),
                        ],
                      ),
                      if (_error ?? _notice case final String message)
                        Semantics(
                          liveRegion: true,
                          child: Padding(
                            padding: const EdgeInsets.symmetric(vertical: 12),
                            child: Text(
                              message,
                              style: _error == null
                                  ? null
                                  : TextStyle(color: theme.colorScheme.error),
                            ),
                          ),
                        ),
                      if (_models.isNotEmpty)
                        RadioGroup<String>(
                          groupValue: _selected,
                          onChanged: (id) {
                            if (!_saving) setState(() => _selected = id);
                          },
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              for (final provider in _providers.entries)
                                if (_models.keys.any(
                                  (id) => id.startsWith('${provider.key}/'),
                                )) ...[
                                  Padding(
                                    padding: const EdgeInsets.only(
                                      top: 16,
                                      bottom: 4,
                                    ),
                                    child: Semantics(
                                      header: true,
                                      child: Text(
                                        provider.value,
                                        style: theme.textTheme.titleMedium,
                                      ),
                                    ),
                                  ),
                                  for (final model in _models.entries)
                                    if (model.key.startsWith(
                                      '${provider.key}/',
                                    ))
                                      RadioListTile<String>(
                                        key: ValueKey(model.key),
                                        value: model.key,
                                        enabled: !_saving,
                                        title: Text(model.value),
                                        subtitle: Text(model.key),
                                      ),
                                ],
                            ],
                          ),
                        ),
                    ],
                  ),
                ),
                if (_models.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(20, 8, 20, 12),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        if (active != null && active.baseUrl != _endpoint)
                          CheckboxListTile(
                            value: _makeDefault,
                            contentPadding: EdgeInsets.zero,
                            title: const Text('同时设为默认连接'),
                            onChanged: _saving
                                ? null
                                : (value) => setState(
                                    () => _makeDefault = value == true,
                                  ),
                          ),
                        FilledButton(
                          key: const Key('gateway-use'),
                          onPressed: _saving || _selected == null
                              ? null
                              : () => _apply(),
                          child: Text(_saving ? '正在保存…' : '保存连接'),
                        ),
                      ],
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

enum _ConnectionAction { edit, keys, userAgent, activate, remove }
