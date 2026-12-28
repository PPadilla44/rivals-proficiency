"use server";

import { z } from "zod";
import { auth, authConfigured, requireUserId, signOut } from "@/auth";
import { eventCeiling, isVisitorId, recordEvent } from "@/server/events";
import { playtimeSyncEnabled } from "@/lib/flags";
import { playtimeSyncFlag, screenshotDailyCap } from "@/flags";
import { reportProblem } from "@/server/alerts";
import { reportBrowserError } from "@/server/report-error";
import { looksAutomated, notifyFeedback, parseFeedback, saveFeedback } from "@/server/feedback";
import { heroIdFromName } from "@/lib/heroes";
import { getDb } from "@/db";
import {
  applySync,
  deleteAccount,
  getBoard,
  getLink,
  importMarks,
  linkPlayer,
  markUpdateRequested,
  setLevels,
  setMark,
  takeScanSlot,
  unlinkPlayer,
  type BoardData,
} from "@/server/board";
import {
  RivalsApiError,
  fetchPlayerStats,
  requestPlayerUpdate,
  resolvePlayer,
} from "@/lib/rivals-api";
import { getBoardLink, regenerateBoardLink, setBoardLinkEnabled, setBoardName, type BoardLink } from "@/server/public-board";
import { VisionError, readScreenshot } from "@/lib/vision";
import type { Detection } from "@/lib/screenshot-import";

export type ActionResult =
  | { ok: true; board: BoardData; message?: string }
  | { ok: false; error: string };

const updatesSchema = z
  .array(z.object({ heroId: z.string().max(64), level: z.number().int().min(1).max(70), approx: z.boolean().optional() }))
  .max(100);

const SYNC_COOLDOWN_MS = 5 * 60 * 1000;
const UPDATE_REQUEST_COOLDOWN_MS = 30 * 60 * 1000;

async function reportServerError(e: unknown): Promise<void> {
  if (!process.env.DATABASE_URL) return;
  await reportProblem(getDb(), "server_error", e instanceof Error ? e.message : String(e));
}

async function run(fn: (userId: string) => Promise<string | void>): Promise<ActionResult> {
  try {
    const userId = await requireUserId();
    const message = (await fn(userId)) ?? undefined;
    return { ok: true, board: await getBoard(getDb(), userId), message };
  } catch (e) {
    if (e instanceof RivalsApiError || e instanceof z.ZodError) {
      return { ok: false, error: e instanceof z.ZodError ? "Those levels look invalid." : e.message };
    }
    if (e instanceof Error && e.message.startsWith("Sign in")) return { ok: false, error: e.message };
    console.error(e);
    await reportServerError(e);
    return { ok: false, error: "Something went wrong saving that. Try again." };
  }
}

/**
 * Save typed levels. `fromEstimate` marks levels copied from our own estimate,
 * which must not be used to learn the player's earn rate.
 */
export async function saveLevelsAction(updates: unknown, fromEstimate = false) {
  return run(async (userId) => {
    await setLevels(getDb(), userId, updatesSchema.parse(updates), { learnRate: !fromEstimate });
  });
}

/** Copy levels from a guest session on this device, never overwriting saved ones. */
export async function importLevelsAction(updates: unknown) {
  return run(async (userId) => {
    await setLevels(getDb(), userId, updatesSchema.parse(updates), { onlyIfMissing: true, learnRate: false });
    return "Imported the levels from this device.";
  });
}

/** Mark a hero as one to focus on or skip, or clear the mark. Saved on its own, apart from the level saves. */
export async function setMarkAction(heroId: unknown, mark: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const userId = await requireUserId();
    const parsed = z.object({ heroId: z.string().max(64), mark: z.enum(["focus", "skip"]).nullable() }).parse({ heroId, mark });
    await setMark(getDb(), userId, parsed.heroId, parsed.mark);
    return { ok: true };
  } catch (e) {
    if (e instanceof z.ZodError) return { ok: false, error: "That mark looks invalid." };
    if (e instanceof Error && e.message.startsWith("Sign in")) return { ok: false, error: e.message };
    console.error(e);
    await reportServerError(e);
    return { ok: false, error: "Something went wrong saving that. Try again." };
  }
}

/** Copy marks from a guest session on this device, never overwriting saved ones. */
export async function importMarksAction(marks: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const userId = await requireUserId();
    await importMarks(getDb(), userId, marks);
    return { ok: true };
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("Sign in")) return { ok: false, error: e.message };
    console.error(e);
    await reportServerError(e);
    return { ok: false, error: "Something went wrong saving that. Try again." };
  }
}

/** Link and sync are behind the playtime sync flag on the server too, not only hidden in the UI. */
async function requireSyncAccess(): Promise<void> {
  const session = await auth();
  if (!(await playtimeSyncEnabled(session?.user, () => playtimeSyncFlag()))) {
    throw new RivalsApiError("Playtime sync isn't available yet.", "not_configured");
  }
}

export async function linkPlayerAction(query: unknown) {
  return run(async (userId) => {
    await requireSyncAccess();
    const q = z.string().trim().min(2).max(64).parse(query);
    const player = await resolvePlayer(q);
    const db = getDb();
    await linkPlayer(db, userId, player.uid, player.name || q);
    const stats = await fetchPlayerStats(player.uid);
    await applySync(db, userId, stats);
    return `Linked ${player.name || q}. Estimates start counting from now.`;
  });
}

export async function unlinkPlayerAction() {
  return run(async (userId) => {
    await unlinkPlayer(getDb(), userId);
    return "Unlinked. Your levels are unchanged.";
  });
}

export async function syncAction() {
  return run(async (userId) => {
    await requireSyncAccess();
    const db = getDb();
    const link = await getLink(db, userId);
    if (!link) throw new RivalsApiError("Link your Marvel Rivals account first.", "not_found");

    const now = Date.now();
    if (link.lastSyncAt && now - link.lastSyncAt.getTime() < SYNC_COOLDOWN_MS) {
      const wait = Math.ceil((SYNC_COOLDOWN_MS - (now - link.lastSyncAt.getTime())) / 60000);
      return `Synced recently. You can sync again in ${wait} min.`;
    }

    // Ask the stats service to pull fresh matches. It allows one request per
    // player every 30 minutes, and new data can take a while to land.
    if (!link.lastUpdateRequestAt || now - link.lastUpdateRequestAt.getTime() > UPDATE_REQUEST_COOLDOWN_MS) {
      try {
        await requestPlayerUpdate(link.rivalsUid);
        await markUpdateRequested(db, userId);
      } catch {
        // Non-fatal: we still read whatever the service has.
      }
    }

    const stats = await fetchPlayerStats(link.rivalsUid);
    await applySync(db, userId, stats);
    return stats.unmatched.length
      ? `Synced. Skipped unknown heroes: ${stats.unmatched.join(", ")}.`
      : "Synced your latest playtime.";
  });
}

/**
 * Permanently delete the signed-in account and all of its data, then sign out.
 * The page asks the player to type DELETE first; the server checks it too.
 */
export async function deleteAccountAction(confirmation: unknown): Promise<{ ok: false; error: string } | void> {
  if (confirmation !== "DELETE") return { ok: false, error: "Type DELETE to confirm." };
  let userId: string;
  try {
    userId = await requireUserId();
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Sign in first." };
  }
  try {
    await deleteAccount(getDb(), userId);
  } catch (e) {
    console.error(e);
    await reportServerError(e);
    return { ok: false, error: "Could not delete your account. Try again." };
  }
  // The session row is already gone; this clears the cookie and goes home.
  await signOut({ redirectTo: "/?deleted=1" });
}

export type ScanResult =
  | { ok: true; heroes: Detection[]; isProficiencyScreen: boolean }
  | { ok: false; error: string };

const SCAN_LIMIT = 16; // four full Heroes tab imports a day
const SCAN_WINDOW_MS = 24 * 60 * 60 * 1000;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

/**
 * Read hero proficiency off one screenshot. Nothing is saved here; the
 * player reviews the result and saves through saveLevelsAction.
 */
export async function scanScreenshotAction(form: FormData): Promise<ScanResult> {
  let userId: string;
  try {
    userId = await requireUserId();
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Sign in first." };
  }
  const files = form.getAll("image");
  if (!files.length || files.length > 4) return { ok: false, error: "That screenshot could not be sent." };
  let total = 0;
  for (const f of files) {
    if (!(f instanceof File) || !IMAGE_TYPES.has(f.type)) return { ok: false, error: "That file is not a screenshot image." };
    total += f.size;
    if (f.size > 1_200_000 || total > 3_500_000) return { ok: false, error: "That image is too large. Try a smaller screenshot." };
  }

  const db = getDb();
  try {
    const slot = await takeScanSlot(db, userId, { perUser: SCAN_LIMIT, site: await screenshotDailyCap(), windowMs: SCAN_WINDOW_MS });
    if (slot === "user_limit") return { ok: false, error: `You have read ${SCAN_LIMIT} screenshots today. Try again tomorrow.` };
    if (slot === "site_limit") {
      await reportProblem(db, "import_site_cap");
      return { ok: false, error: "Screenshot imports are busy today. Try again tomorrow, or set levels by hand." };
    }
    const tiles = await Promise.all(
      (files as File[]).map(async (f) => ({ mediaType: f.type, base64: Buffer.from(await f.arrayBuffer()).toString("base64") })),
    );
    const result = await readScreenshot(tiles);
    // A name the roster doesn't know usually means a new season's hero.
    for (const name of new Set(result.heroes.map((h) => h.name.trim()).filter((n) => n && !heroIdFromName(n)))) {
      await reportProblem(db, "unknown_hero", name);
    }
    return { ok: true, heroes: result.heroes, isProficiencyScreen: result.isProficiencyScreen };
  } catch (e) {
    if (e instanceof VisionError) {
      if (e.code === "budget") await reportProblem(db, "import_budget");
      else if (e.code === "unreadable") await reportProblem(db, "import_unreadable");
      else if (e.code !== "not_configured") await reportProblem(db, "import_failed", e.code);
      return { ok: false, error: e.message };
    }
    console.error(e);
    await reportServerError(e);
    return { ok: false, error: "Something went wrong reading that screenshot. Try again." };
  }
}

/**
 * Record an anonymous product event (see src/server/events.ts for the list).
 * Signed-in visitors are tagged with their account; failures are ignored.
 */
export async function trackAction(name: unknown, visitorId: unknown, props?: unknown): Promise<void> {
  if (!process.env.DATABASE_URL) return;
  try {
    // Anyone can call this, so it has hourly ceilings; past them, events are dropped.
    if (!isVisitorId(visitorId)) return;
    const ceiling = await eventCeiling(getDb(), visitorId);
    if (ceiling === "site_first") await reportProblem(getDb(), "event_flood");
    if (ceiling !== "ok") return;
    const session = authConfigured ? await auth() : null;
    await recordEvent(getDb(), {
      name: String(name),
      visitorId: String(visitorId),
      userId: session?.user?.id ?? null,
      props,
    });
  } catch (e) {
    console.error("track failed", e);
  }
}

/**
 * The error screen calls this when the page crashed in the browser. Anyone can
 * call it, so it shares the tracking ceilings and has its own hourly cap.
 */
export async function reportBrowserErrorAction(visitorId: unknown, message: unknown, path: unknown): Promise<void> {
  if (!process.env.DATABASE_URL || !isVisitorId(visitorId)) return;
  try {
    if ((await eventCeiling(getDb(), visitorId)) !== "ok") return;
    await reportBrowserError(getDb(), String(message).slice(0, 160), String(path).slice(0, 100));
  } catch (e) {
    console.error("browser error report failed", e);
  }
}

export type FeedbackResult = { ok: true } | { ok: false; error: string };

/**
 * Save a message from the Feedback form. Anyone can call it, guests included, so it
 * checks a hidden field and the time the form was open, limits each browser and the
 * whole site per hour, and never trusts the page it claims to come from.
 */
export async function sendFeedbackAction(input: unknown, visitorId: unknown, trap?: { website?: unknown; openedMs?: unknown }): Promise<FeedbackResult> {
  if (!process.env.DATABASE_URL) return { ok: false, error: "Feedback isn't available right now. Try the GitHub link instead." };
  // Bots fill the hidden field or submit instantly. Say thanks and keep nothing.
  if (looksAutomated(trap)) return { ok: true };
  if (!isVisitorId(visitorId)) return { ok: false, error: "That didn't send. Reload the page and try again." };
  const parsed = parseFeedback(input);
  if (!parsed.ok) return parsed;
  try {
    const db = getDb();
    const session = authConfigured ? await auth() : null;
    const userId = session?.user?.id ?? null;
    const result = await saveFeedback(db, parsed.value, { visitorId, userId });
    if (result === "visitor_limit") return { ok: false, error: "You've sent a few already. Try again in an hour." };
    if (result === "site_limit") return { ok: false, error: "Feedback is busy right now. Try again in a little while." };
    if (result === "saved") {
      await notifyFeedback(db, {
        kind: parsed.value.kind,
        message: parsed.value.message,
        hasEmail: !!parsed.value.email,
        signedIn: !!userId,
        device: parsed.value.device,
      });
    }
    return { ok: true };
  } catch (e) {
    console.error("feedback failed", e);
    await reportServerError(e);
    return { ok: false, error: "That didn't send. Try again in a moment." };
  }
}

/* ---------- Public board link ---------- */

export type BoardLinkResult = { ok: true; link: BoardLink | null } | { ok: false; error: string };

async function runBoardLink(fn: (userId: string) => Promise<BoardLinkResult>): Promise<BoardLinkResult> {
  let userId: string;
  try {
    userId = await requireUserId();
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Sign in first." };
  }
  try {
    return await fn(userId);
  } catch (e) {
    console.error(e);
    await reportServerError(e);
    return { ok: false, error: "Something went wrong with your board link. Try again." };
  }
}

/** The signed-in player's link settings, or null when they never made one. */
export async function boardLinkAction(): Promise<BoardLinkResult> {
  return runBoardLink(async (userId) => ({ ok: true, link: await getBoardLink(getDb(), userId) }));
}

export async function setBoardLinkEnabledAction(enabled: unknown): Promise<BoardLinkResult> {
  if (typeof enabled !== "boolean") return { ok: false, error: "That setting is not valid." };
  return runBoardLink(async (userId) => ({ ok: true, link: await setBoardLinkEnabled(getDb(), userId, enabled) }));
}

/** A new token: the old link stops working at once. */
export async function regenerateBoardLinkAction(): Promise<BoardLinkResult> {
  return runBoardLink(async (userId) => ({ ok: true, link: await regenerateBoardLink(getDb(), userId) }));
}

export async function setBoardNameAction(name: unknown): Promise<BoardLinkResult> {
  return runBoardLink(async (userId) => {
    const saved = await setBoardName(getDb(), userId, name);
    return saved.ok ? { ok: true, link: saved.link } : saved;
  });
}
