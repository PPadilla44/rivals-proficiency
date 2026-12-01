import { sql } from "drizzle-orm";
import { events } from "@/db/schema";
import type { AnyDb } from "./board";
import { DASH_TZ, type DashRange } from "./dashboard";
import { SERVER_VISITOR, recordEvent } from "./events";

/** Where a sign-in was started from. Only this label is stored, never the browser's user-agent string. */
export type SignInApp = "instagram" | "facebook" | "tiktok" | "discord" | "other_app" | "browser";

/**
 * Sorts a user-agent string into one of a few labels. Social apps open links in their own embedded browser,
 * where Google refuses sign-in and the sign-in cookie often does not survive the round trip, so knowing how many
 * attempts start there tells a real fix (open in the phone's browser) from a bug in our code.
 */
export function signInApp(userAgent: string | null | undefined): SignInApp {
  const ua = userAgent ?? "";
  if (/Instagram/i.test(ua)) return "instagram";
  if (/FBAN|FBAV|FB_IAB|FBIOS|Messenger/i.test(ua)) return "facebook";
  if (/musical_ly|BytedanceWebview|TikTok|Bytedance/i.test(ua)) return "tiktok";
  // Discord's own in-app browser. Most sign-ins come through Discord links, so this one matters most.
  if (/Discord/i.test(ua)) return "discord";
  // Other embedded browsers: an Android WebView ("; wv)") or an iPhone page with no "Safari" token.
  if (/; wv\)/i.test(ua) || (/iPhone|iPad/i.test(ua) && /AppleWebKit/i.test(ua) && !/Safari/i.test(ua))) return "other_app";
  return "browser";
}

/** A sign-in button was pressed. Never throws: recording must not get in the way of signing in. */
export async function recordSignInStart(db: AnyDb, provider: string, userAgent: string | null | undefined): Promise<void> {
  try {
    await recordEvent(db, {
      name: "sign_in_start",
      visitorId: SERVER_VISITOR,
      props: { provider: provider.replace(/[^a-z0-9_-]/gi, "").slice(0, 20) || "unknown", app: signInApp(userAgent) },
    });
  } catch (e) {
    console.error("sign-in start event failed", e);
  }
}

export type SignInAttempts = {
  /** Pacific days covered, oldest first. */
  days: { day: string; attempts: number; completed: number }[];
  /** Buttons pressed, by provider and by where the browser came from. */
  attempts: { total: number; byProvider: Record<string, number>; byApp: Record<string, number> };
  /** Sign-ins that finished, by provider (new accounts counted separately). */
  completed: { total: number; newAccounts: number; byProvider: Record<string, number> };
  /** Sign-in failures Auth.js reported, by type (for example InvalidCheck). */
  failures: { total: number; byType: Record<string, number> };
  /** Attempts with no matching finished sign-in, as a share of attempts. Rough: a retry counts twice. */
  notCompletedShare: number | null;
  /** The share of attempts that started inside Instagram, Facebook, TikTok or another app's embedded browser. */
  inAppShare: number | null;
};

type Row = Record<string, unknown>;
const rowsOf = (res: unknown): Row[] => (res as { rows?: Row[] }).rows ?? (res as Row[]);
const share = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 1000 : null);

/** Sign-in buttons pressed, sign-ins finished and failures over the range, from the events table. Aggregates only. */
export async function getSignInAttempts(db: AnyDb, range: DashRange, now = new Date()): Promise<SignInAttempts> {
  const dayCount = range === "all" ? 90 : Number(range);
  const since = new Date(now.getTime() - dayCount * 86_400_000).toISOString();
  const end = now.toISOString();
  const res = await db.execute(sql`
    select name, props->>'provider' as provider, props->>'app' as app, props->>'new_user' as new_user,
      case when name = 'problem' then nullif(split_part(props->>'key', ':', 3), '') end as err,
      to_char(created_at at time zone ${DASH_TZ}, 'YYYY-MM-DD') as day, count(*)::int as n
    from ${events}
    where created_at >= ${since}::timestamptz and created_at <= ${end}::timestamptz
      and (name in ('sign_in_start', 'sign_in') or (name = 'problem' and props->>'kind' = 'sign_in_error'))
    group by 1, 2, 3, 4, 5, 6
  `);
  const out: SignInAttempts = {
    days: [],
    attempts: { total: 0, byProvider: {}, byApp: {} },
    completed: { total: 0, newAccounts: 0, byProvider: {} },
    failures: { total: 0, byType: {} },
    notCompletedShare: null,
    inAppShare: null,
  };
  const perDay = new Map<string, { attempts: number; completed: number }>();
  const add = (m: Record<string, number>, k: string, n: number) => void (m[k] = (m[k] ?? 0) + n);
  const bump = (day: string, key: "attempts" | "completed", n: number) => {
    const d = perDay.get(day) ?? { attempts: 0, completed: 0 };
    d[key] += n;
    perDay.set(day, d);
  };
  for (const r of rowsOf(res)) {
    const n = Number(r.n ?? 0);
    const day = String(r.day);
    const provider = typeof r.provider === "string" ? r.provider : "unknown";
    if (r.name === "sign_in_start") {
      out.attempts.total += n;
      add(out.attempts.byProvider, provider, n);
      add(out.attempts.byApp, typeof r.app === "string" ? r.app : "unknown", n);
      bump(day, "attempts", n);
    } else if (r.name === "sign_in") {
      out.completed.total += n;
      if (r.new_user === "true") out.completed.newAccounts += n;
      add(out.completed.byProvider, provider, n);
      bump(day, "completed", n);
    } else {
      out.failures.total += n;
      // The problem's key is "sign_in_error:<provider>:<Type>", so the third part is the Auth.js error type.
      add(out.failures.byType, typeof r.err === "string" ? r.err : "unknown", n);
    }
  }
  out.days = [...perDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([day, v]) => ({ day, ...v }));
  const inApp = (out.attempts.byApp.instagram ?? 0) + (out.attempts.byApp.facebook ?? 0) + (out.attempts.byApp.tiktok ?? 0) + (out.attempts.byApp.discord ?? 0) + (out.attempts.byApp.other_app ?? 0);
  out.inAppShare = share(inApp, out.attempts.total);
  out.notCompletedShare = out.attempts.total > 0 ? Math.max(0, share(out.attempts.total - out.completed.total, out.attempts.total) ?? 0) : null;
  return out;
}
