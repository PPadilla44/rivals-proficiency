import { beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "@/db/schema";
import type { AnyDb } from "@/server/board";
import { getProblems, reportProblem } from "@/server/alerts";
import {
  BROWSER_ERRORS_PER_HOUR,
  alertAfter,
  authErrorInfo,
  isControlFlow,
  noteProviderAnswer,
  reportBrowserError,
  takeProviderAnswer,
} from "@/server/report-error";

let db: AnyDb;
beforeEach(async () => {
  const pg = drizzle(new PGlite(), { schema });
  await migrate(pg, { migrationsFolder: "./drizzle" });
  db = pg as unknown as AnyDb;
});

const t0 = new Date("2026-10-09T17:00:00Z");
const at = (min: number) => new Date(t0.getTime() + min * 60_000);
const sender = () => vi.fn<(content: string) => Promise<void>>(async () => {});

describe("server errors", () => {
  it("ignores redirects, 404s and rendering bailouts", () => {
    expect(isControlFlow(Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/;307;" }))).toBe(true);
    expect(isControlFlow(Object.assign(new Error("x"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" }))).toBe(true);
    expect(isControlFlow(new Error("Cannot read properties of undefined"))).toBe(false);
  });

  it("alerts once an hour per route, so a second broken page still pings", async () => {
    const send = sender();
    const r = (route: string, min: number) =>
      reportProblem(db, "page_error", `render ${route}: boom`, { now: at(min), send, group: route });
    expect((await r("/app/ranks/page", 0)).alerted).toBe(true);
    expect((await r("/app/ranks/page", 5)).alerted).toBe(false);
    expect((await r("/app/calculator/page", 6)).alerted).toBe(true);
    expect((await r("/app/ranks/page", 61)).alerted).toBe(true);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("keeps grouping working for long route names", async () => {
    const send = sender();
    const long = "/app/api/cron/daily-digest/route-with-a-very-long-name";
    expect((await reportProblem(db, "page_error", "x", { now: at(0), send, group: long })).alerted).toBe(true);
    expect((await reportProblem(db, "page_error", "x", { now: at(1), send, group: long })).alerted).toBe(false);
  });

  it("puts a readable message in the alert and a short one in /stats", async () => {
    const send = sender();
    const msg = "render /app/ranks/page: Cannot read properties of undefined (reading 'level')";
    await reportProblem(db, "page_error", msg, { now: at(0), send, group: "/app/ranks/page" });
    expect(send.mock.calls[0][0]).toContain(msg);
    const [row] = await getProblems(db, 1, at(1));
    expect(row.lastDetail).toBe(msg.slice(0, 40));
  });
});

describe("alerting only after several in an hour", () => {
  it("waits for the third, then alerts once", async () => {
    const send = sender();
    const go = (m: number) => reportProblem(db, "sign_in_error", "sign-in, InvalidCheck: x", { now: at(m), send, group: "sign-in:InvalidCheck", minInHour: alertAfter("InvalidCheck") });
    expect((await go(0)).alerted).toBe(false);
    expect((await go(10)).alerted).toBe(false);
    expect((await go(20)).alerted).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    // Other sign-in errors still alert on the first.
    expect(alertAfter("CallbackRouteError")).toBe(1);
  });

  it("does not count other problems toward the threshold", async () => {
    const send = sender();
    await reportProblem(db, "sign_in_error", "discord, CallbackRouteError: y", { now: at(0), send, group: "discord:CallbackRouteError" });
    await reportProblem(db, "sign_in_error", "sign-in, InvalidCheck: x", { now: at(1), send, group: "sign-in:InvalidCheck", minInHour: 3 });
    await reportProblem(db, "sign_in_error", "sign-in, InvalidCheck: x", { now: at(2), send, group: "sign-in:InvalidCheck", minInHour: 3 });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("sign-in errors", () => {
  const authError = (type: string, message: string, cause?: object) =>
    Object.assign(new Error(message), { type, cause });

  it("reports the failure we had: Discord rejected on the issuer check", () => {
    const e = authError("CallbackRouteError", "Read more at https://errors.authjs.dev#callbackrouteerror", {
      err: new Error('unexpected "iss" (issuer) response parameter value'),
      provider: "discord",
      expected: "https://authjs.dev",
    });
    expect(authErrorInfo(e)).toEqual({
      type: "CallbackRouteError",
      provider: "discord",
      message: 'unexpected "iss" (issuer) response parameter value',
    });
  });

  it("says which issuer the provider sent, and nothing else from the callback", () => {
    const err = Object.assign(new Error('unexpected "iss" (issuer) response parameter value'), {
      cause: {
        expected: "https://discord.com",
        parameters: new URLSearchParams({ code: "secret-code", state: "secret-state", iss: "https://discord.com/" }),
      },
    });
    const info = authErrorInfo(authError("CallbackRouteError", "callback", { err, provider: "discord" }));
    expect(info?.message).toBe('unexpected "iss" (issuer) response parameter value (got "https://discord.com/")');
    expect(info?.message).not.toContain("secret");
  });

  it("ignores scanners replaying the callback with a made-up issuer", () => {
    const callback = (iss: string) =>
      authError("CallbackRouteError", "callback", {
        provider: "discord",
        err: Object.assign(new Error('unexpected "iss" (issuer) response parameter value'), {
          cause: { expected: "https://discord.com", parameters: new URLSearchParams({ iss }) },
        }),
      });
    expect(authErrorInfo(callback("kPmVQ://TITjAnY.Scm"))).toBeNull();
    expect(authErrorInfo(callback("https://evil.example"))).toBeNull();
    expect(authErrorInfo(callback("not a url"))).toBeNull();
    // A real Discord variant still alerts, so we hear about it.
    expect(authErrorInfo(callback("https://ptb.discord.com"))).not.toBeNull();
    expect(authErrorInfo(callback("https://discord.com/"))).not.toBeNull();
  });

  it("ignores a player cancelling and bots poking the endpoint", () => {
    expect(authErrorInfo(authError("AccessDenied", "denied"))).toBeNull();
    expect(authErrorInfo(authError("MissingCSRF", "csrf"))).toBeNull();
    expect(authErrorInfo(authError("UnknownAction", "nope"))).toBeNull();
    expect(authErrorInfo(authError("OAuthCallbackError", "access_denied: The user cancelled"))).toBeNull();
  });

  it("ignores a cancel reported the way Auth.js really does it (Oct 12 false alarm)", () => {
    const e = authError("OAuthCallbackError", "OAuth Provider returned an error", {
      providerId: "discord",
      error: "access_denied",
      error_description: "The resource owner or authorization server denied the request",
    });
    expect(authErrorInfo(e)).toBeNull();
  });

  it("names the provider and its error when a provider really fails", () => {
    const e = authError("OAuthCallbackError", "OAuth Provider returned an error", {
      providerId: "google",
      error: "server_error",
    });
    expect(authErrorInfo(e)).toEqual({ type: "OAuthCallbackError", provider: "google", message: "server_error" });
  });
});

describe("browser crashes", () => {
  it("records them per page and stops at the hourly cap", async () => {
    for (let i = 0; i < BROWSER_ERRORS_PER_HOUR; i++) {
      expect(await reportBrowserError(db, "x is undefined", "/calculator?a=1", at(i * 0.1))).toBe(true);
    }
    expect(await reportBrowserError(db, "x is undefined", "/calculator", at(3))).toBe(false);
    const [row] = await getProblems(db, 1, at(4));
    expect(row).toMatchObject({ kind: "browser_error", count: BROWSER_ERRORS_PER_HOUR, lastDetail: "/calculator: x is undefined" });
    expect(await reportBrowserError(db, "x is undefined", "/calculator", at(65))).toBe(true);
  });

  // Auth.js passes the provider's details as the error's options, not its cause, so the
  // error reaches us bare. These mirror what really arrives (Dec 2: three alerts, no provider).
  describe("sign-in errors, provider answer from the debug hook", () => {
    const bare = () =>
      Object.assign(new Error("OAuth Provider returned an error. Read more at https://errors.authjs.dev#oauthcallbackerror"), {
        type: "OAuthCallbackError",
      });
    const T = 1_000_000;

    it("names the provider and its error code on a bare OAuthCallbackError", () => {
      noteProviderAnswer("OAuthCallbackError", { providerId: "Discord", error: "server_error", error_description: "Internal error" }, T);
      expect(authErrorInfo(bare(), takeProviderAnswer(T + 50))).toEqual({
        type: "OAuthCallbackError",
        provider: "discord",
        message: "server_error: Internal error",
      });
    });

    it("stays quiet when the player pressed Cancel, which only the debug hook can tell", () => {
      noteProviderAnswer("OAuthCallbackError", { providerId: "discord", error: "access_denied", error_description: "The resource owner denied the request" }, T);
      expect(authErrorInfo(bare(), takeProviderAnswer(T + 50))).toBeNull();
    });

    it("ignores other debug messages and answers older than ten seconds", () => {
      noteProviderAnswer("some other message", { providerId: "discord", error: "x" }, T);
      noteProviderAnswer("OAuthCallbackError", { providerId: "google", error: "server_error" }, T);
      expect(takeProviderAnswer(T + 11_000)).toBeNull();
    });

    it("keeps only plain characters and a short length", () => {
      noteProviderAnswer("OAuthCallbackError", { providerId: "g<script>", error: "bad error!", error_description: "x".repeat(500) + " https://a.b/?code=1" }, T);
      const a = takeProviderAnswer(T + 1)!;
      expect(a.provider).toBe("gscript");
      expect(a.error).toBe("baderror");
      expect(a.description.length).toBeLessThanOrEqual(120);
    });

    it("hands each answer to one error, oldest first", () => {
      noteProviderAnswer("OAuthCallbackError", { providerId: "discord", error: "a" }, T);
      noteProviderAnswer("OAuthCallbackError", { providerId: "google", error: "b" }, T + 5);
      expect(takeProviderAnswer(T + 10)?.provider).toBe("discord");
      expect(takeProviderAnswer(T + 10)?.provider).toBe("google");
      expect(takeProviderAnswer(T + 10)).toBeNull();
    });
  });
});
