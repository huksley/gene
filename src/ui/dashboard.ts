/**
 * The main dashboard screen: a live table of running/recent tickets (full-line
 * selection, tracker-initial prefix, spinner) plus a tail of the daemon log. The
 * status block above it lives in {@link ./header.ts} — the controller mounts that
 * once so it persists when you open a ticket — so this module owns only the table
 * and log.
 *
 * It exposes a small imperative surface to {@link ./app.ts}: {@link Dashboard.render}
 * (called on every state change and animation tick), {@link Dashboard.appendLog},
 * and {@link Dashboard.getOrderedIds} (so the controller can move the selection from
 * one row to the next). It is the only place — together with
 * detail.ts and header.ts — that imports @opentui/core, so the daemon core never
 * touches FFI.
 */

import {
  BoxRenderable,
  ScrollBoxRenderable,
  TextRenderable,
  bold,
  dim,
  fg,
  t,
  type CliRenderer,
  type StyledText
} from "@opentui/core";

import type { AgentState, AgentStatus, MonitorSnapshot } from "../monitor.ts";
import { formatRecord, type LogRecord } from "../logger.ts";
import { fit, humanDuration, stripAnsi, truncate } from "./format.ts";
import { palette, spinner, statusColor, statusGlyph, PROGRAM_GLYPH, TRIGGER_GLYPH } from "./theme.ts";

/** Fixed table column widths (characters). The EVENT column flexes to fill the rest. */
const COL = { tracker: 1, id: 10, state: 11, glyph: 1, stage: 16, pid: 7, age: 8, tools: 5 } as const;

/** Columns + the single-space separators between them, up to (not including) EVENT. */
const FIXED_WIDTH =
  COL.tracker + 1 + COL.id + 1 + COL.state + 1 + COL.glyph + 1 + COL.stage + 1 + COL.pid + 1 + COL.age + 1 + COL.tools + 1;

/** The dim column-label row, built from the same widths so it aligns with the data rows. */
const TABLE_HEADER = [
  fit("", COL.tracker),
  fit("ID", COL.id),
  fit("STATE", COL.state),
  fit("", COL.glyph),
  fit("STAGE", COL.stage),
  fit("PID", COL.pid),
  fit("AGE", COL.age),
  fit("TOOLS", COL.tools),
  "EVENT"
].join(" ");

/** Max log lines kept in the bottom pane (oldest dropped past this). */
const MAX_LOG_LINES = 400;

/**
 * How the ticket table is ordered, cycled by `s`:
 *  - `status` — running (oldest first) → queued → finished (most-recent first); the default.
 *  - `age`    — longest-running / oldest first, regardless of status.
 *  - `id`     — by ticket identifier (e.g. CLOUD-1094), alphabetical.
 */
export type SortMode = "status" | "age" | "id";

/** Short label shown in the footer for the active sort. */
export const sortLabel = (mode: SortMode): string =>
  mode === "status" ? "status" : mode === "age" ? "age" : "id";

/** Next sort in the cycle, driven by the `s` key. */
export const nextSortMode = (mode: SortMode): SortMode =>
  mode === "status" ? "age" : mode === "age" ? "id" : "status";

/** Options the controller passes into {@link Dashboard.render} each frame. */
export interface RenderOptions {
  /** The highlighted ticket, or null when none is (the initial state). */
  selectedId: string | null;
  /** Monotonic animation frame, advanced by the controller's timer (drives the spinner). */
  frame: number;
  /** Current epoch ms (passed in so age/uptime/countdown share one clock per frame). */
  now: number;
  /** Active sort order for the table. */
  sort: SortMode;
  /** When true, tickets in the tracker's Done state are hidden from the table. Shown by default. */
  hideDone?: boolean;
  /** When true, only recurring program rows are shown (the ⟳ programs filter). Off by default. */
  onlyPrograms?: boolean;
  /** Optional one-line notice shown in the footer instead of the key hints (e.g. cancel confirm). */
  notice?: string;
}

/**
 * Narrow the table to program rows when the ⟳ filter is on; otherwise pass every
 * row through. Pure so the controller can toggle it and the test can assert it
 * without a renderer.
 */
export const filterAgents = (agents: AgentState[], opts: { onlyPrograms: boolean }): AgentState[] =>
  opts.onlyPrograms ? agents.filter(a => a.isProgram) : agents;

/** A status's sort bucket: running first, then queued / usage-limited, then everything terminal. */
const statusRank = (status: AgentStatus): number =>
  status === "running" ? 0 : status === "queued" || status === "limited" ? 1 : 2;

/** Run age in ms: explicit duration if known, else finished span, else live elapsed. */
const ageMsOf = (a: AgentState, now: number): number => {
  if (a.durationMs != null) {
    return a.durationMs;
  }
  if (a.finishedAt != null && a.startedAt != null) {
    return a.finishedAt - a.startedAt;
  }
  if (a.startedAt != null) {
    return now - a.startedAt;
  }
  return 0;
};

/** Order rows per {@link SortMode}. `status` is the default bucketed order. */
const sortAgents = (agents: AgentState[], mode: SortMode, now: number): AgentState[] => {
  if (mode === "id") {
    return [...agents].sort((a, b) => a.id.localeCompare(b.id));
  }
  if (mode === "age") {
    return [...agents].sort((a, b) => ageMsOf(b, now) - ageMsOf(a, now));
  }
  return [...agents].sort((a, b) => {
    const byRank = statusRank(a.status) - statusRank(b.status);
    if (byRank !== 0) {
      return byRank;
    }
    if (statusRank(a.status) === 2) {
      return (b.finishedAt ?? 0) - (a.finishedAt ?? 0);
    }
    return (a.startedAt ?? 0) - (b.startedAt ?? 0);
  });
};

/** Build the styled, fixed-width content for one ticket row. */
const rowLine = (
  a: AgentState,
  frame: number,
  now: number,
  trackerInitial: string,
  selected: boolean,
  eventWidth: number
): StyledText => {
  const glyph = a.status === "running" ? spinner(frame) : statusGlyph(a.status);
  const pid = a.pid != null ? String(a.pid) : "—";
  const age = a.startedAt != null ? humanDuration(ageMsOf(a, now)) : "—";
  const tools = a.toolCount > 0 ? String(a.toolCount) : "—";
  const eventColor =
    a.status === "error" ? palette.bad : a.status === "running" ? palette.text : palette.muted;

  const idCell = fit(a.id, COL.id);
  const idChunk = selected ? bold(fg("#FFFFFF")(idCell)) : fg(palette.text)(idCell);

  // Programs replace the tracker-initial cell with the ⟳ glyph — ϟ when their trigger is
  // armed — accent-coloured so it reads as a recurring run (warn-coloured when the trigger
  // is failing); everything else keeps the initial.
  const lead = a.isProgram ? programLeadGlyph(a) : undefined;
  const leadCell = fit(lead ? lead.glyph : trackerInitial, COL.tracker);
  const leadChunk = lead ? fg(lead.warn ? palette.warn : palette.accent)(leadCell) : dim(leadCell);

  const state = fit(a.lifecycleState ?? "—", COL.state);
  return t`${leadChunk} ${idChunk} ${fg(palette.info)(state)} ${fg(statusColor(a.status))(fit(glyph, COL.glyph))} ${fg(palette.muted)(fit(a.stage, COL.stage))} ${fg(palette.dim)(fit(pid, COL.pid))} ${fg(palette.muted)(fit(age, COL.age))} ${fg(palette.dim)(fit(tools, COL.tools))} ${fg(eventColor)(truncate(a.lastEvent, eventWidth))}`;
};

/**
 * Lead cell for a program row: ϟ when its trigger is armed (compiled, program in the
 * trigger state), else ⟳; warn when the trigger is failing.
 */
export const programLeadGlyph = (a: AgentState): { glyph: string; warn: boolean } => {
  const t = a.trigger;
  const warn = !!t && (t.status === "uncompilable" || t.status === "invalid" || t.lastOutcome === "error");
  return { glyph: t?.status === "ok" && t.armed !== false ? TRIGGER_GLYPH : PROGRAM_GLYPH, warn };
};

/** Smallest scroll change that brings one-line row `index` inside a `height`-row viewport. */
export const scrollTopFor = (index: number, scrollTop: number, height: number): number =>
  Math.max(0, Math.min(index, Math.max(scrollTop, index - height + 1)));

/** One reusable table row: a full-width Box (for the highlight) wrapping one Text. */
class Row {
  readonly box: BoxRenderable;
  private label: TextRenderable;

  constructor(renderer: CliRenderer, index: number) {
    // Selectable (the Text default): a mouse drag can only *start* on a selectable
    // renderable, so opting rows out made the whole table a dead zone for the
    // drag-to-copy gesture (app.ts's "selection" handler).
    this.label = new TextRenderable(renderer, { id: `gene-row-${index}-label`, content: "" });
    this.box = new BoxRenderable(renderer, {
      id: `gene-row-${index}`,
      width: "100%",
      height: 1,
      flexDirection: "row",
      backgroundColor: palette.bg
    });
    this.box.add(this.label);
  }

  set(content: StyledText, selected: boolean): void {
    this.box.backgroundColor = selected ? palette.selection : palette.bg;
    this.label.content = content;
  }

  setVisible(visible: boolean): void {
    this.box.visible = visible;
  }
}

/** The dashboard renderable tree + its imperative update surface. */
export class Dashboard {
  /** Root container; the controller adds this to `renderer.root`. */
  readonly root: BoxRenderable;

  private renderer: CliRenderer;
  private tableHead: TextRenderable;
  private rowsBox: ScrollBoxRenderable;
  private placeholder: TextRenderable;
  private logBox: ScrollBoxRenderable;
  private footer: TextRenderable;

  private rows: Row[] = [];
  private logLines: TextRenderable[] = [];
  private orderedIds: string[] = [];
  private logSeq = 0;
  /** Selection + table height last scrolled into view; a change in either re-reveals the row. */
  private revealed = { index: -1, height: 0 };

  constructor(renderer: CliRenderer) {
    this.renderer = renderer;

    // Fills the area below the shared header (header.ts), which the controller
    // mounts above both this and the detail view; `flexGrow` so it takes the rest.
    this.root = new BoxRenderable(renderer, {
      id: "gene-dashboard",
      width: "100%",
      flexGrow: 1,
      flexDirection: "column",
      backgroundColor: palette.bg,
      paddingLeft: 1,
      paddingRight: 1
    });

    // flexShrink:0 so the flexGrow rows area can't collapse the head/footer rows.
    this.tableHead = new TextRenderable(renderer, { id: "gene-thead", content: TABLE_HEADER, fg: palette.muted, flexShrink: 0 });
    this.root.add(this.tableHead);

    this.rowsBox = new ScrollBoxRenderable(renderer, {
      id: "gene-rows",
      width: "100%",
      flexGrow: 1,
      scrollY: true,
      contentOptions: { flexDirection: "column" }
    });
    // A click would otherwise focus the box, and it would then scroll on ↑↓ itself, on
    // top of the controller moving the selection.
    this.rowsBox.focusable = false;
    this.placeholder = new TextRenderable(renderer, {
      id: "gene-empty",
      content: "  No tasks yet — waiting for the next scan…",
      fg: palette.dim
    });
    this.rowsBox.add(this.placeholder);
    this.root.add(this.rowsBox);

    this.logBox = new ScrollBoxRenderable(renderer, {
      id: "gene-log",
      width: "100%",
      height: 9,
      flexShrink: 0,
      border: ["top"],
      borderColor: palette.border,
      title: " daemon log ",
      titleColor: palette.muted,
      scrollY: true,
      stickyScroll: true,
      stickyStart: "bottom",
      contentOptions: { flexDirection: "column" }
    });
    this.root.add(this.logBox);

    this.footer = new TextRenderable(renderer, { id: "gene-footer", content: "", fg: palette.muted, flexShrink: 0 });
    this.root.add(this.footer);
  }

  /** Issue identifiers in the order rows are currently displayed. */
  getOrderedIds(): string[] {
    return this.orderedIds;
  }

  /** Update the whole dashboard from a snapshot + per-frame options. Cheap; no tree churn. */
  render(snapshot: MonitorSnapshot, options: RenderOptions): void {
    const { selectedId, frame, now, sort, hideDone, onlyPrograms, notice } = options;
    const d = snapshot.daemon;
    const width = this.renderer.width;

    // "Done" means the ticket's tracker state equals the configured Done state (the
    // STATE column), not the agent's run status — a finished run can still sit in
    // In Review. With no Done state configured there's nothing to hide.
    const afterDone =
      hideDone && d.doneState ? snapshot.agents.filter(a => a.lifecycleState !== d.doneState) : snapshot.agents;
    const visible = filterAgents(afterDone, { onlyPrograms: !!onlyPrograms });
    const sorted = sortAgents(visible, sort, now);
    this.orderedIds = sorted.map(a => a.id);
    const selectedIndex = selectedId === null ? -1 : this.orderedIds.indexOf(selectedId);
    this.placeholder.visible = sorted.length === 0;

    // 2 columns of padding, plus 1 for the table's scrollbar.
    const eventWidth = Math.max(10, width - 3 - FIXED_WIDTH);
    while (this.rows.length < sorted.length) {
      const row = new Row(this.renderer, this.rows.length);
      this.rowsBox.add(row.box);
      this.rows.push(row);
    }
    for (let i = 0; i < this.rows.length; i++) {
      if (i < sorted.length) {
        const selected = i === selectedIndex;
        this.rows[i].setVisible(true);
        this.rows[i].set(rowLine(sorted[i], frame, now, d.trackerInitial, selected, eventWidth), selected);
      } else {
        this.rows[i].setVisible(false);
      }
    }
    this.revealSelection(selectedIndex);

    // The `d` (hide-Done) toggle only appears when a Done state is configured — with
    // none, there's nothing to hide (see the filter above), so showing a dead toggle
    // would mislead. Mirrors the header's doneState-gated scan lane.
    this.footer.content = notice
      ? t`${bold(fg(palette.warn)(notice))}`
      : d.doneState
        ? t`${fg(palette.muted)("↑↓")} select  ${fg(palette.muted)("enter")} open  ${fg(palette.muted)("s")} sort:${fg(palette.text)(sortLabel(sort))}  ${fg(palette.muted)("d")} done:${fg(palette.text)(hideDone ? "hidden" : "shown")}  ${fg(palette.muted)("p")} pause:${fg(palette.text)(d.paused ? "on" : "off")}  ${fg(palette.muted)("r")} refresh  ${fg(palette.muted)("R")} remove  ${fg(palette.muted)("g")} fire  ${fg(palette.muted)("P")} prog:${fg(palette.text)(onlyPrograms ? "only" : "all")}  ${fg(palette.muted)("q")} quit`
        : t`${fg(palette.muted)("↑↓")} select  ${fg(palette.muted)("enter")} open  ${fg(palette.muted)("s")} sort:${fg(palette.text)(sortLabel(sort))}  ${fg(palette.muted)("p")} pause:${fg(palette.text)(d.paused ? "on" : "off")}  ${fg(palette.muted)("r")} refresh  ${fg(palette.muted)("R")} remove  ${fg(palette.muted)("g")} fire  ${fg(palette.muted)("P")} prog:${fg(palette.text)(onlyPrograms ? "only" : "all")}  ${fg(palette.muted)("q")} quit`;
  }

  /**
   * Scroll the table just enough to show the selected row. Only acts when the selection
   * or the table height changed, so the periodic repaint doesn't undo a mouse-wheel scroll.
   */
  private revealSelection(index: number): void {
    const height = this.rowsBox.viewport.height;
    if (index === this.revealed.index && height === this.revealed.height) {
      return;
    }
    if (index >= 0) {
      const target = scrollTopFor(index, this.rowsBox.scrollTop, height);
      this.rowsBox.scrollTop = target;
      if (this.rowsBox.scrollTop !== target) {
        return; // Clamped: rows added this frame aren't laid out yet. Retry on the next one.
      }
    }
    this.revealed = { index, height };
  }

  /** Append one log record to the bottom pane (sticky-scrolled to the tail). */
  appendLog(record: LogRecord): void {
    const line = stripAnsi(formatRecord(record));
    const color =
      record.level === "error"
        ? palette.bad
        : record.level === "warn"
          ? palette.warn
          : record.level === "debug"
            ? palette.dim
            : palette.text;
    const text = new TextRenderable(this.renderer, {
      id: `gene-log-${this.logSeq++}`,
      content: line,
      fg: color
    });
    this.logBox.add(text);
    this.logLines.push(text);
    if (this.logLines.length > MAX_LOG_LINES) {
      const old = this.logLines.shift();
      if (old) {
        this.logBox.remove(old);
        old.destroy();
      }
    }
  }
}
