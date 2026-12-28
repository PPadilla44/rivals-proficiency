import { and, eq, gte, inArray, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "@/db/schema";
import { heroLevels, heroMarks, heroPlaytime, playerLinks, screenshotScans, users } from "@/db/schema";
import { isHeroId } from "@/lib/heroes";
import { cleanMarks, isMark, type Mark, type Marks } from "@/lib/marks";
import { blendRate, clampLevel, observedRate } from "@/lib/proficiency";
import type { PlayerStats } from "@/lib/rivals-api";

// Works with both postgres-js (app) and PGlite (tests).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyDb = PgDatabase<PgQueryResultHKT, typeof schema, any>;

export type BoardData = {
  levels: Record<string, { level: number; baselinePlaytimeSec: number | null; approx?: boolean }>;
  playtime: Record<string, number>;
  /** The player's private focus and skip marks. Only the signed-in board loads them; they are not on public boards. */
  marks: Marks;
  link: {
    rivalsUid: string;
    rivalsName: string;
    pointsPerHour: number | null;
    lastSyncAt: string | null;
  } | null;
};

export async function getBoard(db: AnyDb, userId: string): Promise<BoardData> {
  const [levels, playtime, links, marks] = await Promise.all([
    db.select().from(heroLevels).where(eq(heroLevels.userId, userId)),
    db.select().from(heroPlaytime).where(eq(heroPlaytime.userId, userId)),
    db.select().from(playerLinks).where(eq(playerLinks.userId, userId)),
    db.select().from(heroMarks).where(eq(heroMarks.userId, userId)),
  ]);
  const link = links[0];
  return {
    levels: Object.fromEntries(
      levels.map((r) => [r.heroId, { level: r.level, baselinePlaytimeSec: r.baselinePlaytimeSec, approx: r.approx }]),
    ),
    playtime: Object.fromEntries(playtime.map((r) => [r.heroId, r.playtimeSec])),
    marks: cleanMarks(Object.fromEntries(marks.map((r) => [r.heroId, r.mark]))),
    link: link
      ? {
          rivalsUid: link.rivalsUid,
          rivalsName: link.rivalsName,
          pointsPerHour: link.pointsPerHour,
          lastSyncAt: link.lastSyncAt?.toISOString() ?? null,
        }
      : null,
  };
}

/** Sets a hero's mark, or clears it with null. A made-up hero or mark is ignored. */
export async function setMark(db: AnyDb, userId: string, heroId: string, mark: Mark | null): Promise<void> {
  if (!isHeroId(heroId)) return;
  if (mark === null) {
    await db.delete(heroMarks).where(and(eq(heroMarks.userId, userId), eq(heroMarks.heroId, heroId)));
    return;
  }
  if (!isMark(mark)) return;
  await db
    .insert(heroMarks)
    .values({ userId, heroId, mark })
    .onConflictDoUpdate({ target: [heroMarks.userId, heroMarks.heroId], set: { mark, setAt: new Date() } });
}

/** Marks carried over from a guest session on this device. A hero that already has a saved mark keeps it. */
export async function importMarks(db: AnyDb, userId: string, marks: unknown): Promise<void> {
  const rows = Object.entries(cleanMarks(marks)).map(([heroId, mark]) => ({ userId, heroId, mark }));
  if (!rows.length) return;
  await db.insert(heroMarks).values(rows).onConflictDoNothing();
}

/** `approx`: only the rank is known (a screenshot import); such levels never train the earn rate. */
export type LevelUpdate = { heroId: string; level: number; approx?: boolean };

/**
 * Save levels a player typed in. Each save resets that hero's baseline to its
 * current playtime. When a player raises a level after logging playtime, the
 * gap between points and hours teaches us their personal earn rate.
 */
export async function setLevels(
  db: AnyDb,
  userId: string,
  updates: LevelUpdate[],
  opts: { onlyIfMissing?: boolean; learnRate?: boolean } = {},
): Promise<void> {
  const clean = dedupe(
    updates
      .filter((u) => isHeroId(u.heroId))
      .map((u) => ({ heroId: u.heroId, level: clampLevel(u.level), approx: u.approx === true })),
  );
  if (!clean.length) return;
  const ids = clean.map((u) => u.heroId);

  const [existing, playtime, links] = await Promise.all([
    db.select().from(heroLevels).where(and(eq(heroLevels.userId, userId), inArray(heroLevels.heroId, ids))),
    db.select().from(heroPlaytime).where(and(eq(heroPlaytime.userId, userId), inArray(heroPlaytime.heroId, ids))),
    db.select().from(playerLinks).where(eq(playerLinks.userId, userId)),
  ]);
  const prev = new Map(existing.map((r) => [r.heroId, r]));
  const play = new Map(playtime.map((r) => [r.heroId, r.playtimeSec]));
  const link = links[0];

  let rate = link?.pointsPerHour ?? null;
  const rows = [];
  for (const u of clean) {
    const old = prev.get(u.heroId);
    if (opts.onlyIfMissing && old) continue;
    if (old && old.level === u.level && old.approx === u.approx) continue;
    const now = play.get(u.heroId) ?? null;
    if (opts.learnRate !== false && !u.approx && !old?.approx && link && old && old.baselinePlaytimeSec != null && now != null) {
      const observed = observedRate(old.level, u.level, now - old.baselinePlaytimeSec);
      if (observed) rate = blendRate(rate, observed);
    }
    rows.push({ userId, heroId: u.heroId, level: u.level, approx: u.approx ?? false, baselinePlaytimeSec: now, setAt: new Date() });
  }
  if (!rows.length) return;

  await db
    .insert(heroLevels)
    .values(rows)
    .onConflictDoUpdate({
      target: [heroLevels.userId, heroLevels.heroId],
      set: {
        level: sql`excluded.level`,
        approx: sql`excluded.approx`,
        baselinePlaytimeSec: sql`excluded.baseline_playtime_sec`,
        setAt: sql`excluded.set_at`,
      },
    });

  if (link && rate !== link.pointsPerHour) {
    await db.update(playerLinks).set({ pointsPerHour: rate }).where(eq(playerLinks.userId, userId));
  }
}

function dedupe(list: LevelUpdate[]): LevelUpdate[] {
  const m = new Map<string, LevelUpdate>();
  for (const u of list) m.set(u.heroId, u);
  return [...m.values()];
}

export async function linkPlayer(db: AnyDb, userId: string, rivalsUid: string, rivalsName: string) {
  const [current] = await db.select().from(playerLinks).where(eq(playerLinks.userId, userId));
  if (current && current.rivalsUid !== rivalsUid) {
    // A different account's playtime means nothing for these baselines.
    await db.delete(heroPlaytime).where(eq(heroPlaytime.userId, userId));
    await db.update(heroLevels).set({ baselinePlaytimeSec: null }).where(eq(heroLevels.userId, userId));
  }
  await db
    .insert(playerLinks)
    .values({ userId, rivalsUid, rivalsName })
    .onConflictDoUpdate({
      target: playerLinks.userId,
      set: {
        rivalsUid,
        rivalsName,
        ...(current && current.rivalsUid !== rivalsUid
          ? { lastSyncAt: null, lastUpdateRequestAt: null, pointsPerHour: null }
          : {}),
      },
    });
}

export async function unlinkPlayer(db: AnyDb, userId: string) {
  await db.delete(heroPlaytime).where(eq(heroPlaytime.userId, userId));
  await db.update(heroLevels).set({ baselinePlaytimeSec: null }).where(eq(heroLevels.userId, userId));
  await db.delete(playerLinks).where(eq(playerLinks.userId, userId));
}

/** Store fresh playtime. Heroes whose level has no baseline yet get one now. */
export async function applySync(db: AnyDb, userId: string, stats: PlayerStats, now = new Date()) {
  if (stats.heroes.length) {
    await db
      .insert(heroPlaytime)
      .values(stats.heroes.map((h) => ({ userId, heroId: h.heroId, playtimeSec: h.playtimeSec, fetchedAt: now })))
      .onConflictDoUpdate({
        target: [heroPlaytime.userId, heroPlaytime.heroId],
        set: { playtimeSec: sql`excluded.playtime_sec`, fetchedAt: sql`excluded.fetched_at` },
      });

    const levels = await db.select().from(heroLevels).where(eq(heroLevels.userId, userId));
    const byHero = new Map(stats.heroes.map((h) => [h.heroId, h.playtimeSec]));
    for (const row of levels) {
      const p = byHero.get(row.heroId);
      if (row.baselinePlaytimeSec == null && p != null) {
        await db
          .update(heroLevels)
          .set({ baselinePlaytimeSec: p })
          .where(and(eq(heroLevels.userId, userId), eq(heroLevels.heroId, row.heroId)));
      } else if (row.baselinePlaytimeSec != null && p != null && p < row.baselinePlaytimeSec) {
        // Stats were reset upstream; start the estimate over.
        await db
          .update(heroLevels)
          .set({ baselinePlaytimeSec: p })
          .where(and(eq(heroLevels.userId, userId), eq(heroLevels.heroId, row.heroId)));
      }
    }
  }
  await db.update(playerLinks).set({ lastSyncAt: now }).where(eq(playerLinks.userId, userId));
}

export async function markUpdateRequested(db: AnyDb, userId: string, now = new Date()) {
  await db.update(playerLinks).set({ lastUpdateRequestAt: now }).where(eq(playerLinks.userId, userId));
}

export async function getLink(db: AnyDb, userId: string) {
  const [link] = await db.select().from(playerLinks).where(eq(playerLinks.userId, userId));
  return link ?? null;
}

/**
 * Delete a user and everything tied to them. Every app and auth table
 * references `user` with ON DELETE CASCADE, so one delete removes sessions,
 * Discord account links, levels, playtime and the linked player.
 */
export async function deleteAccount(db: AnyDb, userId: string) {
  await db.delete(users).where(eq(users.id, userId));
}

export type ScanSlot = "ok" | "user_limit" | "site_limit";

/**
 * Record a screenshot read if both the user and the whole site are under
 * their limits for the last `windowMs`. Nothing is recorded when refused.
 */
export async function takeScanSlot(
  db: AnyDb,
  userId: string,
  opts: { perUser: number; site: number; windowMs: number; now?: Date },
): Promise<ScanSlot> {
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - opts.windowMs);
  const [{ mine, all }] = await db
    .select({
      mine: sql<number>`count(*) filter (where ${screenshotScans.userId} = ${userId})::int`,
      all: sql<number>`count(*)::int`,
    })
    .from(screenshotScans)
    .where(gte(screenshotScans.createdAt, since));
  if (mine >= opts.perUser) return "user_limit";
  if (all >= opts.site) return "site_limit";
  await db.insert(screenshotScans).values({ userId, createdAt: now });
  return "ok";
}

/** Screenshot reads across the site since `since`, by default the last 24 hours (for /stats). */
export async function countScans(db: AnyDb, since = new Date(Date.now() - 86_400_000)): Promise<number> {
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(screenshotScans)
    .where(gte(screenshotScans.createdAt, since));
  return n;
}
