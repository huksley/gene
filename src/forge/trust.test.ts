import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RepoTarget } from "../repos.ts";

process.env.GENE_TRUSTED_COMMENTERS = "coderabbitai, Friend";
const { GithubForge } = await import("./github.ts");
const { GitlabForge } = await import("./gitlab.ts");

// Stand-in `gh` / `glab` on PATH that answer from fixture files keyed by a request substring.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gene-trust-"));
const realPath = process.env.PATH;
process.env.PATH = `${dir}:${realPath}`;
after(() => {
  process.env.PATH = realPath;
  fs.rmSync(dir, { recursive: true, force: true });
});
const stub = (cli: string, answers: Record<string, unknown>): void => {
  const cases = Object.entries(answers).map(([match, value], i) => {
    fs.writeFileSync(path.join(dir, `${cli}-${i}.json`), JSON.stringify(value));
    return `  *"${match}"*) cat "${dir}/${cli}-${i}.json";;`;
  });
  fs.writeFileSync(path.join(dir, cli), `#!/bin/sh\ncase "$*" in\n${cases.join("\n")}\n  *) exit 1;;\nesac\n`, { mode: 0o755 });
};
const repo = (forge: "github" | "gitlab", repoPath: string) => ({ forge, host: `${forge}.com`, repoPath }) as RepoTarget;
const trustedOf = (review: { comments: { author: string; isTrusted: boolean }[] } | null) =>
  review!.comments.filter(c => c.isTrusted).map(c => c.author).sort();

const pr = {
  number: 1, url: "u", state: "OPEN", headRefName: "b", baseRefName: "main", headRefOid: "s", statusCheckRollup: [],
  comments: [
    { id: "1", author: { login: "owner" }, authorAssociation: "OWNER", body: "x", createdAt: "2026-01-01" },
    { id: "2", author: { login: "stranger" }, authorAssociation: "NONE", body: "x", createdAt: "2026-01-02" },
    { id: "3", author: { login: "friend" }, authorAssociation: "CONTRIBUTOR", body: "x", createdAt: "2026-01-03" }
  ],
  reviews: [{ id: "4", author: { login: "drive-by" }, authorAssociation: "CONTRIBUTOR", body: "x", submittedAt: "2026-01-04" }]
};
const inline = [
  { id: 5, user: { login: "coderabbitai[bot]" }, author_association: "NONE", body: "x", created_at: "2026-01-05" },
  { id: 6, user: { login: "member" }, author_association: "MEMBER", body: "x", created_at: "2026-01-06" }
];

test("github: on a public repo only members, collaborators and the allowlist are trusted", async () => {
  stub("gh", { "pr view": pr, "/comments": inline, "repos/acme/pub": { visibility: "public" } });
  assert.deepEqual(trustedOf(await new GithubForge().getReviewByIid(repo("github", "acme/pub"), "1")), ["coderabbitai[bot]", "friend", "member", "owner"]);
});

test("github: on a private repo everyone who can comment is trusted", async () => {
  stub("gh", { "pr view": pr, "/comments": inline, "repos/acme/priv": { visibility: "private" } });
  assert.equal(trustedOf(await new GithubForge().getReviewByIid(repo("github", "acme/priv"), "1")).length, 6);
});

test("github: an unreadable visibility is treated as public", async () => {
  stub("gh", { "pr view": pr, "/comments": inline });
  assert.equal(trustedOf(await new GithubForge().getReviewByIid(repo("github", "acme/unknown"), "1")).includes("stranger"), false);
});

test("github: a fork's pull request on the same branch name is not the issue's", async () => {
  stub("gh", { "pr list": [{ number: 1, isCrossRepository: true }], "pr view": pr, "/comments": [] });
  assert.equal(await new GithubForge().getReviewStatus(repo("github", "acme/fork"), "b"), null);
});

const mr = { iid: 1, web_url: "u", state: "opened", source_branch: "b", target_branch: "main", sha: "s", head_pipeline: { status: "success" }, source_project_id: 7, target_project_id: 7 };
const note = (id: number, username: string) => ({ id, author: { id, username }, body: "x", created_at: `2026-01-0${id}`, system: false });

test("gitlab: on a public project only members with Reporter access or more are trusted", async () => {
  stub("glab", {
    "/notes": [note(1, "dev"), note(2, "stranger"), note(3, "guest"), note(4, "friend")],
    "merge_requests/1": mr, "members/all/1": { access_level: 30 }, "members/all/3": { access_level: 10 },
    "projects/acme%2Fpub": { visibility: "public" }
  });
  assert.deepEqual(trustedOf(await new GitlabForge().getReviewByIid(repo("gitlab", "acme/pub"), "1")), ["dev", "friend"]);
});

test("gitlab: a private project trusts everyone who can comment", async () => {
  stub("glab", { "/notes": [note(2, "stranger")], "merge_requests/1": mr, "projects/acme%2Fpriv": { visibility: "private" } });
  assert.deepEqual(trustedOf(await new GitlabForge().getReviewByIid(repo("gitlab", "acme/priv"), "1")), ["stranger"]);
});

test("gitlab: a fork's merge request on the same branch name is not the issue's", async () => {
  stub("glab", { "source_branch=b": [{ ...mr, source_project_id: 99 }], "/notes": [], "projects/acme%2Ffork": { visibility: "public" } });
  assert.equal(await new GitlabForge().getReviewStatus(repo("gitlab", "acme/fork"), "b"), null);
});
