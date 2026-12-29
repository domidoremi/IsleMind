import 'dart:typed_data';

import 'package:rsfl/app/backup_files.dart';
import 'package:rsfl/src/rust/api/backup.dart' as backup;
import 'package:rsfl/src/rust/api/library.dart' as db;

export 'package:rsfl/src/rust/api/backup.dart' show DocumentBackupPreview;
export 'package:rsfl/src/rust/api/library.dart'
    show
        LibraryScope,
        LibraryKind,
        LibraryRow,
        LibraryItem,
        NoteTask,
        NoteState;

class LibraryActions {
  const LibraryActions();
  Future<db.LibraryScope> current() => db.currentLibraryWorkspace();
  Future<List<db.LibraryScope>> scopes() => db.libraryWorkspaces();
  Future<db.LibraryScope> createScope(String name) =>
      db.createLibraryWorkspace(name: name);
  Future<db.LibraryScope> selectScope(String id) =>
      db.selectLibraryWorkspace(workspaceId: id);
  Future<List<db.LibraryRow>> search(
    String scope,
    String query,
    db.LibraryKind? kind,
  ) => db.searchLibrary(workspaceId: scope, query: query, kind: kind);
  Future<db.LibraryItem> read(String scope, String id) =>
      db.readLibraryItem(workspaceId: scope, itemId: id);
  Future<String?> openText() => const BackupFiles().openText();
  Future<bool> saveText(String text) => const BackupFiles().saveText(text);
  Future<Uint8List?> openDocumentBackup() => const BackupFiles().open();
  Future<backup.DocumentBackupPreview> previewDocumentBackup(
    String scope,
    Uint8List bytes,
  ) => backup.previewDocumentBackup(workspaceId: scope, bytes: bytes);
  Future<int> commitDocumentBackup(String ticket) =>
      backup.commitDocumentBackup(ticket: ticket);
  Future<void> discardDocumentBackup(String ticket) =>
      backup.discardDocumentBackup(ticket: ticket);
  Future<Uint8List> prepareDocumentBackup(String scope, db.LibraryItem item) =>
      backup.exportDocumentBackup(
        workspaceId: scope,
        itemId: item.id,
        expectedRevision: item.revision,
      );
  Future<bool> saveDocumentBackup(Uint8List bytes) =>
      const BackupFiles().saveDocumentBackup(bytes);
  Future<db.LibraryItem> save(
    String scope,
    db.LibraryItem? original,
    db.LibraryKind kind,
    String title,
    String body,
  ) => db.saveLibraryItem(
    workspaceId: scope,
    itemId: original?.id,
    expectedRevision: original?.revision,
    kind: kind,
    title: title,
    body: body,
  );
  Future<void> delete(String scope, db.LibraryItem item) =>
      db.deleteLibraryItem(
        workspaceId: scope,
        itemId: item.id,
        expectedRevision: item.revision,
      );
  Future<db.NoteTask> propose(
    String scope,
    db.LibraryItem item,
    int offset,
    String excerpt,
    String title,
  ) => db.proposeNote(
    workspaceId: scope,
    itemId: item.id,
    expectedRevision: item.revision,
    offset: offset,
    excerpt: excerpt,
    title: title,
  );
  Future<List<db.NoteTask>> tasks(String scope) =>
      db.noteTasks(workspaceId: scope);
  Future<db.NoteTask> permit(String scope, String id) =>
      db.permitNote(workspaceId: scope, taskId: id);
  Future<db.NoteTask> cancel(String scope, String id) =>
      db.cancelNote(workspaceId: scope, taskId: id);
  Future<db.NoteTask> check(String scope, String id) =>
      db.checkNote(workspaceId: scope, taskId: id);
}

String libraryKindName(db.LibraryKind kind) => switch (kind) {
  db.LibraryKind.document => '资料',
  db.LibraryKind.memory => '记忆',
  db.LibraryKind.note => '笔记',
};

/// Rust uses scalar offsets; Flutter selection and layout use UTF-16 offsets.
int? citationStart(
  db.LibraryItem item,
  int? revision,
  int offset,
  String excerpt,
) {
  if ((revision != null && item.revision != revision) ||
      offset < 0 ||
      excerpt.isEmpty) {
    return null;
  }
  var index = 0, scalar = 0;
  for (final rune in item.body.runes) {
    if (scalar == offset) break;
    index += rune > 0xffff ? 2 : 1;
    scalar++;
  }
  return scalar == offset && item.body.startsWith(excerpt, index)
      ? index
      : null;
}
