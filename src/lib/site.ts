import type { ExampleMode } from "./ab";

export const KOFI_URL = "https://ko-fi.com/pablopadilla";
export const FEEDBACK_URL = "https://github.com/PPadilla44/rivals-proficiency/issues/new/choose";

/**
 * When the game data on the site (ranks, points, rewards, roster) was last
 * checked against the game. Bump both when you re-check after a patch: the
 * date shows on the guides, in structured data and in the sitemap.
 */
export const DATA_CHECKED = "2026-12-16";
export const DATA_SEASON = "Season 11.5";

/**
 * A newly released hero whose level changes are counted separately (the "spotlight_set" event) and get
 * their own block in the daily summary. Set to the hero's id for the first weeks after a release, then null.
 */
export const SPOTLIGHT_HERO: string | null = "dracula";

/**
 * What a first-time visitor sees: "on" shows everyone the example board before their own empty one, "off" the
 * empty board, "test" the example to half. This was a Vercel flag for the example test (10% of new visitors came
 * back with the example, 3% without). Every read of a flag counts against the free plan's request limit, so it is
 * a constant now: change it here and deploy.
 */
export const EXAMPLE_BOARD_MODE: ExampleMode = "on";

/** "Dec 16, 2026" */
export const DATA_CHECKED_TEXT = new Date(`${DATA_CHECKED}T12:00:00Z`).toLocaleDateString("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

/**
 * IndexNow key (Bing, Yandex, Seznam, Naver). Public by design: search engines
 * fetch /<key>.txt to confirm the site owns it. Not a secret.
 */
export const INDEXNOW_KEY = "48d6ec118c8a0b43cf6a2b9a508b2145";
