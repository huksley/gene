/**
 * Change-request watchdog. Once an issue has an open MR/PR — whether a previous
 * Gene run opened it, or a human attached a draft for Gene to continue — this
 * module finds it, reads the forge for two kinds of signal, and decides whether
 * the agent should be (re-)dispatched:
 *
 *   - **failing CI** — a GitLab pipeline / GitHub Actions run that failed; and
 *   - **new human review comments** on the MR/PR.
 *
 * Discovery uses only an MR/PR *linked* to the issue in the tracker (by iid, so
 * it works even when the change request lives on a branch other than the
 * issue's), or the open one on the issue's own branch. URLs mentioned in the
 * description or comments are never treated as the issue's change request.
 *
 * A small per-issue cursor (in Postgres, see db.ts) records what we've already
 * acted on — the failed head SHA and the newest handled comment — so we dispatch
 * once per signal, not on every poll. The In-Review rules:
 *
 *   - a **new human comment** since the cursor → act (even while CI runs — a
 *     reviewer shouldn't have to wait for a pipeline to be heard).
 *   - CI **failed** at a head we haven't handled → act.
 *   - CI still **running** with nothing else new → wait (no-op); don't pile a
 *     fresh run onto mid-flight CI.
 *   - otherwise → no-op, and the daemon moves on to other issues.
 *
 * Picking up an *attached draft* (a Todo issue that already has an open MR/PR) is
 * the same machinery with `alwaysAct` — there's queued work to continue, so we
 * dispatch regardless of whether CI/comments changed.
 */

import { getDb } from "./db.ts";
import { commentIsIgnored } from "./ignore.ts";
import { tracker } from "./tracker/index.ts";
import type { Forge, ChangeRequestReview, ReviewComment } from "./forge/index.ts";
import { findChangeRequestRefs, refMatchesTarget, type RepoTarget } from "./repos.ts";
import type { Issue } from "./tracker/index.ts";
import logger from "./logger.ts";

/** What the agent needs to know to address/continue the change request (fed into the prompt). */
export type ReviewContext = {
  /** Human term for a change request on this forge ("merge request" / "pull request"). */
  crTerm: string;
  /** Web URL of the MR/PR. */
  crUrl: string;
  /** MR iid / PR number, as a string (identifies the change request to the forge CLI). */
  iid: string;
  /** <boolean> `true` while the change request is still a draft / work-in-progress. */
  isDraft: boolean;
  /** The change request's own branches — the worktree checks out the source branch. */
  sourceBranch: string;
  targetBranch: string;
  ci: ChangeRequestReview["ci"];
  newComments: ReviewComment[];
};

type ReviewCursor = { handledFailedSha?: string; handledCommentAt?: string };

export type ReviewOutcome =
  | { act: false; reason: string }
  | { act: true; reason: string; context: ReviewContext; nextCursor: ReviewCursor };

type CursorRow = { handled_failed_sha: string | null; handled_comment_at: string | null };

const readCursor = async (issueId: string): Promise<ReviewCursor> => {
  const db = await getDb();
  const res = await db.query<CursorRow>(
    "SELECT handled_failed_sha, handled_comment_at FROM review_cursor WHERE issue_id = $1",
    [issueId]
  );
  const row = res.rows[0];
  if (!row) {
    return {};
  }
  return {
    handledFailedSha: row.handled_failed_sha ?? undefined,
    handledCommentAt: row.handled_comment_at ?? undefined
  };
};

/** Persist the cursor for an issue (upsert). Called once the agent is dispatched. */
export const writeCursor = async (issueId: string, cursor: ReviewCursor): Promise<void> => {
  const db = await getDb();
  await db.query(
    `INSERT INTO review_cursor (issue_id, handled_failed_sha, handled_comment_at, updated_at)
       VALUES ($1, $2, $3, now())
     ON CONFLICT (issue_id) DO UPDATE SET
       handled_failed_sha = EXCLUDED.handled_failed_sha,
       handled_comment_at = EXCLUDED.handled_comment_at,
       updated_at = now()`,
    [issueId, cursor.handledFailedSha ?? null, cursor.handledCommentAt ?? null]
  );
};

/** Inputs to change-request selection, with forge reads injected so it can be tested. */
export type ChangeRequestSources = {
  branchName: string;
  /** URLs of the issue's tracker attachments/links (the forge integration's MR/PR link). */
  attachmentUrls: string[];
  target: RepoTarget;
  byIid: (iid: string) => Promise<ChangeRequestReview | null>;
  byBranch: (branch: string) => Promise<ChangeRequestReview | null>;
};

/** True when one of the issue's attachment URLs already links change request `iid` in `target`. */
export const isChangeRequestLinked = (attachmentUrls: string[], target: RepoTarget, iid: string): boolean =>
  attachmentUrls.some(url => findChangeRequestRefs(url).some(ref => refMatchesTarget(ref, target) && ref.iid === iid));

/**
 * The change requests an issue owns: the ones *linked* to it in the tracker, then
 * the open one on the issue's own branch. MR/PR URLs in the description or comments
 * are deliberately ignored — descriptions routinely cite *related* MRs as background
 * ("!1786 removed this, !1804 reverted it"), and treating those as the issue's own
 * got an unrelated open MR picked up and a merged one read as "done".
 */
const ownedChangeRequests = async (src: ChangeRequestSources): Promise<ChangeRequestReview[]> => {
  const owned: ChangeRequestReview[] = [];
  const add = (review: ChangeRequestReview | null) => {
    if (review && !owned.some(r => r.iid === review.iid)) {
      owned.push(review);
    }
  };
  for (const url of src.attachmentUrls) {
    for (const ref of findChangeRequestRefs(url)) {
      if (refMatchesTarget(ref, src.target) && !owned.some(r => r.iid === ref.iid)) {
        add(await src.byIid(ref.iid));
      }
    }
  }
  add(await src.byBranch(src.branchName));
  return owned;
};

/** The issue's open change request (linked first, then on its branch), or null. */
export const pickOpenChangeRequest = async (src: ChangeRequestSources): Promise<ChangeRequestReview | null> =>
  (await ownedChangeRequests(src)).find(r => r.state === "open") ?? null;

/**
 * The issue's merged change request — this ends the lifecycle (moves it to Done), so
 * none of its change requests may still be open (a multi-MR issue isn't done while
 * one is in flight).
 */
export const pickMergedChangeRequest = async (src: ChangeRequestSources): Promise<ChangeRequestReview | null> => {
  const owned = await ownedChangeRequests(src);
  if (owned.some(r => r.state === "open")) {
    return null;
  }
  return owned.find(r => r.state === "merged") ?? null;
};

const sourcesFor = async (
  issue: Issue,
  target: RepoTarget,
  forge: Forge
): Promise<ChangeRequestSources> => {
  let attachmentUrls: string[] = [];
  try {
    attachmentUrls = (await tracker.getAttachments(issue)).map(a => a.url);
  } catch (error) {
    logger.warn(
      `${logger.tag.review} [${issue.identifier}] could not read ${tracker.name} attachments:`,
      error instanceof Error ? error.message : error
    );
  }
  return {
    branchName: issue.branchName,
    attachmentUrls,
    target,
    byIid: iid => forge.getReviewByIid(target, iid),
    byBranch: branch => forge.getReviewStatus(target, branch)
  };
};

/** The issue's currently-open change request, or null. */
export const findOpenChangeRequest = async (
  issue: Issue,
  target: RepoTarget,
  forge: Forge
): Promise<ChangeRequestReview | null> => pickOpenChangeRequest(await sourcesFor(issue, target, forge));

/** The issue's change request if it has already merged (see pickMergedChangeRequest), or null. */
export const findMergedChangeRequest = async (
  issue: Issue,
  target: RepoTarget,
  forge: Forge
): Promise<ChangeRequestReview | null> => pickMergedChangeRequest(await sourcesFor(issue, target, forge));

const toContext = (forge: Forge, review: ChangeRequestReview, newComments: ReviewComment[]): ReviewContext => ({
  crTerm: forge.changeRequestTerm,
  crUrl: review.url,
  iid: review.iid,
  isDraft: review.isDraft,
  sourceBranch: review.sourceBranch,
  targetBranch: review.targetBranch,
  ci: review.ci,
  newComments
});

/**
 * The comments posted since the cursor: those the agent should act on, and those it must
 * not because their author has no role on a public repo. Gene's own and ignore-listed
 * comments are in neither.
 */
export const newReviewComments = (
  comments: ReviewComment[],
  handledCommentAt: string | undefined,
  forgeName: string
): { act: ReviewComment[]; untrusted: ReviewComment[] } => {
  const fresh = comments.filter(
    c =>
      !c.isAgent &&
      (handledCommentAt === undefined || c.createdAt > handledCommentAt) &&
      // Ignore-listed review comments don't re-trigger, and (since toContext feeds the
      // prompt from these) are also kept out of what the agent is asked to address.
      !commentIsIgnored(forgeName, c.body)
  );
  return { act: fresh.filter(c => c.isTrusted), untrusted: fresh.filter(c => !c.isTrusted) };
};

/**
 * Given an already-found open change request, decide whether to (re-)dispatch the
 * agent, comparing CI + comments against the persisted cursor. New human comments
 * act immediately, even while CI is still running. With `alwaysAct` (picking up an
 * attached draft), dispatch even if nothing changed — there's work queued — but skip
 * when CI is mid-flight *and* there's nothing new, to avoid racing it. Reads state
 * but writes nothing; the caller persists `nextCursor` only if it actually dispatches.
 */
const decideReviewOutcome = async (
  review: ChangeRequestReview,
  issueId: string,
  forge: Forge,
  alwaysAct: boolean
): Promise<ReviewOutcome> => {
  const cursor = await readCursor(issueId);
  const { act: newComments, untrusted } = newReviewComments(review.comments, cursor.handledCommentAt, forge.name);
  // Say who was passed over and how to let them in, or a real reviewer would wonder.
  const passedOver =
    untrusted.length > 0
      ? `; ignoring ${untrusted.length} comment(s) from people without a role on this public repo ` +
        `(${[...new Set(untrusted.map(c => c.author))].join(", ")}) — allow with GENE_TRUSTED_COMMENTERS`
      : "";
  const ciNewlyFailed = review.ci.status === "failed" && cursor.handledFailedSha !== review.headSha;

  const reasons: string[] = [];
  if (ciNewlyFailed) {
    reasons.push(`CI failed${review.ci.detail ? ` (${review.ci.detail})` : ""}`);
  }
  if (newComments.length > 0) {
    reasons.push(`${newComments.length} new review comment(s)`);
  }

  // New human comments activate the agent immediately, even while CI is mid-flight —
  // a reviewer shouldn't have to wait for a pipeline to finish to be heard. Running CI
  // only gates the no-new-signal cases below: a still-running pipeline can't be a
  // *failure* yet, and we don't pile an alwaysAct draft pickup onto mid-flight CI.
  if (reasons.length === 0) {
    if (review.ci.status === "running") {
      return { act: false, reason: `CI still running, no new comments — waiting${passedOver}` };
    }
    if (!alwaysAct) {
      return { act: false, reason: `nothing new (CI ${review.ci.status}, no new comments)${passedOver}` };
    }
    // Draft pickup: act anyway — the open change request itself is the work.
    reasons.push(review.isDraft ? "continuing the attached draft" : "continuing the attached change request");
  }

  // Advance the cursor to what we're about to act on. We deliberately advance the
  // failed-SHA even though the fix may not land: re-running the same agent on the
  // same failing commit won't help, and the agent's pushed fix produces a new SHA
  // (which re-triggers if it fails again). New comments always re-trigger.
  const newestCommentAt =
    newComments.length > 0 ? newComments[newComments.length - 1]!.createdAt : cursor.handledCommentAt;

  return {
    act: true,
    reason: reasons.join(" + "),
    context: toContext(forge, review, newComments),
    nextCursor: {
      handledCommentAt: newestCommentAt,
      handledFailedSha: review.ci.status === "failed" ? review.headSha : cursor.handledFailedSha
    }
  };
};

/**
 * In-Review evaluation: find the issue's open change request and decide whether
 * failing CI / new review comments warrant a re-dispatch (gated — a quiet, green
 * CR is a no-op).
 */
export const evaluateReview = async (
  issue: Issue,
  target: RepoTarget,
  forge: Forge
): Promise<ReviewOutcome> => {
  const review = await findOpenChangeRequest(issue, target, forge);
  if (!review) {
    return { act: false, reason: "no open change request for the issue (merged, closed, or not opened yet)" };
  }
  return decideReviewOutcome(review, issue.identifier, forge, false);
};

/**
 * Draft pickup: if a Todo issue already has an open MR/PR attached, return an
 * outcome that continues it (always acts). Returns null when nothing is attached,
 * so the caller proceeds with a fresh start instead.
 */
export const evaluateDraftPickup = async (
  issue: Issue,
  target: RepoTarget,
  forge: Forge
): Promise<ReviewOutcome | null> => {
  const review = await findOpenChangeRequest(issue, target, forge);
  if (!review) {
    return null;
  }
  return decideReviewOutcome(review, issue.identifier, forge, true);
};
