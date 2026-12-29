import { and, eq, gte, sql } from "drizzle-orm";
import { events } from "@/db/schema";
import type { AnyDb } from "./board";
import { SERVER_VISITOR, recordEvent } from "./events";
import { SITE_URL } from "@/lib/site-url";

/** Things worth knowing about before players post about them. */
export type ProblemKind =
  | "import_budget" // Anthropic spend limit or credit ran out
  | "import_site_cap" // the site-wide daily screenshot cap was reached
  | "import_failed" // the reader errored or could not be reached
  | "import_unreadable" // the reader answered but nothing usable came back
  | "unknown_hero" // an import named a hero the roster doesn't know (new season?)
  | "server_error" // an unexpected error in a server action
  | "event_flood" // far more tracking events than real traffic would send; recording paused
  | "page_error" // any server error Next.js caught: a page, API route or action crashed
  | "sign_in_error" // sign-in failed inside Auth.js (a provider change, a bad secret)
  | "browser_error"; // the page crashed in a visitor's browser and showed the error screen

export const PROBLEM_LABEL: Record<ProblemKind, string> = {
  import_budget: "Screenshot imports stopped: Anthropic spend limit or credit ran out",
  import_site_cap: "Site-wide daily screenshot cap reached",
  import_failed: "Screenshot reader failed",
  import_unreadable: "Screenshot came back unreadable",
  unknown_hero: "Import saw a hero name the roster doesn't know",
  server_error: "Server error",
  event_flood: "Visitor tracking paused: too many events in the last hour",
  page_error: "Server error on a page or API route",
  sign_in_error: "Sign-in failing",
  browser_error: "Page crashed in a visitor's browser",
};

/** How often each kind may ping the alert channel. */
const ALERT_EVERY_MS: Record<ProblemKind, number> = {
  import_budget: 60 * 60_000,
  import_site_cap: 6 * 60 * 60_000,
  import_failed: 60 * 60_000,
  import_unreadable: 6 * 60 * 60_000,
  unknown_hero: 24 * 60 * 60_000, // per name
  server_error: 60 * 60_000,
  event_flood: 60 * 60_000,
  page_error: 60 * 60_000, // per route
  sign_in_error: 60 * 60_000, // per provider and error type
  browser_error: 60 * 60_000, // per page
};

export type Send = (content: string) => Promise<void>;

/** Post to a Discord (or Slack-compatible) incoming webhook, if one is set. */
export const sendWebhook: Send = async (content) => {
  const url = process.env.ALERT_WEBHOOK_URL;
  if (!url) return;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // Discord reads `content`, Slack reads `text`.
    body: JSON.stringify({ content, text: content, allowed_mentions: { parse: [] } }),
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new Error(`alert webhook ${res.status}`);
};

/**
 * When the database itself is the problem, the usual alert path (record the problem, look for a recent alert) fails
 * and nothing gets posted. This remembers, in memory, when the "database not reachable" alert last went out, so it
 * is still throttled to one an hour per server instance without touching the database.
 */
const DB_DOWN_EVERY_MS = 60 * 60_000;
let lastDbDownAlert = 0;

/** Tests only: forget the last "database not reachable" alert. */
export function resetDbDownAlert(): void {
  lastDbDownAlert = 0;
}

/** A short, safe reason for a database failure, from the error and its causes. Never includes query text or values. */
export function dbReason(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let i = 0; i < 4 && cur; i++) {
    if (typeof cur === "object") {
      const o = cur as { message?: unknown; code?: unknown; cause?: unknown };
      if (typeof o.message === "string") parts.push(o.message);
      if (typeof o.code === "string") parts.push(o.code);
      cur = o.cause;
    } else {
      parts.push(String(cur));
      break;
    }
  }
  const text = parts.join(" ");
  if (/exceeded the quota|\b53000\b/i.test(text)) return "Neon quota exceeded (check usage and plan)";
  if (/password authentication failed|\b28P01\b/i.test(text)) return "database password rejected (check DATABASE_URL and Neon roles)";
  if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|terminat|timeout|timed out|connect/i.test(text)) return "connection to the database failed";
  return "database query failed";
}

/** Send a one-off test message to the alert channel. Throws if it fails. */
export async function sendTestAlert(send: Send = sendWebhook): Promise<void> {
  if (!process.env.ALERT_WEBHOOK_URL && send === sendWebhook) throw new Error("ALERT_WEBHOOK_URL is not set");
  await send(`✅ Proficiency Board: test alert. Problems will post here. ${SITE_URL}/stats`);
}

/**
 * Record a problem for /stats and, at most once per window per kind, ping the
 * alert channel. Never throws: a failing alert must not break the request.
 */
export async function reportProblem(
  db: AnyDb,
  kind: ProblemKind,
  detail?: string,
  opts: {
    now?: Date;
    send?: Send;
    /** Alert separately per value, e.g. per route, instead of once per kind. */
    group?: string;
    /** Only alert once this many of the same problem happen within an hour (default 1). */
    minInHour?: number;
  } = {},
): Promise<{ alerted: boolean }> {
  const now = opts.now ?? new Date();
  // The alert shows a readable message; the stored event keeps a short version.
  const full = detail?.replace(/\s+/g, " ").trim().slice(0, 180) || null;
  const d = full?.slice(0, 40) ?? null;
  const send = opts.send ?? sendWebhook;
  // "db" until the alert is ready to post: anything that throws before then is a database problem, and the
  // post itself must not be retried through the same path.
  let stage: "db" | "send" = "db";
  try {
    // Event props keep at most 40 characters, so the key must fit or the lookup never matches.
    const key = (
      opts.group ? `${kind}:${opts.group}` : kind === "unknown_hero" && d ? `${kind}:${d.toLowerCase()}` : kind
    ).slice(0, 40);
    await recordEvent(db, { name: "problem", visitorId: SERVER_VISITOR, props: { kind, detail: d, key }, at: now });
    const since = new Date(now.getTime() - ALERT_EVERY_MS[kind]);
    const [{ recent }] = await db
      .select({ recent: sql<number>`count(*)::int` })
      .from(events)
      .where(and(eq(events.name, "alert_sent"), gte(events.createdAt, since), sql`${events.props}->>'key' = ${key}`));
    if (recent > 0) return { alerted: false };

    const hour = new Date(now.getTime() - 60 * 60_000);
    if ((opts.minInHour ?? 1) > 1) {
      const [{ same }] = await db
        .select({ same: sql<number>`count(*)::int` })
        .from(events)
        .where(and(eq(events.name, "problem"), gte(events.createdAt, hour), sql`${events.props}->>'key' = ${key}`));
      if (same < (opts.minInHour ?? 1)) return { alerted: false };
    }
    const [{ n }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(events)
      .where(and(eq(events.name, "problem"), gte(events.createdAt, hour), sql`${events.props}->>'kind' = ${kind}`));

    await recordEvent(db, { name: "alert_sent", visitorId: SERVER_VISITOR, props: { kind, key }, at: now });
    const text = `⚠️ Proficiency Board: ${PROBLEM_LABEL[kind]}${full ? ` (${full})` : ""}. ${n} in the last hour. ${SITE_URL}/stats`;
    stage = "send";
    await send(text);
    return { alerted: true };
  } catch (e) {
    console.error("reportProblem failed", kind, e);
    if (stage === "send") return { alerted: false };
    return { alerted: await alertDatabaseDown(e, kind, full, now, send) };
  }
}

/**
 * The database could not record or check the problem, so say so directly. One alert an hour per server instance,
 * whatever the kind: during an outage every problem fails the same way, and one message is enough.
 */
async function alertDatabaseDown(err: unknown, kind: ProblemKind, full: string | null, now: Date, send: Send): Promise<boolean> {
  if (now.getTime() - lastDbDownAlert < DB_DOWN_EVERY_MS && now.getTime() >= lastDbDownAlert) return false;
  lastDbDownAlert = now.getTime();
  try {
    const text = `🛑 Proficiency Board: database not reachable, ${dbReason(err)}. Signed-in users and tracking are affected and other alerts may not arrive. First problem seen: ${PROBLEM_LABEL[kind]}${full ? ` (${full})` : ""}. ${SITE_URL}/stats`;
    await send(text);
    return true;
  } catch (e) {
    console.error("database-down alert failed", e);
    return false;
  }
}

export type ProblemRow = { kind: ProblemKind; label: string; count: number; lastAt: string; lastDetail: string | null };

/** Problems in the last `days` days, most recent first, for /stats. */
export async function getProblems(db: AnyDb, days: number, now = new Date()): Promise<ProblemRow[]> {
  const since = new Date(now.getTime() - days * 86_400_000);
  const rows = await db.execute(sql`
    select props->>'kind' as kind, count(*)::int as count, max(created_at) as last_at,
      (array_agg(props->>'detail' order by created_at desc))[1] as last_detail
    from ${events}
    where name = 'problem' and created_at >= ${since.toISOString()}::timestamptz
    group by 1 order by max(created_at) desc
  `);
  const list = (rows as unknown as { rows?: Record<string, unknown>[] }).rows ?? (rows as unknown as Record<string, unknown>[]);
  return list
    .filter((r) => typeof r.kind === "string" && r.kind in PROBLEM_LABEL)
    .map((r) => ({
      kind: r.kind as ProblemKind,
      label: PROBLEM_LABEL[r.kind as ProblemKind],
      count: Number(r.count ?? 0),
      lastAt: new Date(String(r.last_at)).toISOString(),
      lastDetail: (r.last_detail as string | null) ?? null,
    }));
}
