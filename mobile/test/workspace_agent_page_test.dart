import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/services.dart' show MethodChannel, SystemChannels;
import 'package:flutter_rust_bridge/flutter_rust_bridge.dart'
    show AnyhowException;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/gateway_credentials.dart';
import 'package:rsfl/features/library/library_actions.dart';
import 'package:rsfl/features/library/library_source_page.dart';
import 'package:rsfl/features/library/workspace_agent_page.dart';
import 'package:rsfl/features/library/workspace_agent_run_page.dart';
import 'package:rsfl/src/rust/api/agent.dart';
import 'package:rsfl/src/rust/api/agent_workspace.dart';
import 'package:rsfl/src/rust/api/gateway.dart';
import 'package:rsfl/src/rust/api/library.dart' show ChatSource;
import 'package:rsfl/src/rust/frb_generated.dart';

const _scope = LibraryScope(id: 'fixture', name: '资料工作区');
const _connection = GatewayConnection(
  baseUrl: 'https://gateway.example.test/isolated/v1',
  modelId: 'workbuddy-ai/fixture',
);
const _fixed = GatewayConnection(
  baseUrl: 'https://gateway.example.test/agent/v1',
  modelId: 'workbuddy-ai/fixture',
);
const _source = ChatSource(
  workspaceId: 'fixture',
  itemId: 'tides',
  title: '潮汐记录',
  revision: 2,
  offset: 2,
  excerpt: '低潮在 12:40。',
);
const _secondSource = ChatSource(
  workspaceId: 'fixture',
  itemId: 'tide-correction',
  title: '潮汐更正',
  revision: 1,
  offset: 3,
  excerpt: '更新的低潮时间是 16:20。',
);
final _firstReceipt = NoteTask(
  id: 'local-note-task',
  title: '潮汐时间',
  excerpt: _source.excerpt,
  state: NoteState.completed,
  resultId: 'saved-note',
);

class _Credentials extends GatewayCredentials {
  _Credentials([this.target = _connection]);

  final GatewayConnection target;
  int reads = 0;
  Completer<String>? pending;

  @override
  Future<String> loadActiveKey(String baseUrl, {String? revision}) async {
    expect(baseUrl, target.baseUrl);
    reads++;
    return pending?.future ?? 'fixture-key';
  }
}

class _Api extends Fake implements RustLibApi {
  int previews = 0, starts = 0, stops = 0;
  int decisions = 0, continues = 0, runReads = 0;
  int answerSaves = 0, briefSaves = 0;
  int renameStarts = 0, renameDecisions = 0;
  bool loseRenameResponse = false;
  List<int> documentSources = [];
  WorkspaceAgentStepState? renameState;
  int? subsequentDocumentRevision;
  int stepReads = 0;
  final itemReads = <(String, String)>[];
  Completer<void>? pendingRunRead;
  List<WorkspaceAgentStep> steps = [];
  bool proposed = false, allowed = false, tookReceipt = false;
  bool loseApprovalResponse = false, loseAnswerSaveResponse = false;
  bool loseBriefSaveResponse = false;
  bool noteLimitReached = false;
  bool receiptTranscriptAvailable = true;
  bool approvalWasInterrupted = false;
  bool noteUnverified = false;
  bool offerSecondNote = false, secondNoteOffered = false;
  WorkspaceAgentStepState secondDecision = WorkspaceAgentStepState.pending;
  String? savedAnswerId, savedBriefDocumentId;
  String? previewParent;
  AgentWorkspaceRun? childRun;
  Completer<void>? followUpCommit;
  LibraryItem? answerNote, approvedNote, briefDocument;
  bool? suggestNote;
  int? requestedNoteLimit;
  AgentState state = AgentState.answering;
  WorkspaceAgentMode mode = WorkspaceAgentMode.answer;
  WorkspaceAssistant? assistant;
  WorkspaceSkill? skill, reviewedSkill;
  int legacyPreviews = 0;
  final libraryReads = <String>[];
  Completer<List<GatewayLibraryEntry>>? pendingLibrary;

  @override
  Future<LegacyWorkspaceAssistantDraft>
  crateApiAgentWorkspacePreviewLegacyWorkspaceAssistantJson({
    required List<int> bytes,
  }) async {
    legacyPreviews++;
    expect(bytes, [42]);
    return LegacyWorkspaceAssistantDraft(
      name: '迁入助理',
      instructions: '长' * 1300,
    );
  }

  @override
  Future<List<GatewayConnection>> crateApiGatewayGatewayConnections() async =>
      const [_connection, _fixed];

  @override
  Future<List<GatewayLibraryEntry>> crateApiGatewayGatewayLibrary({
    required String baseUrl,
  }) async {
    libraryReads.add(baseUrl);
    if (pendingLibrary case final pending?) {
      pendingLibrary = null;
      return pending.future;
    }
    final fixed = baseUrl == _fixed.baseUrl;
    return [
      const GatewayLibraryEntry(
        id: 'workbuddy/chat-only',
        name: '普通聊天模型',
        listed: true,
        manual: false,
        enabled: true,
        favorite: true,
        checkPassed: true,
      ),
      const GatewayLibraryEntry(
        id: 'workbuddy/advertised',
        name: '目录声明工具',
        listed: true,
        manual: false,
        enabled: true,
        favorite: false,
        nativeToolsAdvertised: true,
      ),
      GatewayLibraryEntry(
        id: _fixed.modelId,
        name: fixed ? '助理专用' : '普通模型',
        listed: true,
        manual: false,
        enabled: true,
        favorite: false,
        nativeToolsChecked: fixed ? true : null,
      ),
      const GatewayLibraryEntry(
        id: 'workbuddy/manual',
        name: '手动补录候选',
        listed: false,
        manual: true,
        enabled: true,
        favorite: false,
      ),
      const GatewayLibraryEntry(
        id: 'workbuddy-ai/disabled',
        name: '已停用模型',
        listed: true,
        manual: false,
        enabled: false,
        favorite: false,
        nativeToolsChecked: true,
      ),
    ];
  }

  @override
  Future<List<WorkspaceAssistant>>
  crateApiAgentWorkspaceListWorkspaceAssistants({
    required String workspaceId,
  }) async => [?assistant];

  @override
  Future<WorkspaceAssistant> crateApiAgentWorkspaceSaveWorkspaceAssistant({
    required String workspaceId,
    WorkspaceAssistant? original,
    required String name,
    required String instructions,
    required bool canSuggestNote,
    GatewayConnection? connection,
  }) async {
    expect((workspaceId, original, canSuggestNote), ('fixture', null, false));
    return assistant = WorkspaceAssistant(
      id: 'saved-assistant',
      revision: 1,
      name: name,
      instructions: instructions,
      canSuggestNote: canSuggestNote,
      connection: connection,
    );
  }

  @override
  Future<List<WorkspaceSkill>> crateApiAgentWorkspaceListWorkspaceSkills({
    required String workspaceId,
  }) async {
    expect(workspaceId, 'fixture');
    return [?skill];
  }

  @override
  Future<WorkspaceSkill> crateApiAgentWorkspaceSaveWorkspaceSkill({
    required String workspaceId,
    WorkspaceSkill? original,
    required String name,
    required String instructions,
  }) async {
    expect((workspaceId, original), ('fixture', skill));
    return skill = WorkspaceSkill(
      id: 'saved-skill',
      revision: (original?.revision ?? 0) + 1,
      name: name,
      instructions: instructions,
    );
  }

  @override
  Future<void> crateApiAgentWorkspaceDeleteWorkspaceSkill({
    required String workspaceId,
    required WorkspaceSkill original,
  }) async {
    expect((workspaceId, original), ('fixture', skill));
    skill = null;
  }

  AgentWorkspaceRun get _run => AgentWorkspaceRun(
    id: 'fixture-run',
    question: '什么时候低潮？',
    connection: assistant?.connection ?? _connection,
    state: state,
    mode: mode,
    skillName: reviewedSkill?.name,
    issue: approvalWasInterrupted
        ? 'agent_approval_interrupted'
        : suggestedQuery == null
        ? null
        : 'agent_more_sources',
    suggestedQuery: suggestedQuery,
    latestFollowUpId: childRun?.id,
    sources:
        proposed ||
            tookReceipt ||
            renameState != null ||
            suggestedQuery != null ||
            mode == WorkspaceAgentMode.brief
        ? [
            const AgentWorkspaceSource(number: 1, source: _source),
            if (offerSecondNote)
              const AgentWorkspaceSource(number: 2, source: _secondSource),
          ]
        : const [],
    brief: mode == WorkspaceAgentMode.brief && state == AgentState.finished
        ? [
            WorkspaceBriefItem(
              text: '低潮在 12:40。',
              sources: Int32List.fromList([1]),
            ),
          ]
        : null,
    note: _note,
    renameApproval: renameState == null
        ? null
        : WorkspaceDocumentRename(
            sourceNumber: 1,
            previousTitle: _source.title,
            proposedTitle: '潮汐时刻表',
            state: renameState!,
            committedRevision: renameState == WorkspaceAgentStepState.completed
                ? _source.revision + 1
                : null,
          ),
    noteApprovals: [
      if (secondNoteOffered)
        WorkspaceNoteApproval(
          ordinal: 1,
          sourceNumber: 1,
          note: _firstReceipt,
          state: WorkspaceAgentStepState.completed,
        ),
      if (_note case final active?)
        WorkspaceNoteApproval(
          ordinal: secondNoteOffered ? 2 : 1,
          sourceNumber: secondNoteOffered ? 2 : 1,
          note: active,
          state: secondNoteOffered
              ? secondDecision
              : switch (active.state) {
                  NoteState.proposed => WorkspaceAgentStepState.pending,
                  NoteState.completed => WorkspaceAgentStepState.completed,
                  NoteState.unverified => WorkspaceAgentStepState.unverified,
                  NoteState.expired => WorkspaceAgentStepState.stale,
                  NoteState.cancelled => WorkspaceAgentStepState.cancelled,
                },
        ),
    ],
    canContinue: state == AgentState.receiptReady && receiptTranscriptAvailable,
    noteSourceNumber: approvalWasInterrupted && proposed ? 1 : null,
    answer: tookReceipt ? '低潮在 12:40 [1]。' : null,
    savedAnswerId: savedAnswerId,
    savedBriefDocumentId: savedBriefDocumentId,
  );

  NoteTask? get _note {
    if (secondNoteOffered) {
      return NoteTask(
        id: 'second-note-task',
        title: '更正时间',
        excerpt: _secondSource.excerpt,
        state: switch (secondDecision) {
          WorkspaceAgentStepState.pending => NoteState.proposed,
          WorkspaceAgentStepState.completed => NoteState.completed,
          _ => NoteState.cancelled,
        },
        resultId: secondDecision == WorkspaceAgentStepState.completed
            ? 'second-saved-note'
            : null,
      );
    }
    if (!proposed) return null;
    final noteState = switch (state) {
      AgentState.awaitingApproval => NoteState.proposed,
      AgentState.receiptReady when noteUnverified => NoteState.unverified,
      _ => allowed ? NoteState.completed : NoteState.cancelled,
    };
    return NoteTask(
      id: _firstReceipt.id,
      title: _firstReceipt.title,
      excerpt: _firstReceipt.excerpt,
      state: noteState,
      resultId: allowed ? _firstReceipt.resultId : null,
    );
  }

  String? suggestedQuery;

  @override
  Future<AgentWorkspacePreview> crateApiAgentWorkspacePreviewWorkspaceAgent({
    required String workspaceId,
    required String question,
    required String query,
    String? assistantId,
    String? skillId,
    WorkspaceAgentMode? mode,
    String? followUpTo,
  }) async {
    expect((workspaceId, question, query), ('fixture', '什么时候低潮？', '潮汐'));
    previews++;
    final selectedAssistant = assistantId == null ? null : assistant;
    expect(assistantId, selectedAssistant?.id);
    expect(skillId, anyOf(isNull, skill?.id));
    previewParent = followUpTo;
    this.mode = mode ?? WorkspaceAgentMode.answer;
    reviewedSkill = skillId == null ? null : skill;
    return AgentWorkspacePreview(
      ticket: 'local-frozen-sources',
      workspaceName: '资料工作区',
      connection: selectedAssistant?.connection ?? _connection,
      sources: followUpTo == null
          ? [_source, if (offerSecondNote) _secondSource]
          : [_secondSource, _source],
      documentSourceIndexes:
          documentSources.isNotEmpty &&
              mode == WorkspaceAgentMode.answer &&
              followUpTo == null
          ? Int32List.fromList(documentSources)
          : null,
      assistant: selectedAssistant,
      skill: reviewedSkill,
    );
  }

  @override
  Future<AgentWorkspaceRun>
  crateApiAgentWorkspaceStartWorkspaceAgentWithDocumentRename({
    required String ticket,
    required List<int> sourceIndexes,
    required String apiKey,
  }) async {
    expect((ticket, apiKey), ('local-frozen-sources', 'fixture-key'));
    expect(sourceIndexes, [0]);
    renameStarts++;
    renameState = WorkspaceAgentStepState.pending;
    state = AgentState.awaitingApproval;
    return _run;
  }

  @override
  Future<AgentWorkspaceRun>
  crateApiAgentWorkspaceDecideWorkspaceDocumentRename({
    required String workspaceId,
    required String runId,
    required bool allow,
  }) async {
    expect((workspaceId, runId), ('fixture', 'fixture-run'));
    expect(renameState, WorkspaceAgentStepState.pending);
    renameDecisions++;
    renameState = allow
        ? WorkspaceAgentStepState.completed
        : WorkspaceAgentStepState.rejected;
    state = allow ? AgentState.finished : AgentState.cancelled;
    if (loseRenameResponse) throw AnyhowException('fixture response lost');
    return _run;
  }

  @override
  Future<AgentWorkspaceRun>
  crateApiAgentWorkspaceStartWorkspaceAgentWithNoteLimit({
    required String ticket,
    required List<int> sourceIndexes,
    required String apiKey,
    required int noteLimit,
  }) async {
    expect(ticket, 'local-frozen-sources');
    expect(sourceIndexes, offerSecondNote ? [0, 1] : [0]);
    expect(apiKey, 'fixture-key');
    if (noteLimitReached && noteLimit > 0) {
      throw AnyhowException('agent_note_limit');
    }
    suggestNote = noteLimit > 0;
    requestedNoteLimit = noteLimit;
    starts++;
    if (previewParent case final parent?) {
      if (followUpCommit case final commit?) await commit.future;
      return childRun = AgentWorkspaceRun(
        id: 'follow-up-run',
        question: _run.question,
        connection: _connection,
        state: AgentState.finished,
        mode: mode,
        followUpTo: parent,
        answer: '更正后为 16:20 [1]。',
        sources: const [AgentWorkspaceSource(number: 1, source: _secondSource)],
        noteApprovals: const [],
        canContinue: false,
      );
    }
    return _run;
  }

  @override
  Future<AgentWorkspaceRun> crateApiAgentWorkspaceDecideWorkspaceNoteForTask({
    required String workspaceId,
    required String runId,
    required String noteId,
    required bool allow,
  }) async {
    expect((workspaceId, runId, noteId), ('fixture', 'fixture-run', _note!.id));
    decisions++;
    if (secondNoteOffered) {
      secondDecision = allow
          ? WorkspaceAgentStepState.completed
          : WorkspaceAgentStepState.rejected;
    }
    allowed = allow;
    state = AgentState.receiptReady;
    if (!allow) {
      steps = [
        for (final step in steps)
          if (step.kind == WorkspaceAgentStepKind.noteApproval)
            WorkspaceAgentStep(
              sequence: step.sequence,
              kind: step.kind,
              state: WorkspaceAgentStepState.rejected,
              sourceNumber: step.sourceNumber,
            )
          else
            step,
      ];
    }
    if (loseApprovalResponse) throw StateError('approval response lost');
    return _run;
  }

  @override
  Future<AgentWorkspaceRun>
  crateApiAgentWorkspaceContinueWorkspaceAgentForTask({
    required String workspaceId,
    required String runId,
    required String noteId,
    required String apiKey,
  }) async {
    expect(
      (workspaceId, runId, noteId, apiKey),
      ('fixture', 'fixture-run', _note!.id, 'fixture-key'),
    );
    continues++;
    if (offerSecondNote && !secondNoteOffered) {
      expect(_note?.state, NoteState.completed);
      secondNoteOffered = true;
      state = AgentState.awaitingApproval;
      return _run;
    }
    tookReceipt = true;
    state = AgentState.finished;
    return _run;
  }

  @override
  Future<AgentWorkspaceRun> crateApiAgentWorkspaceWorkspaceAgentRun({
    required String workspaceId,
    required String runId,
  }) async {
    runReads++;
    if (pendingRunRead case final pending?) await pending.future;
    if (childRun case final child? when child.id == runId) {
      expect(workspaceId, 'fixture');
      return child;
    }
    expect((workspaceId, runId), ('fixture', 'fixture-run'));
    return _run;
  }

  @override
  Future<List<WorkspaceAgentStep>>
  crateApiAgentWorkspaceListWorkspaceAgentSteps({
    required String workspaceId,
    required String runId,
  }) async {
    expect((workspaceId, runId), ('fixture', 'fixture-run'));
    stepReads++;
    return steps;
  }

  @override
  Future<AgentWorkspaceRun> crateApiAgentWorkspaceSaveWorkspaceAgentAnswer({
    required String workspaceId,
    required String runId,
    required String title,
  }) async {
    expect((workspaceId, runId), ('fixture', 'fixture-run'));
    answerSaves++;
    savedAnswerId = 'saved-answer';
    answerNote = LibraryItem(
      id: savedAnswerId!,
      title: title,
      body: '${_run.answer}\n\n[1] 潮汐记录\n${_source.excerpt}',
      kind: LibraryKind.note,
      revision: 1,
    );
    if (loseAnswerSaveResponse) throw StateError('answer save response lost');
    return _run;
  }

  @override
  Future<AgentWorkspaceRun>
  crateApiAgentWorkspaceSaveWorkspaceAgentBriefDocument({
    required String workspaceId,
    required String runId,
    required String title,
  }) async {
    expect((workspaceId, runId), ('fixture', 'fixture-run'));
    briefSaves++;
    savedBriefDocumentId = 'saved-brief';
    briefDocument = LibraryItem(
      id: savedBriefDocumentId!,
      title: title,
      body: '1. 低潮在 12:40。 [1]\n\n来源（简报时的历史摘录）\n\n[1] 潮汐记录\n${_source.excerpt}',
      kind: LibraryKind.document,
      revision: 1,
    );
    if (loseBriefSaveResponse) throw StateError('brief save response lost');
    return _run;
  }

  @override
  Future<LibraryItem> crateApiLibraryReadLibraryItem({
    required String workspaceId,
    required String itemId,
  }) async {
    itemReads.add((workspaceId, itemId));
    if ((workspaceId, itemId) == ('fixture', _source.itemId)) {
      final renamed = renameState == WorkspaceAgentStepState.completed;
      return LibraryItem(
        id: 'tides',
        title: renamed ? '潮汐时刻表' : '潮汐记录',
        body: '原文低潮在 12:40。取消前请查新通知。',
        kind: LibraryKind.document,
        revision: subsequentDocumentRevision ?? (renamed ? 3 : 2),
      );
    }
    if ((workspaceId, itemId) == (_scope.id, _secondSource.itemId)) {
      return LibraryItem(
        id: _secondSource.itemId,
        title: _secondSource.title,
        body: '更正：${_secondSource.excerpt}',
        kind: LibraryKind.document,
        revision: _secondSource.revision,
      );
    }
    if ((workspaceId, itemId) == ('fixture', 'saved-note')) {
      return approvedNote ?? (throw StateError('note deleted'));
    }
    if ((workspaceId, itemId) == ('fixture', 'second-saved-note')) {
      expect(secondDecision, WorkspaceAgentStepState.completed);
      return LibraryItem(
        id: 'second-saved-note',
        kind: LibraryKind.note,
        title: '更正时间',
        body: _secondSource.excerpt,
        revision: 1,
      );
    }
    if ((workspaceId, itemId) == ('fixture', 'saved-brief')) {
      return briefDocument ?? (throw StateError('document deleted'));
    }
    expect((workspaceId, itemId), ('fixture', 'saved-answer'));
    return answerNote ?? (throw StateError('note deleted'));
  }

  @override
  Future<AgentWorkspaceRun> crateApiAgentWorkspaceStopWorkspaceAgent({
    required String workspaceId,
    required String runId,
  }) async {
    expect((workspaceId, runId), ('fixture', 'fixture-run'));
    stops++;
    if (state == AgentState.receiptReady) {
      receiptTranscriptAvailable = false;
    } else {
      state = AgentState.cancelled;
      if (secondNoteOffered) secondDecision = WorkspaceAgentStepState.cancelled;
      if (renameState == WorkspaceAgentStepState.pending) {
        renameState = WorkspaceAgentStepState.cancelled;
      }
    }
    return _run;
  }
}

class _ReviewActions extends LibraryActions {
  _ReviewActions(this.revision);

  final int revision;
  int proposals = 0, saves = 0;

  @override
  Future<LibraryItem> read(String scope, String id) async {
    expect((scope, id), (_scope.id, _source.itemId));
    return LibraryItem(
      id: id,
      title: _source.title,
      body: '原文${_source.excerpt}请查新通知。',
      kind: LibraryKind.document,
      revision: revision,
    );
  }

  @override
  Future<NoteTask> propose(
    String scope,
    LibraryItem item,
    int offset,
    String excerpt,
    String title,
  ) async {
    expect(
      (scope, item.id, item.revision, offset, excerpt, title),
      (
        _scope.id,
        _source.itemId,
        _source.revision,
        _source.offset,
        _source.excerpt,
        '潮汐时间',
      ),
    );
    proposals++;
    return NoteTask(
      id: 'fresh-task',
      title: title,
      excerpt: excerpt,
      state: NoteState.proposed,
    );
  }

  @override
  Future<NoteTask> permit(String scope, String id) async {
    expect((scope, id), (_scope.id, 'fresh-task'));
    saves++;
    return NoteTask(
      id: id,
      title: '潮汐时间',
      excerpt: _source.excerpt,
      state: NoteState.completed,
      resultId: 'new-note',
    );
  }
}

void main() {
  final api = _Api();
  setUpAll(() => RustLib.initMock(api: api));
  tearDownAll(RustLib.dispose);
  setUp(() {
    api.libraryReads.clear();
    api.pendingLibrary = null;
    api.previews = api.starts = api.stops = 0;
    api.decisions = api.continues = api.runReads = 0;
    api.answerSaves = api.briefSaves = 0;
    api.renameStarts = api.renameDecisions = 0;
    api.loseRenameResponse = false;
    api.documentSources = [];
    api.renameState = null;
    api.subsequentDocumentRevision = null;
    api.stepReads = 0;
    api.itemReads.clear();
    api.pendingRunRead = null;
    api.steps = [];
    api.proposed = api.allowed = api.tookReceipt = false;
    api.loseApprovalResponse = api.loseAnswerSaveResponse =
        api.loseBriefSaveResponse = false;
    api.noteLimitReached = false;
    api.receiptTranscriptAvailable = true;
    api.approvalWasInterrupted = api.noteUnverified = false;
    api.offerSecondNote = api.secondNoteOffered = false;
    api.secondDecision = WorkspaceAgentStepState.pending;
    api.savedAnswerId = api.savedBriefDocumentId = null;
    api.answerNote = api.approvedNote = api.briefDocument = null;
    api.suggestNote = null;
    api.requestedNoteLimit = null;
    api.suggestedQuery = null;
    api.previewParent = null;
    api.childRun = null;
    api.followUpCommit = null;
    api.state = AgentState.answering;
    api.mode = WorkspaceAgentMode.answer;
    api.assistant = null;
    api.skill = api.reviewedSkill = null;
    api.legacyPreviews = 0;
  });

  for (final stale in [false, true]) {
    testWidgets('interrupted note requires local review (stale: $stale)', (
      t,
    ) async {
      api.proposed = true;
      api.approvalWasInterrupted = true;
      api.state = AgentState.interrupted;
      final keys = _Credentials();
      final actions = _ReviewActions(_source.revision + (stale ? 1 : 0));
      await t.pumpWidget(
        MaterialApp(
          home: WorkspaceAgentRunPage(
            scope: _scope,
            actions: actions,
            credentials: keys,
            id: 'fixture-run',
          ),
        ),
      );
      await t.pumpAndSettle();
      expect(find.text('旧笔记建议：潮汐时间'), findsOneWidget);
      expect(
        find.byWidgetPredicate(
          (widget) =>
              widget is SelectableText && widget.data == _source.excerpt,
        ),
        findsOneWidget,
      );
      expect(find.text('允许本次保存'), findsNothing);
      expect(find.text('发送结果并继续回答'), findsNothing);
      await t.tap(find.text('核对原文并另存'));
      await t.pumpAndSettle();
      expect(find.byTooltip('管理内容'), findsNothing);
      expect(find.text('让 Agent 建议笔记'), findsNothing);
      final save = find.text('将高亮摘录另存为笔记');
      if (stale) {
        expect(find.text('已保存的历史摘录（非当前原文）'), findsOneWidget);
        expect(save, findsNothing);
        expect((actions.proposals, actions.saves), (0, 0));
      } else {
        expect(find.text(_source.title), findsOneWidget);
        expect((actions.proposals, actions.saves), (0, 0));
        await t.tap(save);
        await t.pumpAndSettle();
        expect(
          t.widget<EditableText>(find.byType(EditableText)).controller.text,
          '潮汐时间',
        );
        await t.tap(find.text('查看保存请求'));
        await t.pumpAndSettle();
        expect((actions.proposals, actions.saves), (1, 0));
        await t.tap(find.byKey(const Key('note-permit')));
        await t.pumpAndSettle();
        expect(actions.saves, 1);
      }
      expect(
        (api.decisions, api.continues, api.starts, keys.reads),
        (0, 0, 0, 0),
      );
    });
  }

  testWidgets('interrupted receipt answer does not reopen a declined note', (
    t,
  ) async {
    api.proposed = true;
    api.state = AgentState.interrupted;
    final keys = _Credentials();
    final actions = _ReviewActions(_source.revision);
    await t.pumpWidget(
      MaterialApp(
        home: WorkspaceAgentRunPage(
          scope: _scope,
          actions: actions,
          credentials: keys,
          id: 'fixture-run',
        ),
      ),
    );
    await t.pumpAndSettle();
    expect(find.text('未保存笔记。'), findsOneWidget);
    expect(find.text('用原问题重新发起'), findsOneWidget);
    expect(find.text('旧笔记建议：潮汐时间'), findsNothing);
    expect(find.text('核对原文并另存'), findsNothing);
    expect(find.text('允许本次保存'), findsNothing);
    expect(find.text('发送结果并继续回答'), findsNothing);
    expect((api.decisions, api.continues, keys.reads), (0, 0, 0));
    expect((actions.proposals, actions.saves), (0, 0));
  });

  testWidgets('checking a receipt reads back its local result without replay', (
    t,
  ) async {
    api.proposed = api.noteUnverified = true;
    api.receiptTranscriptAvailable = false;
    api.state = AgentState.receiptReady;
    final keys = _Credentials();
    final actions = _ReviewActions(_source.revision);
    await t.pumpWidget(
      MaterialApp(
        home: WorkspaceAgentRunPage(
          scope: _scope,
          actions: actions,
          credentials: keys,
          id: 'fixture-run',
        ),
      ),
    );
    await t.pumpAndSettle();
    final check = find.text('核对保存结果');
    expect(check, findsOneWidget);
    expect(find.text('允许本次保存'), findsNothing);
    expect(find.text('发送结果并继续回答'), findsNothing);
    expect(api.runReads, 1);
    await t.tap(check);
    await t.pumpAndSettle();
    expect(find.text('尚未确认笔记是否写入。'), findsOneWidget);

    api.noteUnverified = false;
    api.allowed = true;
    await t.tap(check);
    await t.pumpAndSettle();
    expect(find.text('已保存一份笔记：潮汐时间'), findsOneWidget);
    expect(find.text('打开已保存笔记'), findsOneWidget);
    expect(check, findsNothing);
    expect(api.runReads, 3);
    expect(
      (api.decisions, api.continues, api.starts, keys.reads),
      (0, 0, 0, 0),
    );
    expect((actions.proposals, actions.saves), (0, 0));
  });

  Future<void> launch(WidgetTester t, _Credentials keys) async {
    await t.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) => Scaffold(
            body: TextButton(
              onPressed: () => Navigator.of(context).push<void>(
                MaterialPageRoute(
                  builder: (_) => WorkspaceAgentPage(
                    scope: _scope,
                    actions: const LibraryActions(),
                    initialQuery: '潮汐',
                    credentials: keys,
                  ),
                ),
              ),
              child: const Text('进入资料问答'),
            ),
          ),
        ),
      ),
    );
    await t.tap(find.text('进入资料问答'));
    await t.pumpAndSettle();
  }

  Future<void> reveal(WidgetTester t, Finder target) => t.scrollUntilVisible(
    target,
    200,
    scrollable: find
        .byWidgetPredicate(
          (widget) =>
              widget is Scrollable &&
              widget.axisDirection == AxisDirection.down,
        )
        .first,
  );

  Future<void> prepare(WidgetTester t, _Credentials keys) async {
    expect(find.byType(WorkspaceAgentPage), findsOneWidget);
    await t.enterText(find.byType(TextField).first, '什么时候低潮？');
    await t.pumpAndSettle();
    final search = find.text('查找摘录');
    await reveal(t, search);
    await t.tap(search);
    await t.pumpAndSettle();
    expect(api.previews, 1);
    final send = find.widgetWithText(FilledButton, '确认并发送问题');
    await reveal(t, send);
    expect(t.widget<FilledButton>(send).onPressed, isNull);
    expect(keys.reads, 0);
    expect(api.starts, 0);
    final excerpt = find.text('潮汐记录');
    await t.ensureVisible(excerpt);
    await t.tap(excerpt);
    await t.pump();
    await reveal(t, send);
    expect(t.widget<FilledButton>(send).onPressed, isNotNull);
  }

  Future<void> review(WidgetTester t, _Credentials keys) async {
    await launch(t, keys);
    await prepare(t, keys);
  }

  Future<void> launchRun(
    WidgetTester t,
    _Credentials keys, {
    double textScale = 1,
  }) async {
    await t.pumpWidget(
      MaterialApp(
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context)
              .copyWith(textScaler: TextScaler.linear(textScale)),
          child: child!,
        ),
        home: WorkspaceAgentRunPage(
          scope: _scope,
          actions: const LibraryActions(),
          credentials: keys,
          id: 'fixture-run',
        ),
      ),
    );
    await t.pumpAndSettle();
  }

  testWidgets('a local source read does not prove that the model received it', (
    t,
  ) async {
    final keys = _Credentials();
    api.state = AgentState.interrupted;
    api.steps = const [
      WorkspaceAgentStep(
        sequence: 1,
        kind: WorkspaceAgentStepKind.sourceRead,
        state: WorkspaceAgentStepState.completed,
        sourceNumber: 2,
      ),
      WorkspaceAgentStep(
        sequence: 2,
        kind: WorkspaceAgentStepKind.modelRequest,
        state: WorkspaceAgentStepState.interrupted,
      ),
    ];
    await launchRun(t, keys);
    final disclosure = find.text('执行记录');
    final completed = find.text('读取本机摘录 [2]：已完成');
    final attempted = find.text('模型请求：已中断，未确认结果');
    await reveal(t, disclosure);
    expect(completed, findsNothing);
    expect(attempted, findsNothing);
    expect(api.stepReads, 0);

    await t.tap(disclosure);
    await t.pumpAndSettle();
    expect(completed, findsOneWidget);
    expect(attempted, findsOneWidget);
    expect(t.getTopLeft(completed).dy, lessThan(t.getTopLeft(attempted).dy));
    expect((api.stepReads, api.runReads), (1, 1));
    expect(
      (api.starts, api.decisions, api.continues, keys.reads),
      (0, 0, 0, 0),
    );
  });

  testWidgets('a rejected write remains in the record after continuation', (
    t,
  ) async {
    final keys = _Credentials();
    api.state = AgentState.awaitingApproval;
    api.proposed = true;
    api.steps = const [
      WorkspaceAgentStep(
        sequence: 1,
        kind: WorkspaceAgentStepKind.noteApproval,
        state: WorkspaceAgentStepState.pending,
      ),
    ];
    await launchRun(t, keys);

    final disclosure = find.text('执行记录');
    final rejection = find.text('笔记审批：已拒绝');
    await reveal(t, disclosure);
    await t.tap(disclosure);
    await t.pumpAndSettle();
    expect(find.text('笔记审批：等待处理'), findsOneWidget);

    final reject = find.text('拒绝保存');
    await t.ensureVisible(reject);
    await t.tap(reject);
    await t.pumpAndSettle();
    final continueReply = find.text('发送结果并继续回答');
    await reveal(t, continueReply);
    await t.tap(continueReply);
    await t.pumpAndSettle();
    final answer = find.text('低潮在 12:40 [1]。');
    await reveal(t, answer);
    expect(answer, findsOneWidget);
    await reveal(t, rejection);
    expect(rejection, findsOneWidget);

    await t.pumpWidget(const SizedBox.shrink());
    await launchRun(t, keys);
    await reveal(t, disclosure);
    expect(rejection, findsNothing);
    await t.tap(disclosure);
    await t.pumpAndSettle();
    expect(rejection, findsOneWidget);
    expect(
      (api.decisions, api.allowed, api.continues, keys.reads),
      (1, false, 1, 1),
    );
  });

  testWidgets('an old task without execution records still shows its answer', (
    t,
  ) async {
    final keys = _Credentials();
    api.state = AgentState.finished;
    api.tookReceipt = true;
    await launchRun(t, keys);
    expect(find.text('低潮在 12:40 [1]。'), findsOneWidget);
    final disclosure = find.text('执行记录');
    await reveal(t, disclosure);
    await t.tap(disclosure);
    await t.pumpAndSettle();
    expect(find.text('本次任务没有执行记录。'), findsOneWidget);
    expect(
      (api.stepReads, api.starts, api.continues, keys.reads),
      (1, 0, 0, 0),
    );
  });

  for (final (state, decision, resultState, resultText) in [
    (WorkspaceAgentStepState.completed, '已完成', AgentState.finished, '已完成'),
    (WorkspaceAgentStepState.rejected, '已拒绝', AgentState.cancelled, '已取消'),
    (WorkspaceAgentStepState.cancelled, '已取消', AgentState.cancelled, '已取消'),
    (WorkspaceAgentStepState.stale, '已失效', AgentState.stale, '已失效'),
    (
      WorkspaceAgentStepState.interrupted,
      '已中断，未确认结果',
      AgentState.interrupted,
      '已中断，未确认结果',
    ),
  ]) {
    testWidgets('rename checkpoint on reopen reflects $state', (t) async {
      final keys = _Credentials();
      api.state = resultState;
      api.renameState = state;
      api.steps = [
        const WorkspaceAgentStep(
          sequence: 1,
          kind: WorkspaceAgentStepKind.sourceRead,
          state: WorkspaceAgentStepState.completed,
          sourceNumber: 1,
        ),
        const WorkspaceAgentStep(
          sequence: 2,
          kind: WorkspaceAgentStepKind.modelRequest,
          state: WorkspaceAgentStepState.completed,
        ),
        WorkspaceAgentStep(
          sequence: 3,
          kind: WorkspaceAgentStepKind.result,
          state: switch (resultState) {
            AgentState.finished => WorkspaceAgentStepState.completed,
            AgentState.cancelled => WorkspaceAgentStepState.cancelled,
            _ => state,
          },
        ),
      ];
      await launchRun(
        t,
        keys,
      ); // Reads the persisted run, with no initial view.

      final disclosure = find.text('执行记录');
      final proposal = find.text('模型请求：已完成');
      final approval = find.text('重命名审批 [1]：$decision');
      final write = find.text('写入新标题 [1]：已完成');
      final result = find.text('生成结果：$resultText');
      await reveal(t, disclosure);
      expect(approval, findsNothing);
      expect(write, findsNothing);
      expect(api.stepReads, 0);

      await t.tap(disclosure);
      await t.pumpAndSettle();
      expect(approval, findsOneWidget);
      expect(t.getTopLeft(proposal).dy, lessThan(t.getTopLeft(approval).dy));
      if (state == WorkspaceAgentStepState.completed) {
        expect(write, findsOneWidget);
        expect(t.getTopLeft(approval).dy, lessThan(t.getTopLeft(write).dy));
        expect(t.getTopLeft(write).dy, lessThan(t.getTopLeft(result).dy));
      } else {
        expect(write, findsNothing);
        expect(t.getTopLeft(approval).dy, lessThan(t.getTopLeft(result).dy));
      }
      expect((api.stepReads, api.runReads), (1, 1));
      expect((api.renameDecisions, api.continues, keys.reads), (0, 0, 0));
    });
  }

  testWidgets('a saved read-only assistant shows and uses the fixed base', (
    t,
  ) async {
    final keys = _Credentials(_fixed);
    await launch(t, keys);
    await t.tap(find.text('资料助理'));
    await t.pumpAndSettle();
    await t.tap(find.byTooltip('新建资料助理'));
    await t.pumpAndSettle();
    final fields = find.byType(TextField);
    await t.enterText(fields.first, '潮汐助理');
    await t.enterText(fields.last, '先列结论，再列出处。');
    await t.pump();
    expect(find.text('跟随会话'), findsOneWidget);
    await t.tap(find.text('任务模型'));
    await t.pumpAndSettle();
    expect(find.text('资料问答已验证'), findsNothing);
    expect(find.text('已停用模型'), findsNothing);
    expect(find.text('手动补录候选'), findsOneWidget);
    expect(find.textContaining('网关声明支持工具'), findsOneWidget);
    expect(find.text('普通聊天模型'), findsOneWidget);
    final verifiedOnly = find.widgetWithText(FilterChip, '仅显示已验证');
    await t.tap(verifiedOnly);
    await t.pumpAndSettle();
    expect(find.text('没有符合条件的已验证模型。'), findsOneWidget);
    expect(find.text('普通聊天模型'), findsNothing);
    await t.tap(find.byType(DropdownButton<GatewayConnection>));
    await t.pumpAndSettle();
    await t.tap(find.text(_fixed.baseUrl).last);
    await t.pumpAndSettle();
    expect(find.text('已停用模型'), findsNothing);
    expect(find.textContaining('资料问答已验证'), findsOneWidget);
    expect(find.text('目录声明工具'), findsNothing);
    expect(api.libraryReads, [_connection.baseUrl, _fixed.baseUrl]);
    final model = find.widgetWithText(ListTile, '助理专用');
    await t.tap(verifiedOnly);
    await t.pumpAndSettle();
    expect(
      t.getTopLeft(model).dy,
      lessThan(t.getTopLeft(find.text('普通聊天模型')).dy),
    );
    final search = find.byType(TextField);
    await t.enterText(search, '  WORKBUDDY/CHAT-ONLY  ');
    await t.pumpAndSettle();
    expect(model, findsNothing);
    expect(find.text('普通聊天模型'), findsOneWidget);
    await t.enterText(search, _fixed.modelId);
    await t.pumpAndSettle();
    await t.tap(model);
    await t.pumpAndSettle();
    final save = find.widgetWithText(FilledButton, '保存助理');
    await reveal(t, save);
    expect(t.widget<FilledButton>(save).onPressed, isNotNull);
    await t.tap(save);
    await t.pumpAndSettle();
    expect(api.assistant?.name, '潮汐助理');
    expect(api.assistant?.connection, _fixed);
    expect((keys.reads, api.starts), (0, 0));
    await t.tap(find.text('潮汐助理'));
    await t.pumpAndSettle();
    expect(find.widgetWithText(ListTile, '潮汐助理'), findsOneWidget);
    await prepare(t, keys);
    expect(
      find.text('发送到 ${_fixed.modelId}\n${_fixed.baseUrl}'),
      findsOneWidget,
    );
    final instructions = find.text('随问题发送的助理指令');
    await t.ensureVisible(instructions);
    await t.tap(instructions);
    await t.pumpAndSettle();
    expect(find.text('先列结论，再列出处。'), findsOneWidget);
    expect(find.text('允许模型提出笔记建议'), findsNothing);
    final send = find.text('确认并发送问题');
    await reveal(t, send);
    await t.tap(send);
    await t.pump();
    await t.pump(const Duration(milliseconds: 350));
    expect((keys.reads, api.starts, api.suggestNote), (1, 1, false));
  });

  testWidgets(
    'changing connections hides the old model list until the new read',
    (t) async {
      final keys = _Credentials();
      api.assistant = const WorkspaceAssistant(
        id: 'saved',
        revision: 1,
        name: '已保存助理',
        instructions: '只引用原文。',
        canSuggestNote: false,
        connection: _fixed,
      );
      await launch(t, keys);
      await t.tap(find.text('资料助理'));
      await t.pumpAndSettle();
      await t.tap(find.byTooltip('管理 已保存助理'));
      await t.pumpAndSettle();
      await t.tap(find.text('编辑'));
      await t.pumpAndSettle();
      await t.tap(find.text('任务模型'));
      await t.pumpAndSettle();
      expect(find.textContaining('资料问答已验证'), findsOneWidget);
      final unread = Completer<List<GatewayLibraryEntry>>();
      api.pendingLibrary = unread;
      await t.tap(find.byType(DropdownButton<GatewayConnection>));
      await t.pumpAndSettle();
      await t.tap(find.text(_connection.baseUrl).last);
      await t.pump();
      await t.pump(const Duration(milliseconds: 350));
      expect(find.text('助理专用'), findsNothing);
      expect(find.textContaining('资料问答已验证'), findsNothing);
      unread.completeError(StateError('Unavailable synthetic local directory'));
      await t.pumpAndSettle();
      final reload = find.text('读取失败，重新读取');
      expect(reload, findsOneWidget);
      await t.tap(reload);
      await t.pumpAndSettle();
      expect(find.text('普通模型'), findsOneWidget);
      expect(find.textContaining('资料问答已验证'), findsNothing);
      expect(api.libraryReads, [
        _fixed.baseUrl,
        _connection.baseUrl,
        _connection.baseUrl,
      ]);
      await t.pageBack();
      await t.pumpAndSettle();
      expect(find.text('${_fixed.modelId}\n${_fixed.baseUrl}'), findsOneWidget);
      expect(api.assistant?.connection, _fixed);
      expect((keys.reads, api.starts), (0, 0));
    },
  );

  testWidgets('legacy import is an editable read-only draft until saved', (
    t,
  ) async {
    const channel = MethodChannel('com.islemind.rsfl/backup-files');
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    Uint8List? file;
    messenger.setMockMethodCallHandler(channel, (call) async {
      expect(call.method, 'openAgentDefinition');
      return file;
    });
    addTearDown(() => messenger.setMockMethodCallHandler(channel, null));

    final keys = _Credentials();
    await launch(t, keys);
    await t.tap(find.text('资料助理'));
    await t.pumpAndSettle();
    final button = find.byTooltip('导入旧版 Agent 定义');
    await t.tap(button);
    await t.pumpAndSettle();
    expect(api.legacyPreviews, 0);
    expect(api.assistant, isNull);

    file = Uint8List.fromList([42]);
    await t.tap(button);
    await t.pumpAndSettle();
    expect(api.legacyPreviews, 1);
    expect(find.text('跟随会话'), findsOneWidget);
    expect(
      t.widget<CheckboxListTile>(find.byType(CheckboxListTile)).value,
      false,
    );
    final text = find.byType(TextField).last;
    expect(t.widget<TextField>(text).controller?.text.length, 1300);
    final save = find.widgetWithText(FilledButton, '保存助理');
    await reveal(t, save);
    expect(t.widget<FilledButton>(save).onPressed, isNull);
    await t.pageBack();
    await t.pumpAndSettle();
    expect(api.assistant, isNull);

    await t.tap(button);
    await t.pumpAndSettle();
    await t.enterText(text, '先列出处。');
    await t.pump();
    await reveal(t, save);
    await t.tap(save);
    await t.pumpAndSettle();
    expect(api.assistant?.name, '迁入助理');
    expect(api.assistant?.instructions, '先列出处。');
    expect(api.assistant?.connection, isNull);
    expect((keys.reads, api.starts), (0, 0));
  });

  testWidgets('chosen excerpt requires explicit send and task can stop', (
    t,
  ) async {
    final keys = _Credentials();
    await review(t, keys);
    await t.tap(find.text('确认并发送问题'));
    await t.pump();
    await t.pump(const Duration(milliseconds: 350));
    expect((keys.reads, api.starts, api.stops), (1, 1, 0));
    expect(api.suggestNote, isFalse);
    await t.tap(find.text('停止任务'));
    await t.pumpAndSettle();
    expect(api.stops, 1);
    expect(find.text('已停止'), findsOneWidget);
  });

  testWidgets(
    'rename authorization needs a selected document and excludes notes',
    (t) async {
      api.documentSources = [0];
      api.offerSecondNote = true;
      final keys = _Credentials();
      await review(t, keys);
      final rename = find.widgetWithText(CheckboxListTile, '建议重命名文档');
      final notes = find.widgetWithText(CheckboxListTile, '允许模型提出笔记建议');
      final document = find.widgetWithText(CheckboxListTile, _source.title);
      final renameSend = find.text('发送并请求重命名建议');

      Future<void> check(Finder tile, bool selected) async {
        await reveal(t, tile);
        expect(t.widget<CheckboxListTile>(tile).value, selected);
      }

      Future<void> tap(Finder target) async {
        await reveal(t, target);
        await t.tap(target);
        await t.pumpAndSettle();
      }

      await check(rename, false);
      await tap(notes);
      await tap(rename);
      await check(notes, false);
      await tap(notes);
      await check(rename, false);
      await tap(rename);
      await t.ensureVisible(document);
      await tap(document);
      expect(rename, findsNothing);
      await tap(document);
      await check(rename, false);
      await tap(rename);
      expect((keys.reads, api.starts, api.renameStarts), (0, 0, 0));
      await tap(renameSend);
      expect((keys.reads, api.starts, api.renameStarts), (1, 0, 1));
      expect(find.text('等待你审批重命名'), findsOneWidget);
    },
  );

  testWidgets(
    'rename approval reviews the exact source and rechecks on return',
    (t) async {
      final keys = _Credentials();
      api.renameState = WorkspaceAgentStepState.pending;
      api.state = AgentState.awaitingApproval;
      await launchRun(t, keys);
      expect(find.text('原标题：潮汐记录'), findsOneWidget);
      expect(find.text('新标题：潮汐时刻表'), findsOneWidget);

      final openSource = find.text('查看原文');
      await reveal(t, openSource);
      await t.tap(openSource);
      await t.pumpAndSettle();
      final reader = t.widget<LibrarySourcePage>(
        find.byType(LibrarySourcePage),
      );
      expect(reader.readOnly, isTrue);
      expect(reader.itemId, _source.itemId);
      expect(reader.expectedRevision, _source.revision);
      expect(reader.excerpt, _source.excerpt);

      api.renameState = WorkspaceAgentStepState.stale;
      api.state = AgentState.stale;
      final refresh = api.pendingRunRead = Completer<void>();
      await t.pageBack();
      await t.pump();
      await t.pump(const Duration(milliseconds: 500));
      final approve = find.widgetWithText(FilledButton, '允许本次重命名');
      final reject = find.widgetWithText(OutlinedButton, '拒绝重命名');
      await reveal(t, approve);
      expect(t.widget<FilledButton>(approve).onPressed, isNull);
      expect(t.widget<OutlinedButton>(reject).onPressed, isNull);
      refresh.complete();
      await t.pumpAndSettle();
      expect(find.text('重命名建议已失效'), findsOneWidget);
      expect(approve, findsNothing);
      expect(reject, findsNothing);
      expect((api.runReads, api.renameDecisions, keys.reads), (2, 0, 0));
    },
  );

  testWidgets('saved assistant note permission cannot inherit a rename grant', (
    t,
  ) async {
    api.documentSources = [0];
    api.assistant = const WorkspaceAssistant(
      id: 'notes',
      revision: 1,
      name: '潮汐助理',
      instructions: '先列结论。',
      canSuggestNote: true,
    );
    final keys = _Credentials();
    await review(t, keys);
    final rename = find.widgetWithText(CheckboxListTile, '建议重命名文档');
    await reveal(t, rename);
    await t.tap(rename);
    await t.pumpAndSettle();
    expect(t.widget<CheckboxListTile>(rename).value, isTrue);

    Future<void> switchAssistant(String name) async {
      final picker = find.widgetWithText(ListTile, '资料助理');
      await t.drag(find.byType(ListView).first, const Offset(0, 700));
      await t.pumpAndSettle();
      await t.ensureVisible(picker);
      await t.tap(picker);
      await t.pumpAndSettle();
      await t.tap(find.text(name));
      await t.pumpAndSettle();

      expect(rename, findsNothing);
      final search = find.text('查找摘录');
      await reveal(t, search);
      await t.tap(search);
      await t.pumpAndSettle();
      final document = find.widgetWithText(CheckboxListTile, _source.title);
      await reveal(t, document);
      await Scrollable.ensureVisible(t.element(document), alignment: 0.5);
      await t.pump();
      await t.tap(document);
      await t.pumpAndSettle();
      await reveal(t, find.text('确认并发送问题'));
    }

    await switchAssistant('潮汐助理');
    expect(find.text('允许模型提出笔记建议'), findsOneWidget);
    expect(rename, findsNothing);

    await switchAssistant('临时问答');
    expect(t.widget<CheckboxListTile>(rename).value, isFalse);
    expect((keys.reads, api.starts, api.renameStarts), (0, 0, 0));
  });

  for (final (action, status) in [
    ('允许本次重命名', '已重命名文档'),
    ('拒绝重命名', '已拒绝重命名'),
    ('停止任务', '已取消重命名'),
  ]) {
    testWidgets('rename stays local and cannot continue after $action', (
      t,
    ) async {
      final keys = _Credentials();
      api.renameState = WorkspaceAgentStepState.pending;
      api.state = AgentState.awaitingApproval;
      t.view.physicalSize = const Size(360, 640);
      t.view.devicePixelRatio = 1;
      addTearDown(t.view.resetPhysicalSize);
      addTearDown(t.view.resetDevicePixelRatio);
      await launchRun(t, keys, textScale: 2);
      final button = find.text(action);
      await reveal(t, button);
      await Scrollable.ensureVisible(t.element(button), alignment: 0.5);
      await t.pump();
      await t.tap(button);
      await t.pumpAndSettle();
      await reveal(t, find.text(status));
      expect(find.text(status), findsOneWidget);
      expect(find.text('发送结果并继续回答'), findsNothing);
      expect(find.text('允许本次重命名'), findsNothing);
      expect(find.text('拒绝重命名'), findsNothing);
      expect((api.renameStarts, api.continues, keys.reads), (0, 0, 0));

      final open = find.text('打开已重命名的文档');
      if (action == '允许本次重命名') {
        expect(api.renameDecisions, 1);
        await reveal(t, open);
        await t.tap(open);
        await t.pumpAndSettle();
        final reader = t.widget<LibrarySourcePage>(
          find.byType(LibrarySourcePage),
        );
        expect(reader.itemId, _source.itemId);
        expect(reader.expectedRevision, _source.revision + 1);
        expect(reader.offset, _source.offset);
        expect(reader.excerpt, _source.excerpt);
        expect(reader.readOnly, isTrue);
        expect(find.text('潮汐时刻表'), findsOneWidget);
        await t.pageBack();
        await t.pumpAndSettle();

        api.subsequentDocumentRevision = _source.revision + 2;
        await reveal(t, open);
        await t.tap(open);
        await t.pumpAndSettle();
        expect(find.text('已保存的历史摘录（非当前原文）'), findsOneWidget);
        expect(api.renameDecisions, 1);
      } else {
        expect(open, findsNothing);
        expect(api.renameDecisions, action == '拒绝重命名' ? 1 : 0);
      }
      expect(t.takeException(), isNull);
    });
  }

  testWidgets('rechecking a lost rename response never repeats the write', (
    t,
  ) async {
    final keys = _Credentials();
    api.renameState = WorkspaceAgentStepState.pending;
    api.state = AgentState.awaitingApproval;
    api.loseRenameResponse = true;
    await launchRun(t, keys);

    final approve = find.widgetWithText(FilledButton, '允许本次重命名');
    final reject = find.widgetWithText(OutlinedButton, '拒绝重命名');
    await reveal(t, approve);
    await Scrollable.ensureVisible(t.element(approve), alignment: 0.5);
    await t.pump();
    await t.tap(approve);
    await t.pumpAndSettle();

    expect(t.widget<FilledButton>(approve).onPressed, isNull);
    expect(t.widget<OutlinedButton>(reject).onPressed, isNull);
    expect(find.text('打开已重命名的文档'), findsNothing);
    expect((api.runReads, api.renameDecisions), (1, 1));

    final check = find.text('核对状态');
    await t.drag(find.byType(ListView).first, const Offset(0, 700));
    await t.pumpAndSettle();
    await reveal(t, check);
    await t.tap(check);
    await t.pumpAndSettle();

    final receipt = find.text('打开已重命名的文档');
    await reveal(t, receipt);
    expect(receipt, findsOneWidget);
    expect(approve, findsNothing);
    expect(reject, findsNothing);
    expect((api.runReads, api.renameDecisions), (2, 1));
    expect((keys.reads, api.renameStarts, api.continues), (0, 0, 0));
  });

  testWidgets('note limit keeps the reviewed excerpts for a read-only retry', (
    t,
  ) async {
    final keys = _Credentials();
    api.noteLimitReached = true;
    await review(t, keys);
    final optIn = find.text('允许模型提出笔记建议');
    final notice = find.textContaining('待审批的写入或可续答任务已满');
    final send = find.text('确认并发送问题');
    await t.ensureVisible(optIn);
    await t.tap(optIn);
    await t.pumpAndSettle();
    expect((keys.reads, api.starts, api.decisions), (0, 0, 0));

    await reveal(t, send);
    await t.tap(send);
    await t.pumpAndSettle();
    expect(notice, findsOneWidget);
    expect(api.starts, 0);
    expect(find.text('选择可发送的摘录（1 / 4）'), findsOneWidget);

    await t.ensureVisible(optIn);
    await t.tap(optIn);
    await t.pumpAndSettle();
    expect(notice, findsNothing);
    await reveal(t, send);
    await t.tap(send);
    await t.pump();
    await t.pump(const Duration(milliseconds: 350));
    expect(
      (api.previews, api.starts, api.suggestNote, api.decisions),
      (1, 1, false, 0),
    );
  });

  testWidgets('local approval and sending the result are separate actions', (
    t,
  ) async {
    final keys = _Credentials();
    await review(t, keys);
    final optIn = find.text('允许模型提出笔记建议');
    await t.ensureVisible(optIn);
    await t.tap(optIn);
    await t.pump();
    api.proposed = true;
    api.state = AgentState.awaitingApproval;
    final send = find.text('确认并发送问题');
    await reveal(t, send);
    await t.tap(send);
    await t.pumpAndSettle();
    expect(api.suggestNote, isTrue);
    expect(find.text('新笔记：潮汐时间'), findsOneWidget);
    expect(find.text('发送结果并继续回答'), findsNothing);
    final approve = find.text('允许本次保存');
    await t.ensureVisible(approve);
    await t.tap(approve);
    await t.pumpAndSettle();
    expect((api.decisions, api.allowed, keys.reads), (1, true, 1));
    expect(find.text('已保存一份笔记：潮汐时间'), findsOneWidget);
    expect(api.continues, 0);
    final sendReceipt = find.text('发送结果并继续回答');
    await reveal(t, sendReceipt);
    expect(find.textContaining(_connection.baseUrl), findsOneWidget);
    expect(find.textContaining('原问题、所选标题、已读摘录'), findsOneWidget);
    await t.tap(sendReceipt);
    await t.pumpAndSettle();
    expect((api.continues, keys.reads), (1, 2));
    expect(find.text('低潮在 12:40 [1]。'), findsOneWidget);
    expect(find.text('发送结果并继续回答'), findsNothing);
  });

  testWidgets('reviewing the second approval rechecks it before a decision', (
    t,
  ) async {
    final keys = _Credentials();
    api.proposed = api.offerSecondNote = api.secondNoteOffered = true;
    api.state = AgentState.awaitingApproval;
    await launchRun(t, keys);

    final viewSource = find.text('查看原文');
    await reveal(t, viewSource);
    await t.tap(viewSource);
    await t.pumpAndSettle();

    final reader = t.widget<LibrarySourcePage>(find.byType(LibrarySourcePage));
    expect(api.itemReads, [(_scope.id, _secondSource.itemId)]);
    expect(reader.expectedRevision, _secondSource.revision);
    expect(reader.offset, _secondSource.offset);
    expect(reader.excerpt, _secondSource.excerpt);
    expect(reader.readOnly, isTrue);
    expect(find.text(_secondSource.title), findsOneWidget);
    expect(find.text('已保存的历史摘录（非当前原文）'), findsNothing);
    expect(find.text('将高亮摘录另存为笔记'), findsNothing);
    expect(find.byTooltip('管理内容'), findsNothing);
    expect(api.runReads, 1);

    api.state = AgentState.stale;
    api.secondDecision = WorkspaceAgentStepState.cancelled;
    final refresh = api.pendingRunRead = Completer<void>();
    await t.pageBack();
    await t.pump();
    await t.pump(const Duration(milliseconds: 500));
    expect(api.runReads, 2);
    final approve = find.ancestor(
      of: find.text('允许本次保存'),
      matching: find.bySubtype<FilledButton>(),
    );
    expect(t.widget<FilledButton>(approve).onPressed, isNull);
    expect(
      t
          .widget<OutlinedButton>(find.widgetWithText(OutlinedButton, '拒绝保存'))
          .onPressed,
      isNull,
    );

    refresh.complete();
    await t.pumpAndSettle();
    expect(find.text('允许本次保存'), findsNothing);
    expect(find.text('拒绝保存'), findsNothing);
    expect(viewSource, findsNothing);
    expect(find.text('第 2 项未保存：更正时间'), findsOneWidget);
    expect(find.text('第 1 项已保存：潮汐时间'), findsOneWidget);
    expect((keys.reads, api.starts, api.continues), (0, 0, 0));
    expect(
      (api.decisions, api.stops, api.answerSaves, api.briefSaves),
      (0, 0, 0, 0),
    );
  });

  for (final (action, outcome) in [
    ('允许本次保存', '第 2 项已保存：更正时间'),
    ('拒绝保存', '第 2 项已拒绝：更正时间'),
    ('停止任务', '第 2 项未保存：更正时间'),
  ]) {
    testWidgets('the first receipt survives a second proposal: $action', (
      t,
    ) async {
      final keys = _Credentials();
      api.proposed = api.offerSecondNote = true;
      api.state = AgentState.awaitingApproval;
      api.approvedNote = LibraryItem(
        id: 'saved-note',
        kind: LibraryKind.note,
        title: '潮汐时间',
        body: _source.excerpt,
        revision: 1,
      );
      await launchRun(t, keys);
      final approve = find.text('允许本次保存');
      await reveal(t, approve);
      await t.tap(approve);
      await t.pumpAndSettle();
      expect(find.text('已保存一份笔记：潮汐时间'), findsOneWidget);
      expect((api.decisions, api.continues, keys.reads), (1, 0, 0));

      final send = find.text('发送结果并继续回答');
      await reveal(t, send);
      await t.tap(send);
      await t.pumpAndSettle();
      final proposal = find.text('第 2 项待审批：更正时间');
      await t.ensureVisible(proposal);
      expect(find.text('使用已读摘录 [2]'), findsOneWidget);
      expect(find.text('第 1 项已保存：潮汐时间'), findsOneWidget);
      expect(find.text('打开第 2 项已保存笔记'), findsNothing);
      expect((api.decisions, api.continues, keys.reads), (1, 1, 1));

      final target = find.text(action);
      await t.ensureVisible(target);
      await t.tap(target);
      await t.pumpAndSettle();
      expect(proposal, findsNothing);
      expect(find.text(outcome), findsOneWidget);
      expect(find.text('第 1 项已保存：潮汐时间'), findsOneWidget);

      final openFirst = find.text('打开第 1 项已保存笔记');
      await reveal(t, openFirst);
      await t.tap(openFirst);
      await t.pumpAndSettle();
      expect(find.text('潮汐时间'), findsOneWidget);
      expect(find.text(_source.excerpt, findRichText: true), findsOneWidget);
      await t.pageBack();
      await t.pumpAndSettle();

      final openSecond = find.text('打开第 2 项已保存笔记');
      if (action == '允许本次保存') {
        await reveal(t, openSecond);
        await t.tap(openSecond);
        await t.pumpAndSettle();
        expect(find.text('更正时间'), findsOneWidget);
        expect(
          find.text(_secondSource.excerpt, findRichText: true),
          findsOneWidget,
        );
      } else {
        expect(openSecond, findsNothing);
      }
      expect((api.continues, keys.reads), (1, 1));
      expect((api.stops, api.decisions), action == '停止任务' ? (1, 1) : (0, 2));
    });
  }

  testWidgets(
    'requesting a second proposal requires two selected excerpts and consent',
    (t) async {
      final keys = _Credentials();
      api.offerSecondNote = true;
      await review(t, keys);

      final firstOptIn = find.text('允许模型提出笔记建议');
      final secondOptIn = find.widgetWithText(CheckboxListTile, '允许第二项笔记建议');
      await t.ensureVisible(firstOptIn);
      await t.tap(firstOptIn);
      await t.pumpAndSettle();
      expect(secondOptIn, findsNothing);

      final excerpt = find.text('潮汐更正');
      Future<void> toggle(Finder finder) async {
        await t.ensureVisible(finder);
        await t.tap(finder);
        await t.pumpAndSettle();
      }

      await toggle(excerpt);
      await reveal(t, secondOptIn);
      expect(t.widget<CheckboxListTile>(secondOptIn).value, isFalse);
      await toggle(secondOptIn);
      await toggle(excerpt);
      expect(secondOptIn, findsNothing);
      await toggle(excerpt);
      await reveal(t, secondOptIn);
      expect(t.widget<CheckboxListTile>(secondOptIn).value, isFalse);
      await toggle(secondOptIn);
      await toggle(firstOptIn);
      expect(secondOptIn, findsNothing);
      await toggle(firstOptIn);
      await reveal(t, secondOptIn);
      expect(t.widget<CheckboxListTile>(secondOptIn).value, isFalse);
      await toggle(secondOptIn);

      expect((keys.reads, api.starts, api.decisions), (0, 0, 0));
      final send = find.text('确认并发送问题');
      await reveal(t, send);
      api.state = AgentState.finished;
      await t.tap(send);
      await t.pumpAndSettle();
      expect((api.requestedNoteLimit, api.starts, keys.reads), (2, 1, 1));
    },
  );

  testWidgets(
    'a lost workspace approval response is reconciled without replay',
    (t) async {
      final keys = _Credentials();
      await review(t, keys);
      final optIn = find.text('允许模型提出笔记建议');
      await t.ensureVisible(optIn);
      await t.tap(optIn);
      await t.pump();
      api.proposed = true;
      api.state = AgentState.awaitingApproval;
      api.loseApprovalResponse = true;
      final send = find.text('确认并发送问题');
      await reveal(t, send);
      await t.tap(send);
      await t.pumpAndSettle();

      final approve = find.ancestor(
        of: find.text('允许本次保存'),
        matching: find.bySubtype<FilledButton>(),
      );
      await t.ensureVisible(approve);
      await t.tap(approve);
      await t.pumpAndSettle();
      final check = find.text('核对状态');
      final saved = find.ancestor(
        of: find.text('打开已保存笔记'),
        matching: find.bySubtype<OutlinedButton>(),
      );
      expect(t.widget<FilledButton>(approve).onPressed, isNull);
      expect(saved, findsNothing);
      expect(find.text('发送结果并继续回答'), findsNothing);
      expect((api.decisions, api.allowed, api.runReads), (1, true, 0));

      await reveal(t, check);
      await t.tap(check);
      await t.pumpAndSettle();
      expect(check, findsNothing);
      expect(approve, findsNothing);
      expect(find.text('已保存一份笔记：潮汐时间'), findsOneWidget);
      expect(t.widget<OutlinedButton>(saved).onPressed, isNotNull);
      expect((api.decisions, api.runReads), (1, 1));
      expect((keys.reads, api.starts, api.continues), (1, 1, 0));
    },
  );

  testWidgets('approved excerpt receipt only opens the exact saved version', (
    t,
  ) async {
    final keys = _Credentials();
    api.proposed = api.allowed = true;
    api.state = AgentState.receiptReady;
    api.receiptTranscriptAvailable = false;
    api.approvedNote = const LibraryItem(
      id: 'saved-note',
      kind: LibraryKind.note,
      title: '潮汐时间',
      body: '低潮在 12:40。',
      revision: 1,
    );
    await launchRun(t, keys);

    final open = find.text('打开已保存笔记');
    await t.tap(open);
    await t.pumpAndSettle();
    expect(find.text('潮汐时间'), findsOneWidget);
    expect(find.text(_source.excerpt, findRichText: true), findsOneWidget);
    await t.pageBack();
    await t.pumpAndSettle();

    api.approvedNote = const LibraryItem(
      id: 'saved-note',
      kind: LibraryKind.note,
      title: '编辑后的笔记',
      body: '低潮在 12:40。后来补充的内容。',
      revision: 2,
    );
    await t.tap(open);
    await t.pumpAndSettle();
    expect(find.textContaining('回执对应的笔记版本不可用'), findsOneWidget);
    expect(find.text('编辑后的笔记'), findsNothing);
    expect(
      (api.decisions, api.continues, api.starts, keys.reads),
      (0, 0, 0, 0),
    );
  });

  testWidgets('ending the optional next answer preserves the saved receipt', (
    t,
  ) async {
    api.proposed = api.allowed = true;
    api.state = AgentState.receiptReady;
    final keys = _Credentials();
    await launchRun(t, keys);

    final stop = find.text('结束续答');
    await reveal(t, stop);
    await t.tap(stop);
    await t.pumpAndSettle();

    expect(find.text('已保存一份笔记：潮汐时间'), findsOneWidget);
    expect(find.text('打开已保存笔记'), findsOneWidget);
    expect(find.text('发送结果并继续回答'), findsNothing);
    expect((api.stops, api.decisions, api.continues, keys.reads), (1, 0, 0, 0));
  });

  for (final state in [AgentState.interrupted, AgentState.receiptReady]) {
    testWidgets('reopening a $state task only copies the question', (t) async {
      final keys = _Credentials();
      api.state = state;
      api.proposed = true;
      api.allowed = state == AgentState.receiptReady;
      api.receiptTranscriptAvailable = false;
      await launchRun(t, keys);

      final askAgain = find.text('用原问题重新发起');
      await reveal(t, askAgain);
      expect(find.text('发送结果并继续回答'), findsNothing);
      await t.tap(askAgain);
      await t.pumpAndSettle();

      final fields = find.byType(TextField);
      expect(t.widget<TextField>(fields.first).controller!.text, '什么时候低潮？');
      expect(t.widget<TextField>(fields.last).controller!.text, isEmpty);
      final search = find.ancestor(
        of: find.text('查找摘录'),
        matching: find.bySubtype<OutlinedButton>(),
      );
      await reveal(t, search);
      expect(t.widget<OutlinedButton>(search).onPressed, isNull);
      expect(find.text('确认并发送问题'), findsNothing);
      expect((keys.reads, api.previews, api.starts), (0, 0, 0));
      expect((api.decisions, api.continues), (0, 0));

      await t.pageBack();
      await t.pumpAndSettle();
      expect(find.byType(WorkspaceAgentRunPage), findsOneWidget);
      if (state == AgentState.receiptReady) {
        expect(find.text('已保存一份笔记：潮汐时间'), findsOneWidget);
      }
    });
  }

  testWidgets(
    'linked follow-up requires fresh selection and both runs stay accessible',
    (t) async {
      t.view.devicePixelRatio = 1;
      t.view.physicalSize = const Size(360, 640);
      addTearDown(t.view.resetPhysicalSize);
      addTearDown(t.view.resetDevicePixelRatio);
      final keys = _Credentials();
      api.state = AgentState.failed;
      api.suggestedQuery = '更正公告';
      await launchRun(t, keys);

      expect(find.text('现有摘录不足'), findsOneWidget);
      expect(find.text('建议检索词：更正公告'), findsOneWidget);
      expect(find.text('用原问题重新发起'), findsNothing);
      await t.tap(find.text('按建议补查'));
      await t.pumpAndSettle();

      final fields = find.byType(TextField);
      expect(t.widget<TextField>(fields.first).controller!.text, '什么时候低潮？');
      expect(t.widget<TextField>(fields.first).readOnly, isTrue);
      expect(t.widget<TextField>(fields.last).controller!.text, '更正公告');
      expect(
        find.byType(DropdownButtonFormField<WorkspaceAgentMode>),
        findsNothing,
      );
      expect(find.text('临时问答'), findsOneWidget);
      expect(find.text('不使用技能'), findsOneWidget);
      expect(find.text('确认并发送问题'), findsNothing);
      expect(
        (keys.reads, api.previews, api.starts, api.continues),
        (0, 0, 0, 0),
      );

      await t.enterText(fields.last, '潮汐');
      final search = find.text('查找摘录');
      await reveal(t, search);
      await t.tap(search);
      await t.pumpAndSettle();
      final send = find.widgetWithText(FilledButton, '确认并发送问题');
      await reveal(t, send);
      expect(t.widget<FilledButton>(send).onPressed, isNull);
      expect(find.text('允许模型提出笔记建议'), findsNothing);
      final previous = find.widgetWithText(CheckboxListTile, '潮汐记录');
      final correction = find.widgetWithText(CheckboxListTile, '潮汐更正');
      expect(
        find.descendant(of: previous, matching: find.text('上次已读')),
        findsOneWidget,
      );
      expect(t.widget<CheckboxListTile>(previous).value, isFalse);
      expect(t.widget<CheckboxListTile>(correction).value, isFalse);
      expect(api.previewParent, 'fixture-run');
      expect(
        (keys.reads, api.previews, api.starts, api.decisions),
        (0, 1, 0, 0),
      );

      await t.ensureVisible(correction);
      await t.tap(correction);
      await t.pump();
      await reveal(t, send);
      final commit = api.followUpCommit = Completer<void>();
      await t.tap(send);
      await t.pump();
      expect(api.starts, 1);
      await Navigator.of(t.element(find.byType(WorkspaceAgentPage))).maybePop();
      await t.pump();
      expect(find.text('补查资料'), findsOneWidget);
      commit.complete();
      await t.pumpAndSettle();
      expect(find.text('更正后为 16:20 [1]。'), findsOneWidget);
      expect(api.suggestNote, isFalse);

      await t.tap(find.text('查看上次任务'));
      await t.pumpAndSettle();
      expect(find.text('建议检索词：更正公告'), findsOneWidget);
      await t.tap(find.text('查看最近补查'));
      await t.pumpAndSettle();
      expect(find.text('更正后为 16:20 [1]。'), findsOneWidget);
      await t.pageBack();
      await t.pumpAndSettle();
      expect(find.text('补查资料'), findsOneWidget);
      await t.pageBack();
      await t.pumpAndSettle();
      expect(find.text('建议检索词：更正公告'), findsOneWidget);
      expect(find.text('查看最近补查'), findsOneWidget);
      expect(
        (keys.reads, api.starts, api.decisions, api.continues),
        (1, 1, 0, 0),
      );
      expect(t.takeException(), isNull);
    },
  );

  testWidgets('a finished answer becomes a local note only on confirmation', (
    t,
  ) async {
    final keys = _Credentials();
    api.state = AgentState.finished;
    api.tookReceipt = true;
    await launchRun(t, keys);

    final save = find.text('将回答保存为笔记');
    final open = find.text('打开回答笔记');
    expect(find.text('低潮在 12:40 [1]。'), findsOneWidget);
    expect(find.text('[1] 潮汐记录'), findsOneWidget);
    await reveal(t, save);
    await t.tap(save);
    await t.pumpAndSettle();
    await t.tap(find.text('取消'));
    await t.pumpAndSettle();
    expect(api.answerSaves, 0);
    expect(open, findsNothing);

    await t.tap(save);
    await t.pumpAndSettle();
    await t.enterText(find.byType(TextFormField), '北岸低潮时间');
    await t.tap(find.text('保存笔记'));
    await t.pumpAndSettle();
    expect((api.answerSaves, api.answerNote?.title), (1, '北岸低潮时间'));
    expect(save, findsNothing);
    await t.tap(open);
    await t.pumpAndSettle();
    expect(find.text('北岸低潮时间'), findsOneWidget);

    await t.pumpWidget(const SizedBox.shrink());
    api.answerNote = null;
    await launchRun(t, keys);
    expect(save, findsNothing);
    await reveal(t, open);
    await t.tap(open);
    await t.pumpAndSettle();
    expect(find.textContaining('原文不可用'), findsOneWidget);
    expect(find.text('已保存的历史摘录（非当前原文）'), findsNothing);
    expect(
      (api.answerSaves, keys.reads, api.starts, api.continues),
      (1, 0, 0, 0),
    );
  });

  testWidgets(
    'brief mode hides write suggestions and requires reviewed sources',
    (t) async {
      final keys = _Credentials();
      await launch(t, keys);
      final format = find.text('引用回答');
      await reveal(t, format);
      await t.tap(format);
      await t.pumpAndSettle();
      await t.tap(find.text('资料简报').last);
      await t.pumpAndSettle();
      await prepare(t, keys);
      expect(api.mode, WorkspaceAgentMode.brief);
      expect(find.text('允许模型提出笔记建议'), findsNothing);
      expect((keys.reads, api.starts, api.answerSaves), (0, 0, 0));
    },
  );

  testWidgets('brief handoff keeps links and only copies cited titles', (
    t,
  ) async {
    final keys = _Credentials();
    final texts = <String>[];
    final messenger = t.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') {
        texts.add((call.arguments as Map<Object?, Object?>)['text']! as String);
      }
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );
    api.state = AgentState.finished;
    api.mode = WorkspaceAgentMode.brief;
    await launchRun(t, keys);

    expect(find.text('1. 低潮在 12:40。'), findsOneWidget);
    await t.tap(find.text('[1] 潮汐记录'));
    await t.pumpAndSettle();
    expect(find.text('潮汐记录'), findsOneWidget);
    await t.pageBack();
    await t.pumpAndSettle();
    expect(texts, isEmpty);
    final copy = find.text('复制简报');
    await reveal(t, copy);
    await t.tap(copy);
    await t.pump();
    expect(texts, ['1. 低潮在 12:40。 [1]\n\n来源\n[1] 潮汐记录']);
    expect((api.answerSaves, keys.reads, api.starts), (0, 0, 0));
    final save = find.text('将简报保存为文档');
    await reveal(t, save);
    await t.tap(save);
    await t.pumpAndSettle();
    expect(find.textContaining('「资料工作区」'), findsOneWidget);
    await t.tap(find.text('取消'));
    await t.pumpAndSettle();
    expect(
      (api.briefSaves, api.answerSaves, keys.reads, api.starts),
      (0, 0, 0, 0),
    );
    await t.tap(save);
    await t.pumpAndSettle();
    await t.enterText(find.byType(TextFormField), '潮汐简报文档');
    await t.pumpAndSettle();
    await t.tap(find.text('保存文档'));
    await t.pumpAndSettle();
    expect(find.text('打开简报文档'), findsOneWidget);
    expect(save, findsNothing);
    expect(
      (api.briefSaves, api.answerSaves, keys.reads, api.starts),
      (1, 0, 0, 0),
    );
    await t.tap(find.text('打开简报文档'));
    await t.pumpAndSettle();
    expect(find.text('潮汐简报文档'), findsOneWidget);
    await t.tap(find.byTooltip('管理内容'));
    await t.pumpAndSettle();
    expect(find.text('导出给旧版'), findsOneWidget);
    await t.tap(find.text('编辑'));
    await t.pumpAndSettle();
    expect(find.text('编辑资料'), findsOneWidget);
  });

  testWidgets(
    'brief save with a lost response recovers the original document',
    (t) async {
      final keys = _Credentials();
      api.state = AgentState.finished;
      api.mode = WorkspaceAgentMode.brief;
      api.loseBriefSaveResponse = true;
      await launchRun(t, keys);
      final save = find.ancestor(
        of: find.text('将简报保存为文档'),
        matching: find.bySubtype<FilledButton>(),
      );
      await reveal(t, save);
      await t.tap(save);
      await t.pumpAndSettle();
      await t.tap(find.text('保存文档'));
      await t.pumpAndSettle();
      final check = find.text('核对状态');
      expect(t.widget<FilledButton>(save).onPressed, isNull);
      expect(find.text('打开简报文档'), findsNothing);
      await reveal(t, check);
      await t.tap(check);
      await t.pumpAndSettle();
      final open = find.text('打开简报文档');
      await reveal(t, open);
      expect(open, findsOneWidget);
      expect(save, findsNothing);
      expect(
        (api.briefSaves, api.runReads, keys.reads, api.starts),
        (1, 2, 0, 0),
      );
    },
  );

  testWidgets('a previously saved brief still opens its legacy note', (
    t,
  ) async {
    final keys = _Credentials();
    api.state = AgentState.finished;
    api.mode = WorkspaceAgentMode.brief;
    api.savedAnswerId = 'saved-answer';
    api.answerNote = const LibraryItem(
      id: 'saved-answer',
      title: '旧版简报笔记',
      body: '低潮在 12:40。 [1]',
      kind: LibraryKind.note,
      revision: 1,
    );
    await launchRun(t, keys);
    final open = find.text('打开简报笔记');
    await reveal(t, open);
    expect(find.text('将简报保存为文档'), findsNothing);
    await t.tap(open);
    await t.pumpAndSettle();
    expect(find.text('旧版简报笔记'), findsOneWidget);
    expect(
      (api.briefSaves, api.answerSaves, keys.reads, api.starts),
      (0, 0, 0, 0),
    );
  });

  testWidgets('a lost answer save response requires a read before retry', (
    t,
  ) async {
    final keys = _Credentials();
    api.state = AgentState.finished;
    api.tookReceipt = true;
    api.loseAnswerSaveResponse = true;
    await launchRun(t, keys);

    final save = find.ancestor(
      of: find.text('将回答保存为笔记'),
      matching: find.bySubtype<FilledButton>(),
    );
    await reveal(t, save);
    await t.tap(save);
    await t.pumpAndSettle();
    await t.tap(find.text('保存笔记'));
    await t.pumpAndSettle();

    final check = find.text('核对状态');
    final open = find.text('打开回答笔记');
    expect(t.widget<FilledButton>(save).onPressed, isNull);
    expect(open, findsNothing);
    expect((api.answerSaves, api.runReads), (1, 1));
    await reveal(t, check);
    await t.tap(check);
    await t.pumpAndSettle();
    expect(check, findsNothing);
    expect(save, findsNothing);
    expect(open, findsOneWidget);
    expect((api.answerSaves, api.runReads, keys.reads), (1, 2, 0));
  });

  testWidgets('a reusable skill is local until reviewed and sent', (t) async {
    final keys = _Credentials();
    await launch(t, keys);
    final picker = find.text('回答技能（可选）');
    await t.tap(picker);
    await t.pumpAndSettle();
    await t.tap(find.byTooltip('新建回答技能'));
    await t.pumpAndSettle();
    final fields = find.byType(TextField);
    await t.enterText(fields.first, '潮汐格式');
    await t.enterText(fields.last, '先列时间，再列出处。');
    await t.pump();
    final save = find.widgetWithText(FilledButton, '保存技能');
    await reveal(t, save);
    await t.tap(save);
    await t.pumpAndSettle();
    expect(api.skill?.name, '潮汐格式');
    expect((keys.reads, api.previews, api.starts), (0, 0, 0));
    await t.tap(find.text('潮汐格式'));
    await t.pumpAndSettle();
    await prepare(t, keys);
    expect(api.reviewedSkill, api.skill);
    await reveal(t, find.text('先列时间，再列出处。'));
    final send = find.text('确认并发送问题');
    await reveal(t, send);
    await t.tap(send);
    await t.pump();
    await t.pump(const Duration(milliseconds: 350));
    expect((keys.reads, api.starts, api.suggestNote), (1, 1, false));
    expect(find.text('回答技能：潮汐格式'), findsOneWidget);
  });

  testWidgets(
    'a new preview does not carry forward permission to suggest notes',
    (t) async {
      final keys = _Credentials();
      await review(t, keys);
      final optIn = find.widgetWithText(CheckboxListTile, '允许模型提出笔记建议');
      await t.ensureVisible(optIn);
      await t.tap(optIn);
      await t.pump();
      expect(t.widget<CheckboxListTile>(optIn).value, isTrue);

      final query = find.byType(TextField).last;
      await t.ensureVisible(query);
      await t.enterText(query, '新的检索');
      await t.pump();
      expect(optIn, findsNothing);
      await t.enterText(query, '潮汐');
      await t.pump();
      final search = find.text('查找摘录');
      await reveal(t, search);
      await t.tap(search);
      await t.pumpAndSettle();
      expect(api.previews, 2);
      await reveal(t, optIn);
      expect(t.widget<CheckboxListTile>(optIn).value, isFalse);
      expect(api.starts, 0);
    },
  );

  testWidgets('leaving during credential lookup never sends', (t) async {
    final keys = _Credentials()..pending = Completer<String>();
    await review(t, keys);
    await t.tap(find.text('确认并发送问题'));
    await t.pump();
    expect(keys.reads, 1);
    await t.pageBack();
    await t.pumpAndSettle();
    keys.pending!.complete('fixture-key');
    await t.pumpAndSettle();
    expect(api.starts, 0);
  });
}
