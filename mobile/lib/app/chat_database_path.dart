import 'package:flutter/services.dart';

Future<String> applicationChatDatabasePath() async {
  const storage = MethodChannel('com.islemind.rsfl/storage');
  final path = await storage.invokeMethod<String>('chatDatabasePath');
  if (path == null || path.isEmpty) {
    throw StateError('Private chat storage is unavailable');
  }
  return path;
}
