import 'dart:async';
import 'dart:ui' as ui;

import 'package:material_ui/material_ui.dart';

import 'appearance.dart';

/// All ordinary controls continue to use Material's semantic color roles.
ThemeData isleTheme(
  IsleMaterial material,
  Brightness brightness, {
  bool highContrast = false,
}) {
  final colors = ColorScheme.fromSeed(
    seedColor: material == IsleMaterial.minimal
        ? const Color(0xff226e65)
        : const Color(0xff20687c),
    brightness: brightness,
    // The glass palette must also read over the scene's overlapping pigments.
    contrastLevel: highContrast
        ? 1
        : material == IsleMaterial.glass
        ? .5
        : .25,
  );
  return ThemeData(
    colorScheme: colors,
    scaffoldBackgroundColor: material == IsleMaterial.glass
        ? const Color(0x00000000)
        : colors.surface,
  );
}

/// Peak pigment for each layer. Keep overlay text readable even where the
/// two washes and a contour meet, in both palettes.
({Color glow, Color tide, Color contour}) isleSceneInk(ColorScheme colors) {
  final dark = colors.brightness == Brightness.dark;
  return (
    glow: colors.tertiary.withValues(alpha: dark ? .13 : .12),
    tide: colors.primary.withValues(alpha: dark ? .16 : .14),
    contour: colors.primary.withValues(alpha: dark ? .065 : .09),
  );
}

/// One scene behind the navigator. Only deliberate touches move its light,
/// with a short settling animation; there is no continuously ticking backdrop.
class IsleScene extends StatefulWidget {
  const IsleScene({super.key, required this.child, this.preloadedProgram});
  final Widget child;
  // A loaded program also lets host rendering tests exercise the actual lens,
  // independently of the production Android Impeller capability gate.
  final ui.FragmentProgram? preloadedProgram;
  @override
  State<IsleScene> createState() => _IsleSceneState();
}

class _IsleSceneState extends State<IsleScene> {
  final _scene = GlobalKey();
  Alignment _light = const Alignment(-.65, -.75);
  ui.FragmentProgram? _program;
  bool _attempted = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final prefs = AppearanceScope.maybeOf(context)?.value ?? defaultAppearance;
    if (!_attempted &&
        widget.preloadedProgram == null &&
        ui.ImageFilter.isShaderFilterSupported &&
        prefs.material == IsleMaterial.glass &&
        !prefs.opaque &&
        !MediaQuery.highContrastOf(context)) {
      _attempted = true;
      unawaited(_load());
    }
  }

  Future<void> _load() async {
    try {
      final program = await ui.FragmentProgram.fromAsset(
        'shaders/isle_lens.frag',
      );
      if (mounted) setState(() => _program = program);
    } catch (_) {
      // No backbuffer fallback: stay on the opaque semantic materials.
    }
  }

  @override
  Widget build(BuildContext context) {
    final value = AppearanceScope.maybeOf(context)?.value ?? defaultAppearance;
    final colors = Theme.of(context).colorScheme;
    final program =
        value.material == IsleMaterial.glass &&
            !value.opaque &&
            !MediaQuery.highContrastOf(context)
        ? widget.preloadedProgram ?? _program
        : null;
    final motion =
        program != null &&
        !MediaQuery.disableAnimationsOf(context) &&
        !MediaQuery.reduceMotionOf(context) &&
        !MediaQuery.accessibleNavigationOf(context);
    // Keep the navigator at the same element path even when materials change.
    return Listener(
      onPointerDown: !motion
          ? null
          : (event) {
              final size = context.size;
              if (size == null || size.isEmpty) return;
              setState(
                () => _light = Alignment(
                  (event.localPosition.dx / size.width * 2 - 1).clamp(-1, 1),
                  (event.localPosition.dy / size.height * 2 - 1).clamp(-1, 1),
                ),
              );
            },
      child: TweenAnimationBuilder<Alignment>(
        tween: AlignmentTween(
          end: motion ? _light : const Alignment(-.65, -.75),
        ),
        duration: motion ? const Duration(milliseconds: 320) : Duration.zero,
        curve: Curves.easeOutCubic,
        child: widget.child,
        builder: (_, light, child) => _Field(
          scene: _scene,
          program: program,
          light: light,
          child: Stack(
            key: _scene,
            fit: StackFit.expand,
            children: [
              ColoredBox(color: colors.surface),
              const Positioned.fill(
                child: RepaintBoundary(child: _Artwork(lens: false)),
              ),
              child!,
            ],
          ),
        ),
      ),
    );
  }
}

class _Field extends InheritedWidget {
  const _Field({
    required this.scene,
    required this.program,
    required this.light,
    required super.child,
  });
  final GlobalKey scene;
  final ui.FragmentProgram? program;
  final Alignment light;
  static _Field? of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<_Field>();
  @override
  bool updateShouldNotify(_Field old) =>
      old.program != program || old.light != light || old.scene != scene;
}

/// Each rectangle has its own uniforms but neither a framebuffer nor a sampler.
class _Artwork extends StatefulWidget {
  const _Artwork({required this.lens});
  final bool lens;
  @override
  State<_Artwork> createState() => _ArtworkState();
}

class _ArtworkState extends State<_Artwork> {
  final _patch = GlobalKey();
  ui.FragmentProgram? _program;
  ui.FragmentShader? _shader;
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final program = _Field.of(context)?.program;
    if (program != _program) {
      _shader?.dispose();
      _program = program;
      _shader = program?.fragmentShader();
    }
  }

  @override
  void dispose() {
    _shader?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final field = _Field.of(context);
    final shader = _shader;
    return IgnorePointer(
      child: CustomPaint(
        key: _patch,
        painter: field == null || shader == null
            ? null
            : _FieldPainter(
                field.scene,
                _patch,
                field.light,
                Theme.of(context).colorScheme,
                shader,
                widget.lens,
              ),
      ),
    );
  }
}

class _FieldPainter extends CustomPainter {
  const _FieldPainter(
    this.scene,
    this.patch,
    this.light,
    this.colors,
    this.shader,
    this.lens,
  );
  final GlobalKey scene, patch;
  final Alignment light;
  final ColorScheme colors;
  final ui.FragmentShader shader;
  final bool lens;
  @override
  void paint(Canvas canvas, Size size) {
    final world = scene.currentContext?.findRenderObject();
    final box = patch.currentContext?.findRenderObject();
    if (world is! RenderBox ||
        box is! RenderBox ||
        size.isEmpty ||
        world.size.isEmpty) {
      return;
    }
    final transform = box.getTransformTo(world);
    final origin = MatrixUtils.transformPoint(transform, Offset.zero);
    final x =
        MatrixUtils.transformPoint(transform, const Offset(1, 0)) - origin;
    final y =
        MatrixUtils.transformPoint(transform, const Offset(0, 1)) - origin;
    if (!origin.isFinite || !x.isFinite || !y.isFinite) return;
    final ink = isleSceneInk(colors);
    var i = 0;
    void f(double value) => shader.setFloat(i++, value);
    void pair(double a, double b) {
      f(a);
      f(b);
    }

    void color(Color c) {
      f(c.r);
      f(c.g);
      f(c.b);
      f(c.a);
    }

    pair(world.size.width, world.size.height);
    pair(size.width, size.height);
    pair(origin.dx, origin.dy);
    pair(x.dx, x.dy);
    pair(y.dx, y.dy);
    pair(light.x, light.y);
    color(colors.surface);
    color(ink.glow);
    color(ink.tide);
    color(ink.contour);
    f(lens ? 1 : 0);
    canvas.drawRect(Offset.zero & size, Paint()..shader = shader);
  }

  @override
  bool shouldRepaint(_FieldPainter old) =>
      old.light != light ||
      old.colors != colors ||
      old.shader != shader ||
      old.scene != scene ||
      old.patch != patch ||
      old.lens != lens;
}

/// Chrome is composited on top of isolated refracted artwork. The same child
/// element stays mounted across program load, accessibility and theme changes.
class IsleSurface extends StatelessWidget {
  const IsleSurface({super.key, required this.child});
  final Widget child;
  @override
  Widget build(BuildContext context) {
    final prefs = AppearanceScope.maybeOf(context)?.value ?? defaultAppearance;
    final colors = Theme.of(context).colorScheme;
    final glass = _Field.of(context)?.program != null;
    final dark = colors.brightness == Brightness.dark;
    return Stack(
      fit: StackFit.passthrough,
      children: [
        Positioned.fill(
          child: glass
              ? const _Artwork(lens: true)
              : ColoredBox(
                  color: prefs.material == IsleMaterial.glass
                      ? colors.surfaceContainerHigh
                      : colors.surface,
                ),
        ),
        DecoratedBox(
          decoration: !glass
              ? const BoxDecoration()
              : BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topLeft,
                    end: Alignment.bottomRight,
                    colors: [
                      colors.surface.withValues(alpha: dark ? .72 : .75),
                      colors.surfaceContainerHigh.withValues(
                        alpha: dark ? .52 : .54,
                      ),
                    ],
                  ),
                  border: Border(
                    top: BorderSide(
                      color: colors.onSurface.withValues(
                        alpha: dark ? .28 : .14,
                      ),
                    ),
                  ),
                ),
          child: child,
        ),
      ],
    );
  }
}
