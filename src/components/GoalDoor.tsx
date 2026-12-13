"use client";

import { useEffect, useRef, useState } from "react";
import { track } from "@/lib/track";

/** Where the goal line is shown. Recorded with every press so the two spots can be compared. */
export type GoalFrom = "calc" | "board";

export type GoalAnswer = "yes" | "free" | "no";

const LS_ANSWERED = "pb-goal-answered";

const ANSWERS: { id: GoalAnswer; label: string }[] = [
  { id: "yes", label: "Yes" },
  { id: "free", label: "Only if free" },
  { id: "no", label: "No" },
];

/**
 * A two-week test, not a feature: a quiet line for weekly goal tracking that does not exist yet. Pressing it says
 * so plainly and asks one question. Someone who has answered is not asked again, on either page.
 */
export function GoalDoor({ from }: { from: GoalFrom }) {
  // null until this browser has been checked, so the page the server drew never differs from the first client draw.
  const [state, setState] = useState<"line" | "ask" | "thanks" | "hidden" | null>(null);
  const seen = useRef(false);

  useEffect(() => {
    let answered = false;
    try {
      answered = localStorage.getItem(LS_ANSWERED) === "1";
    } catch {}
    /* eslint-disable react-hooks/set-state-in-effect -- reads this browser's saved answer once after mount */
    setState(answered ? "hidden" : "line");
    /* eslint-enable react-hooks/set-state-in-effect */
    if (!answered && !seen.current) {
      seen.current = true;
      track("calc", { action: "goal_seen", from });
    }
  }, [from]);

  if (state === null || state === "hidden") return null;

  if (state === "thanks") {
    return (
      <p className="goal-door goal-thanks" role="status">
        Thanks, that helps me decide what to build.
      </p>
    );
  }

  if (state === "ask") {
    const answer = (a: GoalAnswer) => {
      track("calc", { action: "goal_answer", from, answer: a });
      try {
        localStorage.setItem(LS_ANSWERED, "1");
      } catch {}
      setState("thanks");
    };
    return (
      <div className="goal-door goal-ask" role="group" aria-label="Weekly goals question">
        <p>Weekly goals are not built yet. I am checking whether people want them. Would you pay $5 a month for them?</p>
        <div className="goal-answers">
          {ANSWERS.map((a) => (
            <button key={a.id} type="button" className="btn small" onClick={() => answer(a.id)}>
              {a.label}
            </button>
          ))}
        </div>
      </div>
    );
  }

  return (
    <button
      type="button"
      className="goal-door goal-line"
      onClick={() => {
        track("calc", { action: "goal", from });
        setState("ask");
      }}
    >
      Set a weekly goal <span aria-hidden="true">&middot;</span> coming soon
    </button>
  );
}
