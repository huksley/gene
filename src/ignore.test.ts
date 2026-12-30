import { test } from "node:test";
import assert from "node:assert/strict";
import { commentIsIgnored } from "./ignore.ts";

test("a Linear reply that merely mentions a review is not ignored", () => {
  for (const body of ["Yes, go ahead, I will review it later", "Please address the review feedback", "I reviewed this — make the button blue"]) {
    assert.equal(commentIsIgnored("linear", body), false, body);
  }
});

test("Linear's bare review status chatter is still ignored", () => {
  for (const body of ["Review", "In Review", "**In Review**\n"]) {
    assert.equal(commentIsIgnored("linear", body), true, body);
  }
});

test("a /review or !review command is ignored wherever it stands as a word", () => {
  for (const body of ["/review", "!review please", "@bot /review", "thanks\n/REVIEW"]) {
    assert.equal(commentIsIgnored("github", body), true, body);
  }
});

test("a link whose path contains /review is not a command", () => {
  for (const body of ["see https://github.com/a/b/pull/1/reviews", "open docs/review.md", "/reviewers should be Ann"]) {
    assert.equal(commentIsIgnored("github", body), false, body);
  }
});

test("Gene's own marker is ignored everywhere", () => {
  assert.equal(commentIsIgnored("trello", "Done.\n\n#gene-ai"), true);
});
