import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "@/db/schema";
import type { AnyDb } from "@/server/board";
import { SERVER_VISITOR, recordEvent } from "@/server/events";
import { getCohorts, getDashboard, getSources, parseDevice } from "@/server/dashboard";
import { getFeatures } from "@/server/features";

let db: AnyDb;
const oldAdmins = process.env.ADMIN_EMAILS;
beforeEach(async () => {
  process.env.ADMIN_EMAILS = "boss@example.com";
  const pg = drizzle(new PGlite(), { schema });
  await migrate(pg, { migrationsFolder: "./drizzle" });
  await pg.insert(schema.users).values([
    { id: "boss", name: "Boss", email: "boss@example.com" },
    { id: "u1", name: "A", email: "a@example.com" },
  ]);
  db = pg as unknown as AnyDb;
});
afterEach(() => {
  if (oldAdmins === undefined) delete process.env.ADMIN_EMAILS;
  else process.env.ADMIN_EMAILS = oldAdmins;
});

// 2026-11-20 12:00 Pacific is 20:00Z.
const now = new Date("2026-11-20T20:00:00Z");
const ev = (name: string, visitorId: string, when: string, extra: Record<string, unknown> = {}) =>
  recordEvent(db, { name: name as never, visitorId, at: new Date(when), ...extra } as never);

/**
 * Two phone visitors, two computer visitors, one visitor who sent both (counted as a phone), and the owner on a phone.
 */
async function seed() {
  // Phone 1: arrives from Google, sets a level, signs in with a new account.
  await ev("visit", "ph-one-001", "2026-11-18T20:00:00Z", { props: { device: "mobile", ref: "google.com" } });
  await ev("level_set", "ph-one-001", "2026-11-18T20:05:00Z", { props: { device: "mobile" } });
  await ev("identify", "ph-one-001", "2026-11-18T20:06:00Z", { userId: "u1", props: { device: "mobile" } });
  await ev("sign_in", SERVER_VISITOR, "2026-11-18T20:06:00Z", { userId: "u1", props: { new_user: true } });
  // Phone 2: only opens the calculator.
  await ev("calc", "ph-two-002", "2026-11-19T20:00:00Z", { props: { action: "view", device: "mobile", ref: "google.com" } });
  // Computer 1: Bing, sets a level, comes back the next day.
  await ev("visit", "pc-one-001", "2026-11-18T21:00:00Z", { props: { device: "desktop", ref: "bing.com" } });
  await ev("level_set", "pc-one-001", "2026-11-19T21:00:00Z", { props: { device: "desktop" } });
  // Computer 2: only opens the calculator.
  await ev("calc", "pc-two-002", "2026-11-19T22:00:00Z", { props: { action: "view", device: "desktop", ref: "direct" } });
  // Mixed: a desktop visit, then a phone level change. Phone wins.
  await ev("visit", "mix-one-001", "2026-11-19T18:00:00Z", { props: { device: "desktop", ref: "google.com" } });
  await ev("level_set", "mix-one-001", "2026-11-19T18:05:00Z", { props: { device: "mobile" } });
  // The owner on a phone, with a new account of their own: left out of everything.
  await ev("visit", "boss-phone", "2026-11-19T20:00:00Z", { props: { device: "mobile", ref: "direct" } });
  await ev("identify", "boss-phone", "2026-11-19T20:01:00Z", { userId: "boss", props: { device: "mobile" } });
  await ev("sign_in", SERVER_VISITOR, "2026-11-19T20:01:00Z", { userId: "boss", props: { new_user: true } });
}

describe("device filter", () => {
  it("reads phone and computer as the API names them", () => {
    expect(parseDevice("phone")).toBe("mobile");
    expect(parseDevice("mobile")).toBe("mobile");
    expect(parseDevice("computer")).toBe("desktop");
    expect(parseDevice("desktop")).toBe("desktop");
    expect(parseDevice("tablet")).toBeUndefined();
    expect(parseDevice(null)).toBeUndefined();
  });

  it("splits the overview into phone and computer that add up to everyone, owner left out", async () => {
    await seed();
    const all = await getDashboard(db, "7", now);
    const phone = await getDashboard(db, "7", now, "mobile");
    const computer = await getDashboard(db, "7", now, "desktop");
    expect([all.now.visitors, phone.now.visitors, computer.now.visitors]).toEqual([5, 3, 2]);
    expect([all.now.interacted, phone.now.interacted, computer.now.interacted]).toEqual([3, 2, 1]);
    // The computer visitor seen on two days is the only returning one.
    expect([all.now.returning, phone.now.returning, computer.now.returning]).toEqual([1, 0, 1]);
    // The owner's new account is not counted; the other one belongs to the phone that signed in.
    expect([all.now.newAccounts, phone.now.newAccounts, computer.now.newAccounts]).toEqual([1, 1, 0]);
    expect(all.ownerVisitorsLeftOut).toBeGreaterThan(0);
    expect(phone.ownerVisitorsLeftOut).toBeGreaterThan(0);
  });

  it("changes nothing when no device is given", async () => {
    await seed();
    expect(await getDashboard(db, "7", now, undefined)).toEqual(await getDashboard(db, "7", now));
    expect(await getFeatures(db, "7", now, 8, undefined)).toEqual(await getFeatures(db, "7", now));
  });

  it("splits the feature steps", async () => {
    await seed();
    const opened = async (device?: "mobile" | "desktop") => (await getFeatures(db, "7", now, 8, device)).calc.steps[0].n;
    expect([await opened(), await opened("mobile"), await opened("desktop")]).toEqual([2, 1, 1]);
  });

  it("splits the sources and the weekly cohorts", async () => {
    await seed();
    const all = await getSources(db, "7", now);
    const phone = await getSources(db, "7", now, "mobile");
    const computer = await getSources(db, "7", now, "desktop");
    expect([all.total, phone.total, computer.total]).toEqual([5, 3, 2]);
    expect(phone.rows[0]).toMatchObject({ source: "Google", visitors: 3 });
    expect(computer.rows.map((r) => r.source).sort()).toEqual(["Direct", "Other search"]); // bing.com is grouped as other search

    const weeks = async (device?: "mobile" | "desktop") => (await getCohorts(db, now, 8, device)).reduce((n, w) => n + w.visitors, 0);
    expect([await weeks(), await weeks("mobile"), await weeks("desktop")]).toEqual([5, 3, 2]);
  });
});
