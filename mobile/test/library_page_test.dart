import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/rendering.dart' show RenderParagraph;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/features/library/library_actions.dart';
import 'package:rsfl/features/library/library_page.dart';
import 'package:rsfl/features/library/note_tasks_page.dart';

const _a = LibraryScope(id: 'a', name: '甲工作区'),
    _b = LibraryScope(id: 'b', name: '乙工作区');
const _row = LibraryRow(
  id: 'document',
  title: '航海资料',
  excerpt: '片段',
  kind: LibraryKind.document,
  revision: 3,
  offset: 4,
);
const _other = LibraryRow(
  id: 'other',
  title: '乙资料',
  excerpt: '其他',
  kind: LibraryKind.document,
  revision: 1,
  offset: 0,
);
const _savedNote = LibraryItem(
  id: 'saved',
  title: '回执里的笔记',
  body: '片段',
  kind: LibraryKind.note,
  revision: 1,
);

class _Db extends Fake implements LibraryActions {
  LibraryScope scope = _a;
  LibraryItem item = const LibraryItem(
    id: 'document',
    title: '航海资料',
    body: '🌊片段与片段',
    kind: LibraryKind.document,
    revision: 3,
  );
  String? imported;
  final documentCommits = <String>[];
  final documentDiscards = <String>[];
  Completer<List<LibraryRow>>? oldSearch;
  List<LibraryRow> rowsInA = [_row];
  int selections = 0,
      permissions = 0,
      cancellations = 0,
      checks = 0,
      proposals = 0,
      saves = 0,
      deletes = 0;
  String? savedBody;
  int? savedRevision, proposedOffset;
  String? proposedExcerpt, proposedTitle;
  bool loseReceipt = false;
  LibraryItem? savedNote = _savedNote;
  final resultReads = <(String, String)>[];
  NoteTask task(NoteState state) => NoteTask(
    id: 't',
    title: '摘录笔记',
    excerpt: '片段',
    state: state,
    resultId: state == NoteState.completed ? 'saved' : null,
  );
  @override
  Future<LibraryScope> current() async => scope;
  @override
  Future<List<LibraryScope>> scopes() async => [_a, _b];
  @override
  Future<LibraryScope> selectScope(String id) async {
    selections++;
    return scope = id == 'b' ? _b : _a;
  }

  @override
  Future<List<LibraryRow>> search(
    String id,
    String query,
    LibraryKind? kind,
  ) async {
    if (query == '旧查询' && oldSearch != null) return oldSearch!.future;
    return id == 'a' ? rowsInA : [_other];
  }

  @override
  Future<LibraryItem> read(String scope, String id) async {
    if (id != 'saved') return item;
    resultReads.add((scope, id));
    if (scope != this.scope.id || savedNote == null) {
      throw StateError('Note is unavailable');
    }
    return savedNote!;
  }

  @override
  Future<String?> openText() async => imported;
  @override
  Future<Uint8List?> openDocumentBackup() async => Uint8List.fromList([1]);

  @override
  Future<DocumentBackupPreview> previewDocumentBackup(
    String scope,
    Uint8List bytes,
  ) async {
    expect(scope, 'a');
    expect(bytes, [1]);
    return const DocumentBackupPreview(
      ticket: 'reviewed',
      workspaceName: '甲工作区',
      titles: ['旧版潮汐记录'],
      warnings: ['不导入旧审阅上下文。'],
    );
  }

  @override
  Future<int> commitDocumentBackup(String ticket) async {
    documentCommits.add(ticket);
    rowsInA = [
      const LibraryRow(
        id: 'new-copy',
        title: '旧版潮汐记录',
        excerpt: '资料正文',
        kind: LibraryKind.document,
        revision: 1,
        offset: 0,
      ),
      ...rowsInA,
    ];
    return 1;
  }

  @override
  Future<void> discardDocumentBackup(String ticket) async =>
      documentDiscards.add(ticket);

  @override
  Future<LibraryItem> save(
    String scope,
    LibraryItem? original,
    LibraryKind kind,
    String title,
    String body,
  ) async {
    saves++;
    savedBody = body;
    savedRevision = original?.revision;
    return item = LibraryItem(
      id: original?.id ?? 'new',
      title: title,
      body: body,
      kind: kind,
      revision: (original?.revision ?? 0) + 1,
    );
  }

  @override
  Future<void> delete(String scope, LibraryItem item) async {
    deletes++;
    savedRevision = item.revision;
  }

  @override
  Future<NoteTask> propose(
    String scope,
    LibraryItem item,
    int offset,
    String excerpt,
    String title,
  ) async {
    proposals++;
    proposedOffset = offset;
    proposedExcerpt = excerpt;
    proposedTitle = title;
    return task(NoteState.proposed);
  }

  @override
  Future<NoteTask> permit(String scope, String id) async {
    permissions++;
    if (loseReceipt) throw StateError('unknown');
    return task(NoteState.completed);
  }

  @override
  Future<NoteTask> cancel(String scope, String id) async {
    cancellations++;
    return task(NoteState.cancelled);
  }

  @override
  Future<NoteTask> check(String scope, String id) async {
    checks++;
    return task(NoteState.completed);
  }
}

void main() {
  late _Db db;
  setUp(() => db = _Db());
  Future<void> open(WidgetTester t, Widget page) async {
    await t.pumpWidget(MaterialApp(home: page));
    await t.pumpAndSettle();
  }

  Future<void> tap(WidgetTester t, Finder f) async {
    await t.ensureVisible(f);
    await t.tap(f);
    await t.pumpAndSettle();
  }

  NoteTaskPage taskPage(NoteState state) => NoteTaskPage(
    actions: db,
    scope: 'a',
    scopeName: '甲工作区',
    task: db.task(state),
    resultBuilder: (id, body) => LibrarySourcePage.savedNote(
      workspaceId: 'a',
      itemId: id,
      expectedBody: body,
      actions: db,
    ),
  );

  testWidgets('document backup can be cancelled or explicitly copied', (
    t,
  ) async {
    await open(t, LibraryPage(actions: db));
    Future<void> preview() async {
      await tap(t, find.byKey(const Key('library-more')));
      await tap(t, find.text('导入旧版文档'));
      expect(find.text('目标工作区：甲工作区'), findsOneWidget);
      expect(find.text('旧版潮汐记录'), findsOneWidget);
      expect(find.text('不导入旧审阅上下文。'), findsOneWidget);
      expect(db.documentCommits, isEmpty);
    }

    await preview();
    await tap(t, find.text('取消'));
    expect(db.documentDiscards, ['reviewed']);
    expect(db.documentCommits, isEmpty);
    expect(find.text('旧版潮汐记录'), findsNothing);
    await preview();
    await tap(t, find.text('导入为副本'));
    expect(db.documentCommits, ['reviewed']);
    expect(db.documentDiscards, ['reviewed']);
    expect(find.text('旧版潮汐记录'), findsOneWidget);
    expect(find.text('航海资料'), findsOneWidget);
  });

  testWidgets('returning from workspace Q&A shows its newly saved note', (
    t,
  ) async {
    await open(t, LibraryPage(actions: db));
    expect(find.text('问答成果'), findsNothing);
    await tap(t, find.text('询问资料'));
    expect(find.text('工作区：甲工作区'), findsOneWidget);
    db.rowsInA = [
      const LibraryRow(
        id: 'answer-note',
        title: '问答成果',
        excerpt: '带出处的回答',
        kind: LibraryKind.note,
        revision: 1,
        offset: 0,
      ),
      _row,
    ];
    await t.pageBack();
    await t.pumpAndSettle();
    expect(find.text('问答成果'), findsOneWidget);
    expect(find.text('航海资料'), findsOneWidget);
  });

  testWidgets(
    'late results from another workspace cannot repopulate the new scope',
    (t) async {
      await open(t, LibraryPage(actions: db));
      final old = db.oldSearch = Completer<List<LibraryRow>>();
      await t.enterText(find.byKey(const Key('library-search')), '旧查询');
      await t.pump(const Duration(milliseconds: 200));
      await t.tap(find.byKey(const Key('library-scope')));
      await t.pump();
      await t.pump(const Duration(milliseconds: 400));
      await t.pump();
      await t.tap(find.text('乙工作区').hitTestable());
      await t.pumpAndSettle();
      old.complete([_row]);
      await t.pump();
      expect(find.text('乙资料'), findsOneWidget);
      expect(find.text('航海资料'), findsNothing);
      expect(db.selections, 1);
    },
  );
  testWidgets(
    'cite picker is read-only and validates revision and offset before handing off',
    (t) async {
      final chosen = <(String, String, int)>[];
      await open(
        t,
        LibraryPage(
          actions: db,
          onCite: (scope, row) async {
            chosen.add((scope, row.id, row.offset));
          },
        ),
      );
      expect(find.byKey(const Key('library-scope')), findsNothing);
      expect(find.byKey(const Key('library-more')), findsNothing);
      await tap(t, find.byKey(const Key('library-cite-document')));
      expect(chosen, [('a', 'document', 4)]);
      db.item = const LibraryItem(
        id: 'document',
        title: '新版本',
        body: '🌊片段与片段',
        kind: LibraryKind.document,
        revision: 4,
      );
      await tap(t, find.byKey(const Key('library-cite-document')));
      expect(chosen, hasLength(1));
      expect(find.textContaining('无法引用'), findsOneWidget);
    },
  );
  testWidgets(
    'a failed staging callback stays open; success pops only the picker',
    (t) async {
      var fail = true, calls = 0;
      await open(
        t,
        Scaffold(
          body: Builder(
            builder: (ctx) => TextButton(
              onPressed: () => Navigator.push<void>(
                ctx,
                MaterialPageRoute(
                  builder: (_) => Scaffold(
                    body: Builder(
                      builder: (chat) => TextButton(
                        onPressed: () => Navigator.push<void>(
                          chat,
                          MaterialPageRoute(
                            builder: (_) => LibraryPage(
                              actions: db,
                              onCite: (_, _) async {
                                calls++;
                                if (fail) throw StateError('fixture only');
                              },
                            ),
                          ),
                        ),
                        child: const Text('引用资料提问'),
                      ),
                    ),
                  ),
                ),
              ),
              child: const Text('打开聊天'),
            ),
          ),
        ),
      );
      await tap(t, find.text('打开聊天'));
      await tap(t, find.text('引用资料提问'));
      await tap(t, find.byKey(const Key('library-cite-document')));
      expect(find.text('选择引用'), findsOneWidget);
      fail = false;
      await tap(t, find.byKey(const Key('library-cite-document')));
      expect(calls, 2);
      expect(find.text('引用资料提问'), findsOneWidget);
      expect(find.text('打开聊天'), findsNothing);
    },
  );
  testWidgets(
    'source locates the exact later occurrence in a long Unicode body and highlights it on screen',
    (t) async {
      final prefix = '原文\n${List.filled(80, '海🌊片段\n').join()}';
      final body = '$prefix片段在这里';
      db.item = LibraryItem(
        id: 'document',
        title: '长文',
        body: body,
        kind: LibraryKind.document,
        revision: 7,
      );
      await open(
        t,
        LibrarySourcePage(
          workspaceId: 'a',
          itemId: 'document',
          expectedRevision: 7,
          offset: prefix.runes.length,
          excerpt: '片段',
          actions: db,
        ),
      );
      final rich = find.byWidgetPredicate(
        (w) => w is RichText && w.text.toPlainText() == body,
      );
      final render = t.renderObject<RenderParagraph>(rich);
      final box = render
          .getBoxesForSelection(
            TextSelection(
              baseOffset: prefix.length,
              extentOffset: prefix.length + 2,
            ),
          )
          .first;
      final y = render.localToGlobal(box.toRect().center).dy;
      expect(y, inInclusiveRange(50.0, 600.0));
      final span = (t.widget<RichText>(rich).text as TextSpan).children!
          .whereType<TextSpan>()
          .singleWhere((s) => s.style?.backgroundColor != null);
      expect(span.text, '片段');
      expect(find.byKey(const Key('library-propose')), findsNothing);
    },
  );
  testWidgets(
    'changed citation shows an unavailable state instead of substituting another occurrence',
    (t) async {
      await open(
        t,
        LibrarySourcePage(
          workspaceId: 'a',
          itemId: 'document',
          expectedRevision: 3,
          offset: 2,
          excerpt: '片段',
          actions: db,
        ),
      );
      expect(find.textContaining('原文不可用'), findsOneWidget);
      expect(find.text('航海资料'), findsNothing);
    },
  );
  testWidgets(
    'import cancellation writes nothing and imported text still needs explicit save',
    (t) async {
      await open(t, LibraryPage(actions: db));
      Future<void> importText() async {
        await tap(t, find.byKey(const Key('library-more')));
        await tap(t, find.text('导入文本'));
      }

      await importText();
      expect(db.saves, 0);
      db.imported = '合成的测试文本';
      await importText();
      expect(db.saves, 0);
      expect(
        t
            .widget<TextField>(find.byKey(const Key('library-edit-body')))
            .controller!
            .text,
        db.imported,
      );
      await t.enterText(find.byKey(const Key('library-edit-title')), '测试资料');
      await tap(t, find.byKey(const Key('library-save')));
      expect(db.saves, 1);
      expect(db.savedBody, db.imported);
      expect(db.savedRevision, isNull);
    },
  );
  testWidgets(
    'a memory is saved against its displayed revision; cancelling deletion does nothing',
    (t) async {
      db.item = const LibraryItem(
        id: 'memory',
        title: '待审阅记忆',
        body: '待核对',
        kind: LibraryKind.memory,
        revision: 8,
      );
      await open(
        t,
        LibrarySourcePage(
          workspaceId: 'a',
          itemId: 'memory',
          readOnly: false,
          scopeName: '甲工作区',
          actions: db,
        ),
      );
      await tap(t, find.byTooltip('管理内容'));
      await tap(t, find.text('编辑'));
      await t.enterText(find.byKey(const Key('library-edit-body')), '已核对');
      await tap(t, find.byKey(const Key('library-save')));
      expect(db.savedRevision, 8);
      expect(db.savedBody, '已核对');
      await tap(t, find.byTooltip('管理内容'));
      await tap(t, find.text('删除'));
      await tap(t, find.text('取消'));
      expect(db.deletes, 0);
    },
  );
  testWidgets(
    'a multiline excerpt keeps verbatim text and a valid single-line title; refusal writes nothing',
    (t) async {
      db.item = const LibraryItem(
        id: 'document',
        title: '航海资料',
        body: '🌊片段与跨行\n第二行',
        kind: LibraryKind.document,
        revision: 3,
      );
      await open(
        t,
        LibrarySourcePage(
          workspaceId: 'a',
          itemId: 'document',
          expectedRevision: 3,
          offset: 4,
          excerpt: '跨行\n第二行',
          readOnly: false,
          scopeName: '甲工作区',
          actions: db,
        ),
      );
      await tap(t, find.byKey(const Key('library-propose')));
      expect(db.proposals, 0);
      expect(find.text('跨行 第二行'), findsOneWidget);
      await tap(t, find.text('查看保存请求'));
      expect(db.proposedOffset, 4);
      expect(db.proposedTitle, '跨行 第二行');
      expect(db.proposedExcerpt, '跨行\n第二行');
      expect(find.text('工作区：甲工作区'), findsOneWidget);
      expect(db.permissions, 0);
      await tap(t, find.byKey(const Key('note-reject')));
      expect(db.cancellations, 1);
      expect(db.permissions, 0);
      expect(find.text('已取消'), findsOneWidget);
      expect(find.text('打开已保存笔记'), findsNothing);
      expect(db.resultReads, isEmpty);
    },
  );
  testWidgets('an unconfirmed write can only be checked, never replayed', (
    t,
  ) async {
    db.loseReceipt = true;
    await open(t, taskPage(NoteState.proposed));
    await tap(t, find.byKey(const Key('note-permit')));
    expect(db.permissions, 1);
    expect(find.byKey(const Key('note-permit')), findsNothing);
    expect(find.text('打开已保存笔记'), findsNothing);
    expect(db.resultReads, isEmpty);
    await tap(t, find.byKey(const Key('note-check')));
    expect(db.checks, 1);
    expect(db.permissions, 1);
    expect(find.text('已完成'), findsOneWidget);
    await tap(t, find.text('打开已保存笔记'));
    expect(find.text('回执里的笔记'), findsOneWidget);
    expect(find.text('片段', findRichText: true), findsOneWidget);
    expect(find.byTooltip('管理内容'), findsNothing);
    expect(db.resultReads, [('a', 'saved')]);
    expect(db.permissions, 1);
    expect(db.checks, 1);
  });

  testWidgets('an edited, missing or out-of-scope result is not shown', (
    t,
  ) async {
    await open(t, taskPage(NoteState.completed));
    db.savedNote = const LibraryItem(
      id: 'saved',
      title: '新标题',
      body: '修改后不能作为原回执展示的笔记',
      kind: LibraryKind.note,
      revision: 2,
    );
    Future<void> assertUnavailable() async {
      await tap(t, find.text('打开已保存笔记'));
      expect(find.textContaining('回执对应的笔记版本不可用'), findsOneWidget);
      expect(find.text('新标题'), findsNothing);
      expect(find.text('回执里的笔记'), findsNothing);
      await t.pageBack();
      await t.pumpAndSettle();
    }

    await assertUnavailable();
    db.savedNote = null;
    await assertUnavailable();
    db.savedNote = _savedNote;
    db.scope = _b;
    await assertUnavailable();
    expect(db.resultReads, List.filled(3, ('a', 'saved')));
    expect(db.permissions, 0);
    expect(db.checks, 0);
  });
}
