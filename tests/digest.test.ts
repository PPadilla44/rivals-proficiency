import { beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "@/db/schema";
import type { AnyDb } from "@/server/board";
import { SERVER_VISITOR, getEntryTracking, getGoalTest, getReferrers, getStats, recordEvent } from "@/server/events";
import { buildDigest, getEngagement, entryLines, getNewVisitorRetention, getSpotlight, goalLines, retentionLine, sendDailyDigest, shareLine, spotlightLines } from "@/server/digest";

let db: AnyDb;
beforeEach(async () => {
  const pg = drizzle(new PGlite(), { schema });
  await migrate(pg, { migrationsFolder: "./drizzle" });
  await pg.insert(schema.users).values({ id: "u1", name: "Tester" });
  db = pg as unknown as AnyDb;
});

const now = new Date("2026-10-06T15:30:00Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);

async function seed() {
  // Last 24 hours: three visitors, one interacts, one new account, one problem.
  await recordEvent(db, { name: "visit", visitorId: "digest-a-1", props: { device: "mobile", ref: "google.com" }, at: hoursAgo(2) });
  await recordEvent(db, { name: "visit", visitorId: "digest-b-1", props: { device: "mobile", ref: "google.com" }, at: hoursAgo(3) });
  await recordEvent(db, { name: "visit", visitorId: "digest-c-1", props: { device: "desktop", ref: "direct" }, at: hoursAgo(4) });
  await recordEvent(db, { name: "level_set", visitorId: "digest-c-1", props: { heroes: 6, taps: 40, device: "desktop" }, at: hoursAgo(4) });
  await recordEvent(db, { name: "sign_in", visitorId: SERVER_VISITOR, userId: "u1", props: { new_user: true }, at: hoursAgo(5) });
  await recordEvent(db, { name: "problem", visitorId: SERVER_VISITOR, props: { kind: "import_failed" }, at: hoursAgo(6) });
  // The 24 hours before: one visitor who interacted.
  await recordEvent(db, { name: "visit", visitorId: "digest-d-1", props: { device: "desktop", ref: "reddit.com" }, at: hoursAgo(30) });
  await recordEvent(db, { name: "level_set", visitorId: "digest-d-1", props: { heroes: 2, taps: 2 }, at: hoursAgo(30) });
}

describe("daily digest", () => {
  it("keeps each stats window to its own 24 hours", async () => {
    await seed();
    expect((await getStats(db, 1, now)).visitors).toBe(3);
    const before = await getStats(db, 1, hoursAgo(24));
    expect(before.visitors).toBe(1);
    expect(before.levelSets).toBe(2);
  });

  it("splits visitors who changed nothing into readers and quick leavers", async () => {
    await seed();
    // digest-a-1 read the page; digest-b-1 left fast; digest-c-1 changed levels (and read).
    await recordEvent(db, { name: "engaged", visitorId: "digest-a-1", props: { page: "/", why: "time" }, at: hoursAgo(2) });
    await recordEvent(db, { name: "engaged", visitorId: "digest-c-1", props: { page: "/", why: "scroll" }, at: hoursAgo(4) });
    const eng = await getEngagement(db, hoursAgo(24), now);
    expect([eng.readOnly, eng.bounced]).toEqual([1, 1]);
    // Both are on phones; a computer visitor who leaves fast only counts in the totals.
    await recordEvent(db, { name: "visit", visitorId: "digest-e-1", props: { device: "desktop" }, at: hoursAgo(1) });
    expect(await buildDigest(db, { now, search: async () => [] })).toContain(
      "Changed nothing: read the page 1 · left within 20 seconds 2 · on phones: read 1 · left 1",
    );
  });

  it("counts who could share, opened the sheet, and shared", async () => {
    await seed();
    const share = (visitorId: string, props: Record<string, string | number>) =>
      recordEvent(db, { name: "share", visitorId, props, at: hoursAgo(2) });
    await share("digest-a-1", { action: "ready", lord: 4 });
    await share("digest-a-1", { action: "ready", lord: 4 }); // a second page load: still one visitor
    await share("digest-a-1", { action: "open", from: "nudge" });
    await share("digest-a-1", { action: "done", how: "share", heroes: 5 });
    await share("digest-a-1", { action: "done", how: "save", heroes: 5 });
    await share("digest-c-1", { action: "ready", lord: 3 });
    await share("digest-c-1", { action: "open", from: "idle" });
    const eng = await getEngagement(db, hoursAgo(24), now);
    expect(shareLine(eng)).toBe("Could share 2 · opened 2 (button 0, nudge 1, idle nudge 1) · shared 1 (share sheet 1, saved 1, copied 0)");
    expect(await buildDigest(db, { now, search: async () => [] })).toContain("**Share image**\nCould share 2");
    // Opening the sheet is not changing a level: it doesn't move anyone into "interacted".
    expect(eng.activeGuests + eng.activeSignedIn).toBe(1);
  });

  it("writes a quiet share line when nobody qualified", () => {
    expect(shareLine({ shareReady: 0, shareOpens: 0, shareOpensBy: { button: 0, nudge: 0, idle: 0 }, shareDone: 0, shareBy: { share: 0, save: 0, copy: 0 } })).toBe(
      "Could share 0 · opened 0 · shared 0",
    );
  });

  it("tracks whether new visitors come back or sign in", async () => {
    // Cohort: first seen 1 to 8 days ago.
    await recordEvent(db, { name: "visit", visitorId: "keep-new-1", at: hoursAgo(5 * 24) }); // leaves
    await recordEvent(db, { name: "visit", visitorId: "keep-new-2", at: hoursAgo(4 * 24) }); // comes back
    await recordEvent(db, { name: "visit", visitorId: "keep-new-2", at: hoursAgo(2 * 24) });
    await recordEvent(db, { name: "visit", visitorId: "keep-new-3", at: hoursAgo(3 * 24) }); // signs in same day
    await recordEvent(db, { name: "identify", visitorId: "keep-new-3", userId: "u1", at: hoursAgo(3 * 24 - 1) });
    // Not in the cohort: too new to judge, and an old visitor who first came 20 days ago.
    await recordEvent(db, { name: "visit", visitorId: "keep-new-4", at: hoursAgo(3) });
    await recordEvent(db, { name: "visit", visitorId: "keep-old-1", at: hoursAgo(20 * 24) });
    await recordEvent(db, { name: "visit", visitorId: "keep-old-1", at: hoursAgo(5 * 24) });

    const r = await getNewVisitorRetention(db, now);
    expect([r.visitors, r.kept]).toEqual([3, 2]);
    expect(retentionLine(r)).toBe(
      "New visitors first seen Sep 28 to Oct 5: came back or signed in 2 of 3 (67%) · target about 10%",
    );
  });

  it("lists where visitors came from", async () => {
    await seed();
    expect(await getReferrers(db, hoursAgo(24), now)).toEqual([
      { ref: "google.com", visitors: 2 },
      { ref: "direct", visitors: 1 },
    ]);
  });

  it("writes the last 24 hours next to the previous 24", async () => {
    await seed();
    // The new account set two heroes on a phone; one visitor came back from before the window.
    await db.insert(schema.heroLevels).values([
      { userId: "u1", heroId: "hela", level: 20 },
      { userId: "u1", heroId: "thor", level: 5 },
    ]);
    await recordEvent(db, { name: "identify", visitorId: "digest-a-1", userId: "u1", props: { device: "mobile" }, at: hoursAgo(2) });
    await recordEvent(db, { name: "visit", visitorId: "digest-b-1", props: { device: "mobile" }, at: hoursAgo(40) });
    await recordEvent(db, { name: "level_set", visitorId: "digest-b-1", props: { heroes: 1, taps: 1, device: "mobile" }, at: hoursAgo(3) });
    await recordEvent(db, { name: "import_open", visitorId: "digest-a-1", userId: "u1", props: { from: "empty" }, at: hoursAgo(2) });
    await recordEvent(db, { name: "import_read", visitorId: "digest-a-1", userId: "u1", props: { screenshots: 3, single: true }, at: hoursAgo(2) });

    const text = await buildDigest(db, { now, cap: 50 });
    expect(text).toContain("24 hours to Oct 6, 8:30 AM PT");
    expect(text).toContain("Visitors 3 (2) · returning 1 · phone 2, computer 1");
    expect(text).toContain("Visitors by day, last 7 (today so far is last): 1, 1, 3");
    expect(text).toContain("From: google.com 2, direct 1");
    expect(text).toContain("Interacted 3, 100% (1, 50%) · guests 2, signed in 1");
    expect(text).toContain("One change and left 1 · updated 10+ heroes 0");
    expect(text).toContain("Heroes updated 7 (2) · 5.9 changes per hero");
    expect(text).toContain("New 1 (0) · 1 in total");
    expect(text).toContain("• phone, 2 heroes set");
    expect(text).toContain("Opened 1 (1 from the card) · screenshots read 3 · saved 0 · wrong screen 1 · cap 0 of 50");
    expect(text).toContain("Problems: Screenshot reader failed x1");
    expect(text).not.toContain("—");
    expect(text).not.toContain("Tester");
    expect(text.length).toBeLessThan(2000);
  });

  it("sends once a day on schedule and skips a repeat soon after", async () => {
    await seed();
    const send = vi.fn(async () => {});
    const later = (h: number) => new Date(now.getTime() + h * 3_600_000);
    expect((await sendDailyDigest(db, { now, send })).sent).toBe(true);
    expect(await sendDailyDigest(db, { now: later(1), send })).toMatchObject({ sent: false, reason: "too_soon" });
    expect((await sendDailyDigest(db, { now: later(24), send })).sent).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("a digest sent by hand does not block the next scheduled one", async () => {
    await seed();
    const send = vi.fn(async () => {});
    // Sent by hand at 12:10 pm, then the schedule fires at 7:20 the next morning, 19 hours later.
    expect((await sendDailyDigest(db, { now, send, force: true })).sent).toBe(true);
    expect((await sendDailyDigest(db, { now: new Date(now.getTime() + 19 * 3_600_000), send })).sent).toBe(true);
    // And a manual one right after a scheduled one still goes out.
    expect((await sendDailyDigest(db, { now: new Date(now.getTime() + 19.1 * 3_600_000), send, force: true })).sent).toBe(true);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("does nothing without a webhook", async () => {
    vi.stubEnv("ALERT_WEBHOOK_URL", "");
    expect(await sendDailyDigest(db, { now })).toMatchObject({ sent: false, reason: "no_webhook" });
    vi.unstubAllEnvs();
  });
});

describe("spotlight hero", () => {
  it("counts people who changed the level, and where they ended up", async () => {
    const set = (visitorId: string, mode: string, taps: number, level: number, h: number) =>
      recordEvent(db, { name: "spotlight_set", visitorId, props: { hero: "dracula", taps, level, mode }, at: hoursAgo(h) });
    // Guest A moves twice (ends at 12), guest B reaches Lord, signed-in C reaches Champion.
    await set("spot-guest-a1", "guest", 3, 7, 5);
    await set("spot-guest-a1", "guest", 2, 12, 4);
    await set("spot-guest-b1", "guest", 1, 20, 3);
    await set("spot-user-c01", "user", 4, 55, 2);
    // Another hero, and an older event outside the window.
    await recordEvent(db, { name: "spotlight_set", visitorId: "spot-guest-d1", props: { hero: "hela", taps: 1, level: 30, mode: "guest" }, at: hoursAgo(2) });
    await set("spot-guest-e1", "guest", 1, 9, 40);
    await db.insert(schema.heroLevels).values([
      { userId: "u1", heroId: "dracula", level: 30 },
      { userId: "u1", heroId: "hela", level: 3 },
    ]);

    const s = await getSpotlight(db, "dracula", hoursAgo(24), now);
    expect(s).toMatchObject({ people: 3, guests: 2, signedIn: 1, taps: 10, highest: 55, lord: 2, champion: 1, median: 20, totalPeople: 4, accounts: 1, accountAverage: 30 });
    expect(s.average).toBeCloseTo((12 + 20 + 55) / 3);
  });

  it("reads clearly, including before anyone has used it", () => {
    const empty = { people: 0, guests: 0, signedIn: 0, taps: 0, median: 0, average: 0, highest: 0, lord: 0, champion: 0, totalPeople: 0, accounts: 0, accountAverage: 0 };
    expect(spotlightLines("Dracula", empty)).toEqual(["**New hero: Dracula**", "No level changes yet"]);
    const lines = spotlightLines("Dracula", { ...empty, people: 3, guests: 2, signedIn: 1, taps: 10, median: 20, average: 29, highest: 55, lord: 2, champion: 1, totalPeople: 4, accounts: 1, accountAverage: 30 });
    expect(lines[1]).toBe("3 people changed the level (guests 2, signed in 1) · 3.3 changes each");
    expect(spotlightLines("Dracula", { ...empty, people: 1, guests: 1, taps: 1, median: 2, average: 2, highest: 2, totalPeople: 1 })[1]).toBe(
      "1 person changed the level (guests 1, signed in 0) · 1 change each",
    );
    expect(lines[2]).toBe("Level they ended on: middle 20, average 29, highest 55 · 2 at Lord (20+) or higher · 1 at Champion (50+)");
    expect(lines[3]).toBe("Since launch: 4 people changed it · 1 account has it set, average level 30");
  });
});

describe("weekly goal test", () => {
  const calc = (visitorId: string, props: Record<string, string>, h: number) =>
    recordEvent(db, { name: "calc", visitorId, props: { ...props, device: "mobile" }, at: hoursAgo(h) });

  it("counts people, split by where the line was shown", async () => {
    // Calculator: three see it, two press it, one says yes and one only if free (a person pressing twice counts once).
    for (const v of ["goal-calc-a1", "goal-calc-b1", "goal-calc-c1"]) await calc(v, { action: "goal_seen", from: "calc" }, 5);
    await calc("goal-calc-a1", { action: "goal", from: "calc" }, 4);
    await calc("goal-calc-a1", { action: "goal", from: "calc" }, 3);
    await calc("goal-calc-b1", { action: "goal", from: "calc" }, 4);
    await calc("goal-calc-a1", { action: "goal_answer", from: "calc", answer: "yes" }, 3);
    await calc("goal-calc-b1", { action: "goal_answer", from: "calc", answer: "free" }, 3);
    // Board: one sees it and says no. Other calculator events and old events are ignored.
    await calc("goal-board-a1", { action: "goal_seen", from: "board" }, 2);
    await calc("goal-board-a1", { action: "goal", from: "board" }, 2);
    await calc("goal-board-a1", { action: "goal_answer", from: "board", answer: "no" }, 1);
    await calc("goal-calc-d1", { action: "use" }, 2);
    await calc("goal-calc-e1", { action: "goal_seen", from: "calc" }, 40);
    // A made-up answer or spot is dropped.
    await calc("goal-calc-f1", { action: "goal_answer", from: "calc", answer: "maybe" }, 2);
    await calc("goal-calc-g1", { action: "goal_seen", from: "elsewhere" }, 2);

    const g = await getGoalTest(db, hoursAgo(24), now);
    expect(g.calc).toEqual({ seen: 3, pressed: 2, yes: 1, free: 1, no: 0 });
    expect(g.board).toEqual({ seen: 1, pressed: 1, yes: 0, free: 0, no: 1 });
  });

  it("reads clearly, including before it has been shown", () => {
    const none = { seen: 0, pressed: 0, yes: 0, free: 0, no: 0 };
    expect(goalLines({ calc: none, board: none })).toEqual(["Calculator: not shown yet", "Board: not shown yet"]);
    expect(goalLines({ calc: { seen: 40, pressed: 4, yes: 1, free: 2, no: 0 }, board: none })).toEqual([
      "Calculator: seen by 40 · pressed 4 (10%) · yes 1 · only if free 2 · no 0",
      "Board: not shown yet",
    ]);
  });

  it("appears in the daily digest and on the details numbers", async () => {
    await seed();
    await calc("goal-calc-a1", { action: "goal_seen", from: "calc" }, 2);
    await calc("goal-calc-a1", { action: "goal", from: "calc" }, 2);
    const text = await buildDigest(db, { now, search: async () => [] });
    expect(text).toContain("**Weekly goal test**");
    expect(text).toContain("Calculator: seen by 1 · pressed 1 (100%) · yes 0 · only if free 0 · no 0");
    expect((await getStats(db, 1, now)).goal.calc).toMatchObject({ seen: 1, pressed: 1 });
  });
});

describe("import gate and level entry", () => {
  const ev = (name: string, visitorId: string, props: Record<string, unknown>, h: number, userId?: string) =>
    recordEvent(db, { name, visitorId, props: { ...props, device: "mobile" }, at: hoursAgo(h), ...(userId ? { userId } : {}) });

  it("counts people, and who signed in after pressing Import", async () => {
    // Three guests press Import (one twice). One of them is seen signed in afterwards; one was signed in only before.
    await ev("import_gate", "entry-gate-a1", { from: "bar" }, 6);
    await ev("import_gate", "entry-gate-a1", { from: "bar" }, 5);
    await ev("import_gate", "entry-gate-b1", { from: "bar" }, 6);
    await ev("import_gate", "entry-gate-c1", { from: "bar" }, 4);
    await ev("identify", "entry-gate-a1", {}, 3, "u1");
    await ev("level_set", "entry-gate-b1", { heroes: 1, taps: 1, mode: "user" }, 8, "u1");
    // Level entry: one person saw the tip, one typed, one held, one only tapped (and a made-up zero is not a use).
    await ev("level_tip", "entry-level-a1", {}, 3);
    await ev("level_set", "entry-level-a1", { heroes: 2, taps: 4, mode: "guest", jumps: 1, held: 0 }, 3);
    await ev("level_set", "entry-level-b1", { heroes: 1, taps: 2, mode: "guest", jumps: 0, held: 2 }, 3);
    await ev("level_set", "entry-level-c1", { heroes: 1, taps: 5, mode: "guest", jumps: 0, held: 0 }, 3);
    await ev("level_set", "entry-level-d1", { heroes: 1, taps: 1, mode: "guest" }, 3);
    // Older than the window.
    await ev("level_tip", "entry-level-e1", {}, 40);

    expect(await getEntryTracking(db, hoursAgo(24), now)).toEqual({ gatePressed: 3, gateSignedIn: 1, tipShown: 1, typed: 1, held: 1 });
  });

  it("reads clearly, including before anyone has used it", () => {
    expect(entryLines({ gatePressed: 0, gateSignedIn: 0, tipShown: 0, typed: 0, held: 0 })).toEqual([
      "Import before sign-in: no guest has pressed it",
      "Level entry: typed or jumped 0 · held a button 0 · saw the tip 0",
    ]);
    expect(entryLines({ gatePressed: 8, gateSignedIn: 2, tipShown: 5, typed: 3, held: 4 })).toEqual([
      "Import before sign-in: guests pressed it 8 · signed in after 2 (25%)",
      "Level entry: typed or jumped 3 · held a button 4 · saw the tip 5",
    ]);
  });

  it("appears in the daily digest", async () => {
    await seed();
    await ev("import_gate", "entry-gate-z1", { from: "bar" }, 2);
    const text = await buildDigest(db, { now, search: async () => [] });
    expect(text).toContain("**Import gate, level entry and marks** (in people)");
    expect(text).toContain("Import before sign-in: guests pressed it 1 · signed in after 0 (0%)");
  });
});
