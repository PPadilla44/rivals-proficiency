import type { Metadata } from "next";
import { auth, authConfigured } from "@/auth";
import { DeleteAccount } from "@/components/DeleteAccount";
import Link from "next/link";
import { FEEDBACK_URL } from "@/lib/site";

export const metadata: Metadata = {
  title: "Privacy",
  description:
    "What Proficiency Board stores when you sign in, import screenshots or use it as a guest, which services handle it, and how to delete your account and data.",
  alternates: { canonical: "/privacy" },
};

export default async function PrivacyPage() {
  const session = authConfigured ? await auth() : null;

  return (
    <div className="wrap prose-page">
      <header className="top">
        <div>
          <h1 className="page-title">Privacy</h1>
          <p className="sub">
            Updated December 28, 2026. Short version: only what the board
            needs, never sold.
          </p>
        </div>
      </header>

      <section className="panel prose">
        <h2>What is stored</h2>
        <ul>
          <li>
            <strong>From Discord or Google when you sign in:</strong> your
            display name, email address and avatar, plus the ID that service
            uses for your account. The email is used only to identify your
            account; you will not get emails from the board.
          </li>
          <li>
            <strong>Your hero levels,</strong> and when you last changed each
            one.
          </li>
          <li>
            <strong>If you link Marvel Rivals:</strong> your in-game name and
            UID, per-hero playtime from the stats service, and your estimated
            points per hour.
          </li>
          <li>
            <strong>A session cookie</strong> that keeps you signed in. It is
            removed when you sign out.
          </li>
          <li>
            <strong>A count of the screenshots you import,</strong> with the
            time of each, to enforce the daily limit. The screenshots themselves
            are not stored (see below).
          </li>
        </ul>

        <h2>Screenshot import</h2>
        <p>
          When you import screenshots or photos of the Heroes tab, they are
          resized in your browser and sent to{" "}
          <a href="https://www.anthropic.com" target="_blank" rel="noreferrer">
            Anthropic
          </a>{" "}
          (Claude), which reads each hero&apos;s rank badge and sends the result
          back. The board keeps only the ranks you choose to save, never the
          images. Anthropic processes the images under its commercial terms,
          which do not allow using them to train its models. Avoid including
          anything else personal in the screenshots you upload.
        </p>

        <h2>Board link</h2>
        <p>
          If you are signed in, you can turn on a read-only link to your board
          from the account menu. It is off until you turn it on. While it is
          on, anyone who has the link can see your hero levels and an optional
          board name you type yourself (never your sign-in name, email or
          avatar). The address is a random code, the page asks search engines
          not to list it, and turning the link off or making a new one stops
          the old address at once. Deleting your account removes the link too.
        </p>

        <h2>Guest mode</h2>
        <p>
          Without signing in, levels are saved only in your browser&apos;s local
          storage. They never reach the server unless you sign in and choose to
          import them.
        </p>

        <h2>Analytics</h2>
        <p>
          Page visits are counted with Vercel Web Analytics, which does not use
          cookies or track you across sites. It records things like the page,
          the referring site and your country, so I can see which posts bring
          people in. Vercel Speed Insights measures how fast pages load on real
          devices, also without cookies.
        </p>
        <p>
          The board also records a few anonymous actions so I can tell whether
          it is useful: a visit, whether a page stayed open for 20 seconds or was
          scrolled, changing levels (how many, and for the newest hero which hero and level, so I can see how new heroes are
          used), using the calculator, tapping the Ko-fi links, pressing Import before signing in, whether you typed a level or held a button to change it, whether you saw the level tip, setting a focus or skip mark on a hero or opening the mark sheet (the marks themselves stay private to you and are never shown on a board link), and opening, reading and saving a screenshot import. When I am testing two versions of a page, it also records which one you were shown. Each notes
          whether you are on a phone or a computer and which site you arrived from
          (the site name only), and is tied to a random id
          stored in your browser, not a cookie, plus your account if you are
          signed in. Deleting your account deletes these too.
        </p>
        <p>
          When you press a sign-in button, the server also counts that press
          with the provider you chose and a rough label for the kind of browser
          (for example an app&apos;s built-in browser such as Instagram&apos;s).
          If a sign-in then fails, the same label, whether it was a phone or
          a computer and whether the sign-in cookie was present are counted too (cookie names only, never their contents).
          It does not keep your browser&apos;s full identifier, and the count
          is not tied to you or your account. I use it to tell whether sign-in
          problems come from my code or from apps that block sign-in.
        </p>
        <p>
          For a short period I am also using Microsoft Clarity to record how
          visitors move around the site (taps, scrolling, which buttons are
          pressed), so I can see where people get stuck. Anything you type, your
          account name and picture, your linked Marvel Rivals name, the name
          on a shared board and your uploaded screenshots are masked and are
          not sent. Hero names, levels and button labels are visible. Clarity sets two cookies of its own and sends the
          recordings to Microsoft, which handles them under its{" "}
          <a href="https://www.microsoft.com/privacy/privacystatement" rel="noopener noreferrer">privacy statement</a>.
          It is not loaded for visitors in the European Economic Area, the
          United Kingdom or Switzerland. I will remove it when I have what I
          need, and you can stop it any time by blocking clarity.ms in your
          browser.
        </p>

        <h2>Feedback</h2>
        <p>
          If you send a message with the Feedback form, I store the message, the
          kind you chose (bug, idea or other), the page you were on, whether you
          were on a phone or a computer, and the random id from your browser. If
          you type an email, I store that too, only so I can reply. If you were
          signed in, the message is tied to your account. I read the messages
          myself, and a short copy of each goes to a private chat channel only I
          can see. Deleting your account deletes your messages.
        </p>

        <h2>Who sees your data</h2>
        <p>
          Nobody else. Your board is private to your account and there are no
          public profiles. Nothing is sold or shared for advertising. The data
          lives with the services that run the site:{" "}
          <a href="https://vercel.com" target="_blank" rel="noreferrer">
            Vercel
          </a>{" "}
          (hosting) and{" "}
          <a href="https://neon.tech" target="_blank" rel="noreferrer">
            Neon
          </a>{" "}
          (database), and screenshots you import go to Anthropic as described
          above. When playtime sync is available, syncing sends your Marvel
          Rivals UID to MarvelRivalsAPI.com to look up playtime.
        </p>

        <h2>Deleting your data</h2>
        <p>
          Unlinking your Marvel Rivals account removes your synced playtime and
          keeps your levels. Deleting your account removes everything above
          right away. You can also revoke the board&apos;s access in Discord
          (User Settings, Authorized Apps) or in your Google Account (Security,
          Third-party apps and services).
        </p>
        {session?.user ? (
          <DeleteAccount />
        ) : (
          <p className="muted">
            Sign in on the board to see the delete option for your account.
          </p>
        )}

        <h2>Children</h2>
        <p>
          Proficiency Board is not meant for children under 13, and it does not
          knowingly collect their information. If you are under 13, please use
          the board as a guest and don&apos;t sign in. If you believe a child
          has signed up, contact me through the link below and I will delete the
          account.
        </p>

        <h2>Contact</h2>
        <p>
          Proficiency Board is a free fan project by Pablo Padilla, not
          affiliated with NetEase Games or Marvel. Questions and requests go to{" "}
          <a href={FEEDBACK_URL} target="_blank" rel="noreferrer">
            the project&apos;s GitHub page
          </a>
          . See also the <Link href="/terms">terms of use</Link>.
        </p>
      </section>
    </div>
  );
}
