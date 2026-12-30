import type { Metadata } from "next";
import Link from "next/link";
import { auth, authConfigured } from "@/auth";
import { getDb } from "@/db";
import { getBoard } from "@/server/board";
import { Calculator } from "@/components/Calculator";
import { hoursText } from "@/lib/calculator";
import { SITE_URL } from "@/lib/site-url";
import { socialCards } from "@/lib/social";
import { DATA_CHECKED, DATA_CHECKED_TEXT, DATA_SEASON } from "@/lib/site";
import { CHAMPION, DEFAULT_POINTS_PER_HOUR, LORD, pointsBetween } from "@/lib/proficiency";

const fmt = (n: number) => n.toLocaleString("en-US");
const hours = (points: number) => Math.round(points / DEFAULT_POINTS_PER_HOUR);
const TO_LORD = pointsBetween(1, LORD);
const TO_CHAMPION = pointsBetween(1, CHAMPION);
const LORD_TO_CHAMPION = pointsBetween(LORD, CHAMPION);

// Searchers type "marvel rivals proficiency calculator" and "lord calculator", so the title carries both words (a result
// title is cut at about 60 characters). History: a question-first title until Dec 16, 2026, then "Lord & Champion
// Calculator: Hours Left" (clicks per impression 1.9% before, 1.7% after, with impressions doubling at the same time).
// Changed again on Dec 30, 2026 to add "proficiency"; compare Search Console on Jan 13, 2027 against that 1.7%.
// The Champion hours are an estimate (the Lord rate is applied to every level), so the description says so.
const title = "Marvel Rivals Proficiency Calculator: Hours to Lord";
const description = `Marvel Rivals proficiency calculator. Enter a hero's level for the points, hours and date left to Lord (about ${hours(TO_LORD)} hours) or Champion (about ${hours(TO_CHAMPION)}, estimated).`;

export const metadata: Metadata = {
  title: { absolute: title },
  description,
  alternates: { canonical: "/calculator" },
  ...socialCards(title, description, "/calculator"),
};

const FAQ: { q: string; a: string }[] = [
  {
    q: "How many hours does it take to get Lord?",
    a: `About ${hours(TO_LORD)} hours on one hero from level 1. Lord is level 20 and takes ${fmt(TO_LORD)} proficiency points. From level 15 it is ${hoursText(pointsBetween(15, LORD) / DEFAULT_POINTS_PER_HOUR)}.`,
  },
  {
    q: "How many hours does it take to get Champion?",
    a: `About ${hours(TO_CHAMPION)} hours on one hero from level 1. Champion is level 50 and takes ${fmt(TO_CHAMPION)} proficiency points. From Lord it is about ${hours(LORD_TO_CHAMPION)} hours.`,
  },
  {
    q: "How many hours from Lord to Champion?",
    a: `About ${hours(LORD_TO_CHAMPION)} hours. Every level from 20 to 49 costs 1,600 points, ${fmt(LORD_TO_CHAMPION)} in all. Reaching Champion from level 1 takes about ${hours(TO_CHAMPION)} hours.`,
  },
  {
    q: "How accurate is the estimate?",
    a: `It assumes about ${DEFAULT_POINTS_PER_HOUR} proficiency points an hour, a common average. Finishing the hero's proficiency missions every match is faster; playing without them is slower. The points each level costs were measured by players, since the game does not publish them.`,
  },
  {
    q: "Does time on one hero count toward another?",
    a: "No. Every hero has its own proficiency level and points, so set the hours you play that hero, not your total playtime.",
  },
];

export default async function CalculatorPage() {
  const session = authConfigured ? await auth() : null;
  const userId = session?.user?.id;
  const board = userId ? await getBoard(getDb(), userId) : null;
  const boardLevels = board
    ? Object.fromEntries(Object.entries(board.levels).map(([id, e]) => [id, e.level]))
    : null;

  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebPage", name: title, description, url: `${SITE_URL}/calculator`, dateModified: DATA_CHECKED },
      {
        "@type": "FAQPage",
        mainEntity: FAQ.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
      },
    ],
  };

  return (
    <div className="wrap prose-page calc-page">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }} />
      <header className="top">
        <div>
          <h1 className="page-title">Marvel Rivals proficiency calculator</h1>
          <p className="sub">
            About {hours(TO_LORD)} hours to Lord and {hours(TO_CHAMPION)} hours to Champion from level 1, at the default pace. Set the level you are at and how
            much you play, and see the hours, the date and the rewards on the way. Point costs per level are on the <Link href="/ranks">ranks guide</Link>. Checked against the
            game on {DATA_CHECKED_TEXT} ({DATA_SEASON}).
          </p>
        </div>
      </header>

      <Calculator boardLevels={boardLevels} />

      <section className="panel prose">
        <h2>Questions</h2>
        {FAQ.map((f) => (
          <div key={f.q} className="faq">
            <h3>{f.q}</h3>
            <p>{f.a}</p>
          </div>
        ))}
      </section>
    </div>
  );
}
