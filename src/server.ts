import cors from "cors";
import express from "express";
import { db } from "./db.js";

const app = express();

app.use(cors());
app.use(express.json());

const PORT = 3000;

app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "blog-backend",
  });
});

app.get("/api/posts", (_req, res) => {
  try {
    const rows = db
      .prepare(
        `SELECT id, slug, title, description, content, cover_image,
                category, published, created_at, updated_at, published_at
         FROM posts
         WHERE published = 1
         ORDER BY published_at DESC, created_at DESC`,
      )
      .all();

    res.json(rows);
  } catch (err) {
    console.error("GET /api/posts failed:", err);
    res.status(500).json({ error: "Failed to fetch posts." });
  }
});
app.get("/api/posts/:slug", (req, res) => {
  try {
    const { slug } = req.params;

    const row = db
      .prepare(
        `SELECT id, slug, title, description, content, cover_image,
                category, published, created_at, updated_at, published_at
         FROM posts
         WHERE slug = ? AND published = 1`,
      )
      .get(slug);

    if (!row) {
      res.status(404).json({ error: "Post not found." });
      return;
    }

    res.json(row);
  } catch (err) {
    console.error("GET /api/posts/:slug failed:", err);
    res.status(500).json({ error: "Failed to fetch post." });
  }
});

app.post("/api/posts", (req, res) => {
  try {
    const {
      slug,
      title,
      description,
      content,
      cover_image,
      category,
      published,
    } = req.body ?? {};

    if (
      typeof slug !== "string" ||
      slug.trim() === "" ||
      typeof title !== "string" ||
      title.trim() === "" ||
      typeof content !== "string" ||
      content.trim() === ""
    ) {
      res.status(400).json({ error: "slug, title, and content are required." });
      return;
    }

    const isPublished = published ? 1 : 0;
    const publishedAt = isPublished ? new Date().toISOString() : null;

    let result;
    try {
      result = db
        .prepare(
          `INSERT INTO posts (slug, title, description, content, cover_image, category, published, published_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          slug,
          title,
          description ?? null,
          content,
          cover_image ?? null,
          category ?? null,
          isPublished,
          publishedAt,
        );
    } catch (err: any) {
      if (String(err?.message ?? "").includes("UNIQUE")) {
        res
          .status(409)
          .json({ error: "A post with this slug already exists." });
        return;
      }
      throw err;
    }

    const row = db
      .prepare(
        `SELECT id, slug, title, description, content, cover_image,
                category, published, created_at, updated_at, published_at
         FROM posts
         WHERE id = ?`,
      )
      .get(result.lastInsertRowid);

    res.status(201).json(row);
  } catch (err) {
    console.error("POST /api/posts failed:", err);
    res.status(500).json({ error: "Failed to create post." });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Blog backend running on port ${PORT}`);
});
