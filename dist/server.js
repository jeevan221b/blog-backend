import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import bcrypt from "bcryptjs";
import cors from "cors";
import express from "express";
import multer, { MulterError } from "multer";
import { endSession, getRecentActivity, recordHeartbeat, recordPostView, setSessionTag, startActivityCleanup, startSession, } from "./activity.js";
import { requireAdmin, signAdminToken } from "./auth.js";
import { db, dataDir } from "./db.js";
const app = express();
// Behind nginx (127.0.0.1) in front of a cloudflared tunnel that terminates
// the real public HTTPS connection - without this, req.protocol always
// reads "http" (the plain-HTTP hop from nginx), and publicBaseUrl() below
// would bake that into every uploaded image's URL regardless of
// X-Forwarded-Proto.
app.set("trust proxy", "loopback");
app.use(cors());
app.use(express.json());
const PORT = 3000;
// Keep uploads next to the database so BLOG_DATA_DIR moves both together
// (production: ~/blog-data/uploads; dev: whatever BLOG_DATA_DIR points at).
const uploadsDir = path.join(dataDir, "uploads");
if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
}
// In production Nginx should serve /uploads/ directly (see deploy notes) for
// caching and to keep large file I/O off the Node process. This is kept as a
// fallback so uploads work in dev / anywhere Nginx isn't in front of us yet.
app.use("/uploads", express.static(uploadsDir, {
    maxAge: "1y",
    immutable: true,
}));
// The saved file's extension comes from this map, never from the uploaded
// filename, so nginx can only ever serve uploads back as images (an "x.html"
// or "x.svg" claiming to be image/png would otherwise run script on this
// origin, where the admin token lives in localStorage).
const IMAGE_EXTENSIONS = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
};
const ALLOWED_FILENAME_EXTENSIONS = new Set([
    ".jpg",
    ".jpeg",
    ".png",
    ".webp",
    ".gif",
]);
const upload = multer({
    storage: multer.diskStorage({
        destination: uploadsDir,
        filename: (_req, file, cb) => {
            cb(null, `${crypto.randomUUID()}${IMAGE_EXTENSIONS[file.mimetype]}`);
        },
    }),
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
    fileFilter: (_req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (!IMAGE_EXTENSIONS[file.mimetype] || !ALLOWED_FILENAME_EXTENSIONS.has(ext)) {
            cb(new MulterError("LIMIT_UNEXPECTED_FILE", "image"));
            return;
        }
        cb(null, true);
    },
});
// Visitor IP for rate limiting. Public traffic arrives via cloudflared ->
// nginx, so every request's socket address is 127.0.0.1; Cloudflare's
// CF-Connecting-IP header carries the real one.
function clientIp(req) {
    const cf = req.get("cf-connecting-ip");
    return (cf && cf.trim()) || req.ip || "unknown";
}
// Fixed-window, in-memory, per-IP limiter. `countOnly` decides which
// responses use up an attempt (e.g. only failed logins).
function rateLimit({ max, windowMs, message, countOnly = () => true, }) {
    const hits = new Map();
    setInterval(() => {
        const now = Date.now();
        for (const [ip, entry] of hits)
            if (entry.resetAt <= now)
                hits.delete(ip);
    }, windowMs).unref();
    return (req, res, next) => {
        const ip = clientIp(req);
        const now = Date.now();
        let entry = hits.get(ip);
        if (!entry || entry.resetAt <= now) {
            entry = { resetAt: now + windowMs, count: 0 };
            hits.set(ip, entry);
        }
        if (entry.count >= max) {
            res.set("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
            res.status(429).json({ error: message });
            return;
        }
        const current = entry;
        res.on("finish", () => {
            if (countOnly(res))
                current.count += 1;
        });
        next();
    };
}
// 5 wrong passwords per 15 minutes per IP; successful logins don't count.
const loginLimiter = rateLimit({
    max: 5,
    windowMs: 15 * 60 * 1000,
    message: "Too many failed login attempts. Try again in 15 minutes.",
    countOnly: (res) => res.statusCode === 401,
});
// Anonymous activity endpoints write to the database, so cap how fast one
// visitor can create sessions and send heartbeats/views.
const activitySessionLimiter = rateLimit({
    max: 10,
    windowMs: 60 * 1000,
    message: "Too many requests.",
});
const activityEventLimiter = rateLimit({
    max: 60,
    windowMs: 60 * 1000,
    message: "Too many requests.",
});
function publicBaseUrl(req) {
    // Allows overriding for deployments behind a proxy/CDN; falls back to
    // whatever host the request actually came in on.
    return process.env.PUBLIC_BASE_URL ?? `${req.protocol}://${req.get("host")}`;
}
// SQLite has no native boolean type, so `published` comes back from better-sqlite3
// as an integer (0/1). Normalize it to a real boolean before it goes out over the
// API so clients that echo a fetched post straight back into a PUT (as the admin
// editor does) send a value our own validation accepts.
function serializePost(row) {
    return { ...row, published: Boolean(row.published) };
}
app.get("/api/health", (_req, res) => {
    res.json({
        status: "ok",
        service: "blog-backend",
    });
});
app.post("/api/auth/login", loginLimiter, async (req, res) => {
    try {
        const { password } = req.body ?? {};
        const passwordHash = process.env.ADMIN_PASSWORD_HASH;
        if (!passwordHash) {
            console.error("ADMIN_PASSWORD_HASH is not set in .env");
            res.status(500).json({ error: "Server auth is not configured." });
            return;
        }
        if (typeof password !== "string" || password === "") {
            res.status(400).json({ error: "Password is required." });
            return;
        }
        const isMatch = await bcrypt.compare(password, passwordHash);
        if (!isMatch) {
            res.status(401).json({ error: "Incorrect password." });
            return;
        }
        const token = signAdminToken();
        res.json({ token });
    }
    catch (err) {
        console.error("POST /api/auth/login failed:", err);
        res.status(500).json({ error: "Login failed." });
    }
});
app.get("/api/posts", (_req, res) => {
    try {
        const rows = db
            .prepare(`SELECT id, slug, title, description, content, cover_image,
                category, published, created_at, updated_at, published_at
         FROM posts
         WHERE published = 1
         ORDER BY published_at DESC, created_at DESC`)
            .all();
        res.json(rows.map(serializePost));
    }
    catch (err) {
        console.error("GET /api/posts failed:", err);
        res.status(500).json({ error: "Failed to fetch posts." });
    }
});
app.get("/api/posts/:slug", (req, res) => {
    try {
        const { slug } = req.params;
        const row = db
            .prepare(`SELECT id, slug, title, description, content, cover_image,
                category, published, created_at, updated_at, published_at
         FROM posts
         WHERE slug = ? AND published = 1`)
            .get(slug);
        if (!row) {
            res.status(404).json({ error: "Post not found." });
            return;
        }
        res.json(serializePost(row));
    }
    catch (err) {
        console.error("GET /api/posts/:slug failed:", err);
        res.status(500).json({ error: "Failed to fetch post." });
    }
});
app.get("/api/admin/posts", requireAdmin, (_req, res) => {
    try {
        const rows = db
            .prepare(`SELECT id, slug, title, description, content, cover_image,
                category, published, created_at, updated_at, published_at
         FROM posts
         ORDER BY updated_at DESC`)
            .all();
        res.json(rows.map(serializePost));
    }
    catch (err) {
        console.error("GET /api/admin/posts failed:", err);
        res.status(500).json({ error: "Failed to fetch posts." });
    }
});
app.get("/api/admin/posts/:slug", requireAdmin, (req, res) => {
    try {
        const slug = req.params.slug;
        const row = db
            .prepare(`SELECT id, slug, title, description, content, cover_image,
                category, published, created_at, updated_at, published_at
         FROM posts
         WHERE slug = ?`)
            .get(slug);
        if (!row) {
            res.status(404).json({ error: "Post not found." });
            return;
        }
        res.json(serializePost(row));
    }
    catch (err) {
        console.error("GET /api/admin/posts/:slug failed:", err);
        res.status(500).json({ error: "Failed to fetch post." });
    }
});
app.post("/api/admin/uploads", requireAdmin, (req, res) => {
    upload.single("image")(req, res, (err) => {
        if (err instanceof MulterError) {
            if (err.code === "LIMIT_FILE_SIZE") {
                res.status(400).json({ error: "Image must be 5MB or smaller." });
                return;
            }
            if (err.code === "LIMIT_UNEXPECTED_FILE") {
                res
                    .status(400)
                    .json({ error: "Unsupported image type. Use JPEG, PNG, WEBP, or GIF." });
                return;
            }
            console.error("POST /api/admin/uploads failed:", err);
            res.status(400).json({ error: "Upload failed." });
            return;
        }
        if (err) {
            console.error("POST /api/admin/uploads failed:", err);
            res.status(500).json({ error: "Upload failed." });
            return;
        }
        if (!req.file) {
            res.status(400).json({ error: "No image provided." });
            return;
        }
        res.json({
            url: `${publicBaseUrl(req)}/uploads/${req.file.filename}`,
        });
    });
});
app.post("/api/posts", requireAdmin, (req, res) => {
    try {
        const { slug, title, description, content, cover_image, category, published, } = req.body ?? {};
        if (typeof slug !== "string" ||
            slug.trim() === "" ||
            typeof title !== "string" ||
            title.trim() === "" ||
            typeof content !== "string" ||
            content.trim() === "") {
            res.status(400).json({ error: "slug, title, and content are required." });
            return;
        }
        const isPublished = published ? 1 : 0;
        const publishedAt = isPublished ? new Date().toISOString() : null;
        let result;
        try {
            result = db
                .prepare(`INSERT INTO posts (slug, title, description, content, cover_image, category, published, published_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
                .run(slug, title, description ?? null, content, cover_image ?? null, category ?? null, isPublished, publishedAt);
        }
        catch (err) {
            if (String(err?.message ?? "").includes("UNIQUE")) {
                res
                    .status(409)
                    .json({ error: "A post with this slug already exists." });
                return;
            }
            throw err;
        }
        const row = db
            .prepare(`SELECT id, slug, title, description, content, cover_image,
                category, published, created_at, updated_at, published_at
         FROM posts
         WHERE id = ?`)
            .get(result.lastInsertRowid);
        res.status(201).json(serializePost(row));
    }
    catch (err) {
        console.error("POST /api/posts failed:", err);
        res.status(500).json({ error: "Failed to create post." });
    }
});
app.put("/api/posts/:slug", requireAdmin, (req, res) => {
    try {
        const currentSlug = req.params.slug;
        const existing = db
            .prepare(`SELECT * FROM posts WHERE slug = ?`)
            .get(currentSlug);
        if (!existing) {
            res.status(404).json({ error: "Post not found." });
            return;
        }
        const { slug: newSlug, title, description, content, cover_image, category, published, } = req.body ?? {};
        // Every provided field must be the right type; omitted fields keep their existing value.
        if ((newSlug !== undefined &&
            (typeof newSlug !== "string" || newSlug.trim() === "")) ||
            (title !== undefined &&
                (typeof title !== "string" || title.trim() === "")) ||
            (content !== undefined &&
                (typeof content !== "string" || content.trim() === "")) ||
            (description !== undefined &&
                description !== null &&
                typeof description !== "string") ||
            (cover_image !== undefined &&
                cover_image !== null &&
                typeof cover_image !== "string") ||
            (category !== undefined &&
                category !== null &&
                typeof category !== "string") ||
            (published !== undefined &&
                typeof published !== "boolean" &&
                published !== 0 &&
                published !== 1)) {
            res
                .status(400)
                .json({ error: "One or more fields have an invalid value." });
            return;
        }
        const nextSlug = newSlug ?? existing.slug;
        const nextTitle = title ?? existing.title;
        const nextDescription = description === undefined ? existing.description : description;
        const nextContent = content ?? existing.content;
        const nextCoverImage = cover_image === undefined ? existing.cover_image : cover_image;
        const nextCategory = category === undefined ? existing.category : category;
        const wasPublished = existing.published === 1;
        const nextPublished = published === undefined ? existing.published : published ? 1 : 0;
        // Set published_at the first time a post goes live; keep it untouched on later edits
        // (including unpublishing) so publish history isn't lost.
        const nextPublishedAt = !wasPublished && nextPublished === 1
            ? new Date().toISOString()
            : existing.published_at;
        try {
            db.prepare(`UPDATE posts
         SET slug = ?, title = ?, description = ?, content = ?, cover_image = ?,
             category = ?, published = ?, published_at = ?, updated_at = datetime('now')
         WHERE id = ?`).run(nextSlug, nextTitle, nextDescription, nextContent, nextCoverImage, nextCategory, nextPublished, nextPublishedAt, existing.id);
        }
        catch (err) {
            if (String(err?.message ?? "").includes("UNIQUE")) {
                res
                    .status(409)
                    .json({ error: "A post with this slug already exists." });
                return;
            }
            throw err;
        }
        const row = db
            .prepare(`SELECT id, slug, title, description, content, cover_image,
                category, published, created_at, updated_at, published_at
         FROM posts
         WHERE id = ?`)
            .get(existing.id);
        res.json(serializePost(row));
    }
    catch (err) {
        console.error("PUT /api/posts/:slug failed:", err);
        res.status(500).json({ error: "Failed to update post." });
    }
});
app.delete("/api/posts/:slug", requireAdmin, (req, res) => {
    try {
        const slug = req.params.slug;
        const existing = db
            .prepare(`SELECT id FROM posts WHERE slug = ?`)
            .get(slug);
        if (!existing) {
            res.status(404).json({ error: "Post not found." });
            return;
        }
        db.prepare(`DELETE FROM posts WHERE slug = ?`).run(slug);
        res.status(204).end();
    }
    catch (err) {
        console.error("DELETE /api/posts/:slug failed:", err);
        res.status(500).json({ error: "Failed to delete post." });
    }
});
// --- Anonymous visitor activity -------------------------------------------
// Temporary, same-day history of anonymous visits for the admin panel. No
// accounts, no PII (no IP/UA/fingerprinting) - just an opaque session id the
// frontend holds for the duration of a browsing session. See activity.ts.
app.post("/api/activity/sessions", activitySessionLimiter, (_req, res) => {
    try {
        const { sessionId, startedAt } = startSession();
        res.status(201).json({ sessionId, startedAt });
    }
    catch (err) {
        console.error("POST /api/activity/sessions failed:", err);
        res.status(500).json({ error: "Failed to start session." });
    }
});
app.post("/api/activity/sessions/:sessionId/heartbeat", activityEventLimiter, (req, res) => {
    try {
        const ok = recordHeartbeat(req.params.sessionId);
        if (!ok) {
            res.status(404).json({ error: "Session not found." });
            return;
        }
        res.status(204).end();
    }
    catch (err) {
        console.error("POST /api/activity/sessions/:sessionId/heartbeat failed:", err);
        res.status(500).json({ error: "Failed to record heartbeat." });
    }
});
app.post("/api/activity/sessions/:sessionId/views", activityEventLimiter, (req, res) => {
    try {
        const { slug } = req.body ?? {};
        const result = recordPostView(req.params.sessionId, slug);
        if (result === "no_session") {
            res.status(404).json({ error: "Session not found." });
            return;
        }
        if (result === "no_post") {
            res.status(404).json({ error: "Post not found." });
            return;
        }
        res.status(201).end();
    }
    catch (err) {
        console.error("POST /api/activity/sessions/:sessionId/views failed:", err);
        res.status(500).json({ error: "Failed to record view." });
    }
});
app.post("/api/activity/sessions/:sessionId/end", activityEventLimiter, (req, res) => {
    try {
        const ok = endSession(req.params.sessionId);
        if (!ok) {
            res.status(404).json({ error: "Session not found." });
            return;
        }
        res.status(204).end();
    }
    catch (err) {
        console.error("POST /api/activity/sessions/:sessionId/end failed:", err);
        res.status(500).json({ error: "Failed to end session." });
    }
});
app.get("/api/admin/activity/sessions", requireAdmin, (_req, res) => {
    try {
        res.json(getRecentActivity());
    }
    catch (err) {
        console.error("GET /api/admin/activity/sessions failed:", err);
        res.status(500).json({ error: "Failed to fetch activity." });
    }
});
// Lets the admin label a session with a free-text guess (e.g. a name) after
// reading the timeline - their own annotation, not anything collected from
// the visitor. Send { tag: null } (or "") to clear it.
app.patch("/api/admin/activity/sessions/:sessionId/tag", requireAdmin, (req, res) => {
    try {
        const { tag } = req.body ?? {};
        const result = setSessionTag(req.params.sessionId, tag);
        if (result === "no_session") {
            res.status(404).json({ error: "Session not found." });
            return;
        }
        if (result === "invalid") {
            res
                .status(400)
                .json({ error: "Tag must be 40 characters or fewer." });
            return;
        }
        res.status(204).end();
    }
    catch (err) {
        console.error("PATCH /api/admin/activity/sessions/:sessionId/tag failed:", err);
        res.status(500).json({ error: "Failed to update tag." });
    }
});
startActivityCleanup();
app.listen(PORT, "0.0.0.0", () => {
    console.log(`Blog backend running on port ${PORT}`);
});
