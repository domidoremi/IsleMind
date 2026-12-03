import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/features/chat/chat_controller.dart';
import 'package:rsfl/features/chat/gateway_settings.dart';
import 'package:rsfl/src/rust/api/gateway.dart'
    show GatewayConnection, GatewayModel;

class _Controller extends ChatController {
  _Controller()
    : super(databasePath: () => throw StateError('Unexpected database access'));

  final requests = <(String, String, String)>[];
  final choices = <(String, String, String, String)>[];
  final saved = <String>{};
  final savedAgents = <String, Future<String>>{};
  final savedAgentEdits = <(String, String, String)>[];
  Object? saveAgentError;
  final catalog = Completer<List<GatewayModel>>();
  int invalidations = 0;
  final credentialAdds = <(String, String, String, String)>[];
  final credentialPreviews = <(String, String, String)>[];
  final credentialActivations = <(String, String)>[];
  final discardedCredentialPreviews = <String>[];
  bool credentialHasCurrentModel = false;
  GatewayConnection? savedProfile;
  String activeCredential = 'legacy';
  final credentialSlots = <GatewayCredentialSlot>[
    const GatewayCredentialSlot(id: 'anonymous', label: '不使用密钥'),
    const GatewayCredentialSlot(id: 'legacy', label: '原连接凭据'),
  ];

  @override
  GatewayConnection? get connection => null;
  @override
  void endDiscovery() => invalidations++;
  @override
  Future<bool> hasSavedKey(String address) async => saved.contains(address);
  @override
  Future<List<GatewayConnection>> savedConnections() async => [?savedProfile];
  @override
  Future<GatewayCredentialSettings> credentialSettings(String base) async {
    expect(base, savedProfile!.baseUrl);
    return GatewayCredentialSettings(
      registered: true,
      revision: 'reviewed-revision',
      activeId: activeCredential,
      slots: List.of(credentialSlots),
    );
  }

  @override
  Future<void> addCredential(
    String base,
    String label,
    String key,
    String revision,
  ) async {
    credentialAdds.add((base, label, key, revision));
    credentialSlots.add(GatewayCredentialSlot(id: 'new-key', label: label));
  }

  @override
  Future<GatewayCredentialSwitchPreview> previewCredentialSwitch(
    String base,
    String id,
    String revision, {
    required bool Function() stillViewing,
  }) async {
    expect(stillViewing(), isTrue);
    credentialPreviews.add((base, id, revision));
    return GatewayCredentialSwitchPreview(
      ticket: 'ticket-${credentialPreviews.length}',
      currentModelId: savedProfile!.modelId,
      models: [
        if (credentialHasCurrentModel)
          GatewayModel(id: savedProfile!.modelId, name: '现用模型'),
        const GatewayModel(id: 'workbuddy-ai/private', name: '新模型'),
      ],
      disabledModelIds: const ['workbuddy-ai/private'],
    );
  }

  @override
  Future<void> commitCredentialSwitch(String ticket, String modelId) async {
    credentialActivations.add((ticket, modelId));
    activeCredential = credentialPreviews.last.$2;
  }

  @override
  Future<void> discardCredentialSwitch(String ticket) async {
    discardedCredentialPreviews.add(ticket);
  }

  @override
  Future<String> savedUserAgent(String address) async =>
      await savedAgents[address] ?? '';

  @override
  Future<void> saveUserAgent(
    String base,
    String userAgent,
    String revision, {
    required bool Function() stillViewing,
  }) async {
    expect(stillViewing(), isTrue);
    savedAgentEdits.add((base, userAgent, revision));
    if (saveAgentError case final error?) throw error;
    savedAgents[base] = Future.value(userAgent);
  }

  @override
  Future<List<GatewayModel>> findModels(
    String address,
    String enteredKey, {
    String userAgent = '',
  }) {
    requests.add((address, enteredKey, userAgent));
    return catalog.future;
  }

  @override
  Future<void> connectModel(
    String address,
    String enteredKey,
    String modelId, {
    String userAgent = '',
    bool makeDefault = true,
  }) async {
    choices.add((address, enteredKey, modelId, userAgent));
  }
}

void main() {
  const usb = 'http://127.0.0.1:3425/v1';
  final address = find.byKey(const Key('gateway-address'));
  final secret = find.byKey(const Key('gateway-key'));
  final discover = find.byKey(const Key('gateway-discover'));
  final use = find.byKey(const Key('gateway-use'));

  Future<void> open(WidgetTester tester, _Controller chat) async {
    await tester.pumpWidget(MaterialApp(home: GatewaySettings(chat: chat)));
    await tester.pump(const Duration(milliseconds: 200));
    await tester.pump();
    addTearDown(chat.dispose);
  }

  testWidgets(
    'the selected model can be used without scrolling to the end of a long catalog',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(340, 620);
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPhysicalSize);
      final chat = _Controller();
      await open(tester, chat);
      expect(chat.requests, isEmpty);
      expect(use, findsNothing);
      await tester.tap(discover);
      chat.catalog.complete([
        const GatewayModel(id: 'workbuddy-ai/glm-5.3', name: 'GLM'),
        for (var i = 0; i < 24; i++)
          GatewayModel(id: 'workbuddy-ai/demo-$i', name: 'Demo $i'),
        const GatewayModel(id: 'workbuddy/glm-5.3', name: 'GLM'),
      ]);
      await tester.pumpAndSettle();
      expect(chat.requests, [(usb, '', '')]);
      expect(find.text('WorkBuddy AI'), findsOneWidget);
      expect(find.text('WorkBuddy'), findsOneWidget);
      expect(tester.widget<FilledButton>(use).onPressed, isNull);
      final first = find.byKey(const ValueKey('workbuddy-ai/glm-5.3'));
      await tester.ensureVisible(first);
      await tester.tap(first);
      await tester.pump();
      expect(use.hitTestable(), findsOneWidget);
      final actionPosition = tester.getCenter(use);
      await tester.drag(find.byType(ListView), const Offset(0, -450));
      await tester.pumpAndSettle();
      expect(first.hitTestable(), findsNothing);
      expect(tester.getCenter(use), actionPosition);
      await tester.tap(use);
      await tester.pumpAndSettle();
      expect(chat.choices, [(usb, '', 'workbuddy-ai/glm-5.3', '')]);
      await tester.pumpWidget(const SizedBox());
    },
  );

  testWidgets(
    'key and address edits immediately invalidate stale discovery and clear the previous secret',
    (tester) async {
      final chat = _Controller()..saved.add(usb);
      await open(tester, chat);
      expect(find.text('已保存，留空继续用'), findsOneWidget);
      final field = tester.widget<TextField>(secret);
      expect(field.obscureText, isTrue);
      expect(field.enableInteractiveSelection, isFalse);
      expect(field.autofillHints, isNull);
      await tester.enterText(secret, 'fixture-only');
      expect(chat.invalidations, 1);
      await tester.tap(discover);
      await tester.enterText(address, 'https://other.example.test/v1');
      expect(chat.invalidations, 2);
      expect(field.controller!.text, isEmpty);
      chat.catalog.complete([
        const GatewayModel(id: 'workbuddy/wrong-endpoint', name: 'Stale'),
      ]);
      await tester.pump(const Duration(milliseconds: 200));
      await tester.pump();
      expect(find.text('已保存，留空继续用'), findsNothing);
      expect(use, findsNothing);
      expect(find.text('Stale'), findsNothing);
      expect(chat.requests, [(usb, 'fixture-only', '')]);
    },
  );

  testWidgets(
    'discovery uses the saved User-Agent of the current API base only',
    (tester) async {
      const old = 'https://relay.example.test/v1';
      const next = 'https://relay.example.test/other/v1';
      final oldAgent = Completer<String>();
      final nextAgent = Completer<String>();
      final chat = _Controller()
        ..savedAgents[old] = oldAgent.future
        ..savedAgents[next] = nextAgent.future;
      await open(tester, chat);
      await tester.enterText(address, old);
      await tester.enterText(address, next);
      await tester.tap(discover);
      expect(chat.requests, isEmpty);

      nextAgent.complete('Next-Base/2.0');
      await tester.pump();
      expect(chat.requests, [(next, '', 'Next-Base/2.0')]);
      oldAgent.complete('Previous-Base/1.0');
      chat.catalog.complete([
        const GatewayModel(id: 'workbuddy/new-endpoint', name: 'New endpoint'),
      ]);
      await tester.pumpAndSettle();
      final model = find.byKey(const ValueKey('workbuddy/new-endpoint'));
      await tester.ensureVisible(model);
      await tester.tap(model);
      await tester.pump();
      await tester.tap(use);
      await tester.pumpAndSettle();
      expect(chat.choices, [
        (next, '', 'workbuddy/new-endpoint', 'Next-Base/2.0'),
      ]);
    },
  );

  testWidgets(
    'changes a saved API path User-Agent without reconnecting or reselecting a model',
    (tester) async {
      const target = 'http://127.0.0.1:3425/other/v1';
      final chat = _Controller()
        ..savedProfile = const GatewayConnection(
          baseUrl: target,
          modelId: 'workbuddy/existing',
        )
        ..savedAgents[target] = Future.value('Old-Agent/1');
      await open(tester, chat);
      await tester.enterText(secret, 'unsaved-key-for-another-path');

      Future<Finder> edit() async {
        await tester.tap(find.byTooltip('已保存的连接'));
        await tester.pumpAndSettle();
        await tester.tap(find.byTooltip('管理 $target'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('修改 User-Agent'));
        await tester.pumpAndSettle();
        return find.descendant(
          of: find.byType(AlertDialog),
          matching: find.byType(TextField),
        );
      }

      final first = await edit();
      expect(tester.widget<TextField>(first).controller?.text, 'Old-Agent/1');
      await tester.enterText(first, 'Do-Not-Save/1');
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
      expect(chat.savedAgentEdits, isEmpty);

      chat.saveAgentError = 'user_agent_model';
      final field = await edit();
      await tester.enterText(field, 'Agent/2');
      await tester.pump();
      await tester.tap(find.text('验证并保存'));
      await tester.pumpAndSettle();
      expect(find.byType(AlertDialog), findsOneWidget);
      expect(find.textContaining('新目录未列出'), findsOneWidget);
      expect(tester.widget<TextField>(field).controller?.text, 'Agent/2');
      expect(await chat.savedUserAgent(target), 'Old-Agent/1');

      chat.saveAgentError = null;
      await tester.enterText(field, '');
      await tester.pump();
      await tester.tap(find.text('验证并保存'));
      await tester.pumpAndSettle();
      expect(find.byType(AlertDialog), findsNothing);
      expect(chat.savedAgentEdits, [
        (target, 'Agent/2', 'reviewed-revision'),
        (target, '', 'reviewed-revision'),
      ]);
      expect(chat.requests, isEmpty);
      expect(chat.choices, isEmpty);
      expect(tester.widget<TextField>(address).controller?.text, usb);
      expect(
        tester.widget<TextField>(secret).controller?.text,
        'unsaved-key-for-another-path',
      );
    },
  );

  testWidgets(
    'HTTP is available only for literal loopback addresses with valid ports',
    (tester) async {
      final chat = _Controller();
      await open(tester, chat);
      for (final (endpoint, allowed) in [
        ('http://127.0.0.1:6001/v1', true),
        ('http://[::1]:65000/v1', true),
        ('http://[::1]/v1', true),
        ('https://gateway.example.test/v1', true),
        ('http://localhost:6001/v1', false),
        ('http://127.1/v1', false),
        ('http://2130706433/v1', false),
        ('http://127.0.0.2/v1', false),
        ('http://[0:0:0:0:0:0:0:1]/v1', false),
        ('http://127.0.0.1@remote.example/v1', false),
        ('http://127.0.0.1:0/v1', false),
        ('http://127.0.0.1:65536/v1', false),
      ]) {
        await tester.enterText(address, endpoint);
        await tester.pump();
        expect(
          tester.widget<OutlinedButton>(discover).onPressed != null,
          allowed,
          reason: endpoint,
        );
      }
      expect(chat.requests, isEmpty);
      await tester.pumpWidget(const SizedBox());
    },
  );

  testWidgets(
    'adding a local key preserves the active key until an explicit switch',
    (tester) async {
      final chat = _Controller()
        ..savedProfile = const GatewayConnection(
          baseUrl: usb,
          modelId: 'workbuddy/test',
        );
      await open(tester, chat);
      await tester.tap(find.byTooltip('已保存的连接'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('管理 $usb'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('管理本机密钥'));
      await tester.pumpAndSettle();
      expect(find.byTooltip('管理 原连接凭据'), findsNothing);
      await tester.tap(find.text('添加密钥'));
      await tester.pumpAndSettle();
      final dialog = find.byType(AlertDialog);
      final fields = find.descendant(
        of: dialog,
        matching: find.byType(TextField),
      );
      await tester.enterText(fields.at(0), '备用账号');
      await tester.enterText(fields.at(1), 'synthetic-only');
      await tester.pump();
      expect(
        tester
            .widget<FilledButton>(find.widgetWithText(FilledButton, '添加'))
            .onPressed,
        isNotNull,
      );
      await tester.tap(find.text('添加'));
      await tester.pumpAndSettle();
      expect(chat.credentialAdds, [
        (usb, '备用账号', 'synthetic-only', 'reviewed-revision'),
      ]);
      expect(chat.requests, isEmpty);
      expect(chat.credentialActivations, isEmpty);
      expect(find.text('synthetic-only'), findsNothing);

      Future<void> offer() async {
        await tester.tap(find.byTooltip('管理 备用账号'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('查看此密钥的模型'));
        await tester.pumpAndSettle();
      }

      await offer();
      expect(chat.credentialPreviews, [(usb, 'new-key', 'reviewed-revision')]);
      expect(
        tester
            .widget<FilledButton>(find.widgetWithText(FilledButton, '确认切换密钥'))
            .onPressed,
        isNull,
      );
      await tester.tap(find.text('新模型'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
      expect(chat.credentialActivations, isEmpty);
      expect(chat.discardedCredentialPreviews, ['ticket-1']);
      await offer();
      await tester.tap(find.text('新模型'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('启用模型并切换密钥'));
      await tester.pumpAndSettle();
      expect(chat.credentialActivations, [
        ('ticket-2', 'workbuddy-ai/private'),
      ]);
      expect(find.byTooltip('管理 备用账号'), findsNothing);
    },
  );

  testWidgets(
    'keeps the current listed and enabled model as the initial choice',
    (tester) async {
      final chat = _Controller()
        ..savedProfile = const GatewayConnection(
          baseUrl: usb,
          modelId: 'workbuddy/test',
        )
        ..credentialHasCurrentModel = true;
      await open(tester, chat);
      await tester.tap(find.byTooltip('已保存的连接'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('管理 $usb'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('管理本机密钥'));
      await tester.pumpAndSettle();
      await tester.tap(find.byTooltip('管理 不使用密钥'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('查看此密钥的模型'));
      await tester.pumpAndSettle();
      expect(chat.credentialActivations, isEmpty);
      await tester.tap(find.text('确认切换密钥'));
      await tester.pumpAndSettle();
      expect(chat.credentialActivations, [('ticket-1', 'workbuddy/test')]);
    },
  );
}
