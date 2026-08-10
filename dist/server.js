"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const db_js_1 = __importDefault(require("./db.js"));
const cors_1 = __importDefault(require("cors"));
const app = (0, express_1.default)();
const PORT = 3000;
app.use(express_1.default.json());
app.use((0, cors_1.default)({
    origin: true,
}));
// Health check
app.get("/api/health", (_req, res) => {
    res.json({
        status: "ok",
        service: "blog-backend",
        database: "connected",
    });
});
// Get all posts
app.get("/api/posts", (_req, res) => {
    try {
        const posts = db_js_1.default
            .prepare(`
        SELECT
          id,
          slug,
          title,
          description,
	  content,
          cover_image,
          category,
          published,
          created_at,
          updated_at,
          published_at
        FROM posts
        WHERE published = 1
        ORDER BY published_at DESC, created_at DESC
      `)
            .all();
        res.json(posts);
    }
    catch (error) {
        console.error("Failed to fetch posts:", error);
        res.status(500).json({
            error: "Failed to fetch posts",
        });
    }
});
// Get a single post
app.get("/api/posts/:slug", (req, res) => {
    try {
        const post = db_js_1.default
            .prepare(`
        SELECT
          id,
          slug,
          title,
          description,
          content,
          cover_image,
          category,
          published,
          created_at,
          updated_at,
          published_at
        FROM posts
        WHERE slug = ? AND published = 1
      `)
            .get(req.params.slug);
        if (!post) {
            return res.status(404).json({
                error: "Post not found",
            });
        }
        res.json(post);
    }
    catch (error) {
        console.error("Failed to fetch post:", error);
        res.status(500).json({
            error: "Failed to fetch post",
        });
    }
});
app.listen(PORT, "0.0.0.0", () => {
    console.log(`Blog backend running on port ${PORT}`);
});
