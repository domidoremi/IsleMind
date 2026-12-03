import 'package:rsfl/src/rust/api/agent.dart';
import 'package:rsfl/src/rust/api/agent_workspace.dart';
import 'package:rsfl/src/rust/api/gateway.dart';
import 'package:rsfl/src/rust/api/library.dart';

import 'workspace_replay.dart';

void _check(bool valid, String message) {
  if (!valid) throw StateError(message);
}

Future<void> verifyWorkspaceAgent({
  required String base,
  required String model,
  required String key,
  required String ua,
  required bool cold,
}) async {
  final workspace = (await currentLibraryWorkspace()).id;
  Future<List<WorkspaceAgentStep>> steps(String id) =>
      listWorkspaceAgentSteps(workspaceId: workspace, runId: id);

  bool has(
    List<WorkspaceAgentStep> rows,
    WorkspaceAgentStepKind kind,
    WorkspaceAgentStepState state,
  ) => rows.any((step) => step.kind == kind && step.state == state);

  Future<AgentWorkspaceRun> read(String id) =>
      workspaceAgentRun(workspaceId: workspace, runId: id);

  Future<AgentWorkspaceRun> settled(String id) async {
    final time = Stopwatch()..start();
    do {
      final run = await read(id);
      if (run.state != AgentState.answering) return run;
      await Future<void>.delayed(const Duration(milliseconds: 15));
    } while (time.elapsed < const Duration(seconds: 6));
    throw StateError('Workspace fixture did not settle');
  }

  Future<void> verifyFinished(AgentWorkspaceRun run) async {
    final rows = await steps(run.id);
    _check(
      run.state == AgentState.finished &&
          !run.canContinue &&
          run.answer == workspaceAnswer &&
          run.note?.state == NoteState.cancelled,
      'Finishing the answer changed the local refusal',
    );
    _check(
      has(
            rows,
            WorkspaceAgentStepKind.noteApproval,
            WorkspaceAgentStepState.rejected,
          ) &&
          has(
            rows,
            WorkspaceAgentStepKind.continuation,
            WorkspaceAgentStepState.completed,
          ) &&
          rows.every((step) => step.kind != WorkspaceAgentStepKind.noteWrite),
      'The step history lost the refusal or invented a write',
    );
  }

  Future<void> verifyDispatchFailure(AgentWorkspaceRun run) async {
    final rows = await steps(run.id);
    final excerpt = rows.singleWhere(
      (step) => step.kind == WorkspaceAgentStepKind.sourceRead,
    );
    _check(
      run.state == AgentState.failed &&
          excerpt.sourceNumber == 1 &&
          rows.any(
            (step) =>
                step.sequence > excerpt.sequence &&
                step.kind == WorkspaceAgentStepKind.modelRequest &&
                step.state == WorkspaceAgentStepState.failed,
          ),
      'The recorded local read became a successful model response',
    );
  }

  Future<void> verifyNoWrites() async {
    final notes = await searchLibrary(
      workspaceId: workspace,
      query: '',
      kind: LibraryKind.note,
    );
    _check(notes.isEmpty, 'The workspace fixture created an unapproved note');
  }

  Future<void> verifySeparateDecisions(AgentWorkspaceRun run) async {
    final approvals = run.noteApprovals;
    _check(
      approvals.length == 2,
      'The first receipt or second proposal was lost',
    );
    final [first, second] = approvals;
    final notes = await searchLibrary(
      workspaceId: workspace,
      query: '',
      kind: LibraryKind.note,
    );
    _check(
      run.state == AgentState.finished &&
          run.answer == twoNoteAnswer &&
          !run.canContinue &&
          first.ordinal == 1 &&
          first.sourceNumber == 1 &&
          first.state == WorkspaceAgentStepState.completed &&
          first.note.title == firstNoteTitle &&
          second.ordinal == 2 &&
          second.sourceNumber == 2 &&
          second.state == WorkspaceAgentStepState.rejected &&
          second.note.title == secondNoteTitle &&
          second.note.resultId == null &&
          notes.length == 1 &&
          notes.single.id == first.note.resultId,
      'The two independent decisions or their local effects changed',
    );
    final rows = await steps(run.id);
    _check(
      rows
                  .where(
                    (step) => step.kind == WorkspaceAgentStepKind.noteWrite,
                  )
                  .length ==
              1 &&
          rows
                  .where(
                    (step) => step.kind == WorkspaceAgentStepKind.noteApproval,
                  )
                  .length ==
              2,
      'The execution record did not preserve both decisions and a single write',
    );
  }

  Future<void> verifyRenamed(AgentWorkspaceRun run) async {
    final approval = run.renameApproval;
    final source = run.sources.single;
    final current = await readLibraryItem(
      workspaceId: workspace,
      itemId: source.source.itemId,
    );
    final indexed = await searchLibrary(
      workspaceId: workspace,
      query: renameProposedTitle,
      kind: LibraryKind.document,
    );
    _check(
      run.state == AgentState.finished &&
          !run.canContinue &&
          run.noteApprovals.isEmpty &&
          approval?.state == WorkspaceAgentStepState.completed &&
          approval?.sourceNumber == source.number &&
          approval?.previousTitle == renameOriginalTitle &&
          approval?.proposedTitle == renameProposedTitle &&
          approval?.committedRevision == current.revision &&
          current.revision == source.source.revision + 1 &&
          current.title == renameProposedTitle &&
          current.body == renameBody &&
          source.source.title == renameOriginalTitle &&
          source.source.excerpt == renameBody &&
          indexed.single.id == current.id,
      'The rename receipt, exact source, body or local index changed',
    );
  }

  Future<void> verifyNoRename(
    AgentWorkspaceRun run,
    String title,
    WorkspaceAgentStepState decision,
  ) async {
    final source = run.sources.single;
    final current = await readLibraryItem(
      workspaceId: workspace,
      itemId: source.source.itemId,
    );
    final approval = run.renameApproval;
    final expectedState = decision == WorkspaceAgentStepState.interrupted
        ? AgentState.interrupted
        : AgentState.cancelled;
    _check(
      run.state == expectedState &&
          !run.canContinue &&
          run.noteApprovals.isEmpty &&
          approval?.state == decision &&
          approval?.sourceNumber == source.number &&
          approval?.committedRevision == null &&
          current.revision == source.source.revision &&
          current.title == title &&
          current.body == renameBody,
      'The $decision rename changed its document or lost the local decision',
    );
  }

  Future<AgentWorkspaceRun> approveRename(String id) =>
      decideWorkspaceDocumentRename(
        workspaceId: workspace,
        runId: id,
        allow: true,
      );

  if (cold) {
    final page = await workspaceAgentRunsPage(workspaceId: workspace);
    _check(page.active.isEmpty && page.rows.length == 7, 'Lost task history');
    await verifyFinished(
      await read(
        page.rows.singleWhere((row) => row.question == workspaceQuestion).id,
      ),
    );
    await verifyDispatchFailure(
      await read(
        page.rows.singleWhere((row) => row.question == offlineQuestion).id,
      ),
    );
    await verifySeparateDecisions(
      await read(
        page.rows.singleWhere((row) => row.question == twoNoteQuestion).id,
      ),
    );
    await verifyRenamed(
      await read(
        page.rows.singleWhere((row) => row.question == renameQuestion).id,
      ),
    );
    for (final (question, title, decision) in [
      (
        refuseRenameQuestion,
        refuseRenameOriginalTitle,
        WorkspaceAgentStepState.rejected,
      ),
      (
        stopRenameQuestion,
        stopRenameOriginalTitle,
        WorkspaceAgentStepState.cancelled,
      ),
      (
        interruptRenameQuestion,
        interruptRenameOriginalTitle,
        WorkspaceAgentStepState.interrupted,
      ),
    ]) {
      final id = page.rows.singleWhere((row) => row.question == question).id;
      await verifyNoRename(await read(id), title, decision);
      await verifyNoRename(await approveRename(id), title, decision);
    }
    return;
  }

  await discoverGateway(baseUrl: base, apiKey: key, userAgent: ua);
  await selectGateway(baseUrl: base, modelId: model, userAgent: ua);
  await saveLibraryItem(
    workspaceId: workspace,
    kind: LibraryKind.document,
    title: 'Synthetic tide',
    body: workspaceQuote,
  );

  Future<AgentWorkspaceRun> start(String question, {bool note = false}) async {
    final checked = await previewWorkspaceAgent(
      workspaceId: workspace,
      question: question,
      query: 'tide',
    );
    _check(checked.sources.length == 1, 'Expected one reviewed source');
    final run = await startWorkspaceAgent(
      ticket: checked.ticket,
      sourceIndexes: [0],
      apiKey: key,
      suggestNote: note,
    );
    return settled(run.id);
  }

  final pending = await start(workspaceQuestion, note: true);
  _check(
    pending.state == AgentState.awaitingApproval &&
        pending.note?.title == 'Synthetic proposed note' &&
        pending.note?.excerpt == workspaceQuote &&
        has(
          await steps(pending.id),
          WorkspaceAgentStepKind.noteApproval,
          WorkspaceAgentStepState.pending,
        ),
    'Did not retain the pending decision with the right source',
  );
  await verifyNoWrites();
  final refused = await decideWorkspaceNote(
    workspaceId: workspace,
    runId: pending.id,
    allow: false,
  );
  _check(refused.canContinue, 'Lost the optional receipt after declining');
  await continueWorkspaceAgent(
    workspaceId: workspace,
    runId: pending.id,
    apiKey: key,
  );
  await verifyFinished(await settled(pending.id));
  await verifyDispatchFailure(await start(offlineQuestion));
  await verifyNoWrites();

  for (final MapEntry(:key, :value) in ferrySources.entries) {
    await saveLibraryItem(
      workspaceId: workspace,
      kind: LibraryKind.document,
      title: key,
      body: value,
    );
  }
  final preview = await previewWorkspaceAgent(
    workspaceId: workspace,
    question: twoNoteQuestion,
    query: 'ferry',
  );
  _check(preview.sources.length == 2, 'Expected two known ferry sources');
  final started = await startWorkspaceAgentWithNoteLimit(
    ticket: preview.ticket,
    sourceIndexes: [0, 1],
    apiKey: key,
    noteLimit: 2,
  );
  final first = await settled(started.id);
  _check(
    first.state == AgentState.awaitingApproval &&
        first.noteApprovals.length == 1,
    'The task did not stop for the first proposal',
  );
  final firstNote = first.noteApprovals.single.note;
  _check(
    firstNote.excerpt == preview.sources[0].excerpt,
    'Wrong first excerpt',
  );
  final approved = await decideWorkspaceNoteForTask(
    workspaceId: workspace,
    runId: first.id,
    noteId: firstNote.id,
    allow: true,
  );
  final firstReceipt = approved.noteApprovals.single.note;
  _check(
    approved.canContinue && firstReceipt.resultId != null,
    'No first receipt before requesting the next step',
  );
  await continueWorkspaceAgentForTask(
    workspaceId: workspace,
    runId: first.id,
    noteId: firstNote.id,
    apiKey: key,
  );
  final second = await settled(first.id);
  _check(
    second.state == AgentState.awaitingApproval &&
        second.noteApprovals.length == 2 &&
        second.noteApprovals.first.note.resultId == firstReceipt.resultId &&
        second.noteApprovals.last.note.excerpt == preview.sources[1].excerpt,
    'The second approval did not retain the exact first receipt',
  );
  final secondNote = second.noteApprovals.last.note;
  var staleDecisionRejected = false;
  try {
    await decideWorkspaceNoteForTask(
      workspaceId: workspace,
      runId: first.id,
      noteId: firstNote.id,
      allow: true,
    );
  } catch (_) {
    staleDecisionRejected = true;
  }
  _check(
    staleDecisionRejected && (await read(first.id)).note?.id == secondNote.id,
    'An old approval could authorize the new proposal',
  );
  await decideWorkspaceNoteForTask(
    workspaceId: workspace,
    runId: first.id,
    noteId: secondNote.id,
    allow: false,
  );
  await continueWorkspaceAgentForTask(
    workspaceId: workspace,
    runId: first.id,
    noteId: secondNote.id,
    apiKey: key,
  );
  await verifySeparateDecisions(await settled(first.id));

  Future<AgentWorkspaceRun> proposeRename(String question, String title) async {
    final document = await saveLibraryItem(
      workspaceId: workspace,
      kind: LibraryKind.document,
      title: title,
      body: renameBody,
    );
    final preview = await previewWorkspaceAgent(
      workspaceId: workspace,
      question: question,
      query: title,
    );
    _check(
      preview.documentSourceIndexes?.single == 0 &&
          preview.sources.single.itemId == document.id,
      'Bridge did not identify the eligible document',
    );
    final run = await startWorkspaceAgentWithDocumentRename(
      ticket: preview.ticket,
      sourceIndexes: [0],
      apiKey: key,
    );
    final pending = await settled(run.id);
    _check(
      pending.state == AgentState.awaitingApproval &&
          pending.renameApproval?.state == WorkspaceAgentStepState.pending &&
          pending.renameApproval?.committedRevision == null &&
          pending.renameApproval?.proposedTitle == renameProposedTitle &&
          pending.noteApprovals.isEmpty &&
          await readLibraryItem(workspaceId: workspace, itemId: document.id) ==
              document,
      'A proposed rename wrote before approval or lost its preview',
    );
    return pending;
  }

  await verifyRenamed(
    await approveRename(
      (await proposeRename(renameQuestion, renameOriginalTitle)).id,
    ),
  );
  final refusedRename = await proposeRename(
    refuseRenameQuestion,
    refuseRenameOriginalTitle,
  );
  await verifyNoRename(
    await decideWorkspaceDocumentRename(
      workspaceId: workspace,
      runId: refusedRename.id,
      allow: false,
    ),
    refuseRenameOriginalTitle,
    WorkspaceAgentStepState.rejected,
  );
  final stoppedRename = await proposeRename(
    stopRenameQuestion,
    stopRenameOriginalTitle,
  );
  await verifyNoRename(
    await stopWorkspaceAgent(workspaceId: workspace, runId: stoppedRename.id),
    stopRenameOriginalTitle,
    WorkspaceAgentStepState.cancelled,
  );
  await verifyNoRename(
    await approveRename(stoppedRename.id),
    stopRenameOriginalTitle,
    WorkspaceAgentStepState.cancelled,
  );
  // Exit this driver with an unapproved request, then reopen in a new process.
  await proposeRename(interruptRenameQuestion, interruptRenameOriginalTitle);
}
