import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "@/db/schema";
import type { AnyDb } from "@/server/board";
import { SERVER_VISITOR, recordEvent } from "@/server/events";
import { getSignInAttempts, hasSignInCookie, recordSignInFail, recordSignInStart, signInApp, signInDevice } from "@/server/signin-attempts";
import { getDashboard } from "@/server/dashboard";

let db: AnyDb;
beforeEach(async () => {
  const pg = drizzle(new PGlite(), { schema });
  await migrate(pg, { migrationsFolder: "./drizzle" });
  await pg.insert(schema.users).values([{ id: "u1", name: "A", email: "a@example.com" }]);
  db = pg as unknown as AnyDb;
});
afterEach(() => void 0);

const now = new Date("2026-11-20T20:00:00Z");
const ev = (name: string, when: string, extra: Record<string, unknown> = {}) =>
  recordEvent(db, { name: name as never, visitorId: SERVER_VISITOR, at: new Date(when), ...extra } as never);

describe("sign-in app label", () => {
  it("recognises the social apps' embedded browsers and keeps nothing else", () => {
    const ig = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21A329 Instagram 300.0.0.0";
    const fb = "Mozilla/5.0 (Linux; Android 13; Pixel 7 Build/TQ3A; wv) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/450.0]";
    const tt = "Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36 musical_ly_2023 BytedanceWebview/d8a21c6";
    const dc = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Discord/230.0";
    const otherWebView = "Mozilla/5.0 (Linux; Android 13; Pixel 7; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120 Mobile Safari/537.36";
    const safari = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
    const chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";
    const iosWebView = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
    expect([ig, fb, tt, dc, otherWebView, iosWebView, safari, chrome].map(signInApp)).toEqual([
      "instagram", "facebook", "tiktok", "discord", "other_app", "other_app", "browser", "browser",
    ]);
    expect([signInApp(null), signInApp(undefined), signInApp("")]).toEqual(["browser", "browser", "browser"]);
  });

  it("records the press with a provider and label only, never the user agent", async () => {
    await recordSignInStart(db, "discord", "Mozilla/5.0 ... Instagram 300.0 SECRET-UA-BITS");
    await recordSignInStart(db, "go<script>ogle", null);
    const rows = (await db.select().from(schema.events)) as { name: string; visitorId: string; props: unknown }[];
    expect(rows.map((r) => [r.name, r.visitorId, r.props])).toEqual([
      ["sign_in_start", SERVER_VISITOR, { provider: "discord", app: "instagram" }],
      ["sign_in_start", SERVER_VISITOR, { provider: "goscriptogle", app: "browser" }],
    ]);
    expect(JSON.stringify(rows)).not.toContain("SECRET-UA-BITS");
  });
});

describe("sign-in attempts report", () => {
  it("counts attempts, finished sign-ins and failures by provider, app and day", async () => {
    await ev("sign_in_start", "2026-11-18T20:00:00Z", { props: { provider: "google", app: "instagram" } });
    await ev("sign_in_start", "2026-11-18T21:00:00Z", { props: { provider: "google", app: "instagram" } });
    await ev("sign_in_start", "2026-11-19T20:00:00Z", { props: { provider: "discord", app: "browser" } });
    await ev("sign_in_start", "2026-11-19T21:00:00Z", { props: { provider: "google", app: "browser" } });
    await ev("sign_in", "2026-11-19T20:01:00Z", { userId: "u1", props: { new_user: true, provider: "discord" } });
    await ev("problem", "2026-11-18T20:02:00Z", { props: { kind: "sign_in_error", detail: "google, InvalidCheck: x", key: "sign_in_error:google:InvalidCheck" } });
    await ev("problem", "2026-11-18T21:02:00Z", { props: { kind: "sign_in_error", detail: "google, InvalidCheck: x", key: "sign_in_error:google:InvalidCheck" } });
    await ev("problem", "2026-11-19T21:02:00Z", { props: { kind: "page_error", detail: "other", key: "page_error:/x" } });
    // Too old for a 7 day look.
    await ev("sign_in_start", "2026-10-01T20:00:00Z", { props: { provider: "google", app: "browser" } });

    const r = await getSignInAttempts(db, "7", now);
    expect(r.attempts).toEqual({ total: 4, byProvider: { google: 3, discord: 1 }, byApp: { instagram: 2, browser: 2 } });
    expect(r.completed).toEqual({ total: 1, newAccounts: 1, byProvider: { discord: 1 } });
    expect(r.failures).toEqual({ total: 2, byType: { InvalidCheck: 2 } });
    expect(r.inAppShare).toBe(0.5);
    expect(r.notCompletedShare).toBe(0.75);
    expect(r.days).toEqual([
      { day: "2026-11-18", attempts: 2, completed: 0 },
      { day: "2026-11-19", attempts: 2, completed: 1 },
    ]);
    // A longer range reaches the older press.
    expect((await getSignInAttempts(db, "all", now)).attempts.total).toBe(5);
  });

  it("is empty and null-safe with no data, and does not touch the visitor counts", async () => {
    expect(await getSignInAttempts(db, "7", now)).toMatchObject({ attempts: { total: 0 }, inAppShare: null, notCompletedShare: null, days: [] });
    await ev("sign_in_start", "2026-11-19T20:00:00Z", { props: { provider: "google", app: "browser" } });
    expect((await getDashboard(db, "7", now)).now.visitors).toBe(0);
  });
});

describe("failed sign-in context", () => {
  it("labels phone or computer and checks cookie names only", () => {
    expect(signInDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148")).toBe("phone");
    expect(signInDevice("Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/130 Mobile Safari/537.36")).toBe("phone");
    expect(signInDevice("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130 Safari/537.36")).toBe("computer");
    expect(signInDevice(null)).toBe("computer");
    expect(hasSignInCookie(["__Secure-authjs.pkce.code_verifier", "other"])).toBe(true);
    expect(hasSignInCookie(["authjs.state"])).toBe(true);
    expect(hasSignInCookie(["authjs.session-token", "foo"])).toBe(false);
    expect(hasSignInCookie([])).toBe(false);
  });

  it("records labels only and reports them by app, device, provider and cookie", async () => {
    const ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Instagram 350.0";
    await recordSignInFail(db, { provider: "google", type: "CallbackRouteError" }, { userAgent: ua, cookieNames: ["authjs.session-token"] });
    await recordSignInFail(db, { provider: "google", type: "InvalidCheck" }, { userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/130", cookieNames: ["authjs.state"] });
    await recordSignInFail(db, { provider: null, type: "Weird Type!" }, null);
    const rows = await db.select().from(schema.events);
    const text = JSON.stringify(rows.map((r) => r.props));
    expect(text).not.toContain("Instagram 350");
    expect(text).not.toContain("authjs");
    const r = await getSignInAttempts(db, "7", new Date());
    expect(r.failureContext).toEqual({
      total: 3,
      byApp: { instagram: 1, browser: 1, unknown: 1 },
      byDevice: { phone: 1, computer: 1, unknown: 1 },
      byProvider: { google: 2, unknown: 1 },
      cookie: { no: 1, yes: 1, unknown: 1 },
    });
  });
});
