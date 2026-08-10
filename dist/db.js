"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const node_sqlite_1 = require("node:sqlite");
const node_path_1 = __importDefault(require("node:path"));
const node_fs_1 = __importDefault(require("node:fs"));
const dataDirectory = node_path_1.default.join(process.env.HOME || ".", "blog-data");
if (!node_fs_1.default.existsSync(dataDirectory)) {
    node_fs_1.default.mkdirSync(dataDirectory, { recursive: true });
}
const databasePath = node_path_1.default.join(dataDirectory, "blog.db");
const db = new node_sqlite_1.DatabaseSync(databasePath);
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
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    published_at TEXT
  );
`);
console.log(`Database: ${databasePath}`);
exports.default = db;
