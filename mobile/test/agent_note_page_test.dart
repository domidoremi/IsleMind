import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/features/library/agent_note_page.dart';
import 'package:rsfl/src/rust/api/agent.dart';
import 'package:rsfl/src/rust/api/gateway.dart';
import 'package:rsfl/src/rust/api/library.dart';
import 'package:rsfl/src/rust/frb_generated.dart';

const _base = 'https://magpie.example.test/other/v1';
const _model = GatewayConnection(baseUrl: _base, modelId: 'workbuddy-ai/test');
const _preview = AgentPreview(
  ticket: 'fixture-ticket',
  conversationId: 'chat',
  workspaceName: '工作区 A',
  connection: _model,
  source: ChatSource(
    workspaceId: 'scope',
    itemId: 'source',
    title: '潮汐原文',
    revision: 2,
    offset: 3,
    excerpt: '下午低潮。',
  ),
);

class _AgentApi extends Fake implements RustLibApi {
  int starts = 0, stops = 0, followups = 0;
  bool waiting = false, loseReceipt = false;
  bool? usedNativeTool;
  final choices = <bool>[];
  AgentState state = AgentState.proposing;
  NoteState? note;

  @override
  Future<GatewayCredentialSettings> crateApiGatewayGatewayCredentialSettings({
    required String baseUrl,
  }) async {
    expect(baseUrl, _base);
    return const GatewayCredentialSettings(
      revision: 'fixture',
      activeId: 'legacy',
      registered: true,
      slots: [],
    );
  }

  void reset() {
    starts = stops = followups = 0;
    waiting = loseReceipt = false;
    usedNativeTool = null;
    choices.clear();
    state = AgentState.proposing;
    note = null;
  }

  AgentRun _row() => AgentRun(
    id: 'run',
    workspaceId: 'scope',
    conversationId: 'chat',
    connection: _model,
    sourceTitle: _preview.source.title,
    state: state,
    note: note == null
        ? null
        : NoteTask(
            id: 'task',
            title: '潮汐笔记',
            excerpt: _preview.source.excerpt,
            state: note!,
            resultId: note == NoteState.completed ? 'saved' : null,
          ),
    answer: state == AgentState.finished ? '这次没有保存。' : null,
    canContinue: state == AgentState.receiptReady,
  );

  @override
  Future<AgentRun> crateApiAgentStartAgentNote({
    required String ticket,
    required String apiKey,
    bool? nativeTool,
  }) async {
    expect(ticket, _preview.ticket);
    expect(apiKey, 'endpoint-fixture');
    starts++;
    usedNativeTool = nativeTool;
    if (!waiting) {
      state = AgentState.awaitingApproval;
      note = NoteState.proposed;
    }
    return _row();
  }

  @override
  Future<AgentRun> crateApiAgentAgentRun({
    required String workspaceId,
    required String runId,
  }) async {
    expect((workspaceId, runId), ('scope', 'run'));
    return _row();
  }

  @override
  Future<AgentRun> crateApiAgentDecideAgentNote({
    required String workspaceId,
    required String runId,
    required bool allow,
  }) async {
    expect((workspaceId, runId), ('scope', 'run'));
    choices.add(allow);
    state = AgentState.receiptReady;
    note = allow ? NoteState.completed : NoteState.cancelled;
    if (loseReceipt) throw StateError('lost bridge response');
    return _row();
  }

  @override
  Future<AgentRun> crateApiAgentContinueAgentNote({
    required String workspaceId,
    required String runId,
    required String apiKey,
  }) async {
    expect((workspaceId, runId, apiKey), ('scope', 'run', 'endpoint-fixture'));
    followups++;
    state = AgentState.finished;
    return _row();
  }

  @override
  Future<AgentRun> crateApiAgentStopAgentNote({
    required String workspaceId,
    required String runId,
  }) async {
    expect((workspaceId, runId), ('scope', 'run'));
    stops++;
    state = AgentState.cancelled;
    return _row();
  }
}

void main() {
  final api = _AgentApi();
  const channel = MethodChannel('com.islemind.rsfl/gateway');
  var keyReads = 0;
  Completer<String>? pendingKey;
  setUpAll(() => RustLib.initMock(api: api));
  tearDownAll(RustLib.dispose);

  Future<void> open(WidgetTester t) async {
    t.binding.defaultBinaryMessenger.setMockMethodCallHandler(channel, (
      call,
    ) async {
      expect(call.method, 'loadKey');
      expect(call.arguments, {'baseUrl': _base});
      keyReads++;
      return pendingKey?.future ?? 'endpoint-fixture';
    });
    addTearDown(
      () => t.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        channel,
        null,
      ),
    );
    await t.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) => Scaffold(
            body: TextButton(
              onPressed: () => Navigator.of(context).push<void>(
                MaterialPageRoute(
                  builder: (_) => AgentNotePage.preview(
                    preview: _preview,
                    resultBuilder: (id, body) =>
                        Scaffold(body: Text('$id: $body')),
                  ),
                ),
              ),
              child: const Text('预览任务'),
            ),
          ),
        ),
      ),
    );
    await t.tap(find.text('预览任务'));
    await t.pumpAndSettle();
  }

  Future<void> tap(WidgetTester t, String label) async {
    await t.tap(find.text(label));
    await t.pumpAndSettle();
  }

  setUp(() {
    api.reset();
    pendingKey = null;
    keyReads = 0;
  });

  testWidgets('only explicit actions send an excerpt and a refusal receipt', (
    t,
  ) async {
    await open(t);
    expect(find.text('下午低潮。'), findsOneWidget);
    expect(find.text('网关：$_base'), findsOneWidget);
    expect(keyReads, 0);
    expect(api.starts, 0);
    await tap(t, '发送摘录并获取建议');
    expect(api.starts, 1);
    expect(api.usedNativeTool, false);
    expect(keyReads, 1);
    expect(find.text('新笔记：潮汐笔记'), findsOneWidget);
    expect(api.choices, isEmpty);
    await tap(t, '拒绝保存');
    expect(api.choices, [false]);
    expect(api.followups, 0);
    expect(find.text('未保存笔记。'), findsOneWidget);
    await tap(t, '请模型说明结果');
    expect(api.followups, 1);
    expect(keyReads, 2);
    expect(find.text('这次没有保存。'), findsOneWidget);
    expect(find.text('请模型说明结果'), findsNothing);
  });

  testWidgets('the advanced option changes only the proposal transport', (
    t,
  ) async {
    await open(t);
    await tap(t, '高级选项');
    await tap(t, '使用原生工具建议（实验）');
    expect(api.starts, 0);
    await tap(t, '发送摘录并获取建议');
    expect(api.usedNativeTool, true);
    expect(api.choices, isEmpty);
    expect(find.text('允许本次保存'), findsOneWidget);
  });

  testWidgets(
    'a lost approval response offers a read rather than another write',
    (t) async {
      api.loseReceipt = true;
      await open(t);
      await tap(t, '发送摘录并获取建议');
      await tap(t, '允许本次保存');
      expect(find.text('允许本次保存'), findsNothing);
      await tap(t, '核对结果');
      await tap(t, '打开已保存笔记');
      expect(find.text('saved: 下午低潮。'), findsOneWidget);
      expect(api.choices, [true]);
      expect(api.followups, 0);
    },
  );

  testWidgets('stopping a pending proposal removes the decision controls', (
    t,
  ) async {
    api.waiting = true;
    await open(t);
    await tap(t, '发送摘录并获取建议');
    await tap(t, '停止任务');
    await t.pump(const Duration(seconds: 1));
    expect(api.stops, 1);
    expect(api.choices, isEmpty);
    expect(find.text('已停止'), findsOneWidget);
    expect(find.text('允许本次保存'), findsNothing);
  });

  testWidgets('leaving while the key is loading does not send a proposal', (
    t,
  ) async {
    final key = pendingKey = Completer<String>();
    await open(t);
    await t.tap(find.text('发送摘录并获取建议'));
    await t.pump();
    expect(keyReads, 1);
    await t.binding.handlePopRoute();
    key.complete('endpoint-fixture');
    await t.pumpAndSettle();
    expect(find.text('预览任务'), findsOneWidget);
    expect(api.starts, 0);
  });
}
