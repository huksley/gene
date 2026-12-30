import { test } from "node:test";
import assert from "node:assert/strict";
import { processEach, summarizeFailures } from "./scan.ts";

test("processEach: one failing ticket doesn't stop the ones after it", async () => {
  const seen: string[] = [];
  const failures: string[] = [];
  const acted = await processEach(
    [{ identifier: "A-1" }, { identifier: "A-2" }, { identifier: "A-3" }],
    async item => {
      seen.push(item.identifier);
      if (item.identifier === "A-1") throw new Error("comments 502");
      return item.identifier === "A-2";
    },
    (item, message) => failures.push(`${item.identifier}: ${message}`)
  );
  assert.deepEqual(seen, ["A-1", "A-2", "A-3"]);
  assert.deepEqual(failures, ["A-1: comments 502"]);
  assert.equal(acted, 1, "a failed ticket doesn't count as ongoing work");
});

test("summarizeFailures names the first failure and counts the rest", () => {
  assert.equal(summarizeFailures([]), undefined);
  assert.equal(summarizeFailures(["A-1: 502"]), "A-1: 502");
  assert.equal(summarizeFailures(["A-1: 502", "A-2: 502", "A-3: 502"]), "A-1: 502 (and 2 more)");
});
