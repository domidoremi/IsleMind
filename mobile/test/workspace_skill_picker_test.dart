import 'package:flutter/services.dart';
import 'package:flutter_rust_bridge/flutter_rust_bridge.dart'
    show AnyhowException;
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/features/library/workspace_skill_picker.dart';
import 'package:rsfl/src/rust/api/agent_workspace.dart';
import 'package:rsfl/src/rust/frb_generated.dart';

class _Api extends Fake implements RustLibApi {
  WorkspaceSkill? saved;
  Object? previewError;
  int previews = 0, saves = 0;
  final instructions = '潮' * 1300;

  @override
  Future<List<WorkspaceSkill>> crateApiAgentWorkspaceListWorkspaceSkills({
    required String workspaceId,
  }) async {
    expect(workspaceId, 'fixture');
    return [?saved];
  }

  @override
  Future<LegacyWorkspaceSkillDraft>
  crateApiAgentWorkspacePreviewLegacyWorkspaceSkillJson({
    required List<int> bytes,
  }) async {
    previews++;
    expect(bytes, [42]);
    if (previewError case final error?) throw error;
    return LegacyWorkspaceSkillDraft(name: '潮汐摘要', instructions: instructions);
  }

  @override
  Future<WorkspaceSkill> crateApiAgentWorkspaceSaveWorkspaceSkill({
    required String workspaceId,
    WorkspaceSkill? original,
    required String name,
    required String instructions,
  }) async {
    expect((workspaceId, original), ('fixture', null));
    saves++;
    return saved = WorkspaceSkill(
      id: 'new-local-skill',
      revision: 1,
      name: name,
      instructions: instructions,
    );
  }
}

void main() {
  const files = MethodChannel('com.islemind.rsfl/backup-files');
  final api = _Api();
  Uint8List? chosen;
  SkillChoice? selection;

  setUpAll(() => RustLib.initMock(api: api));
  setUp(() {
    api.saved = null;
    api.previewError = null;
    api.previews = 0;
    api.saves = 0;
    selection = null;
    chosen = Uint8List.fromList([42]);
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(files, (call) async {
          expect(call.method, 'openSkillDefinition');
          return chosen;
        });
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(files, null);
  });
  tearDownAll(RustLib.dispose);

  Future<void> open(WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Builder(
          builder: (context) => Scaffold(
            body: TextButton(
              onPressed: () async =>
                  selection = await Navigator.push<SkillChoice>(
                    context,
                    MaterialPageRoute(
                      builder: (_) =>
                          const WorkspaceSkillPicker(workspaceId: 'fixture'),
                    ),
                  ),
              child: const Text('回答技能列表'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('回答技能列表'));
    await tester.pumpAndSettle();
  }

  Future<void> importSkill(WidgetTester tester) async {
    await tester.tap(find.byTooltip('导入旧版回答技能'));
    await tester.pumpAndSettle();
  }

  testWidgets('cancelled picker and cancelled preview write nothing', (
    tester,
  ) async {
    await open(tester);
    chosen = null;
    await importSkill(tester);
    expect(api.previews, 0);
    expect(find.text('预览导入回答技能'), findsNothing);
    chosen = Uint8List.fromList([42]);
    await importSkill(tester);
    expect(api.previews, 1);
    expect(find.text('预览导入回答技能'), findsOneWidget);
    await tester.pageBack();
    await tester.pumpAndSettle();
    expect((api.saves, selection), (0, null));
    expect(find.text('还没有回答技能'), findsOneWidget);
  });

  testWidgets('keeps full text for review; save does not select', (
    tester,
  ) async {
    await open(tester);
    await importSkill(tester);
    final prompt = find.byType(TextField).last;
    expect(tester.widget<TextField>(prompt).controller!.text, api.instructions);
    final save = find.widgetWithText(FilledButton, '保存技能');
    await tester.ensureVisible(save);
    expect(tester.widget<FilledButton>(save).onPressed, isNull);
    await tester.enterText(prompt, '先列结论，再列出处。');
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await tester.pumpAndSettle();
    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.pumpAndSettle();
    expect(api.saves, 1);
    expect(api.saved?.instructions, '先列结论，再列出处。');
    expect(selection, isNull);
    await tester.tap(find.text('潮汐摘要'));
    await tester.pumpAndSettle();
    expect(selection?.skill?.id, 'new-local-skill');
  });

  testWidgets(
    'workflow definition shows a specific error and cannot be saved',
    (tester) async {
      api.previewError = AnyhowException('skill_import_workflow');
      await open(tester);
      await importSkill(tester);
      expect(find.text('此文件包含工作流，不能导入为回答技能。'), findsOneWidget);
      expect(find.text('预览导入回答技能'), findsNothing);
      expect(api.saves, 0);
    },
  );
}
