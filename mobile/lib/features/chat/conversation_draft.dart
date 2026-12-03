import 'dart:async';

import 'package:flutter_rust_bridge/flutter_rust_bridge.dart';
import 'package:rsfl/src/rust/api/chat.dart' as native;

class DraftWriteFailure implements Exception {
  const DraftWriteFailure({this.tooLarge = false});
  final bool tooLarge;
  String get message => tooLarge
      ? '草稿超过 256 KiB 保存上限，仍保留在输入框。请缩短后再保存。'
      : '草稿未能保存，仍保留在输入框。请检查存储空间后重试。';
}

/// Only the selected draft lives in Dart. The controller stops edits and
/// flushes it before selecting another conversation in SQLite.
class ConversationDraft {
  ConversationDraft(this.onSaveStatus);
  final void Function(DraftWriteFailure? failure) onSaveStatus;
  String? _id;
  String _text = '';
  int _revision = 0;
  int _saved = 0;
  String get text => _text;
  int get revision => _revision;
  // Rust has one process-wide chat store. A remounted page must wait for
  // the outgoing editor's final write before opening its persisted snapshot.
  static Future<void>? _tail;
  int _pending = 0;
  bool _checkpointQueued = false;
  Timer? _timer;

  void restore(String id, String value) {
    _timer?.cancel();
    _id = id;
    _text = value;
    _saved = ++_revision;
  }

  void edit(String id, String value) {
    if (_id != id || value == _text) return;
    _text = value;
    _revision++;
    // A long, continuous edit still gets checkpoints. No call per keystroke.
    if (_timer?.isActive != true) {
      _timer = Timer(const Duration(milliseconds: 300), checkpoint);
    }
  }

  Future<T> _ordered<T>(Future<T> Function() action) {
    final previous = _tail;
    final release = Completer<void>();
    _tail = release.future;
    _pending++;
    return () async {
      try {
        if (previous != null) await previous;
        return await action();
      } finally {
        _pending--;
        if (identical(_tail, release.future)) _tail = null;
        release.complete();
      }
    }();
  }

  Future<void> _write() async {
    final id = _id;
    if (id == null || _saved == _revision) return;
    final version = _revision;
    try {
      await native.saveChatDraft(conversationId: id, text: _text);
    } catch (error) {
      final failure = DraftWriteFailure(
        tooLarge: error is AnyhowException && error.message == 'draft_limit',
      );
      onSaveStatus(failure);
      throw failure;
    }
    _saved = version;
    onSaveStatus(null);
  }

  Future<void> flush() {
    _timer?.cancel();
    if (_tail == null && _saved == _revision) return Future<void>.value();
    return _ordered(_write);
  }

  void checkpoint() {
    _timer?.cancel();
    if (_checkpointQueued || (_pending == 0 && _saved == _revision)) return;
    _checkpointQueued = true;
    unawaited(
      _ordered(() async {
        // At most one in-flight and one trailing autosave on slow storage.
        _checkpointQueued = false;
        await _write();
      }).catchError((Object _) {}),
    );
  }

  /// A draft write must not overtake a send transaction that consumes it.
  /// An edit back to exactly the same text is still a *new* draft.
  Future<T> submit<T>(
    String id,
    String sent,
    int version,
    Future<T> Function() accept,
  ) => _ordered(() async {
    await _write();
    final result = await accept();
    if (_id == id) {
      if (_revision == version && _text == sent) {
        // Rust cleared the matching, saved text in the turn transaction.
        _text = '';
        _saved = ++_revision;
      } else {
        // If new edits arrived, the transaction may have consumed their
        // equal bytes. Replay the latest revision, not the submitted value.
        if (_text == sent) _saved = -1;
        if (_saved != _revision) checkpoint();
      }
    }
    return result;
  });
}
