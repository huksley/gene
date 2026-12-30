/**
 * Requested retries — by the operator (the TUI's `r` inside a ticket), or by startup for
 * a run the previous daemon left unfinished ("resume"). A retry re-dispatches
 * the agent in the ticket's existing worktree without a new tracker comment (the
 * usual trigger), e.g. after a run died on an expired login. The poll loop consumes
 * a request the next time it sees the ticket (see processIssue in index.ts).
 * Dependency-free so it can be unit tested without the tracker / Postgres.
 */

export type RetrySource = "operator" | "resume";

const pendingRetries = new Map<string, RetrySource>();

/** Queue a retry for a ticket (idempotent per identifier; the operator's wins over a resume). */
export const requestRetry = (identifier: string, source: RetrySource = "operator"): void => {
  const id = identifier.toLowerCase();
  if (pendingRetries.get(id) !== "operator") {
    pendingRetries.set(id, source);
  }
};

/** Remove and return a pending retry's source, so each request dispatches at most once. */
export const takeRetryRequest = (identifier: string): RetrySource | undefined => {
  const id = identifier.toLowerCase();
  const source = pendingRetries.get(id);
  pendingRetries.delete(id);
  return source;
};
