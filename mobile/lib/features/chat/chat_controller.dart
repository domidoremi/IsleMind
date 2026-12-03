import 'dart:async';
import 'dart:collection';

import 'package:flutter/foundation.dart';
import 'package:rsfl/app/gateway_credentials.dart';
import 'package:rsfl/app/rust_error_code.dart';
import 'package:rsfl/src/rust/api/chat.dart' as native;
import 'package:rsfl/src/rust/api/gateway.dart' as gateway;
import 'package:rsfl/src/rust/api/library.dart' show ChatSource;
import 'package:rsfl/src/rust/frb_generated.dart';

import 'chat_gateway.dart';
import 'conversation_draft.dart';
export 'chat_gateway.dart' show gatewayMessage;

export 'package:rsfl/src/rust/api/gateway.dart'
    show
        GatewayCredentialSettings,
        GatewayCredentialSlot,
        GatewayCredentialSwitchPreview;

Future<void>? _initialization;

Future<void> _ensureRust() async {
  if (RustLib.instance.initialized) return;
  await (_initialization ??= RustLib.init().whenComplete(() {
    _initialization = null;
  }));
}

/// A view of one Rust-owned conversation. Only explicit user actions start or
/// stop a turn; returning to the page resumes observation, never generation.
class ChatController extends ChangeNotifier {
  ChatController({
    required this.databasePath,
    GatewayCredentials credentials = const GatewayCredentials(),
  }) : _gateway = ChatGateway(credentials);

  static const _pageSize = 40;
  final Future<String> Function() databasePath;
  final ChatGateway _gateway;
  ChatSource? _selectedSource;
  int _sourceRevision = 0;
  ChatSource? get selectedSource => _selectedSource;
  bool _hasArchivedHistory = false;
  bool get hasArchivedHistory => _hasArchivedHistory;
  native.ArchiveContextPreview? _archiveContext;
  native.ArchiveContextPreview? get archiveContext => _archiveContext;
  int _archiveRevision = 0;

  void _setArchiveContext(native.ArchiveContextPreview? value) {
    final previous = _archiveContext;
    _archiveContext = value;
    _archiveRevision++;
    if (previous != null && previous.ticket != value?.ticket) {
      discardArchiveContext(previous);
    }
  }

  void discardArchiveContext(native.ArchiveContextPreview preview) => unawaited(
    Future<void>.sync(
      () => native.discardArchiveContext(ticket: preview.ticket),
    ).catchError((Object _) {
      // The preview is never persisted or included in an ordinary send.
    }),
  );

  void removeArchiveContext() {
    if (!canConfigure) return;
    _setArchiveContext(null);
    notifyListeners();
  }

  Future<({native.ArchiveContextPreview preview, bool Function() attach})?>
  prepareArchiveContext() async {
    final id = _conversationId;
    final target = connection;
    if (!canConfigure || !_hasArchivedHistory || id == null || target == null) {
      throw StateError('No selected archive and connection');
    }
    final revision = ++_archiveRevision;
    bool stillCurrent() =>
        canConfigure &&
        _archiveRevision == revision &&
        _conversationId == id &&
        connection == target;

    final preview = await native.previewArchiveContext(conversationId: id);
    if (!stillCurrent()) {
      if (preview != null) discardArchiveContext(preview);
      throw StateError('Archive preview out of date');
    }
    if (preview == null) return null;
    if (preview.baseUrl != target.baseUrl ||
        preview.modelId != target.modelId) {
      discardArchiveContext(preview);
      throw StateError('Mismatched archive destination');
    }
    return (
      preview: preview,
      attach: () {
        if (!stillCurrent()) return false;
        _setArchiveContext(preview);
        notifyListeners();
        return true;
      },
    );
  }

  // An excerpt is opt-in for one send in the current conversation. Do not
  // silently restore this outbound choice after a restart or credential change.
  void selectSource(ChatSource? value) {
    if (!canConfigure) return;
    _setSelectedSource(value);
    notifyListeners();
  }

  void _setSelectedSource(ChatSource? value) {
    _selectedSource = value;
    _sourceRevision++;
  }

  Future<bool> prepareLibrary() async {
    if (!canSwitch) return false;
    try {
      await _draft.flush();
      return canSwitch;
    } on DraftWriteFailure {
      return false;
    }
  }

  late final _draft = ConversationDraft(_draftStatus);
  String? _conversationId;
  String _title = '';
  String? _runningConversationId;
  String? get conversationId => _conversationId;
  String get title => _title;
  String get draft => _draft.text;
  bool get otherConversationRunning =>
      _runningConversationId != null &&
      _runningConversationId != _conversationId;
  String? get runningConversationId => _runningConversationId;
  bool get canEditDraft => !_disposed && _conversationId != null && !_loading;
  bool get canSwitch =>
      !_disposed &&
      _ready &&
      !_loading &&
      !_sending &&
      !_stopping &&
      !_changingConnection;
  bool _changingConnection = false;
  gateway.GatewayConnection? get connection => _gateway.connection;
  gateway.GatewayConnection? get defaultConnection =>
      _gateway.defaultConnection;
  bool get canConfigure => canSwitch && !busy && _runningConversationId == null;
  ({int conversation, int connection}) get configurationView =>
      (conversation: _openGeneration, connection: _configurationChanges);
  bool get hasPendingRemoval => _gateway.hasPendingRemoval;
  final _turns = <native.ChatTurn>[];
  late final List<native.ChatTurn> turns = UnmodifiableListView(_turns);
  final _latest = ValueNotifier<native.ChatTurn?>(null);
  ValueListenable<native.ChatTurn?> get latestTurn => _latest;

  bool _loading = false;
  bool _ready = false;
  bool _sending = false;
  bool _stopping = false;
  bool _hasEarlier = false;
  bool _loadingEarlier = false;
  String? _error;
  String? _draftError;
  bool get loading => _loading;
  bool get ready => _ready;
  bool get sending => _sending;
  bool get stopping => _stopping;
  bool get busy => _sending || _activeId != null;
  bool get hasEarlier => _hasEarlier;
  bool get loadingEarlier => _loadingEarlier;
  String? get error =>
      _error ??
      _draftError ??
      (hasPendingRemoval ? gatewayMessage(GatewayProblem.forgetKey) : null);

  bool _foreground = true;
  bool _disposed = false;
  int? _activeId;
  int _openGeneration = 0;
  int _configurationChanges = 0;
  int _watch = 0;
  int _standbyView = 0;
  bool _decidingStandby = false;
  int? _readInFlight;
  Timer? _timer;

  void editDraft(String id, String text) {
    if (canEditDraft && id == _conversationId) _draft.edit(id, text);
  }

  /// Snapshot the editor before showing a replacement prompt. A later edit
  /// (even back to the same text) or a round-trip to another chat invalidates it.
  ({bool hasDraft, bool hasSource, bool hasArchive, bool Function() apply})?
  prepareQuestionEdit(native.ChatTurn turn) {
    if (!canSwitch ||
        turn.conversationId != _conversationId ||
        turn.archived != null ||
        (turn.phase != native.ChatPhase.interrupted &&
            turn.phase != native.ChatPhase.stopped) ||
        turn.question.trim().isEmpty ||
        !_turns.contains(turn)) {
      return null;
    }
    final view = _openGeneration;
    final revision = _draft.revision;
    final sourceRevision = _sourceRevision;
    final archiveRevision = _archiveRevision;
    return (
      hasDraft: _draft.text.isNotEmpty,
      hasSource: _selectedSource != null,
      hasArchive: _archiveContext != null,
      apply: () {
        if (!canSwitch ||
            _openGeneration != view ||
            _conversationId != turn.conversationId ||
            _draft.revision != revision ||
            _sourceRevision != sourceRevision ||
            _archiveRevision != archiveRevision) {
          return false;
        }
        _setSelectedSource(null);
        _setArchiveContext(null);
        _draft.edit(turn.conversationId, turn.question);
        notifyListeners();
        return true;
      },
    );
  }

  void _draftStatus(DraftWriteFailure? failure) {
    if (_disposed || failure?.message == _draftError) return;
    _draftError = failure?.message;
    notifyListeners();
  }

  void _showView(native.ChatView view) {
    final id = view.conversationId;
    if (view.turns.any((t) => t.conversationId != id)) {
      throw StateError('Mismatched conversation snapshot');
    }
    if (_conversationId != id) _setSelectedSource(null);
    _conversationId = id;
    _title = view.title;
    _hasArchivedHistory = view.hasArchivedHistory;
    _runningConversationId = view.runningConversationId;
    _draft.restore(id, view.draft);
    _draftError = null;
    _turns
      ..clear()
      ..addAll(view.turns);
    _hasEarlier = view.turns.length == _pageSize;
    final latest = view.turns.lastOrNull;
    _latest.value = latest;
    _activeId = latest?.phase == native.ChatPhase.running ? latest!.id : null;
  }

  Future<List<native.ConversationSummary>> listConversations() async {
    if (!canSwitch) throw StateError('请等当前操作结束后再查看会话。');
    try {
      return await native.listConversations();
    } catch (_) {
      throw StateError('读不到会话列表，请检查存储空间后重试。');
    }
  }

  Future<void> newConversation() => _switchView(native.createConversation);

  Future<void> renameConversation(
    native.ConversationSummary original,
    String title,
  ) async {
    if (!canSwitch) throw StateError('请等当前操作结束后再修改会话名称。');
    final row = await native.renameConversation(
      conversationId: original.id,
      expectedTitle: original.title,
      newTitle: title,
    );
    if (row.id != original.id) {
      throw StateError('Unexpected renamed conversation');
    }
    if (!_disposed && _conversationId == row.id) {
      _title = row.title;
      notifyListeners();
    }
  }

  Future<void> switchConversation(String id) async {
    if (!canSwitch) throw StateError('请等当前操作结束后再切换会话。');
    if (id != _conversationId) {
      await _switchView(() async {
        final view = await native.selectConversation(conversationId: id);
        if (view.conversationId != id) throw StateError('Unexpected selection');
        return view;
      });
    }
  }

  Future<void> _switchView(Future<native.ChatView> Function() select) async {
    if (!canSwitch) throw StateError('请等当前操作结束后再切换会话。');
    _beginNavigation();
    var selected = false;
    try {
      await _draft.flush();
      if (_disposed) return;
      final view = await select();
      selected = true;
      if (!_disposed) {
        _showView(view);
        _gateway.connection = null;
        _gateway.connection = await gateway.gatewayConnection();
      }
    } on DraftWriteFailure catch (failure) {
      throw StateError(failure.message);
    } catch (error) {
      if (!selected && rustErrorCode(error) == 'busy') {
        const message = '请先结束当前任务，再切换或新建会话。';
        if (!_disposed) _error = message;
        throw StateError(message);
      }
      if (!_disposed) _needsReload('未能确认当前会话。请重新载入，已保存的记录不会被覆盖。');
      throw StateError('无法打开所选会话，请返回并重新载入。');
    } finally {
      _finishNavigation();
    }
  }

  void _beginNavigation() {
    _loading = true;
    _loadingEarlier = false;
    _openGeneration++;
    _setArchiveContext(null);
    _invalidateWatch();
    endDiscovery();
    _error = null;
    notifyListeners();
  }

  void _finishNavigation() {
    if (_disposed) return;
    _loading = false;
    notifyListeners();
    _observe();
  }

  Future<void> open() async {
    if (_disposed || _loading || _sending || _stopping || _changingConnection) {
      return;
    }
    _beginNavigation();
    try {
      await _draft.flush();
      if (_disposed) return;
      _ready = false;
      final path = await databasePath();
      await _ensureRust();
      if (_disposed) return;
      final view = await native.openChat(databasePath: path);
      if (_disposed) return;
      _showView(view);
      // Local metadata only. Reading history never decrypts a key or probes
      // an endpoint, even when the previous session was connected.
      try {
        await _gateway.reload();
        if (_disposed) return;
      } catch (_) {
        _gateway.connection = null;
        if (!_disposed) _error = '读不到已保存的模型连接。可以先阅读记录，重新载入后再发送。';
        return;
      }
      _ready = true;
    } on DraftWriteFailure {
      // Keep the dirty text and its owner; reopening can be tried again.
    } catch (_) {
      if (!_disposed) _error = '打不开本机对话。请检查存储空间后重试。';
    } finally {
      _finishNavigation();
    }
  }

  Future<void> loadEarlier() async {
    final id = _conversationId;
    if (!_ready ||
        _disposed ||
        _loading ||
        id == null ||
        !_hasEarlier ||
        _loadingEarlier) {
      return;
    }
    final generation = _openGeneration;
    _loadingEarlier = true;
    _error = null;
    notifyListeners();
    try {
      final page = await native.olderChatTurns(
        conversationId: id,
        beforeId: _turns.first.id,
      );
      if (_disposed || generation != _openGeneration) return;
      if (page.any((t) => t.conversationId != id)) {
        throw StateError('Unexpected page');
      }
      _turns.insertAll(0, page);
      _hasEarlier = page.length == _pageSize;
    } catch (_) {
      if (!_disposed && generation == _openGeneration) {
        _error = '暂时读不到更早的消息，可以再试一次。';
      }
    } finally {
      if (!_disposed && generation == _openGeneration) {
        _loadingEarlier = false;
        notifyListeners();
      }
    }
  }

  void endDiscovery() => _gateway.endDiscovery();

  Future<bool> hasSavedKey(String address) => _gateway.hasSavedKey(address);

  Future<String> savedUserAgent(String address) =>
      gateway.gatewayUserAgent(baseUrl: address);

  Future<void> saveUserAgent(
    String base,
    String userAgent,
    String revision, {
    required bool Function() stillViewing,
  }) => _changeConnection(() async {
    bool canRequest() => !_disposed && _foreground && stillViewing();
    if (!canRequest()) throw GatewayProblem.discoverAgain;
    final key = await _gateway.credentials.loadActiveKey(
      base,
      revision: revision,
    );
    if (!canRequest()) throw GatewayProblem.discoverAgain;
    if (await gateway.updateGatewayUserAgent(
      baseUrl: base,
      connectionRevision: revision,
      userAgent: userAgent,
      apiKey: key,
    )) {
      _gateway.endDiscovery();
      _setSelectedSource(null);
      _setArchiveContext(null);
      _gateway.connection = null;
      await _gateway.reload();
    }
  }, invalidateContext: false);

  Future<List<gateway.GatewayModel>> findModels(
    String address,
    String enteredKey, {
    String userAgent = '',
  }) async {
    if (!canConfigure) throw GatewayProblem.busy;
    return _gateway.findModels(address, enteredKey, userAgent);
  }

  Future<void> connectModel(
    String address,
    String enteredKey,
    String modelId, {
    String userAgent = '',
    bool makeDefault = true,
  }) async {
    await _changeConnection(
      () => _gateway.connect(
        address,
        enteredKey,
        modelId,
        userAgent,
        makeDefault: makeDefault,
      ),
    );
  }

  Future<List<gateway.GatewayConnection>> savedConnections() =>
      gateway.gatewayConnections();

  Future<gateway.GatewayCredentialSettings> credentialSettings(String base) =>
      _gateway.credentialSettings(base);

  Future<void> addCredential(
    String base,
    String label,
    String key,
    String revision,
  ) => _changeConnection(
    () => _gateway.addCredential(base, label, key, revision),
    invalidateContext: false,
  );

  Future<gateway.GatewayCredentialSwitchPreview> previewCredentialSwitch(
    String base,
    String id,
    String revision, {
    required bool Function() stillViewing,
  }) async {
    late final gateway.GatewayCredentialSwitchPreview preview;
    await _changeConnection(() async {
      preview = await _gateway.previewCredentialSwitch(
        base,
        id,
        revision,
        stillViewing: () => !_disposed && _foreground && stillViewing(),
      );
    }, invalidateContext: false);
    return preview;
  }

  Future<void> commitCredentialSwitch(String ticket, String modelId) =>
      _changeConnection(() async {
        if (_disposed || !_foreground) throw GatewayProblem.discoverAgain;
        await gateway.commitGatewayCredentialSwitch(
          ticket: ticket,
          modelId: modelId,
        );
        _setSelectedSource(null);
        _setArchiveContext(null);
        _gateway.connection = null;
        await _gateway.reload();
      }, invalidateContext: false);

  Future<void> discardCredentialSwitch(String ticket) => Future<void>.sync(
    () => gateway.discardGatewayCredentialSwitch(ticket: ticket),
  );

  Future<void> removeCredential(String base, String id, String revision) =>
      _changeConnection(
        () => _gateway.removeCredential(base, id, revision),
        invalidateContext: false,
      );

  Future<void> activateConnection(String base) =>
      _changeConnection(() => _gateway.activate(base));

  Future<void> removeConnection(String base) =>
      _changeConnection(() => _gateway.remove(base));

  Future<void> retryCredentialRemoval() => _changeConnection(
    _gateway.retryPendingRemovals,
    invalidateContext: false,
  );

  Future<gateway.GatewayRouting> routing() async {
    final id = _conversationId;
    if (!canConfigure || id == null) throw GatewayProblem.busy;
    return gateway.gatewayRouting(conversationId: id);
  }

  Future<void> applyRoute(
    gateway.GatewayRouting snapshot,
    gateway.GatewayRoute? route,
  ) async {
    if (snapshot.conversationId != _conversationId) throw GatewayProblem.busy;
    await _changeConnection(() async {
      _gateway.connection = await gateway.useGatewayRoute(
        conversationId: snapshot.conversationId,
        connectionRevision: snapshot.connectionRevision,
        route: route,
      );
    });
  }

  Future<void> applyImportedRoute(
    gateway.GatewayRouting snapshot,
    gateway.GatewayImportedRoute preview,
  ) async {
    if (snapshot.conversationId != _conversationId) throw GatewayProblem.busy;
    await _changeConnection(() async {
      _gateway.connection = await gateway.useImportedGatewayRoute(
        conversationId: snapshot.conversationId,
        connectionRevision: snapshot.connectionRevision,
        preview: preview,
      );
    });
  }

  Future<void> changeLibrary(Future<void> Function() change) =>
      _changeConnection(() async {
        await change();
        _gateway.connection = null;
        _gateway.connection = await gateway.gatewayConnection();
      });

  Future<void> refreshLibrary(
    String base, {
    required bool Function() stillViewing,
  }) => changeLibrary(() async {
    final id = _conversationId;
    bool canRequest() => !_disposed && _foreground && stillViewing();
    if (id == null || !canRequest()) throw GatewayProblem.discoverAgain;
    final snapshot = await gateway.gatewayRouting(conversationId: id);
    if (!snapshot.connections.any((profile) => profile.baseUrl == base) ||
        !canRequest()) {
      throw GatewayProblem.discoverAgain;
    }
    final key = await _gateway.credentials.loadActiveKey(
      base,
      revision: snapshot.connectionRevision,
    );
    if (!canRequest()) throw GatewayProblem.discoverAgain;
    await gateway.refreshGatewayLibrary(
      baseUrl: base,
      connectionRevision: snapshot.connectionRevision,
      apiKey: key,
    );
  });

  Future<void> checkModel(
    String base,
    String modelId, {
    required bool Function() stillViewing,
  }) => _changeConnection(() async {
    final id = _conversationId;
    bool canRequest() => !_disposed && _foreground && stillViewing();
    if (id == null || !canRequest()) throw GatewayProblem.discoverAgain;
    final snapshot = await gateway.gatewayRouting(conversationId: id);
    if (!snapshot.connections.any((profile) => profile.baseUrl == base) ||
        !canRequest()) {
      throw GatewayProblem.discoverAgain;
    }
    final key = await _gateway.credentials.loadActiveKey(
      base,
      revision: snapshot.connectionRevision,
    );
    if (!canRequest()) throw GatewayProblem.discoverAgain;
    await gateway.checkGatewayModel(
      baseUrl: base,
      modelId: modelId,
      connectionRevision: snapshot.connectionRevision,
      apiKey: key,
    );
  }, invalidateContext: false);

  Future<void> _changeConnection(
    Future<void> Function() change, {
    bool invalidateContext = true,
  }) async {
    if (!canConfigure) throw GatewayProblem.busy;
    _changingConnection = true;
    _configurationChanges++;
    if (invalidateContext) {
      _setSelectedSource(null);
      _setArchiveContext(null);
    }
    _error = null;
    notifyListeners();
    try {
      await change();
    } finally {
      _changingConnection = false;
      if (!_disposed) notifyListeners();
    }
  }

  Future<bool> send(String text) async {
    final id = _conversationId;
    if (!canConfigure || id == null || text.trim().isEmpty) return false;
    final selected = connection;
    if (selected == null) {
      _error = gatewayMessage(GatewayProblem.needConnection);
      notifyListeners();
      return false;
    }
    if (text.contains('\u0000')) {
      _error = '消息含有无法保存的空字符，请移除后再发。';
      notifyListeners();
      return false;
    }
    if (text.runes.length > 4000) {
      _error = '单条消息最多 4,000 个字符，请分开发送。';
      notifyListeners();
      return false;
    }
    _sending = true;
    final source = _selectedSource;
    final archive = _archiveContext;
    final version = _draft.revision;
    final firstTurn = _turns.isEmpty;
    _error = null;
    notifyListeners();
    try {
      final dispatch = await gateway.gatewayDispatch(conversationId: id);
      if (dispatch.connection != selected) throw StateError('Changed model');
      final String key;
      try {
        key = await _gateway.credentials.loadActiveKey(
          dispatch.connection.baseUrl,
          revision: dispatch.revision,
        );
      } catch (error) {
        if (!_disposed) _error = gatewayMessage(error);
        return false;
      }
      if (_disposed) return false;
      String? standbyKey;
      final standby = dispatch.standby;
      if (source == null &&
          archive == null &&
          standby != null &&
          standby.baseUrl != dispatch.connection.baseUrl) {
        try {
          standbyKey = await _gateway.credentials.loadActiveKey(
            standby.baseUrl,
            revision: dispatch.revision,
          );
        } on GatewayCredentialException {
          // Unavailable standby credentials never get replaced by the primary
          // key, and do not prevent trying the primary.
        }
      }
      if (_disposed || !_foreground) return false;
      final turn = await _draft.submit(id, text, version, () async {
        if (_disposed || !_foreground || id != _conversationId) {
          throw GatewayProblem.discoverAgain;
        }
        final reply = archive != null
            ? await native.sendChatWithArchive(
                conversationId: id,
                text: text,
                dispatch: dispatch,
                apiKey: key,
                ticket: archive.ticket,
                source: source,
              )
            : source == null
            ? await native.sendChat(
                conversationId: id,
                text: text,
                dispatch: dispatch,
                apiKey: key,
                standbyApiKey: standbyKey,
              )
            : await native.sendCitedChat(
                conversationId: id,
                text: text,
                dispatch: dispatch,
                apiKey: key,
                source: source,
              );
        if (reply.conversationId != id) throw StateError('Mismatched reply');
        return reply;
      });
      if (!_disposed) {
        _setSelectedSource(null);
        _setArchiveContext(null);
        _turns.add(turn);
        _latest.value = turn;
        _activeId = turn.phase == native.ChatPhase.running ? turn.id : null;
        _runningConversationId = _activeId == null ? null : id;
        if (firstTurn) unawaited(_updateTitle(id, _openGeneration));
      }
      return true;
    } on DraftWriteFailure {
      return false; // Failed before dispatch; the draft remains editable.
    } catch (error) {
      if (!_disposed) {
        switch (rustErrorCode(error)) {
          case 'busy':
          case 'binding':
            _error = gatewayMessage(error);
          case 'archive_context_stale':
            _setArchiveContext(null);
            _error = '迁入历史的选择已失效，消息没有发出。请重新选择后发送。';
          case 'archive_context_limit':
            _error = '待发送内容过长，消息没有发出。请缩短问题或移除引用或迁入历史。';
          default:
            final message = knownGatewayMessage(error) ?? '未能确认消息是否已保存。';
            _needsReload('$message 请重新载入对话核对，不会自动重发。');
        }
      }
      return false;
    } finally {
      if (!_disposed) {
        _sending = false;
        notifyListeners();
        _observe();
      }
    }
  }

  Future<void> _updateTitle(String id, int view) async {
    try {
      final rows = await native.listConversations();
      if (_disposed || view != _openGeneration || id != _conversationId) return;
      for (final entry in rows) {
        if (entry.id == id && entry.title != _title) {
          _title = entry.title;
          notifyListeners();
          break;
        }
      }
    } catch (_) {
      // The accepted turn is unaffected; reopening reads the persisted title.
    }
  }

  Future<bool> decideStandby(
    native.ChatTurn turn, {
    required bool allow,
    required bool Function() stillReviewing,
  }) async {
    final preview = turn.standbyConfirmation;
    if (preview == null || _decidingStandby) return false;
    final view = _standbyView, watch = _watch;
    bool current() =>
        !_disposed &&
        _foreground &&
        !_loading &&
        !_stopping &&
        _standbyView == view &&
        _watch == watch &&
        _conversationId == turn.conversationId &&
        _activeId == turn.id &&
        _latest.value?.standbyConfirmation == preview &&
        stillReviewing();
    if (!current()) return false;
    _decidingStandby = true;
    try {
      final key = allow
          ? await _gateway.credentials.loadActiveKey(preview.target.baseUrl)
          : null;
      if (!current()) return false;
      await native.decideChatStandby(
        conversationId: turn.conversationId,
        turnId: turn.id,
        ticket: preview.ticket,
        apiKey: key,
      );
      return true;
    } finally {
      _decidingStandby = false;
    }
  }

  Future<void> stop() async {
    final id = _activeId;
    final owner = _conversationId;
    if (_disposed || id == null || owner == null || _loading || _stopping) {
      return;
    }
    _invalidateWatch();
    _stopping = true;
    _error = null;
    notifyListeners();
    try {
      final turn = await native.stopChatTurn(conversationId: owner, turnId: id);
      if (!_disposed) _apply(turn);
    } catch (_) {
      if (!_disposed) _needsReload('还不能确认回复是否已停止。请重新打开对话核对。');
    } finally {
      if (!_disposed) {
        _stopping = false;
        notifyListeners();
        _observe();
      }
    }
  }

  void setForeground(bool visible) {
    if (_disposed || _foreground == visible) return;
    _foreground = visible;
    if (visible) {
      _observe();
    } else {
      _standbyView++;
      endDiscovery();
      _draft.checkpoint();
      _timer?.cancel();
    }
  }

  void _observe() {
    final id = _activeId;
    final owner = _conversationId;
    final watch = _watch;
    if (_disposed ||
        !_foreground ||
        !_ready ||
        _loading ||
        owner == null ||
        (id == null && !otherConversationRunning) ||
        _stopping ||
        _readInFlight == watch ||
        (_timer?.isActive ?? false)) {
      return;
    }
    _timer = Timer(
      Duration(milliseconds: id == null ? 1000 : 80),
      () => unawaited(_read(owner, id, watch)),
    );
  }

  Future<void> _read(String owner, int? id, int watch) async {
    _readInFlight = watch;
    try {
      if (id == null) {
        // Other conversation: check only whether a run still exists, never
        // fetch its text or give this composer the other turn's stop button.
        final running = await native.runningChatConversation();
        if (!_disposed &&
            watch == _watch &&
            running != _runningConversationId) {
          _runningConversationId = running;
          notifyListeners();
        }
        return;
      }
      final turn = await native.readChatTurn(conversationId: owner, turnId: id);
      if (_disposed || watch != _watch) return;
      _apply(turn);
      // The stream only repaints its own row. Structural changes wake the page.
      if (_activeId == null) notifyListeners();
    } catch (_) {
      if (!_disposed && watch == _watch) {
        _needsReload('暂时读不到最新回复。请重新打开对话，已保存的内容不会被覆盖。');
        notifyListeners();
      }
    } finally {
      if (_readInFlight == watch) _readInFlight = null;
      if (!_disposed && watch == _watch) _observe();
    }
  }

  void _apply(native.ChatTurn turn) {
    if (turn.conversationId != _conversationId ||
        _turns.isEmpty ||
        turn.id != _turns.last.id) {
      throw StateError('Unexpected active chat turn');
    }
    _turns.last = turn;
    _latest.value = turn;
    _activeId = turn.phase == native.ChatPhase.running ? turn.id : null;
    _runningConversationId = _activeId == null ? null : _conversationId;
  }

  void _invalidateWatch() {
    _watch++;
    _timer?.cancel();
  }

  void _needsReload(String message) {
    _invalidateWatch();
    _setArchiveContext(null);
    _ready = false;
    _activeId = null;
    _error = message;
  }

  @override
  void dispose() {
    _disposed = true;
    _setArchiveContext(null);
    _draft.checkpoint();
    endDiscovery();
    _invalidateWatch();
    _latest.dispose();
    super.dispose();
  }
}
