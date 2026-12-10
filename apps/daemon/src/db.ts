import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openBabelDatabase(sqlitePath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
  const db = new DatabaseSync(sqlitePath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS user_profile (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      name TEXT NOT NULL DEFAULT 'Developer',
      workspace_name TEXT NOT NULL DEFAULT 'Babel Studio',
      default_workspace_dir TEXT NOT NULL DEFAULT '',
      default_model_id TEXT NOT NULL DEFAULT '',
      permission_mode TEXT NOT NULL DEFAULT 'ask',
      theme TEXT NOT NULL DEFAULT 'dark',
      onboarded INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      protocol TEXT NOT NULL,
      base_url TEXT NOT NULL DEFAULT '',
      api_key_enc TEXT NOT NULL DEFAULT '',
      api_key_hint TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      trust_tier TEXT NOT NULL DEFAULT 'trusted',
      default_models_json TEXT NOT NULL DEFAULT '[]',
      custom_headers_json TEXT NOT NULL DEFAULT '{}',
      ca_cert_path TEXT,
      allow_insecure_tls INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      root_dir TEXT NOT NULL UNIQUE,
      node_id TEXT NOT NULL DEFAULT 'local',
      default_model_id TEXT,
      default_permission_mode TEXT,
      instructions TEXT NOT NULL DEFAULT '',
      library_pack_ids_json TEXT NOT NULL DEFAULT '[]',
      color TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_dir TEXT NOT NULL,
      project_id TEXT,
      node_id TEXT NOT NULL DEFAULT 'local',
      model_id TEXT NOT NULL,
      runtime TEXT NOT NULL,
      runtime_session_id TEXT,
      effort TEXT NOT NULL DEFAULT 'high',
      permission_mode TEXT NOT NULL DEFAULT 'ask',
      pinned INTEGER NOT NULL DEFAULT 0,
      unread INTEGER NOT NULL DEFAULT 0,
      archived_at TEXT,
      git_repo TEXT,
      git_branch TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      thinking TEXT NOT NULL DEFAULT '',
      model_id TEXT,
      runtime TEXT,
      tool_calls_json TEXT NOT NULL DEFAULT '[]',
      usage_json TEXT,
      handoff_json TEXT,
      structured_output_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at);

    CREATE TABLE IF NOT EXISTS modules_state (
      module_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      settings_enc TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS library_items (
      id TEXT PRIMARY KEY,
      pack_id TEXT NOT NULL DEFAULT 'user-library',
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'component',
      language TEXT NOT NULL DEFAULT 'tsx',
      framework TEXT NOT NULL DEFAULT 'react',
      tags_json TEXT NOT NULL DEFAULT '[]',
      tags_text TEXT NOT NULL DEFAULT '',
      code TEXT NOT NULL,
      usage_notes TEXT NOT NULL DEFAULT '',
      dependencies_json TEXT NOT NULL DEFAULT '[]',
      source_ref TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS library_fts USING fts5(
      id UNINDEXED,
      title,
      description,
      tags_text,
      framework,
      usage_notes,
      code,
      content='library_items',
      content_rowid='rowid'
    );

    CREATE TRIGGER IF NOT EXISTS library_items_ai AFTER INSERT ON library_items BEGIN
      INSERT INTO library_fts(rowid, id, title, description, tags_text, framework, usage_notes, code)
      VALUES (new.rowid, new.id, new.title, new.description, new.tags_text, new.framework, new.usage_notes, new.code);
    END;

    CREATE TRIGGER IF NOT EXISTS library_items_ad AFTER DELETE ON library_items BEGIN
      INSERT INTO library_fts(library_fts, rowid, id, title, description, tags_text, framework, usage_notes, code)
      VALUES ('delete', old.rowid, old.id, old.title, old.description, old.tags_text, old.framework, old.usage_notes, old.code);
    END;

    CREATE TRIGGER IF NOT EXISTS library_items_au AFTER UPDATE ON library_items BEGIN
      INSERT INTO library_fts(library_fts, rowid, id, title, description, tags_text, framework, usage_notes, code)
      VALUES ('delete', old.rowid, old.id, old.title, old.description, old.tags_text, old.framework, old.usage_notes, old.code);
      INSERT INTO library_fts(rowid, id, title, description, tags_text, framework, usage_notes, code)
      VALUES (new.rowid, new.id, new.title, new.description, new.tags_text, new.framework, new.usage_notes, new.code);
    END;

    CREATE TABLE IF NOT EXISTS playbooks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      rule TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'global',
      scope_target TEXT,
      domain TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      source_message_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tool_notes (
      id TEXT PRIMARY KEY,
      tool_name TEXT NOT NULL,
      note TEXT NOT NULL,
      example_input TEXT,
      success_count INTEGER NOT NULL DEFAULT 1,
      enabled INTEGER NOT NULL DEFAULT 1,
      origin TEXT NOT NULL DEFAULT 'auto',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tool_notes_name ON tool_notes(tool_name);

    CREATE TABLE IF NOT EXISTS nodes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      transport TEXT NOT NULL DEFAULT 'ws',
      ssh_target TEXT,
      auth_token_enc TEXT NOT NULL DEFAULT '',
      default_workspace TEXT,
      telemetry_json TEXT,
      last_seen_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cloud_session (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      hub_url TEXT NOT NULL DEFAULT 'https://babel.sforzin.dev',
      token_enc TEXT NOT NULL DEFAULT '',
      account_json TEXT,
      last_synced_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS automations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      trigger_kind TEXT NOT NULL,
      trigger_config_json TEXT NOT NULL DEFAULT '{}',
      prompt TEXT NOT NULL,
      workspace_dir TEXT NOT NULL DEFAULT '',
      node_id TEXT NOT NULL DEFAULT 'local',
      model_id TEXT NOT NULL,
      effort TEXT NOT NULL DEFAULT 'medium',
      permission_mode TEXT NOT NULL DEFAULT 'ask',
      library_pack_ids_json TEXT NOT NULL DEFAULT '[]',
      knowledge_source_ids_json TEXT NOT NULL DEFAULT '[]',
      sink_ids_json TEXT NOT NULL DEFAULT '[]',
      last_run_at TEXT,
      last_run_status TEXT NOT NULL DEFAULT 'idle',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS automation_runs (
      id TEXT PRIMARY KEY,
      automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
      trigger_reason TEXT NOT NULL,
      status TEXT NOT NULL,
      node_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      output_text TEXT NOT NULL DEFAULT '',
      error_text TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_auto_runs_auto ON automation_runs(automation_id, started_at DESC);

    CREATE TABLE IF NOT EXISTS session_checkpoints (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      stack TEXT NOT NULL CHECK (stack IN ('undo', 'redo')),
      ref_name TEXT NOT NULL,
      tree_sha TEXT NOT NULL,
      prompt_text TEXT NOT NULL DEFAULT '',
      repo_root TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (session_id, seq)
    );

    CREATE TABLE IF NOT EXISTS voice_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      gemini_api_key_enc TEXT NOT NULL DEFAULT '',
      dictation_model TEXT NOT NULL DEFAULT 'gemini-flash-lite-latest',
      live_model TEXT NOT NULL DEFAULT 'gemini-4-live',
      live_voice TEXT NOT NULL DEFAULT 'Aoede',
      dictation_clean INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
  `);

  const now = new Date().toISOString();
  db.prepare(`
    INSERT OR IGNORE INTO user_profile (id, name, workspace_name, default_workspace_dir, default_model_id, permission_mode, theme, onboarded, updated_at)
    VALUES (1, 'Developer', 'Babel', '', '', 'ask', 'dark', 0, ?)
  `).run(now);

  db.prepare(`
    INSERT OR IGNORE INTO cloud_session (id, hub_url, token_enc, account_json, last_synced_at, updated_at)
    VALUES (1, ?, '', NULL, NULL, ?)
  `).run(process.env.BABEL_CLOUD_URL?.trim() || "https://babel.sforzin.dev", now);

  db.prepare(`
    INSERT OR IGNORE INTO voice_settings (id, gemini_api_key_enc, dictation_model, live_model, live_voice, dictation_clean, updated_at)
    VALUES (1, '', 'gemini-flash-lite-latest', 'gemini-4-live', 'Aoede', 1, ?)
  `).run(now);
  // Voice runs through Babel Cloud for Plus & Pro plans — never keep local Gemini API keys on disk.
  db.prepare("UPDATE voice_settings SET gemini_api_key_enc = '' WHERE id = 1 AND gemini_api_key_enc != ''").run();

  // Backwards-compatible column migrations for existing sessions tables
  const sessionCols = new Set(
    (db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!sessionCols.has("project_id")) db.exec("ALTER TABLE sessions ADD COLUMN project_id TEXT;");
  if (!sessionCols.has("pinned")) db.exec("ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;");
  if (!sessionCols.has("unread")) db.exec("ALTER TABLE sessions ADD COLUMN unread INTEGER NOT NULL DEFAULT 0;");
  if (!sessionCols.has("archived_at")) db.exec("ALTER TABLE sessions ADD COLUMN archived_at TEXT;");
  if (!sessionCols.has("parent_session_id")) db.exec("ALTER TABLE sessions ADD COLUMN parent_session_id TEXT;");
  if (!sessionCols.has("session_kind")) db.exec("ALTER TABLE sessions ADD COLUMN session_kind TEXT NOT NULL DEFAULT 'chat';");
  // history_floor_message_id names the message at which the history replayed to the model starts;
  // NULL replays from the first message. compaction_summary stands in for what lies below the floor.
  if (!sessionCols.has("history_floor_message_id")) db.exec("ALTER TABLE sessions ADD COLUMN history_floor_message_id TEXT;");
  if (!sessionCols.has("compaction_summary")) db.exec("ALTER TABLE sessions ADD COLUMN compaction_summary TEXT;");
  // workspace_reverted_notice holds the one line the next turn tells the model after an undo or a
  // redo changed the workspace files; NULL when nothing is pending. The checkpoints themselves are
  // the rows of session_checkpoints.
  if (!sessionCols.has("workspace_reverted_notice")) db.exec("ALTER TABLE sessions ADD COLUMN workspace_reverted_notice TEXT;");

  // messages.structured_output_json holds the result accepted against a turn's output schema.
  const messageCols = new Set(
    (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!messageCols.has("structured_output_json")) {
    db.exec("ALTER TABLE messages ADD COLUMN structured_output_json TEXT;");
  }

  // tool_notes.origin separates notes a user wrote ('manual') from call examples recorded
  // automatically ('auto'). Only 'manual' notes may reach a system prompt, so the column defaults
  // to 'auto'. Rows that predate the column count as manual unless they carry the fixed note text
  // the recorder has always written.
  const toolNoteCols = new Set(
    (db.prepare("PRAGMA table_info(tool_notes)").all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!toolNoteCols.has("origin")) {
    db.exec("ALTER TABLE tool_notes ADD COLUMN origin TEXT NOT NULL DEFAULT 'auto';");
    db.exec("UPDATE tool_notes SET origin = 'manual' WHERE note <> 'Verified call pattern for ' || tool_name;");
  }

  // Reset any automations left stuck in 'running' after an abrupt crash
  db.prepare("UPDATE automations SET last_run_status = 'idle' WHERE last_run_status = 'running'").run();

  return db;
}
