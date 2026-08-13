import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";

const TOKEN_TTL = "7d";

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error(
      "JWT_SECRET is not set. Add it to your .env file before starting the server.",
    );
  }
  return secret;
}

export function signAdminToken(): string {
  return jwt.sign({ role: "admin" }, getJwtSecret(), { expiresIn: TOKEN_TTL });
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;

  if (!header || !header.startsWith("Bearer ")) {
    res
      .status(401)
      .json({ error: "Missing or malformed Authorization header." });
    return;
  }

  const token = header.slice("Bearer ".length);

  try {
    const payload = jwt.verify(token, getJwtSecret()) as { role?: string };
    if (payload.role !== "admin") {
      res.status(403).json({ error: "Not authorized." });
      return;
    }
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token." });
  }
}
