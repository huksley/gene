import { test } from "node:test";
import assert from "node:assert/strict";
import { filterAgents, programLeadGlyph, scrollTopFor } from "./dashboard.ts";
import type { AgentState } from "../monitor.ts";

const agent = (id: string, isProgram: boolean): AgentState =>
  ({
    id,
    title: id,
    stage: isProgram ? "program" : "processing",
    status: "running",
    isProgram,
    lastEvent: "",
    events: [],
    toolCount: 0
  } as AgentState);

test("filterAgents onlyPrograms keeps only program rows", () => {
  const rows = [agent("PRG-1", true), agent("ENG-2", false), agent("PRG-3", true)];
  assert.deepEqual(filterAgents(rows, { onlyPrograms: true }).map(a => a.id), ["PRG-1", "PRG-3"]);
});

test("filterAgents without the filter returns everything", () => {
  const rows = [agent("PRG-1", true), agent("ENG-2", false)];
  assert.deepEqual(filterAgents(rows, { onlyPrograms: false }).map(a => a.id), ["PRG-1", "ENG-2"]);
});

test("programLeadGlyph: ϟ for an ok trigger, ⟳ otherwise, warn on failure", () => {
  const p = agent("PRG-1", true);
  assert.deepEqual(programLeadGlyph(p), { glyph: "⟳", warn: false });
  assert.deepEqual(programLeadGlyph({ ...p, trigger: { status: "ok" } }), { glyph: "ϟ", warn: false });
  assert.deepEqual(programLeadGlyph({ ...p, trigger: { status: "ok", lastOutcome: "error" } }), { glyph: "ϟ", warn: true });
  assert.deepEqual(programLeadGlyph({ ...p, trigger: { status: "invalid" } }), { glyph: "⟳", warn: true });
  assert.deepEqual(programLeadGlyph({ ...p, trigger: { status: "compiling" } }), { glyph: "⟳", warn: false });
  assert.deepEqual(programLeadGlyph({ ...p, trigger: { status: "ok", armed: false } }), { glyph: "⟳", warn: false });
});

test("scrollTopFor keeps the selected row inside the viewport, moving as little as possible", () => {
  assert.equal(scrollTopFor(3, 0, 10), 0); // already visible
  assert.equal(scrollTopFor(10, 0, 10), 1); // one past the bottom
  assert.equal(scrollTopFor(49, 0, 10), 40); // jump to the last row
  assert.equal(scrollTopFor(45, 40, 10), 40); // moving up inside the viewport
  assert.equal(scrollTopFor(20, 40, 10), 20); // above the top
});
