import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:rsfl/features/appearance/appearance_page.dart';
import 'package:rsfl/features/appearance/isle_surface.dart';
import 'package:rsfl/features/library/agent_tasks_page.dart';
import 'package:rsfl/features/library/library_actions.dart' show LibraryActions;
import 'package:rsfl/features/library/library_page.dart';
import 'package:rsfl/features/library/workspace_agent_page.dart';
import 'package:rsfl/src/rust/api/chat.dart' show ChatTurn;
import 'package:rsfl/src/rust/api/gateway.dart' as gateway;
import 'package:rsfl/src/rust/api/library.dart' as local;

import 'archive_context.dart';
import 'chat_composer.dart';
import 'chat_controller.dart';
import 'chat_history.dart';
import 'chat_sources.dart';
import 'conversations_page.dart';
import 'gateway_routing_page.dart';
import 'gateway_settings.dart';
import 'model_library_page.dart';

String _modelLabel(String id) {
  final slash = id.indexOf('/');
  if (slash < 1) return id;
  final provider = switch (id.substring(0, slash)) {
    'workbuddy-ai' => 'WorkBuddy AI',
    'workbuddy' => 'WorkBuddy',
    final other => other,
  };
  return '$provider · ${id.substring(slash + 1)}';
}

class ChatPage extends StatefulWidget {
  const ChatPage({super.key, required this.databasePath});

  final Future<String> Function() databasePath;

  @override
  State<ChatPage> createState() => _ChatPageState();
}

class _ChatPageState extends State<ChatPage> {
  late final ChatController _chat;
  late final AppLifecycleListener _lifecycle;
  bool _openingArchive = false,
      _openingGateway = false,
      _choosingTarget = false;
  bool _openingAgentTasks = false, _openingWorkspaceAgent = false;
  bool _reviewingStandby = false;
  int _foregroundRevision = 0;
  DialogRoute<bool>? _standbyDialog;

  @override
  void initState() {
    super.initState();
    _chat = ChatController(databasePath: widget.databasePath);
    _lifecycle = AppLifecycleListener(
      onStateChange: (state) {
        final foreground = state == AppLifecycleState.resumed;
        _chat.setForeground(foreground);
        if (!foreground) {
          _foregroundRevision++;
          final dialog = _standbyDialog;
          if (dialog != null && dialog.isActive) {
            dialog.navigator?.removeRoute(dialog);
          }
        }
      },
    );
    final initial = WidgetsBinding.instance.lifecycleState;
    if (initial != null) {
      _chat.setForeground(initial == AppLifecycleState.resumed);
    }
    unawaited(_chat.open());
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    _chat.dispose();
    super.dispose();
  }

  bool Function() _currentConfigurationView() {
    final owner = ModalRoute.of(context);
    final view = _chat.configurationView;
    final foreground = _foregroundRevision;
    return () =>
        owner?.isCurrent == true &&
        view == _chat.configurationView &&
        foreground == _foregroundRevision &&
        _chat.canConfigure;
  }

  Future<void> _openSettings() async {
    if (!_chat.canConfigure || _openingGateway) return;
    _openingGateway = true;
    final stillViewing = _currentConfigurationView();
    try {
      final userAgent = await gateway.gatewayUserAgent(
        baseUrl: _chat.defaultConnection?.baseUrl ?? GatewaySettings.usbAddress,
      );
      if (!mounted || !stillViewing()) return;
      FocusScope.of(context).unfocus();
      await Navigator.of(context).push<void>(
        MaterialPageRoute(
          builder: (_) =>
              GatewaySettings(chat: _chat, initialUserAgent: userAgent),
        ),
      );
    } catch (_) {
      if (mounted && stillViewing()) {
        _archiveMessage('无法读取网关配置，请重新打开模型连接。');
      }
    } finally {
      _openingGateway = false;
      _chat.endDiscovery();
    }
  }

  Future<void> _openRouting() async {
    if (!_chat.canConfigure) return;
    FocusScope.of(context).unfocus();
    await Navigator.of(context).push<void>(
      MaterialPageRoute(builder: (_) => GatewayRoutingPage(chat: _chat)),
    );
  }

  Future<void> _chooseSendTarget({bool library = false}) async {
    if (!_chat.canConfigure || _choosingTarget) return;
    _choosingTarget = true;
    final stillViewing = _currentConfigurationView();
    try {
      final saved = await _chat.routing();
      if (!mounted ||
          !stillViewing() ||
          saved.conversationId != _chat.conversationId) {
        return;
      }
      if (library) {
        final base =
            saved.effectiveConnection?.baseUrl ??
            saved.selectedRoute?.baseUrl ??
            saved.defaultConnection?.baseUrl;
        FocusScope.of(context).unfocus();
        await Navigator.of(context).push<void>(
          MaterialPageRoute(
            builder: (_) => ModelLibraryPage(
              chat: _chat,
              base: base ?? GatewaySettings.usbAddress,
              retainMissingBase: base != null,
            ),
          ),
        );
      } else if (saved.selectedRoute != null || saved.connections.isNotEmpty) {
        await _openRouting();
      } else {
        await _openSettings();
      }
    } catch (error) {
      if (mounted && stillViewing()) {
        _archiveMessage(gatewayMessage(error));
      }
    } finally {
      _choosingTarget = false;
    }
  }

  Future<void> _openConversations() async {
    if (!_chat.canSwitch) return;
    FocusScope.of(context).unfocus();
    await Navigator.of(context).push<void>(
      MaterialPageRoute(builder: (_) => ConversationsPage(chat: _chat)),
    );
  }

  Future<void> _library({bool choose = false}) async {
    FocusScope.of(context).unfocus();
    if (!await _chat.prepareLibrary() || !mounted) return;
    final conversation = _chat.conversationId;
    try {
      final scope = await local.currentLibraryWorkspace();
      if (!mounted) return;
      await Navigator.of(context).push<void>(
        MaterialPageRoute(
          builder: (_) => LibraryPage(
            onCite: !choose
                ? null
                : (ws, row) async {
                    if (ws != scope.id ||
                        conversation != _chat.conversationId ||
                        !_chat.canConfigure) {
                      throw StateError('会话或工作区已变更，请重新选择。');
                    }
                    _chat.selectSource(
                      local.ChatSource(
                        workspaceId: ws,
                        itemId: row.id,
                        title: row.title,
                        revision: row.revision,
                        offset: row.offset,
                        excerpt: row.excerpt,
                      ),
                    );
                  },
          ),
        ),
      );
      if (mounted &&
          !choose &&
          (await local.currentLibraryWorkspace()).id != scope.id) {
        await _chat.open();
      }
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text('无法读取当前工作区，请重新打开资料库。')));
    }
  }

  Future<void> _openAgentTasks() async {
    if (!_chat.canSwitch || _openingAgentTasks) return;
    _openingAgentTasks = true;
    final route = ModalRoute.of(context);
    FocusScope.of(context).unfocus();
    try {
      if (!await _chat.prepareLibrary() || !mounted) return;
      final scope = await local.currentLibraryWorkspace();
      if (!mounted || route?.isCurrent != true || !_chat.canSwitch) return;
      await Navigator.of(context).push<void>(
        MaterialPageRoute(builder: (_) => AgentTasksPage(scope: scope)),
      );
    } catch (_) {
      if (mounted && route?.isCurrent == true) {
        _archiveMessage('无法读取当前工作区，请重新打开 Agent 任务。');
      }
    } finally {
      _openingAgentTasks = false;
    }
  }

  Future<void> _openWorkspaceAgent() async {
    if (!_chat.canConfigure || _openingWorkspaceAgent) return;
    final route = ModalRoute.of(context);
    final conversation = _chat.conversationId;
    final revision = _foregroundRevision;
    final question = _chat.draft;
    bool current() =>
        mounted &&
        route?.isCurrent == true &&
        (WidgetsBinding.instance.lifecycleState ?? AppLifecycleState.resumed) ==
            AppLifecycleState.resumed &&
        _foregroundRevision == revision &&
        _chat.canConfigure &&
        _chat.conversationId == conversation;
    _openingWorkspaceAgent = true;
    FocusScope.of(context).unfocus();
    try {
      final scope = await local.currentLibraryWorkspace();
      if (!current() || !await _chat.prepareLibrary() || !current()) return;
      final active = await local.currentLibraryWorkspace();
      if (!mounted || !current() || active.id != scope.id) return;
      await Navigator.of(context).push<void>(
        MaterialPageRoute(
          builder: (_) => WorkspaceAgentPage(
            scope: active,
            actions: const LibraryActions(),
            initialQuestion: question,
          ),
        ),
      );
    } catch (_) {
      if (current()) _archiveMessage('无法读取当前工作区，请重新打开资料助理。');
    } finally {
      _openingWorkspaceAgent = false;
    }
  }

  Future<void> _openArchiveContext() async {
    if (_openingArchive) return;
    _openingArchive = true;
    final route = ModalRoute.of(context);
    FocusScope.of(context).unfocus();
    try {
      final prepared = await _chat.prepareArchiveContext();
      if (!mounted || route?.isCurrent != true) {
        if (prepared != null) _chat.discardArchiveContext(prepared.preview);
        return;
      }
      if (prepared == null) {
        _archiveMessage('最近的迁入记录中没有可带上的完整问答。可选取需要的原文放进问题。');
        return;
      }
      final attach = await reviewArchiveContext(
        context,
        prepared.preview,
        alreadyAttached: false,
      );
      if (attach != true || !mounted || route?.isCurrent != true) {
        _chat.discardArchiveContext(prepared.preview);
      } else if (!prepared.attach()) {
        _chat.discardArchiveContext(prepared.preview);
        _archiveMessage('会话或连接已变化，请重新选择迁入历史。');
      }
    } catch (_) {
      if (mounted && route?.isCurrent == true) {
        _archiveMessage('暂时无法读取迁入历史，请核对当前会话和模型后重试。');
      }
    } finally {
      _openingArchive = false;
    }
  }

  void _archiveMessage(String message) =>
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(message)));

  Future<void> _reviewStandby(ChatTurn turn) async {
    final offer = turn.standbyConfirmation;
    final route = ModalRoute.of(context);
    if (_reviewingStandby || offer == null || route?.isCurrent != true) return;
    _reviewingStandby = true;
    final revision = _foregroundRevision;
    final target = offer.target;
    try {
      final nav = Navigator.of(context, rootNavigator: true);
      final dialog = DialogRoute<bool>(
        context: context,
        themes: InheritedTheme.capture(from: context, to: nav.context),
        barrierDismissible: false,
        builder: (context) => ValueListenableBuilder<ChatTurn?>(
          valueListenable: _chat.latestTurn,
          builder: (context, latest, _) {
            final pending = latest?.standbyConfirmation == offer;
            final keyboard = MediaQuery.viewInsetsOf(context).bottom;
            final compact =
                keyboard > 0 &&
                MediaQuery.sizeOf(context).height - keyboard < 180;
            return AlertDialog(
              title: Text(pending ? '改用备用模型？' : '此次备用请求已结束'),
              scrollable: true,
              insetPadding: compact
                  ? const EdgeInsets.symmetric(horizontal: 16, vertical: 4)
                  : null,
              actionsPadding: compact
                  ? const EdgeInsets.symmetric(horizontal: 16)
                  : null,
              content: pending
                  ? Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        SelectableText('${target.modelId}\n${target.baseUrl}'),
                        const SizedBox(height: 12),
                        const Text('只发送本轮问题，不发送历史、引用或迁入问答。'),
                      ],
                    )
                  : const Text('未发送备用请求。'),
              actions: [
                TextButton(
                  onPressed: () => Navigator.pop(context, false),
                  child: Text(pending ? '不切换' : '关闭'),
                ),
                if (pending)
                  FilledButton(
                    onPressed: () => Navigator.pop(context, true),
                    child: const Text('允许本次'),
                  ),
              ],
            );
          },
        ),
      );
      _standbyDialog = dialog;
      final allow = await nav.push(dialog);
      bool reviewing() =>
          mounted &&
          revision == _foregroundRevision &&
          route?.isCurrent == true;
      if (!reviewing()) return;
      final accepted = await _chat.decideStandby(
        turn,
        allow: allow == true,
        stillReviewing: reviewing,
      );
      if (!accepted && allow == true && reviewing()) {
        _archiveMessage('此次备用请求已结束，没有重新发送。');
      }
    } catch (error) {
      if (mounted && route?.isCurrent == true) {
        _archiveMessage(gatewayMessage(error));
      }
    } finally {
      _standbyDialog = null;
      _reviewingStandby = false;
    }
  }

  Widget _pendingStandby() => ValueListenableBuilder<ChatTurn?>(
    valueListenable: _chat.latestTurn,
    builder: (context, turn, _) {
      if (turn == null || turn.standbyConfirmation == null) {
        return const SizedBox.shrink();
      }
      return Semantics(
        liveRegion: true,
        child: Align(
          alignment: AlignmentDirectional.centerStart,
          child: TextButton.icon(
            onPressed: () => _reviewStandby(turn),
            icon: const Icon(Icons.alt_route_outlined),
            label: const Text('审核备用模型'),
          ),
        ),
      );
    },
  );

  Widget _pendingAttachments({required bool compact}) {
    final rows = [
      if (_chat.selectedSource case final source?)
        SelectedSourceBar(
          source: source,
          remove: _chat.canConfigure ? () => _chat.selectSource(null) : null,
        ),
      if (_chat.archiveContext case final preview?)
        SelectedArchiveBar(
          preview: preview,
          remove: _chat.canConfigure ? _chat.removeArchiveContext : null,
        ),
    ];
    if (rows.isEmpty) return const SizedBox.shrink();
    if (rows.length == 1) return rows.single;
    return compact
        ? Row(children: [for (final row in rows) Expanded(child: row)])
        : Column(mainAxisSize: MainAxisSize.min, children: rows);
  }

  List<PopupMenuEntry<int>> _libraryActions() => [
    PopupMenuItem(
      value: 2,
      enabled: _chat.canSwitch,
      child: const Text('资料库与工作区'),
    ),
    PopupMenuItem(
      value: 9,
      enabled: _chat.canConfigure,
      child: const Text('用资料助理提问'),
    ),
    PopupMenuItem(
      value: 3,
      enabled: _chat.canConfigure && _chat.connection != null,
      child: const Text('引用资料提问'),
    ),
    PopupMenuItem(
      value: 8,
      enabled: _chat.canSwitch,
      child: const Text('Agent 任务'),
    ),
    if (_chat.hasArchivedHistory && _chat.archiveContext == null)
      PopupMenuItem(
        value: 5,
        enabled: _chat.canConfigure && _chat.connection != null,
        child: const Text('附上迁入问答'),
      ),
    const PopupMenuItem(value: 4, child: Text('外观')),
    PopupMenuItem(
      value: 1,
      enabled: _chat.canConfigure,
      child: const Text('模型连接'),
    ),
    PopupMenuItem(
      value: 6,
      enabled: _chat.canConfigure,
      child: const Text('模型库'),
    ),
    PopupMenuItem(
      value: 7,
      enabled: _chat.canConfigure,
      child: const Text('会话路由'),
    ),
  ];

  void _menuAction(int choice) {
    switch (choice) {
      case 0:
        unawaited(_openConversations());
      case 1:
        unawaited(_openSettings());
      case 2:
        unawaited(_library());
      case 3:
        unawaited(_library(choose: true));
      case 4:
        unawaited(openAppearance(context));
      case 5:
        unawaited(_openArchiveContext());
      case 6:
        unawaited(_chooseSendTarget(library: true));
      case 7:
        unawaited(_openRouting());
      case 8:
        unawaited(_openAgentTasks());
      case 9:
        unawaited(_openWorkspaceAgent());
    }
  }

  Future<void> _retryRemoval() async {
    try {
      await _chat.retryCredentialRemoval();
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(gatewayMessage(error))));
    }
  }

  Widget _chatHeader(ThemeData theme, {required bool largeText}) {
    final conversations = ListenableBuilder(
      listenable: _chat,
      builder: (context, _) => IconButton(
        key: const Key('chat-conversations'),
        tooltip: '会话列表',
        onPressed: _chat.canSwitch ? _openConversations : null,
        icon: const Icon(Icons.forum_outlined),
      ),
    );
    final title = ListenableBuilder(
      listenable: _chat,
      builder: (context, _) => Semantics(
        header: true,
        child: Text(
          _chat.title.trim().isEmpty ? 'IsleMind' : _chat.title,
          maxLines: largeText ? 2 : 1,
          overflow: TextOverflow.ellipsis,
          style: largeText
              ? theme.textTheme.titleMedium
              : theme.textTheme.titleLarge,
        ),
      ),
    );
    final model = ListenableBuilder(
      listenable: _chat,
      builder: (context, _) {
        final selected = _chat.connection;
        return TextButton(
          key: const Key('chat-connection'),
          onPressed: _chat.canConfigure ? _chooseSendTarget : null,
          child: Text(
            selected == null ? '选择模型' : _modelLabel(selected.modelId),
            maxLines: largeText ? 3 : 2,
            overflow: TextOverflow.ellipsis,
            textAlign: largeText ? TextAlign.start : TextAlign.end,
          ),
        );
      },
    );
    final more = PopupMenuButton<int>(
      tooltip: '资料与更多',
      onSelected: _menuAction,
      itemBuilder: (_) => _libraryActions(),
    );
    return IsleSurface(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(8, 8, 12, 8),
        child: largeText
            ? Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      conversations,
                      Expanded(child: title),
                      more,
                    ],
                  ),
                  model,
                ],
              )
            : Row(
                children: [
                  conversations,
                  Expanded(child: title),
                  const SizedBox(width: 4),
                  Flexible(child: model),
                  more,
                ],
              ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final largeText = MediaQuery.textScalerOf(context).scale(16) >= 24;
    // The stacked header must leave room for both reading and the IME.
    final headerMinHeight = largeText ? 320.0 : 180.0;
    return Scaffold(
      body: SafeArea(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 760),
            child: LayoutBuilder(
              builder: (context, viewport) => Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  if (viewport.maxHeight >= headerMinHeight) ...[
                    _chatHeader(theme, largeText: largeText),
                    const Divider(height: 1),
                  ],
                  Expanded(
                    child: ListenableBuilder(
                      listenable: _chat,
                      builder: (context, _) => Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          if (_chat.error case final String message)
                            Material(
                              color: colors.errorContainer,
                              child: Padding(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 16,
                                ),
                                child: Row(
                                  children: [
                                    Expanded(
                                      child: Semantics(
                                        liveRegion: true,
                                        child: Text(
                                          message,
                                          style: TextStyle(
                                            color: colors.onErrorContainer,
                                          ),
                                        ),
                                      ),
                                    ),
                                    if (!_chat.ready)
                                      TextButton(
                                        onPressed: _chat.loading
                                            ? null
                                            : _chat.open,
                                        child: const Text('重新载入'),
                                      )
                                    else if (_chat.hasPendingRemoval)
                                      TextButton(
                                        onPressed: _chat.canConfigure
                                            ? _retryRemoval
                                            : null,
                                        child: const Text('重试移除密钥'),
                                      ),
                                  ],
                                ),
                              ),
                            ),
                          Expanded(
                            child: _chat.turns.isNotEmpty
                                ? ChatHistory(
                                    key: ValueKey(_chat.conversationId),
                                    chat: _chat,
                                  )
                                : _chat.loading
                                ? const Center(
                                    child: CircularProgressIndicator(
                                      semanticsLabel: '正在读取对话',
                                    ),
                                  )
                                : _chat.ready
                                ? _EmptyConversation(
                                    connected: _chat.connection != null,
                                  )
                                : const SizedBox(),
                          ),
                          _pendingAttachments(
                            compact: viewport.maxHeight < headerMinHeight,
                          ),
                          _pendingStandby(),
                          Row(
                            children: [
                              if (viewport.maxHeight < headerMinHeight)
                                PopupMenuButton<int>(
                                  key: const Key('chat-compact-menu'),
                                  tooltip: '会话与模型',
                                  onSelected: _menuAction,
                                  itemBuilder: (_) => [
                                    PopupMenuItem(
                                      value: 0,
                                      enabled: _chat.canSwitch,
                                      child: const Text('会话列表'),
                                    ),
                                    ..._libraryActions(),
                                  ],
                                ),
                              Expanded(
                                child: ChatComposer(
                                  chat: _chat,
                                  chooseTarget: _chooseSendTarget,
                                  compact: viewport.maxHeight < headerMinHeight,
                                  maxLines: viewport.maxHeight < 300
                                      ? 1
                                      : viewport.maxHeight < 460
                                      ? 2
                                      : 4,
                                ),
                              ),
                            ],
                          ),
                        ],
                      ),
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
}

class _EmptyConversation extends StatelessWidget {
  const _EmptyConversation({required this.connected});
  final bool connected;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            DecoratedBox(
              decoration: BoxDecoration(
                color: colors.primaryContainer,
                borderRadius: BorderRadius.circular(20),
              ),
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Icon(
                  Icons.chat_bubble_outline,
                  size: 28,
                  color: colors.onPrimaryContainer,
                ),
              ),
            ),
            const SizedBox(height: 18),
            Text('开始对话', style: theme.textTheme.headlineSmall),
            const SizedBox(height: 8),
            Text(
              connected
                  ? '输入问题并发送给所选模型。对话记录保存在此设备。'
                  : '可以先写草稿，连接模型后再发送。离线也能阅读已保存的对话。',
              textAlign: TextAlign.center,
              style: theme.textTheme.bodyMedium?.copyWith(
                color: colors.onSurfaceVariant,
                height: 1.5,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
