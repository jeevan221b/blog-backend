import crypto from "node:crypto";
import { db } from "./db.js";

// How long a session can go quiet (no heartbeat/view) before the sweep marks
// it inactive and synthesizes a 'session_end' event for it.
const INACTIVITY_TIMEOUT_SECONDS = 5 * 60; // 5 minutes

// How long activity history is kept before it's purged. This is deliberately
// short-lived: it's a same-day "what happened on the site" view, not analytics.
const RETENTION_HOURS = 24;

// How often the background sweep runs (inactivity + retention purge).
const SWEEP_INTERVAL_MS = 60 * 1000;

export type ActivityEventType = "session_start" | "post_view" | "session_end";

export interface ActivityEvent {
  type: ActivityEventType;
  postSlug: string | null;
  postTitle: string | null;
  createdAt: string;
}

export interface ActivitySession {
  sessionId: string;
  startedAt: string;
  lastSeenAt: string;
  endedAt: string | null;
  active: boolean;
  tag: string | null;
  events: ActivityEvent[];
}

const MAX_TAG_LENGTH = 40;

// Session ids are our own crypto.randomUUID() output, nothing derived from
// the client. This just guards against obviously-malformed input.
function isValidSessionId(id: unknown): id is string {
  return typeof id === "string" && /^[0-9a-f-]{8,64}$/i.test(id);
}

function getActiveSession(sessionId: string): { id: string } | undefined {
  return db
    .prepare(`SELECT id FROM visitor_sessions WHERE id = ? AND ended_at IS NULL`)
    .get(sessionId) as { id: string } | undefined;
}

export function startSession(): { sessionId: string; startedAt: string } {
  const sessionId = crypto.randomUUID();

  db.prepare(`INSERT INTO visitor_sessions (id) VALUES (?)`).run(sessionId);
  db.prepare(
    `INSERT INTO visitor_events (session_id, type) VALUES (?, 'session_start')`,
  ).run(sessionId);

  const row = db
    .prepare(`SELECT started_at FROM visitor_sessions WHERE id = ?`)
    .get(sessionId) as { started_at: string };

  return { sessionId, startedAt: row.started_at };
}

export function recordHeartbeat(sessionId: unknown): boolean {
  if (!isValidSessionId(sessionId)) return false;
  if (!getActiveSession(sessionId)) return false;

  db.prepare(
    `UPDATE visitor_sessions SET last_seen_at = datetime('now') WHERE id = ?`,
  ).run(sessionId);
  return true;
}

export type RecordViewResult = "ok" | "no_session" | "no_post";

export function recordPostView(
  sessionId: unknown,
  slug: unknown,
): RecordViewResult {
  if (!isValidSessionId(sessionId)) return "no_session";
  if (typeof slug !== "string" || slug.trim() === "") return "no_post";
  if (!getActiveSession(sessionId)) return "no_session";

  // Snapshot the title now rather than joining posts at read time, so the
  // history stays accurate even if the post is later renamed, unpublished,
  // or deleted. This only reads from posts - it never writes to it.
  const post = db
    .prepare(`SELECT title FROM posts WHERE slug = ? AND published = 1`)
    .get(slug) as { title: string } | undefined;
  if (!post) return "no_post";

  db.prepare(
    `INSERT INTO visitor_events (session_id, type, post_slug, post_title)
     VALUES (?, 'post_view', ?, ?)`,
  ).run(sessionId, slug, post.title);
  db.prepare(
    `UPDATE visitor_sessions SET last_seen_at = datetime('now') WHERE id = ?`,
  ).run(sessionId);

  return "ok";
}

export type SetTagResult = "ok" | "no_session" | "invalid";

// Lets the admin label a session with a free-text guess (e.g. a name) once
// they've read the timeline - purely their own annotation, not anything
// collected from the visitor. An empty/null tag clears it. Works on ended
// sessions too, since tagging normally happens after reviewing the day's log.
export function setSessionTag(sessionId: unknown, tag: unknown): SetTagResult {
  if (!isValidSessionId(sessionId)) return "no_session";

  let nextTag: string | null;
  if (tag === null || tag === undefined || (typeof tag === "string" && tag.trim() === "")) {
    nextTag = null;
  } else if (typeof tag === "string" && tag.trim().length <= MAX_TAG_LENGTH) {
    nextTag = tag.trim();
  } else {
    return "invalid";
  }

  const exists = db
    .prepare(`SELECT id FROM visitor_sessions WHERE id = ?`)
    .get(sessionId);
  if (!exists) return "no_session";

  db.prepare(`UPDATE visitor_sessions SET tag = ? WHERE id = ?`).run(
    nextTag,
    sessionId,
  );
  return "ok";
}

export function endSession(sessionId: unknown): boolean {
  if (!isValidSessionId(sessionId)) return false;
  if (!getActiveSession(sessionId)) return false;

  db.prepare(
    `UPDATE visitor_sessions SET ended_at = datetime('now') WHERE id = ?`,
  ).run(sessionId);
  db.prepare(
    `INSERT INTO visitor_events (session_id, type) VALUES (?, 'session_end')`,
  ).run(sessionId);

  return true;
}

// Today's activity for the admin panel: sessions from the retention window,
// each with its events in chronological order, ready to render as a timeline.
export function getRecentActivity(): ActivitySession[] {
  const sessions = db
    .prepare(
      `SELECT id, started_at, last_seen_at, ended_at, tag
       FROM visitor_sessions
       WHERE started_at >= datetime('now', '-${RETENTION_HOURS} hours')
       ORDER BY started_at DESC`,
    )
    .all() as {
    id: string;
    started_at: string;
    last_seen_at: string;
    ended_at: string | null;
    tag: string | null;
  }[];

  const eventStmt = db.prepare(
    `SELECT type, post_slug, post_title, created_at
     FROM visitor_events
     WHERE session_id = ?
     ORDER BY created_at ASC`,
  );

  return sessions.map((s) => ({
    sessionId: s.id,
    startedAt: s.started_at,
    lastSeenAt: s.last_seen_at,
    endedAt: s.ended_at,
    active: s.ended_at === null,
    tag: s.tag,
    events: (
      eventStmt.all(s.id) as {
        type: ActivityEventType;
        post_slug: string | null;
        post_title: string | null;
        created_at: string;
      }[]
    ).map((e) => ({
      type: e.type,
      postSlug: e.post_slug,
      postTitle: e.post_title,
      createdAt: e.created_at,
    })),
  }));
}

function sweep(): void {
  try {
    // Sessions that have gone quiet for too long are considered abandoned -
    // visitors don't tell us when they close the tab, so we infer it.
    const stale = db
      .prepare(
        `SELECT id FROM visitor_sessions
         WHERE ended_at IS NULL
           AND last_seen_at <= datetime('now', '-${INACTIVITY_TIMEOUT_SECONDS} seconds')`,
      )
      .all() as { id: string }[];

    for (const { id } of stale) {
      // End the session at its last real activity, not "now", so the
      // timeline reflects when the visitor actually went quiet.
      db.prepare(
        `UPDATE visitor_sessions SET ended_at = last_seen_at WHERE id = ?`,
      ).run(id);
      db.prepare(
        `INSERT INTO visitor_events (session_id, type, created_at)
         SELECT ?, 'session_end', last_seen_at FROM visitor_sessions WHERE id = ?`,
      ).run(id, id);
    }

    // Enforce the retention window so this stays temporary, same-day
    // activity instead of growing into permanent analytics.
    db.prepare(
      `DELETE FROM visitor_events WHERE created_at < datetime('now', '-${RETENTION_HOURS} hours')`,
    ).run();
    db.prepare(
      `DELETE FROM visitor_sessions WHERE started_at < datetime('now', '-${RETENTION_HOURS} hours')`,
    ).run();
  } catch (err) {
    console.error("Activity sweep failed:", err);
  }
}

let sweepTimer: NodeJS.Timeout | undefined;

// Starts the background inactivity/retention sweep. Safe to call once at
// server startup; a second call is a no-op.
export function startActivityCleanup(): void {
  if (sweepTimer) return;
  sweep();
  sweepTimer = setInterval(sweep, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
}
