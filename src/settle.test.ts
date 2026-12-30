import { test } from "node:test";
import assert from "node:assert/strict";
import { settleFinishedRun, type SettleDeps } from "./settle.ts";

const setup = (over: Partial<SettleDeps> = {}) => {
  const calls: string[] = [];
  const deps: SettleDeps = {
    states: { active: "In Progress", blocked: "Blocked", review: "In Review" },
    currentState: async () => "In Progress",
    openChangeRequestUrl: async () => undefined,
    comment: async body => void calls.push(`comment ${body}`),
    move: async state => void calls.push(`move ${state}`),
    ...over
  };
  return { deps, calls };
};

test("a finished run with an open change request goes to review, without a comment", async () => {
  const { deps, calls } = setup({ openChangeRequestUrl: async () => "https://x/pull/1" });
  assert.deepEqual(await settleFinishedRun(deps), { to: "In Review", why: "https://x/pull/1 is open" });
  assert.deepEqual(calls, ["move In Review"]);
});

test("a finished run with nothing to show is blocked with a comment", async () => {
  const { deps, calls } = setup();
  assert.equal((await settleFinishedRun(deps))?.to, "Blocked");
  assert.equal(calls.length, 2);
  assert.match(calls[0]!, /^comment .*reply here/is);
  assert.equal(calls[1], "move Blocked");
});

test("a ticket the agent (or a human) already moved is left alone", async () => {
  for (const state of ["In Review", "Blocked", "Done", undefined]) {
    const { deps, calls } = setup({ currentState: async () => state });
    assert.equal(await settleFinishedRun(deps), undefined);
    assert.deepEqual(calls, []);
  }
});
