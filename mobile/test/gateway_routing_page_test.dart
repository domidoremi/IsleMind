import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/features/chat/chat_controller.dart';
import 'package:rsfl/features/chat/gateway_routing_page.dart';
import 'package:rsfl/src/rust/api/gateway.dart';
import 'package:rsfl/src/rust/frb_generated.dart';

const _default = GatewayConnection(
  baseUrl: 'https://relay.example.test/v1',
  modelId: 'workbuddy/default',
);
const _backup = GatewayConnection(
  baseUrl: 'https://relay.example.test/alternate/v1',
  modelId: 'workbuddy-ai/backup',
);
const _rescue = GatewayConnection(
  baseUrl: 'https://relay.example.test/rescue/v1',
  modelId: 'workbuddy-ai/common',
);
const _common = GatewayLibraryEntry(
  id: 'workbuddy-ai/common',
  name: '共同模型',
  listed: true,
  manual: false,
  enabled: true,
  favorite: true,
);

const _old = GatewayRoute(
  id: 'old',
  name: '先前的连接',
  baseUrl: 'https://relay.example.test/old/v1',
  modelId: 'workbuddy/old-model',
  revision: 2,
);
const _current = GatewayRoute(
  id: 'current',
  name: '日常使用',
  baseUrl: 'https://relay.example.test/v1',
  modelId: 'workbuddy-ai/chat',
  revision: 1,
);

class _Router extends ChatController {
  _Router({
    this.extra,
    this.imported,
    this.connections = const [_default, _backup],
    this.saved,
    this.selected = _old,
    this.defaultStatus = GatewayPrimaryStatus.available,
    this.selectedStatus,
    this.statuses = const {},
  }) : super(databasePath: () => throw StateError('not used'));

  final GatewayRoute? extra;
  final GatewayImportedRoute? imported;
  final List<GatewayConnection> connections;
  final GatewayRoute? Function()? saved;
  final GatewayRoute selected;
  final GatewayPrimaryStatus defaultStatus;
  final GatewayPrimaryStatus? selectedStatus;
  final Map<String, GatewayPrimaryStatus> statuses;
  final choices = <GatewayRoute?>[];
  final imports = <GatewayImportedRoute>[];
  var reads = 0;

  @override
  Future<GatewayRouting> routing() async {
    reads++;
    final routes = [_old, _current, ?extra, ?saved?.call()];
    GatewayPrimaryStatus status(GatewayRoute route) =>
        statuses[route.id] ??
        (route == _old
            ? GatewayPrimaryStatus.missingGateway
            : GatewayPrimaryStatus.available);
    return GatewayRouting(
      conversationId: 'test',
      connectionRevision: 'after_reconnect',
      defaultConnection: _default,
      effectiveConnection: null,
      selectedRoute: selected,
      routes: routes,
      connections: connections,
      importedRoute: imported,
      primaryAvailability: GatewayRoutingPrimaryAvailability(
        defaultStatus: defaultStatus,
        selectedStatus: selectedStatus ?? status(selected),
        templateStatuses: routes.map(status).toList(),
      ),
    );
  }

  @override
  Future<void> applyRoute(GatewayRouting snapshot, GatewayRoute? route) async {
    expect(snapshot.connectionRevision, 'after_reconnect');
    choices.add(route);
  }

  @override
  Future<void> applyImportedRoute(
    GatewayRouting snapshot,
    GatewayImportedRoute preview,
  ) async {
    expect(snapshot.connectionRevision, 'after_reconnect');
    imports.add(preview);
  }
}

class _RouteApi extends Fake implements RustLibApi {
  GatewayFallback? savedFallback;
  GatewayRoute? savedGroup;
  final libraryReads = <String>[];
  List<GatewayConnection> connections = const [_default, _backup];

  @override
  Future<List<GatewayConnection>> crateApiGatewayGatewayConnections() async =>
      connections;

  @override
  Future<List<GatewayLibraryEntry>> crateApiGatewayGatewayLibrary({
    required String baseUrl,
  }) async {
    libraryReads.add(baseUrl);
    return [
      _common,
      if (baseUrl == _default.baseUrl) ...const [
        GatewayLibraryEntry(
          id: 'workbuddy/default',
          name: '默认',
          listed: true,
          manual: false,
          enabled: true,
          favorite: false,
        ),
        GatewayLibraryEntry(
          id: 'workbuddy-ai/manual',
          name: '已列出的同名模型',
          listed: true,
          manual: false,
          enabled: true,
          favorite: false,
        ),
      ],
      if (baseUrl == _backup.baseUrl) ...[
        const GatewayLibraryEntry(
          id: 'workbuddy-ai/backup',
          name: '备用聊天',
          listed: true,
          manual: false,
          enabled: true,
          favorite: false,
        ),
        const GatewayLibraryEntry(
          id: 'workbuddy-ai/off',
          name: '停用模型',
          listed: true,
          manual: false,
          enabled: false,
          favorite: true,
        ),
        const GatewayLibraryEntry(
          id: 'workbuddy-ai/office',
          name: '相近 ID 的模型',
          listed: true,
          manual: false,
          enabled: true,
          favorite: false,
        ),
        const GatewayLibraryEntry(
          id: 'workbuddy-ai/manual',
          name: '手动条目',
          listed: false,
          manual: true,
          enabled: true,
          favorite: false,
        ),
      ],
    ];
  }

  @override
  Future<GatewayRoute> crateApiGatewaySaveGatewayRoute({
    required String name,
    required String baseUrl,
    required String modelId,
    GatewayRoute? original,
    GatewayFallback? fallback,
    String? connectionRevision,
  }) async {
    expect(
      (baseUrl, modelId, connectionRevision),
      (_default.baseUrl, _default.modelId, 'after_reconnect'),
    );
    savedFallback = fallback;
    return GatewayRoute(
      id: 'saved',
      name: name,
      baseUrl: baseUrl,
      modelId: modelId,
      revision: 1,
      fallback: fallback,
    );
  }

  @override
  Future<GatewayRoute> crateApiGatewaySaveGatewayRouteGroup({
    required String name,
    required String modelId,
    required List<String> bases,
    GatewayRoute? original,
    required String connectionRevision,
  }) async {
    expect(original, isNull);
    expect(connectionRevision, 'after_reconnect');
    return savedGroup = GatewayRoute(
      id: 'group',
      name: name,
      baseUrl: bases.first,
      modelId: modelId,
      revision: 1,
      groupAlternates: bases.skip(1).toList(),
    );
  }
}

void main() {
  final api = _RouteApi();
  setUpAll(() => RustLib.initMock(api: api));
  tearDownAll(RustLib.dispose);
  testWidgets('target picker prioritizes enabled favorites only', (
    tester,
  ) async {
    const retired = GatewayConnection(
      baseUrl: 'https://relay.example.test/alternate/v1',
      modelId: 'workbuddy-ai/retired',
    );
    await tester.pumpWidget(
      MaterialApp(
        home: GatewayTargetPicker(
          title: '选模型',
          connections: const [retired],
          initialBase: _backup.baseUrl,
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(
      tester.getTopLeft(find.text('共同模型')).dy,
      lessThan(tester.getTopLeft(find.text('备用聊天')).dy),
    );
    expect(find.text('停用模型'), findsNothing);
    expect(find.text(retired.modelId), findsNothing);
  });
  for (final available in [false, true]) {
    testWidgets('imported targets need explicit choice, available=$available', (
      tester,
    ) async {
      final imported = GatewayImportedRoute(
        name: '我的备份路由',
        primary: GatewayImportedRouteTarget(
          modelId: _default.modelId,
          localBaseUrl: _default.baseUrl,
          available: true,
        ),
        standby: GatewayImportedRouteTarget(
          modelId: _backup.modelId,
          localBaseUrl: available ? _backup.baseUrl : null,
          available: available,
        ),
      );
      final chat = _Router(imported: imported);
      addTearDown(chat.dispose);
      await tester.pumpWidget(
        MaterialApp(home: GatewayRoutingPage(chat: chat)),
      );
      await tester.pumpAndSettle();
      expect(chat.imports, isEmpty);
      expect(find.text('从备份带入：我的备份路由'), findsOneWidget);
      final use = find.widgetWithText(TextButton, '在本会话使用');
      await tester.ensureVisible(use);
      if (available) {
        expect(find.text('切换到备用前每次询问。'), findsOneWidget);
        await tester.tap(use);
        await tester.pumpAndSettle();
        expect(chat.imports, [imported]);
      } else {
        expect(find.textContaining('未找到匹配的本机网关'), findsOneWidget);
        expect(tester.widget<TextButton>(use).onPressed, isNull);
        expect(chat.imports, isEmpty);
      }
      expect(chat.choices, isEmpty);
    });
  }

  for (final available in [false, true]) {
    testWidgets(
      'restored group reviews all targets in order, ready=$available',
      (tester) async {
        final imported = GatewayImportedRoute(
          name: '我的备份路由组',
          primary: const GatewayImportedRouteTarget(
            modelId: 'workbuddy-ai/common',
            localBaseUrl: 'https://relay.example.test/v1',
            available: true,
          ),
          groupAlternates: [
            const GatewayImportedRouteTarget(
              modelId: 'workbuddy-ai/common',
              localBaseUrl: 'https://relay.example.test/rescue/v1',
              available: true,
            ),
            GatewayImportedRouteTarget(
              modelId: 'workbuddy-ai/common',
              localBaseUrl: 'https://relay.example.test/alternate/v1',
              available: available,
            ),
          ],
        );
        final chat = _Router(imported: imported);
        addTearDown(chat.dispose);
        await tester.pumpWidget(
          MaterialApp(home: GatewayRoutingPage(chat: chat)),
        );
        await tester.pumpAndSettle();
        expect(chat.imports, isEmpty);
        final use = find.widgetWithText(TextButton, '在本会话使用');
        await tester.ensureVisible(use);
        expect(find.text('从备份带入路由组：我的备份路由组'), findsOneWidget);
        final first = find.textContaining('备用 1：workbuddy-ai/common');
        final second = find.textContaining('备用 2：workbuddy-ai/common');
        expect(tester.widget<Text>(first).data, contains(_rescue.baseUrl));
        expect(tester.widget<Text>(second).data, contains(_backup.baseUrl));
        expect(
          tester.getTopLeft(first).dy,
          lessThan(tester.getTopLeft(second).dy),
        );
        if (available) {
          expect(find.text('切换到备用前每次询问。'), findsOneWidget);
          await tester.tap(use);
          await tester.pumpAndSettle();
          expect(chat.imports, [imported]);
        } else {
          expect(tester.widget<Text>(second).data, contains('模型不可用'));
          expect(tester.widget<TextButton>(use).onPressed, isNull);
          expect(chat.imports, isEmpty);
        }
      },
    );
  }

  testWidgets('show exact targets and prevent rebinding a disconnected route', (
    tester,
  ) async {
    final chat = _Router();
    addTearDown(chat.dispose);
    await tester.pumpWidget(MaterialApp(home: GatewayRoutingPage(chat: chat)));
    await tester.pumpAndSettle();
    expect(find.text(_old.name), findsOneWidget);
    expect(find.textContaining(_old.baseUrl), findsOneWidget);
    expect(find.textContaining('网关未连接'), findsOneWidget);
    await tester.tap(find.text(_old.name));
    await tester.pumpAndSettle();
    expect(chat.choices, isEmpty);
    await tester.tap(find.byTooltip('管理 ${_old.name}'));
    await tester.pumpAndSettle();
    expect(find.text('编辑模板'), findsOneWidget);
    expect(find.text('查看此连接的模型库'), findsNothing);
    expect(find.text('删除模板'), findsOneWidget);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();

    expect(
      find.textContaining('${_current.modelId}\n${_current.baseUrl}'),
      findsOneWidget,
    );
    await tester.tap(find.text(_current.name));
    await tester.pumpAndSettle();
    expect(chat.choices, [_current]);
  });

  testWidgets(
    'shows Rust availability for default, frozen and current routes',
    (tester) async {
      const frozen = GatewayRoute(
        id: 'current',
        name: '先前保存的模板版本',
        baseUrl: 'https://relay.example.test/alternate/v1',
        modelId: 'workbuddy-ai/off',
        revision: 0,
      );
      final chat = _Router(
        selected: frozen,
        selectedStatus: GatewayPrimaryStatus.disabled,
        defaultStatus: GatewayPrimaryStatus.disabled,
        statuses: const {'current': GatewayPrimaryStatus.delisted},
      );
      addTearDown(chat.dispose);
      await tester.pumpWidget(
        MaterialApp(home: GatewayRoutingPage(chat: chat)),
      );
      await tester.pumpAndSettle();

      ListTile row(String title) =>
          tester.widget<ListTile>(find.widgetWithText(ListTile, title));
      String? subtitle(String title) => (row(title).subtitle as Text).data;
      expect(row('默认模型').onTap, isNull);
      expect(subtitle('默认模型'), contains('首选模型已停用'));
      expect(row(frozen.name).selected, isTrue);
      expect(row(frozen.name).onTap, isNull);
      expect(subtitle(frozen.name), contains(frozen.modelId));
      expect(subtitle(frozen.name), contains('当前会话保存的版本'));
      expect(subtitle(frozen.name), contains('首选模型已停用'));
      expect(find.byTooltip('管理 ${frozen.name}'), findsNothing);
      expect(row(_current.name).selected, isFalse);
      expect(row(_current.name).onTap, isNull);
      expect(subtitle(_current.name), contains('首选模型不在可用目录'));
      expect(chat.choices, isEmpty);
      await tester.tap(find.text('取消本会话的路由'));
      await tester.pumpAndSettle();
      expect(chat.choices, [null]);
    },
  );

  testWidgets(
    'recovery opens exact model and reloads without selecting a route',
    (tester) async {
      const stopped = GatewayRoute(
        id: 'off',
        name: '停用的备用路径',
        baseUrl: 'https://relay.example.test/alternate/v1',
        modelId: 'workbuddy-ai/off',
        revision: 1,
      );
      final statuses = {'off': GatewayPrimaryStatus.disabled};
      final chat = _Router(extra: stopped, statuses: statuses);
      addTearDown(chat.dispose);
      api.libraryReads.clear();
      await tester.pumpWidget(
        MaterialApp(home: GatewayRoutingPage(chat: chat)),
      );
      await tester.pumpAndSettle();
      expect(chat.reads, 1);
      final manage = find.byTooltip('管理 ${stopped.name}');
      await tester.ensureVisible(manage);
      await tester.tap(manage);
      await tester.pumpAndSettle();
      await tester.tap(find.text('查看此连接的模型库'));
      await tester.pumpAndSettle();
      expect(api.libraryReads, [_backup.baseUrl]);
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller?.text,
        stopped.modelId,
      );
      expect(find.text('停用模型'), findsOneWidget);
      expect(find.text('相近 ID 的模型'), findsNothing);
      expect(find.text('共同模型'), findsNothing);

      statuses['off'] = GatewayPrimaryStatus.available;
      await tester.pageBack();
      await tester.pumpAndSettle();
      expect(chat.reads, 2);
      expect(chat.choices, isEmpty);
      final row = find.widgetWithText(ListTile, stopped.name);
      await tester.ensureVisible(row);
      expect(tester.widget<ListTile>(row).onTap, isNotNull);
    },
  );

  testWidgets('recovery refuses to substitute a removed connection', (
    tester,
  ) async {
    final chat = _Router(
      statuses: const {'current': GatewayPrimaryStatus.delisted},
    );
    addTearDown(chat.dispose);
    api.libraryReads.clear();
    api.connections = const [_backup];
    addTearDown(() => api.connections = const [_default, _backup]);
    await tester.pumpWidget(MaterialApp(home: GatewayRoutingPage(chat: chat)));
    await tester.pumpAndSettle();
    final manage = find.byTooltip('管理 ${_current.name}');
    await tester.ensureVisible(manage);
    await tester.tap(manage);
    await tester.pumpAndSettle();
    await tester.tap(find.text('查看此连接的模型库'));
    await tester.pumpAndSettle();

    expect(find.text('网关未连接：${_current.baseUrl}'), findsOneWidget);
    expect(api.libraryReads, isEmpty);
    expect(chat.choices, isEmpty);
    expect(
      tester
          .widget<DropdownButton<String>>(find.byType(DropdownButton<String>))
          .value,
      isNull,
    );
  });

  testWidgets('shows a different standby API base before the route is used', (
    tester,
  ) async {
    const route = GatewayRoute(
      id: 'standby',
      revision: 1,
      name: '双网关',
      baseUrl: 'https://relay.example.test/v1',
      modelId: 'workbuddy-ai/common',
      fallback: GatewayFallback(
        connection: _rescue,
        allowCrossConnection: false,
      ),
    );
    final chat = _Router(extra: route, connections: [_default, _rescue]);
    addTearDown(chat.dispose);
    await tester.pumpWidget(MaterialApp(home: GatewayRoutingPage(chat: chat)));
    await tester.pumpAndSettle();

    expect(
      find.textContaining('备用：${route.modelId}\n${_rescue.baseUrl}'),
      findsOneWidget,
    );
    expect(chat.choices, isEmpty);
  });

  for (final automatic in [false, true]) {
    testWidgets('save cross-address standby with automatic=$automatic', (
      tester,
    ) async {
      final chat = _Router();
      addTearDown(chat.dispose);
      await tester.pumpWidget(
        MaterialApp(home: GatewayRoutingPage(chat: chat)),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('新建路由方案'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), '日常与备用');
      await tester.tap(find.text('备用模型（选填）'));
      await tester.pumpAndSettle();
      await tester.tap(find.byType(DropdownButton<GatewayConnection>));
      await tester.pumpAndSettle();
      await tester.tap(find.text(_backup.baseUrl).last);
      await tester.pumpAndSettle();
      expect(find.text('停用模型'), findsNothing);
      expect(find.text('手动条目'), findsNothing);
      await tester.tap(find.text('备用聊天'));
      await tester.pumpAndSettle();
      final save = find.widgetWithText(FilledButton, '保存模板');
      expect(tester.widget<FilledButton>(save).onPressed, isNotNull);
      expect(find.text('切换前每次询问'), findsOneWidget);
      if (automatic) {
        await tester.tap(find.text('预先允许自动切换'));
      }
      await tester.pumpAndSettle();
      await tester.ensureVisible(save);
      await tester.tap(save);
      await tester.pumpAndSettle();
      expect(
        api.savedFallback,
        GatewayFallback(connection: _backup, allowCrossConnection: automatic),
      );
    });
  }

  testWidgets('renaming a route retains its existing automatic permission', (
    tester,
  ) async {
    const fallback = GatewayFallback(
      connection: _backup,
      allowCrossConnection: true,
    );
    const route = GatewayRoute(
      id: 'automatic',
      name: '已授权方案',
      baseUrl: 'https://relay.example.test/v1',
      modelId: 'workbuddy/default',
      revision: 2,
      fallback: fallback,
    );
    final chat = _Router(extra: route);
    addTearDown(chat.dispose);
    await tester.pumpWidget(MaterialApp(home: GatewayRoutingPage(chat: chat)));
    await tester.pumpAndSettle();
    final edit = find.byTooltip('管理 ${route.name}');
    await tester.ensureVisible(edit);
    await tester.tap(edit);
    await tester.pumpAndSettle();
    await tester.tap(find.text('编辑模板'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), '仅改名称');
    await tester.tap(find.widgetWithText(FilledButton, '保存模板'));
    await tester.pumpAndSettle();
    expect(api.savedFallback, fallback);
  });

  testWidgets('save and apply a group in the chosen connection order', (
    tester,
  ) async {
    api.savedGroup = null;
    final chat = _Router(
      connections: const [_default, _backup, _rescue],
      saved: () => api.savedGroup,
    );
    addTearDown(chat.dispose);
    await tester.pumpWidget(MaterialApp(home: GatewayRoutingPage(chat: chat)));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('新建路由组'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), '同模型三网关');
    await tester.tap(find.text('共同模型'));
    await tester.pumpAndSettle();
    expect(find.text('workbuddy-ai/manual'), findsNothing);
    expect(find.text('workbuddy-ai/off'), findsNothing);
    expect(find.text('workbuddy/default'), findsNothing);
    await tester.tap(find.text(_common.id).last);
    await tester.pumpAndSettle();

    final save = find.widgetWithText(FilledButton, '保存路由组');
    expect(tester.widget<FilledButton>(save).onPressed, isNull);
    for (final base in [_default.baseUrl, _backup.baseUrl, _rescue.baseUrl]) {
      final row = find.text(base);
      await tester.ensureVisible(row);
      await tester.tap(row);
      await tester.pumpAndSettle();
    }
    final reorder = find.byTooltip('排序或移除 备用 2');
    await tester.ensureVisible(reorder);
    await tester.tap(reorder);
    await tester.pumpAndSettle();
    await tester.tap(find.text('上移'));
    await tester.pumpAndSettle();
    expect(find.widgetWithText(ListTile, _rescue.baseUrl), findsOneWidget);
    expect(tester.widget<FilledButton>(save).onPressed, isNotNull);
    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.pumpAndSettle();

    final group = api.savedGroup!;
    expect(group.modelId, _common.id);
    expect(group.baseUrl, _default.baseUrl);
    expect(group.groupAlternates, [_rescue.baseUrl, _backup.baseUrl]);
    expect(chat.choices, isEmpty);
    final row = find.text(group.name);
    await tester.ensureVisible(row);
    await tester.tap(row);
    await tester.pumpAndSettle();
    expect(chat.choices, [group]);
  });
}
