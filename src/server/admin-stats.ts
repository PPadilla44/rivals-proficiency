import { createHash, timingSafeEqual } from "node:crypto";
import type { AnyDb } from "./board";
import { getCohorts, getDashboard, getSources, type CohortWeek, type DashRange, type Dashboard, type Device, type Sources } from "./dashboard";
import { getFeatures, type Features } from "./features";
import { getProblems, type ProblemRow } from "./alerts";
import { getSignInAttempts, type SignInAttempts } from "./signin-attempts";
import type { PageQueries, QueryTrend, SearchReport } from "./search-console";

/** A token shorter than this is treated as not set, so the route cannot be left guarded by a weak one. */
export const MIN_TOKEN_LENGTH = 24;

export const STATS_VIEWS = ["overview", "features", "sources", "cohorts", "problems", "search", "signin"] as const;
export type StatsView = (typeof STATS_VIEWS)[number];

/** `?view=` is one of the views, or anything else (or nothing) for all of them. */
export const parseView = (v: unknown): StatsView | "all" => ((STATS_VIEWS as readonly string[]).includes(v as string) ? (v as StatsView) : "all");

/** The configured token, or null when the route is off (unset or too short). */
export function statsToken(env: Record<string, string | undefined> = process.env): string | null {
  const t = env.STATS_TOKEN?.trim();
  return t && t.length >= MIN_TOKEN_LENGTH ? t : null;
}

/**
 * True when the Authorization header is exactly "Bearer <token>". Both sides are hashed first so the
 * comparison takes the same time whatever the lengths, and a wrong guess reveals nothing about the real token.
 */
export function tokenMatches(header: string | null, token: string): boolean {
  const given = header?.startsWith("Bearer ") ? header.slice(7) : "";
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(token).digest();
  return timingSafeEqual(a, b) && given.length > 0;
}

export type SearchPart =
  | { state: "ok"; report: SearchReport; daily: { day: string; clicks: number; impressions: number }[] }
  /** With a device filter only the 7-day report is read (live, not cached), so there is no daily series. */
  | { state: "ok"; report: SearchReport; daily?: undefined }
  | { state: "off" | "failed" };

/** One page's own search totals and top queries, for `?view=search&page=/calculator`. */
export type PageQueriesPart = ({ state: "ok" } & PageQueries) | { state: "off" | "failed" };

/** One exact search phrase over time, for `?view=search&query=marvel rivals proficiency tracker`. */
export type QueryTrendPart = ({ state: "ok" } & QueryTrend) | { state: "off" | "failed" };

export type AdminStats = {
  generatedAt: string;
  range: DashRange;
  /** Set when the overview, features, sources and cohorts views were limited to one device; absent means everyone. */
  device?: "phone" | "computer";
  /** Same rules as /stats: Pacific days, admin accounts and browsers and the server left out. */
  overview?: Dashboard;
  features?: Features;
  sources?: Sources;
  cohorts?: CohortWeek[];
  problems?: ProblemRow[];
  /** Sign-in buttons pressed, sign-ins finished and failures, with how many started in an app's embedded browser. */
  signin?: SignInAttempts;
  search?: SearchPart;
  /** Only when a page was asked for. */
  pageQueries?: PageQueriesPart;
  /** Only when a search phrase was asked for. */
  queryTrend?: QueryTrendPart;
};

/**
 * The /stats numbers as one JSON object. It calls the same functions the pages do, so the owner exclusion and
 * every definition match the dashboard exactly. Everything returned is a count or a label: no emails, names or
 * visitor ids (the per-visitor pages are not part of this).
 */
export async function buildAdminStats(
  db: AnyDb,
  opts: {
    view: StatsView | "all";
    range: DashRange;
    now?: Date;
    /** Limits overview, features, sources and cohorts to one device's visitors. Problems are not split; for search the device applies to the page and phrase lookups and the 7-day report. */
    device?: Device;
    search?: () => Promise<SearchPart>;
    pageQueries?: () => Promise<PageQueriesPart>;
    queryTrend?: () => Promise<QueryTrendPart>;
  },
): Promise<AdminStats> {
  const now = opts.now ?? new Date();
  const want = (v: StatsView) => opts.view === "all" || opts.view === v;
  const out: AdminStats = { generatedAt: now.toISOString(), range: opts.range };
  if (opts.device) out.device = opts.device === "mobile" ? "phone" : "computer";
  const problemDays = opts.range === "all" ? 60 : Number(opts.range);

  const jobs: Promise<void>[] = [];
  if (want("overview")) jobs.push(getDashboard(db, opts.range, now, opts.device).then((d) => void (out.overview = d)));
  if (want("features")) jobs.push(getFeatures(db, opts.range, now, 8, opts.device).then((d) => void (out.features = d)));
  if (want("sources")) jobs.push(getSources(db, opts.range, now, opts.device).then((d) => void (out.sources = d)));
  if (want("cohorts")) jobs.push(getCohorts(db, now, 8, opts.device).then((d) => void (out.cohorts = d)));
  if (want("problems")) jobs.push(getProblems(db, problemDays, now).then((d) => void (out.problems = d)));
  if (want("signin")) jobs.push(getSignInAttempts(db, opts.range, now).then((d) => void (out.signin = d)));
  if (want("search") && opts.search) jobs.push(opts.search().then((d) => void (out.search = d)));
  if (opts.pageQueries) jobs.push(opts.pageQueries().then((d) => void (out.pageQueries = d)));
  if (opts.queryTrend) jobs.push(opts.queryTrend().then((d) => void (out.queryTrend = d)));
  await Promise.all(jobs);
  return out;
}
