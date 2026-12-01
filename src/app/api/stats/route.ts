import { getDb } from "@/db";
import { getCachedSearch } from "@/app/stats/search-cache";
import { parseDevice, parseRange } from "@/server/dashboard";
import { buildAdminStats, parseView, statsToken, tokenMatches, type PageQueriesPart, type QueryTrendPart, type SearchPart } from "@/server/admin-stats";
import { getPageQueries, getQueryTrend, getSearchReport, searchConsoleConfigured, validPagePath, validQueryText } from "@/server/search-console";

const HEADERS = { "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" };
const bad = (error: string) => Response.json({ error }, { status: 400, headers: HEADERS });

/**
 * The /stats numbers as JSON, for reading them away from the site (for example from a phone, through Claude).
 *
 *   GET /api/stats?view=overview|features|sources|cohorts|problems|signin|search  (default: all)&range=7|30|all  (default 7)
 *   Authorization: Bearer <STATS_TOKEN>
 *
 * Add &device=phone|computer to limit overview, features, sources and cohorts to that device's visitors (a visitor
 * is counted as a phone if their browser said so on any event in the window). Site-wide totals such as the number of
 * accounts and links stay as they are, and problems are not split.
 *
 * With view=search you can add &page=/calculator (a site path) to also get that page's own search totals and its 25
 * most-shown queries, and &days=7|28 (default 7) for how far back that page lookup goes. Add &query=some phrase to get
 * that exact search's totals and a row per day over 28 days (or &days=7). &device= also limits these search answers
 * (and the 7-day report, which is then read live instead of from the 6-hour cache) to phone or computer searches.
 *
 * Off (404) until STATS_TOKEN is set in Vercel to something at least 24 characters long. Aggregates only, with the
 * same owner exclusion as /stats. The token goes in a header, never in the URL, so it stays out of logs and history.
 */
export async function GET(req: Request) {
  const token = statsToken();
  if (!token || !process.env.DATABASE_URL) return new Response("Not found", { status: 404, headers: HEADERS });
  if (!tokenMatches(req.headers.get("authorization"), token)) {
    return new Response("Unauthorized", { status: 401, headers: { ...HEADERS, "www-authenticate": "Bearer" } });
  }

  const url = new URL(req.url);
  const view = parseView(url.searchParams.get("view"));
  const page = url.searchParams.get("page");
  const days = url.searchParams.get("days") === "28" ? 28 : 7;
  const deviceParam = url.searchParams.get("device");
  const device = parseDevice(deviceParam);
  if (deviceParam !== null && !device) return bad("device must be phone or computer");
  const phrase = url.searchParams.get("query");
  if (page !== null) {
    if (view !== "search") return bad("page needs view=search");
    if (!validPagePath(page)) return bad("page must be a site path such as /calculator");
  }
  if (phrase !== null) {
    if (view !== "search") return bad("query needs view=search");
    if (!validQueryText(phrase)) return bad("query must be 1 to 100 letters, digits, spaces or simple punctuation");
  }

  const pageQueries = async (): Promise<PageQueriesPart> => {
    if (!searchConsoleConfigured()) return { state: "off" };
    try {
      return { state: "ok", ...(await getPageQueries(page ?? "/", { days, device })) };
    } catch (e) {
      console.error("stats api page queries failed", e);
      return { state: "failed" };
    }
  };
  const queryTrend = async (): Promise<QueryTrendPart> => {
    if (!searchConsoleConfigured()) return { state: "off" };
    try {
      return { state: "ok", ...(await getQueryTrend(phrase ?? "", { days: url.searchParams.get("days") === "7" ? 7 : 28, device })) };
    } catch (e) {
      console.error("stats api query trend failed", e);
      return { state: "failed" };
    }
  };
  const search = async (): Promise<SearchPart> => {
    if (!searchConsoleConfigured()) return { state: "off" };
    try {
      if (device) return { state: "ok", report: await getSearchReport({ device }) };
      const { report, daily } = await getCachedSearch();
      return { state: "ok", report, daily };
    } catch (e) {
      console.error("stats api search failed", e);
      return { state: "failed" };
    }
  };

  const data = await buildAdminStats(getDb(), {
    view,
    range: parseRange(url.searchParams.get("range")),
    device,
    search,
    pageQueries: page !== null ? pageQueries : undefined,
    queryTrend: phrase !== null ? queryTrend : undefined,
  });
  return Response.json(data, { headers: HEADERS });
}
