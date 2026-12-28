import NextAuth from "next-auth";
import { after } from "next/server";
import { headers } from "next/headers";
import { DrizzleAdapter } from "@auth/drizzle-adapter";
import { getDb } from "@/db";
import { accounts, sessions, users, verificationTokens } from "@/db/schema";
import { SERVER_VISITOR, recordEvent } from "@/server/events";
import { noteProviderAnswer, reportAuthError } from "@/server/report-error";
import type { SignInFailContext } from "@/server/signin-attempts";
import { DISCORD_ISSUER, buildProviders } from "@/lib/auth-providers";

// Only offer providers that are configured, so one is enough to run.
export { DISCORD_ISSUER };
const providers = buildProviders({ discord: Boolean(process.env.AUTH_DISCORD_ID), google: Boolean(process.env.AUTH_GOOGLE_ID) });

export const providerList = providers.map((p) => {
  const id = typeof p === "function" ? p().id : p.id;
  return { id, name: id === "discord" ? "Discord" : "Google" };
});

/**
 * Accounts need a database, a secret and at least one provider. Until all
 * three are set, the site runs in guest mode instead of erroring.
 */
export const authConfigured = Boolean(process.env.DATABASE_URL && process.env.AUTH_SECRET && providers.length);

/**
 * What the failing request looked like: the user-agent (turned into a label later) and the names of its cookies.
 * headers() has to be called while the request is still running, so this starts the read at once and hands back
 * a promise. Outside a request it resolves to null.
 */
function failContext(): Promise<SignInFailContext | null> {
  try {
    return headers().then(
      (h) => ({
        userAgent: h.get("user-agent"),
        cookieNames: (h.get("cookie") ?? "").split(";").map((c) => c.split("=")[0].trim()).filter(Boolean),
      }),
      () => null,
    );
  } catch {
    return Promise.resolve(null);
  }
}

export const { handlers, auth, signIn, signOut } = NextAuth(() => ({
  adapter: DrizzleAdapter(getDb(), {
    usersTable: users,
    accountsTable: accounts,
    sessionsTable: sessions,
    verificationTokensTable: verificationTokens,
  }),
  providers,
  session: { strategy: "database" },
  // Show sign-in problems on the board instead of the bare Auth.js page.
  pages: { error: "/" },
  // Sign-in failures happen inside Auth.js, out of reach of the app's own error reporting.
  logger: {
    // Auth.js drops the provider's own error code from OAuthCallbackError; this is the only place it shows up.
    debug: (message, metadata) => noteProviderAnswer(message, metadata),
    error: (error) => {
      // after() keeps the function alive until the alert is sent; outside a request it throws, so send directly.
      const ctx = failContext();
      try {
        after(async () => reportAuthError(error, await ctx));
      } catch {
        void ctx.then((c) => reportAuthError(error, c));
      }
    },
  },
  events: {
    async signIn({ user, account, isNewUser }) {
      if (!user.id) return;
      try {
        await recordEvent(getDb(), {
          name: "sign_in",
          visitorId: SERVER_VISITOR,
          userId: user.id,
          props: { new_user: Boolean(isNewUser), provider: account?.provider ?? null },
        });
      } catch (e) {
        console.error("sign-in event failed", e);
      }
    },
  },
  trustHost: true,
}));

export async function requireUserId(): Promise<string> {
  if (!authConfigured) throw new Error("Sign in is not available on this server yet.");
  const session = await auth();
  const id = session?.user?.id;
  if (!id) throw new Error("Sign in to save your board.");
  return id;
}
