import 'package:flutter_rust_bridge/flutter_rust_bridge.dart'
    show AnyhowException;

/// FRB formats anyhow errors with Debug; some builds append a native
/// backtrace. Only a short first-line code is eligible for UI translation.
String? rustErrorCode(Object error) {
  if (error is! AnyhowException) return null;
  final message = error.message;
  final end = message.indexOf('\n');
  final code = (end < 0 ? message : message.substring(0, end)).trimRight();
  return RegExp(r'^[a-z][a-z0-9_]{0,39}$').hasMatch(code) ? code : null;
}
