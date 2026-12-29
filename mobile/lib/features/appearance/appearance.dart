import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

enum IsleMaterial { minimal, glass }

typedef Appearance = ({IsleMaterial material, ThemeMode mode, bool opaque});
const defaultAppearance = (
  material: IsleMaterial.minimal,
  mode: ThemeMode.system,
  opaque: false,
);

/// UI preferences are local to this installation, not chat data or credentials.
class AppearanceStore {
  const AppearanceStore();
  static const _channel = MethodChannel('com.islemind.rsfl/appearance');

  Future<bool> readHighContrastText() async {
    try {
      return await _channel.invokeMethod<bool>('readHighContrastText') ?? false;
    } on MissingPluginException {
      return false;
    } on PlatformException {
      return false;
    }
  }

  Future<Appearance> read() async {
    final raw = await _channel.invokeMethod<String>('read');
    if (raw == null) return defaultAppearance;
    final parts = raw.split('/');
    if (parts.length != 3 || !{'normal', 'opaque'}.contains(parts[2])) {
      throw const FormatException('Invalid appearance preference');
    }
    return (
      material: IsleMaterial.values.byName(parts[0]),
      mode: ThemeMode.values.byName(parts[1]),
      opaque: parts[2] == 'opaque',
    );
  }

  Future<void> write(Appearance value) => _channel.invokeMethod<void>(
    'write',
    '${value.material.name}/${value.mode.name}/${value.opaque ? 'opaque' : 'normal'}',
  );
}

class AppearanceController extends ChangeNotifier {
  AppearanceController(this._store);
  final AppearanceStore _store;
  Appearance _value = defaultAppearance;
  Appearance get value => _value;
  String? _error;
  String? get error => _error;
  bool _disposed = false;
  int _revision = 0;
  Future<void> _writes = Future<void>.value();

  Future<void> restore() async {
    final version = _revision;
    try {
      final stored = await _store.read();
      if (_disposed || version != _revision || stored == _value) return;
      _value = stored;
    } catch (_) {
      if (_disposed || version != _revision) return;
      _error = '无法读取已保存的外观，暂用默认设置。';
    }
    notifyListeners();
  }

  Future<void> change({IsleMaterial? material, ThemeMode? mode, bool? opaque}) {
    final next = (
      material: material ?? _value.material,
      mode: mode ?? _value.mode,
      opaque: opaque ?? _value.opaque,
    );
    if (_disposed || (next == _value && _error == null)) {
      return Future<void>.value();
    }
    _value = next;
    _error = null;
    final version = ++_revision;
    notifyListeners();
    _writes = _writes.then((_) async {
      if (version != _revision) return;
      try {
        await _store.write(next);
      } catch (_) {
        if (!_disposed && version == _revision) {
          _error = '外观已在本次打开时应用，但未能保存。';
          notifyListeners();
        }
      }
    });
    return _writes;
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

class AppearanceScope extends InheritedNotifier<AppearanceController> {
  const AppearanceScope({
    super.key,
    required AppearanceController controller,
    required super.child,
  }) : super(notifier: controller);

  static AppearanceController? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<AppearanceScope>()?.notifier;
}
