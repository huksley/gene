import { test } from "node:test";
import assert from "node:assert/strict";
import { decideAction, findMissingSections, MAX_LATE_FOLLOW_UPS } from "./decide.ts";
import type { Comment, Issue } from "./tracker/index.ts";

const PROGRAM_SECTIONS = ["## Trigger", "## Workflow", "## Acceptance criteria"];

test("findMissingSections: all program sections present and non-empty → none missing", () => {
  const desc = [
    "## Trigger",
    "Manual fire.",
    "## Workflow",
    "Do the thing.",
    "## Acceptance criteria",
    "It is done."
  ].join("\n");
  assert.deepEqual(findMissingSections(desc, PROGRAM_SECTIONS), []);
});

test("findMissingSections: a missing heading is reported", () => {
  const desc = "## Trigger\nx\n## Acceptance criteria\ny";
  assert.deepEqual(findMissingSections(desc, PROGRAM_SECTIONS), ["## Workflow"]);
});

test("findMissingSections: a present-but-empty section is reported", () => {
  const desc = "## Trigger\nx\n## Workflow\n\n## Acceptance criteria\ny";
  assert.deepEqual(findMissingSections(desc, PROGRAM_SECTIONS), ["## Workflow"]);
});

test("findMissingSections: empty description reports all", () => {
  assert.deepEqual(findMissingSections("", PROGRAM_SECTIONS), PROGRAM_SECTIONS);
});

test("findMissingSections: a ### subheading of the same name above the section doesn't hide its body", () => {
  const desc = "## Run notes\n\n### Trigger\n\n## Trigger\nDaily.\n\n## Workflow\nReview.\n\n## Acceptance criteria\nA report.";
  assert.deepEqual(findMissingSections(desc, ["## Trigger", "## Workflow", "## Acceptance criteria"]), []);
});

const at = (minute: number): string => `2026-01-01T10:${String(minute).padStart(2, "0")}:00.000Z`;
const user = (minute: number, body = "use Postgres"): Comment => ({ id: `u${minute}`, body, createdAt: at(minute), authorName: "Ann", isAgent: false });
const gene = (minute: number): Comment => ({ id: `g${minute}`, body: "update #gene-ai", createdAt: at(minute), authorName: "Ann", isAgent: true });
const inState = (stateName: string): Issue => ({ identifier: "APP-1", stateName, description: "" }) as Issue;

test("decideAction: a comment posted during a run is acted on after Gene's closing comment", () => {
  const comments = [gene(0), user(5), gene(10)];
  const cursor = { seenAt: at(0), lateFollowUps: 0 };
  for (const [state, kind] of [["In Progress", "feedback"], ["In Review", "feedback"], ["Blocked", "resume"]] as const) {
    assert.deepEqual(decideAction(inState(state), comments, cursor), { kind, latestUserCommentId: "u5", late: true }, state);
  }
});

test("decideAction: a comment the last run was given is not acted on again", () => {
  const cursor = { seenAt: at(5), lateFollowUps: 0 };
  assert.equal(decideAction(inState("In Progress"), [user(5), gene(6), gene(10)], cursor).kind, "nothing");
});

test("decideAction: a comment after Gene's last one is ordinary, not late", () => {
  const action = decideAction(inState("Blocked"), [gene(0), user(5)], { seenAt: at(0), lateFollowUps: 0 });
  assert.deepEqual(action, { kind: "resume", latestUserCommentId: "u5", late: false });
});

test("decideAction: without a cursor only comments after Gene's last one count", () => {
  assert.equal(decideAction(inState("Blocked"), [gene(0), user(5), gene(10)]).kind, "nothing");
  assert.equal(decideAction(inState("Blocked"), [gene(0), user(5)]).kind, "resume");
});

test("decideAction: late follow-ups stop at the limit, and a fresh reply still gets through", () => {
  const cursor = { seenAt: at(0), lateFollowUps: MAX_LATE_FOLLOW_UPS };
  assert.equal(decideAction(inState("In Progress"), [gene(0), user(5), gene(10)], cursor).kind, "nothing");
  assert.equal(decideAction(inState("In Progress"), [gene(0), user(5), gene(10), user(11)], cursor).kind, "feedback");
});
