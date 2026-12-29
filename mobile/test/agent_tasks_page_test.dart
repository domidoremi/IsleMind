import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/features/library/agent_tasks_page.dart';
import 'package:rsfl/features/library/library_actions.dart';
import 'package:rsfl/src/rust/api/agent.dart';
import 'package:rsfl/src/rust/api/agent_workspace.dart';
import 'package:rsfl/src/rust/api/gateway.dart';
import 'package:rsfl/src/rust/frb_generated.dart';

const _scope = LibraryScope(id: 'scope', name: '合成工作区');
const _pending = AgentWorkspaceSummary(
  id: 'pending',
  question: '需批准的旧任务',
  state: AgentState.awaitingApproval,
  mode: WorkspaceAgentMode.answer,
);
const _receipt = AgentRunSummary(
  id: 'saved-run',
  sourceTitle: '更早的摘录建议',
  state: AgentState.receiptReady,
);

class _HistoryApi extends Fake implements RustLibApi {
  final reads = <(String, String?)>[];
  var failNext = true;

  @override
  Future<AgentWorkspacePage> crateApiAgentWorkspaceWorkspaceAgentRunsPage({
    required String workspaceId,
    String? before,
  }) async {
    expect(workspaceId, _scope.id);
    reads.add(('workspace', before));
    return AgentWorkspacePage(
      active: const [_pending],
      rows: before == null
          ? const [
              AgentWorkspaceSummary(
                id: 'new',
                question: '最近一次资料问答',
                state: AgentState.finished,
                mode: WorkspaceAgentMode.answer,
              ),
            ]
          : const [
              _pending,
              AgentWorkspaceSummary(
                id: 'old',
                question: '更早的资料问答',
                state: AgentState.finished,
                mode: WorkspaceAgentMode.answer,
              ),
            ],
      nextCursor: before == null ? 'workspace-before' : null,
    );
  }

  @override
  Future<AgentRunPage> crateApiAgentAgentRunsPage({
    required String workspaceId,
    String? before,
  }) async {
    expect(workspaceId, _scope.id);
    reads.add(('excerpt', before));
    if (before != null && failNext) {
      failNext = false;
      throw StateError('temporary read failure');
    }
    return AgentRunPage(
      active: [],
      rows: before == null
          ? const [
              AgentRunSummary(
                id: 'recent',
                sourceTitle: '最近的摘录建议',
                state: AgentState.cancelled,
              ),
            ]
          : const [_receipt],
      nextCursor: before == null ? 'excerpt-before' : null,
    );
  }

  @override
  Future<AgentRun> crateApiAgentAgentRun({
    required String workspaceId,
    required String runId,
  }) async {
    expect((workspaceId, runId), (_scope.id, _receipt.id));
    return AgentRun(
      id: runId,
      workspaceId: workspaceId,
      conversationId: 'old-chat',
      connection: const GatewayConnection(
        baseUrl: 'https://magpie.invalid/v1',
        modelId: 'workbuddy/fixture',
      ),
      sourceTitle: _receipt.sourceTitle,
      state: _receipt.state,
      note: const NoteTask(
        id: 'old-task',
        title: '原已保存笔记',
        excerpt: '笔记中保留原选段。',
        state: NoteState.completed,
        resultId: 'saved-note',
      ),
      canContinue: false,
    );
  }
}

class _Notes extends LibraryActions {
  final reads = <String>[];

  @override
  Future<LibraryItem> read(String scope, String id) async {
    expect((scope, id), (_scope.id, 'saved-note'));
    reads.add(id);
    return LibraryItem(
      id: id,
      title: '原已保存笔记',
      body: '笔记中保留原选段。',
      kind: LibraryKind.note,
      revision: 1,
    );
  }
}

void main() {
  final api = _HistoryApi();
  setUpAll(() => RustLib.initMock(api: api));
  tearDownAll(RustLib.dispose);

  testWidgets(
    'independent older pages retain pending work and open a receipt',
    (tester) async {
      final notes = _Notes();
      await tester.pumpWidget(
        MaterialApp(
          home: AgentTasksPage(scope: _scope, actions: notes),
        ),
      );
      await tester.pumpAndSettle();

      Future<void> tap(String label) async {
        await tester.tap(find.text(label));
        await tester.pumpAndSettle();
      }

      await tap('查看更早任务');
      expect(find.text('需批准的旧任务'), findsOneWidget);
      expect(find.text('更早的资料问答'), findsOneWidget);

      await tap('摘录笔记建议');
      await tap('查看更早任务');
      expect(find.text('最近的摘录建议'), findsOneWidget);
      await tap('读取失败，重试');
      await tap('更早的摘录建议');
      expect(find.text('允许本次保存'), findsNothing);
      await tap('打开已保存笔记');
      expect(notes.reads, ['saved-note']);
      expect(find.text('原已保存笔记'), findsWidgets);

      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.text('更早的摘录建议'), findsOneWidget);
      await tap('资料问答');
      expect(find.text('更早的资料问答'), findsOneWidget);
      expect(api.reads, [
        ('workspace', null),
        ('excerpt', null),
        ('workspace', 'workspace-before'),
        ('excerpt', 'excerpt-before'),
        ('excerpt', 'excerpt-before'),
      ]);
    },
  );
}
