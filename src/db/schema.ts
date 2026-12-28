import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  serial,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import type { AdapterAccountType } from "next-auth/adapters";

/* ---------- Auth.js tables ---------- */

export const users = pgTable("user", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text("name"),
  email: text("email").unique(),
  emailVerified: timestamp("emailVerified", { mode: "date", withTimezone: true }),
  image: text("image"),
});

export const accounts = pgTable(
  "account",
  {
    userId: text("userId")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type").$type<AdapterAccountType>().notNull(),
    provider: text("provider").notNull(),
    providerAccountId: text("providerAccountId").notNull(),
    refresh_token: text("refresh_token"),
    access_token: text("access_token"),
    expires_at: integer("expires_at"),
    token_type: text("token_type"),
    scope: text("scope"),
    id_token: text("id_token"),
    session_state: text("session_state"),
  },
  (t) => [primaryKey({ columns: [t.provider, t.providerAccountId] })],
);

export const sessions = pgTable("session", {
  sessionToken: text("sessionToken").primaryKey(),
  userId: text("userId")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expires: timestamp("expires", { mode: "date", withTimezone: true }).notNull(),
});

export const verificationTokens = pgTable(
  "verificationToken",
  {
    identifier: text("identifier").notNull(),
    token: text("token").notNull(),
    expires: timestamp("expires", { mode: "date", withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.identifier, t.token] })],
);

/* ---------- App tables ---------- */

/** The Marvel Rivals account a user linked, and their learned earn rate. */
export const playerLinks = pgTable("player_link", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  rivalsUid: text("rivals_uid").notNull(),
  rivalsName: text("rivals_name").notNull(),
  pointsPerHour: real("points_per_hour"),
  lastSyncAt: timestamp("last_sync_at", { mode: "date", withTimezone: true }),
  lastUpdateRequestAt: timestamp("last_update_request_at", { mode: "date", withTimezone: true }),
  createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * The level a player set for a hero. `baselinePlaytimeSec` is that hero's
 * lifetime playtime (from the stats API) at the moment the level was set, so
 * playtime logged since then drives the estimate.
 */
export const heroLevels = pgTable(
  "hero_level",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    heroId: text("hero_id").notNull(),
    level: integer("level").notNull(),
    baselinePlaytimeSec: integer("baseline_playtime_sec"),
    /** True when only the rank is known (set from a Heroes tab screenshot). */
    approx: boolean("approx").notNull().default(false),
    setAt: timestamp("set_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.heroId] })],
);

/**
 * A player's private mark on a hero: "focus" (working on it) or "skip" (decided against it). One mark per hero.
 * Never shown on a public board link or the share image.
 */
export const heroMarks = pgTable(
  "hero_mark",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    heroId: text("hero_id").notNull(),
    mark: text("mark").notNull(),
    setAt: timestamp("set_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.heroId] })],
);

/** Latest lifetime playtime per hero from the stats API. */
export const heroPlaytime = pgTable(
  "hero_playtime",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    heroId: text("hero_id").notNull(),
    playtimeSec: integer("playtime_sec").notNull(),
    fetchedAt: timestamp("fetched_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.heroId] })],
);

/** One row per screenshot read, for the daily per-user limit. */
export const screenshotScans = pgTable(
  "screenshot_scan",
  {
    id: serial("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("screenshot_scan_user_time").on(t.userId, t.createdAt)],
);

/**
 * Anonymous product events (a visit, a level change, an import). `visitorId`
 * is a random id kept in the browser; `userId` is set only when signed in.
 */
export const events = pgTable(
  "event",
  {
    id: serial("id").primaryKey(),
    name: text("name").notNull(),
    visitorId: text("visitor_id").notNull(),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    props: jsonb("props").$type<Record<string, string | number | boolean | null>>(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("event_time").on(t.createdAt), index("event_visitor").on(t.visitorId)],
);

/**
 * Messages sent from the Feedback form. `userId` is set only when the sender was
 * signed in, and deleting the account deletes its messages. `email` is optional
 * and only for a reply. `visitorId` is the browser's random id, used for rate limits.
 */
export const feedback = pgTable(
  "feedback",
  {
    id: serial("id").primaryKey(),
    kind: text("kind").notNull(),
    message: text("message").notNull(),
    email: text("email"),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    visitorId: text("visitor_id").notNull(),
    device: text("device"),
    page: text("page"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("feedback_time").on(t.createdAt), index("feedback_visitor").on(t.visitorId, t.createdAt)],
);

/**
 * A read-only public link to a player's board. The link is an unguessable token, not a
 * handle, so there is nothing to claim or impersonate. `boardName` is optional text the
 * player typed; it is never taken from their sign-in profile. Turning the link off keeps
 * the row (and token) but the page stops working; making a new token replaces the old one.
 */
export const publicBoards = pgTable("public_board", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  boardName: text("board_name"),
  enabled: boolean("enabled").notNull().default(false),
  createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
});
