import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clarityAllowedCountry } from "@/server/clarity";
import { clarityEvent, clarityEventName } from "@/lib/clarity";

let session: { user?: { email?: string } } | null = null;
vi.mock("@/auth", () => ({ authConfigured: true, auth: async () => session }));

const old = process.env.ADMIN_EMAILS;
beforeEach(() => {
  process.env.ADMIN_EMAILS = "boss@example.com";
  session = null;
});
afterEach(() => {
  if (old === undefined) delete process.env.ADMIN_EMAILS;
  else process.env.ADMIN_EMAILS = old;
  vi.unstubAllGlobals();
});

const ask = async (country?: string) => {
  const { GET } = await import("@/app/api/clarity-ok/route");
  const res = await GET(new Request("https://x.test/api/clarity-ok", { headers: country ? { "x-vercel-ip-country": country } : {} }));
  return { body: await res.json(), cache: res.headers.get("cache-control") };
};

describe("where Clarity may run", () => {
  it("is off for Europe, the UK and Switzerland, and when the country is unknown", () => {
    for (const c of ["DE", "FR", "ES", "SE", "IS", "NO", "LI", "GB", "CH", "gb", " de "]) expect(clarityAllowedCountry(c)).toBe(false);
    for (const c of [null, undefined, "", "XX", "USA", "1"]) expect(clarityAllowedCountry(c)).toBe(false);
    for (const c of ["US", "CA", "MX", "BR", "JP", "AU", "PH", "us"]) expect(clarityAllowedCountry(c)).toBe(true);
  });

  it("the route says yes for a visitor in the US, never caches, and says no elsewhere", async () => {
    expect(await ask("US")).toEqual({ body: { ok: true }, cache: "no-store" });
    expect((await ask("DE")).body).toEqual({ ok: false });
    expect((await ask()).body).toEqual({ ok: false });
  });

  it("the route says no to the site owner even in the US", async () => {
    session = { user: { email: "Boss@Example.com" } };
    expect((await ask("US")).body).toEqual({ ok: false });
    session = { user: { email: "someone@example.com" } };
    expect((await ask("US")).body).toEqual({ ok: true });
  });
});

describe("Clarity events", () => {
  it("names only the events worth filtering recordings by", () => {
    expect(clarityEventName("import_open", { from: "bar" })).toBe("import_open");
    expect(clarityEventName("share", { action: "open" })).toBe("share_open");
    expect(clarityEventName("share", { action: "done", how: "save" })).toBe("share_done");
    expect(clarityEventName("share", { action: "pr<script>ompt" })).toBe("share_prscriptompt");
    expect(clarityEventName("visit")).toBeNull();
    expect(clarityEventName("level_set")).toBeNull();
  });

  it("does nothing when Clarity is not loaded, and sends the event when it is", () => {
    const calls: unknown[][] = [];
    vi.stubGlobal("window", {});
    expect(() => clarityEvent("share", { action: "open" })).not.toThrow();
    vi.stubGlobal("window", { clarity: (...a: unknown[]) => void calls.push(a) });
    clarityEvent("share", { action: "open" });
    clarityEvent("visit");
    expect(calls).toEqual([["event", "share_open"]]);
  });
});
