import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/features/chat/reply_content.dart';

const _style = TextStyle(fontSize: 16, height: 1.5);

Future<void> _show(
  WidgetTester tester,
  String reply, {
  double width = 480,
  double scale = 1,
}) => tester.pumpWidget(
  MaterialApp(
    home: Scaffold(
      body: MediaQuery(
        data: MediaQueryData(textScaler: TextScaler.linear(scale)),
        child: Align(
          alignment: Alignment.topLeft,
          child: SizedBox(
            width: width,
            child: SingleChildScrollView(
              child: ReplyContent(text: reply, style: _style),
            ),
          ),
        ),
      ),
    ),
  ),
);

void main() {
  testWidgets('ordinary, unsupported and unclosed replies stay literal', (
    tester,
  ) async {
    for (final reply in [
      '  保留 *字号*、<b>HTML</b> 和 [链接](https://example.invalid/)。\n\n',
      '行内 ```js``` 保留',
      '```js\nnot closed\n~~~',
      '```js {title="demo"}\n原文\n```',
      '    ```js\n    缩进文本\n    ```',
    ]) {
      await _show(tester, reply);
      final text = tester.widget<SelectableText>(find.byType(SelectableText));
      expect(text.data, reply);
      expect(text.style, _style);
      expect(find.text('复制代码'), findsNothing);
    }
  });

  testWidgets(
    'only the chosen complete block is copied, with original whitespace',
    (tester) async {
      final writes = <String>[];
      final messenger = tester.binding.defaultBinaryMessenger;
      messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
        if (call.method == 'Clipboard.setData') {
          writes.add((call.arguments as Map)['text'] as String);
        }
        return null;
      });
      addTearDown(
        () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
      );
      const code = '  <b>literal</b>  \r\n```\r\n\treturn;\r\n';
      const other = '[链接](https://example.invalid/)';
      const reply =
          '正文  \r\n````c++\r\n$code\r\n`````\r\n'
          '~~~\n$other\n~~~\n剩下的开标记保持不变：\n```py\n  x';
      await _show(tester, reply);
      expect(
        tester
            .widgetList<SelectableText>(find.byType(SelectableText))
            .map((w) => w.data),
        ['正文  ', code, other, '剩下的开标记保持不变：\n```py\n  x'],
      );
      expect(find.text('c++'), findsOneWidget);
      expect(find.text('代码'), findsOneWidget);
      final copy = find.widgetWithText(TextButton, '复制代码');
      expect(copy, findsNWidgets(2));
      expect(writes, isEmpty);
      await tester.tap(copy.last);
      await tester.pump();
      expect(writes, [other]);
      await tester.tap(copy.first);
      await tester.pump();
      expect(writes, [other, code]);
    },
  );

  testWidgets('many tiny fences fall back without losing any original text', (
    tester,
  ) async {
    final original = '```txt\nkeep me\n```\n' * 1000;
    await _show(tester, original);
    expect(
      tester.widget<SelectableText>(find.byType(SelectableText)).data,
      original,
    );
    expect(find.text('复制代码'), findsNothing);
  });

  testWidgets('long labels and code remain usable at 200% on a narrow screen', (
    tester,
  ) async {
    final code = 'x' * 96;
    await _show(
      tester,
      '~~~averylonglanguagelabel\n$code\n~~~',
      width: 180,
      scale: 2,
    );
    final body = find.byType(SelectableText);
    expect(tester.widget<SelectableText>(body).data, code);
    expect(tester.widget<SelectableText>(body).style?.fontFamily, 'monospace');
    expect(tester.getSize(body).width, lessThanOrEqualTo(180));
    expect(
      find.widgetWithText(TextButton, '复制代码').hitTestable(),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
  });
}
