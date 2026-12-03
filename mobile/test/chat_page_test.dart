import 'dart:async';
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_rust_bridge/flutter_rust_bridge.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/features/appearance/appearance.dart';
import 'package:rsfl/features/appearance/isle_surface.dart';
import 'package:rsfl/features/chat/chat_composer.dart';
import 'package:rsfl/features/chat/chat_controller.dart';
import 'package:rsfl/main.dart';
import 'package:rsfl/src/rust/api/agent.dart';
import 'package:rsfl/src/rust/api/agent_workspace.dart';
import 'package:rsfl/src/rust/api/chat.dart';
import 'package:rsfl/src/rust/api/gateway.dart';
import 'package:rsfl/src/rust/api/library.dart';
import 'package:rsfl/src/rust/frb_generated.dart';

const _base = 'https://one.invalid/v1';
const _otherBase = 'https://one.invalid/other/v1';
const _model = 'workbuddy/chat';
const _otherModel = 'workbuddy-ai/other';
const _otherConnection = GatewayConnection(
  baseUrl: _otherBase,
  modelId: _otherModel,
);
const _otherRoute = GatewayRoute(
  id: 'alternate',
  name: '当前会话的路线',
  baseUrl: _otherBase,
  modelId: _otherModel,
  revision: 2,
);
const _agentScope = LibraryScope(id: 'scope', name: '合成工作区');
const _catalog = [
  GatewayModel(id: _model, name: 'Chat'),
  GatewayModel(id: _otherModel, name: 'Other'),
];

class _ChatApi extends Fake implements RustLibApi {
  late Completer<ChatTurn> accepted;
  late Completer<ChatTurn> pendingRead;
  int sends = 0;
  int reads = 0;
  String selected = 'a';
  String? running;
  final histories = <String, List<ChatTurn>>{};
  final drafts = <String, String>{};
  final titles = <String, String>{};
  int stops = 0;
  Object? draftFailure;
  Completer<void>? pendingSave;
  Completer<void>? pendingSelect;
  Completer<List<ChatTurn>>? pendingEarlier;
  List<ChatTurn> get history => histories['a']!;
  set history(List<ChatTurn> turns) => histories['a'] = turns;
  GatewayConnection? connection;
  GatewayRoute? pinnedRoute;
  GatewayRoute? routeTemplate;
  final otherProfiles = <String, GatewayConnection>{};
  Completer<void>? pendingRouting;
  final routingReads = <String>[];
  final libraryReads = <String>[];
  final removedConnections = <String>[];
  final slotsByBase = <String, List<GatewayCredentialSlot>>{};
  final credentialRemovals = <GatewayCredentialRemoval>[];
  int _nextSlot = 0;
  final discoveries = <(String, String)>[];
  String? discoveredBase;
  Completer<List<GatewayModel>>? nextDiscovery;
  (String, String, String)? destination;
  bool rejectSelection = false;
  bool hasArchive = false;
  final archiveSends = <String>[];
  final discardedPreviews = <String>[];
  bool failAgentHistory = false, loseNoteReceipt = false;
  AgentState? excerptTask, workspaceTask;
  final agentDecisions = <bool>[];
  final standbyDecisions = <(String, int, String, String?)>[];

  GatewayConnection? get effectiveConnection {
    final route = pinnedRoute;
    if (route == null) return connection;
    return route.baseUrl == connection?.baseUrl ||
            otherProfiles.containsKey(route.baseUrl)
        ? GatewayConnection(baseUrl: route.baseUrl, modelId: route.modelId)
        : null;
  }

  @override
  Future<LibraryScope> crateApiLibraryCurrentLibraryWorkspace() async =>
      _agentScope;

  @override
  Future<List<LibraryRow>> crateApiLibrarySearchLibrary({
    required String workspaceId,
    required String query,
    LibraryKind? kind,
  }) async {
    expect(workspaceId, _agentScope.id);
    return [];
  }

  @override
  Future<List<NoteTask>> crateApiLibraryNoteTasks({
    required String workspaceId,
  }) async {
    expect(workspaceId, _agentScope.id);
    return [];
  }

  @override
  Future<AgentRunPage> crateApiAgentAgentRunsPage({
    required String workspaceId,
    String? before,
  }) async {
    expect((workspaceId, before), (_agentScope.id, null));
    final rows = [
      if (excerptTask case final state?)
        AgentRunSummary(id: 'same-id', sourceTitle: '潮汐原文', state: state),
    ];
    return AgentRunPage(
      active: rows
          .where((row) => row.state == AgentState.awaitingApproval)
          .toList(),
      rows: rows,
    );
  }

  @override
  Future<AgentWorkspacePage> crateApiAgentWorkspaceWorkspaceAgentRunsPage({
    required String workspaceId,
    String? before,
  }) async {
    expect((workspaceId, before), (_agentScope.id, null));
    if (failAgentHistory) throw StateError('cannot read workspace task list');
    return AgentWorkspacePage(
      active: [],
      rows: [
        if (workspaceTask case final state?)
          AgentWorkspaceSummary(
            id: 'same-id',
            question: '什么时候低潮？',
            state: state,
            mode: WorkspaceAgentMode.answer,
          ),
      ],
    );
  }

  @override
  Future<AgentWorkspaceRun> crateApiAgentWorkspaceWorkspaceAgentRun({
    required String workspaceId,
    required String runId,
  }) async {
    expect((workspaceId, runId), (_agentScope.id, 'same-id'));
    return AgentWorkspaceRun(
      id: runId,
      question: '什么时候低潮？',
      connection: const GatewayConnection(baseUrl: _base, modelId: _model),
      state: workspaceTask!,
      mode: WorkspaceAgentMode.answer,
      sources: [],
      noteApprovals: [],
      canContinue: false,
    );
  }

  @override
  Future<AgentRun> crateApiAgentAgentRun({
    required String workspaceId,
    required String runId,
  }) async {
    expect((workspaceId, runId), (_agentScope.id, 'same-id'));
    return AgentRun(
      id: runId,
      workspaceId: workspaceId,
      conversationId: selected,
      connection: const GatewayConnection(baseUrl: _base, modelId: _model),
      sourceTitle: '潮汐原文',
      state: excerptTask!,
      note: NoteTask(
        id: 'note',
        title: '低潮时间',
        excerpt: '低潮在下午。',
        state: excerptTask == AgentState.awaitingApproval
            ? NoteState.proposed
            : NoteState.cancelled,
      ),
      canContinue: false,
    );
  }

  @override
  Future<AgentRun> crateApiAgentDecideAgentNote({
    required String workspaceId,
    required String runId,
    required bool allow,
  }) async {
    expect((workspaceId, runId), (_agentScope.id, 'same-id'));
    agentDecisions.add(allow);
    excerptTask = AgentState.receiptReady;
    if (loseNoteReceipt) throw StateError('decision reply lost');
    return crateApiAgentAgentRun(workspaceId: workspaceId, runId: runId);
  }

  @override
  Future<GatewayConnection?> crateApiGatewayGatewayConnection() async =>
      effectiveConnection;

  @override
  Future<GatewayConnection?> crateApiGatewayDefaultGatewayConnection() async =>
      connection;

  @override
  Future<GatewayRouting> crateApiGatewayGatewayRouting({
    required String conversationId,
  }) async {
    routingReads.add(conversationId);
    final effective = effectiveConnection;
    final template = routeTemplate;
    final snapshot = GatewayRouting(
      conversationId: conversationId,
      connectionRevision: 'fixture',
      defaultConnection: connection,
      effectiveConnection: effective,
      selectedRoute: pinnedRoute,
      routes: [?template],
      connections: [?connection, ...otherProfiles.values],
      primaryAvailability: GatewayRoutingPrimaryAvailability(
        defaultStatus: connection == null
            ? null
            : GatewayPrimaryStatus.available,
        selectedStatus: pinnedRoute == null
            ? null
            : effective == null
            ? GatewayPrimaryStatus.missingGateway
            : GatewayPrimaryStatus.available,
        templateStatuses: [
          if (template != null) GatewayPrimaryStatus.available,
        ],
      ),
    );
    if (pendingRouting case final pending?) await pending.future;
    return snapshot;
  }

  @override
  Future<GatewayConnection?> crateApiGatewayUseGatewayRoute({
    required String conversationId,
    required String connectionRevision,
    GatewayRoute? route,
  }) async {
    expect(
      (conversationId, connectionRevision, route),
      (selected, 'fixture', route == null ? null : routeTemplate),
    );
    pinnedRoute = route;
    return effectiveConnection;
  }

  @override
  Future<List<GatewayConnection>> crateApiGatewayGatewayConnections() async => [
    ?connection,
    ...otherProfiles.values,
  ];

  @override
  Future<GatewayCredentialSettings> crateApiGatewayGatewayCredentialSettings({
    required String baseUrl,
  }) async {
    final registered =
        connection?.baseUrl == baseUrl || otherProfiles.containsKey(baseUrl);
    final slots = slotsByBase[baseUrl] ?? const [];
    return GatewayCredentialSettings(
      revision: 'fixture',
      activeId: slots.isNotEmpty
          ? slots.last.id
          : (registered ? 'legacy' : 'anonymous'),
      registered: registered,
      slots: [
        if (registered && slots.isEmpty)
          const GatewayCredentialSlot(id: 'legacy', label: '原连接凭据'),
        ...slots,
      ],
    );
  }

  @override
  Future<String> crateApiGatewayNewGatewayCredentialId() async =>
      'key-${(++_nextSlot).toRadixString(16).padLeft(32, '0')}';

  @override
  Future<List<GatewayLibraryEntry>> crateApiGatewayGatewayLibrary({
    required String baseUrl,
  }) async {
    libraryReads.add(baseUrl);
    return [];
  }

  @override
  Future<String> crateApiGatewayGatewayUserAgent({
    required String baseUrl,
  }) async => '';

  @override
  Future<GatewayDispatch> crateApiGatewayGatewayDispatch({
    required String conversationId,
  }) async => GatewayDispatch(
    conversationId: conversationId,
    connection: effectiveConnection!,
    revision: 'fixture',
  );

  @override
  Future<String> crateApiGatewayNormalizeGateway({
    required String baseUrl,
  }) async => baseUrl.endsWith('/')
      ? baseUrl.substring(0, baseUrl.length - 1)
      : baseUrl;

  @override
  Future<List<GatewayModel>> crateApiGatewayDiscoverGateway({
    required String baseUrl,
    required String apiKey,
    String? userAgent,
    String? connectionRevision,
  }) async {
    discoveries.add((baseUrl, apiKey));
    final pending = nextDiscovery;
    nextDiscovery = null;
    final models = pending == null ? _catalog : await pending.future;
    discoveredBase = baseUrl;
    return models;
  }

  @override
  Future<GatewayConnection> crateApiGatewaySaveGatewayConnection({
    required String baseUrl,
    required String modelId,
    String? userAgent,
    required bool makeDefault,
    GatewayCredentialSlot? newCredential,
  }) async {
    if (rejectSelection || discoveredBase != baseUrl) {
      throw StateError('synthetic selection failure');
    }
    discoveredBase = null;
    final next = GatewayConnection(baseUrl: baseUrl, modelId: modelId);
    if (makeDefault) {
      if (connection case final old? when old.baseUrl != baseUrl) {
        otherProfiles[old.baseUrl] = old;
      }
      connection = next;
      otherProfiles.remove(baseUrl);
    } else {
      otherProfiles[baseUrl] = next;
    }
    if (newCredential != null) (slotsByBase[baseUrl] ??= []).add(newCredential);
    return next;
  }

  @override
  Future<void> crateApiGatewayRemoveGatewayConnection({
    required String baseUrl,
  }) async {
    final snapshot = await crateApiGatewayGatewayCredentialSettings(
      baseUrl: baseUrl,
    );
    removedConnections.add(baseUrl);
    otherProfiles.remove(baseUrl);
    if (connection?.baseUrl == baseUrl) connection = null;
    slotsByBase.remove(baseUrl);
    credentialRemovals.addAll(
      snapshot.slots.map(
        (slot) => GatewayCredentialRemoval(baseUrl: baseUrl, id: slot.id),
      ),
    );
  }

  @override
  Future<List<GatewayCredentialRemoval>>
  crateApiGatewayPendingGatewayCredentialRemovals() async =>
      List.of(credentialRemovals);

  @override
  Future<void> crateApiGatewayFinishGatewayCredentialRemoval({
    required String baseUrl,
    required String id,
  }) async {
    credentialRemovals.removeWhere(
      (entry) => entry.baseUrl == baseUrl && entry.id == id,
    );
  }

  void reset() {
    sends = 0;
    reads = 0;
    stops = 0;
    selected = 'a';
    running = null;
    drafts.clear();
    titles
      ..clear()
      ..['a'] = '新对话';
    histories.clear();
    draftFailure = null;
    pendingSave = null;
    pendingSelect = null;
    pendingEarlier = null;
    history = [];
    connection = const GatewayConnection(baseUrl: _base, modelId: _model);
    pinnedRoute = null;
    routeTemplate = null;
    pendingRouting = null;
    routingReads.clear();
    libraryReads.clear();
    otherProfiles.clear();
    removedConnections.clear();
    slotsByBase.clear();
    credentialRemovals.clear();
    discoveries.clear();
    discoveredBase = null;
    nextDiscovery = null;
    destination = null;
    rejectSelection = false;
    hasArchive = false;
    archiveSends.clear();
    discardedPreviews.clear();
    failAgentHistory = loseNoteReceipt = false;
    excerptTask = workspaceTask = null;
    agentDecisions.clear();
    standbyDecisions.clear();
  }

  @override
  Future<ChatView> crateApiChatOpenChat({required String databasePath}) async =>
      _view(selected);

  ChatView _view(String id) {
    final rows = histories[id]!;
    return ChatView(
      conversationId: id,
      title: titles[id]!,
      draft: drafts[id] ?? '',
      hasArchivedHistory: id == 'a' && hasArchive,
      turns: rows.skip(rows.length > 40 ? rows.length - 40 : 0).toList(),
      runningConversationId: running,
    );
  }

  @override
  Future<List<ConversationSummary>> crateApiChatListConversations() async =>
      titles.entries
          .map((e) => ConversationSummary(id: e.key, title: e.value))
          .toList();

  @override
  Future<ChatView> crateApiChatCreateConversation() async {
    selected = 'new-${histories.length}';
    histories[selected] = [];
    titles[selected] = '新对话';
    return _view(selected);
  }

  @override
  Future<ChatView> crateApiChatSelectConversation({
    required String conversationId,
  }) async {
    final wait = pendingSelect;
    pendingSelect = null;
    if (wait != null) await wait.future;
    return _view(selected = conversationId);
  }

  @override
  Future<void> crateApiChatSaveChatDraft({
    required String conversationId,
    required String text,
  }) async {
    final wait = pendingSave;
    pendingSave = null;
    if (wait != null) await wait.future;
    if (draftFailure case final Object failure) throw failure;
    drafts[conversationId] = text;
  }

  @override
  Future<String?> crateApiChatRunningChatConversation() async => running;

  @override
  Future<List<ChatTurn>> crateApiChatOlderChatTurns({
    required String conversationId,
    required int beforeId,
  }) async {
    final wait = pendingEarlier;
    if (wait != null) return wait.future;
    return histories[conversationId]!.where((t) => t.id < beforeId).toList();
  }

  @override
  Future<ArchiveContextPreview?> crateApiChatPreviewArchiveContext({
    required String conversationId,
  }) async => ArchiveContextPreview(
    ticket: 'preview-fixture',
    baseUrl: connection!.baseUrl,
    modelId: connection!.modelId,
    exchanges: const [ArchiveExchange(question: '原问题 甲', answer: '原回复 乙')],
  );

  @override
  Future<void> crateApiChatDiscardArchiveContext({
    required String ticket,
  }) async {
    discardedPreviews.add(ticket);
  }

  @override
  Future<ChatTurn> crateApiChatSendChatWithArchive({
    required String conversationId,
    required String text,
    required GatewayDispatch dispatch,
    required String apiKey,
    required String ticket,
    ChatSource? source,
  }) {
    archiveSends.add(ticket);
    return crateApiChatSendChat(
      conversationId: conversationId,
      text: text,
      dispatch: dispatch,
      apiKey: apiKey,
    );
  }

  @override
  Future<ChatTurn> crateApiChatSendChat({
    required String conversationId,
    required String text,
    required GatewayDispatch dispatch,
    required String apiKey,
    String? standbyApiKey,
  }) {
    sends++;
    destination = (
      dispatch.connection.baseUrl,
      dispatch.connection.modelId,
      apiKey,
    );
    accepted = Completer<ChatTurn>();
    return accepted.future.then((turn) {
      if (histories[conversationId]!.isEmpty) titles[conversationId] = text;
      histories[conversationId]!.add(turn);
      if (drafts[conversationId] == text) drafts[conversationId] = '';
      running = turn.phase == ChatPhase.running ? conversationId : null;
      return turn;
    });
  }

  @override
  Future<ChatTurn> crateApiChatReadChatTurn({
    required String conversationId,
    required int turnId,
  }) {
    reads++;
    pendingRead = Completer<ChatTurn>();
    return pendingRead.future;
  }

  @override
  Future<void> crateApiChatDecideChatStandby({
    required String conversationId,
    required int turnId,
    required String ticket,
    String? apiKey,
  }) async {
    standbyDecisions.add((conversationId, turnId, ticket, apiKey));
  }

  @override
  Future<ChatTurn> crateApiChatStopChatTurn({
    required String conversationId,
    required int turnId,
  }) async {
    stops++;
    running = null;
    return histories[conversationId]!.last = _turn(
      turnId,
      ChatPhase.stopped,
      owner: conversationId,
    );
  }
}

ChatTurn _turn(
  int id,
  ChatPhase phase, {
  String owner = 'a',
  String? modelId,
  String? issue,
}) => ChatTurn(
  id: id,
  conversationId: owner,
  question: '第 $id 条消息 🌊',
  answer: phase == ChatPhase.running ? '本' : '本机',
  phase: phase,
  modelId: modelId,
  issue: issue,
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final api = _ChatApi();
  const channel = MethodChannel('com.islemind.rsfl/gateway');
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  final keys = <String, String>{};
  final keyCalls = <(String, String)>[];
  String? failKeyOperation;
  setUpAll(() => RustLib.initMock(api: api));
  setUp(() {
    api.reset();
    keys.clear();
    keyCalls.clear();
    failKeyOperation = null;
    messenger.setMockMethodCallHandler(channel, (call) async {
      final address = call.arguments['baseUrl'] as String;
      final slot = call.arguments['credentialSlot'] as String?;
      final scope = slot == null ? address : '$address|$slot';
      keyCalls.add((call.method, address));
      if (call.method == failKeyOperation) {
        throw PlatformException(code: 'synthetic', message: 'PRIVATE_RESPONSE');
      }
      switch (call.method) {
        case 'hasKey':
          return keys.containsKey(scope);
        case 'loadKey':
          return keys[scope];
        case 'saveKey':
          expect(slot, startsWith('key-'));
          expect(keys, isNot(contains(scope)));
          keys[scope] = call.arguments['key'] as String;
          return null;
        case 'removeKey':
          keys.remove(scope);
          return null;
        default:
          throw UnsupportedError(call.method);
      }
    });
  });
  tearDown(() => messenger.setMockMethodCallHandler(channel, null));
  tearDownAll(RustLib.dispose);
  final input = find.byKey(const Key('chat-input'));
  final submit = find.byKey(const Key('chat-submit'));

  Future<ChatController> openPage(WidgetTester tester) async {
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pumpWidget(
      IsleMindApp(databasePath: () async => 'ui-fixture'),
    );
    await tester.pump();
    return tester.widget<ChatComposer>(find.byType(ChatComposer)).chat;
  }

  const oldSource = ChatSource(
    workspaceId: 'scope',
    itemId: 'old',
    title: '历史资料',
    revision: 1,
    offset: 0,
    excerpt: '不应带入下一问',
  );
  const pendingSource = ChatSource(
    workspaceId: 'scope',
    itemId: 'pending',
    title: '待发资料',
    revision: 1,
    offset: 0,
    excerpt: '本次另选的引用',
  );

  Future<void> taskMenu(WidgetTester tester, String item) async {
    await tester.tap(find.byTooltip('资料与更多'));
    await tester.pumpAndSettle();
    await tester.tap(find.text(item));
    await tester.pumpAndSettle();
  }

  testWidgets(
    'chat copies a draft into the agent without sharing attached context',
    (tester) async {
      const draft = '潮汐时间是几点？';
      final chat = await openPage(tester);
      await tester.enterText(input, draft);
      chat.selectSource(pendingSource);
      await tester.pump();
      await taskMenu(tester, '用资料助理提问');
      expect(find.text('工作区：合成工作区'), findsOneWidget);
      expect(find.widgetWithText(TextField, draft), findsOneWidget);
      expect(find.text(pendingSource.title), findsNothing);
      expect(find.text('选择可发送的摘录'), findsNothing);
      await tester.enterText(find.widgetWithText(TextField, draft), '只在助理改字');
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(tester.widget<TextField>(input).controller!.text, draft);
      expect(api.drafts['a'], draft);
      expect(chat.selectedSource, pendingSource);
      expect(api.sends, 0);
      expect(keyCalls, isEmpty);
    },
  );

  testWidgets('agent entry preserves an oversized draft for editing', (
    tester,
  ) async {
    final draft = '潮' * 601;
    await openPage(tester);
    await tester.enterText(input, draft);
    await taskMenu(tester, '用资料助理提问');
    expect(find.widgetWithText(TextField, draft), findsOneWidget);
    expect(find.text('问题最多 600 个字符，请先缩短。'), findsOneWidget);
    expect(api.drafts['a'], draft);
  });

  testWidgets('chat opens both task histories and can verify a denied save', (
    tester,
  ) async {
    api.workspaceTask = AgentState.interrupted;
    api.excerptTask = AgentState.awaitingApproval;
    api.loseNoteReceipt = true;
    await openPage(tester);
    await tester.enterText(input, '保留聊天草稿');
    await taskMenu(tester, 'Agent 任务');
    expect(api.drafts['a'], '保留聊天草稿');
    expect(find.text('工作区：合成工作区'), findsOneWidget);
    final workspace = find.text('什么时候低潮？');
    final excerpt = find.text('潮汐原文');
    final pendingApproval = find.text('摘录笔记建议 · 待你审批');
    expect(
      tester.getTopLeft(excerpt).dy,
      lessThan(tester.getTopLeft(workspace).dy),
    );
    expect(pendingApproval, findsOneWidget);

    await tester.tap(excerpt);
    await tester.pumpAndSettle();
    await tester.tap(find.text('拒绝保存'));
    await tester.pumpAndSettle();
    expect(find.text('核对结果'), findsOneWidget);
    expect(find.text('允许本次保存'), findsNothing);
    await tester.tap(find.text('核对结果'));
    await tester.pumpAndSettle();
    expect(api.agentDecisions, [false]);
    expect(find.text('允许本次保存'), findsNothing);
    expect(find.text('打开已保存笔记'), findsNothing);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(pendingApproval, findsNothing);
    await tester.tap(find.widgetWithText(ChoiceChip, '摘录笔记建议'));
    await tester.pumpAndSettle();
    expect(find.text('摘录笔记建议 · 可查看本机结果'), findsOneWidget);
    expect(api.sends, 0);
  });

  testWidgets(
    'library opens the same task page and manual notes stay separate',
    (tester) async {
      api.workspaceTask = AgentState.interrupted;
      await openPage(tester);
      await taskMenu(tester, '资料库与工作区');
      Future<void> libraryMenu(String item) async {
        await tester.tap(find.byTooltip('资料操作'));
        await tester.pumpAndSettle();
        await tester.tap(find.text(item));
        await tester.pumpAndSettle();
      }

      await libraryMenu('笔记任务');
      expect(find.text('此工作区还没有笔记任务。'), findsOneWidget);
      expect(find.text('什么时候低潮？'), findsNothing);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      await libraryMenu('Agent 任务');
      await tester.tap(find.text('什么时候低潮？'));
      await tester.pumpAndSettle();
      expect(find.text('资料问答'), findsOneWidget);
      expect(find.text('已中断，未自动续跑'), findsOneWidget);
      expect(api.agentDecisions, isEmpty);
      expect(api.sends, 0);
    },
  );

  testWidgets('only a successful read of both lists can show empty history', (
    tester,
  ) async {
    api.failAgentHistory = true;
    await openPage(tester);
    await taskMenu(tester, 'Agent 任务');
    final empty = find.text('此工作区还没有 Agent 任务。');
    expect(empty, findsNothing);
    expect(find.text('无法读取资料问答任务'), findsOneWidget);
    api.failAgentHistory = false;
    await tester.tap(find.text('无法读取资料问答任务'));
    await tester.pumpAndSettle();
    expect(empty, findsOneWidget);
  });

  testWidgets('imported context is reviewed, removable and sent only once', (
    tester,
  ) async {
    api.hasArchive = true;
    final chat = await openPage(tester);
    await tester.enterText(input, '追问');

    Future<void> preview() async {
      await tester.tap(find.byTooltip('资料与更多'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('附上迁入问答'));
      await tester.pumpAndSettle();
      expect(find.text('你：原问题 甲'), findsOneWidget);
      expect(find.text('回复：原回复 乙'), findsOneWidget);
      expect(find.text('发送至：$_model'), findsOneWidget);
      expect(find.text(_base), findsOneWidget);
    }

    await preview();
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(find.text('待发：1 轮迁入历史'), findsNothing);
    expect(api.discardedPreviews, ['preview-fixture']);
    expect(chat.draft, '追问');
    expect(api.sends, 0);

    await preview();
    await tester.tap(find.text('带入本次问题'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('移除本次迁入历史'));
    await tester.pumpAndSettle();
    expect(chat.archiveContext, isNull);
    expect(api.sends, 0);

    await preview();
    await tester.tap(find.text('带入本次问题'));
    await tester.pumpAndSettle();
    expect(find.text('待发：1 轮迁入历史'), findsOneWidget);
    expect(api.sends, 0);
    await tester.tap(submit);
    await tester.pump();
    expect(api.archiveSends, ['preview-fixture']);
    api.accepted.complete(_turn(42, ChatPhase.completed));
    await tester.pumpAndSettle();
    expect(chat.archiveContext, isNull);
    expect(chat.draft, isEmpty);
    await tester.enterText(input, '新问题');
    await tester.pump();
    await tester.tap(submit);
    await tester.pump();
    expect(api.archiveSends, ['preview-fixture']);
    expect(api.sends, 2);
    api.accepted.complete(_turn(43, ChatPhase.completed));
    await tester.pumpAndSettle();
  });

  testWidgets('both pending attachments fit above a landscape keyboard', (
    tester,
  ) async {
    api.hasArchive = true;
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(740, 360);
    addTearDown(tester.view.reset);
    final chat = await openPage(tester);
    chat.selectSource(pendingSource);
    final reviewed = await chat.prepareArchiveContext();
    expect(reviewed?.attach(), isTrue);
    await tester.enterText(input, '继续');
    tester.view.viewInsets = const FakeViewPadding(bottom: 235);
    await tester.pumpAndSettle();
    expect(find.byTooltip('移除本次引用').hitTestable(), findsOneWidget);
    expect(find.byTooltip('移除本次迁入历史').hitTestable(), findsOneWidget);
    expect(tester.getRect(submit).bottom, lessThanOrEqualTo(125));
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'reedit restores only the local question and waits for an explicit send',
    (tester) async {
      const archived = ChatTurn(
        id: -1,
        conversationId: 'a',
        question: '',
        answer: '导入的回复',
        phase: ChatPhase.interrupted,
        archived: ArchivedLine(isAssistant: true, citations: []),
      );
      const stopped = ChatTurn(
        id: 2,
        conversationId: 'a',
        question: '原来的提问',
        answer: '保留的半段回复',
        phase: ChatPhase.stopped,
        sources: [oldSource],
      );
      api.history = [archived, _turn(1, ChatPhase.completed), stopped];
      final chat = await openPage(tester);
      await tester.pumpAndSettle();
      expect(chat.prepareQuestionEdit(archived), isNull);
      expect(chat.prepareQuestionEdit(api.history[1]), isNull);
      final edit = find.text('重新编辑问题');
      expect(edit, findsOneWidget);
      await tester.ensureVisible(edit);
      await tester.tap(edit);
      await tester.pump();
      expect(
        tester.widget<TextField>(input).controller!.text,
        stopped.question,
      );
      expect(chat.selectedSource, isNull);
      expect(chat.turns.last, stopped);
      expect(api.sends, 0);
      expect(keyCalls, isEmpty);
      await tester.enterText(input, '用户后来修改的问题');
      await tester.pump(const Duration(milliseconds: 350));
      expect(api.drafts['a'], '用户后来修改的问题');
      expect(api.sends, 0);
      await tester.tap(submit);
      await tester.pump();
      expect(api.sends, 1);
      api.accepted.complete(_turn(3, ChatPhase.completed));
      await tester.pump();
    },
  );

  testWidgets(
    'reedit confirmation preserves or replaces the current draft and pending citation',
    (tester) async {
      api.history = [_turn(1, ChatPhase.interrupted)];
      api.drafts['a'] = '自己正在写的草稿';
      final chat = await openPage(tester);
      chat.selectSource(pendingSource);
      await tester.pumpAndSettle();
      final edit = find.text('重新编辑问题');
      await tester.tap(edit);
      await tester.pumpAndSettle();
      expect(find.textContaining('现有草稿会被替换'), findsOneWidget);
      expect(find.textContaining('当前待发引用会被移除'), findsOneWidget);
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
      expect(chat.draft, '自己正在写的草稿');
      expect(chat.selectedSource, same(pendingSource));
      await tester.tap(edit);
      await tester.pumpAndSettle();
      chat.editDraft('a', '中途修改');
      chat.editDraft('a', '自己正在写的草稿');
      await tester.tap(find.text('放入原问题'));
      await tester.pumpAndSettle();
      expect(chat.draft, '自己正在写的草稿');
      expect(chat.selectedSource, same(pendingSource));
      await tester.tap(edit);
      await tester.pumpAndSettle();
      await tester.tap(find.text('放入原问题'));
      await tester.pumpAndSettle();
      expect(chat.draft, api.history.single.question);
      expect(chat.selectedSource, isNull);
      expect(api.sends, 0);
      expect(keyCalls, isEmpty);
    },
  );

  testWidgets('reedit warnings and cancel are reachable at 200% over the IME', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(740, 360);
    addTearDown(tester.view.reset);
    tester.platformDispatcher.textScaleFactorTestValue = 2;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    api.history = [_turn(1, ChatPhase.interrupted)];
    api.drafts['a'] = '自己正在写的草稿';
    final chat = await openPage(tester);
    chat.selectSource(pendingSource);
    await tester.pumpAndSettle();
    final edit = find.text('重新编辑问题');
    await tester.ensureVisible(edit);
    await tester.tap(edit);
    tester.view.viewInsets = const FakeViewPadding(bottom: 235);
    await tester.pumpAndSettle();

    final warning = find.textContaining('现有草稿会被替换。当前待发引用会被移除。');
    expect(warning, findsOneWidget);
    await tester.ensureVisible(warning);
    await tester.pumpAndSettle();
    expect(warning.hitTestable(), findsOneWidget);
    expect(tester.getRect(warning).bottom, lessThanOrEqualTo(125));
    final cancel = find.text('取消');
    expect(cancel.hitTestable(), findsOneWidget);
    expect(find.bySemanticsLabel('取消'), findsOneWidget);
    expect(tester.takeException(), isNull);
    await tester.tap(cancel);
    await tester.pumpAndSettle();

    expect(chat.draft, '自己正在写的草稿');
    expect(chat.selectedSource, same(pendingSource));
    expect(api.sends, 0);
    expect(keyCalls, isEmpty);
  });

  testWidgets('standby target and scope can be read above a large IME', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(740, 360);
    addTearDown(tester.view.reset);
    tester.platformDispatcher.textScaleFactorTestValue = 2;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    api.history = const [
      ChatTurn(
        id: 1,
        conversationId: 'a',
        question: '待回答的问题',
        answer: '',
        phase: ChatPhase.running,
        standbyConfirmation: StandbyConfirmation(
          ticket: 'fixture-standby',
          target: GatewayConnection(baseUrl: _otherBase, modelId: _otherModel),
        ),
      ),
    ];
    api.running = 'a';
    await openPage(tester);
    await tester.pump();
    await tester.tap(find.text('审核备用模型'));
    tester.view.viewInsets = const FakeViewPadding(bottom: 235);
    await tester.pumpAndSettle();

    final scope = find.text('只发送本轮问题，不发送历史、引用或迁入问答。');
    final target = find.text('$_otherModel\n$_otherBase');
    for (final content in [target, scope]) {
      await tester.ensureVisible(content);
      await tester.pumpAndSettle();
      expect(content.hitTestable(), findsOneWidget);
      expect(tester.getRect(content).bottom, lessThanOrEqualTo(125));
    }
    final decline = find.text('不切换');
    expect(decline.hitTestable(), findsOneWidget);
    expect(find.text('允许本次').hitTestable(), findsOneWidget);
    expect(tester.takeException(), isNull);
    await tester.tap(decline);
    await tester.pumpAndSettle();

    expect(api.standbyDecisions, [('a', 1, 'fixture-standby', null)]);
    expect(api.sends, 0);
    expect(keyCalls, isEmpty);
  });

  testWidgets(
    'reedit cannot overwrite a newer citation or a conversation reopened while confirming',
    (tester) async {
      api.history = [_turn(1, ChatPhase.interrupted)];
      api.histories['b'] = [];
      api.titles['b'] = 'B';
      api.drafts['b'] = '另一个会话的草稿';
      final chat = await openPage(tester);
      chat.selectSource(pendingSource);
      final pending = chat.prepareQuestionEdit(chat.turns.single)!;
      expect(pending.hasDraft, isFalse);
      expect(pending.hasSource, isTrue);
      chat.selectSource(oldSource);
      expect(pending.apply(), isFalse);
      expect(chat.selectedSource, same(oldSource));
      chat.selectSource(pendingSource);
      expect(pending.apply(), isFalse);
      expect(chat.selectedSource, same(pendingSource));
      final previousView = chat.prepareQuestionEdit(chat.turns.single)!;
      await chat.switchConversation('b');
      expect(previousView.apply(), isFalse);
      expect(chat.draft, '另一个会话的草稿');
      await chat.switchConversation('a');
      expect(previousView.apply(), isFalse);
      expect(chat.draft, isEmpty);
      expect(api.sends, 0);
    },
  );

  testWidgets(
    'the idle draft has a visible edge against both adjacent surfaces',
    (tester) async {
      final chat = ChatController(databasePath: () async => 'ui-fixture');
      addTearDown(chat.dispose);
      await chat.open();
      final prefs = AppearanceController(const AppearanceStore());
      addTearDown(prefs.dispose);
      const channel = MethodChannel('com.islemind.rsfl/appearance');
      messenger.setMockMethodCallHandler(channel, (_) async => null);
      addTearDown(() => messenger.setMockMethodCallHandler(channel, null));
      final program = (await tester.runAsync(
        () => ui.FragmentProgram.fromAsset('shaders/isle_lens.frag'),
      ))!;
      final dock = GlobalKey();
      for (final material in IsleMaterial.values) {
        await prefs.change(material: material);
        for (final brightness in Brightness.values) {
          await tester.pumpWidget(
            AppearanceScope(
              controller: prefs,
              child: MaterialApp(
                theme: isleTheme(material, brightness),
                themeAnimationDuration: Duration.zero,
                home: Scaffold(
                  body: IsleScene(
                    preloadedProgram: program,
                    child: Align(
                      alignment: Alignment.bottomCenter,
                      child: RepaintBoundary(
                        key: dock,
                        child: ChatComposer(
                          chat: chat,
                          maxLines: 4,
                          chooseTarget: () async {},
                          compact: false,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          );
          await tester.pumpAndSettle();
          expect(tester.widget<TextField>(input).readOnly, isFalse);
          final bounds = tester
              .getRect(input)
              .shift(-tester.getTopLeft(find.byKey(dock)));
          final (lowest, shades) = (await tester.runAsync(() async {
            final image = await captureImage(tester.element(find.byKey(dock)));
            try {
              final bytes = (await image.toByteData(
                format: ui.ImageByteFormat.rawRgba,
              ))!;
              Color pixel(int x, int y) {
                final rgba = bytes.getUint32(4 * (y * image.width + x));
                return Color(0xff000000 | (rgba >>> 8));
              }

              final outside = <Color>{};
              var lowest = double.infinity;
              // Scan the straight edges only; rounded corners contain antialiasing.
              for (final (y, inward) in [
                (bounds.top.round(), 1),
                (bounds.bottom.round() - 1, -1),
              ]) {
                for (
                  var x = bounds.left.ceil() + 22;
                  x < bounds.right.floor() - 22;
                  x++
                ) {
                  final edge = pixel(x, y).computeLuminance();
                  final panel = pixel(x, y - inward);
                  outside.add(panel);
                  for (final neighbor in [panel, pixel(x, y + inward * 3)]) {
                    final l = neighbor.computeLuminance();
                    lowest = math.min(
                      lowest,
                      (math.max(edge, l) + .05) / (math.min(edge, l) + .05),
                    );
                  }
                }
              }
              return (lowest, outside.length);
            } finally {
              image.dispose();
            }
          }))!;
          if (material == IsleMaterial.glass) expect(shades, greaterThan(1));
          expect(
            lowest,
            greaterThanOrEqualTo(3),
            reason: '$material $brightness idle input',
          );
        }
      }
    },
  );

  testWidgets(
    'switch flushes only the old draft; reopening restores the last selection',
    (tester) async {
      api.drafts['a'] = '最初的 A';
      api.histories['b'] = [];
      api.titles['b'] = '另一段会话';
      api.drafts['b'] = 'B 的原稿';
      final chat = await openPage(tester);
      expect(tester.widget<TextField>(input).controller!.text, '最初的 A');
      final previousInput = tester.widget<TextField>(input).onChanged!;
      await tester.enterText(input, 'A 的修改🌊');
      final delayed = Completer<void>();
      api.pendingSave = delayed;
      final switching = chat.switchConversation('b');
      await tester.pump();
      expect(chat.canSwitch, isFalse);
      expect(api.selected, 'a');
      await expectLater(chat.newConversation(), throwsStateError);
      delayed.complete();
      await switching;
      await tester.pump();
      expect(chat.title, '另一段会话');
      expect(tester.widget<TextField>(input).controller!.text, 'B 的原稿');
      expect(api.drafts['a'], 'A 的修改🌊');
      previousInput('迟到的 A 输入');
      expect(chat.draft, 'B 的原稿');
      await tester.enterText(input, 'B 的新稿');
      chat.setForeground(false);
      await tester.pump();
      expect(api.drafts, {'a': 'A 的修改🌊', 'b': 'B 的新稿'});
      await tester.pumpWidget(const SizedBox());
      final reopened = await openPage(tester);
      expect(reopened.conversationId, 'b');
      expect(tester.widget<TextField>(input).controller!.text, 'B 的新稿');
      await reopened.switchConversation('a');
      await tester.pump();
      expect(tester.widget<TextField>(input).controller!.text, 'A 的修改🌊');
      expect(api.sends, 0);
      expect(api.discoveries, isEmpty);
    },
  );

  testWidgets(
    'a background reply blocks sending, not drafts or switching; stale reads stay in A',
    (tester) async {
      api.history = List.generate(
        41,
        (i) => _turn(i + 1, i == 40 ? ChatPhase.running : ChatPhase.completed),
      );
      api.running = 'a';
      final chat = await openPage(tester);
      final delayedPage = Completer<List<ChatTurn>>();
      api.pendingEarlier = delayedPage;
      final readingPage = chat.loadEarlier();
      await tester.pump(const Duration(milliseconds: 100));
      expect(api.reads, 1);
      await chat.newConversation();
      await tester.pump();
      expect(chat.conversationId, 'new-1');
      expect(chat.busy, isFalse);
      expect(chat.canConfigure, isFalse);
      final field = tester.widget<TextField>(input);
      expect(field.readOnly, isFalse);
      await tester.enterText(input, '属于新会话的草稿');
      await tester.pump();
      expect(tester.widget<IconButton>(submit).tooltip, isNot('停止'));
      expect(tester.widget<IconButton>(submit).onPressed, isNull);
      await chat.stop();
      expect(api.stops, 0);
      api.pendingRead.complete(_turn(41, ChatPhase.running));
      delayedPage.complete([_turn(1, ChatPhase.completed)]);
      await readingPage;
      await tester.pump();
      expect(chat.turns, isEmpty);
      expect(chat.latestTurn.value, isNull);
      api.running = null;
      api.history.last = _turn(41, ChatPhase.completed);
      await tester.pump(const Duration(seconds: 1));
      await tester.pump();
      expect(chat.canConfigure, isTrue);
      expect(tester.widget<IconButton>(submit).onPressed, isNotNull);
      expect(api.sends, 0);
      await chat.switchConversation('a');
      await tester.pump();
      expect(chat.turns.last.phase, ChatPhase.completed);
      expect(chat.draft, isEmpty);
      expect(api.drafts['new-1'], '属于新会话的草稿');
    },
  );

  testWidgets(
    'editing back to identical text during acceptance preserves the newer persisted draft',
    (tester) async {
      final chat = await openPage(tester);
      const original = '相同的字是另一份草稿';
      await tester.enterText(input, original);
      await tester.pump();
      await tester.tap(submit);
      await tester.pump();
      expect(api.sends, 1);
      await expectLater(chat.newConversation(), throwsStateError);
      await tester.enterText(input, '中间版本');
      await tester.enterText(input, original);
      api.accepted.complete(_turn(1, ChatPhase.completed));
      await tester.pump();
      expect(chat.title, original);
      expect(chat.draft, original);
      expect(api.drafts['a'], original);
      await chat.open();
      await tester.pump();
      expect(tester.widget<TextField>(input).controller!.text, original);
      expect(api.sends, 1);
    },
  );

  testWidgets(
    'a draft write failure prevents switching or sending and can be recovered',
    (tester) async {
      final chat = await openPage(tester);
      await tester.enterText(input, '还未保存');
      api.draftFailure = StateError('fixture storage failure');
      await expectLater(chat.newConversation(), throwsStateError);
      expect(await chat.send('还未保存'), isFalse);
      expect(chat.conversationId, 'a');
      expect(chat.draft, '还未保存');
      expect(chat.error, contains('草稿未能保存'));
      expect(api.sends, 0);
      api.draftFailure = null;
      await chat.newConversation();
      await tester.pump();
      expect(api.drafts['a'], '还未保存');
      expect(chat.draft, isEmpty);
      expect(chat.error, isNull);
    },
  );

  testWidgets('a remounted page waits for the outgoing editor to save', (
    tester,
  ) async {
    await openPage(tester);
    await tester.enterText(input, '最后一次编辑');
    final delayed = Completer<void>();
    api.pendingSave = delayed;
    await tester.pumpWidget(const SizedBox());
    final next = await openPage(tester);
    expect(next.ready, isFalse);
    delayed.complete();
    await tester.pumpAndSettle();
    expect(next.draft, '最后一次编辑');
    expect(tester.widget<TextField>(input).controller!.text, '最后一次编辑');
    expect(api.sends, 0);
  });

  test('oversize drafts stay editable until the user shortens them', () async {
    final chat = ChatController(databasePath: () async => 'ui-fixture');
    addTearDown(chat.dispose);
    await chat.open();
    final original = '🌊' * 65537;
    chat.editDraft('a', original);
    api.draftFailure = AnyhowException('draft_limit');
    await expectLater(chat.newConversation(), throwsStateError);
    expect(chat.error, contains('请缩短'));
    expect(chat.draft, original);
    api.draftFailure = null;
    chat.editDraft('a', '已缩短');
    await chat.newConversation();
    expect(api.drafts['a'], '已缩短');
  });

  test('only the fixed native issue codes become error guidance', () {
    final generic = gatewayMessage('PRIVATE_RESPONSE');
    expect(generic, isNot(contains('PRIVATE_RESPONSE')));
    final known = {
      for (final code in [
        'endpoint',
        'auth',
        'model',
        'network',
        'timeout',
        'rate',
        'limit',
        'stream',
        'busy',
        'binding',
      ])
        gatewayMessage(AnyhowException(code)),
    };
    expect(known.length, 10);
    expect(known, isNot(contains(generic)));
    expect(gatewayMessage(AnyhowException('auth: PRIVATE_RESPONSE')), generic);
  });

  testWidgets(
    'offline history is readable; opening settings never sends a draft',
    (tester) async {
      api.connection = null;
      api.history = [
        _turn(1, ChatPhase.completed),
        _turn(
          2,
          ChatPhase.interrupted,
          modelId: _otherModel,
          issue: 'PRIVATE_RESPONSE',
        ),
      ];
      await tester.pumpWidget(
        IsleMindApp(databasePath: () async => 'ui-fixture'),
      );
      await tester.pumpAndSettle();
      expect(find.text('本地演示'), findsOneWidget);
      expect(find.text(_otherModel), findsOneWidget);
      expect(find.textContaining('PRIVATE_RESPONSE'), findsNothing);
      expect(keyCalls, isEmpty);
      expect(api.discoveries, isEmpty);
      await tester.enterText(input, '留在本机的草稿');
      await tester.pump();
      expect(tester.widget<IconButton>(submit).tooltip, '选择模型');
      await tester.tap(submit);
      await tester.pumpAndSettle();
      expect(find.text('模型连接'), findsOneWidget);
      final nav = tester.state<NavigatorState>(find.byType(Navigator).first);
      expect(nav.canPop(), isTrue);
      nav.pop();
      await tester.pumpAndSettle();
      expect(tester.widget<TextField>(input).controller!.text, '留在本机的草稿');
      expect(api.sends, 0);
      expect(api.discoveries, isEmpty);
    },
  );

  testWidgets(
    'the connected chat header opens the current conversation route',
    (tester) async {
      final chat = await openPage(tester);
      await tester.pumpAndSettle();
      await tester.enterText(input, '还没发送');
      await tester.tap(find.byKey(const Key('chat-connection')));
      await tester.pumpAndSettle();

      expect(find.text('会话路由'), findsOneWidget);
      expect(find.text('默认模型'), findsOneWidget);
      expect(api.routingReads, isNotEmpty);
      expect(api.routingReads, everyElement('a'));
      expect(api.sends, 0);
      expect(api.discoveries, isEmpty);
      expect(keyCalls, isEmpty);
      tester.state<NavigatorState>(find.byType(Navigator).first).pop();
      await tester.pumpAndSettle();
      expect(chat.draft, '还没发送');

      await taskMenu(tester, '模型连接');
      expect(find.text('模型连接'), findsOneWidget);
      expect(find.byKey(const Key('gateway-address')), findsOneWidget);
      expect(api.sends, 0);
    },
  );

  testWidgets('a saved non-default connection still opens routing', (
    tester,
  ) async {
    api.connection = null;
    api.otherProfiles[_otherBase] = _otherConnection;
    await openPage(tester);
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('chat-connection')));
    await tester.pumpAndSettle();

    expect(find.text('会话路由'), findsOneWidget);
    expect(find.byKey(const Key('gateway-address')), findsNothing);
    expect(keyCalls, isEmpty);
    expect(api.sends, 0);
  });

  testWidgets(
    'selecting a route changes only the next explicitly sent target',
    (tester) async {
      api.otherProfiles[_otherBase] = _otherConnection;
      api.routeTemplate = _otherRoute;
      keys[_base] = 'default-fixture-key';
      keys[_otherBase] = 'selected-fixture-key';
      final chat = await openPage(tester);
      await tester.pumpAndSettle();
      await tester.enterText(input, '仍由我决定发送');
      await tester.tap(find.byKey(const Key('chat-connection')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('当前会话的路线'));
      await tester.pumpAndSettle();

      expect(find.text('WorkBuddy AI · other'), findsOneWidget);
      expect(chat.draft, '仍由我决定发送');
      expect(chat.defaultConnection?.baseUrl, _base);
      expect(api.sends, 0);
      expect(keyCalls, isEmpty);

      await tester.tap(submit);
      await tester.pump();
      expect(api.sends, 1);
      expect(api.destination, (
        _otherBase,
        _otherModel,
        'selected-fixture-key',
      ));
      expect(keyCalls, [('loadKey', _otherBase)]);
      api.accepted.complete(
        _turn(1, ChatPhase.completed, modelId: _otherModel),
      );
      await tester.pumpAndSettle();
    },
  );

  for (final connected in [true, false]) {
    testWidgets('the model library keeps the pinned URL (saved: $connected)', (
      tester,
    ) async {
      api.pinnedRoute = const GatewayRoute(
        id: 'pinned',
        name: '当前固定路由',
        baseUrl: _otherBase,
        modelId: _otherModel,
        revision: 1,
      );
      if (connected) {
        api.otherProfiles[_otherBase] = _otherConnection;
      }
      await openPage(tester);
      await tester.pumpAndSettle();
      await taskMenu(tester, '模型库');

      expect(find.text('模型库'), findsOneWidget);
      final dropdown = tester.widget<DropdownButton<String>>(
        find.byType(DropdownButton<String>),
      );
      expect(dropdown.value, connected ? _otherBase : null);
      if (connected) {
        expect(api.libraryReads, [_otherBase]);
        expect(
          tester.widget<TextField>(find.byType(TextField)).controller!.text,
          isEmpty,
        );
      } else {
        expect(find.text('网关未连接：$_otherBase'), findsOneWidget);
        expect(api.libraryReads, isEmpty);
      }
      expect(keyCalls, isEmpty);
      expect(api.discoveries, isEmpty);
      expect(api.sends, 0);
    });
  }

  for (final leavePage in [false, true]) {
    testWidgets('a pending target lookup is discarded after navigation '
        '(page covered: $leavePage)', (tester) async {
      final chat = await openPage(tester);
      await tester.pumpAndSettle();
      final pending = api.pendingRouting = Completer<void>();
      await tester.tap(find.byKey(const Key('chat-connection')));
      await tester.pump();
      expect(api.routingReads, ['a']);
      if (leavePage) {
        await tester.tap(find.byKey(const Key('chat-conversations')));
      } else {
        await chat.newConversation();
      }
      await tester.pumpAndSettle();
      pending.complete();
      await tester.pumpAndSettle();

      expect(find.text('会话路由'), findsNothing);
      expect(find.byKey(const Key('gateway-address')), findsNothing);
      expect(keyCalls, isEmpty);
      expect(api.sends, 0);
    });
  }

  testWidgets(
    'returning to the same chat invalidates a pending target lookup',
    (tester) async {
      final chat = await openPage(tester);
      await tester.pumpAndSettle();
      final pending = api.pendingRouting = Completer<void>();
      final target = find.byKey(const Key('chat-connection'));
      await tester.tap(target);
      await tester.pump();
      expect(api.routingReads, ['a']);

      await chat.newConversation();
      await chat.switchConversation('a');
      await tester.pumpAndSettle();
      pending.complete();
      await tester.pumpAndSettle();
      expect(find.text('会话路由'), findsNothing);

      await tester.tap(target);
      await tester.pumpAndSettle();
      expect(find.text('会话路由'), findsOneWidget);
      expect(keyCalls, isEmpty);
      expect(api.sends, 0);
    },
  );

  testWidgets('changing the route invalidates a pending model library lookup', (
    tester,
  ) async {
    api.otherProfiles[_otherBase] = _otherConnection;
    api.routeTemplate = _otherRoute;
    final chat = await openPage(tester);
    await tester.pumpAndSettle();
    final before = await chat.routing();
    final pending = api.pendingRouting = Completer<void>();
    await taskMenu(tester, '模型库');
    expect(api.routingReads, ['a', 'a']);
    await chat.applyRoute(before, _otherRoute);

    pending.complete();
    await tester.pumpAndSettle();
    expect(find.text('模型库'), findsNothing);
    expect(api.libraryReads, isEmpty);

    await taskMenu(tester, '模型库');
    expect(find.text('模型库'), findsOneWidget);
    expect(api.libraryReads, [_otherBase]);
    expect(keyCalls, isEmpty);
    expect(api.sends, 0);
  });

  testWidgets('routing and connection setup are in the 200% compact menu', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(740, 360);
    addTearDown(tester.view.reset);
    tester.platformDispatcher.textScaleFactorTestValue = 2;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    await openPage(tester);
    await tester.pumpAndSettle();

    final menu = find.byKey(const Key('chat-compact-menu'));
    for (final label in ['会话路由', '模型连接']) {
      tester.view.viewInsets = const FakeViewPadding(bottom: 235);
      await tester.pumpAndSettle();
      await tester.tap(menu);
      await tester.pumpAndSettle();
      final choice = find.text(label);
      await tester.ensureVisible(choice);
      await tester.pumpAndSettle();
      expect(choice.hitTestable(), findsOneWidget);
      await tester.tap(choice);
      tester.view.resetViewInsets();
      await tester.pumpAndSettle();
      expect(find.text(label), findsOneWidget);
      expect(tester.takeException(), isNull);
      tester.state<NavigatorState>(find.byType(Navigator).first).pop();
      await tester.pumpAndSettle();
    }
    expect(api.sends, 0);
  });

  testWidgets(
    'an unavailable route can be replaced without sending the draft',
    (tester) async {
      api.pinnedRoute = const GatewayRoute(
        id: 'retired',
        name: '之前的方案',
        baseUrl: _otherBase,
        modelId: _otherModel,
        revision: 2,
      );
      await tester.pumpWidget(
        IsleMindApp(databasePath: () async => 'ui-fixture'),
      );
      await tester.pumpAndSettle();
      await tester.enterText(input, '保留原草稿');
      await tester.pump();
      await tester.tap(submit);
      await tester.pumpAndSettle();
      expect(find.text('会话路由'), findsOneWidget);
      expect(find.textContaining('网关未连接'), findsOneWidget);
      expect(find.byKey(const Key('gateway-address')), findsNothing);
      await tester.tap(find.text('默认模型'));
      await tester.pumpAndSettle();
      expect(find.text('WorkBuddy · chat'), findsOneWidget);
      expect(tester.widget<TextField>(input).controller!.text, '保留原草稿');
      expect(keyCalls, isEmpty);
      expect(api.discoveries, isEmpty);
      expect(api.sends, 0);
    },
  );

  testWidgets(
    'choosing a model returns to the unsent draft and updates the header',
    (tester) async {
      api.connection = null;
      await tester.pumpWidget(
        IsleMindApp(databasePath: () async => 'ui-fixture'),
      );
      await tester.pumpAndSettle();
      await tester.enterText(input, '确认后也不自动发');
      await tester.tap(find.byKey(const Key('chat-connection')));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const Key('gateway-address')),
        _otherBase,
      );
      await tester.enterText(
        find.byKey(const Key('gateway-key')),
        'fixture-only',
      );
      final discover = find.byKey(const Key('gateway-discover'));
      await tester.ensureVisible(discover);
      await tester.tap(discover);
      await tester.pumpAndSettle();
      final choice = find.byKey(const ValueKey(_otherModel));
      await tester.ensureVisible(choice);
      await tester.tap(choice);
      await tester.pump();
      final use = find.byKey(const Key('gateway-use'));
      await tester.ensureVisible(use);
      await tester.tap(use);
      await tester.pumpAndSettle();
      expect(find.text('WorkBuddy AI · other'), findsOneWidget);
      expect(tester.widget<TextField>(input).controller!.text, '确认后也不自动发');
      expect(api.sends, 0);
      expect(api.discoveries, [(_otherBase, 'fixture-only')]);
      await tester.tap(submit);
      await tester.pump();
      expect(api.sends, 1);
      expect(api.destination, (_otherBase, _otherModel, 'fixture-only'));
      api.accepted.complete(
        _turn(1, ChatPhase.completed, modelId: _otherModel),
      );
      await tester.pumpAndSettle();
      expect(tester.widget<TextField>(input).controller!.text, isEmpty);
      expect(find.text(_otherModel), findsOneWidget);
    },
  );

  testWidgets(
    'inaccessible credential never falls back to sending without it',
    (tester) async {
      failKeyOperation = 'loadKey';
      await tester.pumpWidget(
        IsleMindApp(databasePath: () async => 'ui-fixture'),
      );
      await tester.pumpAndSettle();
      expect(keyCalls, isEmpty);
      await tester.enterText(input, '未发送');
      await tester.pump();
      await tester.tap(submit);
      await tester.pumpAndSettle();
      expect(api.sends, 0);
      expect(find.textContaining('无法安全读取'), findsOneWidget);
      expect(find.textContaining('PRIVATE_RESPONSE'), findsNothing);
      expect(tester.widget<TextField>(input).controller!.text, '未发送');
    },
  );

  testWidgets('a missing named key cannot fall back to the legacy key', (
    tester,
  ) async {
    keys[_base] = 'unrelated-legacy-key';
    api.slotsByBase[_base] = [
      GatewayCredentialSlot(
        id: await api.crateApiGatewayNewGatewayCredentialId(),
        label: '丢失的密钥',
      ),
    ];
    final chat = await openPage(tester);
    await tester.pumpAndSettle();
    expect(await chat.send('still private'), isFalse);
    expect(api.sends, 0);
    expect(chat.error, contains('无法安全读取'));
    expect(keyCalls, [('loadKey', _base)]);
  });

  test(
    'only a discovery of this endpoint, key and model can be selected',
    () async {
      final chat = ChatController(databasePath: () async => 'ui-fixture');
      addTearDown(chat.dispose);
      keys[_base] = 'fixture-old';
      await chat.open();
      expect(await chat.hasSavedKey('$_base/'), isTrue);
      expect(keyCalls, [('hasKey', _base)]);
      await chat.findModels(_otherBase, '');
      expect(api.discoveries.single, (_otherBase, ''));
      await expectLater(
        chat.connectModel(_base, '', _model),
        throwsA(anything),
      );
      await chat.findModels(_base, 'fixture-new');
      await expectLater(
        chat.connectModel(_base, 'fixture-different', _model),
        throwsA(anything),
      );
      expect(keys[_base], 'fixture-old');
      await chat.findModels(_base, '');
      keys[_base] = 'fixture-changed-outside-form';
      await expectLater(
        chat.connectModel(_base, '', _model),
        throwsA(anything),
      );
      await chat.findModels(_base, 'fixture-new');
      await expectLater(
        chat.connectModel(_base, 'fixture-new', 'not-listed'),
        throwsA(anything),
      );
      await chat.findModels(_base, 'fixture-new');
      await chat.connectModel('$_base/', 'fixture-new', _otherModel);
      expect(chat.connection?.modelId, _otherModel);
      final active = api.slotsByBase[_base]!.single.id;
      expect(keys, {
        _base: 'fixture-changed-outside-form',
        '$_base|$active': 'fixture-new',
      });
      expect(api.sends, 0);
    },
  );

  test('a late catalog cannot supersede a newer discovery', () async {
    final chat = ChatController(databasePath: () async => 'ui-fixture');
    addTearDown(chat.dispose);
    await chat.open();
    final delayed = Completer<List<GatewayModel>>();
    api.nextDiscovery = delayed;
    final first = chat.findModels(_base, 'fixture-old');
    await Future<void>.delayed(Duration.zero);
    expect(api.discoveries.length, 1);
    final second = chat.findModels(_otherBase, 'fixture-new');
    final rejected = expectLater(first, throwsA(anything));
    delayed.complete(_catalog);
    await rejected;
    await second;
    await chat.connectModel(_otherBase, 'fixture-new', _otherModel);
    expect(chat.connection?.baseUrl, _otherBase);
    expect(keys.containsKey(_base), isFalse);
  });

  test(
    'disconnect remains effective when key removal fails; retry is local',
    () async {
      final chat = ChatController(databasePath: () async => 'ui-fixture');
      addTearDown(chat.dispose);
      keys[_base] = 'fixture-only';
      await chat.open();
      failKeyOperation = 'removeKey';
      await expectLater(chat.removeConnection(_base), throwsA(anything));
      expect(api.connection, isNull);
      expect(chat.connection, isNull);
      expect(chat.error, contains('密钥已停止使用'));
      final reopened = ChatController(databasePath: () async => 'ui-fixture');
      addTearDown(reopened.dispose);
      await reopened.open();
      expect(reopened.error, contains('重试移除密钥'));
      expect(await reopened.send('must remain offline'), isFalse);
      expect(api.sends, 0);
      failKeyOperation = null;
      await reopened.retryCredentialRemoval();
      expect(keys, isEmpty);
      expect(reopened.hasPendingRemoval, isFalse);
      expect(api.discoveries, isEmpty);
    },
  );

  test(
    'failed selection cannot use a replacement key in the old context',
    () async {
      final chat = ChatController(databasePath: () async => 'ui-fixture');
      addTearDown(chat.dispose);
      keys[_base] = 'fixture-before';
      await chat.open();
      await chat.findModels(_base, 'fixture-after');
      api.rejectSelection = true;
      await expectLater(
        chat.connectModel(_base, 'fixture-after', _model),
        throwsA(anything),
      );
      expect(api.connection?.baseUrl, _base);
      expect(chat.connection?.baseUrl, _base);
      expect(keys, {_base: 'fixture-before'});
      expect(api.sends, 0);
    },
  );

  test(
    'failed setup preserves the isolated connection and its prior key',
    () async {
      final chat = ChatController(databasePath: () async => 'ui-fixture');
      addTearDown(chat.dispose);
      keys[_base] = 'default-key';
      await chat.open();
      await chat.findModels(_otherBase, 'isolated-old');
      await chat.connectModel(
        _otherBase,
        'isolated-old',
        _otherModel,
        makeDefault: false,
      );
      expect(chat.defaultConnection?.baseUrl, _base);
      expect(api.otherProfiles[_otherBase]?.modelId, _otherModel);

      await chat.findModels(_otherBase, 'isolated-new');
      api.rejectSelection = true;
      await expectLater(
        chat.connectModel(
          _otherBase,
          'isolated-new',
          _otherModel,
          makeDefault: false,
        ),
        throwsA(anything),
      );
      expect(api.removedConnections, isEmpty);
      expect(api.otherProfiles[_otherBase]?.modelId, _otherModel);
      final active = api.slotsByBase[_otherBase]!.single.id;
      expect(keys, {
        _base: 'default-key',
        '$_otherBase|$active': 'isolated-old',
      });
      expect(chat.connection?.baseUrl, _base);
      expect(chat.defaultConnection?.baseUrl, _base);
      expect(api.sends, 0);
    },
  );

  testWidgets('keeps the next draft and ignores a late read after stop', (
    tester,
  ) async {
    var firstOpen = true;
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pumpWidget(
      IsleMindApp(
        databasePath: () async {
          if (firstOpen) {
            firstOpen = false;
            throw StateError('storage unavailable');
          }
          return 'ui-fixture';
        },
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.text('重新载入'));
    await tester.pumpAndSettle();
    expect(find.text('开始对话'), findsOneWidget);
    final started = _turn(1, ChatPhase.running);
    await tester.enterText(input, started.question);
    await tester.pump();
    await tester.tap(submit);
    await tester.pump();
    expect(api.sends, 1);
    expect(api.destination, (_base, _model, ''));
    await tester.enterText(input, '下一条未发送的草稿');
    api.accepted.complete(started);
    await tester.pump();
    expect(tester.widget<IconButton>(submit).tooltip, '停止');
    await tester.pump(const Duration(milliseconds: 100));
    expect(api.reads, 1);
    await tester.tap(submit);
    await tester.pump();
    api.pendingRead.complete(started);
    await tester.pumpAndSettle();
    expect(find.text('已停止'), findsOneWidget);
    expect(find.text('本机'), findsOneWidget);
    expect(find.text('下一条未发送的草稿'), findsOneWidget);
    expect(api.sends, 1);
  });

  testWidgets('a narrow large-type chat can show its title and model', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(320, 680);
    tester.platformDispatcher.textScaleFactorTestValue = 2;
    addTearDown(tester.view.reset);
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    const title = '回放基准：一千条合成消息';
    const model = 'WorkBuddy · glm-5.3-flash';
    api.titles['a'] = title;
    api.connection = const GatewayConnection(
      baseUrl: _base,
      modelId: 'workbuddy/glm-5.3-flash',
    );
    await openPage(tester);
    await tester.pumpAndSettle();

    expect(
      tester.renderObject<RenderParagraph>(find.text(title)).didExceedMaxLines,
      isFalse,
    );
    expect(
      tester.renderObject<RenderParagraph>(find.text(model)).didExceedMaxLines,
      isFalse,
    );
    expect(find.byTooltip('会话列表').hitTestable(), findsOneWidget);
    expect(find.byTooltip('资料与更多').hitTestable(), findsOneWidget);
    await tester.enterText(input, '保留输入');
    await tester.pumpAndSettle();
    expect(tester.getSize(submit), const Size(48, 48));
    await tester.tap(find.text(model));
    await tester.pumpAndSettle();
    expect(find.text('会话路由'), findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(tester.widget<TextField>(input).controller!.text, '保留输入');
    expect(tester.takeException(), isNull);
    expect(api.sends, 0);
  });

  testWidgets(
    'large-type chat keeps appearance and the draft reachable when the keyboard hides the header',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(320, 680);
      tester.platformDispatcher.textScaleFactorTestValue = 2;
      addTearDown(tester.view.reset);
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
      await openPage(tester);
      await tester.enterText(input, '保留输入');
      await tester.tap(find.byTooltip('资料与更多'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('外观'));
      await tester.pumpAndSettle();
      expect(find.text('液态玻璃'), findsOneWidget);
      await tester.tap(find.text('液态玻璃'));
      await tester.pumpAndSettle();
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.byTooltip('会话列表').hitTestable(), findsOneWidget);
      tester.view.viewInsets = const FakeViewPadding(bottom: 520);
      await tester.pumpAndSettle();
      expect(find.byTooltip('会话列表'), findsNothing);
      expect(tester.widget<TextField>(input).controller!.text, '保留输入');
      expect(tester.getRect(submit).bottom, lessThanOrEqualTo(160));
      await tester.tap(find.byKey(const Key('chat-compact-menu')));
      await tester.pumpAndSettle();
      final appearance = find.text('外观');
      await tester.ensureVisible(appearance);
      expect(appearance.hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'a composing Chinese word is not sent and the composer fits above a landscape keyboard',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(740, 360);
      tester.view.viewInsets = const FakeViewPadding(bottom: 235);
      addTearDown(tester.view.reset);
      await tester.pumpWidget(
        IsleMindApp(databasePath: () async => 'ui-fixture'),
      );
      await tester.pumpAndSettle();
      await tester.showKeyboard(input);
      tester.testTextInput.updateEditingValue(
        const TextEditingValue(
          text: '之前一行\n岛',
          selection: TextSelection.collapsed(offset: 6),
          composing: TextRange(start: 5, end: 6),
        ),
      );
      await tester.pump();
      expect(tester.widget<TextField>(input).controller!.text, '之前一行\n岛');
      expect(tester.widget<IconButton>(submit).onPressed, isNull);
      expect(tester.getRect(submit).bottom, lessThanOrEqualTo(125));
      expect(tester.takeException(), isNull);
      expect(api.sends, 0);
    },
  );

  testWidgets(
    'an overlong message stays editable without reopening the conversation',
    (tester) async {
      await tester.pumpWidget(
        IsleMindApp(databasePath: () async => 'ui-fixture'),
      );
      await tester.pumpAndSettle();
      final tooLong = '岛' * 4001;
      await tester.enterText(input, tooLong);
      await tester.pump();
      await tester.tap(submit);
      await tester.pumpAndSettle();
      expect(find.textContaining('请分开发送'), findsOneWidget);
      expect(find.text('重新载入'), findsNothing);
      expect(tester.widget<TextField>(input).controller!.text, tooLong);
      expect(api.sends, 0);
    },
  );

  testWidgets(
    'opening older messages preserves reading position until return to latest',
    (tester) async {
      api.history = List.generate(43, (i) => _turn(i + 1, ChatPhase.completed));
      await tester.pumpWidget(
        IsleMindApp(databasePath: () async => 'ui-fixture'),
      );
      await tester.pumpAndSettle();
      final list = tester.widget<CustomScrollView>(
        find.byType(CustomScrollView),
      );
      final position = list.controller!.position;
      // A keyboard or accessibility scroll may move without a drag notification.
      position.jumpTo(position.minScrollExtent);
      await tester.pumpAndSettle();
      final more = find.text('查看更早消息');
      await tester.ensureVisible(more);
      await tester.tap(more);
      await tester.pumpAndSettle();
      expect(position.extentAfter, greaterThan(position.viewportDimension));
      await tester.tap(find.text('回到最新'));
      await tester.pumpAndSettle();
      expect(position.extentAfter, lessThan(1));
      expect(api.sends, 0);
    },
  );

  testWidgets('large text keeps the short history free of clipped controls', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(800, 390);
    tester.platformDispatcher.textScaleFactorTestValue = 2;
    addTearDown(tester.view.reset);
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    api.history = List.generate(43, (i) => _turn(i + 1, ChatPhase.completed));
    await openPage(tester);
    await tester.pumpAndSettle();

    final position = tester
        .widget<CustomScrollView>(find.byType(CustomScrollView))
        .controller!
        .position;
    position.jumpTo(position.maxScrollExtent - 160);
    await tester.pumpAndSettle();
    final latest = find.widgetWithText(FilledButton, '回到最新');
    expect(latest.hitTestable(), findsOneWidget);

    const draft = '第一行\n第二行';
    await tester.enterText(input, draft);
    tester.view.viewInsets = const FakeViewPadding(bottom: 280);
    await tester.pumpAndSettle();
    expect(latest, findsNothing);
    expect(tester.getSize(submit), const Size(48, 48));
    expect(tester.getRect(submit).bottom, lessThanOrEqualTo(110));
    expect(tester.widget<TextField>(input).controller!.text, draft);

    tester.view.resetViewInsets();
    await tester.pumpAndSettle();
    expect(position.extentAfter, greaterThan(0.5));
    expect(tester.widget<TextField>(input).controller!.text, draft);
    await tester.tap(latest.hitTestable());
    await tester.pumpAndSettle();
    expect(position.extentAfter, lessThan(1));
    expect(tester.takeException(), isNull);
    expect(api.sends, 0);
  });
}
