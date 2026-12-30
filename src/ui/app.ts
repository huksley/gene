/**
 * OpenTUI dashboard bootstrap — the view's entry point and controller.
 *
 * `index.ts` dynamically imports this only under `--ui` (so the default console
 * mode never loads @opentui/core / native FFI). {@link startUi} mounts the
 * renderer, builds the dashboard + detail trees, diverts the logger into the
 * bottom pane, wires keyboard + signal handling, seeds the table from Postgres
 * history, and finally runs the daemon's poll loop in this same process — the
 * loop is fully async (timers / network / child I/O), so render frames and
 * keypresses interleave with it cooperatively.
 *
 * Requires Node ≥ 26.3.0 launched with `--experimental-ffi`; `createCliRenderer`
 * throws otherwise, which `index.ts` catches to print install guidance.
 */

import {
  BoxRenderable,
  TextRenderable,
  bold,
  createCliRenderer,
  fg,
  t,
  type CliRenderer,
  type KeyEvent,
  type Selection
} from "@opentui/core";

import logger, { setLogSink, type LogSink } from "../logger.ts";
import { copyToClipboard } from "./clipboard.ts";
import { monitor, DONE_STAGE, type AgentState, type AgentStatus } from "../monitor.ts";
import { readIssueLog, type IssueLogRow } from "../db.ts";
import { Dashboard, nextSortMode, type SortMode } from "./dashboard.ts";
import { Detail } from "./detail.ts";
import { Header } from "./header.ts";
import { palette, statusLabel } from "./theme.ts";

/** What the controller (index.ts) hands the UI: the daemon loop to drive + how to shut down. */
export interface StartUiOptions {
  /** Runs the daemon's scan/dispatch loop forever (resolves only on shutdown). */
  runForever: () => Promise<void>;
  /**
   * Close any runs orphaned by a previous shutdown (writes their `agent-interrupted`
   * event). Run off the first frame, then followed by a reseed so the freshly-closed
   * rows replace their stale `agent-start` in the table. Best-effort; never throws.
   */
  reconcile: () => Promise<void>;
  /** Wake the poll loop so the next scan starts now (bound to `r` on the dashboard). */
  requestScan: () => void;
  /**
   * Pause or resume the scan loop (bound to `p` on the dashboard). While paused the
   * daemon stops polling the tracker for new work, but in-flight agents keep running.
   * `r` (refresh) also resumes via `setPaused(false)`.
   */
  setPaused: (paused: boolean) => void;
  /** Graceful daemon shutdown (closes the DB, reports owned locks); does not exit the process. */
  shutdown: (signal: string) => Promise<void>;
  /** Reset one ticket (worktree/branch/lock + back to Todo). Bound to Shift+`R` inside a ticket. */
  reset: (identifier: string) => Promise<void>;
  /**
   * Retry one ticket: re-run its agent in the existing worktree on the next scan, no
   * new tracker comment needed (a program ticket re-fires). Bound to `r` inside a
   * ticket; wakes the poll loop so it starts now.
   */
  retry: (identifier: string) => void;
  /**
   * Remove one ticket from Gene: drop the Gene label so the next scan won't pick it up
   * again. Bound to Shift+`R` on the dashboard. Leaves the local worktree/branch alone
   * (that's `reset`); the UI cancels any live agent before calling this. Resolves `true`
   * when the label is gone (so the UI hides the row) and `false` when the removal failed
   * (the ticket stays in Gene, so the row stays on the board).
   */
  removeFromGene: (identifier: string) => Promise<boolean>;
  /**
   * Fork one ticket's work branch into the directory Gene was launched from. Bound to
   * `F` inside a ticket (double-press to confirm). Checks that dir shares the ticket
   * repo's origin and has a clean tree, then fetches + checks the branch out there.
   * Purely local (never throws); resolves `{ ok, message }` and the UI toasts
   * `message` either way (green on success, red on a refused/failed fork).
   */
  fork: (identifier: string) => Promise<{ ok: boolean; message: string }>;
  /**
   * Fire a program now — queue a manual run of the selected `Program`-labelled ticket
   * (or restart it if one is already running). Bound to `g` on a program row (Task 9).
   * Clears any pause and wakes the poll loop so the next scan cycle runs it.
   */
  fireProgram: (identifier: string) => void;
}

/**
 * Map a persisted log event name to a coarse agent status for the history table.
 * `merged` is the lifecycle end (CR merged → Done), so it maps to `done` like
 * `agent-done`. `stalled` / `clarification` move the issue to Blocked awaiting a
 * human reply, so they map to `blocked`. `agent-start` as the *last* event means a
 * run whose daemon died before recording any outcome — a seed row is never a live
 * agent (the monitor overrides live ones by id in mergeAgents), so a lingering
 * `agent-start` is by definition an interrupted run, not a fresh `queued` one.
 * Anything else unrecognised falls through to `queued` (a just-dispatched run).
 */
const statusFromEvent = (event: string): AgentStatus =>
  event === "agent-limited"
    ? "limited"
    : event.includes("cancel")
    ? "cancelled"
    : event.includes("timeout")
      ? "timeout"
      : event.includes("done") || event.includes("merged")
        ? "done"
        : event.includes("error")
          ? "error"
          : event.includes("stall") || event.includes("clarification")
            ? "blocked"
            : event === "agent-start" || event.includes("interrupt")
              ? "interrupted"
              : "queued";

/**
 * Pull `stage` / `repoLabel` / `branch` back out of a persisted `dispatch` log
 * detail — the inverse of how index.ts writes it:
 *   "<intent> → <repo> [<forge>] ⎇ <branch>"
 * so a finished ticket's detail header mirrors the live one. The `⎇ <branch>`
 * tail is optional (older rows predate it); on no match the whole string is the
 * stage, matching the previous behaviour.
 */
const parseDispatchDetail = (detail: string): { stage: string; repoLabel?: string; branch?: string } => {
  const match = /^(.*?)\s*→\s*(.+?)\s*\[[^\]]*\](?:\s*⎇\s*(.+))?$/.exec(detail);
  if (!match) {
    return { stage: detail };
  }
  return { stage: match[1], repoLabel: match[2], branch: match[3] };
};

/**
 * Synthesize browsable table rows from the global activity log so the dashboard
 * isn't empty in dry-run (and so finished tickets stay selectable). Groups rows
 * by identifier, derives a coarse status/stage/timing from the run's events, and
 * keeps the 25 most-recent. Live agents from the monitor override these by id.
 */
const buildHistorySeed = (rows: IssueLogRow[]): AgentState[] => {
  const groups = new Map<string, IssueLogRow[]>();
  for (const row of rows) {
    const list = groups.get(row.identifier);
    if (list) {
      list.push(row);
    } else {
      groups.set(row.identifier, [row]);
    }
  }

  const seed: AgentState[] = [];
  for (const [id, list] of groups) {
    const first = list[0];
    const last = list[list.length - 1];
    // Dropped from Gene (Shift+R) — keep it off the table for good. We skip the whole
    // group (rather than deriving a status from `removed`) so it can't mis-flip a Done
    // row's status. The trigger is "`removed` with no run *started* after it": removing a
    // live ticket cancels its agent, and that `agent-cancelled` lands AFTER `removed`, so
    // keying on `last.event` alone would miss it and resurrect the row as "cancelled".
    // A real re-dispatch logs a fresh `dispatch`/`agent-start` after `removed`, which
    // makes the row return on its own.
    const lastStart = Math.max(
      list.findLastIndex(r => r.event === "dispatch"),
      list.findLastIndex(r => r.event === "agent-start")
    );
    const lastRemoved = list.findLastIndex(r => r.event === "removed");
    if (lastRemoved > lastStart) {
      continue;
    }
    const dispatch = list.findLast(r => r.event === "dispatch");
    const parsed = dispatch ? parseDispatchDetail(dispatch.detail) : undefined;
    // The dispatch row persists the issue title in its `data` JSONB (index.ts).
    const title =
      dispatch && dispatch.data && typeof dispatch.data === "object" && "title" in dispatch.data
        ? String((dispatch.data as { title: unknown }).title)
        : undefined;
    const startedAt = Number.isNaN(Date.parse(first.createdAt)) ? undefined : Date.parse(first.createdAt);
    const finishedAt = Number.isNaN(Date.parse(last.createdAt)) ? undefined : Date.parse(last.createdAt);
    seed.push({
      id,
      title,
      // A merged CR is the lifecycle end (→ Done), so its row shows the terminal
      // `done` stage rather than the stale dispatch intent — matching the live daemon.
      stage: last.event === "merged" ? DONE_STAGE : (parsed?.stage ?? last.event),
      status: statusFromEvent(last.event),
      startedAt,
      finishedAt,
      lastEvent: last.detail ? `${last.event} — ${last.detail}` : last.event,
      events: [],
      toolCount: 0,
      repoLabel: parsed?.repoLabel,
      branch: parsed?.branch
    });
  }

  seed.sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
  return seed.slice(0, 25);
};

/** Merge live monitor agents over the history seed (live wins on identifier collision). */
const mergeAgents = (live: AgentState[], seed: AgentState[]): AgentState[] => {
  const byId = new Map<string, AgentState>();
  for (const a of seed) {
    byId.set(a.id, a);
  }
  for (const a of live) {
    byId.set(a.id, a);
  }
  return [...byId.values()];
};

/** Mount the dashboard and run the daemon loop in-process. Resolves only when the UI exits. */
export const startUi = async (options: StartUiOptions): Promise<void> => {
  const renderer: CliRenderer = await createCliRenderer({
    exitOnCtrlC: false,
    exitSignals: [],
    targetFps: 30
  });
  try {
    renderer.setBackgroundColor(palette.bg);
  } catch {
    // Older terminals may reject OSC 11 — purely cosmetic, ignore.
  }

  // A column: the status header stays pinned at the top while the body below it
  // swaps between the dashboard table and a ticket's detail view. Hidden bodies
  // are display:none (yoga), so the visible one's flexGrow fills the whole area.
  const app = new BoxRenderable(renderer, {
    id: "gene-app",
    width: "100%",
    height: "100%",
    flexDirection: "column",
    backgroundColor: palette.bg
  });
  renderer.root.add(app);

  const header = new Header(renderer);
  const dashboard = new Dashboard(renderer);
  const detail = new Detail(renderer);
  app.add(header.root);
  app.add(dashboard.root);
  app.add(detail.root);
  detail.root.visible = false;

  // Floating copy-confirmation toast (opencode-style). Mounted on the renderer root
  // with absolute position + zIndex so it overlays whichever body is visible — one
  // toast serves every view. Hidden until showToast(); paint() expires it.
  const toast = new BoxRenderable(renderer, {
    id: "gene-toast",
    position: "absolute",
    right: 2,
    bottom: 1,
    zIndex: 10,
    paddingLeft: 1,
    paddingRight: 1,
    backgroundColor: palette.selection,
    visible: false
  });
  const toastText = new TextRenderable(renderer, { id: "gene-toast-text", content: "", selectable: false });
  toast.add(toastText);
  renderer.root.add(toast);

  let view: "dashboard" | "detail" = "dashboard";
  let detailId = "";
  let selectedIndex = -1;
  let sortMode: SortMode = "status";
  let hideDone = false; // done tickets are shown by default; `d` toggles them off
  let onlyPrograms = false; // all rows shown by default; Shift+P filters to ⟳ programs only
  let frame = 0;
  let snapshot = monitor.getState();
  let historySeed: AgentState[] = [];
  let cancelArmedId: string | null = null;
  let cancelArmedAt = 0;
  // A short-lived footer message explaining why a cancel could not be armed (e.g.
  // nothing running for the ticket) — cleared after 2s by paint(), like the arms.
  let cancelNotice: string | null = null;
  let cancelNoticeAt = 0;
  let resetArmedId: string | null = null;
  let resetArmedAt = 0;
  let resetBusyId: string | null = null;
  // `r` inside a ticket retries it — armed on the first press, confirmed by a second
  // within 2s (mirrors the reset/cancel arms).
  let retryArmedId: string | null = null;
  let retryArmedAt = 0;
  // `F` inside a ticket forks its branch into the dir Gene was launched from — armed on
  // the first press, confirmed by a second within 2s (mirrors the reset/cancel arms).
  let forkArmedId: string | null = null;
  let forkArmedAt = 0;
  let forkBusyId: string | null = null;
  // Shift+R on the dashboard removes the selected ticket from Gene — armed on the
  // first press, confirmed by a second within 2s (mirrors the reset/cancel arms).
  let removeArmedId: string | null = null;
  let removeArmedAt = 0;
  let removeBusyId: string | null = null;
  // `g` on a program row fires it now (or restarts a running one) — armed on the first
  // press, confirmed by a second within 2s (mirrors the reset/cancel/remove arms).
  let fireArmedId: string | null = null;
  let fireArmedAt = 0;
  // Tickets dropped from Gene this session. The dashboard is a run-history view, not a
  // live label-membership view — rows come from the monitor + the issue_log seed, not
  // tracker.listIssues() — so dropping the label alone leaves the existing row in place.
  // We hide these ids so removal visibly takes effect now; buildHistorySeed keeps them
  // gone after a restart (it skips any issue whose latest logged event is `removed`).
  const removedIds = new Set<string>();
  let quitArmedAt = 0; // when q was pressed while agents are still running (double-press to confirm)
  let toastAt = 0; // when the copy toast was shown; paint() hides it 2s later
  let detailToken = 0;
  let quitting = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const paint = (): void => {
    const now = Date.now();
    if (cancelArmedId && now - cancelArmedAt > 2000) {
      cancelArmedId = null;
    }
    if (cancelNotice && now - cancelNoticeAt > 2000) {
      cancelNotice = null;
    }
    if (resetArmedId && now - resetArmedAt > 2000) {
      resetArmedId = null;
    }
    if (retryArmedId && now - retryArmedAt > 2000) {
      retryArmedId = null;
    }
    if (forkArmedId && now - forkArmedAt > 2000) {
      forkArmedId = null;
    }
    if (removeArmedId && now - removeArmedAt > 2000) {
      removeArmedId = null;
    }
    if (fireArmedId && now - fireArmedAt > 2000) {
      fireArmedId = null;
    }
    if (quitArmedAt && now - quitArmedAt > 2000) {
      quitArmedAt = 0;
    }
    if (toastAt && now - toastAt > 2000) {
      toastAt = 0;
      toast.visible = false;
      // The toast floats outside both bodies, so the incremental composite never
      // repaints what it covered — clear the back buffer to wipe its cells.
      forceRedraw();
    }
    // Stamp the live tracker state (from the daemon's per-scan side-map) onto every
    // row — live and seed alike — so the STATE column is populated for reconstructed
    // rows too, not just this session's live agents.
    const agents = mergeAgents(snapshot.agents, historySeed)
      // Drop rows removed from Gene this session. The guard keeps a re-dispatched
      // ticket visible: if the label drop failed and the daemon picked it up again,
      // its fresh *running* agent shows through rather than staying hidden.
      .filter(a => !removedIds.has(a.id) || a.status === "running")
      .map(a => {
        const lifecycleState = monitor.getIssueState(a.id) ?? a.lifecycleState;
        return lifecycleState === a.lifecycleState ? a : { ...a, lifecycleState };
      });
    const merged = { daemon: snapshot.daemon, agents, tokens: snapshot.tokens };
    // The status header is pinned at the top, above whichever body is shown.
    header.render(merged, now);
    if (view === "dashboard") {
      detail.root.visible = false;
      dashboard.root.visible = true;
      const notice = quitArmedAt
        ? "Agents still running — press q again within 2s to quit, or Q to quit now"
        : removeBusyId
          ? `Removing ${removeBusyId} from ${snapshot.daemon.label}…`
          : removeArmedId
            ? `Press R again within 2s to remove ${removeArmedId} from ${snapshot.daemon.label} — drops the label so it stops picking it up`
            : undefined;
      dashboard.render(merged, { selectedIndex, frame, now, sort: sortMode, hideDone, onlyPrograms, notice });
    } else {
      dashboard.root.visible = false;
      detail.root.visible = true;
      const notice = quitArmedAt
        ? "Agents still running — press q again within 2s to quit, or Q to quit now"
        : resetBusyId === detailId
          ? `Resetting ${detailId}…`
          : resetArmedId === detailId
            ? `Press R again within 2s to reset ${detailId} — removes worktree/branch, moves it back to Todo`
            : retryArmedId === detailId
              ? `Press r again within 2s to retry ${detailId} — re-runs the agent in its existing worktree`
              : cancelArmedId === detailId
              ? `Press c again within 2s to cancel ${detailId}`
              : forkBusyId === detailId
                ? `Forking ${detailId}…`
                : forkArmedId === detailId
                  ? `Press F again within 2s to fork ${detailId} — checks its branch out here if origin matches and the tree is clean`
                  : cancelNotice ?? undefined;
      detail.render(agents.find(a => a.id === detailId), frame, now, notice);
    }
  };

  const onChange = (): void => {
    snapshot = monitor.getState();
    paint();
  };
  monitor.on("change", onChange);

  /**
   * Force a clean full repaint before swapping the body (dashboard ⇆ detail).
   * OpenTUI's per-frame composite is incremental, so flipping `visible` can leave
   * artifacts from the view we just hid; clearing the back buffer to the bg wipes
   * them. `setBackgroundColor` is the public lever for this (it clears
   * `nextRenderBuffer` + requests a render) — `resize()` no-ops at unchanged
   * dimensions, and `forceFullRepaintRequested` isn't exposed.
   */
  const forceRedraw = (): void => {
    try {
      renderer.setBackgroundColor(palette.bg);
    } catch {
      // Older terminals may reject the clear's OSC — purely cosmetic, ignore.
    }
  };

  /** Flash the floating toast for 2s (paint() expires it, like the armed notices). */
  const showToast = (message: string, color: string): void => {
    toastText.content = t`${bold(fg(color)(message))}`;
    toastAt = Date.now();
    toast.visible = true;
    paint();
  };

  // Divert the logger into the bottom pane so it never corrupts the alt-screen.
  const logSink: LogSink = {
    push: record => {
      try {
        dashboard.appendLog(record);
      } catch {
        // A render hiccup must not break logging.
      }
    }
  };
  const previousSink = setLogSink(logSink);

  // Same for stray stderr writes (a Node warning, a library's direct write): the
  // renderer owns the alt-screen, and a raw line there scrolls it out of sync.
  const realStderrWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array, encoding?: unknown, callback?: unknown): boolean => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    for (const line of text.split("\n")) {
      if (line.trim()) {
        logger.warn(line.trimEnd());
      }
    }
    const done = typeof encoding === "function" ? encoding : callback;
    if (typeof done === "function") {
      done();
    }
    return true;
  }) as typeof process.stderr.write;

  // Seed the table from Postgres history (best-effort; pg may not be up yet).
  const reseed = async (): Promise<void> => {
    try {
      historySeed = buildHistorySeed(await readIssueLog());
    } catch {
      // DB unavailable — keep whatever seed we have and let live agents fill in.
    }
    paint();
  };

  const moveSelection = (delta: number): void => {
    const count = dashboard.getOrderedIds().length;
    if (count === 0) {
      selectedIndex = -1;
      return;
    }
    selectedIndex = selectedIndex < 0 ? (delta > 0 ? 0 : count - 1) : Math.min(count - 1, Math.max(0, selectedIndex + delta));
  };

  /** (Re)load a ticket's persisted history into the detail body; newest token wins. */
  const loadDetailHistory = (id: string): void => {
    const token = ++detailToken;
    void readIssueLog(snapshot.daemon.tracker, id)
      .then(rows => {
        if (token === detailToken && view === "detail" && detailId === id) {
          detail.setHistory(rows);
          paint();
        }
      })
      .catch(() => {
        if (token === detailToken && view === "detail" && detailId === id) {
          detail.setHistory([]);
          paint();
        }
      });
  };

  const openDetail = (): void => {
    const ids = dashboard.getOrderedIds();
    if (selectedIndex < 0 || selectedIndex >= ids.length) {
      return;
    }
    // Leaving the dashboard cancels a pending remove-arm — otherwise it would survive the
    // detail round-trip (open → escape) and let a single Shift+R back on the dashboard
    // confirm removal without a fresh double-press.
    removeArmedId = null;
    detailId = ids[selectedIndex];
    view = "detail";
    detail.open(detailId);
    loadDetailHistory(detailId);
    forceRedraw();
  };

  /**
   * Cancel the open ticket's live agent; double-press `c` within 2s confirms (mirrors
   * armReset). When there's nothing to cancel (no live agent, or it isn't running),
   * surface why in the footer for 2s instead of silently swallowing the key.
   */
  const armCancel = (): void => {
    const id = detailId;
    if (!id) {
      return;
    }
    const agent = monitor.getAgent(id);
    if (!agent || (agent.status !== "running" && agent.status !== "limited")) {
      cancelNotice = agent
        ? `Can't cancel ${id} — it isn't running (${statusLabel(agent.status)})`
        : `Can't cancel ${id} — no live agent for it`;
      cancelNoticeAt = Date.now();
      return;
    }
    const now = Date.now();
    if (cancelArmedId === id && now - cancelArmedAt <= 2000) {
      monitor.requestCancel(id);
      cancelArmedId = null;
    } else {
      cancelArmedId = id;
      cancelArmedAt = now;
    }
  };

  /**
   * If the open ticket's agent is live, explain for 2s (in the footer, like armCancel)
   * why `action` isn't available and return true. Retry and reset only act on a ticket
   * that isn't working — cancel it first with `c`. A run waiting out a usage limit can be
   * retried (that ends the wait), but not reset.
   */
  const refuseWhileLive = (id: string, action: string): boolean => {
    const agent = monitor.getAgent(id);
    const limited = agent?.status === "limited" && action !== "retry";
    if (agent && (agent.status === "running" || agent.status === "queued" || limited)) {
      cancelNotice = `Can't ${action} ${id} while its agent is ${statusLabel(agent.status)} — press c to cancel it first`;
      cancelNoticeAt = Date.now();
      return true;
    }
    return false;
  };

  /** Retry the open ticket; double-press r within 2s confirms (mirrors armReset). */
  const armRetry = (): void => {
    const id = detailId;
    if (view !== "detail" || !id || resetBusyId || refuseWhileLive(id, "retry")) {
      return;
    }
    const now = Date.now();
    if (retryArmedId === id && now - retryArmedAt <= 2000) {
      retryArmedId = null;
      options.retry(id);
      showToast(`↻ retrying ${id} now`, palette.info);
    } else {
      retryArmedId = id;
      retryArmedAt = now;
    }
  };

  /** Reset the open ticket; double-press R within 2s confirms (mirrors armCancel). */
  const armReset = (): void => {
    if (view !== "detail" || !detailId || resetBusyId || refuseWhileLive(detailId, "reset")) {
      return;
    }
    const now = Date.now();
    if (resetArmedId === detailId && now - resetArmedAt <= 2000) {
      const id = detailId;
      resetArmedId = null;
      void doReset(id);
    } else {
      resetArmedId = detailId;
      resetArmedAt = now;
    }
  };

  /** Cancel any live agent for the ticket, run the reset, then reload its history. */
  const doReset = async (id: string): Promise<void> => {
    resetBusyId = id;
    paint();
    // If an agent is live, ask it to stop first so reset can remove its worktree.
    const agent = monitor.getAgent(id);
    if (agent && agent.status === "running") {
      monitor.requestCancel(id);
    }
    try {
      await options.reset(id);
    } catch (error) {
      logger.error("reset failed:", error instanceof Error ? error.message : error);
    } finally {
      resetBusyId = null;
    }
    // Refresh the detail body (shows the new "reset" event) and the dashboard seed
    // (so the row reflects the reset when you return).
    if (view === "detail" && detailId === id) {
      detail.open(id);
      loadDetailHistory(id);
    }
    void reseed();
    paint();
  };

  /** Fork the open ticket's branch into REPO_ROOT; double-press F within 2s confirms (mirrors armReset). */
  const armFork = (): void => {
    if (view !== "detail" || !detailId || forkBusyId) {
      return;
    }
    const now = Date.now();
    if (forkArmedId === detailId && now - forkArmedAt <= 2000) {
      const id = detailId;
      forkArmedId = null;
      void doFork(id);
    } else {
      forkArmedId = detailId;
      forkArmedAt = now;
    }
  };

  /** Check the ticket's branch out into REPO_ROOT, then toast the outcome (green/red). */
  const doFork = async (id: string): Promise<void> => {
    forkBusyId = id;
    paint();
    try {
      // forkIssue never throws — it reports refusals (origin mismatch, dirty tree, no
      // branch) as { ok:false }, so a plain message is enough to explain either result.
      const result = await options.fork(id);
      showToast(result.ok ? `✓ ${result.message}` : `✗ ${result.message}`, result.ok ? palette.good : palette.bad);
    } catch (error) {
      logger.error("fork failed:", error instanceof Error ? error.message : error);
      showToast("✗ fork failed", palette.bad);
    } finally {
      forkBusyId = null;
    }
    paint();
  };

  /**
   * Remove the selected dashboard ticket from Gene; double-press Shift+R within 2s
   * confirms (mirrors armReset). Acts on the highlighted row — a second press on a
   * different row re-arms rather than removing the first, so nav can't misfire it.
   */
  const armRemove = (): void => {
    if (removeBusyId) {
      return;
    }
    const ids = dashboard.getOrderedIds();
    if (selectedIndex < 0 || selectedIndex >= ids.length) {
      return;
    }
    const id = ids[selectedIndex];
    const now = Date.now();
    if (removeArmedId === id && now - removeArmedAt <= 2000) {
      removeArmedId = null;
      void doRemove(id);
    } else {
      removeArmedId = id;
      removeArmedAt = now;
    }
  };

  /** Cancel any live agent for the ticket, drop its Gene label, then refresh the table. */
  const doRemove = async (id: string): Promise<void> => {
    removeBusyId = id;
    paint();
    // Stop Gene acting on it immediately if an agent is live (the label drop only
    // governs future scans). Its worktree/branch are left for `reset` to clean.
    const agent = monitor.getAgent(id);
    if (agent && (agent.status === "running" || agent.status === "limited")) {
      monitor.requestCancel(id);
    }
    try {
      // Hide the row only when the label actually came off (removeFromGene also logs a
      // `removed` event so buildHistorySeed keeps it hidden after a restart). A failed
      // removal (returns false) leaves the ticket in Gene, so its row stays on the board.
      if (await options.removeFromGene(id)) {
        removedIds.add(id);
        // The removed row drops out of getOrderedIds(); keep the highlight in range so it
        // doesn't silently point at the ticket that shifted up (mirrors the s/d handlers).
        paint();
        const count = dashboard.getOrderedIds().length;
        selectedIndex = count === 0 ? -1 : Math.min(selectedIndex, count - 1);
      }
    } catch (error) {
      logger.error("remove from Gene failed:", error instanceof Error ? error.message : error);
    } finally {
      removeBusyId = null;
    }
    paint();
  };

  /**
   * Fire the selected program now (or restart it if a run is live); double-press `g`
   * within 2s confirms (mirrors armRemove). Toasts and no-ops on a non-program row.
   */
  const armFireProgram = (): void => {
    const ids = dashboard.getOrderedIds();
    if (selectedIndex < 0 || selectedIndex >= ids.length) {
      return;
    }
    const id = ids[selectedIndex];
    // Look the row up in the SAME merged set the dashboard renders (live agents +
    // history seed), since getOrderedIds() is built from that — snapshot.agents alone
    // would miss a program row reconstructed from the log before the first scan.
    const agent = mergeAgents(snapshot.agents, historySeed).find(a => a.id === id);
    if (!agent || !agent.isProgram) {
      showToast(`${id} is not a program`, palette.warn);
      return;
    }
    const running = agent.status === "running" || agent.status === "queued" || agent.status === "limited";
    const now = Date.now();
    if (fireArmedId === id && now - fireArmedAt <= 2000) {
      fireArmedId = null;
      options.fireProgram(id);
      showToast(running ? `⟳ restarting ${id}` : `⟳ firing ${id}`, palette.info);
    } else {
      fireArmedId = id;
      fireArmedAt = now;
      showToast(running ? `press g again to RESTART ${id}` : `press g again to fire ${id}`, palette.warn);
    }
  };

  /**
   * Quit, but guard against losing in-flight work: if any agent is still running,
   * the first `q` arms a confirmation (footer notice) and a second `q` within 2s
   * quits. `force` (Shift+Q) always quits immediately. With nothing running, plain
   * `q` quits straight away too.
   */
  const requestQuit = (force: boolean): void => {
    if (force || !snapshot.agents.some(a => a.status === "running")) {
      void quit();
      return;
    }
    const now = Date.now();
    if (quitArmedAt && now - quitArmedAt <= 2000) {
      quitArmedAt = 0;
      void quit();
    } else {
      quitArmedAt = now;
      paint();
    }
  };

  const quit = async (): Promise<void> => {
    if (quitting) {
      return;
    }
    quitting = true;
    if (timer) {
      clearInterval(timer);
    }
    monitor.off("change", onChange);
    setLogSink(previousSink);
    process.stderr.write = realStderrWrite;
    try {
      renderer.destroy();
    } catch {
      // best-effort terminal restore
    }
    try {
      await options.shutdown("UI");
    } catch {
      // shutdown is itself best-effort
    }
    process.exit(0);
  };

  // Mouse-drag selection → system clipboard, opencode-style. Mouse tracking is on,
  // so the terminal's own selection/⌘C can't see a drag — selecting *is* the copy.
  // The renderer emits "selection" exactly once, when the drag finishes: copy the
  // text (OSC 52 + the platform clipboard tool — see ./clipboard.ts for why both),
  // drop the highlight immediately, and confirm with the floating toast.
  renderer.on("selection", (selection: Selection) => {
    // Strip per-line trailing pad spaces — the table's fixed-width columns would
    // otherwise bloat every pasted line to the full terminal width.
    const text = selection.getSelectedText().replace(/[ \t]+$/gm, "");
    if (!text) {
      return;
    }
    renderer.clearSelection();
    void copyToClipboard(renderer, text).then(copied => {
      if (copied) {
        const lines = text.split("\n").length;
        showToast(lines > 1 ? `✓ copied ${lines} lines` : "✓ copied to clipboard", palette.good);
      } else {
        showToast("✗ copy failed — no clipboard tool", palette.bad);
      }
    });
  });

  renderer.keyInput.on("keypress", (key: KeyEvent) => {
    if (key.ctrl && key.name === "c") {
      void quit();
      return;
    }
    if (view === "detail") {
      switch (key.name) {
        case "escape":
          // Dismiss a lingering drag-selection highlight too: the renderer keeps the
          // selection (and repaints it every frame) until cleared, so forceRedraw alone
          // can't wipe it — clearSelection notifies the touched renderables to repaint
          // without the highlight. No-op when nothing is selected.
          renderer.clearSelection();
          view = "dashboard";
          forceRedraw();
          paint();
          return;
        case "q":
          requestQuit(key.shift); // Shift+Q quits immediately, even with agents running
          return;
        case "up":
        case "k":
          detail.scrollByLines(-1);
          paint();
          return;
        case "down":
        case "j":
          detail.scrollByLines(1);
          paint();
          return;
        case "pageup":
          detail.pageBy(-1);
          paint();
          return;
        case "pagedown":
          detail.pageBy(1);
          paint();
          return;
        case "home":
          detail.toTop();
          paint();
          return;
        case "end":
          detail.toBottom();
          paint();
          return;
        case "r":
          // Shift+R resets the ticket; plain r retries it (both only when idle).
          if (key.shift) {
            armReset();
          } else {
            armRetry();
          }
          paint();
          return;
        case "t":
          // `t` toggles the program's compiled trigger code in the live pane.
          detail.toggleTriggerCode();
          paint();
          return;
        case "c":
          // `c` cancels the ticket's live agent (or explains for 2s why it can't).
          armCancel();
          paint();
          return;
        case "f":
          // `F` (and lowercase f) forks the ticket's branch into the dir Gene was
          // launched from (double-press to confirm); the outcome shows as a toast.
          armFork();
          paint();
          return;
        default:
          return;
      }
    }
    switch (key.name) {
      case "q":
        requestQuit(key.shift); // Shift+Q quits immediately, even with agents running
        return;
      case "up":
      case "k":
        moveSelection(-1);
        paint();
        return;
      case "down":
      case "j":
        moveSelection(1);
        paint();
        return;
      case "return":
      case "right":
        openDetail();
        paint();
        return;
      case "s": {
        // Cycle the sort, keeping the same ticket selected across the re-order.
        const ids = dashboard.getOrderedIds();
        const selId = selectedIndex >= 0 && selectedIndex < ids.length ? ids[selectedIndex] : null;
        sortMode = nextSortMode(sortMode);
        paint(); // re-sorts the table and refreshes getOrderedIds()
        if (selId) {
          selectedIndex = dashboard.getOrderedIds().indexOf(selId);
        }
        paint();
        return;
      }
      case "d": {
        // Hiding Done needs a configured Done state to match rows against; with none,
        // the footer hides the toggle, so the key is a no-op too (rather than flipping
        // an invisible flag that filters nothing).
        if (!snapshot.daemon.doneState) {
          return;
        }
        // Toggle finished tickets, keeping the same ticket selected if it survives the filter.
        const ids = dashboard.getOrderedIds();
        const selId = selectedIndex >= 0 && selectedIndex < ids.length ? ids[selectedIndex] : null;
        hideDone = !hideDone;
        paint(); // re-filters the table and refreshes getOrderedIds()
        selectedIndex = selId ? dashboard.getOrderedIds().indexOf(selId) : -1;
        paint();
        return;
      }
      case "g":
        // Fire (or restart) the selected program now; double-press within 2s confirms.
        // No-op with a toast on a non-program row.
        armFireProgram();
        paint();
        return;
      case "p":
        if (key.shift) {
          // Shift+P toggles the ⟳ programs-only filter, keeping the same ticket selected
          // if it survives the filter (mirrors the s/d handlers).
          const ids = dashboard.getOrderedIds();
          const selId = selectedIndex >= 0 && selectedIndex < ids.length ? ids[selectedIndex] : null;
          onlyPrograms = !onlyPrograms;
          paint(); // re-filters the table and refreshes getOrderedIds()
          selectedIndex = selId ? dashboard.getOrderedIds().indexOf(selId) : -1;
          paint();
          return;
        }
        // Toggle the scan loop's pause: paused stops new tracker polling (in-flight
        // agents keep running); the monitor "change" it fires repaints the badge/footer.
        options.setPaused(!snapshot.daemon.paused);
        return;
      case "r":
        if (key.shift) {
          // Shift+R removes the selected ticket from Gene (double-press to confirm).
          armRemove();
          paint();
          return;
        }
        options.setPaused(false); // refresh also resumes if paused
        options.requestScan(); // wake the poll loop so the next scan starts now
        void reseed();
        return;
      case "escape":
        // Drop a lingering drag-selection highlight (from copy-to-clipboard): the
        // renderer holds the selection and repaints it every frame until cleared, so
        // forceRedraw — which only clears the back buffer — can't wipe it. clearSelection
        // tells the touched renderables to repaint without the highlight; no-op if none.
        renderer.clearSelection();
        // Also drop the table-row selection and force a clean redraw. paint() alone is
        // incremental, so it can't wipe artifacts left by a resize or a stray write —
        // forceRedraw() clears the back buffer first.
        selectedIndex = -1;
        forceRedraw();
        paint();
        return;
      default:
        return;
    }
  });

  renderer.on("resize", () => paint());
  process.on("SIGINT", () => void quit());
  process.on("SIGTERM", () => void quit());

  // Animation tick: advance the spinner + countdown and repaint a few times a second.
  timer = setInterval(() => {
    frame = (frame + 1) & 0xffff;
    paint();
  }, 120);

  await reseed();
  paint();

  // Close any runs orphaned by a previous shutdown, then reseed so their rows show
  // as `interrupted` rather than the stale `agent-start` the first seed captured.
  // Non-blocking: a cold DB must not hold up the first frame (reconcile itself never
  // throws), and the reseed lands as soon as the closing events are written.
  void options.reconcile().then(reseed);

  // Run the daemon loop in this process; it resolves only when the daemon stops.
  try {
    await options.runForever();
  } catch (error) {
    logger.error("daemon loop exited:", error instanceof Error ? error.message : error);
  }
};
