import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "@/db/schema";
import type { AnyDb } from "@/server/board";
import { recordEvent } from "@/server/events";
import { MIN_TOKEN_LENGTH, buildAdminStats, parseView, statsToken, tokenMatches } from "@/server/admin-stats";

let db: AnyDb;
vi.mock("@/db", () => ({ getDb: () => db }));
// unstable_cache needs the Next runtime, which tests do not have.
vi.mock("@/app/stats/search-cache", () => ({ getCachedSearch: async () => ({ report: { fake: true }, daily: [] }) }));

const TOKEN = "t".repeat(MIN_TOKEN_LENGTH) + "-secret";
const old = { admins: process.env.ADMIN_EMAILS, token: process.env.STATS_TOKEN, db: process.env.DATABASE_URL, g: process.env.GOOGLE_SERVICE_ACCOUNT_JSON };

beforeEach(async () => {
  process.env.ADMIN_EMAILS = "boss@example.com";
  process.env.STATS_TOKEN = TOKEN;
  process.env.DATABASE_URL = "postgres://test";
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  const pg = drizzle(new PGlite(), { schema });
  await migrate(pg, { migrationsFolder: "./drizzle" });
  await pg.insert(schema.users).values([
    { id: "boss", name: "Boss Person", email: "boss@example.com" },
    { id: "u1", name: "Player One", email: "player1@example.com" },
  ]);
  db = pg as unknown as AnyDb;
});
afterEach(() => {
  vi.unstubAllGlobals();
  const restore = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
  restore("ADMIN_EMAILS", old.admins);
  restore("STATS_TOKEN", old.token);
  restore("DATABASE_URL", old.db);
  restore("GOOGLE_SERVICE_ACCOUNT_JSON", old.g);
});

const now = new Date("2026-11-20T20:00:00Z");
const ev = (name: string, visitorId: string, when: string, extra: Record<string, unknown> = {}) =>
  recordEvent(db, { name: name as never, visitorId, at: new Date(when), ...extra } as never);

async function seed() {
  await ev("visit", "visitor-aaaa-1111", "2026-11-19T20:00:00Z", { props: { device: "mobile", ref: "google.com" } });
  await ev("level_set", "visitor-aaaa-1111", "2026-11-19T20:05:00Z");
  await ev("identify", "visitor-aaaa-1111", "2026-11-19T20:06:00Z", { userId: "u1" });
  await ev("visit", "visitor-bbbb-2222", "2026-11-19T21:00:00Z", { props: { device: "desktop", ref: "direct" } });
  // The owner's browser: must not be counted anywhere.
  await ev("visit", "owner-phone-9999", "2026-11-19T22:00:00Z", { props: { device: "mobile", ref: "direct" } });
  await ev("level_set", "owner-phone-9999", "2026-11-19T22:05:00Z");
  await ev("identify", "owner-phone-9999", "2026-11-19T22:06:00Z", { userId: "boss" });
}

describe("stats token", () => {
  it("is off when unset or shorter than the minimum", () => {
    expect(statsToken({})).toBeNull();
    expect(statsToken({ STATS_TOKEN: "short" })).toBeNull();
    expect(statsToken({ STATS_TOKEN: "x".repeat(MIN_TOKEN_LENGTH) })).toBe("x".repeat(MIN_TOKEN_LENGTH));
  });

  it("matches only an exact Bearer header", () => {
    expect(tokenMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(tokenMatches(`Bearer ${TOKEN.slice(1)}`, TOKEN)).toBe(false);
    expect(tokenMatches(TOKEN, TOKEN)).toBe(false);
    expect(tokenMatches(`bearer ${TOKEN}`, TOKEN)).toBe(false);
    expect(tokenMatches("Bearer ", TOKEN)).toBe(false);
    expect(tokenMatches(null, TOKEN)).toBe(false);
  });

  it("reads the view, with every unknown value meaning all", () => {
    expect(parseView("features")).toBe("features");
    expect(parseView("visitors")).toBe("all");
    expect(parseView(null)).toBe("all");
  });
});

describe("buildAdminStats", () => {
  it("returns only the view asked for", async () => {
    await seed();
    const one = await buildAdminStats(db, { view: "features", range: "7", now });
    expect(Object.keys(one).sort()).toEqual(["features", "generatedAt", "range"]);
    const all = await buildAdminStats(db, { view: "all", range: "7", now, search: async () => ({ state: "off" }) });
    expect(Object.keys(all).sort()).toEqual(["cohorts", "features", "generatedAt", "overview", "problems", "range", "search", "signin", "sources"]);
  });

  it("matches the dashboard and leaves the owner out", async () => {
    await seed();
    const { overview } = await buildAdminStats(db, { view: "overview", range: "7", now });
    expect(overview?.now.visitors).toBe(2);
    expect(overview?.now.interacted).toBe(1);
    expect(overview?.ownerVisitorsLeftOut).toBeGreaterThan(0);
  });

  it("holds no emails, names or visitor ids", async () => {
    await seed();
    const all = await buildAdminStats(db, { view: "all", range: "all", now, search: async () => ({ state: "off" }) });
    const text = JSON.stringify(all).toLowerCase();
    for (const secret of ["example.com", "boss person", "player one", "visitor-aaaa", "visitor-bbbb", "owner-phone"]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("GET /api/stats", () => {
  const call = async (headers: Record<string, string> = {}, query = "") => {
    const { GET } = await import("@/app/api/stats/route");
    return GET(new Request(`https://example.test/api/stats${query}`, { headers }));
  };

  it("is a 404 until a long enough token is set", async () => {
    delete process.env.STATS_TOKEN;
    expect((await call({ authorization: `Bearer ${TOKEN}` })).status).toBe(404);
    process.env.STATS_TOKEN = "too-short";
    expect((await call({ authorization: "Bearer too-short" })).status).toBe(404);
  });

  it("refuses a missing or wrong token the same way", async () => {
    const none = await call();
    const wrong = await call({ authorization: "Bearer nope" });
    expect([none.status, wrong.status]).toEqual([401, 401]);
    expect(await none.text()).toBe(await wrong.text());
    expect(none.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("does not accept the token in the URL", async () => {
    expect((await call({}, `?token=${TOKEN}`)).status).toBe(401);
  });

  it("answers with JSON that is never cached or indexed", async () => {
    await seed();
    const res = await call({ authorization: `Bearer ${TOKEN}` }, "?view=overview&range=7");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toContain("noindex");
    const body = await res.json();
    expect(body.overview.range).toBe("7");
    expect(body.features).toBeUndefined();
  });

  it("says when Search Console is not set up instead of failing", async () => {
    const res = await call({ authorization: `Bearer ${TOKEN}` }, "?view=search");
    expect((await res.json()).search).toEqual({ state: "off" });
  });

  it("only takes a page with view=search, and only a plain site path", async () => {
    const auth = { authorization: `Bearer ${TOKEN}` };
    expect((await call(auth, "?view=overview&page=/calculator")).status).toBe(400);
    expect((await call(auth, "?page=/calculator")).status).toBe(400);
    for (const page of ["calculator", "/calc?x=1", "/a b", "/x$", "//evil.example"]) {
      const res = await call(auth, `?view=search&page=${encodeURIComponent(page)}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
  });

  it("answers a page lookup with off when Search Console is not set up", async () => {
    const res = await call({ authorization: `Bearer ${TOKEN}` }, "?view=search&page=/calculator");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.pageQueries).toEqual({ state: "off" });
    expect(body.search).toEqual({ state: "off" });
  });

  it("returns a page's totals and queries from Search Console, and nothing without a page", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({
      client_email: "x@example.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    });
    const bodies: { dimensions?: string[]; dimensionFilterGroups?: unknown }[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const ok = (d: unknown) => new Response(JSON.stringify(d), { status: 200 });
      if (url.includes("oauth2.googleapis.com")) return ok({ access_token: "tok" });
      if (url.endsWith("/sites")) return ok({ siteEntry: [{ siteUrl: "sc-domain:rivalsproficiency.com" }] });
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return ok(body.dimensions?.[0] === "query" ? { rows: [{ keys: ["rivals calculator"], clicks: 3, impressions: 60, position: 5.2 }] } : { rows: [{ clicks: 3, impressions: 60, position: 5.2 }] });
    });

    const res = await call({ authorization: `Bearer ${TOKEN}` }, "?view=search&page=/calculator&days=28");
    const body = await res.json();
    expect(body.pageQueries).toMatchObject({
      state: "ok",
      path: "/calculator",
      totals: { clicks: 3, impressions: 60, ctr: 0.05 },
      queries: [{ query: "rivals calculator", clicks: 3, impressions: 60, ctr: 0.05 }],
    });
    // The page lookup asked Google with a page filter; the main report did not.
    expect(bodies.some((b) => b.dimensionFilterGroups)).toBe(true);

    const plain = await (await call({ authorization: `Bearer ${TOKEN}` }, "?view=search")).json();
    expect(plain.pageQueries).toBeUndefined();
  });

  it("serves the sign-in view on its own", async () => {
    const body = await (await call({ authorization: `Bearer ${TOKEN}` }, "?view=signin&range=30")).json();
    expect(Object.keys(body).sort()).toEqual(["generatedAt", "range", "signin"]);
    expect(body.signin.attempts.total).toBe(0);
  });

  it("takes a search phrase only with view=search, and only a plain one", async () => {
    const auth = { authorization: `Bearer ${TOKEN}` };
    expect((await call(auth, "?view=overview&query=marvel")).status).toBe(400);
    expect((await call(auth, "?query=marvel")).status).toBe(400);
    for (const q of ["", "<b>", "a;b", "x".repeat(101)]) expect((await call(auth, `?view=search&query=${encodeURIComponent(q)}`)).status).toBe(400);
    const res = await call(auth, "?view=search&query=marvel%20rivals");
    expect(res.status).toBe(200);
    expect((await res.json()).queryTrend).toEqual({ state: "off" });
  });

  it("returns a phrase's daily trend and a device-limited report from Search Console", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({
      client_email: "x@example.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    });
    const bodies: { dimensions?: string[]; dimensionFilterGroups?: { filters: { dimension: string; expression: string }[] }[] }[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const ok = (d: unknown) => new Response(JSON.stringify(d), { status: 200 });
      if (url.includes("oauth2.googleapis.com")) return ok({ access_token: "tok" });
      if (url.endsWith("/sites")) return ok({ siteEntry: [{ siteUrl: "sc-domain:rivalsproficiency.com" }] });
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      return ok(body.dimensions?.[0] === "date" ? { rows: [{ keys: ["2026-11-18"], clicks: 1, impressions: 10, position: 4 }] } : { rows: [{ clicks: 1, impressions: 10, position: 4 }] });
    });
    const auth = { authorization: `Bearer ${TOKEN}` };

    const trend = await (await call(auth, "?view=search&query=Marvel%20Rivals&device=phone")).json();
    expect(trend.queryTrend).toMatchObject({ state: "ok", query: "marvel rivals", totals: { clicks: 1, impressions: 10, ctr: 0.1 }, days: [{ day: "2026-11-18", clicks: 1 }] });
    const filters = bodies.flatMap((b) => b.dimensionFilterGroups?.[0].filters ?? []);
    expect(filters).toContainEqual({ dimension: "device", operator: "equals", expression: "MOBILE" });
    expect(filters).toContainEqual({ dimension: "query", operator: "equals", expression: "marvel rivals" });

    // With a device and no page or phrase, the 7-day report is read live and carries no daily series.
    bodies.length = 0;
    const report = await (await call(auth, "?view=search&device=computer")).json();
    expect(report.search.state).toBe("ok");
    expect(report.search.daily).toBeUndefined();
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.every((b) => b.dimensionFilterGroups?.[0].filters.some((f) => f.expression === "DESKTOP"))).toBe(true);
  });

  it("limits the dashboard views to one device, and refuses an unknown one", async () => {
    await seed();
    const auth = { authorization: `Bearer ${TOKEN}` };
    // The seed is from Nov 19 and the route uses today's date, so ask for the whole history.
    const phone = await (await call(auth, "?view=overview&range=all&device=phone")).json();
    const computer = await (await call(auth, "?view=overview&range=all&device=computer")).json();
    const everyone = await (await call(auth, "?view=overview&range=all")).json();
    expect([phone.device, computer.device, everyone.device]).toEqual(["phone", "computer", undefined]);
    expect([everyone.overview.now.visitors, phone.overview.now.visitors, computer.overview.now.visitors]).toEqual([2, 1, 1]);
    expect((await call(auth, "?view=overview&device=tablet")).status).toBe(400);
  });

  it("serves GET only", async () => {
    const route = await import("@/app/api/stats/route");
    expect(Object.keys(route).filter((k) => /^[A-Z]+$/.test(k))).toEqual(["GET"]);
  });
});
