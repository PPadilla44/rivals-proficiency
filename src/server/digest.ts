import { and, eq, gte, sql } from "drizzle-orm";
import { events, heroLevels, users } from "@/db/schema";
import { HEROES } from "@/lib/heroes";
import { CHAMPION, LORD } from "@/lib/proficiency";
import { SPOTLIGHT_HERO } from "@/lib/site";
import { SITE_URL } from "@/lib/site-url";
import { getProblems, sendWebhook, type Send } from "./alerts";
import { countScans, type AnyDb } from "./board";
import { SERVER_VISITOR, getEntryTracking, getGoalTest, getMarkUsage, getReferrers, getStats, recordEvent, type EntryTracking, type GoalCounts, type GoalTest, type MarkUsage } from "./events";
import { searchSection } from "./search-console";
import { boardLinkLine, getBoardLinkStats } from "./board-link-stats";
import { countFeedback, countFeedbackOpens, type FeedbackCounts } from "./feedback";

const DAY = 86_400_000;
/**
 * A second scheduled digest inside this window is skipped, so the route cannot
 * be used to spam the channel. Digests sent by hand from /stats do not count:
 * one sent at midday must not block the next morning's.
 */
const MIN_GAP_MS = 12 * 60 * 60_000;

const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "0%");
const num = (v: unknown) => Number(v ?? 0);
type Row = Record<string, unknown>;
const rowsOf = (r: unknown): Row[] => (r as { rows?: Row[] }).rows ?? (r as Row[]);

export type Engagement = {
  /** Seen before this window started. */
  returning: number;
  /** Changed a level or used the import, without / with an account. */
  activeGuests: number;
  activeSignedIn: number;
  /** Made exactly one change and did nothing else: tried it and left. */
  oneTap: number;
  /** Updated ten or more heroes: filled in a real board. */
  deep: number;
  /** Changed nothing but read a page (20s open or scrolled), versus left before that. */
  readOnly: number;
  bounced: number;
  /** The same two counts for phones only, where the first screen was reworked on Oct 18. */
  readOnlyPhone: number;
  bouncedPhone: number;
  importOpens: number;
  importOpensFromCard: number;
  importReads: number;
  importWrongScreen: number;
  importSaves: number;
  /** People who answered "Did it read your heroes right?" after a save, by answer. */
  importRight: number;
  importOff: number;
  /** People who clicked a Ko-fi link, by spot. */
  kofiHeader: number;
  kofiFooter: number;
  kofiImport: number;
  /** Visitors who opened the calculator, and who changed something on it. */
  calcViews: number;
  calcUses: number;
  /** Share my board: visitors whose board qualified, who opened the sheet, and who shared, saved or copied. */
  shareReady: number;
  shareOpens: number;
  /** Opens by where they started: the button or the one-time nudge (a person can open from both). */
  shareOpensBy: { button: number; nudge: number; idle: number };
  shareDone: number;
  shareBy: { share: number; save: number; copy: number };
  /** The weekly-goal test: the line shown on the calculator and the board, in people. */
  goal: GoalTest;
  /** Guests who pressed Import before signing in, and who used the typing or holding shortcuts, in people. */
  entry: EntryTracking;
  /** The focus and skip marks, in people. */
  marks: MarkUsage;
};

/** "Could share 5 · opened 2 (button 1, nudge 1, idle nudge 0) · shared 1 (share sheet 1, saved 0, copied 0)". Visitors, except the ways, which count pictures. */
export function shareLine(e: Pick<Engagement, "shareReady" | "shareOpens" | "shareOpensBy" | "shareDone" | "shareBy">): string {
  const from = e.shareOpens ? ` (button ${e.shareOpensBy.button}, nudge ${e.shareOpensBy.nudge}, idle nudge ${e.shareOpensBy.idle})` : "";
  const by = e.shareDone ? ` (share sheet ${e.shareBy.share}, saved ${e.shareBy.save}, copied ${e.shareBy.copy})` : "";
  return `Could share ${e.shareReady} · opened ${e.shareOpens}${from} · shared ${e.shareDone}${by}`;
}

/** "3 new (bugs 1, ideas 2, other 0) · 12 opened the form", or "none". */
export function feedbackLine(c: FeedbackCounts, opened = 0): string {
  const opens = opened ? ` · ${opened} opened the form` : "";
  return c.total ? `${c.total} new (bugs ${c.bug}, ideas ${c.idea}, other ${c.other})${opens} · read them on /stats` : `none${opens}`;
}

/** "Asked "did it read right?": looks right 3 · something's off 1 · 2 of 5 saves had no answer", or "no answers yet". */
export function importCheckLine(right: number, off: number, saves: number): string {
  const lead = `Asked "did it read right?":`;
  if (!right && !off) return `${lead} no answers yet`;
  // Saves and answers are counted differently (events versus people), so never show a negative.
  const quiet = Math.max(0, saves - right - off);
  return `${lead} looks right ${right} · something's off ${off}${quiet ? ` · ${quiet} of ${saves} saves had no answer` : ""}`;
}

/** "Calculator: seen by 40 · pressed 4 (10%) · yes 1 · only if free 2 · no 0", or "not shown yet". */
export function goalSpotLine(label: string, c: GoalCounts): string {
  if (!c.seen && !c.pressed) return `${label}: not shown yet`;
  const pct = c.seen ? ` (${Math.round((c.pressed / c.seen) * 100)}%)` : "";
  return `${label}: seen by ${c.seen} · pressed ${c.pressed}${pct} · yes ${c.yes} · only if free ${c.free} · no ${c.no}`;
}

/** The two spots of the weekly-goal test, one line each. */
export function goalLines(g: GoalTest): string[] {
  return [goalSpotLine("Calculator", g.calc), goalSpotLine("Board", g.board)];
}

/** One line: how many people used the focus and skip marks. */
export function markLines(m: MarkUsage): string[] {
  if (!m.people) return ["Focus and skip marks: no one has used them"];
  return [`Focus and skip marks: used by ${m.people} · focus ${m.focus} · skip ${m.skip} · cleared ${m.cleared}`];
}

/** Two lines: guests pressing Import (which sends them to sign in), and the level-entry shortcuts. */
export function entryLines(e: EntryTracking): string[] {
  const gate = e.gatePressed
    ? `Import before sign-in: guests pressed it ${e.gatePressed} · signed in after ${e.gateSignedIn} (${Math.round((e.gateSignedIn / e.gatePressed) * 100)}%)`
    : "Import before sign-in: no guest has pressed it";
  return [gate, `Level entry: typed or jumped ${e.typed} · held a button ${e.held} · saw the tip ${e.tipShown}`];
}

/** "Ko-fi clicks: header 1 · footer 0 · after an import 2", or "none yet". */
export function kofiLine(header: number, footer: number, afterImport: number): string {
  if (!header && !footer && !afterImport) return "Ko-fi clicks: none yet";
  return `Ko-fi clicks: header ${header} · footer ${footer} · after an import ${afterImport}`;
}

/** How visitors used the board in a window: who stuck, who bounced, and the import funnel. */
export async function getEngagement(db: AnyDb, since: Date, until: Date): Promise<Engagement> {
  const from = since.toISOString();
  const to = until.toISOString();
  const [v] = rowsOf(
    await db.execute(sql`
      with w as (
        select * from ${events}
        where ${events.createdAt} >= ${from}::timestamptz and ${events.createdAt} <= ${to}::timestamptz
          and ${events.visitorId} <> ${SERVER_VISITOR}
      ),
      per as (
        select visitor_id,
          bool_or(user_id is not null) as signed,
          coalesce(sum(coalesce((props->>'taps')::int, (props->>'heroes')::int, 1)) filter (where name = 'level_set'), 0) as taps,
          coalesce(sum(coalesce((props->>'heroes')::int, 1)) filter (where name = 'level_set'), 0) as heroes,
          count(*) filter (where name in ('import_open', 'import_read', 'import_save')) as imports,
          bool_or(name = 'engaged') as engaged,
          max(props->>'device') filter (where props->>'device' in ('mobile', 'desktop')) as device
        from w group by visitor_id
      )
      select
        count(*) filter (where exists (
          select 1 from ${events} old where old.visitor_id = per.visitor_id and old.created_at < ${from}::timestamptz
        )) as returning,
        count(*) filter (where (taps > 0 or imports > 0) and not signed) as active_guests,
        count(*) filter (where (taps > 0 or imports > 0) and signed) as active_signed_in,
        count(*) filter (where taps = 1 and imports = 0) as one_tap,
        count(*) filter (where heroes >= 10) as deep,
        count(*) filter (where taps = 0 and imports = 0 and engaged) as read_only,
        count(*) filter (where taps = 0 and imports = 0 and not engaged) as bounced,
        count(*) filter (where taps = 0 and imports = 0 and engaged and device = 'mobile') as read_only_phone,
        count(*) filter (where taps = 0 and imports = 0 and not engaged and device = 'mobile') as bounced_phone
      from per
    `),
  );
  const [i] = rowsOf(
    await db.execute(sql`
      select
        count(*) filter (where ${events.name} = 'import_open') as opens,
        count(*) filter (where ${events.name} = 'import_open' and ${events.props}->>'from' = 'empty') as from_card,
        coalesce(sum(coalesce((${events.props}->>'screenshots')::int, 1)) filter (where ${events.name} = 'import_read'), 0) as reads,
        count(*) filter (where ${events.name} = 'import_read' and ${events.props}->>'single' = 'true') as wrong_screen,
        count(*) filter (where ${events.name} = 'import_save') as saves,
        count(distinct ${events.visitorId}) filter (where ${events.name} = 'import_check' and ${events.props}->>'result' = 'right') as check_right,
        count(distinct ${events.visitorId}) filter (where ${events.name} = 'import_check' and ${events.props}->>'result' = 'off') as check_off,
        count(distinct ${events.visitorId}) filter (where ${events.name} = 'kofi_click' and ${events.props}->>'from' = 'header') as kofi_header,
        count(distinct ${events.visitorId}) filter (where ${events.name} = 'kofi_click' and ${events.props}->>'from' = 'footer') as kofi_footer,
        count(distinct ${events.visitorId}) filter (where ${events.name} = 'kofi_click' and ${events.props}->>'from' = 'import') as kofi_import,
        count(distinct ${events.visitorId}) filter (where ${events.name} = 'calc' and ${events.props}->>'action' = 'view') as calc_views,
        count(distinct ${events.visitorId}) filter (where ${events.name} = 'calc' and ${events.props}->>'action' = 'use') as calc_uses,
        count(distinct ${events.visitorId}) filter (where ${events.name} = 'share' and ${events.props}->>'action' = 'ready') as share_ready,
        count(distinct ${events.visitorId}) filter (where ${events.name} = 'share' and ${events.props}->>'action' = 'open') as share_opens,
        count(distinct ${events.visitorId}) filter (where ${events.name} = 'share' and ${events.props}->>'action' = 'open' and ${events.props}->>'from' = 'button') as share_open_button,
        count(distinct ${events.visitorId}) filter (where ${events.name} = 'share' and ${events.props}->>'action' = 'open' and ${events.props}->>'from' = 'nudge') as share_open_nudge,
        count(distinct ${events.visitorId}) filter (where ${events.name} = 'share' and ${events.props}->>'action' = 'open' and ${events.props}->>'from' = 'idle') as share_open_idle,
        count(distinct ${events.visitorId}) filter (where ${events.name} = 'share' and ${events.props}->>'action' = 'done') as share_done,
        count(*) filter (where ${events.name} = 'share' and ${events.props}->>'action' = 'done' and ${events.props}->>'how' = 'share') as share_by_share,
        count(*) filter (where ${events.name} = 'share' and ${events.props}->>'action' = 'done' and ${events.props}->>'how' = 'save') as share_by_save,
        count(*) filter (where ${events.name} = 'share' and ${events.props}->>'action' = 'done' and ${events.props}->>'how' = 'copy') as share_by_copy
      from ${events}
      where ${events.createdAt} >= ${from}::timestamptz and ${events.createdAt} <= ${to}::timestamptz
    `),
  );
  return {
    returning: num(v?.returning),
    activeGuests: num(v?.active_guests),
    activeSignedIn: num(v?.active_signed_in),
    oneTap: num(v?.one_tap),
    deep: num(v?.deep),
    readOnly: num(v?.read_only),
    bounced: num(v?.bounced),
    readOnlyPhone: num(v?.read_only_phone),
    bouncedPhone: num(v?.bounced_phone),
    importOpens: num(i?.opens),
    importOpensFromCard: num(i?.from_card),
    importReads: num(i?.reads),
    importWrongScreen: num(i?.wrong_screen),
    importSaves: num(i?.saves),
    importRight: num(i?.check_right),
    importOff: num(i?.check_off),
    kofiHeader: num(i?.kofi_header),
    kofiFooter: num(i?.kofi_footer),
    kofiImport: num(i?.kofi_import),
    calcViews: num(i?.calc_views),
    calcUses: num(i?.calc_uses),
    shareReady: num(i?.share_ready),
    shareOpens: num(i?.share_opens),
    shareOpensBy: { button: num(i?.share_open_button), nudge: num(i?.share_open_nudge), idle: num(i?.share_open_idle) },
    shareDone: num(i?.share_done),
    shareBy: { share: num(i?.share_by_share), save: num(i?.share_by_save), copy: num(i?.share_by_copy) },
    goal: await getGoalTest(db, since, until),
    entry: await getEntryTracking(db, since, until),
    marks: await getMarkUsage(db, since, until),
  };
}

export type NewAccount = { device: string | null; heroes: number; imports: number };

/** Accounts created in a window and what each one did. No names or emails. */
export async function getNewAccounts(db: AnyDb, since: Date, until: Date, limit = 8): Promise<NewAccount[]> {
  const list = rowsOf(
    await db.execute(sql`
      select
        (select max(d.props->>'device') from ${events} d where d.user_id = e.user_id and d.visitor_id <> ${SERVER_VISITOR}) as device,
        (select count(*) from ${heroLevels} h where h.user_id = e.user_id) as heroes,
        (select count(*) from ${events} s where s.user_id = e.user_id and s.name = 'import_save') as imports
      from ${events} e
      where e.name = 'sign_in' and e.props->>'new_user' = 'true' and e.user_id is not null
        and e.created_at >= ${since.toISOString()}::timestamptz and e.created_at <= ${until.toISOString()}::timestamptz
      order by e.created_at limit ${limit}
    `),
  );
  return list.map((r) => ({ device: (r.device as string | null) ?? null, heroes: num(r.heroes), imports: num(r.imports) }));
}

export type NewVisitorRetention = { from: Date; to: Date; visitors: number; kept: number };

/**
 * New visitors first seen between 8 and 1 days ago (so each has had at least a
 * day to come back), and how many came back on another day or signed in. The
 * same measure that decided the example board test: 10% with the example, 3%
 * without.
 */
export async function getNewVisitorRetention(db: AnyDb, now = new Date()): Promise<NewVisitorRetention> {
  const from = new Date(now.getTime() - 8 * DAY);
  const to = new Date(now.getTime() - DAY);
  const [r] = rowsOf(
    await db.execute(sql`
      with firsts as (
        select visitor_id, min(created_at) as first_seen
        from ${events}
        where visitor_id <> ${SERVER_VISITOR} and created_at <= ${now.toISOString()}::timestamptz
        group by visitor_id
      ),
      cohort as (
        select visitor_id from firsts
        where first_seen >= ${from.toISOString()}::timestamptz and first_seen < ${to.toISOString()}::timestamptz
      ),
      per as (
        select c.visitor_id,
          bool_or(e.user_id is not null) as signed,
          count(distinct date_trunc('day', e.created_at)) as days
        from cohort c
        join ${events} e on e.visitor_id = c.visitor_id and e.created_at <= ${now.toISOString()}::timestamptz
        group by c.visitor_id
      )
      select count(*) as visitors, count(*) filter (where signed or days > 1) as kept from per
    `),
  );
  return { from, to, visitors: num(r?.visitors), kept: num(r?.kept) };
}

export function retentionLine(r: NewVisitorRetention): string {
  const day = (d: Date) =>
    d.toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric" });
  return `New visitors first seen ${day(r.from)} to ${day(new Date(r.to.getTime() - 1))}: came back or signed in ${r.kept} of ${r.visitors} (${pct(r.kept, r.visitors)}) · target about 10%`;
}

export type Spotlight = {
  /** People who changed the hero's level in the window, by how they use the site. */
  people: number;
  guests: number;
  signedIn: number;
  /** Every change they made (a button tap or a hold is one change). */
  taps: number;
  /** The level each person ended on, summed up. */
  median: number;
  average: number;
  highest: number;
  lord: number;
  champion: number;
  /** All time: people who changed the level, and accounts that have the hero set (import included). */
  totalPeople: number;
  accounts: number;
  accountAverage: number;
};

/**
 * How a newly released hero is being used: who changed the level, and how far they took it. Guests are counted
 * from the "spotlight_set" event (a person is a browser); accounts from the saved levels, which also include imports.
 */
export async function getSpotlight(db: AnyDb, hero: string, since: Date, until: Date): Promise<Spotlight> {
  const from = since.toISOString();
  const to = until.toISOString();
  const [w] = rowsOf(
    await db.execute(sql`
      with s as (
        select ${events.visitorId} as visitor_id, ${events.props} as props, ${events.createdAt} as created_at
        from ${events}
        where ${events.name} = 'spotlight_set' and ${events.props}->>'hero' = ${hero}
          and ${events.createdAt} >= ${from}::timestamptz and ${events.createdAt} <= ${to}::timestamptz
      ),
      latest as (
        select distinct on (visitor_id) visitor_id, (props->>'level')::int as level, props->>'mode' as mode
        from s
        order by visitor_id, created_at desc
      )
      select
        count(*) as people,
        count(*) filter (where mode = 'guest') as guests,
        count(*) filter (where mode is distinct from 'guest') as signed_in,
        coalesce(percentile_cont(0.5) within group (order by level), 0) as median,
        coalesce(avg(level), 0) as average,
        coalesce(max(level), 0) as highest,
        count(*) filter (where level >= ${LORD}) as lord,
        count(*) filter (where level >= ${CHAMPION}) as champion,
        (select coalesce(sum(coalesce((props->>'taps')::int, 1)), 0) from s) as taps
      from latest
    `),
  );
  const [t] = rowsOf(
    await db.execute(sql`
      select count(distinct ${events.visitorId}) as people from ${events}
      where ${events.name} = 'spotlight_set' and ${events.props}->>'hero' = ${hero}
        and ${events.createdAt} <= ${to}::timestamptz
    `),
  );
  const [a] = rowsOf(
    await db.execute(sql`
      select count(*) as accounts, coalesce(avg(${heroLevels.level}), 0) as average
      from ${heroLevels} where ${heroLevels.heroId} = ${hero}
    `),
  );
  return {
    people: num(w?.people),
    guests: num(w?.guests),
    signedIn: num(w?.signed_in),
    taps: num(w?.taps),
    median: num(w?.median),
    average: num(w?.average),
    highest: num(w?.highest),
    lord: num(w?.lord),
    champion: num(w?.champion),
    totalPeople: num(t?.people),
    accounts: num(a?.accounts),
    accountAverage: num(a?.average),
  };
}

const oneDecimal = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

/** The "New hero" block of the daily message. */
export function spotlightLines(name: string, s: Spotlight): string[] {
  const head = `**New hero: ${name}**`;
  if (!s.totalPeople && !s.accounts) return [head, `No level changes yet`];
  const each = s.people ? oneDecimal(Math.round((s.taps / s.people) * 10) / 10) : "0";
  return [
    head,
    `${s.people} ${s.people === 1 ? "person" : "people"} changed the level (guests ${s.guests}, signed in ${s.signedIn}) · ${each} ${each === "1" ? "change" : "changes"} each`,
    s.people
      ? `Level they ended on: middle ${oneDecimal(Math.round(s.median * 10) / 10)}, average ${oneDecimal(Math.round(s.average * 10) / 10)}, highest ${s.highest} · ${s.lord} at Lord (${LORD}+) or higher · ${s.champion} at Champion (${CHAMPION}+)`
      : `Level they ended on: nobody in this window`,
    `Since launch: ${s.totalPeople} ${s.totalPeople === 1 ? "person" : "people"} changed it · ${s.accounts} account${s.accounts === 1 ? "" : "s"} ${s.accounts === 1 ? "has" : "have"} it set${s.accounts ? `, average level ${oneDecimal(Math.round(s.accountAverage * 10) / 10)}` : ""}`,
  ];
}

const DEVICE_LABEL: Record<string, string> = { mobile: "phone", desktop: "computer" };

/**
 * The daily summary: the last 24 hours next to the 24 hours before, grouped so
 * it reads top to bottom as traffic, behaviour, accounts, import, health.
 */
export async function buildDigest(
  db: AnyDb,
  opts: { now?: Date; cap?: number; search?: () => Promise<string[]> } = {},
): Promise<string> {
  const now = opts.now ?? new Date();
  const dayAgo = new Date(now.getTime() - DAY);
  const spotlightName = SPOTLIGHT_HERO ? HEROES.find((h) => h.id === SPOTLIGHT_HERO)?.name : undefined;
  const [kept, search, today, before, week, refs, eng, fresh, problems, reads, [{ accounts }], notes, notesOpened, link, spotlight] = await Promise.all([
    getNewVisitorRetention(db, now),
    (opts.search ?? (() => searchSection({ now })))(),
    getStats(db, 1, now),
    getStats(db, 1, dayAgo),
    getStats(db, 7, now),
    getReferrers(db, dayAgo, now, 6),
    getEngagement(db, dayAgo, now),
    getNewAccounts(db, dayAgo, now),
    getProblems(db, 1, now),
    countScans(db, dayAgo),
    db.select({ accounts: sql<number>`count(*)::int` }).from(users),
    countFeedback(db, dayAgo, now),
    countFeedbackOpens(db, dayAgo, now),
    getBoardLinkStats(db, dayAgo, now),
    SPOTLIGHT_HERO && spotlightName ? getSpotlight(db, SPOTLIGHT_HERO, dayAgo, now) : Promise.resolve(null),
  ]);

  const device = (d: string) => today.devices.find((x) => x.device === d)?.visitors ?? 0;
  const when = now.toLocaleString("en-US", { timeZone: "America/Los_Angeles", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const tapsPerHero = today.levelSets ? (today.levelTaps / today.levelSets).toFixed(1) : "0";
  // Oldest first, so the trend reads left to right. Days are UTC; a 7-day window touches 8 of them, so keep the last 7.
  const trend = [...week.daily]
    .reverse()
    .map((d) => d.visitors)
    .slice(-7);

  const lines = [
    `📊 **Proficiency Board** · 24 hours to ${when} PT (previous 24 hours in brackets)`,
    ``,
    `**Traffic**`,
    `Visitors ${today.visitors} (${before.visitors}) · returning ${eng.returning} · phone ${device("mobile")}, computer ${device("desktop")}`,
    `From: ${refs.length ? refs.map((r) => `${r.ref} ${r.visitors}`).join(", ") : "not recorded yet"}`,
    `Visitors by day, last 7 (today so far is last): ${trend.length ? trend.join(", ") : "no data"}`,
    ``,
    `**What they did**`,
    `Interacted ${today.interacted}, ${pct(today.interacted, today.visitors)} (${before.interacted}, ${pct(before.interacted, before.visitors)}) · guests ${eng.activeGuests}, signed in ${eng.activeSignedIn}`,
    `One change and left ${eng.oneTap} · updated 10+ heroes ${eng.deep}`,
    `Changed nothing: read the page ${eng.readOnly} · left within 20 seconds ${eng.bounced} · on phones: read ${eng.readOnlyPhone} · left ${eng.bouncedPhone}`,
    `Heroes updated ${today.levelSets} (${before.levelSets}) · ${tapsPerHero} changes per hero (1.0 means typed or held, higher means repeated taps)`,
    ``,
    ...(spotlight && spotlightName ? [...spotlightLines(spotlightName, spotlight), ``] : []),
    `**Accounts**`,
    `New ${today.newAccounts} (${before.newAccounts}) · ${accounts} in total`,
    ...fresh.map(
      (a) =>
        `• ${DEVICE_LABEL[a.device ?? ""] ?? "device unknown"}, ${a.heroes} hero${a.heroes === 1 ? "" : "es"} set${a.imports ? `, ${a.imports} import${a.imports === 1 ? "" : "s"}` : ""}`,
    ),
    ``,
    `**Import**`,
    `Opened ${eng.importOpens} (${eng.importOpensFromCard} from the card) · screenshots read ${eng.importReads} · saved ${eng.importSaves} · wrong screen ${eng.importWrongScreen} · cap ${reads}${opts.cap ? ` of ${opts.cap}` : ""}`,
    importCheckLine(eng.importRight, eng.importOff, eng.importSaves),
    ``,
    `**Calculator**`,
    `Opened by ${eng.calcViews} · used by ${eng.calcUses}`,
    ``,
    `**Weekly goal test** (a line that says "coming soon", then asks about $5 a month)`,
    ...goalLines(eng.goal),
    ``,
    `**Import gate, level entry and marks** (in people)`,
    ...entryLines(eng.entry),
    ...markLines(eng.marks),
    ``,
    `**Feedback**`,
    feedbackLine(notes, notesOpened),
    kofiLine(eng.kofiHeader, eng.kofiFooter, eng.kofiImport),
    ``,
    `**Share image**`,
    shareLine(eng),
    ``,
    `**Board link**`,
    ...boardLinkLine(link),
    ``,
    `**Keeping new visitors**`,
    retentionLine(kept),
    ...(search.length ? [``, ...search] : []),
    ``,
    `**Health**`,
    `Problems: ${problems.length ? problems.map((p) => `${p.label} x${p.count}`).join("; ") : "none"}`,
    `${SITE_URL}/stats`,
  ];
  return lines.join("\n");
}

/**
 * Discord refuses messages over 2,000 characters, so a long digest goes out
 * as several, split between sections (blank lines), never mid-section.
 */
export function splitForDiscord(text: string, max = 1900): string[] {
  const out: string[] = [];
  let cur = "";
  for (const section of text.split("\n\n")) {
    const piece = section.slice(0, max);
    if (cur && cur.length + 2 + piece.length > max) {
      out.push(cur);
      cur = piece;
    } else {
      cur = cur ? `${cur}\n\n${piece}` : piece;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export type DigestResult = { sent: boolean; reason?: "too_soon" | "no_webhook" | "failed"; text?: string };

/**
 * Post the daily digest to the alert channel. Skipped when one already went
 * out in the last 12 hours, unless `force` (the admin button on /stats).
 */
export async function sendDailyDigest(
  db: AnyDb,
  opts: { now?: Date; send?: Send; force?: boolean; cap?: number } = {},
): Promise<DigestResult> {
  const now = opts.now ?? new Date();
  if (!opts.send && !process.env.ALERT_WEBHOOK_URL) return { sent: false, reason: "no_webhook" };
  if (!opts.force) {
    const [{ recent }] = await db
      .select({ recent: sql<number>`count(*)::int` })
      .from(events)
      .where(
        and(
          eq(events.name, "digest_sent"),
          gte(events.createdAt, new Date(now.getTime() - MIN_GAP_MS)),
          sql`${events.props}->>'manual' is distinct from 'true'`,
        ),
      );
    if (recent > 0) return { sent: false, reason: "too_soon" };
  }
  const text = await buildDigest(db, { now, cap: opts.cap });
  try {
    // Record first: if two requests race, the second sees this row and skips.
    await recordEvent(db, { name: "digest_sent", visitorId: SERVER_VISITOR, props: { manual: !!opts.force }, at: now });
    for (const part of splitForDiscord(text)) await (opts.send ?? sendWebhook)(part);
    return { sent: true, text };
  } catch (e) {
    console.error("daily digest failed", e);
    return { sent: false, reason: "failed", text };
  }
}
