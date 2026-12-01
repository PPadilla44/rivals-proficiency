import { auth, authConfigured } from "@/auth";
import { clarityAllowedCountry } from "@/server/clarity";
import { isAdminEmail } from "@/lib/flags";

/** Whether this browser may load Clarity: not in Europe, the UK or Switzerland, and not the site owner. Per request, never cached. */
export async function GET(req: Request) {
  let ok = clarityAllowedCountry(req.headers.get("x-vercel-ip-country"));
  if (ok) {
    try {
      const session = authConfigured ? await auth() : null;
      if (isAdminEmail(session?.user?.email)) ok = false;
    } catch {
      // If the session cannot be read, leave Clarity off rather than risk recording the owner.
      ok = false;
    }
  }
  return Response.json({ ok }, { headers: { "cache-control": "no-store" } });
}
