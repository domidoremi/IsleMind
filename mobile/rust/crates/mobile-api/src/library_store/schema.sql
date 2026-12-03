CREATE TABLE workspace_last_view (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  conversation_id TEXT NOT NULL,
  FOREIGN KEY(workspace_id,conversation_id) REFERENCES conversations(workspace_id,id)
) STRICT;
CREATE TABLE library_items (
  id TEXT PRIMARY KEY NOT NULL DEFAULT ('li_'||lower(hex(randomblob(16)))),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  kind TEXT NOT NULL CHECK(kind IN ('document','note','memory')),
  title TEXT NOT NULL, body TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND 2147483647),
  origin_task TEXT UNIQUE
) STRICT;
CREATE INDEX library_scope ON library_items(workspace_id,kind);
CREATE VIRTUAL TABLE library_search USING fts5(title,body,content='library_items',content_rowid='rowid',tokenize='trigram');
CREATE TRIGGER library_insert AFTER INSERT ON library_items BEGIN
  INSERT INTO library_search(rowid,title,body) VALUES(new.rowid,new.title,new.body);
END;
CREATE TRIGGER library_remove AFTER DELETE ON library_items BEGIN
  INSERT INTO library_search(library_search,rowid,title,body) VALUES('delete',old.rowid,old.title,old.body);
END;
CREATE TRIGGER library_edit AFTER UPDATE OF title,body ON library_items BEGIN
  INSERT INTO library_search(library_search,rowid,title,body) VALUES('delete',old.rowid,old.title,old.body);
  INSERT INTO library_search(rowid,title,body) VALUES(new.rowid,new.title,new.body);
END;
-- A snapshot deliberately survives the destruction of its original. Reading
-- the live item still requires membership in the currently selected workspace.
CREATE TABLE chat_sources (
  turn_id INTEGER NOT NULL REFERENCES turns(id), item_id TEXT NOT NULL,
  revision INTEGER NOT NULL, start_at INTEGER NOT NULL, title TEXT NOT NULL, excerpt TEXT NOT NULL,
  PRIMARY KEY(turn_id,item_id,revision,start_at)
) STRICT;
CREATE TABLE note_tasks (
  id TEXT PRIMARY KEY NOT NULL DEFAULT ('nt_'||lower(hex(randomblob(16)))),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  source_id TEXT NOT NULL, revision INTEGER NOT NULL, start_at INTEGER NOT NULL,
  excerpt TEXT NOT NULL, title TEXT NOT NULL, deadline INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'proposed' CHECK(state IN ('proposed','cancelled','expired','unverified','completed')),
  result_id TEXT
) STRICT;
CREATE INDEX note_task_scope ON note_tasks(workspace_id);
