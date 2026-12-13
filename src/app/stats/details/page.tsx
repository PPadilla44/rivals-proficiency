import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { auth, authConfigured } from "@/auth";
import { getDb } from "@/db";
import { StatsNav } from "../StatsNav";
import { requireAdmin } from "../admin";
import { getRecentReferrers, getStats, type Stats } from "@/server/events";
import { sendDailyDigest } from "@/server/digest";
import { getBoardLinkStats } from "@/server/board-link-stats";
import { BoardLinkPanel } from "../BoardLinkPanel";
import { searchConsoleConfigured } from "@/server/search-console";
import { isAdminEmail as isAdmin, playtimeSyncEnabled } from "@/lib/flags";
import { playtimeSyncFlag, screenshotDailyCap } from "@/flags";
import { getProblems, sendTestAlert } from "@/server/alerts";
import { redirect } from "next/navigation";
import { countScans } from "@/server/board";
import { FEEDBACK_KIND_LABEL, listFeedback } from "@/server/feedback";

export const metadata: Metadata = { title: "Stats details", robots: { index: false, follow: false } };

function Totals({ s, title }: { s: Stats; title: string }) {
  const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "0%");
  const items: [string, string | number, string?][] = [
    ["Visitors", s.visitors],
    ["Interacted", s.interacted, `${pct(s.interacted, s.visitors)} of visitors changed a level or opened the import`],
    ["Signed-in visitors", s.signedInVisitors],
    ["Returning", s.returning, "visited on 2 or more days"],
    ["Sign-ins", s.signIns, `${s.newAccounts} new account${s.newAccounts === 1 ? "" : "s"}`],
    ["Heroes updated", s.levelSets, `${s.levelTaps} changes counting every button tap. Before October 5 the two were not separated.`],
    ["Imports saved", s.importsSaved, `${s.screenshotsRead} screenshots read`],
    ["Import answers", s.importRight + s.importOff, `${s.importRight} looks right, ${s.importOff} something's off`],
    [
      "Opened the feedback form",
      s.feedbackOpens,
      `header ${s.feedbackOpensBy.header}, footer ${s.feedbackOpensBy.footer}, link ${s.feedbackOpensBy.link}, after an import ${s.feedbackOpensBy.import}`,
    ],
    [
      "Clicked Ko-fi",
      s.kofiClicks,
      `header ${s.kofiClicksBy.header}, footer ${s.kofiClicksBy.footer}, after an import ${s.kofiClicksBy.import}`,
    ],
    [
      "Goal line: calculator",
      s.goal.calc.pressed,
      `seen by ${s.goal.calc.seen}, answers: yes ${s.goal.calc.yes}, only if free ${s.goal.calc.free}, no ${s.goal.calc.no}`,
    ],
    [
      "Goal line: board",
      s.goal.board.pressed,
      `seen by ${s.goal.board.seen}, answers: yes ${s.goal.board.yes}, only if free ${s.goal.board.free}, no ${s.goal.board.no}`,
    ],
    ["Could share", s.shareReady, "had 3 or more heroes at Lord or higher"],
    ["Opened Share", s.shareOpens, `button ${s.shareOpensBy.button}, nudge ${s.shareOpensBy.nudge}, idle nudge ${s.shareOpensBy.idle}`],
    ["Shared a picture", s.shareDone, `share sheet ${s.shareBy.share}, saved ${s.shareBy.save}, copied ${s.shareBy.copy}`],
  ];
  return (
    <section className="panel">
      <h2>{title}</h2>
      <div className="stat-grid">
        {items.map(([label, value, note]) => (
          <div key={label} className="stat">
            <span>{label}</span>
            <b>{value}</b>
            {note ? <small>{note}</small> : null}
          </div>
        ))}
      </div>
    </section>
  );
}

/** Admin-only: post a test message to the alert webhook, then come back with the result. */
async function testAlertAction() {
  "use server";
  const session = authConfigured ? await auth() : null;
  if (!isAdmin(session?.user?.email)) notFound();
  let result = "sent";
  try {
    await sendTestAlert();
  } catch (e) {
    console.error("test alert failed", e);
    result = "failed";
  }
  redirect(`/stats/details?alert=${result}`);
}

/** Admin-only: post the daily digest to the alert channel right now. */
async function digestNowAction() {
  "use server";
  const session = authConfigured ? await auth() : null;
  if (!isAdmin(session?.user?.email)) notFound();
  const cap = await screenshotDailyCap().catch(() => undefined);
  const result = await sendDailyDigest(getDb(), { force: true, cap });
  redirect(`/stats/details?alert=${result.sent ? "digest" : "failed"}`);
}

export default async function StatsDetailsPage({ searchParams }: PageProps<"/stats/details">) {
  const session = await requireAdmin();
  const alertResult = (await searchParams).alert;

  const db = getDb();
  const now = new Date();
  const [week, month, syncForYou, problems, readsToday, cap, referrers, notes, linkDay, linkWeek, linkMonth] = await Promise.all([
    getStats(db, 7),
    getStats(db, 30),
    playtimeSyncEnabled(session?.user, () => playtimeSyncFlag()),
    getProblems(db, 7),
    countScans(db),
    screenshotDailyCap(),
    getRecentReferrers(db, 7, 12),
    listFeedback(db, 30),
    getBoardLinkStats(db, new Date(now.getTime() - 86_400_000), now),
    getBoardLinkStats(db, new Date(now.getTime() - 7 * 86_400_000), now),
    getBoardLinkStats(db, new Date(now.getTime() - 30 * 86_400_000), now),
  ]);
  const syncNote = !process.env.MARVEL_RIVALS_API_KEY
    ? "off for everyone (no MARVEL_RIVALS_API_KEY yet)"
    : `${syncForYou ? "on" : "off"} for you; set who gets it with the playtime-sync flag in Vercel → Flags`;

  return (
    <div className="wrap prose-page">
      <StatsNav active="details" />
      <header className="top">
        <div>
          <p className="sub">Only accounts in ADMIN_EMAILS can see this page. The tables here count UTC days; the charts on the other tabs count Pacific days.</p>
          <p className="sub">
            Playtime sync: <b>{syncNote}</b>
          </p>
          <p className="sub">
            Screenshot reads in the last 24 hours:{" "}
            <b>
              {readsToday} of {cap}
            </b>{" "}
            (site-wide cap, set by the screenshot-daily-cap flag). Alerts go to{" "}
            <b>{process.env.ALERT_WEBHOOK_URL ? "your alert webhook" : "nowhere yet: set ALERT_WEBHOOK_URL"}</b>.
          </p>
          <p className="sub">
            Google Search in the daily digest:{" "}
            <b>{searchConsoleConfigured() ? "connected" : "not connected (set GOOGLE_SERVICE_ACCOUNT_JSON in Vercel)"}</b>
          </p>
          {process.env.ALERT_WEBHOOK_URL ? (
            <form action={testAlertAction} className="actions" style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 8 }}>
              <button className="btn small">Send test alert</button>
              <button className="btn small" formAction={digestNowAction}>
                Send daily digest now
              </button>
              {alertResult === "sent" || alertResult === "digest" ? <span className="sub">Sent. Check your Discord channel.</span> : null}
              {alertResult === "failed" ? (
                <span className="sub danger-error">Couldn&apos;t send. Check the webhook URL in Vercel.</span>
              ) : null}
            </form>
          ) : null}
        </div>
      </header>
      <BoardLinkPanel day={linkDay} week={linkWeek} month={linkMonth} />
      <section className="panel rank-table-wrap">
        <h2>Problems, last 7 days</h2>
        {problems.length ? (
          <div className="table-scroll">
            <table className="rank-table">
              <thead>
                <tr>
                  <th scope="col">What</th>
                  <th scope="col">Count</th>
                  <th scope="col">Last seen (UTC)</th>
                  <th scope="col">Last detail</th>
                </tr>
              </thead>
              <tbody>
                {problems.map((p) => (
                  <tr key={p.kind}>
                    <th scope="row">{p.label}</th>
                    <td>{p.count}</td>
                    <td>{p.lastAt.slice(0, 16).replace("T", " ")}</td>
                    <td>{p.lastDetail ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted-note">None. Failed imports, a spent API budget, the daily cap, unknown hero names and server errors show up here.</p>
        )}
      </section>
      <section className="panel" id="feedback">
        <h2>
          Feedback, last 30 days <b>{notes.length}</b>
        </h2>
        {notes.length ? (
          <div className="stats-feedback">
            {notes.map((f) => (
              <article key={f.id}>
                <header>
                  <b>{FEEDBACK_KIND_LABEL[f.kind]}</b>
                  <span>{f.createdAt.slice(0, 16).replace("T", " ")} UTC</span>
                  <span>{f.signedIn ? "signed in" : "guest"}</span>
                  {f.device ? <span>{f.device === "mobile" ? "phone" : "computer"}</span> : null}
                  {f.page ? <span>{f.page}</span> : null}
                  {f.email ? <a href={`mailto:${f.email}`}>{f.email}</a> : null}
                </header>
                <p>{f.message}</p>
              </article>
            ))}
          </div>
        ) : (
          <p className="muted-note">None yet. Messages from the Feedback form in the footer show up here, newest first.</p>
        )}
      </section>
      <Totals s={week} title="Last 7 days" />
      <Totals s={month} title="Last 30 days" />
      <section className="panel rank-table-wrap">
        <h2>By device, last 30 days</h2>
        <div className="table-scroll">
          <table className="rank-table">
            <thead>
              <tr>
                <th scope="col">Device</th>
                <th scope="col">Visitors</th>
                <th scope="col">Interacted</th>
                <th scope="col">Signed in</th>
                <th scope="col">Heroes updated</th>
              </tr>
            </thead>
            <tbody>
              {month.devices.length ? (
                month.devices.map((d) => (
                  <tr key={d.device}>
                    <th scope="row">{d.device === "mobile" ? "Phone or tablet" : "Computer"}</th>
                    <td>{d.visitors}</td>
                    <td>
                      {d.interacted}
                      {d.visitors ? ` (${Math.round((d.interacted / d.visitors) * 100)}%)` : ""}
                    </td>
                    <td>{d.signedIn}</td>
                    <td>{d.levelSets}</td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={5}>Nothing yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <p className="muted-note">Counted from October 2, 2026, when the site started recording the device. Earlier visits are not included.</p>
      </section>
      <section className="panel rank-table-wrap">
        <h2>Where visitors came from, last 7 days</h2>
        <div className="table-scroll">
          <table className="rank-table">
            <thead>
              <tr>
                <th scope="col">Site</th>
                <th scope="col">Visitors</th>
              </tr>
            </thead>
            <tbody>
              {referrers.length ? (
                referrers.map((r) => (
                  <tr key={r.ref}>
                    <th scope="row">{r.ref === "direct" ? "Direct (typed, bookmark, or an app that hides the source)" : r.ref}</th>
                    <td>{r.visitors}</td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={2}>Nothing yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <p className="muted-note">Counted from October 6, 2026, when the site started recording this. A daily digest of this page posts to the alert channel each morning.</p>
      </section>
      <section className="panel rank-table-wrap">
        <h2>By day</h2>
        <div className="table-scroll">
          <table className="rank-table">
            <thead>
              <tr>
                <th scope="col">Day</th>
                <th scope="col">Visitors</th>
                <th scope="col">Interacted</th>
                <th scope="col">Heroes updated</th>
                <th scope="col">Imports saved</th>
              </tr>
            </thead>
            <tbody>
              {month.daily.length ? (
                month.daily.map((d) => (
                  <tr key={d.day}>
                    <th scope="row">{d.day}</th>
                    <td>{d.visitors}</td>
                    <td>{d.interacted}</td>
                    <td>{d.levelSets}</td>
                    <td>{d.importsSaved}</td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={5}>No events yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
