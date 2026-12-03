import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/features/library/library_actions.dart';
import 'package:rsfl/features/library/library_editor.dart';
import 'package:rsfl/features/library/library_source_page.dart';

class _Library extends Fake implements LibraryActions {
  _Library({String body = '原文'})
    : original = LibraryItem(
        id: 'd',
        title: '原题',
        body: body,
        kind: LibraryKind.document,
        revision: 4,
      );
  final LibraryItem original;
  final writes = <(int?, String, String)>[];

  @override
  Future<LibraryItem> read(String scope, String id) async => original;
  @override
  Future<LibraryItem> save(
    String scope,
    LibraryItem? item,
    LibraryKind kind,
    String title,
    String body,
  ) async {
    writes.add((item?.revision, title, body));
    return LibraryItem(
      id: 'd',
      title: title,
      body: body,
      kind: kind,
      revision: 5,
    );
  }
}

void main() {
  Future<void> openEditor(
    WidgetTester t,
    _Library store, {
    bool existing = true,
  }) async {
    await t.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (ctx) => Scaffold(
            body: TextButton(
              onPressed: () => Navigator.push<LibraryItem>(
                ctx,
                MaterialPageRoute(
                  builder: (_) => LibraryEditor(
                    actions: store,
                    scope: 'ws',
                    kind: LibraryKind.document,
                    original: existing ? store.original : null,
                    initialBody: '文件原文',
                  ),
                ),
              ),
              child: const Text('打开编辑器'),
            ),
          ),
        ),
      ),
    );
    await t.tap(find.text('打开编辑器'));
    await t.pumpAndSettle();
  }

  Future<void> back(WidgetTester t) async {
    await t.binding.handlePopRoute();
    await t.pumpAndSettle();
  }

  testWidgets(
    'back preserves a changed imported draft unless discard is explicit',
    (t) async {
      final db = _Library();
      await openEditor(t, db, existing: false);
      final body = find.byKey(const Key('library-edit-body'));
      await t.enterText(body, '导入后补写的内容');
      await t.pump();
      await back(t);
      expect(find.text('放弃未保存的更改？'), findsOneWidget);
      await t.tap(find.text('继续编辑'));
      await t.pumpAndSettle();
      expect(t.widget<TextField>(body).controller!.text, '导入后补写的内容');
      await t.tap(find.byType(BackButton));
      await t.pumpAndSettle();
      await t.tap(find.text('放弃更改'));
      await t.pumpAndSettle();
      expect(find.text('打开编辑器'), findsOneWidget);
      expect(db.writes, isEmpty);
    },
  );

  testWidgets(
    'reverting an edit leaves normally and explicit save writes once to the original revision',
    (t) async {
      final db = _Library();
      await openEditor(t, db);
      final title = find.byKey(const Key('library-edit-title'));
      await t.enterText(title, '暂改');
      await t.enterText(title, '原题');
      await t.pump();
      await back(t);
      expect(find.text('打开编辑器'), findsOneWidget);
      expect(db.writes, isEmpty);
      await t.tap(find.text('打开编辑器'));
      await t.pumpAndSettle();
      await t.enterText(title, '保存的标题');
      await t.pump();
      await back(t);
      await t.tap(find.text('继续编辑'));
      await t.pumpAndSettle();
      await t.tap(find.byKey(const Key('library-save')));
      await t.pumpAndSettle();
      expect(find.text('打开编辑器'), findsOneWidget);
      expect(db.writes, [(4, '保存的标题', '原文')]);
    },
  );

  for (final (size, allowed) in [(4000, true), (4001, false)]) {
    testWidgets(
      'manual selection of $size astral Unicode characters respects the native limit',
      (t) async {
        final db = _Library(body: '🌊' * size);
        await t.pumpWidget(
          MaterialApp(
            home: LibrarySourcePage(
              workspaceId: 'ws',
              itemId: 'd',
              readOnly: false,
              actions: db,
            ),
          ),
        );
        await t.pumpAndSettle();
        t
            .state<SelectableRegionState>(find.byType(SelectableRegion))
            .selectAll();
        await t.pump();
        await t.tap(find.byKey(const Key('library-propose')));
        await t.pumpAndSettle();
        expect(find.text('查看保存请求'), allowed ? findsOneWidget : findsNothing);
        if (!allowed) expect(find.textContaining('最多 4,000'), findsOneWidget);
      },
    );
  }
}
