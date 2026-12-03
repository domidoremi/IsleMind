import 'dart:async';

import 'package:flutter_rust_bridge/flutter_rust_bridge.dart'
    show AnyhowException;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/main.dart';
import 'package:rsfl/src/rust/api/chat.dart';
import 'package:rsfl/src/rust/api/gateway.dart';
import 'package:rsfl/src/rust/frb_generated.dart';

class _ConversationStore extends Fake implements RustLibApi {
  final titles = <String, String>{};
  String active = 'a';
  int lists = 0, creates = 0;
  final selections = <String>[];
  bool failList = false;
  bool agentBusy = false;
  Completer<void>? pendingCreate;
  Completer<ChatTurn>? pendingA;

  void reset() {
    titles
      ..clear()
      ..addAll({'a': '海风', 'b': '书单'});
    active = 'a';
    lists = creates = 0;
    selections.clear();
    pendingCreate = null;
    pendingA = null;
    failList = false;
    agentBusy = false;
  }

  ChatView get view => ChatView(
    conversationId: active,
    title: titles[active]!,
    draft: '',
    hasArchivedHistory: false,
    runningConversationId: pendingA == null ? null : 'a',
    turns: List.generate(
      active == 'c' ? 0 : 25,
      (i) => ChatTurn(
        id: (active == 'a' ? 100 : 200) + i,
        conversationId: active,
        question: '${titles[active]}问题 $i',
        answer: '${titles[active]}回答 $i',
        phase: pendingA != null && active == 'a' && i == 24
            ? ChatPhase.running
            : ChatPhase.completed,
      ),
    ),
  );

  @override
  Future<ChatView> crateApiChatOpenChat({required String databasePath}) async =>
      view;
  @override
  Future<GatewayConnection?> crateApiGatewayGatewayConnection() async => null;
  @override
  Future<GatewayConnection?> crateApiGatewayDefaultGatewayConnection() async =>
      null;
  @override
  Future<List<GatewayCredentialRemoval>>
  crateApiGatewayPendingGatewayCredentialRemovals() async => const [];
  @override
  Future<String?> crateApiChatRunningChatConversation() async =>
      pendingA == null ? null : 'a';
  @override
  Future<ChatTurn> crateApiChatReadChatTurn({
    required String conversationId,
    required int turnId,
  }) {
    if (conversationId != 'a' || turnId != 124) {
      throw StateError('Unexpected read');
    }
    return pendingA!.future;
  }

  @override
  Future<List<ConversationSummary>> crateApiChatListConversations() async {
    lists++;
    if (failList) throw StateError('fixture: local storage unavailable');
    return [
      for (final row in titles.entries)
        ConversationSummary(id: row.key, title: row.value),
    ];
  }

  @override
  Future<ConversationSummary> crateApiChatRenameConversation({
    required String conversationId,
    required String expectedTitle,
    required String newTitle,
  }) async {
    if (titles[conversationId] != expectedTitle) throw StateError('stale');
    titles[conversationId] = newTitle;
    return ConversationSummary(id: conversationId, title: newTitle);
  }

  @override
  Future<ChatView> crateApiChatSelectConversation({
    required String conversationId,
  }) async {
    if (agentBusy) throw AnyhowException('busy');
    selections.add(conversationId);
    active = conversationId;
    return view;
  }

  @override
  Future<ChatView> crateApiChatCreateConversation() async {
    creates++;
    await pendingCreate?.future;
    active = 'c';
    titles[active] = '新会话';
    return view;
  }

  @override
  Future<void> crateApiChatSaveChatDraft({
    required String conversationId,
    required String text,
  }) async {}
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final api = _ConversationStore();
  final history = find.byKey(const Key('chat-conversations'));
  final create = find.byKey(const Key('conversation-new'));
  setUpAll(() => RustLib.initMock(api: api));
  setUp(api.reset);
  tearDownAll(RustLib.dispose);

  Future<void> open(WidgetTester tester) async {
    await tester.pumpWidget(
      IsleMindApp(databasePath: () async => 'ui-fixture'),
    );
    await tester.pumpAndSettle();
  }

  Future<void> chooseHistory(WidgetTester tester) async {
    await tester.tap(history);
    await tester.pumpAndSettle();
  }

  testWidgets('find and rename a different conversation without opening it', (
    tester,
  ) async {
    await open(tester);
    await chooseHistory(tester);
    await tester.tap(find.byKey(const Key('conversation-search')));
    await tester.pumpAndSettle();
    final input = find.byKey(const Key('conversation-search-input'));
    await tester.enterText(input, '书');
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('conversation-a')), findsNothing);
    await tester.tap(find.byKey(const ValueKey('manage-b')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('重命名'));
    await tester.pumpAndSettle();
    await tester.enterText(
      find.byKey(const Key('conversation-title-input')),
      ' 夏季 Reading ',
    );
    await tester.pump();
    await tester.tap(find.text('保存名称'));
    await tester.pumpAndSettle();
    expect(api.titles['b'], '夏季 Reading');
    expect(find.textContaining('没有匹配'), findsOneWidget);
    await tester.enterText(input, ' READing ');
    await tester.pumpAndSettle();
    expect(find.text('夏季 Reading'), findsOneWidget);
    expect(api.active, 'a');
    expect(api.selections, isEmpty);
    expect(api.creates, 0);
    await tester.tap(find.byKey(const ValueKey('conversation-b')));
    await tester.pumpAndSettle();
    expect(api.selections, ['b']);
    expect(find.text('夏季 Reading'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets(
    'a task that blocks switching leaves the current conversation usable',
    (tester) async {
      await open(tester);
      await chooseHistory(tester);
      final row = find.byKey(const ValueKey('conversation-b'));
      api.agentBusy = true;
      await tester.tap(row);
      await tester.pumpAndSettle();
      expect(find.text('请先结束当前任务，再切换或新建会话。').hitTestable(), findsOneWidget);
      expect(api.active, 'a');
      expect(api.selections, isEmpty);

      api.agentBusy = false;
      await tester.tap(row);
      await tester.pumpAndSettle();
      expect(api.selections, ['b']);
      expect(find.text('书单回答 24').hitTestable(), findsOneWidget);
      expect(find.text('重新载入'), findsNothing);
    },
  );

  testWidgets(
    'a generating conversation does not lock the list or send its late response into another chat',
    (tester) async {
      final pending = api.pendingA = Completer<ChatTurn>();
      await open(tester);
      await tester.pump(const Duration(milliseconds: 100));
      await chooseHistory(tester);
      await tester.tap(find.byKey(const ValueKey('conversation-b')));
      await tester.pumpAndSettle();
      pending.complete(
        const ChatTurn(
          id: 124,
          conversationId: 'a',
          question: 'A',
          answer: 'A 的迟到正文',
          phase: ChatPhase.completed,
        ),
      );
      api.pendingA = null;
      await tester.pump(const Duration(milliseconds: 1000));
      expect(api.selections, ['b']);
      expect(find.text('书单回答 24').hitTestable(), findsOneWidget);
      expect(find.text('A 的迟到正文'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    },
  );

  testWidgets(
    'browse, back and switch offline without creating a new chat or sharing its scroll state',
    (tester) async {
      await open(tester);
      expect(api.creates, 0);
      expect(
        find.byKey(const Key('chat-connection')).hitTestable(),
        findsOneWidget,
      );
      await tester.drag(find.byType(CustomScrollView), const Offset(0, 420));
      await tester.pumpAndSettle();
      expect(find.text('回到最新'), findsOneWidget);
      await chooseHistory(tester);
      expect(api.lists, 1);
      expect(find.byKey(const ValueKey('conversation-a')), findsOneWidget);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.text('回到最新'), findsOneWidget);
      await chooseHistory(tester);
      await tester.tap(find.byKey(const ValueKey('conversation-b')));
      await tester.pumpAndSettle();
      expect(api.selections, ['b']);
      expect(find.text('书单回答 24').hitTestable(), findsOneWidget);
      expect(find.text('海风回答 24'), findsNothing);
      expect(find.text('回到最新'), findsNothing);
      await tester.pumpWidget(const SizedBox());
      await open(tester);
      expect(find.text('书单回答 24').hitTestable(), findsOneWidget);
      expect(api.creates, 0);
    },
  );

  testWidgets(
    'retry only reads the list; one explicit creation opens one new chat',
    (tester) async {
      api.failList = true;
      await open(tester);
      await chooseHistory(tester);
      expect(find.text('暂时读不到本机的会话列表。'), findsOneWidget);
      api.failList = false;
      await tester.tap(find.text('重新读取'));
      await tester.pumpAndSettle();
      expect(api.lists, 2);
      expect(api.creates, 0);
      final wait = api.pendingCreate = Completer<void>();
      await tester.tap(create);
      await tester.pump();
      expect(tester.widget<TextButton>(create).onPressed, isNull);
      expect(api.creates, 1);
      wait.complete();
      await tester.pumpAndSettle();
      expect(history, findsOneWidget);
      expect(api.active, 'c');
      expect(api.creates, 1);
      expect(api.selections, isEmpty);
    },
  );

  testWidgets(
    'keyboard-height compact mode still offers both conversations and model settings',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(740, 360);
      tester.view.viewInsets = const FakeViewPadding(bottom: 235);
      addTearDown(tester.view.reset);
      await open(tester);
      expect(find.byKey(const Key('chat-input')), findsOneWidget);
      await tester.tap(find.byKey(const Key('chat-compact-menu')));
      await tester.pumpAndSettle();
      expect(find.text('模型连接'), findsOneWidget);
      await tester.tap(find.text('会话列表'));
      await tester.pumpAndSettle();
      expect(create.hitTestable(), findsOneWidget);
      expect(api.creates, 0);
      expect(tester.takeException(), isNull);
    },
  );
}
