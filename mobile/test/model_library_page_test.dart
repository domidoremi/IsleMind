import 'dart:async';

import 'package:flutter_rust_bridge/flutter_rust_bridge.dart'
    show AnyhowException;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/gateway_credentials.dart';
import 'package:rsfl/features/chat/chat_controller.dart';
import 'package:rsfl/features/chat/model_library_page.dart';
import 'package:rsfl/src/rust/api/chat.dart';
import 'package:rsfl/src/rust/api/gateway.dart';
import 'package:rsfl/src/rust/frb_generated.dart';

const _base = 'https://relay.example.test/one/v1';
const _account = GatewayConnection(baseUrl: _base, modelId: 'workbuddy/chat');
const _savedKey = 'local-fixture-only';

class _ModelApi extends Fake implements RustLibApi {
  int refreshes = 0;
  int checks = 0;
  bool fail = false;
  bool added = false;
  bool enabled = true;
  bool favorite = false;
  String name = '常用模型';
  final renames = <(String, String, String)>[];
  final supplements = <(String, String, String)>[];
  final libraries = <String, List<GatewayLibraryEntry>>{};
  Set<String>? savedSelection;
  int selectionSaves = 0;
  String revision = 'stored-binding';

  @override
  Future<ChatView> crateApiChatOpenChat({required String databasePath}) async =>
      const ChatView(
        conversationId: 'a',
        title: '对话',
        draft: '',
        turns: [],
        hasArchivedHistory: false,
      );

  @override
  Future<GatewayConnection?> crateApiGatewayGatewayConnection() async =>
      _account;

  @override
  Future<GatewayConnection?> crateApiGatewayDefaultGatewayConnection() async =>
      _account;

  @override
  Future<List<GatewayCredentialRemoval>>
  crateApiGatewayPendingGatewayCredentialRemovals() async => const [];

  @override
  Future<List<GatewayConnection>> crateApiGatewayGatewayConnections() async => [
    _account,
    for (final item in libraries.entries)
      if (item.key != _base)
        GatewayConnection(baseUrl: item.key, modelId: item.value.first.id),
  ];

  @override
  Future<GatewayRouting> crateApiGatewayGatewayRouting({
    required String conversationId,
  }) async => GatewayRouting(
    conversationId: conversationId,
    connectionRevision: 'stored-binding',
    defaultConnection: _account,
    effectiveConnection: _account,
    routes: const [],
    connections: const [_account],
    primaryAvailability: const GatewayRoutingPrimaryAvailability(
      defaultStatus: GatewayPrimaryStatus.available,
      templateStatuses: [],
    ),
  );

  @override
  Future<List<GatewayLibraryEntry>> crateApiGatewayGatewayLibrary({
    required String baseUrl,
  }) async {
    if (libraries[baseUrl] case final rows?) return rows;
    expect(baseUrl, _base);
    return [
      GatewayLibraryEntry(
        id: 'workbuddy/chat',
        name: name,
        listed: true,
        manual: false,
        enabled: savedSelection?.contains('workbuddy/chat') ?? enabled,
        favorite: favorite,
        checkPassed: checks > 0 ? true : null,
        nativeToolsAdvertised: true,
      ),
      if (added)
        GatewayLibraryEntry(
          id: 'workbuddy-ai/new',
          name: '新增目录条目',
          listed: true,
          manual: false,
          enabled: savedSelection?.contains('workbuddy-ai/new') ?? true,
          favorite: false,
          nativeToolsChecked: true,
        ),
      if (added)
        GatewayLibraryEntry(
          id: 'workbuddy-ai/off-catalog',
          name: '人工补录模型',
          listed: false,
          manual: true,
          enabled: savedSelection?.contains('workbuddy-ai/off-catalog') ?? true,
          favorite: false,
        ),
    ];
  }

  @override
  Future<void> crateApiGatewayRenameGatewayLibraryModel({
    required String baseUrl,
    required String modelId,
    required String name,
  }) async {
    expect((baseUrl, modelId), (_base, _account.modelId));
    renames.add((baseUrl, modelId, name));
    this.name = name.isEmpty ? '网关名称' : name;
  }

  @override
  Future<void> crateApiGatewaySaveGatewayLibraryModel({
    required String baseUrl,
    required String modelId,
    required String name,
  }) async {
    supplements.add((baseUrl, modelId, name));
    if (modelId == _account.modelId) {
      throw AnyhowException('model_already_listed');
    }
  }

  @override
  Future<GatewayModelSelection> crateApiGatewayGatewayModelSelection({
    required String baseUrl,
  }) async => GatewayModelSelection(
    connectionRevision: revision,
    explicit: savedSelection != null,
    models: await crateApiGatewayGatewayLibrary(baseUrl: baseUrl),
  );

  @override
  Future<void> crateApiGatewaySaveGatewayModelSelection({
    required String baseUrl,
    required String connectionRevision,
    required List<String> enabledModelIds,
  }) async {
    expect(baseUrl, _base);
    if (connectionRevision != revision) {
      throw AnyhowException('model_selection_stale');
    }
    selectionSaves++;
    savedSelection = enabledModelIds.toSet();
  }

  @override
  Future<void> crateApiGatewaySetGatewayModelEnabled({
    required String baseUrl,
    required String modelId,
    required bool enabled,
  }) async {
    expect((baseUrl, modelId), (_base, _account.modelId));
    this.enabled = enabled;
  }

  @override
  Future<void> crateApiGatewaySetGatewayModelFavorite({
    required String baseUrl,
    required String modelId,
    required bool favorite,
  }) async {
    expect((baseUrl, modelId), (_base, _account.modelId));
    this.favorite = favorite;
  }

  @override
  Future<void> crateApiGatewayCheckGatewayModel({
    required String baseUrl,
    required String modelId,
    required String connectionRevision,
    required String apiKey,
  }) async {
    expect(
      (baseUrl, modelId, connectionRevision, apiKey),
      (_base, _account.modelId, 'stored-binding', _savedKey),
    );
    checks++;
  }

  @override
  Future<void> crateApiGatewayRefreshGatewayLibrary({
    required String baseUrl,
    required String connectionRevision,
    required String apiKey,
  }) async {
    expect(
      (baseUrl, connectionRevision, apiKey),
      (_base, 'stored-binding', _savedKey),
    );
    refreshes++;
    if (fail) throw AnyhowException('network');
    added = true;
  }
}

class _Keys extends GatewayCredentials {
  final loads = <String>[];
  Completer<String>? pending;

  @override
  Future<String> loadActiveKey(String baseUrl, {String? revision}) async {
    loads.add(baseUrl);
    return pending?.future ?? _savedKey;
  }
}

void main() {
  final api = _ModelApi();
  setUpAll(() => RustLib.initMock(api: api));
  tearDownAll(RustLib.dispose);
  setUp(() {
    api.refreshes = 0;
    api.checks = 0;
    api.enabled = true;
    api.favorite = false;
    api.name = '常用模型';
    api.renames.clear();
    api.supplements.clear();
    api.libraries.clear();
    api.fail = api.added = false;
    api.savedSelection = null;
    api.selectionSaves = 0;
    api.revision = 'stored-binding';
  });

  Future<void> open(WidgetTester tester, _Keys keys) async {
    final chat = ChatController(
      databasePath: () async => 'fixture',
      credentials: keys,
    );
    addTearDown(chat.dispose);
    await chat.open();
    await tester.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) => Scaffold(
            body: TextButton(
              onPressed: () => Navigator.of(context).push<void>(
                MaterialPageRoute(
                  builder: (_) => ModelLibraryPage(chat: chat, base: _base),
                ),
              ),
              child: const Text('打开模型库'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('打开模型库'));
    await tester.pumpAndSettle();
  }

  testWidgets(
    'model library opens locally, preserves rows on failure and retries on tap',
    (tester) async {
      final keys = _Keys();
      await open(tester, keys);
      expect(keys.loads, isEmpty);
      expect(api.refreshes, 0);
      expect(find.textContaining('网关声明支持工具 · 资料问答未验证'), findsOneWidget);
      api.fail = true;
      await tester.tap(find.byTooltip('刷新网关目录'));
      await tester.pumpAndSettle();
      expect(find.text('常用模型'), findsOneWidget);
      expect(api.refreshes, 1);
      expect(keys.loads, [_base]);

      api.fail = false;
      await tester.tap(find.text('重试刷新'));
      await tester.pumpAndSettle();
      expect(api.refreshes, 2);
      expect(find.text('常用模型'), findsOneWidget);
      expect(find.text('新增目录条目'), findsOneWidget);
      expect(find.textContaining('资料问答：已成功'), findsOneWidget);
    },
  );

  testWidgets('leaving while credentials load does not send a refresh', (
    tester,
  ) async {
    final keys = _Keys()..pending = Completer<String>();
    await open(tester, keys);
    await tester.tap(find.byTooltip('刷新网关目录'));
    await tester.pump();
    expect(keys.loads, [_base]);
    await tester.binding.handlePopRoute();
    keys.pending!.complete(_savedKey);
    await tester.pumpAndSettle();
    expect(find.text('打开模型库'), findsOneWidget);
    expect(api.refreshes, 0);
  });

  testWidgets('editing a discovered name never supplements or tests it', (
    tester,
  ) async {
    final keys = _Keys();
    await open(tester, keys);
    Future<void> rename(String previous, String next) async {
      await tester.tap(find.text(previous));
      await tester.pumpAndSettle();
      final dialog = find.widgetWithText(AlertDialog, '编辑模型名称');
      final fields = find.descendant(
        of: dialog,
        matching: find.byType(TextField),
      );
      expect(tester.widget<TextField>(fields.first).readOnly, isTrue);
      await tester.enterText(fields.last, next);
      await tester.tap(find.widgetWithText(FilledButton, '保存'));
      await tester.pumpAndSettle();
    }

    await rename('常用模型', '只改显示名');
    expect(find.text('只改显示名'), findsOneWidget);
    await rename('只改显示名', '');
    expect(find.text('网关名称'), findsOneWidget);
    expect(api.renames, [
      (_base, _account.modelId, '只改显示名'),
      (_base, _account.modelId, ''),
    ]);
    expect(api.supplements, isEmpty);

    await tester.tap(find.byTooltip('手动补录模型'));
    await tester.pumpAndSettle();
    final fields = find.descendant(
      of: find.byType(AlertDialog),
      matching: find.byType(TextField),
    );
    await tester.enterText(fields.first, _account.modelId);
    await tester.pump();
    await tester.tap(find.widgetWithText(FilledButton, '保存'));
    await tester.pumpAndSettle();
    expect(find.textContaining('此模型已在网关目录中'), findsOneWidget);
    expect(api.supplements, [(_base, _account.modelId, '')]);
    expect(keys.loads, isEmpty);
    expect((api.refreshes, api.checks, api.selectionSaves), (0, 0, 0));
  });

  testWidgets('favorites are local and independent of availability', (
    tester,
  ) async {
    api.enabled = false;
    final keys = _Keys();
    await open(tester, keys);
    await tester.tap(find.byTooltip('设为常用：常用模型'));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(FilterChip, '常用'));
    await tester.pumpAndSettle();
    expect(find.text('常用模型'), findsOneWidget);
    expect(find.textContaining('已停用'), findsOneWidget);
    await tester.tap(find.byTooltip('取消常用：常用模型'));
    await tester.pumpAndSettle();
    expect(find.text('常用模型'), findsNothing);
    expect(find.text('没有匹配的常用模型'), findsOneWidget);
    expect(api.enabled, isFalse);
    expect(keys.loads, isEmpty);
    expect((api.refreshes, api.checks, api.selectionSaves), (0, 0, 0));
  });

  testWidgets('filter uses model IDs and counts no manual model as listed', (
    tester,
  ) async {
    final keys = _Keys();
    await open(tester, keys);
    await tester.tap(find.byTooltip('刷新网关目录'));
    await tester.pumpAndSettle();

    await tester.tap(find.widgetWithText(ChoiceChip, 'WorkBuddy'));
    await tester.pumpAndSettle();
    expect(find.text('网关目录 1 个'), findsOneWidget);
    expect(find.text('常用模型'), findsOneWidget);
    expect(find.text('新增目录条目'), findsNothing);

    await tester.tap(find.widgetWithText(ChoiceChip, 'WorkBuddy AI'));
    await tester.pumpAndSettle();
    expect(find.text('网关目录 1 个 · 手动补录 1 个'), findsOneWidget);
    expect(find.text('新增目录条目'), findsOneWidget);
    expect(find.text('人工补录模型'), findsOneWidget);
    expect(find.text('常用模型'), findsNothing);

    await tester.enterText(find.byType(TextField), 'OFF-CATALOG');
    await tester.pumpAndSettle();
    expect(find.text('人工补录模型'), findsOneWidget);
    expect(find.text('新增目录条目'), findsNothing);
    expect((api.refreshes, api.checks, keys.loads.length), (1, 0, 1));
  });

  testWidgets(
    'verified tools filter uses local evidence for the selected base',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(360, 850);
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      const secondBase = 'https://relay.example.test/two/v1';
      GatewayLibraryEntry entry(
        String id,
        String name, {
        bool? advertised,
        bool? checked,
        bool? chatPassed,
        bool enabled = true,
        bool favorite = false,
      }) => GatewayLibraryEntry(
        id: id,
        name: name,
        listed: true,
        manual: false,
        enabled: enabled,
        favorite: favorite,
        checkPassed: chatPassed,
        nativeToolsAdvertised: advertised,
        nativeToolsChecked: checked,
      );

      api.libraries[_base] = [
        entry('workbuddy/chat', '聊天已响应', advertised: true, chatPassed: true),
        entry('workbuddy/unknown', '无工具信息'),
        entry('workbuddy-ai/tools', '资料模型', checked: true, enabled: false),
        entry('workbuddy-ai/plain', '仅聊天模型', advertised: false, favorite: true),
      ];
      api.libraries[secondBase] = [entry('workbuddy-ai/tools', '第二连接的资料模型')];

      final keys = _Keys();
      await open(tester, keys);
      Future<void> tap(Finder finder) async {
        await tester.tap(finder);
        await tester.pumpAndSettle();
      }

      final verified = find.widgetWithText(FilterChip, '资料问答验证成功');
      final reset = find.widgetWithText(TextButton, '取消资料问答筛选');
      await tap(find.widgetWithText(ChoiceChip, 'WorkBuddy'));
      expect(find.textContaining('网关声明支持工具 · 资料问答未验证'), findsOneWidget);
      expect(find.textContaining('聊天测试：已响应'), findsOneWidget);
      expect(find.textContaining('资料问答：未验证'), findsOneWidget);
      await tap(verified);
      expect(find.text('聊天已响应'), findsNothing);
      expect(find.text('无工具信息'), findsNothing);
      expect(find.text('网关目录 2 个'), findsOneWidget);
      expect(reset, findsOneWidget);

      await tap(find.widgetWithText(ChoiceChip, 'WorkBuddy AI'));
      expect(find.text('资料模型'), findsOneWidget);
      expect(find.textContaining('资料问答：已成功'), findsOneWidget);
      expect(find.textContaining('已停用'), findsOneWidget);
      expect(find.text('仅聊天模型'), findsNothing);
      await tap(find.widgetWithText(FilterChip, '常用'));
      expect(find.text('资料模型'), findsNothing);
      await tap(reset);
      expect(find.textContaining('网关声明不支持工具 · 资料问答未验证'), findsOneWidget);
      expect(find.text('资料模型'), findsNothing);
      await tap(find.widgetWithText(FilterChip, '常用'));

      await tap(verified);
      await tester.enterText(find.byType(TextField), 'plain');
      await tester.pumpAndSettle();
      expect(reset, findsOneWidget);
      await tester.enterText(find.byType(TextField), 'tools');
      await tester.pumpAndSettle();
      expect(find.text('资料模型'), findsOneWidget);
      await tap(find.byType(DropdownButton<String>));
      await tap(find.text(secondBase).last);
      expect(find.text('网关目录 1 个'), findsOneWidget);
      expect(find.text('第二连接的资料模型'), findsNothing);
      await tap(reset);
      expect(find.text('第二连接的资料模型'), findsOneWidget);
      expect(find.textContaining('资料问答：未验证'), findsOneWidget);
      expect(
        tester.widget<EditableText>(find.byType(EditableText)).controller.text,
        'tools',
      );
      expect(keys.loads, isEmpty);
      expect((api.refreshes, api.checks, api.selectionSaves), (0, 0, 0));
    },
  );

  testWidgets(
    'a model check needs confirmation and a disabled model cannot be checked',
    (tester) async {
      final keys = _Keys();
      await open(tester, keys);
      Future<void> menu(String action) async {
        await tester.tap(find.byTooltip('管理 常用模型'));
        await tester.pumpAndSettle();
        await tester.tap(find.text(action));
        await tester.pumpAndSettle();
      }

      await menu('测试连接');
      expect(keys.loads, isEmpty);
      await tester.tap(find.text('发送测试'));
      await tester.pumpAndSettle();
      expect(keys.loads, [_base]);
      expect(api.checks, 1);
      expect(find.textContaining('聊天测试：已响应'), findsOneWidget);
      await menu('停用模型');
      expect(find.textContaining('已停用'), findsOneWidget);
      await tester.tap(find.byTooltip('管理 常用模型'));
      await tester.pumpAndSettle();
      expect(find.text('测试连接'), findsNothing);
      expect(find.text('启用模型'), findsOneWidget);
      expect(api.checks, 1);
    },
  );

  testWidgets(
    'availability is staged, bulk selection respects search, and saving stays local',
    (tester) async {
      api.added = true;
      final keys = _Keys();
      await open(tester, keys);

      Future<void> choose() async {
        await tester.tap(find.widgetWithText(ListTile, '选择可用模型'));
        await tester.pumpAndSettle();
        expect(find.text('保存后，新模型默认停用'), findsOneWidget);
      }

      await choose();
      await tester.enterText(find.byType(TextField), 'workbuddy-ai/');
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(CheckboxListTile, '全选当前结果'));
      await tester.pumpAndSettle();
      expect(find.text('保存（已选 1 个）'), findsOneWidget);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(api.selectionSaves, 0);

      await choose();
      expect(find.text('保存（已选 3 个）'), findsOneWidget);
      await tester.enterText(find.byType(TextField), 'workbuddy-ai/');
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(CheckboxListTile, '全选当前结果'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('保存（已选 1 个）'));
      await tester.pumpAndSettle();
      expect(api.savedSelection, {'workbuddy/chat'});
      expect(api.selectionSaves, 1);
      expect(find.byTooltip('刷新网关目录'), findsOneWidget);
      expect((api.refreshes, api.checks), (0, 0));
      expect(keys.loads, isEmpty);
    },
  );

  testWidgets('stale availability requires a fresh selection before save', (
    tester,
  ) async {
    await open(tester, _Keys());
    await tester.tap(find.widgetWithText(ListTile, '选择可用模型'));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(CheckboxListTile, '全选当前结果'));
    await tester.pumpAndSettle();
    api.revision = 'updated-binding';
    await tester.tap(find.text('保存（已选 0 个）'));
    await tester.pumpAndSettle();
    expect(api.selectionSaves, 0);
    expect(find.text('连接或模型列表已变更。重新读取后再选择。'), findsOneWidget);
    expect(
      tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
      isNull,
    );
    await tester.tap(find.text('重新读取'));
    await tester.pumpAndSettle();
    expect(find.text('保存（已选 1 个）'), findsOneWidget);
  });
}
