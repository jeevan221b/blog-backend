import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Same location migrate-posts.mjs already writes to: ~/blog-data/blog.db
const dataDir = path.join(os.homedir(), "blog-data");
// const dataDir = path.join(os.homedir(), "Projects", "blog-data");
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
`);
