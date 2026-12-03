import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:rsfl/app/chat_database_path.dart';
import 'package:rsfl/features/appearance/appearance.dart';
import 'package:rsfl/features/appearance/isle_surface.dart';
import 'package:rsfl/features/chat/chat_page.dart';

void main() => runApp(const IsleMindApp());

class IsleMindApp extends StatefulWidget {
  const IsleMindApp({
    super.key,
    this.databasePath,
    this.appearanceStore = const AppearanceStore(),
  });

  final Future<String> Function()? databasePath;
  final AppearanceStore appearanceStore;

  @override
  State<IsleMindApp> createState() => _IsleMindAppState();
}

class _IsleMindAppState extends State<IsleMindApp> {
  late final AppearanceController _appearance;
  late final AppLifecycleListener _lifecycle;
  bool _highContrastText = false;

  @override
  void initState() {
    super.initState();
    _appearance = AppearanceController(widget.appearanceStore);
    _lifecycle = AppLifecycleListener(onResume: _refreshHighContrastText);
    unawaited(_refreshHighContrastText());
    unawaited(_appearance.restore());
  }

  Future<void> _refreshHighContrastText() async {
    final enabled = await widget.appearanceStore.readHighContrastText();
    if (mounted && enabled != _highContrastText) {
      setState(() => _highContrastText = enabled);
    }
  }

  @override
  void dispose() {
    _lifecycle.dispose();
    _appearance.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final contrast =
        (MediaQuery.maybeHighContrastOf(context) ?? false) || _highContrastText;
    return AppearanceScope(
      controller: _appearance,
      child: ListenableBuilder(
        listenable: _appearance,
        child: ChatPage(
          databasePath: widget.databasePath ?? applicationChatDatabasePath,
        ),
        builder: (_, home) => MaterialApp(
          title: 'IsleMind',
          debugShowCheckedModeBanner: false,
          locale: const Locale('zh', 'CN'),
          supportedLocales: const [Locale('zh', 'CN')],
          localizationsDelegates: GlobalMaterialLocalizations.delegates,
          theme: isleTheme(
            _appearance.value.material,
            Brightness.light,
            highContrast: contrast,
          ),
          darkTheme: isleTheme(
            _appearance.value.material,
            Brightness.dark,
            highContrast: contrast,
          ),
          themeMode: _appearance.value.mode,
          themeAnimationDuration: Duration.zero,
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(context).copyWith(highContrast: contrast),
            child: IsleScene(child: child!),
          ),
          home: home,
        ),
      ),
    );
  }
}
