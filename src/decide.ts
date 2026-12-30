/**
 * Pure decision function: given an issue and its comment transcript, decide what
 * the daemon should do this cycle. No side effects — trivially testable.
 *
 * Linear workflow *states* drive the lifecycle:
 *   - TRIGGER_STATE  (Todo)        → fresh work        → processing
 *   - BLOCKED_STATE  (Blocked)     → Gene asked a Q    → resume when a human replies
 *   - ACTIVE_STATE   (In Progress) → Gene working      → handle new human feedback
 *   - REVIEW_STATE   (In Review)   → a CR is open      → check the forge for review
 *                                                        feedback / failing CI
 * The Gene label is an ownership tag and plays no part here.
 *
 * `check-review` is the one decision that can't be made from Linear alone — the
 * daemon resolves it impurely against the forge (see review.ts). A *Linear*
 * comment on an In-Review issue is still handled here, as ordinary feedback.
 */

import { env, WATCHED_STATES } from "./config.ts";
import { commentIsIgnored } from "./ignore.ts";
import type { Comment, Issue } from "./tracker/index.ts";

export type Action =
  | { kind: "nothing"; reason: string }
  | { kind: "ask-clarification"; reason: string; missingSections: string[] }
  | { kind: "processing" }
  | { kind: "resume"; latestUserCommentId: string; late: boolean }
  | { kind: "feedback"; latestUserCommentId: string; late: boolean }
  | { kind: "check-review" };

/** What Gene's last run on a ticket had read when it started (see comment_cursor in db.ts). */
export type CommentCursor = {
  /** `createdAt` of the newest comment the run was given ("" when there were none). */
  seenAt: string;
  /** How many runs in a row were started only by a late comment (see `late`). */
  lateFollowUps: number;
};

/**
 * A *late* comment was posted during a run, so it predates Gene's closing comment. It
 * gets a follow-up run, but only this many in a row: an agent comment that lost its
 * marker looks exactly like one, and would otherwise start a new run forever.
 */
export const MAX_LATE_FOLLOW_UPS = 3;

/** Headings (from GENE_REQUIRE_SECTIONS) that are absent or have an empty body.
 *  Exported so the programs flow can reuse it for its own section gate. */
export const findMissingSections = (desc: string, required: string[]): string[] => {
  const text = desc || "";
  return required.filter(section => {
    const headingPattern = new RegExp(
      `^${section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`,
      "m"
    );
    const heading = headingPattern.exec(text);
    if (!heading) {
      return true;
    }
    // From the heading line itself, not the first raw occurrence (which could sit inside
    // a `### …` subheading of the same name).
    const sectionStart = heading.index;
    const nextHeading = text.slice(sectionStart + section.length).search(/\n##\s/);
    const body =
      nextHeading === -1
        ? text.slice(sectionStart + section.length)
        : text.slice(sectionStart + section.length, sectionStart + section.length + nextHeading);
    return body.trim().length === 0;
  });
};

const latestAgentComment = (comments: Comment[]): Comment | undefined => {
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    if (comments[i]!.isAgent) {
      return comments[i];
    }
  }
  return undefined;
};

const userCommentsAfter = (
  comments: Comment[],
  afterIso: string | undefined
): Comment[] =>
  comments.filter(
    comment =>
      !comment.isAgent &&
      (afterIso === undefined || comment.createdAt > afterIso) &&
      // Ignore-listed comments (e.g. another bot's `/review`) don't count as feedback.
      !commentIsIgnored(env.TRACKER, comment.body)
  );

export const decideAction = (issue: Issue, comments: Comment[], cursor?: CommentCursor): Action => {
  const lastAgent = latestAgentComment(comments);
  // New means the last run wasn't given it. Without a cursor (no run since it was added)
  // the best guess is "after Gene's last comment".
  let newUserComments = userCommentsAfter(comments, cursor ? cursor.seenAt : lastAgent?.createdAt);
  const newest = newUserComments[newUserComments.length - 1];
  const late = newest !== undefined && lastAgent !== undefined && newest.createdAt <= lastAgent.createdAt;
  if (late && cursor && cursor.lateFollowUps >= MAX_LATE_FOLLOW_UPS) {
    newUserComments = [];
  }
  const latestUserCommentId = newest?.id ?? "";

  if (issue.stateName === WATCHED_STATES.trigger) {
    if (env.REQUIRE_SECTIONS.length > 0) {
      const missing = findMissingSections(issue.description, env.REQUIRE_SECTIONS);
      if (missing.length > 0) {
        return { kind: "ask-clarification", reason: "missing-required-sections", missingSections: missing };
      }
    }
    return { kind: "processing" };
  }

  if (issue.stateName === WATCHED_STATES.blocked) {
    if (newUserComments.length > 0) {
      return { kind: "resume", latestUserCommentId, late };
    }
    return { kind: "nothing", reason: "blocked, waiting for user reply" };
  }

  if (issue.stateName === WATCHED_STATES.active) {
    if (newUserComments.length > 0) {
      return { kind: "feedback", latestUserCommentId, late };
    }
    return { kind: "nothing", reason: "in-progress, no new activity" };
  }

  if (issue.stateName === WATCHED_STATES.review) {
    // A direct Linear reply takes precedence over forge review chatter.
    if (newUserComments.length > 0) {
      return { kind: "feedback", latestUserCommentId, late };
    }
    // The real decision needs the forge (open CR + CI + review comments).
    return { kind: "check-review" };
  }

  return { kind: "nothing", reason: `state "${issue.stateName}" is not watched` };
};
