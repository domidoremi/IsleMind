import 'dart:convert';

import 'package:flutter/services.dart';

/// The system picker is the only path to an external backup. Cancellation is
/// a normal outcome, distinct from an unconfirmed write to a document provider.
class BackupFiles {
  const BackupFiles();
  static const _channel = MethodChannel('com.islemind.rsfl/backup-files');

  Future<Uint8List?> open() => _channel.invokeMethod<Uint8List>('openBackup');

  Future<Uint8List?> openAgentDefinition() =>
      _channel.invokeMethod<Uint8List>('openAgentDefinition');

  Future<Uint8List?> openSkillDefinition() =>
      _channel.invokeMethod<Uint8List>('openSkillDefinition');

  /// A cancelled picker never creates a library document. Reject malformed
  /// UTF-8 rather than saving silent replacement characters into the source.
  Future<String?> openText() async {
    final bytes = await _channel.invokeMethod<Uint8List>('openText');
    return bytes == null ? null : utf8.decode(bytes);
  }

  Future<bool> save(Uint8List bytes) async =>
      await _channel.invokeMethod<bool>('saveBackup', bytes) ?? false;

  Future<bool> saveDocumentBackup(Uint8List bytes) async =>
      await _channel.invokeMethod<bool>('saveDocumentBackup', bytes) ?? false;

  Future<bool> saveText(String body) async =>
      await _channel.invokeMethod<bool>('saveText', utf8.encode(body)) ?? false;
}
