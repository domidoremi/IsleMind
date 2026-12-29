import 'dart:ui' as ui;

import 'package:material_ui/material_ui.dart';

import 'appearance.dart';

Future<void> openAppearance(BuildContext context) => Navigator.of(
  context,
).push<void>(MaterialPageRoute<void>(builder: (_) => const AppearancePage()));

class AppearancePage extends StatelessWidget {
  const AppearancePage({super.key});

  @override
  Widget build(BuildContext context) {
    final controller = AppearanceScope.maybeOf(context)!;
    final value = controller.value;
    final titleStyle = Theme.of(context).textTheme.titleMedium;
    Widget heading(String label) => Padding(
      padding: const EdgeInsets.fromLTRB(16, 20, 16, 4),
      child: Semantics(header: true, child: Text(label, style: titleStyle)),
    );
    return Scaffold(
      appBar: AppBar(title: const Text('外观')),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.fromLTRB(8, 0, 8, 24),
          children: [
            heading('界面材质'),
            RadioGroup<IsleMaterial>(
              groupValue: value.material,
              onChanged: (selected) {
                if (selected != null) controller.change(material: selected);
              },
              child: const Column(
                children: [
                  RadioListTile(
                    value: IsleMaterial.minimal,
                    title: Text('极简'),
                    subtitle: Text('纯色背景，专注阅读。'),
                  ),
                  RadioListTile(
                    value: IsleMaterial.glass,
                    title: Text('液态玻璃'),
                    subtitle: Text('输入区与页眉折射背景光色。'),
                  ),
                ],
              ),
            ),
            if (value.material == IsleMaterial.glass)
              SwitchListTile(
                title: const Text('减少透明效果'),
                value: value.opaque,
                subtitle: Text(
                  MediaQuery.highContrastOf(context)
                      ? '系统高对比度已开启，正在使用不透明材质。'
                      : !ui.ImageFilter.isShaderFilterSupported
                      ? '此渲染环境不支持折射，使用不透明材质。'
                      : '不使用背景折射，保持边缘和文字清晰。',
                ),
                onChanged: (opaque) => controller.change(opaque: opaque),
              ),
            const Divider(),
            heading('明暗模式'),
            RadioGroup<ThemeMode>(
              groupValue: value.mode,
              onChanged: (selected) {
                if (selected != null) controller.change(mode: selected);
              },
              child: const Column(
                children: [
                  RadioListTile(value: ThemeMode.system, title: Text('跟随系统')),
                  RadioListTile(value: ThemeMode.light, title: Text('浅色')),
                  RadioListTile(value: ThemeMode.dark, title: Text('深色')),
                ],
              ),
            ),
            if (controller.error case final String message)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Semantics(liveRegion: true, child: Text(message)),
                    TextButton(
                      onPressed: () => controller.change(),
                      child: const Text('保存当前外观'),
                    ),
                  ],
                ),
              ),
          ],
        ),
      ),
    );
  }
}
