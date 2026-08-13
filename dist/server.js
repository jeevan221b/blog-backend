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
            .prepare(`SELECT id, slug, title, description, content, cover_image,
                category, published, created_at, updated_at, published_at
         FROM posts
         WHERE published = 1
         ORDER BY published_at DESC, created_at DESC`)
            .all();
        res.json(rows);
    }
    catch (err) {
        console.error("GET /api/posts failed:", err);
        res.status(500).json({ error: "Failed to fetch posts." });
    }
});
app.listen(PORT, "0.0.0.0", () => {
    console.log(`Blog backend running on port ${PORT}`);
});
