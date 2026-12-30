import { test } from "node:test";
import assert from "node:assert/strict";
import { requestRetry, takeRetryRequest } from "./retry-request.ts";

test("takeRetryRequest consumes a queued retry exactly once (case-insensitive)", () => {
  requestRetry("CLOUD-1");
  requestRetry("cloud-1");
  assert.equal(takeRetryRequest("Cloud-1"), "operator");
  assert.equal(takeRetryRequest("CLOUD-1"), undefined);
});

test("takeRetryRequest is undefined for a ticket with no request", () => {
  assert.equal(takeRetryRequest("CLOUD-2"), undefined);
});

test("an operator's retry wins over a startup resume, whichever came first", () => {
  requestRetry("CLOUD-3", "resume");
  requestRetry("CLOUD-3");
  requestRetry("CLOUD-3", "resume");
  assert.equal(takeRetryRequest("CLOUD-3"), "operator");
  requestRetry("CLOUD-3", "resume");
  assert.equal(takeRetryRequest("CLOUD-3"), "resume");
});
