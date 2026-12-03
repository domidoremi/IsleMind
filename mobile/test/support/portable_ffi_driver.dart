// Runs in the existing isolated gateway test's child VM. This exercises the
// generated bridge, actual SQLite migration and the real streaming client.
import 'dart:convert';

import 'package:rsfl/src/rust/api/backup.dart';
import 'package:rsfl/src/rust/api/chat.dart';
import 'package:rsfl/src/rust/api/gateway.dart';
import 'package:rsfl/src/rust/api/library.dart';

Future<void> verifyPortable(
  String path,
  String base,
  String model,
  String key,
) async {
  void check(bool value, String label) {
    if (!value) throw StateError(label);
  }

  Future<void> rejected(Future<Object?> work) async {
    try {
      await work;
    } catch (_) {
      return;
    }
    throw StateError('Operation should have been rejected');
  }

  final scope = await currentLibraryWorkspace();
  final before = await listConversations();
  final selected = (await openChat(databasePath: path)).conversationId;
  final input = utf8.encode(
    jsonEncode({
      'app': 'islemind',
      'version': 2,
      'providers': <Object?>[],
      'conversations': [
        {
          'id': 'old-id',
          'title': '迁移验证',
          'createdAt': 1,
          'updatedAt': 3,
          'messages': [
            {
              'id': 'old-user',
              'role': 'user',
              'content': 'OLD_PRIVATE_HISTORY',
              'timestamp': 1,
              'status': 'done',
            },
            {
              'id': 'old-answer',
              'role': 'assistant',
              'content': '正文',
              'responseText': '选中回复',
              'timestamp': 2,
              'status': 'done',
              'citations': [
                {
                  'id': 'old-cite',
                  'type': 'knowledge',
                  'title': '旧来源',
                  'excerpt': '仅有摘录',
                },
              ],
            },
            {
              'id': 'old-unpaired',
              'role': 'user',
              'content': '未配对',
              'timestamp': 3,
              'status': 'done',
            },
          ],
        },
      ],
    }),
  );
  final cancelled = await previewChatBackup(bytes: input);
  check(
    cancelled.workspaceName == scope.name &&
        cancelled.conversationCount == 1 &&
        cancelled.messageCount == 3 &&
        cancelled.conversations.single.title == '迁移验证' &&
        cancelled.conversations.single.messageCount == 3 &&
        !cancelled.conversations.single.duplicate,
    'Preview count or destination scope',
  );
  await discardChatBackup(ticket: cancelled.ticket);
  await rejected(commitChatBackup(ticket: cancelled.ticket));
  final stale = await previewChatBackup(bytes: input);
  final other = await createLibraryWorkspace(name: '隔离');
  await rejected(commitChatBackup(ticket: stale.ticket));
  check(
    (await searchLibrary(workspaceId: other.id, query: '')).isEmpty,
    'Workspace leak',
  );
  final otherPreview = await previewChatBackup(bytes: input);
  check(otherPreview.workspaceName == other.name, 'Stale preview destination');
  await discardChatBackup(ticket: otherPreview.ticket);
  final otherExport = await exportChatBackup();
  check(
    otherExport.workspaceName == other.name &&
        !utf8.decode(otherExport.bytes).contains(other.name),
    'Wrong export scope or leaked workspace name',
  );
  await selectLibraryWorkspace(workspaceId: scope.id);
  check(
    (await listConversations()).length == before.length,
    'Cancel or change wrote',
  );
  final preview = await previewChatBackup(bytes: input);
  check(await commitChatBackup(ticket: preview.ticket) == 1, 'Commit count');
  await rejected(commitChatBackup(ticket: preview.ticket));
  check(
    (await openChat(databasePath: path)).conversationId == selected,
    'Import switched view',
  );
  final duplicate = await previewChatBackup(bytes: input);
  check(
    duplicate.duplicateCount == 1 && duplicate.conversations.single.duplicate,
    'Missing conflict',
  );
  await discardChatBackup(ticket: duplicate.ticket);
  final copy = (await listConversations()).singleWhere(
    (c) => c.title == '迁移验证',
  );
  final view = await selectConversation(conversationId: copy.id);
  check(
    view.hasArchivedHistory &&
        view.turns.length == 3 &&
        view.turns[1].answer == '选中回复' &&
        view.turns[1].archived!.citations.single.excerpt == '仅有摘录' &&
        view.turns.last.archived?.isAssistant == false,
    'Lost historical roles, selected answer or citation',
  );
  final abandoned = (await previewArchiveContext(conversationId: copy.id))!;
  check(
    abandoned.baseUrl == base &&
        abandoned.modelId == model &&
        abandoned.exchanges.single.question == 'OLD_PRIVATE_HISTORY' &&
        abandoned.exchanges.single.answer == '选中回复',
    'Wrong archive review or destination',
  );
  await selectConversation(conversationId: selected);
  await selectConversation(conversationId: copy.id);
  final dispatch = await gatewayDispatch(conversationId: copy.id);
  Future<ChatTurn> attach(String ticket) => sendChatWithArchive(
    conversationId: copy.id,
    text: 'host-attach-archive',
    dispatch: dispatch,
    apiKey: key,
    ticket: ticket,
  );
  await rejected(attach(abandoned.ticket));
  final cancelledReview = (await previewArchiveContext(
    conversationId: copy.id,
  ))!;
  await discardArchiveContext(ticket: cancelledReview.ticket);
  await rejected(attach(cancelledReview.ticket));
  final doc = await saveLibraryItem(
    workspaceId: scope.id,
    kind: LibraryKind.document,
    title: '潮汐表',
    body: '🌊单次引用：低潮在16时。',
  );
  final match = (await searchLibrary(
    workspaceId: scope.id,
    query: '低潮',
  )).single;
  final source = ChatSource(
    workspaceId: scope.id,
    itemId: doc.id,
    title: doc.title,
    revision: doc.revision,
    offset: match.offset,
    excerpt: match.excerpt,
  );
  final accepted = await sendCitedChat(
    conversationId: copy.id,
    text: 'host-cited',
    dispatch: dispatch,
    apiKey: key,
    source: source,
  );
  final deadline = Stopwatch()..start();
  var turn = accepted;
  while (turn.phase == ChatPhase.running &&
      deadline.elapsed < const Duration(seconds: 6)) {
    await Future<void>.delayed(const Duration(milliseconds: 20));
    turn = await readChatTurn(conversationId: copy.id, turnId: turn.id);
  }
  check(
    turn.answer == '引用答复' && turn.sources?.single.excerpt == match.excerpt,
    'Lost source',
  );
  final reviewed = (await previewArchiveContext(conversationId: copy.id))!;
  var followUp = await attach(reviewed.ticket);
  final followUpDeadline = Stopwatch()..start();
  while (followUp.phase == ChatPhase.running &&
      followUpDeadline.elapsed < const Duration(seconds: 6)) {
    await Future<void>.delayed(const Duration(milliseconds: 20));
    followUp = await readChatTurn(conversationId: copy.id, turnId: followUp.id);
  }
  check(followUp.phase == ChatPhase.completed, 'Archive follow-up failed');
  await rejected(attach(reviewed.ticket));
  final exportChoice = (await listChatBackupExportChoices()).singleWhere(
    (row) => row.id == copy.id,
  );
  check(
    exportChoice.title == '迁移验证' &&
        exportChoice.messageCount == 7 &&
        exportChoice.updatedAtMs > 3,
    'Wrong export choice metadata',
  );
  final exp = await exportChatBackup();
  check(exp.workspaceName == scope.name, 'Export origin scope');
  final wire = (jsonDecode(utf8.decode(exp.bytes)) as Map)['payload'] as Map;
  final chats = wire['conversations'] as List;
  final output = chats.singleWhere((r) => r['title'] == '迁移验证') as Map;
  final messages = output['messages'] as List;
  check(
    output['id'] != 'old-id' &&
        messages.length == 7 &&
        messages[1]['responseText'] == '选中回复' &&
        messages[2]['content'] == '未配对' &&
        messages[4]['citations'][0]['excerpt'] == match.excerpt &&
        messages[5]['content'] == 'host-attach-archive',
    'Unsafe or lossy portable export',
  );
  await deleteLibraryItem(
    workspaceId: scope.id,
    itemId: doc.id,
    expectedRevision: doc.revision,
  );
  await rejected(readLibraryItem(workspaceId: scope.id, itemId: doc.id));
  await rejected(
    sendCitedChat(
      conversationId: copy.id,
      text: 'never send stale source',
      dispatch: dispatch,
      apiKey: key,
      source: source,
    ),
  );
  final checked = await openChat(databasePath: path);
  check(
    checked.turns.length == 5 &&
        checked.turns[3].sources?.single.title == '潮汐表',
    'Stale source write or missing snapshot',
  );
}
