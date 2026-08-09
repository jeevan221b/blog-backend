import express from "express";

const app = express();

const PORT = 3000;

app.get("/api/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "blog-backend",
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Blog backend running on port ${PORT}`);
});
