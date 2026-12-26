import { isHeroId } from "./heroes";

/** "focus": working on this hero now. "skip": decided against it, so it never comes up as a suggestion. */
export type Mark = "focus" | "skip";
export type Marks = Record<string, Mark>;

export const isMark = (v: unknown): v is Mark => v === "focus" || v === "skip";

/** Where a guest's marks live in this browser. Not the levels key: the calculator only accepts plain numbers there. */
export const GUEST_MARKS_KEY = "pb-marks-v1";

/** Tapping the mark a hero already has clears it; tapping the other one switches to it. */
export function toggleMark(current: Mark | null | undefined, tapped: Mark): Mark | null {
  return current === tapped ? null : tapped;
}

/** Keeps only known heroes with a known mark, so bad or old data in storage or a request is dropped, not trusted. */
export function cleanMarks(input: unknown): Marks {
  const out: Marks = {};
  if (typeof input !== "object" || input === null || Array.isArray(input)) return out;
  for (const [heroId, mark] of Object.entries(input)) {
    if (isHeroId(heroId) && isMark(mark)) out[heroId] = mark;
  }
  return out;
}

/** A guest's saved marks, from exactly what is in storage. Anything unreadable is treated as no marks. */
export function parseGuestMarks(raw: string | null): Marks {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return cleanMarks(typeof parsed === "object" && parsed !== null ? (parsed as { marks?: unknown }).marks : null);
  } catch {
    return {};
  }
}

export const serializeGuestMarks = (marks: Marks): string => JSON.stringify({ marks: cleanMarks(marks) });
