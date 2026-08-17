import "dotenv/config";
import bcrypt from "bcryptjs";
import cors from "cors";
import express from "express";
import { requireAdmin, signAdminToken } from "./auth.js";
import { db } from "./db.js";
const app = express();
app.use(cors());
app.use(express.json());
const PORT = 3000;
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
app.post("/api/auth/login", async (req, res) => {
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
app.listen(PORT, "0.0.0.0", () => {
    console.log(`Blog backend running on port ${PORT}`);
});
