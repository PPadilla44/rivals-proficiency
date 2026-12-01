import { getDb } from "@/db";
import { getCachedSearch } from "@/app/stats/search-cache";
import { parseDevice, parseRange } from "@/server/dashboard";
import { buildAdminStats, parseView, statsToken, tokenMatches, type PageQueriesPart, type SearchPart } from "@/server/admin-stats";
import { getPageQueries, searchConsoleConfigured, validPagePath } from "@/server/search-console";

const HEADERS = { "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" };
const bad = (error: string) => Response.json({ error }, { status: 400, headers: HEADERS });

/**
 * The /stats numbers as JSON, for reading them away from the site (for example from a phone, through Claude).
 *
 *   GET /api/stats?view=overview|features|sources|cohorts|problems|search  (default: all)&range=7|30|all  (default 7)
 *   Authorization: Bearer <STATS_TOKEN>
 *
 * Add &device=phone|computer to limit overview, features, sources and cohorts to that device's visitors (a visitor
 * is counted as a phone if their browser said so on any event in the window). Site-wide totals such as the number of
 * accounts and links stay as they are, and problems are not split.
 *
 * With view=search you can add &page=/calculator (a site path) to also get that page's own search totals and its top
 * 15 queries, and &days=7|28 (default 7) for how far back that page lookup goes.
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
  if (page !== null) {
    if (view !== "search") return bad("page needs view=search");
    if (!validPagePath(page)) return bad("page must be a site path such as /calculator");
  }

  const pageQueries = async (): Promise<PageQueriesPart> => {
    if (!searchConsoleConfigured()) return { state: "off" };
    try {
      return { state: "ok", ...(await getPageQueries(page ?? "/", { days })) };
    } catch (e) {
      console.error("stats api page queries failed", e);
      return { state: "failed" };
    }
  };
  const search = async (): Promise<SearchPart> => {
    if (!searchConsoleConfigured()) return { state: "off" };
    try {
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
  });
  return Response.json(data, { headers: HEADERS });
}
