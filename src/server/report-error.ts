import { and, eq, gte, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { events } from "@/db/schema";
import type { AnyDb } from "./board";
import { reportProblem } from "./alerts";
import { recordSignInFail, type SignInFailContext } from "./signin-attempts";

/** Errors Next.js throws on purpose for redirects, 404s and rendering modes. Not problems. */
const CONTROL_FLOW = /^(NEXT_REDIRECT|NEXT_HTTP_ERROR_FALLBACK|NEXT_NOT_FOUND|DYNAMIC_SERVER_USAGE|BAILOUT_TO_CLIENT_SIDE_RENDERING)/;

function messageOf(err: unknown): { message: string; digest?: string } {
  const message = err instanceof Error ? err.message : String(err);
  const digest =
    typeof err === "object" && err !== null && "digest" in err ? String((err as { digest: unknown }).digest) : undefined;
  return { message, digest };
}

export function isControlFlow(err: unknown): boolean {
  const { message, digest } = messageOf(err);
  return CONTROL_FLOW.test(digest ?? "") || CONTROL_FLOW.test(message);
}

/** Called from instrumentation's onRequestError for every server error Next.js catches. */
export async function reportRequestError(
  err: unknown,
  request: { path: string; method: string },
  context: { routePath: string; routeType: string },
): Promise<void> {
  if (!process.env.DATABASE_URL || isControlFlow(err)) return;
  const { message } = messageOf(err);
  // Group alerts by route so a second, different breakage still pings within the hour.
  const route = context.routePath || request.path.split("?")[0];
  await reportProblem(getDb(), "page_error", `${context.routeType} ${route}: ${message}`, { group: route });
}

/** Auth.js error types that are normal (a player cancelled, a bot poked the endpoint), not outages. */
const AUTH_NOISE = new Set(["AccessDenied", "MissingCSRF", "UnknownAction", "Verification"]);

/**
 * When the issuer check fails, the issuer the provider actually sent, like " (got https://discord.com/)".
 * It is a public URL, so it is safe to put in the alert; the code and state never are.
 */
function issuerParam(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  const params = (err as Error & { cause?: { parameters?: unknown } }).cause?.parameters;
  return params instanceof URLSearchParams ? params.get("iss") : null;
}

function receivedIssuer(err: Error): string {
  const iss = issuerParam(err);
  return iss == null ? "" : ` (got ${JSON.stringify(iss.slice(0, 80))})`;
}

/**
 * Discord and Google only ever send their own https issuer. Anything else in `iss`
 * (Oct 15 we got "kPmVQ://TITjAnY.Scm", "https://discord.com" with the letters
 * scrambled) is a scanner replaying the callback, not a player signing in.
 */
export function isForgedIssuer(iss: string): boolean {
  try {
    const url = new URL(iss);
    return url.protocol !== "https:" || !/(^|\.)(discord|discordapp|google)\.com$/.test(url.hostname);
  } catch {
    return true;
  }
}

/**
 * What the provider answered on a failed callback. Auth.js passes these details as the
 * error's options instead of its `cause`, so the error itself arrives without them. It does
 * hand them to logger.debug just before throwing, so auth.ts notes them here and
 * reportAuthError takes them back when the error follows (milliseconds later).
 */
export type ProviderAnswer = { provider: string; error: string; description: string; at: number };

const ANSWER_WINDOW_MS = 10_000;
const answers: ProviderAnswer[] = [];

export function noteProviderAnswer(message: string, meta: unknown, now = Date.now()): void {
  if (message !== "OAuthCallbackError" || typeof meta !== "object" || meta === null) return;
  const m = meta as { providerId?: unknown; error?: unknown; error_description?: unknown };
  const clean = (v: unknown, keep: RegExp, max: number) =>
    typeof v === "string" ? v.replace(keep, "").slice(0, max) : "";
  while (answers.length && now - answers[0].at > ANSWER_WINDOW_MS) answers.shift();
  if (answers.length >= 20) answers.shift();
  answers.push({
    provider: clean(m.providerId, /[^a-z0-9_-]/gi, 20).toLowerCase(),
    error: clean(m.error, /[^a-z0-9_]/gi, 40).toLowerCase(),
    description: clean(m.error_description, /[^\w .,'-]/g, 120),
    at: now,
  });
}

export function takeProviderAnswer(now = Date.now()): ProviderAnswer | null {
  while (answers.length && now - answers[0].at > ANSWER_WINDOW_MS) answers.shift();
  return answers.shift() ?? null;
}

export function authErrorInfo(
  error: Error,
  answer: ProviderAnswer | null = null,
): { type: string; provider: string | null; message: string } | null {
  const type = (error as Error & { type?: string }).type ?? error.name;
  // Auth.js shapes `cause` two ways: { err, provider } for thrown errors, and
  // { providerId, error, error_description } when the provider answered with an error.
  const cause = ((error as Error & { cause?: unknown }).cause ?? {}) as {
    err?: unknown;
    provider?: unknown;
    providerId?: unknown;
    error?: unknown;
    error_description?: unknown;
  };
  const providerError = answer
    ? [answer.error, answer.description].filter(Boolean).join(": ")
    : [cause.error, cause.error_description].filter((v) => typeof v === "string").join(": ");
  const inner = cause.err instanceof Error ? cause.err.message + receivedIssuer(cause.err) : "";
  const message = inner || providerError || error.message || type;
  if (AUTH_NOISE.has(type)) return null;
  const iss = issuerParam(cause.err);
  if (iss != null && isForgedIssuer(iss)) return null;
  // The player pressed Cancel on the Discord or Google consent screen.
  if (/access_denied/i.test(`${message} ${error.message} ${providerError}`)) return null;
  const provider =
    typeof cause.providerId === "string"
      ? cause.providerId
      : typeof cause.provider === "string"
        ? cause.provider
        : answer?.provider || null;
  return { type, provider, message };
}

/**
 * InvalidCheck means the sign-in cookie didn't match on the way back: one player switched
 * provider mid-sign-in or took over 15 minutes. Alone it is noise; several in an hour means
 * sign-in itself is broken. Every other sign-in error alerts on the first one.
 */
export function alertAfter(type: string): number {
  return type === "InvalidCheck" ? 3 : 1;
}

/** Auth.js logger.error: keep the console output for Vercel logs, and alert on real failures. */
export async function reportAuthError(error: Error, ctx: SignInFailContext | null = null): Promise<void> {
  const type = (error as Error & { type?: string }).type ?? error.name;
  const info = authErrorInfo(error, type === "OAuthCallbackError" ? takeProviderAnswer() : null);
  console.error(`[auth][error] ${info?.type ?? error.name}: ${info?.message ?? error.message}`);
  if (!info || !process.env.DATABASE_URL) return;
  const who = info.provider ?? "sign-in";
  await recordSignInFail(getDb(), info, ctx);
  await reportProblem(getDb(), "sign_in_error", `${who}, ${info.type}: ${info.message}`, {
    group: `${who}:${info.type}`,
    minInHour: alertAfter(info.type),
  });
}

/** At most this many browser crashes are recorded per hour, so the endpoint can't be used to fill the table. */
export const BROWSER_ERRORS_PER_HOUR = 20;

/** A crash a visitor's browser hit (the error screen showed). Grouped per page. */
export async function reportBrowserError(db: AnyDb, message: string, path: string, now = new Date()): Promise<boolean> {
  const hour = new Date(now.getTime() - 60 * 60_000);
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(events)
    .where(and(eq(events.name, "problem"), gte(events.createdAt, hour), sql`${events.props}->>'kind' = 'browser_error'`));
  if (n >= BROWSER_ERRORS_PER_HOUR) return false;
  const page = (path.split("?")[0] || "/").slice(0, 24);
  await reportProblem(db, "browser_error", `${page}: ${message}`, { now, group: page });
  return true;
}
