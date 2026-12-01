import { createSign } from "node:crypto";

/**
 * Google Search Console numbers for the daily digest.
 *
 * Needs GOOGLE_SERVICE_ACCOUNT_JSON (the service account's JSON key file, as
 * one value) in the environment, and that service account added as a user on
 * the Search Console property. Without it, the digest leaves this section out.
 */

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/webmasters/v3";
const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const DOMAIN = "rivalsproficiency.com";

type Fetch = typeof fetch;
type Key = { client_email: string; private_key: string };

export const searchConsoleConfigured = () => !!process.env.GOOGLE_SERVICE_ACCOUNT_JSON;

function readKey(): Key {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON ?? "";
  const key = JSON.parse(raw) as Partial<Key>;
  if (!key.client_email || !key.private_key) throw new Error("service account key is missing client_email or private_key");
  return { client_email: key.client_email, private_key: key.private_key };
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/** The signed request Google exchanges for a short-lived access token. */
export function signJwt(key: Key, now = new Date()): string {
  const iat = Math.floor(now.getTime() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({ iss: key.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 600 }));
  const signature = createSign("RSA-SHA256").update(`${head}.${claims}`).sign(key.private_key);
  return `${head}.${claims}.${b64url(signature)}`;
}

async function json<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) throw new Error(`${what}: ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
  return (await res.json()) as T;
}

type Row = { keys?: string[]; clicks: number; impressions: number; position: number };
export type SearchTotals = { clicks: number; impressions: number; position: number | null };
export type SearchReport = {
  /** Inclusive dates (YYYY-MM-DD) of the 7 days reported. */
  from: string;
  to: string;
  now: SearchTotals;
  before: SearchTotals;
  queries: { query: string; clicks: number; impressions: number; position: number }[];
  pages: { path: string; clicks: number; impressions: number; position: number }[];
};

const day = (d: Date) => d.toISOString().slice(0, 10);
const totals = (rows: Row[] | undefined): SearchTotals => {
  const r = rows?.[0];
  return r ? { clicks: r.clicks, impressions: r.impressions, position: r.position } : { clicks: 0, impressions: 0, position: null };
};

type Opts = { now?: Date; fetchFn?: Fetch; retryDelayMs?: number };
type SearchFilter = { pageRegex?: string; device?: "mobile" | "desktop"; queryEquals?: string };

/** Signs in to Google and finds the property; returns a query helper and a "days ago" date helper. */
async function connect(opts: Opts) {
  const now = opts.now ?? new Date();
  const raw = opts.fetchFn ?? fetch;
  const signal = () => AbortSignal.timeout(8_000);
  const pause = () => new Promise((r) => setTimeout(r, opts.retryDelayMs ?? 750));
  // Google's API sometimes stalls or answers 5xx. Try each request once more before giving up;
  // a 4xx (a wrong key, no access) is final, so it is not repeated.
  const f: Fetch = async (url, init) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await raw(url, { ...init, signal: signal() });
        if (attempt === 0 && (res.status >= 500 || res.status === 429)) {
          await pause();
          continue;
        }
        return res;
      } catch (e) {
        if (attempt > 0) throw e;
        await pause();
      }
    }
  };

  const token = await json<{ access_token: string }>(
    await f(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: signJwt(readKey(), now) }),
    }),
    "Google sign-in",
  );
  const auth = { authorization: `Bearer ${token.access_token}` };

  // The property is either a domain property or a URL one; use whichever this account can see.
  let site = process.env.GSC_SITE_URL;
  if (!site) {
    const list = await json<{ siteEntry?: { siteUrl: string }[] }>(await f(`${API}/sites`, { headers: auth }), "Search Console sites");
    site = list.siteEntry?.map((s) => s.siteUrl).find((u) => u.includes(DOMAIN));
    if (!site) throw new Error("this service account has no access to the Search Console property yet");
  }

  const at = (daysAgo: number) => day(new Date(now.getTime() - daysAgo * 86_400_000));
  // `filter` limits the answer: pages whose address matches a pattern, one device type, or one exact search phrase.
  const query = async (startDate: string, endDate: string, dimensions: string[], rowLimit: number, filter: SearchFilter = {}) => {
    const filters = [
      ...(filter.pageRegex ? [{ dimension: "page", operator: "includingRegex", expression: filter.pageRegex }] : []),
      ...(filter.device ? [{ dimension: "device", operator: "equals", expression: filter.device === "mobile" ? "MOBILE" : "DESKTOP" }] : []),
      ...(filter.queryEquals ? [{ dimension: "query", operator: "equals", expression: filter.queryEquals }] : []),
    ];
    return (
      await json<{ rows?: Row[] }>(
        await f(`${API}/sites/${encodeURIComponent(site)}/searchAnalytics/query`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          // "all" includes the most recent days, which Google still marks as preliminary.
          body: JSON.stringify({
            startDate,
            endDate,
            dimensions,
            rowLimit,
            dataState: "all",
            ...(filters.length ? { dimensionFilterGroups: [{ filters }] } : {}),
          }),
        }),
        "Search Console query",
      )
    ).rows;
  };
  return { at, query };
}

/** The last 7 days of search data ending yesterday, next to the 7 days before. */
export async function getSearchReport(opts: Opts & { device?: "mobile" | "desktop" } = {}): Promise<SearchReport> {
  const { at, query } = await connect(opts);
  const [from, to] = [at(7), at(1)];
  const f: SearchFilter = { device: opts.device };
  const [cur, prev, queries, pages] = await Promise.all([
    query(from, to, [], 1, f),
    query(at(14), at(8), [], 1, f),
    query(from, to, ["query"], 5, f),
    query(from, to, ["page"], 5, f),
  ]);
  return {
    from,
    to,
    now: totals(cur),
    before: totals(prev),
    queries: (queries ?? []).map((r) => ({ query: r.keys?.[0] ?? "", clicks: r.clicks, impressions: r.impressions, position: r.position })),
    pages: (pages ?? []).map((r) => ({
      path: (r.keys?.[0] ?? "").replace(/^https?:\/\/[^/]+/, "") || "/",
      clicks: r.clicks,
      impressions: r.impressions,
      position: r.position,
    })),
  };
}

const shortDate = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** The digest's Google Search section. */
export function searchLines(r: SearchReport): string[] {
  const pos = r.now.position == null ? "none" : r.now.position.toFixed(1);
  return [
    `**Google Search** · 7 days, ${shortDate(r.from)} to ${shortDate(r.to)} (previous 7 days in brackets)`,
    `Clicks ${r.now.clicks} (${r.before.clicks}) · shown ${r.now.impressions} times (${r.before.impressions}) · average position ${pos}`,
    ...r.queries.map((q) => `• "${q.query}": ${q.clicks} clicks of ${q.impressions}, position ${q.position.toFixed(1)}`),
    r.pages.length ? `Pages (average position in brackets): ${r.pages.map((p) => `${p.path} ${p.clicks} of ${p.impressions} (${p.position.toFixed(1)})`).join(", ")}` : `Pages: no data`,
  ];
}

/** Lines for the digest, or a one-line note if Google could not be read. Empty when not set up. */
export async function searchSection(opts: { now?: Date; fetchFn?: Fetch; retryDelayMs?: number } = {}): Promise<string[]> {
  if (!searchConsoleConfigured()) return [];
  try {
    return searchLines(await getSearchReport(opts));
  } catch (e) {
    console.error("search console failed", e);
    return [`**Google Search**`, `Could not be read today (${e instanceof Error ? e.message.slice(0, 120) : "unknown error"})`];
  }
}

/** A site path such as /calculator: it starts with a slash, then letters, digits, hyphens, underscores and slashes only. */
export const validPagePath = (p: string) => /^\/[A-Za-z0-9_/-]{0,99}$/.test(p);

const ctr = (clicks: number, impressions: number) => (impressions > 0 ? Math.round((clicks / impressions) * 1000) / 1000 : null);

export type PageQueries = {
  path: string;
  /** Inclusive dates (YYYY-MM-DD) of the days reported, ending yesterday. */
  from: string;
  to: string;
  totals: SearchTotals & { ctr: number | null };
  /** The searches that showed this page, most shown first (up to 25). */
  queries: { query: string; clicks: number; impressions: number; ctr: number | null; position: number }[];
};

/**
 * The searches behind one page: its own totals and its 25 most-shown queries over the last `days` days ending yesterday
 * (Google returns up to 250 and hides rare ones; they are re-sorted here by how often they were shown, then by clicks).
 * The path must pass validPagePath; it is matched as the whole address, with or without a trailing slash, so
 * /calculator does not pick up other pages that merely start with it.
 */
export async function getPageQueries(path: string, opts: Opts & { days?: number; device?: "mobile" | "desktop" } = {}): Promise<PageQueries> {
  if (!validPagePath(path)) throw new Error("not a page path");
  const days = opts.days ?? 7;
  const { at, query } = await connect(opts);
  const [from, to] = [at(days), at(1)];
  const trimmed = path.replace(/\/+$/, "");
  const regex = `^https?://[^/]+${trimmed}/?$`; // for "/" the trimmed path is empty, which matches the home page
  const f: SearchFilter = { pageRegex: regex, device: opts.device };
  const [total, rows] = await Promise.all([query(from, to, [], 1, f), query(from, to, ["query"], 250, f)]);
  const t = totals(total);
  return {
    path,
    from,
    to,
    totals: { ...t, ctr: ctr(t.clicks, t.impressions) },
    queries: (rows ?? [])
      .map((r) => ({
        query: r.keys?.[0] ?? "",
        clicks: r.clicks,
        impressions: r.impressions,
        ctr: ctr(r.clicks, r.impressions),
        position: r.position,
      }))
      .sort((a, b) => b.impressions - a.impressions || b.clicks - a.clicks)
      .slice(0, 25),
  };
}

/** A search phrase to look up: 1 to 100 characters of letters, digits, spaces and common punctuation. */
export const validQueryText = (q: string) => /^[\p{L}\p{N} '&.,:+_/-]{1,100}$/u.test(q.trim()) && q.trim().length > 0;

export type QueryTrend = {
  query: string;
  from: string;
  to: string;
  totals: SearchTotals & { ctr: number | null };
  /** One entry per day Google reported, oldest first. */
  days: { day: string; clicks: number; impressions: number; position: number }[];
};

/** One exact search phrase over the last `days` days ending yesterday: its totals and a row per day. */
export async function getQueryTrend(phrase: string, opts: Opts & { days?: number; device?: "mobile" | "desktop" } = {}): Promise<QueryTrend> {
  const q = phrase.trim();
  if (!validQueryText(q)) throw new Error("not a search phrase");
  const days = opts.days ?? 28;
  const { at, query } = await connect(opts);
  const [from, to] = [at(days), at(1)];
  const f: SearchFilter = { queryEquals: q.toLowerCase(), device: opts.device };
  const [total, rows] = await Promise.all([query(from, to, [], 1, f), query(from, to, ["date"], days + 5, f)]);
  const t = totals(total);
  return {
    query: q.toLowerCase(),
    from,
    to,
    totals: { ...t, ctr: ctr(t.clicks, t.impressions) },
    days: (rows ?? [])
      .map((r) => ({ day: r.keys?.[0] ?? "", clicks: r.clicks, impressions: r.impressions, position: r.position }))
      .filter((d) => d.day)
      .sort((a, b) => a.day.localeCompare(b.day)),
  };
}

export type SearchDay = { day: string; clicks: number; impressions: number };

/**
 * Clicks and impressions per day for the last `days` days ending yesterday.
 * Days Google has not reported yet are simply missing from the list.
 */
export async function getSearchDaily(opts: Opts & { days?: number } = {}): Promise<SearchDay[]> {
  const { at, query } = await connect(opts);
  const days = opts.days ?? 60;
  const rows = await query(at(days), at(1), ["date"], days + 5);
  return (rows ?? [])
    .map((r) => ({ day: r.keys?.[0] ?? "", clicks: r.clicks, impressions: r.impressions }))
    .filter((d) => d.day)
    .sort((a, b) => a.day.localeCompare(b.day));
}
