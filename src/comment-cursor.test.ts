import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Point the embedded store at a throwaway dir BEFORE db.ts is imported.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gene-comment-cursor-"));
process.env.GENE_DB_DIR = path.join(dir, "pgdata");
delete process.env.GENE_DATABASE_URL;
const { closeDb, readCommentCursor, writeCommentCursor } = await import("./db.ts");

after(async () => {
  await closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the comment cursor round-trips, is overwritten, and is per tracker", async () => {
  assert.equal(await readCommentCursor("linear", "APP-1"), undefined);
  await writeCommentCursor("linear", "APP-1", { seenAt: "", lateFollowUps: 0 });
  await writeCommentCursor("linear", "APP-1", { seenAt: "2026-01-01T10:00:00.000Z", lateFollowUps: 2 });
  assert.deepEqual(await readCommentCursor("linear", "APP-1"), { seenAt: "2026-01-01T10:00:00.000Z", lateFollowUps: 2 });
  assert.equal(await readCommentCursor("trello", "APP-1"), undefined);
});
