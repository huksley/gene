/**
 * Pure agent-run retry classification, kept dependency-free so it can be unit
 * tested without pulling in the tracker singleton / Postgres that `invoke.ts`
 * transitively imports.
 *
 *  - `matchesTransient` recognises assistant text that signals the model API
 *    connection itself failed at the transport layer (a dropped socket mid-run),
 *    as opposed to a tool error. `claude -p` exits 0 in this case even though the
 *    work didn't finish, so we must detect it from the stream text.
 *  - `matchesAuthFailure` recognises the CLI's own "not logged in" output (an
 *    expired OAuth session, a bad API key). Re-spawning can't fix that — only a
 *    human re-login can — so it is never retried.
 *  - `usageLimitReason` recognises a run refused by a Claude usage limit (the 5-hour
 *    session limit, the weekly one). Quick re-spawns can't fix that but time does, so it
 *    is retried on its own slow schedule, `usageLimitDelayMs`, outside the retry budget.
 *  - `isRetriable` decides whether a finished run should be spawned again within
 *    the retry budget — covering both non-zero crashes and the deceptive exit-0
 *    "didn't actually finish" cases (silent crash / transient drop).
 */

/** Signatures in assistant text that mean the API transport dropped, not a tool failure. */
export const TRANSIENT_API_PATTERNS: RegExp[] = [
  /api error.*socket connection was closed/i,
  /api error.*connection.*closed/i,
  /api error.*network/i,
  /api error.*timeout/i,
  /econnreset/i,
  /upstream connect error/i,
  /fetch failed/i
];

/** True when `text` contains a known transient-transport signature. */
export const matchesTransient = (text: string): boolean =>
  TRANSIENT_API_PATTERNS.some(pattern => pattern.test(text));

/**
 * Signatures of the `claude` CLI failing to authenticate. Anchored to the start of
 * the text (the CLI emits them as a whole assistant block) or specific enough that
 * ordinary prose about auth code in the target repo won't trip them.
 */
export const AUTH_FAILURE_PATTERNS: RegExp[] = [
  /^\s*failed to authenticate\b/i,
  /^\s*invalid api key\b/i,
  /oauth (session|token) (has )?expired/i,
  /please run \/login\b/i,
  /^\s*api error:\s*401\b/i
];

/** True when `text` is the CLI reporting that it could not authenticate. */
export const matchesAuthFailure = (text: string): boolean =>
  AUTH_FAILURE_PATTERNS.some(pattern => pattern.test(text));

/** Whole-message signatures of a Claude usage limit, across CLI versions. */
const USAGE_LIMIT_PATTERNS: RegExp[] = [
  /^\s*you['’]ve hit your\b.{0,40}\blimit\b/i,
  /^\s*(claude (ai )?)?usage limit reached\b/i,
  /^\s*you['’]re out of (extra usage|usage credits)\b/i
];

/**
 * Why a run was refused by a usage limit (the CLI's own message, e.g. "You've hit your
 * session limit · resets 3pm"), or null when it wasn't. Reads the stream's terminal `result`
 * event only: that is the run's outcome, whereas a 429 mid-run may have been recovered from.
 */
export const usageLimitReason = (event: {
  is_error?: boolean;
  api_error_status?: number | null;
  result?: string;
}): string | null => {
  const text = event.result ?? "";
  const refused = event.is_error === true && event.api_error_status === 429;
  return refused || USAGE_LIMIT_PATTERNS.some(pattern => pattern.test(text))
    ? text.trim().slice(0, 300) || "rate limited (429)"
    : null;
};

const USAGE_LIMIT_DELAYS_MIN = [1, 5, 10, 20];

/**
 * Wait before retry number `retry` (1-based) of a usage-limited run: 1, 5, 10, then every
 * 20 minutes for as long as the limit lasts — a 5-hour window outlives any short budget.
 */
export const usageLimitDelayMs = (retry: number): number =>
  USAGE_LIMIT_DELAYS_MIN[Math.min(Math.max(retry, 1), USAGE_LIMIT_DELAYS_MIN.length) - 1]! * 60_000;

/**
 * Should a finished run be retried (within the AGENT_MAX_RETRIES budget)?
 *
 *  - The turn-limit (`error_max_turns`) is never retried — a re-run burns the
 *    same budget to the same wall.
 *  - An auth failure is never retried — every re-spawn fails the same way until
 *    a human logs in again.
 *  - Any non-zero exit is a crash/transient error → retry.
 *  - Exit 0 normally means "done", EXCEPT when the run didn't truly finish:
 *    a transient API drop was seen mid-stream, or the CLI never emitted its
 *    terminal `result`/`success` event (`resultSubtype !== "success"`).
 */
export const isRetriable = (
  exitCode: number,
  resultSubtype: string | undefined,
  transientFailure: boolean,
  authFailure = false
): boolean => {
  if (resultSubtype === "error_max_turns" || authFailure) {
    return false;
  }
  if (exitCode !== 0) {
    return true;
  }
  return transientFailure || resultSubtype !== "success";
};
