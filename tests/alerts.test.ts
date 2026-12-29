import { beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "@/db/schema";
import type { AnyDb } from "@/server/board";
import { dbReason, getProblems, reportProblem, resetDbDownAlert } from "@/server/alerts";
import { isBudgetError } from "@/lib/vision";

let db: AnyDb;
beforeEach(async () => {
  const pg = drizzle(new PGlite(), { schema });
  await migrate(pg, { migrationsFolder: "./drizzle" });
  db = pg as unknown as AnyDb;
});

const t0 = new Date("2026-10-09T17:00:00Z");
const at = (min: number) => new Date(t0.getTime() + min * 60_000);

describe("problem alerts", () => {
  it("alerts once per hour per kind and counts every occurrence", async () => {
    const send = vi.fn<(content: string) => Promise<void>>(async () => {});
    expect((await reportProblem(db, "import_failed", "busy", { now: at(0), send })).alerted).toBe(true);
    expect((await reportProblem(db, "import_failed", "busy", { now: at(10), send })).alerted).toBe(false);
    expect((await reportProblem(db, "server_error", "boom", { now: at(11), send })).alerted).toBe(true);
    expect((await reportProblem(db, "import_failed", "failed", { now: at(61), send })).alerted).toBe(true);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2][0]).toContain("Screenshot reader failed (failed). 2 in the last hour.");

    const rows = await getProblems(db, 7, at(62));
    expect(rows.map((r) => [r.kind, r.count, r.lastDetail])).toEqual([
      ["import_failed", 3, "failed"],
      ["server_error", 1, "boom"],
    ]);
  });

  it("throttles unknown hero names per name, once a day", async () => {
    const send = vi.fn<(content: string) => Promise<void>>(async () => {});
    expect((await reportProblem(db, "unknown_hero", "Blue Marvel", { now: at(0), send })).alerted).toBe(true);
    expect((await reportProblem(db, "unknown_hero", "blue marvel", { now: at(120), send })).alerted).toBe(false);
    expect((await reportProblem(db, "unknown_hero", "Nova", { now: at(121), send })).alerted).toBe(true);
    expect((await reportProblem(db, "unknown_hero", "Blue Marvel", { now: at(24 * 60 + 1), send })).alerted).toBe(true);
  });

  it("never throws when the alert channel fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn<(content: string) => Promise<void>>(async () => {
      throw new Error("webhook down");
    });
    expect(await reportProblem(db, "import_budget", undefined, { now: at(0), send })).toEqual({ alerted: false });
    expect((await getProblems(db, 7, at(1)))[0]).toMatchObject({ kind: "import_budget", count: 1 });
  });
});

describe("budget errors", () => {
  it("recognises a spent Anthropic budget", () => {
    expect(isBudgetError(400, '{"error":{"message":"Your credit balance is too low to access the Anthropic API."}}')).toBe(true);
    expect(isBudgetError(400, '{"error":{"message":"You have reached your specified workspace API usage limits."}}')).toBe(true);
    expect(isBudgetError(429, '{"error":{"type":"rate_limit_error","message":"Number of requests has exceeded your rate limit"}}')).toBe(false);
    expect(isBudgetError(500, "credit balance")).toBe(false);
  });
});

describe("test alert", () => {
  it("sends one message through the channel", async () => {
    const send = vi.fn<(content: string) => Promise<void>>(async () => {});
    const { sendTestAlert } = await import("@/server/alerts");
    await sendTestAlert(send);
    expect(send).toHaveBeenCalledWith(expect.stringContaining("test alert"));
  });
});

describe("alerts when the database is down", () => {
  const quota = Object.assign(new Error("Failed query: insert into event (secret) values ($1)"), {
    cause: Object.assign(new Error("Your account or project has exceeded the quota. Upgrade your plan to increase limits."), { code: "53000" }),
  });
  /** A database that throws on every call, like Neon with its compute allowance used up. */
  const brokenDb = new Proxy({}, { get: () => () => { throw quota; } }) as unknown as AnyDb;
  beforeEach(() => resetDbDownAlert());

  it("still posts to the alert channel, once an hour, with the reason", async () => {
    const send = vi.fn<(content: string) => Promise<void>>(async () => {});
    expect((await reportProblem(brokenDb, "sign_in_error", "google, SessionTokenError", { now: at(0), send })).alerted).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const text = send.mock.calls[0][0];
    expect(text).toContain("database not reachable");
    expect(text).toContain("Neon quota exceeded");
    expect(text).toContain("Sign-in failing (google, SessionTokenError)");
    // Different problems during the same outage do not each ping.
    expect((await reportProblem(brokenDb, "page_error", "/ boom", { now: at(5), send })).alerted).toBe(false);
    expect((await reportProblem(brokenDb, "server_error", "x", { now: at(59), send })).alerted).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    // An hour later it speaks up again.
    expect((await reportProblem(brokenDb, "page_error", "/ boom", { now: at(61), send })).alerted).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("never throws, even when the post fails too, and does not leak query text", async () => {
    const send = vi.fn<(content: string) => Promise<void>>(async () => {
      throw new Error("webhook 500");
    });
    expect((await reportProblem(brokenDb, "server_error", "boom", { now: at(0), send })).alerted).toBe(false);
    const ok = vi.fn<(content: string) => Promise<void>>(async () => {});
    resetDbDownAlert();
    await reportProblem(brokenDb, "server_error", "boom", { now: at(0), send: ok });
    expect(ok.mock.calls[0][0]).not.toContain("secret");
    expect(ok.mock.calls[0][0]).not.toContain("insert into");
  });

  it("does not take the database-down path when the post itself fails on a healthy database", async () => {
    const send = vi.fn<(content: string) => Promise<void>>(async () => {
      throw new Error("webhook 500");
    });
    expect((await reportProblem(db, "import_failed", "busy", { now: at(0), send })).alerted).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("names the usual reasons", () => {
    expect(dbReason(quota)).toContain("Neon quota exceeded");
    expect(dbReason(Object.assign(new Error("x"), { cause: { code: "28P01", message: "password authentication failed for user" } }))).toContain("password");
    expect(dbReason(new Error("connect ECONNREFUSED 1.2.3.4:5432"))).toContain("connection");
    expect(dbReason(new Error("boom"))).toBe("database query failed");
  });
});
