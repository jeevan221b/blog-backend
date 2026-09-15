import "dotenv/config";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Where blog.db and uploads/ live. Defaults to ~/blog-data (the production
// location, same as migrate-posts.mjs). Set BLOG_DATA_DIR in a local .env to
// point a dev server at a throwaway database instead — production leaves the
// var unset and is unaffected.
export const dataDir =
  process.env.BLOG_DATA_DIR?.trim() || path.join(os.homedir(), "blog-data");
const dbPath = path.join(dataDir, "blog.db");

if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

export const db = new DatabaseSync(dbPath);

// Schema matches the columns migrate-posts.mjs already inserts into,
// and the BlogPost type the frontend already expects.
db.exec(`
  CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    description TEXT,
    content TEXT NOT NULL,
    cover_image TEXT,
    category TEXT,
    published INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    published_at TEXT
  );

  -- Temporary anonymous visitor activity (for the admin "today's activity" view).
  -- No PII: session ids are random tokens, not tied to IP/UA/accounts. Rows are
  -- pruned on a rolling ~24h window by the sweep in activity.ts, so this never
  -- grows into permanent analytics.
  CREATE TABLE IF NOT EXISTS visitor_sessions (
    id TEXT PRIMARY KEY,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    ended_at TEXT,
    tag TEXT
  );

  CREATE TABLE IF NOT EXISTS visitor_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    type TEXT NOT NULL, -- 'session_start' | 'post_view' | 'session_end'
    post_slug TEXT,
    post_title TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_visitor_events_session_id ON visitor_events(session_id);
  CREATE INDEX IF NOT EXISTS idx_visitor_events_created_at ON visitor_events(created_at);
  CREATE INDEX IF NOT EXISTS idx_visitor_sessions_started_at ON visitor_sessions(started_at);
  CREATE INDEX IF NOT EXISTS idx_visitor_sessions_last_seen_at ON visitor_sessions(last_seen_at);
`);

// Migration for DBs created before the `tag` column existed (CREATE TABLE IF
// NOT EXISTS above only applies to brand-new tables). SQLite has no
// "ADD COLUMN IF NOT EXISTS", so check first.
const visitorSessionsColumns = db
  .prepare(`PRAGMA table_info(visitor_sessions)`)
  .all() as { name: string }[];
if (!visitorSessionsColumns.some((c) => c.name === "tag")) {
  db.exec(`ALTER TABLE visitor_sessions ADD COLUMN tag TEXT`);
}
