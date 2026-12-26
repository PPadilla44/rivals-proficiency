import { and, eq, sql } from "drizzle-orm";
import { events } from "@/db/schema";
import type { AnyDb } from "./board";

/** Events the site records. Anything else is dropped. */
export const EVENT_NAMES = ["visit", "level_set", "import_open", "import_read", "import_save", "sign_in", "identify", "ab", "example_start", "calc", "share", "engaged", "problem", "alert_sent", "digest_sent", "indexnow", "feedback_open", "import_check", "kofi_click", "board_view", "board_cta", "board_link", "exact_prompt", "exact_set", "exact_skip", "sign_in_start", "spotlight_set", "import_gate", "level_tip", "mark_set"] as const;
export type EventName = (typeof EVENT_NAMES)[number];

export type EventProps = Record<string, string | number | boolean | null>;

const NAMES = new Set<string>(EVENT_NAMES);

/** Visitor id for events recorded by the server itself (sign-ins). */
export const SERVER_VISITOR = "server-auth";

/** Keep props small and flat: at most 6 keys, short keys, primitive values. */
export function cleanProps(input: unknown): EventProps | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const out: EventProps = {};
  for (const [k, v] of Object.entries(input).slice(0, 6)) {
    if (!/^[a-z_]{1,24}$/.test(k)) continue;
    if (typeof v === "string") out[k] = v.slice(0, 40);
    else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "boolean" || v === null) out[k] = v;
  }
  return Object.keys(out).length ? out : null;
}

export function isVisitorId(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9-]{8,64}$/.test(v);
}

export async function recordEvent(
  db: AnyDb,
  e: { name: string; visitorId: string; userId?: string | null; props?: unknown; at?: Date },
): Promise<boolean> {
  if (!NAMES.has(e.name) || !isVisitorId(e.visitorId)) return false;
  // "ab" records which half of a test a browser is in; one row per browser and test, first answer wins.
  if (e.name === "ab") {
    const seen = await db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.name, "ab"),
          eq(events.visitorId, e.visitorId),
          sql`${events.props}->>'exp' is not distinct from ${String((e.props as { exp?: unknown } | null)?.exp ?? "")}`,
        ),
      )
      .limit(1);
    if (seen.length) return false;
  }
  // "identify" ties a browser to the account signed in on it; one row per pair.
  if (e.name === "identify") {
    if (!e.userId) return false;
    const seen = await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.name, "identify"), eq(events.visitorId, e.visitorId), eq(events.userId, e.userId)))
      .limit(1);
    if (seen.length) return false;
  }
  await db.insert(events).values({
    name: e.name,
    visitorId: e.visitorId,
    userId: e.userId ?? null,
    props: cleanProps(e.props),
    ...(e.at ? { createdAt: e.at } : {}),
  });
  return true;
}

/**
 * Ceilings on events sent from browsers, per hour. Anyone can call the tracking
 * action, so without these a script could fill the database with fake events.
 * Real use is far below both: a busy visitor sends about one event a minute.
 */
export const EVENT_LIMITS = { visitorPerHour: 300, sitePerHour: 10_000 };

export type EventCeiling =
  | "ok"
  | "visitor" // this browser id is over its hourly limit
  | "site" // the whole site is over its hourly limit (already reported this hour)
  | "site_first"; // the site limit was just reached: report it once

/** Whether one more browser event may be recorded right now. */
export async function eventCeiling(db: AnyDb, visitorId: string, now = new Date()): Promise<EventCeiling> {
  const since = new Date(now.getTime() - 3_600_000);
  const rows = await db.execute(sql`
    select
      count(*) filter (where ${events.visitorId} <> ${SERVER_VISITOR}) as total,
      count(*) filter (where ${events.visitorId} = ${visitorId}) as mine,
      count(*) filter (where ${events.name} = 'problem' and ${events.props}->>'kind' = 'event_flood') as flagged
    from ${events}
    where ${events.createdAt} >= ${since.toISOString()}::timestamptz and ${events.createdAt} <= ${now.toISOString()}::timestamptz
  `);
  const r = (rows as unknown as { rows?: Record<string, unknown>[] }).rows?.[0] ?? (rows as unknown as Record<string, unknown>[])[0];
  if (Number(r?.total ?? 0) >= EVENT_LIMITS.sitePerHour) return Number(r?.flagged ?? 0) > 0 ? "site" : "site_first";
  if (Number(r?.mine ?? 0) >= EVENT_LIMITS.visitorPerHour) return "visitor";
  return "ok";
}

export type Stats = {
  days: number;
  visitors: number;
  interacted: number;
  signedInVisitors: number;
  returning: number;
  signIns: number;
  newAccounts: number;
  levelSets: number;
  /** Every single change, counting each button tap. Equals levelSets for events before October 5, 2026. */
  levelTaps: number;
  importsSaved: number;
  screenshotsRead: number;
  /** People who answered "Did it read your heroes right?" after an import, by answer. */
  importRight: number;
  importOff: number;
  /** People who opened the feedback form, and from where (a person can open it from more than one place). */
  feedbackOpens: number;
  feedbackOpensBy: { header: number; footer: number; link: number; import: number };
  /** People who clicked a Ko-fi link, and from where (a person can click more than one). */
  kofiClicks: number;
  kofiClicksBy: { header: number; footer: number; import: number };
  /** People who could share (3 or more Lords), opened the Share sheet and shared, and the ways: a person can do more than one. */
  shareReady: number;
  shareOpens: number;
  shareOpensBy: { button: number; nudge: number; idle: number };
  shareDone: number;
  shareBy: { share: number; save: number; copy: number };
  /** The weekly-goal test (two spots), counted in people. */
  goal: GoalTest;
  daily: { day: string; visitors: number; interacted: number; levelSets: number; importsSaved: number }[];
  /** Split by phone or computer. Only events recorded with a device are counted. */
  devices: { device: string; visitors: number; interacted: number; signedIn: number; levelSets: number }[];
};

const n = (v: unknown) => Number(v ?? 0);

/** The weekly-goal test: people (not presses) who saw the line, pressed it, and answered each way. */
export type GoalCounts = { seen: number; pressed: number; yes: number; free: number; no: number };
export type GoalTest = { calc: GoalCounts; board: GoalCounts };

const emptyGoal = (): GoalCounts => ({ seen: 0, pressed: 0, yes: 0, free: 0, no: 0 });

/** Counts for the goal test in a window, split by where the line was shown (calculator or board). */
export async function getGoalTest(db: AnyDb, since: Date, until: Date): Promise<GoalTest> {
  const rows = await db.execute(sql`
    select ${events.props}->>'from' as spot, ${events.props}->>'action' as action, ${events.props}->>'answer' as answer,
      count(distinct ${events.visitorId}) as people
    from ${events}
    where ${events.name} = 'calc' and ${events.props}->>'action' in ('goal_seen', 'goal', 'goal_answer')
      and ${events.createdAt} >= ${since.toISOString()}::timestamptz and ${events.createdAt} <= ${until.toISOString()}::timestamptz
    group by 1, 2, 3
  `);
  const list = (rows as unknown as { rows?: Record<string, unknown>[] }).rows ?? (rows as unknown as Record<string, unknown>[]);
  const out: GoalTest = { calc: emptyGoal(), board: emptyGoal() };
  for (const r of list) {
    const spot = r.spot === "calc" || r.spot === "board" ? r.spot : null;
    if (!spot) continue;
    const c = out[spot];
    const people = n(r.people);
    if (r.action === "goal_seen") c.seen += people;
    else if (r.action === "goal") c.pressed += people;
    else if (r.action === "goal_answer" && (r.answer === "yes" || r.answer === "free" || r.answer === "no")) c[r.answer] += people;
  }
  return out;
}

/** Guests who pressed Import and level-entry shortcuts, in people. Not shown anywhere else; read by the digest. */
export type EntryTracking = {
  /** Guests who pressed "Import from screenshots" (which sends them to sign in). */
  gatePressed: number;
  /** Of those, how many had an event as a signed-in visitor at or after the press, in the same window. Rough. */
  gateSignedIn: number;
  /** Saw the one-time tip about typing a level or holding a button. */
  tipShown: number;
  /** Typed a level or jumped by more than one without holding a button. */
  typed: number;
  /** Held a button to count up. */
  held: number;
};

export async function getEntryTracking(db: AnyDb, since: Date, until: Date): Promise<EntryTracking> {
  const rows = await db.execute(sql`
    with w as (
      select * from ${events}
      where ${events.createdAt} >= ${since.toISOString()}::timestamptz and ${events.createdAt} <= ${until.toISOString()}::timestamptz
        and ${events.visitorId} <> ${SERVER_VISITOR}
    )
    select
      (select count(distinct visitor_id) from w where name = 'import_gate') as gate_pressed,
      (select count(distinct g.visitor_id) from w g where g.name = 'import_gate' and exists (
        select 1 from w s where s.visitor_id = g.visitor_id and s.user_id is not null and s.created_at >= g.created_at
      )) as gate_signed_in,
      (select count(distinct visitor_id) from w where name = 'level_tip') as tip_shown,
      (select count(distinct visitor_id) from w where name = 'level_set' and coalesce((props->>'jumps')::int, 0) > 0) as typed,
      (select count(distinct visitor_id) from w where name = 'level_set' and coalesce((props->>'held')::int, 0) > 0) as held
  `);
  const list = (rows as unknown as { rows?: Record<string, unknown>[] }).rows ?? (rows as unknown as Record<string, unknown>[]);
  const r = list[0] ?? {};
  return {
    gatePressed: n(r.gate_pressed),
    gateSignedIn: n(r.gate_signed_in),
    tipShown: n(r.tip_shown),
    typed: n(r.typed),
    held: n(r.held),
  };
}

/** People who used the focus and skip marks, in people. */
export type MarkUsage = { people: number; focus: number; skip: number; cleared: number };

export async function getMarkUsage(db: AnyDb, since: Date, until: Date): Promise<MarkUsage> {
  const rows = await db.execute(sql`
    select
      count(distinct ${events.visitorId}) as people,
      count(distinct ${events.visitorId}) filter (where ${events.props}->>'mark' = 'focus') as focus,
      count(distinct ${events.visitorId}) filter (where ${events.props}->>'mark' = 'skip') as skip,
      count(distinct ${events.visitorId}) filter (where ${events.props}->>'mark' = 'clear') as cleared
    from ${events}
    where ${events.name} = 'mark_set'
      and ${events.visitorId} <> ${SERVER_VISITOR}
      and ${events.createdAt} >= ${since.toISOString()}::timestamptz and ${events.createdAt} <= ${until.toISOString()}::timestamptz
  `);
  const list = (rows as unknown as { rows?: Record<string, unknown>[] }).rows ?? (rows as unknown as Record<string, unknown>[]);
  const r = list[0] ?? {};
  return { people: n(r.people), focus: n(r.focus), skip: n(r.skip), cleared: n(r.cleared) };
}

/** Counts for the last `days` days (UTC). */
export async function getStats(db: AnyDb, days: number, now = new Date()): Promise<Stats> {
  const since = new Date(now.getTime() - days * 86_400_000);
  const rows = await db.execute(sql`
    with e as (select * from ${events} where ${events.createdAt} >= ${since.toISOString()}::timestamptz and ${events.createdAt} <= ${now.toISOString()}::timestamptz)
    select
      (select count(distinct visitor_id) from e where visitor_id <> 'server-auth') as visitors,
      (select count(distinct visitor_id) from e where name in ('level_set', 'import_open', 'import_save')) as interacted,
      (select count(distinct visitor_id) from e where user_id is not null and visitor_id <> 'server-auth') as signed_in_visitors,
      (select count(*) from (
        select visitor_id from e where visitor_id <> 'server-auth'
        group by visitor_id having count(distinct date_trunc('day', created_at)) > 1
      ) r) as returning,
      (select count(*) from e where name = 'sign_in') as sign_ins,
      (select count(*) from e where name = 'sign_in' and props->>'new_user' = 'true') as new_accounts,
      (select coalesce(sum(coalesce((props->>'heroes')::int, 1)), 0) from e where name = 'level_set') as level_sets,
      (select coalesce(sum(coalesce((props->>'taps')::int, (props->>'heroes')::int, 1)), 0) from e where name = 'level_set') as level_taps,
      (select count(*) from e where name = 'import_save') as imports_saved,
      (select coalesce(sum(coalesce((props->>'screenshots')::int, 1)), 0) from e where name = 'import_read') as screenshots_read,
      (select count(distinct visitor_id) from e where name = 'import_check' and props->>'result' = 'right') as import_right,
      (select count(distinct visitor_id) from e where name = 'import_check' and props->>'result' = 'off') as import_off,
      (select count(distinct visitor_id) from e where name = 'feedback_open') as feedback_opens,
      (select count(distinct visitor_id) from e where name = 'feedback_open' and props->>'from' = 'header') as opens_header,
      (select count(distinct visitor_id) from e where name = 'feedback_open' and props->>'from' = 'footer') as opens_footer,
      (select count(distinct visitor_id) from e where name = 'feedback_open' and props->>'from' = 'link') as opens_link,
      (select count(distinct visitor_id) from e where name = 'feedback_open' and props->>'from' = 'import') as opens_import,
      (select count(distinct visitor_id) from e where name = 'kofi_click') as kofi_clicks,
      (select count(distinct visitor_id) from e where name = 'kofi_click' and props->>'from' = 'header') as kofi_header,
      (select count(distinct visitor_id) from e where name = 'kofi_click' and props->>'from' = 'footer') as kofi_footer,
      (select count(distinct visitor_id) from e where name = 'kofi_click' and props->>'from' = 'import') as kofi_import,
      (select count(distinct visitor_id) from e where name = 'share' and props->>'action' = 'ready') as share_ready,
      (select count(distinct visitor_id) from e where name = 'share' and props->>'action' = 'open') as share_opens,
      (select count(distinct visitor_id) from e where name = 'share' and props->>'action' = 'open' and props->>'from' = 'button') as share_open_button,
      (select count(distinct visitor_id) from e where name = 'share' and props->>'action' = 'open' and props->>'from' = 'nudge') as share_open_nudge,
      (select count(distinct visitor_id) from e where name = 'share' and props->>'action' = 'open' and props->>'from' = 'idle') as share_open_idle,
      (select count(distinct visitor_id) from e where name = 'share' and props->>'action' = 'done') as share_done,
      (select count(distinct visitor_id) from e where name = 'share' and props->>'action' = 'done' and props->>'how' = 'share') as share_by_share,
      (select count(distinct visitor_id) from e where name = 'share' and props->>'action' = 'done' and props->>'how' = 'save') as share_by_save,
      (select count(distinct visitor_id) from e where name = 'share' and props->>'action' = 'done' and props->>'how' = 'copy') as share_by_copy
  `);
  const r = (rows as unknown as { rows?: Record<string, unknown>[] }).rows?.[0] ?? (rows as unknown as Record<string, unknown>[])[0];

  const dailyRows = await db.execute(sql`
    select to_char(date_trunc('day', ${events.createdAt}), 'YYYY-MM-DD') as day,
      count(distinct ${events.visitorId}) filter (where ${events.visitorId} <> 'server-auth') as visitors,
      count(distinct ${events.visitorId}) filter (where ${events.name} in ('level_set', 'import_open', 'import_save')) as interacted,
      coalesce(sum(coalesce((${events.props}->>'heroes')::int, 1)) filter (where ${events.name} = 'level_set'), 0) as level_sets,
      count(*) filter (where ${events.name} = 'import_save') as imports_saved
    from ${events} where ${events.createdAt} >= ${since.toISOString()}::timestamptz and ${events.createdAt} <= ${now.toISOString()}::timestamptz
    group by 1 order by 1 desc
  `);
  const list = (dailyRows as unknown as { rows?: Record<string, unknown>[] }).rows ?? (dailyRows as unknown as Record<string, unknown>[]);

  const deviceRows = await db.execute(sql`
    select ${events.props}->>'device' as device,
      count(distinct ${events.visitorId}) as visitors,
      count(distinct ${events.visitorId}) filter (where ${events.name} in ('level_set', 'import_open', 'import_save')) as interacted,
      count(distinct ${events.visitorId}) filter (where ${events.userId} is not null) as signed_in,
      coalesce(sum(coalesce((${events.props}->>'heroes')::int, 1)) filter (where ${events.name} = 'level_set'), 0) as level_sets
    from ${events}
    where ${events.createdAt} >= ${since.toISOString()}::timestamptz and ${events.createdAt} <= ${now.toISOString()}::timestamptz
      and ${events.props}->>'device' in ('mobile', 'desktop')
    group by 1 order by 1
  `);
  const deviceList =
    (deviceRows as unknown as { rows?: Record<string, unknown>[] }).rows ?? (deviceRows as unknown as Record<string, unknown>[]);

  return {
    devices: deviceList.map((d) => ({
      device: String(d.device),
      visitors: n(d.visitors),
      interacted: n(d.interacted),
      signedIn: n(d.signed_in),
      levelSets: n(d.level_sets),
    })),
    days,
    visitors: n(r?.visitors),
    interacted: n(r?.interacted),
    signedInVisitors: n(r?.signed_in_visitors),
    returning: n(r?.returning),
    signIns: n(r?.sign_ins),
    newAccounts: n(r?.new_accounts),
    levelSets: n(r?.level_sets),
    levelTaps: n(r?.level_taps),
    importsSaved: n(r?.imports_saved),
    screenshotsRead: n(r?.screenshots_read),
    importRight: n(r?.import_right),
    importOff: n(r?.import_off),
    feedbackOpens: n(r?.feedback_opens),
    feedbackOpensBy: { header: n(r?.opens_header), footer: n(r?.opens_footer), link: n(r?.opens_link), import: n(r?.opens_import) },
    kofiClicks: n(r?.kofi_clicks),
    kofiClicksBy: { header: n(r?.kofi_header), footer: n(r?.kofi_footer), import: n(r?.kofi_import) },
    shareReady: n(r?.share_ready),
    shareOpens: n(r?.share_opens),
    shareOpensBy: { button: n(r?.share_open_button), nudge: n(r?.share_open_nudge), idle: n(r?.share_open_idle) },
    shareDone: n(r?.share_done),
    shareBy: { share: n(r?.share_by_share), save: n(r?.share_by_save), copy: n(r?.share_by_copy) },
    goal: await getGoalTest(db, since, now),
    daily: list.map((d) => ({
      day: String(d.day),
      visitors: n(d.visitors),
      interacted: n(d.interacted),
      levelSets: n(d.level_sets),
      importsSaved: n(d.imports_saved),
    })),
  };
}

export type Referrer = { ref: string; visitors: number };

/**
 * Where visitors came from in a window, by the site they arrived from
 * ("direct" when there was none). Only visits recorded with a referrer count.
 */
export async function getReferrers(db: AnyDb, since: Date, until = new Date(), limit = 8): Promise<Referrer[]> {
  const rows = await db.execute(sql`
    select ${events.props}->>'ref' as ref, count(distinct ${events.visitorId}) as visitors
    from ${events}
    where ${events.name} in ('visit', 'calc') and ${events.props}->>'ref' is not null
      and ${events.createdAt} >= ${since.toISOString()}::timestamptz and ${events.createdAt} <= ${until.toISOString()}::timestamptz
    group by 1 order by 2 desc, 1 limit ${limit}
  `);
  const list = (rows as unknown as { rows?: Record<string, unknown>[] }).rows ?? (rows as unknown as Record<string, unknown>[]);
  return list.map((r) => ({ ref: String(r.ref), visitors: n(r.visitors) }));
}

/** Referrers for the last `days` days. */
export function getRecentReferrers(db: AnyDb, days: number, limit = 8, now = new Date()): Promise<Referrer[]> {
  return getReferrers(db, new Date(now.getTime() - days * 86_400_000), now, limit);
}
