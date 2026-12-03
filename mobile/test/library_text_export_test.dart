import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/features/library/library_actions.dart';
import 'package:rsfl/features/library/library_source_page.dart';

const original = LibraryItem(
  id: 'fixture-id',
  title: '岛上记忆',
  body: '一行🌊\n\n次行\n',
  kind: LibraryKind.memory,
  revision: 7,
);

class _Library extends LibraryActions {
  LibraryItem item = original;
  String active = 'fixture-workspace';
  bool deleted = false;
  final reads = <(String, String)>[];
  final prepared = <(String, LibraryItem)>[];
  Completer<LibraryItem>? pending;
  @override
  Future<LibraryItem> read(String scope, String id) async {
    reads.add((scope, id));
    if (active != scope || deleted) throw StateError('private failure detail');
    return pending == null ? item : await pending!.future;
  }

  @override
  Future<Uint8List> prepareDocumentBackup(
    String scope,
    LibraryItem item,
  ) async {
    prepared.add((scope, item));
    return Uint8List.fromList([1, 2, 3]);
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const channel = MethodChannel('com.islemind.rsfl/backup-files');
  late _Library db;
  late List<List<int>> written;
  late bool accept, fail, isDocumentBackup;
  setUp(() {
    db = _Library();
    written = [];
    accept = true;
    fail = false;
    isDocumentBackup = false;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          expect(
            call.method,
            isDocumentBackup ? 'saveDocumentBackup' : 'saveText',
          );
          written.add(List<int>.of(call.arguments as Uint8List));
          if (fail) {
            throw PlatformException(
              code: 'write_unconfirmed',
              message: 'private failure detail',
            );
          }
          return accept;
        });
  });
  tearDown(
    () => TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null),
  );

  Future<void> open(
    WidgetTester t, {
    bool readOnly = false,
    String? excerpt,
    int? revision,
  }) async {
    await t.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (ctx) => TextButton(
              onPressed: () => Navigator.push<void>(
                ctx,
                MaterialPageRoute(
                  builder: (_) => LibrarySourcePage(
                    workspaceId: 'fixture-workspace',
                    itemId: original.id,
                    readOnly: readOnly,
                    excerpt: excerpt,
                    expectedRevision: revision,
                    actions: db,
                  ),
                ),
              ),
              child: const Text('打开原文'),
            ),
          ),
        ),
      ),
    );
    await t.tap(find.text('打开原文'));
    await t.pumpAndSettle();
  }

  Future<void> preview(WidgetTester t) async {
    await t.tap(find.byTooltip('管理内容'));
    await t.pumpAndSettle();
    await t.tap(find.text('导出为文本'));
    await t.pumpAndSettle();
  }

  Future<void> confirm(WidgetTester t) async {
    await t.tap(find.text('选择位置并保存'));
    await t.pumpAndSettle();
  }

  testWidgets(
    'explicit confirmation exports just the exact UTF-8 title and full body; cancellation starts no picker',
    (t) async {
      await open(t);
      await preview(t);
      final dialog = find.byType(AlertDialog);
      expect(
        find.descendant(of: dialog, matching: find.text(original.title)),
        findsOneWidget,
      );
      expect(
        find.descendant(of: dialog, matching: find.text(original.body)),
        findsOneWidget,
      );
      expect(find.textContaining('不含授权'), findsOneWidget);
      await t.tap(find.text('取消'));
      await t.pumpAndSettle();
      expect(db.reads, [('fixture-workspace', original.id)]);
      expect(written, isEmpty);
      await preview(t);
      await confirm(t);
      expect(db.reads, [
        ('fixture-workspace', original.id),
        ('fixture-workspace', original.id),
      ]);
      expect(written, [utf8.encode('岛上记忆\n\n一行🌊\n\n次行\n')]);
      expect(find.text('文本已保存。'), findsOneWidget);
    },
  );

  for (final mismatch in ['scope', 'id', 'revision', 'title', 'body']) {
    testWidgets(
      '$mismatch changed during consent never opens the file picker',
      (t) async {
        await open(t);
        await preview(t);
        if (mismatch == 'scope') {
          db.active = 'other';
        } else {
          db.item = LibraryItem(
            id: mismatch == 'id' ? 'other' : original.id,
            title: mismatch == 'title' ? 'changed' : original.title,
            body: mismatch == 'body' ? 'changed' : original.body,
            kind: original.kind,
            revision: mismatch == 'revision' ? 8 : original.revision,
          );
        }
        await confirm(t);
        expect(written, isEmpty);
        expect(find.textContaining('未导出'), findsOneWidget);
        expect(find.textContaining('private failure detail'), findsNothing);
      },
    );
  }
  testWidgets(
    'leaving during the last source read abandons the file operation',
    (t) async {
      await open(t);
      await preview(t);
      final pending = db.pending = Completer<LibraryItem>();
      await confirm(t);
      await t.binding.handlePopRoute();
      await t.pumpAndSettle();
      pending.complete(original);
      await t.pump();
      expect(find.text('打开原文'), findsOneWidget);
      expect(written, isEmpty);
    },
  );
  testWidgets(
    'a cancelled picker is not a successful write; an uncertain write is not retried',
    (t) async {
      await open(t);
      accept = false;
      await preview(t);
      await confirm(t);
      expect(written, hasLength(1));
      expect(find.text('文本已保存。'), findsNothing);
      fail = true;
      await preview(t);
      await confirm(t);
      expect(written, hasLength(2));
      expect(find.textContaining('未能确认文本已保存'), findsOneWidget);
      expect(find.textContaining('private failure detail'), findsNothing);
    },
  );
  testWidgets('citation reader keeps management and export hidden', (t) async {
    await open(t, readOnly: true);
    expect(find.byTooltip('管理内容'), findsNothing);
    expect(written, isEmpty);
  });

  testWidgets('legacy document export prepares the approved revision only', (
    t,
  ) async {
    isDocumentBackup = true;
    const document = LibraryItem(
      id: 'fixture-id',
      title: '文档',
      body: '本机文档',
      kind: LibraryKind.document,
      revision: 2,
    );
    db.item = document;
    await open(t);
    Future<void> previewLegacy() async {
      await t.tap(find.byTooltip('管理内容'));
      await t.pumpAndSettle();
      await t.tap(find.text('导出给旧版'));
      await t.pumpAndSettle();
      expect(find.textContaining('旧版可导入的明文备份'), findsOneWidget);
    }

    await previewLegacy();
    db.item = const LibraryItem(
      id: 'fixture-id',
      title: '文档',
      body: '变化的正文',
      kind: LibraryKind.document,
      revision: 3,
    );
    await confirm(t);
    expect(db.prepared, isEmpty);
    expect(written, isEmpty);
    db.item = document;
    await previewLegacy();
    await confirm(t);
    expect(db.prepared, [('fixture-workspace', document)]);
    expect(written, [
      [1, 2, 3],
    ]);
    expect(find.text('文档备份已保存。'), findsOneWidget);
  });

  for (final broken in ['deleted', 'new revision', 'wrong location']) {
    testWidgets('a $broken citation shows only the saved historical excerpt', (
      t,
    ) async {
      const quote = '一行🌊';
      db.deleted = broken == 'deleted';
      final excerpt = broken == 'wrong location' ? '次行' : quote;
      await open(
        t,
        readOnly: true,
        excerpt: excerpt,
        revision: broken == 'new revision'
            ? original.revision - 1
            : original.revision,
      );
      expect(find.textContaining('原文不可用'), findsOneWidget);
      expect(find.text('已保存的历史摘录（非当前原文）'), findsOneWidget);
      expect(find.text(excerpt), findsOneWidget);
      expect(find.text(original.title), findsNothing);
      expect(find.text(original.body, findRichText: true), findsNothing);
      expect(find.byTooltip('管理内容'), findsNothing);
      expect(find.byKey(const Key('library-propose')), findsNothing);
      expect(written, isEmpty);
    });
  }
}
