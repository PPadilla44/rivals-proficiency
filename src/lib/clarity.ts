/**
 * Microsoft Clarity session recordings, a two-week look at where phone visitors get stuck in Import and Share.
 * Remove this file, ClarityLoader, /api/clarity-ok and the privacy paragraph to end it.
 */
export const CLARITY_ID = "zmfpwkpqwa";

type ClarityFn = (...args: unknown[]) => void;

/** Events worth filtering recordings by. Anything else is not sent. */
const FILTER_EVENTS = new Set(["import_open", "import_read", "import_save", "import_gate", "share", "board_cta", "exact_prompt"]);

/** The Clarity event name for a site event ("share" with action "open" becomes "share_open"), or null if not one to send. */
export function clarityEventName(name: string, props?: Record<string, unknown>): string | null {
  if (!FILTER_EVENTS.has(name)) return null;
  const action = typeof props?.action === "string" ? props.action.replace(/[^a-z_]/g, "").slice(0, 20) : "";
  return action ? `${name}_${action}` : name;
}

/** Marks a recording with an event so it can be found later. Does nothing when Clarity is not loaded (Europe, admins, blocked). */
export function clarityEvent(name: string, props?: Record<string, unknown>): void {
  try {
    const event = clarityEventName(name, props);
    const clarity = (window as unknown as { clarity?: ClarityFn }).clarity;
    if (event && typeof clarity === "function") clarity("event", event);
  } catch {}
}
