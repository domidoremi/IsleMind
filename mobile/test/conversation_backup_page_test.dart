import 'dart:async';
import 'dart:typed_data';

import 'package:flutter_rust_bridge/flutter_rust_bridge.dart'
    show AnyhowException;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/backup_files.dart';
import 'package:rsfl/features/chat/conversation_backup_page.dart';
import 'package:rsfl/src/rust/api/backup.dart';

class _Files extends BackupFiles {
  Uint8List? picked = Uint8List.fromList([1, 2]);
  final savedBytes = <Uint8List>[];
  int opened = 0;
  bool accept = true, failWrite = false;
  @override
  Future<Uint8List?> open() async {
    opened++;
    return picked;
  }

  @override
  Future<bool> save(Uint8List bytes) async {
    savedBytes.add(bytes);
    if (failWrite) throw StateError('private-file-path');
    return accept;
  }
}

class _Backups extends ConversationBackups {
  int prepared = 0, previews = 0;
  final commits = <(String, bool)>[];
  final discarded = <String>[];
  final selections = <List<String>>[];
  bool overLimit = false;
  bool invalid = false, rejectCommit = false;
  Completer<ChatBackupPreview>? pendingPreview;
  Completer<int>? pendingCommit;
  List<ChatBackupExportChoice>? exportChoices;
  ChatBackupPreview result = const ChatBackupPreview(
    ticket: 'opaque-test-ticket',
    workspaceName: '旅行计划',
    conversationCount: 2,
    messageCount: 7,
    duplicateCount: 1,
    conversations: [
      ChatBackupReviewRow(title: '旧端续写', messageCount: 5, duplicate: true),
      ChatBackupReviewRow(title: '另一段对话', messageCount: 2, duplicate: false),
    ],
    skippedCategories: ['示例类别'],
    warnings: ['仅保留受支持的消息。'],
  );
  final bytes = Uint8List.fromList([9, 0, 7]);

  @override
  Future<ChatBackupPreview> preview(Uint8List bytes) async {
    previews++;
    if (invalid) throw StateError('private-file-path');
    return pendingPreview == null ? result : await pendingPreview!.future;
  }

  @override
  Future<int> commit(String ticket, {required bool onlyNew}) async {
    commits.add((ticket, onlyNew));
    if (rejectCommit) throw StateError('private-file-path');
    return pendingCommit == null
        ? result.conversationCount - (onlyNew ? result.duplicateCount : 0)
        : await pendingCommit!.future;
  }

  @override
  Future<void> discard(String ticket) async => discarded.add(ticket);
  @override
  Future<ChatBackupExport> prepareExport() async {
    prepared++;
    if (overLimit) {
      throw AnyhowException(
        'limit\n\nStack backtrace:\nfixture-private-detail',
      );
    }
    return ChatBackupExport(
      bytes: bytes,
      workspaceName: '旅行计划',
      conversationCount: 3,
      messageCount: 8,
      warnings: ['示例导出范围'],
    );
  }

  @override
  Future<List<ChatBackupExportChoice>> choices() async =>
      exportChoices ??
      List.generate(
        501,
        (i) => ChatBackupExportChoice(
          id: 'id-$i',
          title: '会话 $i',
          messageCount: 1,
          updatedAtMs: 0,
        ),
      );

  @override
  Future<ChatBackupExport> prepareSelected(List<String> ids) async {
    selections.add(List.of(ids));
    return ChatBackupExport(
      bytes: bytes,
      workspaceName: '旅行计划',
      conversationCount: ids.length,
      messageCount: ids.length,
      warnings: const [],
    );
  }
}

void main() {
  late _Files files;
  late _Backups backups;
  int? poppedCount;
  setUp(() {
    files = _Files();
    backups = _Backups();
    poppedCount = null;
  });
  Future<void> open(WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) {
              return TextButton(
                onPressed: () async {
                  poppedCount = await Navigator.of(context).push<int>(
                    MaterialPageRoute(
                      builder: (_) => ConversationBackupPage(
                        files: files,
                        backups: backups,
                      ),
                    ),
                  );
                },
                child: const Text('会话列表入口'),
              );
            },
          ),
        ),
      ),
    );
    await tester.tap(find.text('会话列表入口'));
    await tester.pumpAndSettle();
  }

  Future<void> tap(WidgetTester tester, String key) async {
    final button = find.byKey(Key(key));
    await tester.ensureVisible(button);
    await tester.tap(button);
    await tester.pumpAndSettle();
  }

  testWidgets(
    'an oversized workspace can be saved in separate files without silently repeating a batch',
    (tester) async {
      backups.overLimit = true;
      await open(tester);
      await tap(tester, 'backup-export');
      expect(find.textContaining('请选择较少会话'), findsOneWidget);
      expect(files.savedBytes, isEmpty);
      await tap(tester, 'backup-export-selected');
      expect(find.text('1–100 / 501'), findsOneWidget);
      await tester.tap(find.text('选中本页未保存的会话'));
      await tester.pumpAndSettle();
      expect(find.text('已选 100 个会话'), findsOneWidget);
      await tester.tap(find.text('预览所选会话'));
      await tester.pumpAndSettle();
      expect(backups.selections.single, List.generate(100, (i) => 'id-$i'));
      expect(find.text('导出自：旅行计划'), findsOneWidget);
      expect(find.textContaining('不是整个工作区的备份'), findsOneWidget);
      expect(files.savedBytes, isEmpty);

      files.accept = false;
      await tap(tester, 'backup-save');
      expect(find.textContaining('已取消保存'), findsOneWidget);
      files.accept = true;
      await tap(tester, 'backup-save');
      await tap(tester, 'backup-export-selected');
      expect(find.text('101–200 / 501'), findsOneWidget);
      expect(find.text('已选 0 个会话'), findsOneWidget);
      await tester.tap(find.text('会话 100'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('预览所选会话'));
      await tester.pumpAndSettle();
      expect(backups.selections.last, ['id-100']);
      expect(find.text('1 个会话 · 1 条消息'), findsOneWidget);
      expect(files.savedBytes.length, 2);
      expect(backups.commits, isEmpty);
    },
  );

  testWidgets(
    'opening, picker cancellation and discarding a preview cause no import or file write',
    (tester) async {
      await open(tester);
      expect([files.opened, backups.previews, backups.prepared], [0, 0, 0]);
      files.picked = null;
      await tap(tester, 'backup-open');
      expect(backups.previews, 0);
      files.picked = Uint8List.fromList([1]);
      await tap(tester, 'backup-open');
      expect(find.text('导入到：旅行计划'), findsOneWidget);
      expect(find.text('2 个会话 · 7 条消息'), findsOneWidget);
      final old = find.ancestor(
        of: find.text('旧端续写'),
        matching: find.byType(ListTile),
      );
      final newcomer = find.ancestor(
        of: find.text('另一段对话'),
        matching: find.byType(ListTile),
      );
      expect(
        find.descendant(
          of: old,
          matching: find.text('已有同源会话，仅在全部另存时导入 · 5 条消息'),
        ),
        findsOneWidget,
      );
      expect(
        find.descendant(of: newcomer, matching: find.text('新会话 · 2 条消息')),
        findsOneWidget,
      );
      expect(find.text('仅导入 1 个新会话'), findsOneWidget);
      expect(find.text('全部另存为副本'), findsOneWidget);
      expect(find.textContaining('示例类别'), findsOneWidget);
      expect(find.text('仅保留受支持的消息。'), findsOneWidget);
      expect(find.textContaining('opaque-test-ticket'), findsNothing);
      await tester.tap(find.text('取消预览'));
      await tester.pumpAndSettle();
      expect(backups.discarded, ['opaque-test-ticket']);
      expect(backups.commits, isEmpty);
      expect(files.savedBytes, isEmpty);
    },
  );

  testWidgets(
    'confirmation commits one ticket exactly once; back waits for confirmation',
    (tester) async {
      final wait = backups.pendingCommit = Completer<int>();
      await open(tester);
      await tap(tester, 'backup-open');
      await tap(tester, 'backup-confirm-import');
      expect(backups.commits, [('opaque-test-ticket', true)]);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.text('备份与恢复'), findsOneWidget);
      wait.complete(1);
      await tester.pumpAndSettle();
      expect(poppedCount, 1);
      expect(backups.discarded, isEmpty);
      expect(files.savedBytes, isEmpty);
    },
  );

  testWidgets('copying an already present conversation is explicit', (
    tester,
  ) async {
    backups.result = const ChatBackupPreview(
      ticket: 'copy-only',
      workspaceName: '旅行计划',
      conversationCount: 1,
      messageCount: 2,
      duplicateCount: 1,
      conversations: [
        ChatBackupReviewRow(title: '旧端续写', messageCount: 2, duplicate: true),
      ],
      skippedCategories: [],
      warnings: [],
    );
    await open(tester);
    await tap(tester, 'backup-open');
    expect(find.text('这份备份没有新会话。'), findsOneWidget);
    expect(find.byKey(const Key('backup-confirm-import')), findsNothing);
    expect(backups.commits, isEmpty);
    await tap(tester, 'backup-import-all-copies');
    expect(backups.commits, [('copy-only', false)]);
    expect(poppedCount, 1);
  });

  testWidgets('same-name export choices expose distinct checkbox semantics', (
    tester,
  ) async {
    backups.exportChoices = const [
      ChatBackupExportChoice(
        id: 'first-branch',
        title: '同一标题',
        messageCount: 5,
        updatedAtMs: 1700000000000,
      ),
      ChatBackupExportChoice(
        id: 'second-branch',
        title: '同一标题',
        messageCount: 5,
        updatedAtMs: 1700000000000,
      ),
    ];
    await open(tester);
    await tap(tester, 'backup-export-selected');
    expect(find.text('同一标题'), findsNWidgets(2));
    final first = find.bySemanticsLabel(RegExp(r'同一标题\s+同名 1/2 · 5 条消息'));
    final second = find.bySemanticsLabel(RegExp(r'同一标题\s+同名 2/2 · 5 条消息'));
    expect(first, findsOneWidget);
    expect(second, findsOneWidget);
    await tester.tap(second);
    await tester.pumpAndSettle();
    await tester.tap(find.text('预览所选会话'));
    await tester.pumpAndSettle();
    expect(backups.selections.single, ['second-branch']);
  });

  testWidgets('large import details are built on demand without committing', (
    tester,
  ) async {
    backups.result = ChatBackupPreview(
      ticket: 'full',
      workspaceName: '旅行计划',
      conversationCount: 500,
      messageCount: 500,
      duplicateCount: 1,
      conversations: List.generate(
        500,
        (i) => ChatBackupReviewRow(
          title: '待核对 $i',
          messageCount: 1,
          duplicate: i == 499,
        ),
      ),
      skippedCategories: const [],
      warnings: const [],
    );
    await open(tester);
    await tap(tester, 'backup-open');
    expect(find.text('待核对 0'), findsNothing);
    await tester.tap(find.text('查看 500 个会话'));
    await tester.pumpAndSettle();
    expect(find.text('待核对 0'), findsOneWidget);
    expect(find.text('待核对 499'), findsNothing);
    await tester.pageBack();
    await tester.pumpAndSettle();
    expect(find.text('仅导入 499 个新会话'), findsOneWidget);
    expect(backups.commits, isEmpty);
  });

  testWidgets('leaving a pending preview discards its late ticket', (
    tester,
  ) async {
    final wait = backups.pendingPreview = Completer<ChatBackupPreview>();
    await open(tester);
    await tap(tester, 'backup-open');
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    wait.complete(backups.result);
    await tester.pump();
    expect(backups.discarded, ['opaque-test-ticket']);
    expect(backups.commits, isEmpty);
    expect(poppedCount, isNull);
  });

  testWidgets(
    'export requires explicit save after the scope is shown and keeps the same snapshot on retry',
    (tester) async {
      await open(tester);
      await tap(tester, 'backup-export');
      expect(backups.prepared, 1);
      expect(files.savedBytes, isEmpty);
      expect(find.text('3 个会话 · 8 条消息'), findsOneWidget);
      expect(find.text('示例导出范围'), findsOneWidget);
      expect(find.textContaining('首次导入旧版会保留原会话'), findsOneWidget);
      expect(find.textContaining('再导入同一文件遇到冲突时请取消'), findsOneWidget);
      expect(find.textContaining('另存为新备份'), findsOneWidget);
      files.accept = false;
      await tap(tester, 'backup-save');
      expect(find.textContaining('已取消保存'), findsOneWidget);
      files.failWrite = true;
      await tap(tester, 'backup-save');
      expect(find.textContaining('若文件不完整'), findsOneWidget);
      expect(find.textContaining('private-file-path'), findsNothing);
      files.failWrite = false;
      files.accept = true;
      await tap(tester, 'backup-save');
      expect(find.text('备份已保存。'), findsOneWidget);
      expect(backups.prepared, 1);
      expect(files.savedBytes, [backups.bytes, backups.bytes, backups.bytes]);
      expect(backups.commits, isEmpty);
    },
  );

  testWidgets(
    'malformed input and unconfirmed commits are actionable without disclosing errors or replaying',
    (tester) async {
      backups.invalid = true;
      await open(tester);
      await tap(tester, 'backup-open');
      expect(find.textContaining('文件是否完整'), findsOneWidget);
      expect(backups.commits, isEmpty);
      backups.invalid = false;
      backups.rejectCommit = true;
      await tap(tester, 'backup-open');
      await tap(tester, 'backup-confirm-import');
      expect(find.textContaining('返回会话列表核对'), findsOneWidget);
      expect(find.textContaining('private-file-path'), findsNothing);
      expect(backups.commits, [('opaque-test-ticket', true)]);
      expect(backups.discarded, ['opaque-test-ticket']);
      expect(find.byKey(const Key('backup-confirm-import')), findsNothing);
    },
  );
}
