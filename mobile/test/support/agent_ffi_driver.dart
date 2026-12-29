import 'package:rsfl/src/rust/api/agent.dart';
import 'package:rsfl/src/rust/api/agent_workspace.dart';
import 'package:rsfl/src/rust/api/chat.dart';
import 'package:rsfl/src/rust/api/gateway.dart';
import 'package:rsfl/src/rust/api/library.dart';

void _check(bool valid, String message) {
  if (!valid) throw StateError(message);
}

Future<void> _rejected(Future<Object?> action, String code) async {
  try {
    await action;
  } catch (e) {
    _check(e.toString().contains(code), 'Expected $code');
    return;
  }
  throw StateError('Expected rejection: $code');
}

Future<AgentRun> _settle(Future<AgentRun> Function() read) async {
  final time = Stopwatch()..start();
  do {
    final now = await read();
    if (now.state != AgentState.proposing &&
        now.state != AgentState.answering) {
      return now;
    }
    await Future<void>.delayed(const Duration(milliseconds: 20));
  } while (time.elapsed < const Duration(seconds: 6));
  throw StateError('The local fixture did not settle');
}

Future<void> verifyAgent({
  required String base,
  required String model,
  required String key,
  required String ua,
  required bool cold,
}) async {
  final ws = (await currentLibraryWorkspace()).id;
  const quote = '🌊 Original excerpt';
  Future<List<LibraryRow>> notes() =>
      searchLibrary(workspaceId: ws, query: '', kind: LibraryKind.note);
  Future<AgentRun> read(String id) => agentRun(workspaceId: ws, runId: id);
  Future<AgentRun> decide(String id, bool allow) =>
      decideAgentNote(workspaceId: ws, runId: id, allow: allow);

  final workspacePage = await workspaceAgentRunsPage(workspaceId: ws);
  _check(
    workspacePage.active.isEmpty &&
        workspacePage.rows.isEmpty &&
        workspacePage.nextCursor == null,
    'Workspace history included excerpt runs or an empty-page cursor',
  );
  if (cold) {
    final records = await agentRuns(workspaceId: ws);
    final page = await agentRunsPage(workspaceId: ws);
    _check(
      page.active.isEmpty &&
          page.nextCursor == null &&
          page.rows.length == records.length &&
          records.every((r) => page.rows.contains(r)),
      'Cold excerpt history lost records or revived an action',
    );
    final saved = await read(
      records.singleWhere((r) => r.state == AgentState.finished).id,
    );
    _check(saved.answer == '本机已保存一份。', 'Cold open lost the answer');
    _check(!saved.canContinue, 'A consumed receipt became dispatchable');
    final ids = await notes();
    _check(
      ids.length == 1 && ids.single.id == saved.note?.resultId,
      'Cold open duplicated or lost the note',
    );
    _check(
      records.any((r) => r.state == AgentState.cancelled) &&
          records.any((r) => r.state == AgentState.interrupted),
      'Cold open did not preserve stopped and abandoned runs',
    );
    return;
  }

  await discoverGateway(baseUrl: base, apiKey: key, userAgent: ua);
  await selectGateway(baseUrl: base, modelId: model, userAgent: ua);
  final original = await saveLibraryItem(
    workspaceId: ws,
    kind: LibraryKind.document,
    title: 'PRIVATE_DOCUMENT_TITLE',
    body: 'other private text. $quote. more private text',
  );
  Future<AgentPreview> preview(String excerpt) async {
    final offset = original.body.indexOf(excerpt);
    final p = await previewAgentNote(
      workspaceId: ws,
      itemId: original.id,
      revision: original.revision,
      offset: original.body.substring(0, offset).runes.length,
      excerpt: excerpt,
    );
    _check(
      p.connection.baseUrl == base &&
          p.connection.modelId == model &&
          p.source.excerpt == excerpt,
      'Preview did not freeze the source and destination',
    );
    return p;
  }

  final abandoned = await preview(quote);
  await createConversation();
  await selectConversation(conversationId: abandoned.conversationId);
  await _rejected(
    startAgentNote(ticket: abandoned.ticket, apiKey: key),
    'agent_stale',
  );
  Future<AgentRun> request(String excerpt, {bool native = false}) async {
    final p = await preview(excerpt);
    final started = await startAgentNote(
      ticket: p.ticket,
      apiKey: key,
      nativeTool: native,
    );
    return _settle(() => read(started.id));
  }

  final proposed = await request(quote);
  _check(
    proposed.state == AgentState.awaitingApproval &&
        proposed.note?.title == '模型标题' &&
        proposed.note?.excerpt == quote &&
        (await notes()).isEmpty,
    'Model proposal was not an exact, read-only preview',
  );
  final pendingPage = await agentRunsPage(workspaceId: ws);
  _check(
    pendingPage.active.single.id == proposed.id &&
        pendingPage.rows.single.id == proposed.id &&
        pendingPage.nextCursor == null &&
        (await notes()).isEmpty,
    'Pending excerpt history did not preserve its approval boundary',
  );
  await _rejected(
    permitNote(workspaceId: ws, taskId: proposed.note!.id),
    'agent_task',
  );
  final accepted = await decide(proposed.id, true);
  final checked = await decide(proposed.id, true);
  _check(
    accepted.state == AgentState.receiptReady &&
        checked.canContinue &&
        checked.note?.resultId == accepted.note?.resultId &&
        (await notes()).length == 1,
    'Permission did not produce one durable result',
  );
  final item = await readLibraryItem(
    workspaceId: ws,
    itemId: checked.note!.resultId!,
  );
  _check(
    item.title == '模型标题' && item.body == quote,
    'Changed the source quote',
  );
  await continueAgentNote(workspaceId: ws, runId: proposed.id, apiKey: key);
  final answer = await _settle(() => read(proposed.id));
  _check(
    answer.answer == '本机已保存一份。' && answer.state == AgentState.finished,
    'Same-model follow-up did not settle',
  );
  await _rejected(
    continueAgentNote(workspaceId: ws, runId: proposed.id, apiKey: key),
    'agent_stale',
  );

  final rejected = await request(quote);
  final refused = await decide(rejected.id, false);
  _check(
    refused.canContinue && refused.note?.resultId == null,
    'Rejection did not produce a no-write receipt',
  );
  await continueAgentNote(workspaceId: ws, runId: rejected.id, apiKey: key);
  final failed = await _settle(() => read(rejected.id));
  _check(
    failed.state == AgentState.failed &&
        failed.note?.state == NoteState.cancelled,
    'A failed follow-up changed the local refusal',
  );
  final malformed = await request('more private text');
  _check(
    malformed.state == AgentState.failed && malformed.note == null,
    'Invalid model instruction created a note proposal',
  );
  final truncated = await request('other private text');
  _check(
    truncated.state == AgentState.failed && truncated.note == null,
    'Truncated stream created a note proposal',
  );
  final stopped = await request(quote);
  await stopAgentNote(workspaceId: ws, runId: stopped.id);
  _check(
    (await decide(stopped.id, true)).state == AgentState.cancelled,
    'Stopped task was treated as a new permit',
  );
  final stale = await request(quote);
  await discoverGateway(baseUrl: base, apiKey: key, userAgent: ua);
  await selectGateway(baseUrl: base, modelId: model, userAgent: ua);
  _check(
    (await decide(stale.id, true)).state == AgentState.stale,
    'Reconnecting to the same base reused a stale approval',
  );
  final pending = await request(quote);
  _check(
    pending.state == AgentState.awaitingApproval && (await notes()).length == 1,
    'A non-approved path wrote another note',
  );
  final tool = await request(quote, native: true);
  _check(
    tool.state == AgentState.awaitingApproval &&
        tool.note?.title == '原生工具标题' &&
        tool.note?.excerpt == quote &&
        (await notes()).length == 1,
    'Native tool call wrote a note or changed the excerpt',
  );
  final declined = await decide(tool.id, false);
  _check(
    declined.note?.state == NoteState.cancelled && (await notes()).length == 1,
    'Declining the native proposal changed notes',
  );
  final cut = await request('other private text', native: true);
  _check(
    cut.state == AgentState.failed && cut.note == null,
    'A native tool call without a terminal event became a proposal',
  );
}
