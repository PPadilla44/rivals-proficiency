"use client";

import { useEffect } from "react";
import { CLARITY_ID } from "@/lib/clarity";

/** Asks the server whether Clarity may run here, and only then adds its script, once the page has settled. */
export function ClarityLoader() {
  useEffect(() => {
    let cancelled = false;
    const start = async () => {
      try {
        const res = await fetch("/api/clarity-ok", { cache: "no-store" });
        const { ok } = (await res.json()) as { ok?: boolean };
        if (!ok || cancelled || document.getElementById("clarity-script")) return;
        const w = window as unknown as { clarity?: ((...a: unknown[]) => void) & { q?: unknown[] } };
        w.clarity =
          w.clarity ||
          function (...a: unknown[]) {
            (w.clarity!.q = w.clarity!.q || []).push(a);
          };
        const s = document.createElement("script");
        s.id = "clarity-script";
        s.async = true;
        s.src = `https://www.clarity.ms/tag/${CLARITY_ID}`;
        document.head.appendChild(s);
      } catch {}
    };
    // Wait for the browser to be idle so the page is never slowed down.
    const idle = (window as unknown as { requestIdleCallback?: (f: () => void) => void }).requestIdleCallback;
    if (idle) idle(start);
    else setTimeout(start, 2000);
    return () => {
      cancelled = true;
    };
  }, []);
  return null;
}
