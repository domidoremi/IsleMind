import 'dart:async';
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:flutter/rendering.dart' show RenderRepaintBoundary;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rsfl/features/appearance/appearance.dart';
import 'package:rsfl/features/appearance/appearance_page.dart';
import 'package:rsfl/features/appearance/isle_surface.dart';
import 'package:rsfl/main.dart';

class _Store extends AppearanceStore {
  Appearance stored = defaultAppearance;
  Completer<Appearance>? reading;
  Completer<void>? writing;
  bool fail = false;

  @override
  Future<Appearance> read() async =>
      reading == null ? stored : await reading!.future;

  @override
  Future<void> write(Appearance value) async {
    if (writing case final Completer<void> pending) await pending.future;
    if (fail) throw StateError('synthetic failure');
    stored = value;
  }
}

Widget _reader(AppearanceController c) => AppearanceScope(
  controller: c,
  child: ListenableBuilder(
    listenable: c,
    builder: (_, _) => MaterialApp(
      theme: isleTheme(c.value.material, Brightness.light),
      darkTheme: isleTheme(c.value.material, Brightness.dark),
      themeMode: c.value.mode,
      builder: (_, child) => IsleScene(child: child!),
      home: Builder(
        builder: (context) => Scaffold(
          body: SafeArea(
            child: Column(
              children: [
                TextButton(
                  onPressed: () => openAppearance(context),
                  child: const Text('打开外观'),
                ),
                const IsleSurface(child: TextField(key: Key('draft'))),
              ],
            ),
          ),
        ),
      ),
    ),
  ),
);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  void expectOpaque(WidgetTester tester) {
    final surface = find.byType(IsleSurface);
    final fill = Theme.of(tester.element(surface))
        .colorScheme
        .surfaceContainerHigh;
    expect(
      find.descendant(
        of: surface,
        matching: find.byWidgetPredicate(
          (w) => w is ColoredBox && w.color == fill,
        ),
      ),
      findsWidgets,
    );
  }

  testWidgets('legacy Android high contrast updates the scene on resume', (
    tester,
  ) async {
    const channel = MethodChannel('com.islemind.rsfl/appearance');
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    final database = Completer<String>();
    var highContrastText = false;
    messenger.setMockMethodCallHandler(channel, (call) async {
      return switch (call.method) {
        'read' => 'glass/dark/normal',
        'readHighContrastText' => highContrastText,
        _ => throw StateError('Unexpected appearance call: ${call.method}'),
      };
    });
    addTearDown(() => messenger.setMockMethodCallHandler(channel, null));

    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pumpWidget(IsleMindApp(databasePath: () => database.future));
    await tester.pump();
    final scene = tester.element(find.byType(IsleScene));
    expect(MediaQuery.highContrastOf(scene), isFalse);

    for (final enabled in [true, false]) {
      highContrastText = enabled;
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      await tester.pump();
      expect(tester.element(find.byType(IsleScene)), same(scene));
      expect(MediaQuery.highContrastOf(scene), enabled);
      expect(
        Theme.of(scene).colorScheme,
        isleTheme(
          IsleMaterial.glass,
          Brightness.dark,
          highContrast: enabled,
        ).colorScheme,
      );
    }
  });

  testWidgets(
    'glass pixels are independent of remote chrome and the chat underneath each panel',
    (tester) async {
      final program = await tester.runAsync(
        () => ui.FragmentProgram.fromAsset('shaders/isle_lens.frag'),
      );
      expect(program, isNotNull);
      final prefs = AppearanceController(_Store());
      addTearDown(prefs.dispose);
      await prefs.change(material: IsleMaterial.glass);
      final capture = GlobalKey();
      const red = Color(0xffff0000),
          green = Color(0xff00ff00),
          blue = Color(0xff0000ff);
      Widget bar(Color mark) => IsleSurface(
        child: SizedBox(
          height: 32,
          child: Align(
            alignment: Alignment.centerLeft,
            child: SizedBox(
              width: 12,
              height: 12,
              child: ColoredBox(color: mark),
            ),
          ),
        ),
      );
      Future<Uint8List> image(Color header, Color footer, Color under) async {
        await tester.pumpWidget(
          AppearanceScope(
            controller: prefs,
            child: MaterialApp(
              theme: isleTheme(IsleMaterial.glass, Brightness.dark),
              home: Center(
                child: SizedBox(
                  width: 120,
                  height: 140,
                  child: RepaintBoundary(
                    key: capture,
                    child: IsleScene(
                      preloadedProgram: program,
                      child: Stack(
                        fit: StackFit.expand,
                        children: [
                          // Stands in for any previously painted content, even directly under the dock.
                          ColoredBox(color: under),
                          Align(
                            alignment: Alignment.topCenter,
                            child: bar(header),
                          ),
                          Align(
                            alignment: Alignment.bottomCenter,
                            child: bar(footer),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
        await tester.pump();
        final boundary =
            capture.currentContext!.findRenderObject()!
                as RenderRepaintBoundary;
        final bytes = await tester.runAsync(() async {
          final frame = await boundary.toImage();
          try {
            return (await frame.toByteData(format: ui.ImageByteFormat.rawRgba))!
                .buffer
                .asUint8List();
          } finally {
            frame.dispose();
          }
        });
        return bytes!;
      }

      final baseline = await image(red, green, blue);
      final changed = await image(blue, red, green);
      Uint8List row(Uint8List frame, int y, [int left = 0]) =>
          Uint8List.sublistView(frame, (y * 120 + left) * 4, (y + 1) * 120 * 4);
      // First prove our brightly coloured sentinel actually changed at each location.
      for (final y in [16, 70, 124]) {
        expect(
          row(changed, y).take(4),
          isNot(orderedEquals(row(baseline, y).take(4))),
        );
      }
      // Every other panel pixel must be identical even though every pixel *behind*
      // it and the foreground labels of both chrome panels have changed.
      for (final y in [
        ...List.generate(32, (i) => i),
        ...List.generate(32, (i) => i + 108),
      ]) {
        expect(
          row(changed, y, 12),
          orderedEquals(row(baseline, y, 12)),
          reason: 'panel row $y',
        );
      }
      // A disabled/opaque fallback must not silently pass the isolation test.
      expect(row(baseline, 1, 25), isNot(orderedEquals(row(baseline, 10, 25))));
      expect(
        row(baseline, 10, 25),
        isNot(orderedEquals(row(baseline, 118, 25))),
      );
      expect(find.byType(BackdropFilter), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'the lens displaces a decorative contour at its rim and preserves it in the flat interior',
    (tester) async {
      await tester.runAsync(() async {
        final program = await ui.FragmentProgram.fromAsset(
          'shaders/isle_lens.frag',
        );
        Future<Uint8List> field(double lens) async {
          final shader = program.fragmentShader();
          final uniforms = <double>[
            200,
            200,
            32,
            32,
            133,
            107.5,
            1,
            0,
            0,
            1,
            0,
            0, // Scene, patch, transform, light.
            0,
            0,
            0,
            1,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            1,
            0,
            0,
            1,
            lens, // Pure red contour on black.
          ];
          for (var i = 0; i < uniforms.length; i++) {
            shader.setFloat(i, uniforms[i]);
          }
          final recorder = ui.PictureRecorder();
          Canvas(recorder).drawRect(
            const Rect.fromLTWH(0, 0, 32, 32),
            Paint()..shader = shader,
          );
          final picture = recorder.endRecording();
          final image = await picture.toImage(32, 32);
          try {
            return (await image.toByteData(format: ui.ImageByteFormat.rawRgba))!
                .buffer
                .asUint8List();
          } finally {
            image.dispose();
            picture.dispose();
            shader.dispose();
          }
        }

        final direct = await field(0), glass = await field(1);
        // Red minus green excludes the neutral white glint. A highlight-only
        // overlay (or uniform dimming) cannot move a red line into this pixel.
        int red(Uint8List frame, int x) {
          final i = (14 * 32 + x) * 4;
          return frame[i] - frame[i + 1];
        }

        expect(red(direct, 2), lessThan(8));
        expect(red(glass, 2), greaterThan(100));
        expect(red(direct, 16), greaterThan(100));
        expect(red(glass, 16), red(direct, 16));
      });
    },
  );

  testWidgets(
    'system contrast keeps the glass controls usable on a narrow large-type screen',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(320, 640);
      final platform = tester.platformDispatcher;
      platform.accessibilityFeaturesTestValue = const FakeAccessibilityFeatures(
        highContrast: true,
        disableAnimations: true,
      );
      platform.textScaleFactorTestValue = 2;
      addTearDown(tester.view.reset);
      addTearDown(platform.clearAccessibilityFeaturesTestValue);
      addTearDown(platform.clearTextScaleFactorTestValue);
      final store = _Store();
      final c = AppearanceController(store);
      addTearDown(c.dispose);
      await c.change(material: IsleMaterial.glass);
      await tester.pumpWidget(_reader(c));
      await tester.tap(find.text('打开外观'));
      await tester.pumpAndSettle();
      final fallback = find.text('系统高对比度已开启，正在使用不透明材质。');
      await tester.ensureVisible(fallback);
      expect(fallback.hitTestable(), findsOneWidget);
      await tester.scrollUntilVisible(find.text('深色'), 200);
      await tester.tap(find.text('深色'));
      await tester.pumpAndSettle();
      await tester.pageBack();
      await tester.pumpAndSettle();
      expect(store.stored.opaque, isFalse);
      expect(store.stored.mode, ThemeMode.dark);
      expectOpaque(tester);
      expect(tester.takeException(), isNull);
    },
  );

  test(
    'a late read cannot overwrite a choice and writes finish in order',
    () async {
      final store = _Store()
        ..reading = Completer<Appearance>()
        ..writing = Completer<void>();
      final c = AppearanceController(store);
      addTearDown(c.dispose);
      final loading = c.restore();
      final first = c.change(material: IsleMaterial.glass);
      await Future<void>.delayed(Duration.zero);
      final latest = c.change(mode: ThemeMode.dark, opaque: true);
      store.reading!.complete(defaultAppearance);
      store.writing!.complete();
      await Future.wait([loading, first, latest]);
      expect(c.value, (
        material: IsleMaterial.glass,
        mode: ThemeMode.dark,
        opaque: true,
      ));
      expect(store.stored, c.value);
    },
  );

  test(
    'a failed save leaves the current view usable and can be retried',
    () async {
      final store = _Store()..fail = true;
      final c = AppearanceController(store);
      addTearDown(c.dispose);
      await c.change(mode: ThemeMode.light);
      expect(c.value.mode, ThemeMode.light);
      expect(c.error, contains('未能保存'));
      expect(store.stored, defaultAppearance);
      store.fail = false;
      await c.change();
      expect(c.error, isNull);
      expect(store.stored, c.value);
    },
  );

  test(
    'installed preference format round trips without accessing a device',
    () async {
      const channel = MethodChannel('com.islemind.rsfl/appearance');
      final messenger =
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
      String? saved;
      messenger.setMockMethodCallHandler(channel, (call) async {
        if (call.method == 'read') return saved;
        saved = call.arguments as String;
        return null;
      });
      addTearDown(() => messenger.setMockMethodCallHandler(channel, null));
      const store = AppearanceStore();
      expect(await store.read(), defaultAppearance);
      const value = (
        material: IsleMaterial.glass,
        mode: ThemeMode.dark,
        opaque: true,
      );
      await store.write(value);
      expect(saved, 'glass/dark/opaque');
      expect(await store.read(), value);
      saved = 'glass/dark/bad';
      await expectLater(store.read(), throwsFormatException);
    },
  );

  testWidgets(
    'changing material and brightness preserves the reader and editor',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(320, 640);
      addTearDown(tester.view.reset);
      final store = _Store();
      final c = AppearanceController(store);
      addTearDown(c.dispose);
      await tester.pumpWidget(_reader(c));
      final draft = find.byKey(const Key('draft'));
      await tester.enterText(draft, '保留我的输入');
      final editor = tester
          .widget<EditableText>(find.byType(EditableText))
          .controller;
      await tester.tap(find.text('打开外观'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('液态玻璃'));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('减少透明效果'));
      await tester.tap(find.text('减少透明效果'));
      await tester.ensureVisible(find.text('深色'));
      await tester.tap(find.text('深色'));
      await tester.pumpAndSettle();
      expect(store.stored, (
        material: IsleMaterial.glass,
        mode: ThemeMode.dark,
        opaque: true,
      ));
      await tester.pageBack();
      await tester.pumpAndSettle();
      expect(Theme.of(tester.element(draft)).brightness, Brightness.dark);
      expect(
        tester.widget<EditableText>(find.byType(EditableText)).controller,
        same(editor),
      );
      expect(editor.text, '保留我的输入');
      expectOpaque(tester);
      final reopened = AppearanceController(store);
      addTearDown(reopened.dispose);
      await reopened.restore();
      expect(reopened.value, c.value);
      expect(tester.takeException(), isNull);
    },
  );

  test(
    'semantic reading text remains legible on the most saturated scene colors',
    () {
      double contrast(Color a, Color b) {
        final x = a.computeLuminance(), y = b.computeLuminance();
        return (math.max(x, y) + .05) / (math.min(x, y) + .05);
      }

      for (final mode in Brightness.values) {
        final colors = isleTheme(IsleMaterial.glass, mode).colorScheme;
        final ink = isleSceneInk(colors);
        final tinted = Color.alphaBlend(
          ink.tide,
          Color.alphaBlend(ink.glow, colors.surface),
        );
        final contour = Color.alphaBlend(ink.contour, tinted);
        for (final (background, bg) in [
          ('surface', colors.surface),
          ('panel', colors.surfaceContainerHigh),
          ('tint', tinted),
          ('contour', contour),
        ]) {
          for (final (role, fg) in [
            ('body', colors.onSurface),
            ('secondary', colors.onSurfaceVariant),
            ('action', colors.primary),
          ]) {
            expect(
              contrast(fg, bg),
              greaterThanOrEqualTo(4.5),
              reason: '${mode.name} $role on $background',
            );
          }
        }
      }
    },
  );
}
