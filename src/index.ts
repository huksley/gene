/**
 * Gene AI — polling daemon.
 *
 * Every N seconds: list all tracker issues carrying the `Gene` label, bucket them
 * by workflow state, and act. Active conversations (In Progress / Blocked) are
 * drained before new Todo work is picked up. Each actionable issue is mapped to
 * its forge repo and dispatched to a `claude -p` agent in a per-issue worktree;
 * the agent does the code work and writes back to the tracker + the forge itself.
 *
 * Usage (standalone binary):
 *   gene                          # dashboard (default), every Gene issue
 *   gene CLOUD-1094               # dashboard, focused on one ticket
 *   gene --headless               # poll loop, plain console log, every Gene issue
 *   gene --once CLOUD-1094        # single scan of that ticket, then exit
 * In dev the same paths run via `npm run gene` (dashboard) / `npm run headless` /
 * `npm run once`.
 *
 * The optional focus arg is `[tracker:]IDENTIFIER` — it narrows a run to a single
 * ticket (the tracker prefix, if given, must match GENE_TRACKER). Gene acts for real
 * by default; set GENE_DRY_RUN=true to preview decisions without any writes.
 */

import path from "node:path";
import { mkdir, readFile, rm } from "node:fs/promises";
import logger from "./logger.ts";
import { monitor } from "./monitor.ts";
import { env, WATCHED_STATES, GENE_DIR, webUiAddress } from "./config.ts";
import { decideAction, findMissingSections, type Action, type CommentCursor } from "./decide.ts";
import { tracker, findIssue } from "./tracker/index.ts";
import type { Comment, Issue } from "./tracker/index.ts";
import { resolveTarget, targetLabel, localPathFor, type RepoTarget } from "./repos.ts";
import { selectForge, type Forge } from "./forge/index.ts";
import { commitsBehind, detectDefaultBranch, syncWorktreeToBase } from "./git.ts";
import { ensureWorktree, invokeAgent, worktreePathFor, type ExistingChangeRequest, type InvokeResult } from "./invoke.ts";
import { buildPrompt, type PromptIntent } from "./prompt.ts";
import { evaluateDraftPickup, evaluateReview, findMergedChangeRequest, findOpenChangeRequest, isChangeRequestLinked, writeCursor, type ReviewContext } from "./review.ts";
import { redraft } from "./draft.ts";
import {
  excludePrograms,
  decideProgramAction,
  fireProgram,
  hasFireRequest,
  takeFireRequest,
  childTicketIds,
  newChildIdentifiers,
  programBranch,
  planProgramEnding,
  replaceRunNotes,
  resumeExchange,
  type EndingPlan,
  type ProgramEnding,
  type ProgramSource
} from "./programs.ts";
import { readProgramState, writeProgramState } from "./program-state.ts";
import { createTriggerScanner } from "./trigger/index.ts";
import { dbTriggerStore } from "./trigger/store.ts";
import { compileTrigger, claudeRunner } from "./trigger/compile.ts";
import { runCheck } from "./trigger/sandbox.ts";
import { createHost } from "./trigger/host.ts";
import { completeFinishedParents, isParentAwaitingChildren } from "./subcards.ts";
import { dispatch as dispatchPluginEvent, setupPlugins } from "./plugins/index.ts";
import { closeDb, findInterruptedRuns, findLimitedRuns, hasUnfinishedRun, lastDispatchAt, logEvent, readCommentCursor, readTokenTotal, readIssueLog, writeCommentCursor } from "./db.ts";
import { stageIssueAttachments } from "./attachments.ts";
import { isHeldByLiveProcess, listOwnedLocks, withLock } from "./lock.ts";
import { resetIssue } from "./reset.ts";
import { requestRetry, takeRetryRequest } from "./retry-request.ts";
import { processEach, summarizeFailures } from "./scan.ts";
import { settleFinishedRun } from "./settle.ts";
import { forkIssue } from "./fork.ts";
import { importLegacy } from "./import-legacy.ts";
import { inSea, extractAssetTo, readVersion } from "./sea-assets.ts";
import { selfUpdate } from "./update.ts";
import { runSandbox } from "./sandbox.ts";
import { runExport } from "./export.ts";
import { startWebUi, type WebAddon } from "./web/server.ts";

const summarizeAction = (action: Action): string => {
  switch (action.kind) {
    case "nothing":
      return `nothing (${action.reason})`;
    case "ask-clarification":
      return `ASK CLARIFICATION (missing: ${action.missingSections.join(", ")})`;
    case "processing":
      return "START PROCESSING";
    case "resume":
      return `RESUME (latest user comment ${action.latestUserCommentId})`;
    case "feedback":
      return `HANDLE FEEDBACK (latest user comment ${action.latestUserCommentId})`;
    case "check-review":
      return "CHECK REVIEW (forge CI + comments)";
    default: {
      const _exhaustive: never = action;
      return `unknown ${JSON.stringify(_exhaustive)}`;
    }
  }
};

/**
 * Append a line to the issue's activity log in the state store (db.ts) — a
 * persistent, per-issue trail of what the daemon did, surfaced by `npm run log`.
 * Best-effort (never throws); dry-run actions are flagged so the log stays honest.
 */
const record = (issue: Issue, event: string, detail: string, data?: unknown): Promise<void> =>
  logEvent({
    tracker: tracker.name,
    identifier: issue.identifier,
    event,
    detail: env.DRY_RUN ? `(dry-run) ${detail}` : detail,
    data
  });

/** Coding intents announce themselves on the ticket; a program run doesn't (it's In Progress). */
type CodingIntent = Exclude<PromptIntent, "program">;

const intentFor = (action: Action): CodingIntent | null => {
  switch (action.kind) {
    case "processing":
    case "resume":
    case "feedback":
      return action.kind;
    default:
      return null;
  }
};

const startMessages: Record<CodingIntent, string> = {
  "processing":
    "🧬 Picking this up — exploring the code and figuring out the scope. " +
    "I'll comment again when I have a plan, a question, or a change request ready.",
  "resume":
    "🧬 Thanks for the reply — picking back up from where I left off. I'll comment again when there's an update.",
  "feedback":
    "🧬 Got your feedback — incorporating it now. I'll comment again with the next iteration.",
  "retry":
    "🧬 Retrying — my previous run didn't finish. Picking up from the work already in the worktree; I'll comment again when there's an update.",
  "review-fix":
    "🧬 Spotted new review feedback / CI status on the change request — addressing it now and I'll push an update.",
  "continue":
    "🧬 There's already a change request attached here — picking it up to finish the work, fix CI, and address review comments."
};

const buildClarificationComment = (missing: string[]): string => {
  const list = missing.map(section => `- \`${section}\``).join("\n");
  return [
    "🧬 I can't start work on this issue yet — its description is missing required section(s).",
    "",
    "**Missing:**",
    list,
    "",
    "Please add the missing section(s) to the description, then reply here and I'll re-evaluate.",
    "",
    "If something else is unclear, just reply and I'll pick up where this left off."
  ].join("\n");
};

const postStartComment = async (issue: Issue, intent: CodingIntent): Promise<void> => {
  try {
    await tracker.postComment(issue, startMessages[intent]);
  } catch (error) {
    logger.warn(
      `${logger.tag.flow} [${issue.identifier}] could not post start comment:`,
      error instanceof Error ? error.message : error
    );
  }
};

const postClarificationAndBlock = async (issue: Issue, comments: Comment[], missing: string[]): Promise<void> => {
  try {
    await tracker.postComment(issue, buildClarificationComment(missing));
  } catch (error) {
    logger.error(
      `${logger.tag.flow} [${issue.identifier}] failed to post clarification:`,
      error instanceof Error ? error.message : error
    );
    return;
  }
  try {
    await tracker.moveToState(issue, env.BLOCKED_STATE);
  } catch (error) {
    logger.warn(
      `${logger.tag.flow} [${issue.identifier}] could not move to "${env.BLOCKED_STATE}":`,
      error instanceof Error ? error.message : error
    );
  }
  await markCommentsSeen(issue, comments);
  await record(issue, "clarification", `missing section(s): ${missing.join(", ")} → ${env.BLOCKED_STATE}`);
};

/** Note how far into the comments Gene has read, so one posted from here on is new (see decide.ts). */
const markCommentsSeen = async (issue: Issue, comments: Comment[], lateFollowUps = 0): Promise<void> => {
  if (env.DRY_RUN) return; // nothing acted on them
  const seenAt = comments.reduce((newest, c) => (c.createdAt > newest ? c.createdAt : newest), "");
  await writeCommentCursor(tracker.name, issue.identifier, { seenAt, lateFollowUps });
};

/** The ticket's comment cursor; an unreadable store reads as "none recorded". */
const commentCursorOf = async (issue: Issue): Promise<CommentCursor | undefined> => {
  try {
    return await readCommentCursor(tracker.name, issue.identifier);
  } catch (error) {
    logger.warn(
      `${logger.tag.flow} [${issue.identifier}] could not read which comments were handled:`,
      error instanceof Error ? error.message : error
    );
    return undefined;
  }
};

/** Most recent human-meaningful activity, used to debounce rapid edits/comments. */
const lastActivityIso = (issue: Issue, comments: Comment[]): string =>
  comments.length > 0 ? comments[comments.length - 1]!.createdAt : issue.updatedAt;

const isWithinDebounceWindow = (iso: string): boolean => {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) {
    return false;
  }
  return Date.now() - t < env.DEBOUNCE_MS;
};

interface InFlightContext {
  promise?: Promise<unknown>;
  pid?: number;
  startedAt?: number;
  /** Human-readable ticket id (e.g. "ENG-123"), for the in-flight heartbeat. */
  identifier?: string;
}

/**
 * Local tracker of running agent spawns, keyed by issue UUID. The on-disk lock
 * (lock.ts) is the authoritative race guard; this map is a faster local check
 * and enforces the concurrency cap.
 */
const inFlight = new Map<string, InFlightContext>();

/**
 * Program triggers (GENE_PROGRAM_TRIGGERS): keeps each program's compiled `## Trigger`
 * check in step with its prose and fires due ones through the program fire queue.
 */
const triggerScanner = createTriggerScanner({
  trackerName: tracker.name,
  store: dbTriggerStore,
  now: () => new Date(),
  isResting: p =>
    p.stateName !== env.ACTIVE_STATE &&
    p.stateName !== env.BLOCKED_STATE &&
    !inFlight.has(p.id) &&
    !hasFireRequest(p.identifier),
  isArmed: p => p.stateName === env.TRIGGER_STATE,
  lastFiredAt: async p => {
    const st = await readProgramState(tracker.name, p.identifier);
    return st?.lastFiredAt ? new Date(st.lastFiredAt) : undefined;
  },
  fire: (p, reason) => fireProgram(p.identifier, "trigger", reason),
  record,
  comment: (p, body) => tracker.postComment(p, body),
  compile: prose =>
    compileTrigger(prose, claudeRunner(env.TRIGGER_COMPILE_MODEL), {
      execAllow: env.TRIGGER_EXEC_ALLOW,
      ioFloorMin: env.TRIGGER_IO_MIN_INTERVAL_MIN,
      trialHost: () => {
        const now = new Date();
        return createHost({ windowStart: now, now, execAllow: env.TRIGGER_EXEC_ALLOW });
      }
    }),
  check: async (code, state, windowStart, now) => {
    const host = createHost({ windowStart, now, execAllow: env.TRIGGER_EXEC_ALLOW });
    const outcome = await runCheck(code, host, state);
    return { outcome, problems: host.problems };
  },
  publish: (id, view) => monitor.setProgramTrigger(id, view),
  cfg: {
    dryRun: env.DRY_RUN,
    cooldownMs: env.PROGRAM_TRIGGER_COOLDOWN_MIN * 60_000,
    pollMs: env.POLL_INTERVAL_MS,
    ioFloorMs: env.TRIGGER_IO_MIN_INTERVAL_MIN * 60_000
  }
});
const isAtConcurrencyCap = (): boolean => inFlight.size >= env.MAX_CONCURRENT;

// Plugin-event dedup state (by issue id), so each scan emits a change exactly once.
// lastSeenState drives `issue-status-changed`; seenPrUrl + lastPipeline gate the
// In-Review `pr-created` / `ci-completed` events (see emitReviewEvents).
const lastSeenState = new Map<string, string>();
const seenPrUrl = new Map<string, string>();
const lastPipeline = new Map<string, string>();

/**
 * Emit `issue-status-changed` for any issue whose tracker state moved since the last
 * scan — one chokepoint that catches daemon-driven moves AND human drags alike. First
 * sighting of an issue only seeds the map (no event), so a cold start isn't a storm.
 */
const emitStatusChanges = async (issues: Issue[]): Promise<void> => {
  for (const issue of issues) {
    const prev = lastSeenState.get(issue.identifier);
    lastSeenState.set(issue.identifier, issue.stateName);
    if (prev !== undefined && prev !== issue.stateName) {
      await dispatchPluginEvent({ kind: "issue-status-changed", issue, from: prev, to: issue.stateName });
    }
  }
};

/**
 * Emit `pr-created` (first time a change request is seen for an issue) and
 * `ci-completed` (when its CI reaches a terminal state, once per head SHA) from the
 * In-Review watchdog. One extra forge read per in-review poll — negligible at poll cadence
 * — kept isolated so it never perturbs the dispatch decision in processReview.
 */
const emitReviewEvents = async (
  issue: Issue,
  comments: Comment[],
  target: RepoTarget,
  forge: Forge
): Promise<void> => {
  let open;
  try {
    open = await findOpenChangeRequest(issue, target, forge);
  } catch {
    return; // discovery is best-effort; never let event emission disturb the watchdog
  }
  if (!open) {
    return;
  }
  if (seenPrUrl.get(issue.id) !== open.url) {
    seenPrUrl.set(issue.id, open.url);
    await dispatchPluginEvent({ kind: "pr-created", issue, url: open.url, forge: forge.name });
  }
  if (open.ci.status === "success" || open.ci.status === "failed") {
    const key = `${open.headSha}:${open.ci.status}`;
    if (lastPipeline.get(issue.id) !== key) {
      lastPipeline.set(issue.id, key);
      await dispatchPluginEvent({
        kind: "ci-completed",
        issue,
        status: open.ci.status === "success" ? "passed" : "failed",
        url: open.ci.url ?? open.url
      });
    }
  }
};

/**
 * Wakes the poll loop's interval wait early, so the next scan starts now instead
 * of after POLL_INTERVAL_MS. Set while `runForever` is sleeping; null while it is
 * mid-scan (a wake then is a no-op — a scan is already underway). Triggered by the
 * tracker watch (e.g. a Trello webhook) and by the TUI's `r` refresh.
 */
let wakePoll: (() => void) | null = null;

/** Start the next scan immediately if the loop is currently waiting (else a no-op). */
const requestScan = (): void => wakePoll?.();

/**
 * Pause flag for the scan loop. While true, {@link runForever} skips `scanOnce` — no
 * new tracker polling or dispatching — but agents already in flight keep running
 * (they're fire-and-forget promises, independent of the loop). Toggled by the TUI's
 * `p`; cleared by `p` again or by `r` (refresh). See {@link setPaused}.
 */
let paused = false;

/**
 * Pause or resume the scan loop, mirroring the state into the monitor so the TUI can
 * show it. Resuming wakes the interval wait so the next scan starts now — essential,
 * because a paused loop waits without a timeout and would otherwise never wake.
 */
const setPaused = (value: boolean): void => {
  if (paused === value) {
    return;
  }
  paused = value;
  monitor.setPaused(value);
  logger.info(`${logger.tag.flow} ${value ? "paused — scan loop idle, in-flight agents keep running" : "resumed"}`);
  if (!value) {
    wakePoll?.();
  }
};

/** Stop function for the active tracker watch (webhook listener), if started. */
let stopWatch: (() => void) | null = null;

/**
 * Heartbeat line: the agents running right now — ticket, OS pid, and elapsed wall
 * time each. Lets a long poll interval with background spawns show progress instead
 * of looking hung. No-op while idle so a quiet daemon stays quiet in the log.
 */
const reportInFlight = (): void => {
  if (inFlight.size === 0) {
    return;
  }
  const now = Date.now();
  const lines = [...inFlight.values()].map(ctx => {
    const pid = ctx.pid === undefined ? "starting" : `pid ${ctx.pid}`;
    const elapsed = ctx.startedAt === undefined ? "?" : `${Math.round((now - ctx.startedAt) / 1000)}s`;
    return `${ctx.identifier ?? "?"} (${pid}, ${elapsed})`;
  });
  logger.info(`${logger.tag.flow} in flight ${inFlight.size}/${env.MAX_CONCURRENT}: ${lines.join(" · ")}`);
};

/**
 * Returns true if the issue needed any action this cycle (anything but
 * `nothing`). Used to give active conversations priority over new Todo work.
 * Live spawns are fire-and-forget; the inFlight map prevents double-spawning.
 */
const processIssue = async (issue: Issue): Promise<boolean> => {
  // Its run is still going: a comment posted meanwhile gets its turn once that ends. Not
  // "ongoing work" either — it already holds a slot, so it mustn't hold back Todo too.
  if (inFlight.has(issue.id)) {
    takeRetryRequest(issue.identifier);
    logger.info(`${logger.tag.flow} [${issue.identifier}] already running in this daemon — skipping`);
    return false;
  }
  const comments = await tracker.getComments(issue);
  const cursor = await commentCursorOf(issue);
  const action = decideAction(issue, comments, cursor);
  // An operator retry (`r` in the TUI) re-runs the agent in its existing worktree
  // without waiting for a new comment. A Todo issue is already about to be processed,
  // and a terminal / unwatched state has nothing to resume, so honour it only in the
  // active, blocked and review states. A startup resume only continues a ticket still in
  // the active state: anywhere else, the run or a human moved it on since.
  const retryRequested = takeRetryRequest(issue.identifier);
  const retry =
    retryRequested &&
    (retryRequested === "resume"
      ? issue.stateName === WATCHED_STATES.active
      : [WATCHED_STATES.active, WATCHED_STATES.blocked, WATCHED_STATES.review].includes(issue.stateName));
  if (retryRequested && !retry) {
    logger.warn(
      `${logger.tag.flow} [${issue.identifier}] retry requested but it's in "${issue.stateName}" — ignoring`
    );
  }
  logger.info(
    `${logger.tag.flow} [${issue.identifier}] "${issue.title}" → ${retry ? `retry (${retryRequested})` : summarizeAction(action)}`
  );

  if (!retry && action.kind === "nothing") {
    return false;
  }

  // A retry is explicit intent, so it skips the debounce wait.
  if (!retry && isWithinDebounceWindow(lastActivityIso(issue, comments))) {
    logger.info(`${logger.tag.flow} [${issue.identifier}] debouncing recent activity — will retry next poll`);
    return true;
  }

  if (!retry && action.kind === "ask-clarification") {
    await postClarificationAndBlock(issue, comments, action.missingSections);
    return true;
  }

  // Per-issue target: the first GitLab/GitHub link in the issue (forge inferred
  // from its host), else the team's default repo. selectForge keys off that.
  // Needed by both the In-Review check and a normal dispatch.
  const target = resolveTarget(issue, comments);
  if (!target) {
    logger.warn(
      `${logger.tag.flow} [${issue.identifier}] no repo link in the issue and no default repo for ` +
      `team "${issue.teamKey}" — skipping (add a link to the issue, or map the team via GENE_REPO_MAP)`
    );
    return false;
  }
  const forge = selectForge(target.forge);

  if (retry) {
    // At the cap dispatchAgent only defers, so keep the request for the next scan.
    if (isAtConcurrencyCap()) {
      requestRetry(issue.identifier, retryRequested);
    }
    return dispatchAgent(issue, comments, target, forge, "retry");
  }

  // In Review: poll the forge for failing CI / new review comments rather than dispatch blind.
  if (action.kind === "check-review") {
    return processReview(issue, comments, target, forge);
  }

  const intent = intentFor(action);
  if (intent === null) {
    return false;
  }

  // A fresh Todo issue may already carry an open change request (a human attached a
  // draft, or a prior run opened one). Continue it instead of starting from scratch.
  if (intent === "processing" && (await tryContinueAttachedDraft(issue, comments, target, forge))) {
    return true;
  }

  const late = "late" in action && action.late;
  return dispatchAgent(issue, comments, target, forge, intent, {
    lateFollowUps: late ? (cursor?.lateFollowUps ?? 0) + 1 : 0
  });
};

/**
 * Link the open change request on `branch` to the issue in the tracker, unless it
 * already is. MR/PR discovery only trusts linked change requests (plus the open one
 * on the issue branch), and the forge can only find *open* ones by branch — so
 * without a link, a merged MR would never move the issue to Done. Linear's GitLab/
 * GitHub integration usually links it already; Trello never does. Best-effort.
 */
const linkChangeRequest = async (issue: Issue, target: RepoTarget, forge: Forge, branch: string): Promise<void> => {
  try {
    const review = await forge.getReviewStatus(target, branch);
    if (!review) {
      return;
    }
    const attachmentUrls = (await tracker.getAttachments(issue)).map(a => a.url);
    if (isChangeRequestLinked(attachmentUrls, target, review.iid)) {
      return;
    }
    const ref = `${forge.name === "gitlab" ? "!" : "#"}${review.iid}`;
    const term = forge.changeRequestTerm;
    await tracker.linkChangeRequest(issue, review.url, `${term[0]!.toUpperCase()}${term.slice(1)} ${ref}`);
    await record(issue, "cr-linked", `linked ${review.url} to ${issue.identifier}`);
  } catch (error) {
    logger.warn(
      `${logger.tag.flow} [${issue.identifier}] could not link the change request on "${branch}":`,
      error instanceof Error ? error.message : error
    );
  }
};

/**
 * Draft mode is a human gate, and the prompt asking the agent for a draft is only a
 * request (see draft.ts) — so when a run finishes, overrule an agent that left its
 * change request ready for review. Off by default; when GENE_DRAFT_CHANGE_REQUEST is
 * unset this costs nothing. Best-effort: a forge hiccup here never fails the run.
 */
const enforceDraftMode = async (
  issue: Issue,
  comments: Comment[],
  target: RepoTarget,
  forge: Forge
): Promise<void> => {
  if (!env.DRAFT_CHANGE_REQUEST) {
    return;
  }
  try {
    const detail = await redraft(await findOpenChangeRequest(issue, target, forge), target, forge);
    if (detail) {
      await record(issue, "draft-enforced", detail);
    }
  } catch (error) {
    logger.warn(
      `${logger.tag.flow} [${issue.identifier}] draft-mode enforcement failed:`,
      error instanceof Error ? error.message : error
    );
  }
};

type DispatchExtras = {
  /** Forge review state to feed the prompt (review-fix / continue). */
  reviewContext?: ReviewContext;
  /** When continuing an existing change request: its source branch + merge target. */
  existing?: ExistingChangeRequest;
  /** Runs inside the lock, just before the agent spawns (e.g. advance the review cursor). */
  beforeSpawn?: () => Promise<void>;
  /** Runs in a row started only by a comment posted during the previous one (decide.ts). */
  lateFollowUps?: number;
};

/**
 * Dispatch the agent for an issue: post the start comment, move it to the active
 * state, build the prompt, and spawn `claude -p` in its worktree (fire-and-forget).
 * Shared by the normal Todo/Blocked/feedback path and the In-Review path — they
 * differ only in the intent, the optional review context, and a pre-spawn hook.
 * Returns true once the issue is accounted for (dispatched, running, or deferred).
 */
const dispatchAgent = async (
  issue: Issue,
  comments: Comment[],
  target: RepoTarget,
  forge: Forge,
  intent: CodingIntent,
  extras: DispatchExtras = {}
): Promise<boolean> => {
  if (inFlight.has(issue.id)) {
    logger.info(`${logger.tag.flow} [${issue.identifier}] already running in this daemon — skipping`);
    return true;
  }

  // Register the eligible task with the monitor up front — before the cap and
  // dry-run gates below — so the dashboard lists it immediately as "queued": in
  // dry-run (where no agent ever spawns), while deferred at the concurrency cap,
  // and in the moment before the child starts. The running/done transitions arrive
  // later from invoke.ts (agentSpawned / agentFinished). No-op cost in console mode.
  const workBranch = extras.existing?.branch ?? issue.branchName;
  monitor.agentDispatched(issue.identifier, intent, targetLabel(target), workBranch, issue.title);
  void dispatchPluginEvent({ kind: "agent-started", issue, intent });

  if (isAtConcurrencyCap()) {
    logger.info(
      `${logger.tag.flow} [${issue.identifier}] at concurrency cap (${inFlight.size}/${env.MAX_CONCURRENT}) — deferring`
    );
    return true;
  }

  await record(
    issue,
    "dispatch",
    `${intent} → ${targetLabel(target)} [${forge.name}] ⎇ ${workBranch}`,
    { title: issue.title, url: issue.url }
  );

  if (env.DRY_RUN) {
    // Preview only — no clone, no worktree, no spawn, no writes (the write helpers
    // log their would-be effect). Use the notional worktree path; no drift/attachments.
    await postStartComment(issue, intent);
    await tracker.moveToState(issue, env.ACTIVE_STATE);
    const previewPath = worktreePathFor(target, issue);
    const baseBranch =
      extras.existing?.baseBranch ?? target.ref ?? (await detectDefaultBranch(localPathFor(target)));
    const workBranch = extras.existing?.branch ?? issue.branchName;
    const prompt = buildPrompt({
      issue,
      comments,
      worktreePath: previewPath,
      baseBranch,
      intent,
      attachmentRelativePaths: [],
      commitsBehind: 0,
      forge,
      workBranch,
      repoLabel: targetLabel(target),
      subdir: target.subdir,
      reviewContext: extras.reviewContext
    });
    logger.info(
      `${logger.tag.flow} [${issue.identifier}] (dry-run) would dispatch ${intent} → ${targetLabel(target)} ` +
      `[${forge.name}] (branch "${workBranch}", base "${baseBranch}", prompt ${prompt.length} chars)`
    );
    return true;
  }

  // Live: run everything below inside the per-issue lock, fire-and-forget. The
  // monitor already has this run as "queued" (registered above). `agentStarted` flips
  // once invokeAgent takes over — it logs the run's own outcome from there on, so only
  // a failure before it (worktree, tracker) needs closing here.
  let agentStarted = false;
  const spawnPromise = withLock(issue.identifier, async () => {
    await postStartComment(issue, intent);
    await tracker.moveToState(issue, env.ACTIVE_STATE);
    await markCommentsSeen(issue, comments, extras.lateFollowUps);
    // Advance any review cursor now we're committed to running, so a re-poll while
    // the agent works doesn't re-dispatch for the same CI failure / comment.
    if (extras.beforeSpawn) {
      await extras.beforeSpawn();
    }

    const { worktreePath, baseBranch, workBranch } = await ensureWorktree(
      target,
      issue,
      forge,
      extras.existing
    );
    const drift = await commitsBehind(worktreePath, baseBranch);
    if (drift > 0) {
      logger.info(`${logger.tag.flow} [${issue.identifier}] ${drift} commit(s) behind origin/${baseBranch}`);
    }

    let attachmentRelativePaths: string[] = [];
    try {
      const staged = await stageIssueAttachments(issue, comments, worktreePath);
      attachmentRelativePaths = staged.map(s => s.relativePath);
    } catch (error) {
      logger.warn(
        `${logger.tag.flow} [${issue.identifier}] failed to stage attachments:`,
        error instanceof Error ? error.message : error
      );
    }

    const prompt = buildPrompt({
      issue,
      comments,
      worktreePath,
      baseBranch,
      intent,
      attachmentRelativePaths,
      commitsBehind: drift,
      forge,
      workBranch,
      repoLabel: targetLabel(target),
      subdir: target.subdir,
      reviewContext: extras.reviewContext
    });

    agentStarted = true;
    return invokeAgent({ issue, prompt, worktreePath, forge }, (pid: number) => {
      inFlight.set(issue.id, { ...inFlight.get(issue.id), pid });
    });
  })
    .then(async result => {
      if (result === "skipped") {
        logger.info(`${logger.tag.flow} [${issue.identifier}] another run holds the lock — skipping`);
        await record(issue, "agent-skipped", "another run holds the lock");
        return;
      }
      // Silent crash / transient exhaustion: exited code 0 but never produced a
      // success result, or dropped the API socket mid-stream. Surface it.
      const stalled = result.exitCode === 0 && (result.transientFailure || !result.sawSuccessResult);
      if (result.authFailure && !monitor.isCancelled(issue.identifier)) {
        await postAuthBlock(issue, result);
      } else if (stalled && !monitor.isCancelled(issue.identifier)) {
        await postStalledBlock(issue, result);
      } else if (result.exitCode !== 0 && !monitor.isCancelled(issue.identifier) && (await isStillActive(issue))) {
        await postStalledBlock(issue, result);
      }
      await enforceDraftMode(issue, comments, target, forge);
      await linkChangeRequest(issue, target, forge, workBranch);
      if (result.exitCode === 0 && !stalled && !result.authFailure && !monitor.isCancelled(issue.identifier)) {
        await settleTicket(issue, target, forge, workBranch);
      }
    })
    .catch(async error => {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`${logger.tag.flow} [${issue.identifier}] spawn failed:`, message);
      // Close the dispatch in the activity log, or the run reads "dispatched" forever.
      if (!agentStarted) await record(issue, "agent-error", `spawn failed: ${message}`);
      // Nothing would pick it up again In Progress. (Still in Todo, the next scan retries.)
      if (!monitor.isCancelled(issue.identifier) && (await isStillActive(issue))) {
        await postSpawnFailedBlock(issue, message);
      }
    })
    .finally(() => {
      inFlight.delete(issue.id);
      // Finalize any monitor entry that never reached a clean outcome (lock held by
      // another process, spawn threw) — a no-op once invokeAgent recorded a terminal
      // status, so the normal done/error/cancelled outcome is preserved.
      monitor.agentSettled(issue.identifier);
      void dispatchPluginEvent({
        kind: "agent-finished",
        issue,
        status: monitor.getAgent(issue.identifier)?.status ?? "done"
      });
      logger.info(
        `${logger.tag.flow} [${issue.identifier}] spawn complete (${inFlight.size}/${env.MAX_CONCURRENT} in flight)`
      );
    });

  inFlight.set(issue.id, {
    ...inFlight.get(issue.id),
    promise: spawnPromise,
    startedAt: Date.now(),
    identifier: issue.identifier
  });
  logger.info(
    `${logger.tag.flow} [${issue.identifier}] spawned in background (${inFlight.size}/${env.MAX_CONCURRENT} in flight)`
  );
  return true;
};

// ─── Programs ───────────────────────────────────────────────────────────────
// Recurring, ephemeral runs off a `Program`-labelled ticket. Unlike coding
// issues they never open a change request and are never moved to Done: a run
// flips the ticket to ACTIVE_STATE, then returns it to the trigger state (Todo) however
// it ends — unless it needs a human and parks in BLOCKED_STATE. The file lock
// (withLock) is the concurrency guard; program_state is status/observability.

/** Re-fetch the live program ticket by identifier (for post-run state checks). */
const findProgram = async (identifier: string): Promise<Issue | undefined> => {
  const programs = await tracker.listPrograms(env.PROGRAM_LABEL);
  return programs.find(p => p.identifier.toLowerCase() === identifier.toLowerCase());
};

/**
 * A place for the agent to work: the repo worktree when the program links one,
 * else a scratch dir under `.gene/programs/<ID>` (repo-less programs are fine —
 * they read the tracker / run tools, they don't push code).
 *
 * The repo worktree is reused across runs, so every run first brings it level with
 * the remote tip of its branch: the program's `## Branch` section, else the repo
 * link's /tree/<ref>/, else the repo default. Throws when that branch can't be synced.
 */
const prepareProgramWorkspace = async (
  program: Issue,
  target: RepoTarget | undefined,
  forge: Forge | undefined
): Promise<{ worktreePath: string; hasRepo: boolean }> => {
  if (target && forge) {
    const pinned = programBranch(program.description);
    const { worktreePath, baseBranch, workBranch } = await ensureWorktree(
      pinned ? { ...target, ref: pinned } : target,
      program,
      forge
    );
    await syncWorktreeToBase(localPathFor(target), worktreePath, workBranch, baseBranch);
    logger.info(`${logger.tag.flow} [${program.identifier}] worktree up to date with origin/${baseBranch}`);
    return { worktreePath, hasRepo: true };
  }
  const scratch = path.join(GENE_DIR, "programs", program.identifier);
  await mkdir(scratch, { recursive: true });
  return { worktreePath: scratch, hasRepo: false };
};

/**
 * Carry out how a run ended (see {@link planProgramEnding}): explain it on the ticket
 * when needed, move the ticket, fold away the comments from before the run (only the
 * newest stays open), and record the outcome. Best-effort throughout — a move that fails
 * leaves the ticket In Progress, which the next scan sweeps back to Todo.
 */
const settleProgramRun = async (program: Issue, ending: ProgramEnding, runStartedAt: string): Promise<EndingPlan> => {
  const plan = planProgramEnding(ending);
  const why = (error: unknown): unknown => (error instanceof Error ? error.message : error);
  if (plan.comment) {
    try {
      await tracker.postComment(program, plan.comment);
    } catch (error) {
      logger.warn(`${logger.tag.flow} [${program.identifier}] could not comment on the run's ending:`, why(error));
    }
  }
  if (plan.moveTo) {
    try {
      await tracker.moveToState(program, plan.moveTo);
    } catch (error) {
      logger.warn(
        `${logger.tag.flow} [${program.identifier}] could not move to "${plan.moveTo}" (the next scan retries):`,
        why(error)
      );
    }
  } else if (plan.lastResult === "blocked") {
    logger.info(`${logger.tag.flow} [${program.identifier}] parked in ${env.BLOCKED_STATE} — awaiting reply`);
  }
  // A restart's cancel leaves folding to the re-fire that follows.
  const restarting = ending.kind === "cancelled" && ending.refirePending;
  if (tracker.foldCommentsBefore && !restarting) {
    try {
      await tracker.foldCommentsBefore(program, runStartedAt);
    } catch (error) {
      logger.warn(`${logger.tag.flow} [${program.identifier}] could not fold older comments:`, why(error));
    }
  }
  try {
    await writeProgramState(tracker.name, program.identifier, {
      lastResult: plan.lastResult,
      ...(ending.kind === "finished" ? { lastFiredAt: new Date().toISOString() } : {})
    });
  } catch (error) {
    logger.warn(`${logger.tag.flow} [${program.identifier}] could not save program state:`, why(error));
  }
  try {
    await record(program, "program-run-done", plan.detail, { last_result: plan.lastResult });
  } catch (error) {
    logger.warn(`${logger.tag.flow} [${program.identifier}] could not record the run's ending:`, why(error));
  }
  return plan;
};

/** Where a program run writes its new run notes — in its worktree / scratch dir. */
const RUN_NOTES_FILE = ".gene-run-notes.md";

/**
 * Put the notes a run wrote (if any) in place of the live description's notes section
 * (`## Run notes` / `## Current state`) — only that section changes, and it's applied to
 * the description as it is now, so an edit made during the run survives. Best-effort;
 * the notes file is consumed.
 */
const saveRunNotes = async (program: Issue, live: Issue | undefined, notesPath: string): Promise<void> => {
  let notes: string;
  try {
    notes = (await readFile(notesPath, "utf-8")).trim();
  } catch {
    return; // the run wrote no notes
  }
  try {
    if (!notes) return;
    if (!live) {
      logger.warn(`${logger.tag.flow} [${program.identifier}] couldn't re-read the ticket — run notes not saved`);
      return;
    }
    const next = replaceRunNotes(live.description, notes);
    if (next === live.description) return;
    await tracker.updateDescription(program, next);
    await record(program, "run-notes-updated", `${notes.length} chars`);
  } catch (error) {
    logger.warn(
      `${logger.tag.flow} [${program.identifier}] could not save run notes:`,
      error instanceof Error ? error.message : error
    );
  } finally {
    await rm(notesPath, { force: true }).catch(() => undefined);
  }
};

/**
 * Wind down a program run whose agent exited: save its run notes, settle it (Todo, or left in Blocked when
 * the agent parked it there to ask something; a cancel goes to Todo unless a restart
 * queued a re-fire) and log any new Gene-labelled child tickets it spun off.
 */
const finishProgramRun = async (
  program: Issue,
  result: InvokeResult,
  runStartedAt: string,
  runNotesPath: string
): Promise<void> => {
  if (monitor.isCancelled(program.identifier)) {
    await rm(runNotesPath, { force: true }).catch(() => undefined); // a cancelled run's notes aren't kept
    await settleProgramRun(
      program,
      { kind: "cancelled", refirePending: hasFireRequest(program.identifier) },
      runStartedAt
    );
    return;
  }
  // Re-read the ticket: the agent may have parked it in Blocked awaiting a decision, and
  // its notes go into the description as it is now. One retry — an unreadable state
  // leaves the ticket where it is (and drops the notes).
  let live: Issue | undefined;
  for (let attempt = 1; attempt <= 2 && live === undefined; attempt += 1) {
    try {
      live = await findProgram(program.identifier);
    } catch (error) {
      logger.warn(
        `${logger.tag.flow} [${program.identifier}] could not re-read the ticket (attempt ${attempt}):`,
        error instanceof Error ? error.message : error
      );
      if (attempt === 1) await new Promise(resolve => setTimeout(resolve, 2_000));
    }
  }
  await saveRunNotes(program, live, runNotesPath);
  const plan = await settleProgramRun(program, { kind: "finished", result, liveState: live?.stateName }, runStartedAt);
  if (plan.lastResult === "blocked") return;

  // Child-ticket detection (best-effort observability): log Gene-labelled children of
  // this program that weren't logged before.
  try {
    const gene = await tracker.listIssues();
    const children = childTicketIds(gene, program.identifier);
    const priorLog = await readIssueLog(tracker.name, program.identifier);
    const loggedChildren = priorLog
      .filter(r => r.event === "child-ticket-created" && r.data && typeof r.data === "object" && "identifier" in r.data)
      .map(r => String((r.data as { identifier: unknown }).identifier));
    for (const id of newChildIdentifiers(children, loggedChildren)) {
      await record(program, "child-ticket-created", id, { identifier: id });
    }
  } catch (error) {
    logger.warn(
      `${logger.tag.flow} [${program.identifier}] child-ticket detection failed:`,
      error instanceof Error ? error.message : error
    );
  }
};

/**
 * Run a program: gate on required sections (fire-time only), resolve an optional
 * repo, register the row, then spawn the agent under the file lock. `freshFire`
 * is true for a fresh fire (records the fire) and false for a resume/interrupted
 * continuation. Mirrors {@link dispatchAgent} for concurrency,
 * inFlight bookkeeping, and plugin/monitor lifecycle — but never opens a CR.
 */
const dispatchProgram = async (
  program: Issue,
  comments: Comment[],
  opts: {
    source: ProgramSource;
    freshFire: boolean;
    reason?: string;
    conversation?: Comment[];
    /** The `!gene` comment that fired this run, handed to the agent. */
    fireComment?: Comment;
  }
): Promise<void> => {
  if (inFlight.has(program.id)) {
    logger.info(`${logger.tag.flow} [${program.identifier}] program already running — skipping`);
    return;
  }

  // Section gate (fire time only — a resume/interrupted continuation skips it).
  if (opts.freshFire && env.PROGRAM_REQUIRE_SECTIONS.length > 0) {
    const missing = findMissingSections(program.description, env.PROGRAM_REQUIRE_SECTIONS);
    if (missing.length > 0) {
      logger.warn(`${logger.tag.flow} [${program.identifier}] missing sections: ${missing.join(", ")} — not firing`);
      try {
        await tracker.postComment(program, buildClarificationComment(missing));
      } catch {
        /* best effort */
      }
      return;
    }
  }

  const target = resolveTarget(program, comments) ?? undefined;
  const forge = target ? selectForge(target.forge) : undefined;
  const repoLabel = target ? targetLabel(target) : "(no repo)";

  monitor.agentDispatched(program.identifier, "program", repoLabel, undefined, program.title);
  void dispatchPluginEvent({ kind: "agent-started", issue: program, intent: "program" });

  if (isAtConcurrencyCap()) {
    logger.info(`${logger.tag.flow} [${program.identifier}] at concurrency cap — deferring`);
    // Re-enqueue the fire so the next scan runs it; the row stays "queued" (do NOT
    // call agentSettled here — it would flip a merely-deferred program to "error").
    if (opts.freshFire) fireProgram(program.identifier, opts.source, opts.reason, opts.fireComment);
    return;
  }

  if (opts.freshFire) {
    await writeProgramState(tracker.name, program.identifier, {
      lastFiredAt: new Date().toISOString(),
      lastSource: opts.source
    });
    const why = opts.reason ? ` — ${opts.reason}` : "";
    await record(program, "program-fired", `source: ${opts.source}${why} (from: ${program.stateName})`, {
      source: opts.source
    });
  }
  await record(program, "dispatch", `program → ${repoLabel} [${forge ? forge.name : "none"}] ⎇ (program run)`, {
    title: program.title,
    url: program.url
  });

  if (env.DRY_RUN) {
    await tracker.moveToState(program, env.ACTIVE_STATE);
    logger.info(`${logger.tag.flow} [${program.identifier}] (dry-run) would run program in ${repoLabel}`);
    monitor.agentSettled(program.identifier);
    return;
  }

  const spawnPromise = withLock(program.identifier, async () => {
    // Comments from before this moment are folded away when the run ends. No start
    // comment: In Progress (and the dashboard) already says the program is running.
    const runStartedAt = new Date().toISOString();
    let result: InvokeResult;
    let runNotesPath: string;
    try {
      await tracker.moveToState(program, env.ACTIVE_STATE);
      let workspace: { worktreePath: string; hasRepo: boolean };
      try {
        workspace = await prepareProgramWorkspace(program, target, forge);
      } catch (error) {
        // A stale or unreachable branch needs a human (fix `## Branch`, grant access) —
        // park in Blocked with the reason; a reply resumes the run and retries the sync.
        const reason = error instanceof Error ? error.message : String(error);
        logger.warn(`${logger.tag.flow} [${program.identifier}] branch sync failed: ${reason}`);
        await settleProgramRun(program, { kind: "branch-sync-failed", reason }, runStartedAt);
        return "branch-sync-failed" as const;
      }
      const { worktreePath, hasRepo } = workspace;
      // A notes file left by an earlier, cancelled run isn't this run's notes.
      runNotesPath = path.join(worktreePath, RUN_NOTES_FILE);
      await rm(runNotesPath, { force: true });

      let attachmentRelativePaths: string[] = [];
      try {
        const staged = await stageIssueAttachments(program, comments, worktreePath);
        attachmentRelativePaths = staged.map(s => s.relativePath);
      } catch (error) {
        logger.warn(
          `${logger.tag.flow} [${program.identifier}] attachment staging failed:`,
          error instanceof Error ? error.message : error
        );
      }

      const prompt = buildPrompt({
        issue: program,
        comments,
        worktreePath,
        intent: "program",
        attachmentRelativePaths,
        hasRepo,
        forge,
        repoLabel,
        subdir: target?.subdir,
        fireReason: opts.reason,
        fireComment: opts.fireComment,
        conversation: opts.conversation,
        runNotesPath
      });

      result = await invokeAgent(
        { issue: program, prompt, worktreePath, forge, extraAllowedTools: env.PROGRAM_ALLOWED_TOOLS },
        (pid: number) => {
          inFlight.set(program.id, { ...inFlight.get(program.id), pid });
        }
      );
    } catch (error) {
      // Gene itself failed before the agent could finish (a tracker/API error, a spawn
      // failure): put the program back to rest and say why, rather than strand it In Progress.
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`${logger.tag.flow} [${program.identifier}] program run failed: ${message}`);
      await settleProgramRun(program, { kind: "crashed", error: message }, runStartedAt);
      return "crashed" as const;
    }
    await finishProgramRun(program, result, runStartedAt, runNotesPath);
    return result;
  })
    .then(async result => {
      if (result === "skipped") {
        logger.info(`${logger.tag.flow} [${program.identifier}] another run holds the lock — skipping`);
        await record(program, "agent-skipped", "another run holds the lock");
      }
    })
    .catch(error => {
      logger.error(
        `${logger.tag.flow} [${program.identifier}] program spawn failed:`,
        error instanceof Error ? error.message : error
      );
    })
    .finally(() => {
      inFlight.delete(program.id);
      monitor.agentSettled(program.identifier);
      void dispatchPluginEvent({
        kind: "agent-finished",
        issue: program,
        status: monitor.getAgent(program.identifier)?.status ?? "done"
      });
    });

  inFlight.set(program.id, {
    ...inFlight.get(program.id),
    promise: spawnPromise,
    startedAt: Date.now(),
    identifier: program.identifier
  });
};

/** `!gene` comments that already fired a program in this process, so one comment fires once. */
const firedComments = new Set<string>();

/** Tickets this scan cycle couldn't process ("CLOUD-1: why"), shown as the scan error. */
let scanFailures: string[] = [];
const noteScanFailure = (issue: Issue, message: string): void => {
  scanFailures.push(`${issue.identifier}: ${message}`);
  logger.error(`${logger.tag.flow} [${issue.identifier}] skipped this scan: ${message}`);
};

/**
 * One pass over the program tickets: register each row, decide, and act. Fetches
 * comments only when a decision needs them (a fire is pending, the ticket sits in
 * Blocked/Active, or it rests in Todo where a `!gene` comment fires it) — so a program
 * switched off (Triage, Backlog) costs no comment reads.
 */
const scanPrograms = async (programs: Issue[]): Promise<void> => {
  // Triggers first, so a fire they enqueue is dispatched by the loop below in this same scan.
  if (env.PROGRAM_TRIGGERS) {
    await triggerScanner.scan(programs.filter(p => tracker.isAssignedToOwner(p)));
  }
  await processEach(programs, async program => {
    if (!tracker.isAssignedToOwner(program)) return false;
    monitor.setProgramRow(program.identifier, program.title, program.stateName, program.description);

    // A pending fire stays queued until the decision below: a restart's cancelled run that
    // ends while these awaits run must still see its re-fire queued, or it drops to Todo.
    const firePending = hasFireRequest(program.identifier);
    // At rest, a `!gene` comment posted since the last run fires it — so read the comments
    // in Todo too, and when that last run was. A store failure reads as "unknown": no fire.
    const resting = program.stateName === env.TRIGGER_STATE;
    const comments =
      firePending || resting || program.stateName === env.BLOCKED_STATE || program.stateName === env.ACTIVE_STATE
        ? await tracker.getComments(program)
        : [];
    let lastRunAt: string | null | undefined;
    if (resting && !firePending) {
      try {
        lastRunAt = await lastDispatchAt(tracker.name, program.identifier);
      } catch (error) {
        logger.warn(
          `${logger.tag.flow} [${program.identifier}] could not read when it last ran:`,
          error instanceof Error ? error.message : error
        );
      }
    }

    // Only an ACTIVE program with nothing running locally can resume, and only against a
    // logged unfinished run — so the store is read just for that case. A failure here must
    // read as "no evidence" (never resume), not as a reason to re-fire.
    let interruptedRun = false;
    if (!firePending && !inFlight.has(program.id) && program.stateName === env.ACTIVE_STATE) {
      try {
        interruptedRun = await hasUnfinishedRun(tracker.name, program.identifier);
      } catch (error) {
        logger.warn(
          `${logger.tag.flow} [${program.identifier}] could not check for an unfinished run:`,
          error instanceof Error ? error.message : error
        );
      }
    }

    // Read after the awaits, so a run that ended meanwhile counts as ended.
    const runInFlight = inFlight.has(program.id);
    const request = firePending ? takeFireRequest(program.identifier) : undefined;
    const source = request?.source;
    const action = decideProgramAction(program, comments, {
      firePending: source !== undefined,
      source,
      runInFlight,
      interruptedRun,
      lastRunAt,
      firedComments
    });
    if (action.kind !== "nothing") {
      logger.info(`${logger.tag.flow} [${program.identifier}] program → ${action.kind}`);
    }

    switch (action.kind) {
      case "nothing":
        break;
      case "fire":
        if (action.comment) firedComments.add(action.comment.id);
        await dispatchProgram(program, comments, {
          source: action.source,
          freshFire: true,
          reason: request?.reason,
          fireComment: action.comment ?? request?.comment
        });
        break;
      case "restart":
        // Cancel the live run; re-enqueue so the next scan fires once the lock frees.
        monitor.requestCancel(program.identifier);
        fireProgram(program.identifier, action.source, request?.reason, request?.comment);
        break;
      case "resume":
        // Hand the run the question it asked and the reply, so it doesn't start blind.
        await dispatchProgram(program, comments, {
          source: "manual",
          freshFire: false,
          conversation: resumeExchange(comments)
        });
        break;
      case "resume-interrupted":
        await dispatchProgram(program, comments, { source: "manual", freshFire: false });
        break;
      case "stop": {
        // User replied `!gene stop` on a Blocked program: abandon it, return to rest.
        const resting = env.TRIGGER_STATE;
        try {
          await tracker.moveToState(program, resting);
        } catch (error) {
          logger.warn(
            `${logger.tag.flow} [${program.identifier}] could not stop → "${resting}":`,
            error instanceof Error ? error.message : error
          );
        }
        await record(program, "program-run-done", `stopped → ${resting}`, { last_result: "stopped" });
        break;
      }
      case "rest": {
        // In ACTIVE with no run behind it (a move back to Todo that failed, a run from an
        // older Gene that left it there): put it back to rest so its trigger is armed again.
        // The listing is from the start of this scan, so re-read first — a run that ended
        // since may have parked it in Blocked, or a fire may have started a new one.
        const resting = env.TRIGGER_STATE;
        try {
          const live = await findProgram(program.identifier);
          if (!live || live.stateName !== env.ACTIVE_STATE || inFlight.has(program.id)) break;
          // Another Gene process (a `--once`, a second daemon) may be running it.
          if (isHeldByLiveProcess(program.identifier)) break;
          await tracker.moveToState(program, resting);
          logger.info(`${logger.tag.flow} [${program.identifier}] ${env.ACTIVE_STATE} with no run → "${resting}"`);
          await record(program, "program-rested", `${env.ACTIVE_STATE} with no run → ${resting}`);
        } catch (error) {
          logger.warn(
            `${logger.tag.flow} [${program.identifier}] could not return to "${resting}":`,
            error instanceof Error ? error.message : error
          );
        }
        break;
      }
    }
    return true;
  }, noteScanFailure);
};

/**
 * Whether the ticket is still in the active state — a crashed run may already have moved
 * it on (its change request is in review, say). Unreadable counts as active: better to
 * flag the ticket than to strand it.
 */
const isStillActive = async (issue: Issue): Promise<boolean> => {
  try {
    return (await findIssue(issue.identifier))?.stateName === env.ACTIVE_STATE;
  } catch {
    return true;
  }
};

/**
 * Move a ticket whose run finished cleanly out of the active state if the agent left it
 * there (settle.ts). Best-effort: an unreadable tracker leaves it as it is, since the
 * agent most likely did move it.
 */
const settleTicket = async (issue: Issue, target: RepoTarget, forge: Forge, workBranch: string): Promise<void> => {
  try {
    const settled = await settleFinishedRun({
      states: { active: env.ACTIVE_STATE, blocked: env.BLOCKED_STATE, review: env.REVIEW_STATE },
      currentState: async () => (await findIssue(issue.identifier))?.stateName,
      openChangeRequestUrl: async () =>
        ((await findOpenChangeRequest(issue, target, forge)) ?? (await forge.getReviewStatus(target, workBranch)))?.url,
      comment: body => tracker.postComment(issue, body),
      move: state => tracker.moveToState(issue, state)
    });
    if (!settled) return;
    monitor.setIssueState(issue.identifier, settled.to);
    await record(issue, settled.to === env.BLOCKED_STATE ? "stalled" : "settled", `${settled.why} — moved to ${settled.to}`);
    logger.info(`${logger.tag.flow} [${issue.identifier}] left in "${env.ACTIVE_STATE}" — ${settled.why}, moved to "${settled.to}"`);
  } catch (error) {
    logger.warn(
      `${logger.tag.flow} [${issue.identifier}] could not check where the finished run left the ticket:`,
      error instanceof Error ? error.message : error
    );
  }
};

/** Why a run didn't finish, in the first person, for the ticket comment. */
const stalledReason = (result: InvokeResult): string => {
  if (result.timedOut) {
    return `my run went past the time limit (${Math.round(env.AGENT_MAX_PROCESSING_TIME / 60)} min)`;
  }
  if (result.transientFailure) {
    return "my connection to the model API dropped mid-run";
  }
  return result.exitCode !== 0
    ? `the agent kept failing (exit code ${result.exitCode})`
    : "my run ended without producing a final result (the agent exited mid-flight)";
};

/** Comment body for a run that didn't finish (crash, timeout, transient API drop). */
const buildStalledComment = (result: InvokeResult): string => {
  const why = stalledReason(result);
  return [
    `🧬 I stopped before finishing — ${why}.`,
    "",
    "Nothing is broken: the worktree is preserved with whatever I'd already done. " +
      "**Reply here** (e.g. \"go ahead\" or \"retry\") and I'll resume from where I left off.",
    result.transientReason ? `\nLast error seen: \`${result.transientReason.slice(0, 200)}\`` : ""
  ]
    .filter(Boolean)
    .join("\n");
};

/**
 * A run never finished — a dropped API socket, a silent crash, or a failure or timeout
 * that outlasted its retries. Post an explanatory comment and move the issue to BLOCKED so a
 * human sees it and a reply re-dispatches a resume, instead of the issue silently
 * stalling in ACTIVE_STATE (decideAction returns `nothing` for it). Best-effort.
 */
const postStalledBlock = async (issue: Issue, result: InvokeResult): Promise<void> => {
  try {
    await tracker.postComment(issue, buildStalledComment(result));
    await tracker.moveToState(issue, env.BLOCKED_STATE);
    await record(
      issue,
      "stalled",
      `${stalledReason(result)} — moved to ${env.BLOCKED_STATE}`
    );
    logger.warn(`${logger.tag.flow} [${issue.identifier}] run stalled — posted block, moved to "${env.BLOCKED_STATE}"`);
  } catch (error) {
    logger.error(
      `${logger.tag.flow} [${issue.identifier}] failed to post stalled block:`,
      error instanceof Error ? error.message : error
    );
  }
};

/** The run never got going (no worktree, no `claude` binary): say why and move to BLOCKED. Best-effort. */
const postSpawnFailedBlock = async (issue: Issue, message: string): Promise<void> => {
  try {
    await tracker.postComment(
      issue,
      `🧬 I couldn't start the run: \`${message.slice(0, 300)}\`\n\n**Reply here** (e.g. "retry") and I'll try again.`
    );
    await tracker.moveToState(issue, env.BLOCKED_STATE);
    await record(issue, "stalled", `couldn't start the run — moved to ${env.BLOCKED_STATE}`);
  } catch (error) {
    logger.error(
      `${logger.tag.flow} [${issue.identifier}] failed to post spawn-failure block:`,
      error instanceof Error ? error.message : error
    );
  }
};

/**
 * The `claude` CLI couldn't authenticate (expired OAuth login, bad key), so the run
 * never started real work. Retrying can't help until a human logs in again, so post
 * why and move the issue to BLOCKED — rather than leaving it stranded in ACTIVE_STATE,
 * where decideAction waits on a comment nobody knows to write. A reply (or `r` in
 * the TUI) resumes it in the same worktree. Best-effort.
 */
const postAuthBlock = async (issue: Issue, result: InvokeResult): Promise<void> => {
  try {
    await tracker.postComment(
      issue,
      [
        "🧬 I couldn't start — the Claude CLI on the Gene host isn't logged in (its session expired).",
        "",
        "Nothing was lost: the worktree is preserved. Once someone runs `claude /login` on the Gene host, " +
          "**reply here** (or press `r` on this ticket in the Gene dashboard) and I'll pick up where I left off.",
        result.authReason ? `\nError: \`${result.authReason.slice(0, 200)}\`` : ""
      ]
        .filter(Boolean)
        .join("\n")
    );
    await tracker.moveToState(issue, env.BLOCKED_STATE);
    await record(issue, "stalled", "claude could not authenticate — moved to Blocked");
    logger.warn(
      `${logger.tag.flow} [${issue.identifier}] claude is not logged in — run \`claude /login\`; moved to "${env.BLOCKED_STATE}"`
    );
  } catch (error) {
    logger.error(
      `${logger.tag.flow} [${issue.identifier}] failed to post auth block:`,
      error instanceof Error ? error.message : error
    );
  }
};

/**
 * In-Review handling: ask the forge whether the open change request has failing
 * CI or new human review comments (review.ts), and dispatch the agent to address
 * them if so. CI still running, or nothing new since last check, is a no-op — the
 * daemon then proceeds to other issues. Returns true only if it actually acted, so
 * a quiet In-Review issue doesn't hold up new Todo work.
 */
const processReview = async (
  issue: Issue,
  comments: Comment[],
  target: RepoTarget,
  forge: Forge
): Promise<boolean> => {
  // Surface pr-created / ci-completed to plugins (deduped) before the dispatch
  // decision below — isolated so event emission never affects the watchdog outcome.
  await emitReviewEvents(issue, comments, target, forge);

  // Heal issues whose change request predates linking (or whose link failed at run end).
  await linkChangeRequest(issue, target, forge, issue.branchName);

  // When DONE_STATE is configured, a merged change request ends the lifecycle:
  // move the issue to Done and stop — no point polling CI on a merged CR.
  if (env.DONE_STATE) {
    let merged;
    try {
      merged = await findMergedChangeRequest(issue, target, forge);
    } catch (error) {
      logger.warn(
        `${logger.tag.flow} [${issue.identifier}] merged-CR check failed:`,
        error instanceof Error ? error.message : error,
        { cause: error }
      );
      merged = null;
    }

    if (merged) {
      logger.info(`${logger.tag.flow} [${issue.identifier}] ${merged.url} merged — moving to "${env.DONE_STATE}"`);
      await record(issue, "merged", `PR ${merged.iid} merged, issue ${issue.identifier} moved to "${env.DONE_STATE}"`);
      try {
        await tracker.postComment(
          issue,
          `🧬 ${forge.changeRequestTerm} merged (${merged.url}) — moving this to **${env.DONE_STATE}**.`
        );
        await tracker.moveToState(issue, env.DONE_STATE);
        // Reflect the terminal state on the dashboard immediately, rather than waiting
        // for the next scan to sweep it: update the STATE column and retire the stage.
        monitor.setIssueState(issue.identifier, env.DONE_STATE);
        monitor.markIssueDone(issue.identifier);
      } catch (error) {
        logger.error(
          `${logger.tag.flow} [${issue.identifier}] failed to move to "${env.DONE_STATE}":`,
          error instanceof Error ? error.message : error,
          { cause: error }
        );
      }
      return true;
    }
  }

  let outcome;
  try {
    outcome = await evaluateReview(issue, target, forge);
  } catch (error) {
    logger.warn(
      `${logger.tag.flow} [${issue.identifier}] review check failed:`,
      error instanceof Error ? error.message : error,
      { cause: error }
    );
    return false;
  }

  if (!outcome.act) {
    logger.info(`${logger.tag.flow} [${issue.identifier}] in review — ${outcome.reason}`);
    return false;
  }

  logger.info(`${logger.tag.flow} [${issue.identifier}] in review — ${outcome.reason}; dispatching a fix`);
  await record(issue, "review", outcome.reason);
  return dispatchAgent(issue, comments, target, forge, "review-fix", {
    reviewContext: outcome.context,
    existing: { branch: outcome.context.sourceBranch, baseBranch: outcome.context.targetBranch },
    beforeSpawn: () => writeCursor(issue.identifier, outcome.nextCursor)
  });
};

/**
 * Draft pickup for a fresh Todo issue: if it already has an open change request
 * attached (matched to the target repo, found by iid so a human branch name is
 * fine), dispatch the agent to CONTINUE it (intent "continue") on the change
 * request's own source branch. Returns true if it acted or is intentionally
 * waiting (CI in flight); false when nothing is attached, so the caller starts fresh.
 */
const tryContinueAttachedDraft = async (
  issue: Issue,
  comments: Comment[],
  target: RepoTarget,
  forge: Forge
): Promise<boolean> => {
  let outcome;
  try {
    outcome = await evaluateDraftPickup(issue, target, forge);
  } catch (error) {
    logger.warn(
      `${logger.tag.flow} [${issue.identifier}] draft-pickup check failed:`,
      error instanceof Error ? error.message : error
    );
    return false;
  }
  if (!outcome) {
    return false; // nothing attached — caller proceeds with a fresh start
  }
  if (!outcome.act) {
    // An attached change request exists but CI is mid-flight: wait, don't start a
    // parallel fresh run on the issue's own branch.
    logger.info(`${logger.tag.flow} [${issue.identifier}] attached change request — ${outcome.reason}`);
    return true;
  }
  logger.info(`${logger.tag.flow} [${issue.identifier}] attached change request — ${outcome.reason}; continuing it`);
  await record(issue, "draft", outcome.reason);
  return dispatchAgent(issue, comments, target, forge, "continue", {
    reviewContext: outcome.context,
    existing: { branch: outcome.context.sourceBranch, baseBranch: outcome.context.targetBranch },
    beforeSpawn: () => writeCursor(issue.identifier, outcome.nextCursor)
  });
};

/**
 * One scan cycle. With an issueFilter, narrows to that single ticket (still looked
 * up among the Gene-labelled issues, then run through the normal assignee + state
 * pipeline). Returns false only when a filter was given but matched nothing this
 * cycle — the caller decides whether that's fatal (`--once`) or just "keep waiting"
 * (the loop). An unfiltered scan always returns true.
 */
const scanOnce = async (
  issueFilter?: string,
  excludeIdentifiers: Set<string> = new Set()
): Promise<boolean> => {
  const scannedAt = new Date().toISOString();
  monitor.scanStarted();
  let all = await tracker.listIssues();
  // Program tickets (labelled PROGRAM_LABEL) are never coding work — keep them out of
  // the scan even when they also carry the Gene label. Default empty set = no-op.
  all = excludePrograms(all, excludeIdentifiers);
  monitor.setTrackedTickets(all.filter(i => tracker.isAssignedToOwner(i)));

  if (issueFilter) {
    all = all.filter(i => i.identifier.toLowerCase() === issueFilter.toLowerCase());
    if (all.length === 0) {
      monitor.scanFinished(
        { trigger: 0, active: 0, blocked: 0, review: 0, done: 0, other: 0, total: 0 },
        Date.now() + env.POLL_INTERVAL_MS
      );
      return false;
    }
  }

  // Only work issues assigned to the configured owner (env.ASSIGNEE, default "me").
  const mine = all.filter(i => tracker.isAssignedToOwner(i));
  const skipped = all.filter(i => !tracker.isAssignedToOwner(i));
  if (skipped.length > 0) {
    logger.info(
      `${logger.tag.flow} skipping ${skipped.length} ${env.LABEL} issue(s) not assigned to ${tracker.ownerLabel()}: ` +
      skipped.map(i => `${i.identifier} (${i.assigneeName ?? "unassigned"})`).join(", ")
    );
  }

  const trigger = mine.filter(i => i.stateName === WATCHED_STATES.trigger);
  const active = mine.filter(i => i.stateName === WATCHED_STATES.active);
  const blocked = mine.filter(i => i.stateName === WATCHED_STATES.blocked);
  const review = mine.filter(i => i.stateName === WATCHED_STATES.review);
  // Done is a distinct bucket only when auto-Done is configured; otherwise the daemon
  // has no notion of a terminal state and such issues fall through to `other`.
  const done = env.DONE_STATE ? mine.filter(i => i.stateName === env.DONE_STATE) : [];
  const other = mine.length - trigger.length - active.length - blocked.length - review.length - done.length;

  logger.info(
    `${logger.tag.flow} scan @ ${scannedAt} — ${mine.length} ${env.LABEL} issue(s) assigned to ${tracker.ownerLabel()}: ` +
    `${WATCHED_STATES.trigger}=${trigger.length}, ${WATCHED_STATES.active}=${active.length}, ` +
    `${WATCHED_STATES.blocked}=${blocked.length}, ${WATCHED_STATES.review}=${review.length}, ` +
    (env.DONE_STATE ? `${env.DONE_STATE}=${done.length}, ` : "") +
    `other=${other}`
  );

  monitor.scanFinished(
    {
      trigger: trigger.length,
      active: active.length,
      blocked: blocked.length,
      review: review.length,
      done: done.length,
      other,
      total: mine.length
    },
    Date.now() + env.POLL_INTERVAL_MS
  );

  // Keep each dashboard row's STATE column in sync with the issue's current tracker
  // state, and retire the dispatch stage of any issue now in Done (its row drops the
  // stale intent for a terminal `done`). Both touch existing rows only — a ticket that
  // never ran this session is never added — so they're no-ops until an issue has a row.
  for (const issue of mine) {
    monitor.setIssueState(issue.identifier, issue.stateName);
  }
  for (const issue of done) {
    monitor.markIssueDone(issue.identifier);
  }
  // Notify plugins of any status moves since the last scan (one chokepoint for daemon
  // moves and human drags). Best-effort — never blocks the scan if a plugin is slow.
  await emitStatusChanges(mine);

  // Existing conversations take priority over new Todo work: drain In Progress +
  // Blocked, and check In-Review change requests (failing CI / new review comments),
  // before picking up anything new. A quiet In-Review issue is a no-op and doesn't defer.
  const actionableCount = await processEach([...active, ...blocked, ...review], async issue => {
    // A Shape-B parent parked while its subcards run must not be re-dispatched by a
    // stray comment — the daemon completes it (below) once every subcard reaches Done.
    if (env.DONE_STATE && isParentAwaitingChildren(issue, mine, env.DONE_STATE)) {
      logger.info(`${logger.tag.flow} [${issue.identifier}] parent awaiting subcards — leaving parked`);
      return false;
    }
    return processIssue(issue);
  }, noteScanFailure);

  // Auto-complete any parent whose subcards are now all Done. Runs every scan (even when
  // ongoing items defer the Todo scan below) over the list already fetched — no extra calls.
  await completeFinishedParents(mine);

  if (actionableCount > 0) {
    logger.info(
      `${logger.tag.flow} deferring ${WATCHED_STATES.trigger} scan — ${actionableCount} ongoing item(s) need attention`
    );
    return true;
  }

  await processEach(trigger, processIssue, noteScanFailure);
  return true;
};


/**
 * Publish the daemon's static configuration to the monitor — the TUI header's
 * N/MAX denominator, dry-run badge, and tracker/label/assignee. Called once per run
 * *before* the poll loop (and, in UI mode, before the dashboard's first paint) so
 * the header never flashes the monitor's placeholder defaults (e.g. 0/1). Resets
 * the uptime clock, so call it exactly once. No-op cost in console mode.
 */
const publishDaemonConfig = (): void => {
  monitor.daemonStarted({
    pollIntervalMs: env.POLL_INTERVAL_MS,
    maxConcurrent: env.MAX_CONCURRENT,
    dryRun: env.DRY_RUN,
    tracker: tracker.name,
    label: env.LABEL,
    assignee: env.ASSIGNEE,
    doneState: env.DONE_STATE
  });
};

/**
 * Close the lifecycle of any run whose daemon was killed mid-flight: its latest log
 * event is `agent-start` with no outcome after it, so the dashboard would otherwise
 * resurrect it as a stale row forever. Write a closing `agent-interrupted` event so
 * the record is honest and the row reads as `interrupted`, and queue a resume, which the
 * next scan dispatches if the ticket is still in the active state. The
 * file lock is already self-healing (the owning PID is dead → reclaimed on dispatch),
 * so there's nothing to unlock here. Best-effort: a DB hiccup must not block startup.
 */
const reconcileInterruptedRuns = async (): Promise<void> => {
  let orphaned: { tracker: string; identifier: string }[];
  try {
    // A second Gene process here (a `--once`, say) may still be running one.
    orphaned = (await findInterruptedRuns()).filter(o => !isHeldByLiveProcess(o.identifier));
  } catch (error) {
    logger.warn(
      `${logger.tag.flow} could not reconcile interrupted runs:`,
      error instanceof Error ? error.message : error
    );
    return;
  }
  if (orphaned.length === 0) {
    return;
  }
  logger.info(
    `${logger.tag.flow} reconciling ${orphaned.length} run(s) interrupted by a previous shutdown: ` +
    `${orphaned.map(o => o.identifier).join(", ")} — resuming those still in "${env.ACTIVE_STATE}"`
  );
  for (const { tracker: trackerName, identifier } of orphaned) {
    await logEvent({
      tracker: trackerName,
      identifier,
      event: "agent-interrupted",
      detail: "daemon stopped mid-run; no outcome was recorded"
    });
    if (trackerName === tracker.name) {
      requestRetry(identifier, "resume");
    }
  }
};

/**
 * Resume runs that were waiting out a Claude usage limit when the daemon stopped: queue a
 * retry, which the next scan dispatches. (A program resumes through hasUnfinishedRun
 * instead; its queued retry is simply never consumed.) Best-effort.
 */
const resumeLimitedRuns = async (): Promise<void> => {
  try {
    const limited = (await findLimitedRuns(tracker.name)).filter(id => !isHeldByLiveProcess(id));
    limited.forEach(id => requestRetry(id, "resume"));
    if (limited.length > 0) {
      logger.info(`${logger.tag.flow} resuming ${limited.length} run(s) paused by a usage limit: ${limited.join(", ")}`);
    }
  } catch (error) {
    logger.warn(
      `${logger.tag.flow} could not resume usage-limited runs:`,
      error instanceof Error ? error.message : error
    );
  }
};

/**
 * Seed the monitor's running token total from the persisted lifetime sum (this
 * tracker's runs), once at startup — so the dashboard's `Tokens:` line continues
 * across restarts instead of resetting to zero. Runs before any spawn this session,
 * keeping the base disjoint from the session's live agents (no double count).
 * Best-effort: a DB hiccup just starts the session total from zero.
 */
const seedTokenTotals = async (): Promise<void> => {
  try {
    const base = await readTokenTotal(tracker.name);
    monitor.seedLifetimeTokens(base);
    if (base.in > 0 || base.out > 0) {
      logger.info(`${logger.tag.flow} restored lifetime token total: in ${base.in}, out ${base.out}`);
    }
  } catch (error) {
    logger.warn(
      `${logger.tag.flow} could not read lifetime token total:`,
      error instanceof Error ? error.message : error
    );
  }
};

/**
 * Program identifiers from the last successful {@link Tracker.listPrograms}, kept so a
 * transient listing failure can't silently hand the coding scan an empty exclusion set.
 * null until the first successful listing.
 */
let lastProgramIds: Set<string> | null = null;

/**
 * One full scan cycle: list program tickets, run the program lifecycle, then the
 * coding scan with those programs excluded (so a `Program`-labelled ticket that
 * also carries `Gene` isn't picked up as a coding issue). Returns scanOnce's
 * found flag so callers keep the existing filtered-run behaviour.
 */
const scanCycle = async (issueFilter?: string): Promise<boolean> => {
  scanFailures = [];
  let programs: Issue[] = [];
  let listed = true;
  try {
    programs = await tracker.listPrograms(env.PROGRAM_LABEL);
  } catch (error) {
    listed = false;
    logger.warn(`${logger.tag.flow} could not list programs:`, error instanceof Error ? error.message : error);
  }
  await scanPrograms(programs);

  // The coding scan must know which tickets are programs, or it dispatches them as
  // ordinary work — a Program ticket also carries the Gene label, so a single failed
  // listing above is enough for the coding pipeline to grab one, branch it, and leave it
  // in the active state (observed on CLOUD-2014, 2026-09-10). Fall back to the last
  // known-good set rather than to no exclusions at all; with nothing yet cached, sit this
  // cycle out and let the next poll re-list.
  if (listed) {
    lastProgramIds = new Set(programs.map(p => p.identifier));
    monitor.setTrackedPrograms(programs.filter(p => tracker.isAssignedToOwner(p)));
  } else if (lastProgramIds === null) {
    logger.warn(`${logger.tag.flow} no known program set yet — skipping the coding scan this cycle`);
    return false;
  } else {
    logger.info(`${logger.tag.flow} using the last known program set (${lastProgramIds.size}) for exclusion`);
  }
  const found = await scanOnce(issueFilter, lastProgramIds);
  const failed = summarizeFailures(scanFailures);
  if (failed) {
    monitor.scanFailed(failed);
  }
  return found;
};

const runForever = async (issueFilter?: string): Promise<void> => {
  logger.info(
    `${logger.tag.flow} starting (label=${env.LABEL}, interval=${env.POLL_INTERVAL_MS}ms, ` +
    `debounce=${env.DEBOUNCE_MS}ms, maxConcurrent=${env.MAX_CONCURRENT}, dryRun=${env.DRY_RUN}` +
    (issueFilter ? `, filter=${issueFilter}` : "") + ")"
  );
  // Surface in-flight agents between scans on the same cadence as the poll loop;
  // unref() so the heartbeat alone never holds the process open at shutdown.
  const heartbeat = setInterval(reportInFlight, env.POLL_INTERVAL_MS);
  heartbeat.unref();

  // Optional real-time reactivity: if the tracker supports a watch (e.g. a Trello
  // webhook), let it wake the current poll wait early. Poll-only when unsupported.
  // The TUI's `r` refresh wakes it too, via the module-level requestScan().
  if (tracker.startWatch) {
    try {
      stopWatch = await tracker.startWatch(() => wakePoll?.());
    } catch (error) {
      logger.warn(`${logger.tag.flow} could not start tracker watch:`, error instanceof Error ? error.message : error);
    }
  }

  while (true) {
    // Skip scanning while paused (`p` in the TUI) — no new tracker polling or
    // dispatching. In-flight agents are unaffected: they're fire-and-forget and
    // independent of this loop, so they keep running and reporting.
    if (!paused) {
      try {
        const found = await scanCycle(issueFilter);
        if (!found) {
          // Filtered run, issue not in the labelled set yet (typo, label not applied,
          // or a transient empty list). Keep polling rather than giving up.
          logger.info(
            `${logger.tag.flow} issue "${issueFilter}" not found among ${env.LABEL} issues yet — ` +
            `waiting (next poll in ${Math.round(env.POLL_INTERVAL_MS / 1000)}s)`
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`${logger.tag.flow} scan failed:`, message, { cause: error });
        monitor.scanFailed(message);
      }
    }
    // Wait for the poll interval, but wake immediately if the tracker watch signals
    // activity. The per-issue debounce (isWithinDebounceWindow) still defers work on
    // a just-edited issue to the following cycle, so an early wake can't act too soon.
    // While paused there's no next scan to schedule, so wait with NO timeout — only a
    // resume (setPaused(false)) or a webhook can wake us; the paused re-check at the top
    // then skips the scan for a webhook, or runs it once `p`/`r` has cleared the flag.
    await new Promise<void>(resolve => {
      const timer = paused
        ? null
        : setTimeout(() => {
            wakePoll = null;
            resolve();
          }, env.POLL_INTERVAL_MS);
      wakePoll = () => {
        wakePoll = null;
        if (timer) {
          clearTimeout(timer);
          logger.info(`${logger.tag.flow} woken early`);
        }
        resolve();
      };
    });
  }
};

/**
 * Report any still-owned locks and close the Postgres pool. Shared by the console
 * signal handlers and the TUI's quit path (the TUI calls it *after* restoring the
 * terminal via renderer.destroy()). Does NOT exit — the caller decides when to
 * leave the process — and never throws.
 */
export const gracefulShutdown = async (signal: string): Promise<void> => {
  if (stopWatch) {
    try {
      stopWatch();
    } catch {
      /* listener already closed */
    }
    stopWatch = null;
  }
  const owned = listOwnedLocks();
  if (owned.length > 0) {
    logger.info(
      `${logger.tag.flow} received ${signal} — ${owned.length} issue(s) still in flight: ${owned.join(", ")}. ` +
      `Left in "${env.ACTIVE_STATE}"; re-trigger to resume (or reset the ticket from the dashboard).`
    );
  } else {
    logger.info(`${logger.tag.flow} received ${signal} — nothing in flight, exiting`);
  }
  try {
    await closeDb();
  } catch (error) {
    logger.error(
      `${logger.tag.flow} failed to close database:`,
      error instanceof Error ? error.message : error,
      { cause: error }
    );
  }
};

let shuttingDown = false;
const handleShutdown = (signal: string): void => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  void gracefulShutdown(signal).finally(() => process.exit(0));
};

const parseIssueFilter = (argv: string[]): string | undefined => {
  const raw = argv.slice(2).find(a => !a.startsWith("--"));
  if (!raw) {
    return undefined;
  }
  const colon = raw.indexOf(":");
  const prefix = colon === -1 ? undefined : raw.slice(0, colon).toLowerCase();
  const identifier = colon === -1 ? raw : raw.slice(colon + 1);
  if (prefix && prefix !== env.TRACKER) {
    logger.error(
      `${logger.tag.flow} filter "${raw}": tracker "${prefix}" ≠ GENE_TRACKER=${env.TRACKER}. This run drives ` +
      `${env.TRACKER}; use "${env.TRACKER}:${identifier}" (or set GENE_TRACKER=${prefix} and re-run).`
    );
    process.exit(1);
  }
  if (!identifier) {
    logger.error(`${logger.tag.flow} filter "${raw}": missing issue identifier (expected [tracker:]IDENTIFIER)`);
    process.exit(1);
  }
  return identifier;
};

const HELP = `gene 🧬 — autonomous AI harness powered by Claude Code: from a ticket to a mergeable pull request, completely automated

Usage:
  gene [TICKET]              Launch the dashboard (default).
  gene --headless [TICKET]   Run the daemon without the dashboard (logs to stdout).
  gene --once [TICKET]       Run a single scan, then exit.
  gene --update [--force]    Download and install the latest release in place.
  gene sandbox [CMD ...]     Build/run the embedded microsandbox (try: gene sandbox help).
  gene export [FILE]         Stream the whole state store to JSON (default: gene-export.json).
  gene --help, -h            Show this help.
  gene --version, -v         Print the version.

TICKET is an optional [tracker:]IDENTIFIER focus (e.g. CLOUD-1094) that narrows the
run to a single issue; the tracker prefix, if given, must match GENE_TRACKER.

Configuration is read from the environment first, then from .gene.config (secrets and
per-machine overrides; gitignored) and gene.config (committed defaults) in the current
directory. Both are optional KEY=VALUE files and earlier sources win:
env > .gene.config > gene.config. Set GENE_CONFIG to relocate gene.config. Gene acts
for real by default; set GENE_DRY_RUN=true to preview decisions without writing back.
`;

const main = async (): Promise<void> => {
  const argv = process.argv.slice(2);

  // `gene sandbox …` forwards every remaining arg to the embedded microsandbox
  // driver (base/run/versions/help/…). It does its own flag parsing, so this runs
  // before gene's own --help/--version handling.
  if (argv[0] === "sandbox") {
    process.exit(await runSandbox(argv.slice(1)));
  }

  // `gene export [FILE]` streams the whole state store to a JSON file, then exits.
  // A leading-dash arg isn't a path (so `export --foo` won't create a file named
  // "--foo") — fall back to the default name in that case.
  if (argv[0] === "export") {
    const fileArg = argv[1] && !argv[1].startsWith("-") ? argv[1] : undefined;
    try {
      await runExport(fileArg);
    } catch (error) {
      logger.error(`${logger.tag.export} export failed:`, error instanceof Error ? error.message : error);
      await closeDb();
      process.exit(1);
    }
    await closeDb();
    return;
  }

  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(HELP);
    return;
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(`gene ${readVersion()}\n`);
    return;
  }

  if (argv.includes("--update")) {
    const ok = await selfUpdate({ force: argv.includes("--force") });
    process.exit(ok ? 0 : 1);
  }

  // Undocumented: replay a legacy SQL dump into the configured store (ideally a
  // shared Postgres) and exit. Kept off the help text on purpose.
  const legacyIdx = argv.indexOf("--import-legacy");
  if (legacyIdx !== -1) {
    const file = argv[legacyIdx + 1];
    if (!file) {
      logger.error(`${logger.tag.flow} --import-legacy needs a path to a .sql dump`);
      process.exit(1);
    }
    try {
      await importLegacy(file);
    } catch (error) {
      logger.error(`${logger.tag.flow} import failed:`, error instanceof Error ? error.message : error, { cause: error });
      await closeDb();
      process.exit(1);
    }
    await closeDb();
    return;
  }

  const issueFilter = parseIssueFilter(process.argv);
  const once = argv.includes("--once");
  // The dashboard is the default; --headless (alias --console / --no-ui) runs the
  // daemon as a plain console log instead. --once is inherently headless.
  const headless = argv.includes("--headless") || argv.includes("--console") || argv.includes("--no-ui");
  const useUi = !once && !headless;

  // Load lifecycle observers (GENE_PLUGINS) once, before any scan can emit an event.
  await setupPlugins();

  // Optional web UI (GENE_UI_HOSTNAME / GENE_UI_PORT): a read-only overview served for
  // as long as the daemon runs — in the dashboard and headless alike, not for --once.
  const uiAddress = webUiAddress();
  if (uiAddress && !once) {
    const addons: WebAddon[] = [];
    if (env.UI_CLAUDE_SESSIONS) {
      // Loaded only when on, so a daemon without it never touches ~/.claude.
      const { claudeSessionsAddon } = await import("./addons/claude-sessions/index.ts");
      addons.push(claudeSessionsAddon);
    }
    await startWebUi(uiAddress, addons);
  }

  // The TUI installs its own signal + key handling (it must restore the terminal
  // before exiting), so only the console paths get the plain signal handlers.
  if (!useUi) {
    process.on("SIGINT", () => handleShutdown("SIGINT"));
    process.on("SIGTERM", () => handleShutdown("SIGTERM"));
  }

  if (once) {
    publishDaemonConfig();
    const found = await scanCycle(issueFilter);
    if (!found) {
      // Fail fast in once-mode: the operator named a ticket that isn't there.
      logger.error(`${logger.tag.flow} unable to find issue with identifier "${issueFilter}"`);
      await closeDb();
      process.exit(1);
    }
    // Let any live spawns kicked off this scan finish before exiting. The map holds
    // context objects now, so pull out the promises (a just-registered entry may not
    // have one yet) before awaiting.
    const pending = [...inFlight.values()].map(ctx => ctx.promise);
    await Promise.allSettled(pending.filter(Boolean));
    // Let trigger compiles queued by this scan land in the store before it closes.
    await triggerScanner.idle();
    // Close the Postgres pool, else its open sockets keep the process alive.
    await closeDb();
    // The rest of the scan went ahead, but the caller should still see that part of it failed.
    if (scanFailures.length > 0) process.exitCode = 1;
    return;
  }

  if (useUi) {
    // Inside the single executable the OpenTUI native library for this platform is
    // embedded as the `libopentui` asset; extract it into the `<root>/<package>/<file>`
    // layout OpenTUI expects (@opentui/core-<platform>-<arch>/libopentui.{dylib,so})
    // and point OTUI_ASSET_ROOT there BEFORE the UI module (and thus @opentui/core)
    // loads. In dev the real platform package resolves the library itself.
    if (inSea()) {
      const file = process.platform === "darwin" ? "libopentui.dylib" : "libopentui.so";
      const lib = extractAssetTo(`gene-sea/opentui/@opentui/core-${process.platform}-${process.arch}`, "libopentui", file);
      process.env.OTUI_ASSET_ROOT = path.resolve(lib, "../../..");
    }
    // Dynamic import so @opentui/core (and its native FFI renderer) is loaded ONLY
    // in UI mode — headless mode never touches FFI. startUi mounts the renderer,
    // kicks off the poll loop, and owns shutdown.
    try {
      const { startUi } = await import("./ui/app.ts");
      // Populate the monitor before startUi reads its first snapshot, so the header
      // shows the real N/MAX + flags from the first frame (not the placeholder 0/1).
      publishDaemonConfig();
      await startUi({
        runForever: () => runForever(issueFilter),
        // Close any runs orphaned by a previous shutdown and restore the lifetime
        // token total, then let the UI reseed so rows read as `interrupted` instead
        // of a stale `agent-start`. startUi runs this off the first frame, so a cold
        // DB never delays the UI mounting.
        reconcile: async () => {
          await reconcileInterruptedRuns();
          await resumeLimitedRuns();
          await seedTokenTotals();
        },
        // `r` on the dashboard reseeds the table *and* wakes the poll loop so the
        // next scan starts now instead of after POLL_INTERVAL_MS.
        requestScan,
        // `p` toggles the scan loop's pause; `r` also resumes via setPaused(false).
        setPaused,
        shutdown: gracefulShutdown,
        // `R` inside a ticket resets it (worktree/branch/lock + back to Todo). The
        // pool stays open (the daemon owns it) — resetIssue doesn't close the DB.
        reset: identifier => resetIssue(identifier),
        // `r` inside a ticket retries it: re-run the agent in its existing worktree on
        // the next scan (no new comment needed). A program ticket re-fires instead.
        // Explicit intent, so unpause and wake the poll loop like `g` does.
        retry: (identifier: string) => {
          // Waiting out a usage limit: the run is still in flight, so just end the wait.
          if (monitor.retryLimitedNow(identifier)) {
            return;
          }
          if (lastProgramIds?.has(identifier)) {
            fireProgram(identifier);
          } else {
            requestRetry(identifier);
          }
          setPaused(false);
          requestScan();
        },
        // `F` inside a ticket checks its work branch out into the dir Gene was launched
        // from (REPO_ROOT), when that dir shares the ticket repo's origin and has a clean
        // tree. Purely local (fetch + checkout) — no tracker/forge writes, never throws.
        fork: identifier => forkIssue(identifier),
        // `g` on a program row fires it now (or restarts a running one). A manual fire
        // is explicit intent, so clear any pause and wake the poll loop immediately —
        // the next scanCycle picks the queued fire up.
        fireProgram: (identifier: string) => {
          fireProgram(identifier);
          setPaused(false);
          requestScan();
        },
        // Shift+`R` on the dashboard removes a ticket from Gene: drop the Gene label so
        // the next scan won't pick it up again (the UI cancels any live agent first).
        // Local worktree/branch are left intact — use reset for that. Drop the label
        // FIRST and only persist the `removed` event once it's actually gone, so a failed
        // removal leaves the ticket on the board (returning `false` tells the UI to keep
        // the row). The `removed` event is what drops the row for good: buildHistorySeed
        // skips a group whose `removed` is its latest run event (a re-dispatch logs a fresh
        // `dispatch`/`agent-start` after it, so the row returns on its own). Under dry-run
        // nothing is written, so the event is skipped too (else it would hide the row for
        // good despite the label never being touched).
        removeFromGene: async identifier => {
          const issue = await findIssue(identifier);
          const markRemoved = async (): Promise<void> => {
            if (!env.DRY_RUN) {
              await logEvent({ tracker: tracker.name, identifier, event: "removed", detail: `dropped from ${env.LABEL}` });
            }
          };
          if (!issue) {
            // Not among the Gene-labelled issues — it may already be out of the label.
            // Nothing to clear, so treat it as removed and drop the (stale) row.
            logger.warn(
              `${logger.tag.flow} could not find ${identifier} on ${tracker.name} — it may already be out of ${env.LABEL}; dropping it from the dashboard`
            );
            await markRemoved();
            return true;
          }
          const removed = await tracker.removeGeneLabel(issue);
          if (removed) {
            await markRemoved();
          }
          return removed;
        }
      });
    } catch (error) {
      logger.error(
        `${logger.tag.flow} could not start the dashboard — it needs Node ≥ 26.3.0 with ` +
        `--experimental-ffi. Run \`gene --headless\` for the plain console instead.`,
        error instanceof Error ? error.message : error
      );
      process.exit(1);
    }
    return;
  }

  // Headless daemon (the previous default): plain console log, no TUI.
  publishDaemonConfig();
  // No dashboard to reseed, so just close orphaned runs and restore the lifetime
  // token total before the first scan picks the still-active tickets back up.
  await reconcileInterruptedRuns();
  await resumeLimitedRuns();
  await seedTokenTotals();
  await runForever(issueFilter);
};

main().catch(error => {
  logger.error(`${logger.tag.flow} fatal:`, error instanceof Error ? error.message : error, { cause: error });
  process.exit(1);
});
