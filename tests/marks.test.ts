import { beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "@/db/schema";
import { eq } from "drizzle-orm";
import { deleteAccount, getBoard, importMarks, setMark, type AnyDb } from "@/server/board";
import { GOALS, buildRows, closestContenders, pickAnswer, pinOrder } from "@/lib/board-model";
import { cleanMarks, parseGuestMarks, serializeGuestMarks, toggleMark } from "@/lib/marks";
import { getMarkUsage, recordEvent } from "@/server/events";
import { markLines } from "@/server/digest";

let db: AnyDb;
const USER = "u1";

beforeEach(async () => {
  const pg = drizzle(new PGlite(), { schema });
  await migrate(pg, { migrationsFolder: "./drizzle" });
  await pg.insert(schema.users).values({ id: USER, name: "Tester" });
  db = pg as unknown as AnyDb;
});

const noPlaytime = { linked: false, pointsPerHour: null };
const rowsFor = (levels: Record<string, number>, marks: Record<string, "focus" | "skip"> = {}) =>
  buildRows(
    Object.fromEntries(Object.entries(levels).map(([id, level]) => [id, { level, baselinePlaytimeSec: null }])),
    {},
    { ...noPlaytime, marks },
  );

describe("mark helpers", () => {
  it("toggles: the same mark clears, the other one switches", () => {
    expect(toggleMark(undefined, "focus")).toBe("focus");
    expect(toggleMark("focus", "focus")).toBeNull();
    expect(toggleMark("focus", "skip")).toBe("skip");
    expect(toggleMark("skip", "skip")).toBeNull();
  });

  it("keeps only known heroes with a known mark", () => {
    expect(cleanMarks({ thor: "focus", hulk: "skip", nobody: "focus", loki: "love", storm: 3 })).toEqual({ thor: "focus", hulk: "skip" });
    expect(cleanMarks(null)).toEqual({});
    expect(cleanMarks([1, 2])).toEqual({});
    expect(cleanMarks("focus")).toEqual({});
  });

  it("reads guest storage safely", () => {
    expect(parseGuestMarks(null)).toEqual({});
    expect(parseGuestMarks("not json")).toEqual({});
    expect(parseGuestMarks('{"marks":[1]}')).toEqual({});
    expect(parseGuestMarks(serializeGuestMarks({ thor: "focus", hulk: "skip" }))).toEqual({ thor: "focus", hulk: "skip" });
    expect(parseGuestMarks('{"marks":{"thor":"focus","ghost":"skip"}}')).toEqual({ thor: "focus" });
  });
});

describe("the top card with marks", () => {
  it("is unchanged without marks", () => {
    const a = pickAnswer(rowsFor({ thor: 12, hulk: 17 }));
    expect(a.hero?.id).toBe("hulk");
    expect(a.focused).toBe(false);
  });

  it("prefers a focused hero below Lord over a closer one", () => {
    const a = pickAnswer(rowsFor({ thor: 6, hulk: 18 }, { thor: "focus" }));
    expect(a.hero?.id).toBe("thor");
    expect(a.focused).toBe(true);
    expect(a.target).toBe(20);
  });

  it("picks the closest of several focused heroes", () => {
    const a = pickAnswer(rowsFor({ thor: 6, loki: 9, hulk: 18 }, { thor: "focus", loki: "focus" }));
    expect(a.hero?.id).toBe("loki");
  });

  it("shows a focused hero even if the level was never set", () => {
    const a = pickAnswer(rowsFor({ hulk: 18 }, { storm: "focus" }));
    expect(a.hero?.id).toBe("storm");
    expect(a.focused).toBe(true);
  });

  it("never picks a skipped hero, and falls back to the next closest", () => {
    const a = pickAnswer(rowsFor({ thor: 12, hulk: 18 }, { hulk: "skip" }));
    expect(a.hero?.id).toBe("thor");
    expect(a.focused).toBe(false);
  });

  it("ignores a skipped hero even when it is also the only one started", () => {
    expect(pickAnswer(rowsFor({ hulk: 18 }, { hulk: "skip" })).hero).toBeNull();
  });

  it("falls back to the normal answer once every focused hero has reached Lord", () => {
    const a = pickAnswer(rowsFor({ thor: 22, hulk: 14 }, { thor: "focus" }));
    expect(a.hero?.id).toBe("hulk");
    expect(a.focused).toBe(false);
  });

  it("leaves skipped heroes out of the exact-level prompt", () => {
    const rows = buildRows(
      { thor: { level: 15, baselinePlaytimeSec: null, approx: true }, hulk: { level: 5, baselinePlaytimeSec: null } },
      {},
      { ...noPlaytime, marks: { thor: "skip" } },
    );
    expect(closestContenders(rows)).toBeNull();
    const plain = buildRows(
      { thor: { level: 15, baselinePlaytimeSec: null, approx: true }, hulk: { level: 5, baselinePlaytimeSec: null } },
      {},
      noPlaytime,
    );
    expect(closestContenders(plain)?.rows.map((r) => r.id)).toEqual(["thor"]);
  });
});

describe("focus and skip filters", () => {
  it("match on the mark, not the level", () => {
    const rows = rowsFor({ thor: 3, hulk: 30 }, { thor: "focus", hulk: "skip" });
    const thor = rows.find((r) => r.id === "thor")!;
    const hulk = rows.find((r) => r.id === "hulk")!;
    expect(GOALS.focus.test(thor.effective, thor.mark)).toBe(true);
    expect(GOALS.focus.test(hulk.effective, hulk.mark)).toBe(false);
    expect(GOALS.skip.test(hulk.effective, hulk.mark)).toBe(true);
    expect(GOALS.all.test()).toBe(true);
  });

  it("leave public boards without marks", () => {
    const rows = buildRows({ thor: { level: 5, baselinePlaytimeSec: null } }, {}, noPlaytime);
    expect(rows.every((r) => r.mark === null)).toBe(true);
  });
});

describe("list order with marks", () => {
  it("lifts focused heroes to the top and drops skipped ones to the bottom, keeping the sort inside each group", () => {
    const rows = rowsFor({ thor: 3, hulk: 30, loki: 10, hawkeye: 20, storm: 1 }, { storm: "focus", thor: "focus", hulk: "skip" });
    const sorted = [...rows].sort((a, b) => b.effective - a.effective);
    const ids = pinOrder(sorted).map((r) => r.id);
    const last = ids.length - 1;
    expect(ids.slice(0, 2)).toEqual(["thor", "storm"]);
    expect(ids[last]).toBe("hulk");
    const middle = ids.filter((id) => !["thor", "storm", "hulk"].includes(id));
    expect(middle).toEqual(sorted.map((r) => r.id).filter((id) => middle.includes(id)));
  });

  it("changes nothing when no hero is marked", () => {
    const rows = rowsFor({ thor: 3, hulk: 30, loki: 10 });
    expect(pinOrder(rows).map((r) => r.id)).toEqual(rows.map((r) => r.id));
  });
});

describe("saved marks", () => {
  it("sets, switches, clears, and ignores made-up heroes and marks", async () => {
    await setMark(db, USER, "thor", "focus");
    await setMark(db, USER, "hulk", "skip");
    await setMark(db, USER, "nobody", "focus");
    expect((await getBoard(db, USER)).marks).toEqual({ thor: "focus", hulk: "skip" });
    await setMark(db, USER, "thor", "skip");
    expect((await getBoard(db, USER)).marks.thor).toBe("skip");
    await setMark(db, USER, "thor", null);
    await setMark(db, USER, "hulk", "bogus" as unknown as "focus");
    expect((await getBoard(db, USER)).marks).toEqual({ hulk: "skip" });
  });

  it("imports guest marks without replacing saved ones, and drops bad entries", async () => {
    await setMark(db, USER, "thor", "skip");
    await importMarks(db, USER, { thor: "focus", loki: "focus", ghost: "skip", storm: "love" });
    expect((await getBoard(db, USER)).marks).toEqual({ thor: "skip", loki: "focus" });
    await importMarks(db, USER, "garbage");
    expect((await getBoard(db, USER)).marks).toEqual({ thor: "skip", loki: "focus" });
  });

  it("goes away with the account", async () => {
    await setMark(db, USER, "thor", "focus");
    await deleteAccount(db, USER);
    expect(await db.select().from(schema.heroMarks).where(eq(schema.heroMarks.userId, USER))).toEqual([]);
  });
});

describe("mark usage in the digest", () => {
  const now = new Date("2026-12-25T15:00:00Z");
  const at = (h: number) => new Date(now.getTime() - h * 3_600_000);
  const ev = (visitorId: string, mark: string, h: number, via?: string) =>
    recordEvent(db, { name: "mark_set", visitorId, props: { mark, from: "card", device: "mobile", ...(via ? { via } : {}) }, at: at(h) });
  const open = (visitorId: string, h: number) => recordEvent(db, { name: "mark_sheet", visitorId, props: { device: "mobile" }, at: at(h) });

  it("counts people, not taps, and where they came from", async () => {
    await ev("marks-visitor-a1", "focus", 3);
    await ev("marks-visitor-a1", "focus", 2);
    await ev("marks-visitor-a1", "clear", 1);
    await ev("marks-visitor-b1", "skip", 2, "sheet");
    await ev("marks-visitor-c1", "focus", 40);
    await open("marks-visitor-b1", 3);
    await open("marks-visitor-b1", 2);
    await open("marks-visitor-d1", 2);
    await open("marks-visitor-e1", 40);
    expect(await getMarkUsage(db, at(24), now)).toEqual({ people: 2, focus: 1, skip: 1, cleared: 1, viaSheet: 1, viaButtons: 1, sheetOpened: 2 });
  });

  it("reads clearly", () => {
    const zero = { people: 0, focus: 0, skip: 0, cleared: 0, viaSheet: 0, viaButtons: 0, sheetOpened: 0 };
    expect(markLines(zero)).toEqual(["Focus and skip marks: no one has used them"]);
    expect(markLines({ ...zero, sheetOpened: 3 })).toEqual(["Focus and skip marks: no one has used them · buttons 0 · phone sheet 0 · opened the sheet 3"]);
    expect(markLines({ people: 5, focus: 3, skip: 2, cleared: 1, viaSheet: 2, viaButtons: 3, sheetOpened: 6 })).toEqual([
      "Focus and skip marks: used by 5 · focus 3 · skip 2 · cleared 1",
      "Marks from: buttons 3 · phone sheet 2 · opened the sheet 6",
    ]);
  });
});
