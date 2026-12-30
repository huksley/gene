/**
 * GitHub forge implementation, driven by the `gh` CLI (+ git). Present mainly to
 * prove the Forge abstraction is genuinely pluggable; GitLab is the default.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import logger from "../logger.ts";
import { env } from "../config.ts";
import { run, runStreaming } from "../exec.ts";
import { detectDefaultBranch, fetch } from "../git.ts";
import { hasRepoRole, isAllowlisted, isPublicRepo } from "./trust.ts";
import type { RepoTarget } from "../repos.ts";
import type {
  ChangeRequestContext,
  ChangeRequestReview,
  CiStatus,
  Forge,
  ReviewComment
} from "./index.ts";

const GH_FAILED = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "STARTUP_FAILURE",
  "ACTION_REQUIRED",
  "ERROR"
]);

/**
 * Collapse a PR's statusCheckRollup (a mix of CheckRun and StatusContext nodes)
 * into one verdict. Running wins over failed (wait for everything to settle
 * before acting); failed wins over success.
 */
const mapRollup = (rollup: any[]): ChangeRequestReview["ci"] => {
  if (!Array.isArray(rollup) || rollup.length === 0) {
    return { status: "none" };
  }
  let running = 0;
  let failed = 0;
  let failedName: string | undefined;
  let failedUrl: string | undefined;
  for (const c of rollup) {
    const status: string | undefined = c.status; // CheckRun: QUEUED/IN_PROGRESS/COMPLETED
    const state: string | undefined = c.state; // StatusContext: PENDING/SUCCESS/ERROR/FAILURE
    if (status === "QUEUED" || status === "IN_PROGRESS" || state === "PENDING" || state === "EXPECTED") {
      running += 1;
      continue;
    }
    const verdict = String(c.conclusion ?? state ?? "").toUpperCase();
    if (GH_FAILED.has(verdict)) {
      failed += 1;
      failedName ??= c.name ?? c.context;
      failedUrl ??= c.detailsUrl ?? c.targetUrl;
    }
  }
  if (running > 0) return { status: "running" };
  if (failed > 0) {
    return {
      status: "failed",
      url: failedUrl,
      detail: failedName ? `${failed} failing check(s), e.g. ${failedName}` : `${failed} failing check(s)`
    };
  }
  return { status: "success" };
};

const mapPrState = (state: string | undefined): ChangeRequestReview["state"] => {
  const s = String(state ?? "").toUpperCase();
  return s === "OPEN" ? "open" : s === "MERGED" ? "merged" : "closed";
};

export class GithubForge implements Forge {
  readonly name = "github";
  readonly changeRequestTerm = "pull request";

  cloneUrl(repo: RepoTarget): string {
    return `https://${repo.host}/${repo.repoPath}.git`;
  }

  async ensureClone(repo: RepoTarget, dest: string): Promise<void> {
    if (existsSync(path.join(dest, ".git"))) {
      logger.info(`[github] clone exists at ${dest} — fetching`);
      await fetch(dest);
      return;
    }
    logger.info(`[github] cloning ${repo.repoPath} from ${repo.host} -> ${dest}`);
    // gh defaults to github.com; point it at an enterprise host when needed.
    const env = { ...process.env };
    if (repo.host !== "github.com") {
      env.GH_HOST = repo.host;
    }
    const code = await runStreaming(
      "gh",
      ["repo", "clone", repo.repoPath, dest],
      line => logger.info(`[github] ${line}`),
      { env }
    );
    if (code !== 0) {
      throw new Error(`gh repo clone ${repo.repoPath} failed (exit ${code}). Run \`gh auth login\` first.`);
    }
  }

  detectDefaultBranch(localPath: string): Promise<string> {
    return detectDefaultBranch(localPath);
  }

  allowedTools(): string[] {
    return ["Bash(gh *)"];
  }

  promptSnippet(ctx: ChangeRequestContext): string {
    const draft = env.DRAFT_CHANGE_REQUEST;
    return [
      `Open a **GitHub pull request**${draft ? " as a **draft**" : ""} with the \`gh\` CLI from inside the worktree:`,
      "",
      "```bash",
      `git push -u origin "${ctx.branch}"`,
      "gh pr create \\",
      ...(draft ? ["  --draft \\"] : []),
      `  --base "${ctx.baseBranch}" \\`,
      `  --head "${ctx.branch}" \\`,
      '  --title "<concise, imperative title>" \\',
      '  --body "$(cat <<\'EOF\'',
      "<what changed and why>",
      "",
      `Linear: ${ctx.issueUrl}`,
      "EOF",
      '  )"',
      "```",
      "",
      `- The branch \`${ctx.branch}\` matches the Linear issue's branch name, so the PR auto-links to ${ctx.issueId}. Also keep the \`Linear: ${ctx.issueUrl}\` line in the body.`,
      ...(draft
        ? [
            "- Opened as a **draft** on purpose — a human reviews it, marks it ready (`gh pr ready`), and merges. Do NOT mark it ready yourself."
          ]
        : []),
      "- **Never merge the PR** — a human reviews and merges. Do not push to the default branch."
    ].join("\n");
  }

  async closeChangeRequestForBranch(localPath: string, branch: string): Promise<void> {
    await run("gh", ["pr", "close", branch], { cwd: localPath });
  }

  private ghEnv(repo: RepoTarget): NodeJS.ProcessEnv {
    const e: NodeJS.ProcessEnv = { ...process.env };
    if (repo.host !== "github.com") {
      e.GH_HOST = repo.host;
    }
    return e;
  }

  /** `gh pr view <n> --json …` → parsed object, or null on failure. */
  private async view(repo: RepoTarget, number: string): Promise<any> {
    const res = await run(
      "gh",
      [
        "pr",
        "view",
        String(number),
        "-R",
        repo.repoPath,
        "--json",
        "number,url,state,isDraft,headRefName,baseRefName,headRefOid,statusCheckRollup,comments,reviews"
      ],
      { env: this.ghEnv(repo) }
    );
    if (res.code !== 0) {
      return null;
    }
    try {
      return JSON.parse(res.stdout);
    } catch {
      return null;
    }
  }

  /**
   * Line-level pull-request review comments (the `Files changed` thread comments).
   * `gh pr view` omits these entirely — only `repos/{repo}/pulls/{n}/comments`
   * returns them — so a review submitted as inline comments with no summary body
   * would otherwise be invisible to the watchdog. Each is prefixed with its
   * `path:line` so the flattened prompt tells the agent where it applies.
   * Best-effort: a failed/garbled call yields no inline comments, never throws.
   */
  private async reviewComments(repo: RepoTarget, number: string): Promise<ReviewComment[]> {
    const marker = env.AGENT_MARKER;
    const res = await run(
      "gh",
      ["api", "--paginate", `repos/${repo.repoPath}/pulls/${number}/comments`],
      { env: this.ghEnv(repo) }
    );
    if (res.code !== 0) {
      return [];
    }
    let raw: any;
    try {
      raw = JSON.parse(res.stdout);
    } catch {
      return [];
    }
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw.map((c: any): ReviewComment => {
      const body = String(c.body ?? "");
      const lineNo = c.line ?? c.original_line;
      const where = c.path ? `${c.path}${lineNo != null ? `:${lineNo}` : ""}` : "";
      return {
        id: String(c.id ?? c.url ?? ""),
        author: c.user?.login ?? "?",
        body: where ? `[${where}] ${body}` : body,
        createdAt: String(c.created_at ?? ""),
        isAgent: body.includes(marker),
        isTrusted: hasRepoRole(c.author_association) || isAllowlisted(String(c.user?.login ?? ""))
      };
    });
  }

  /**
   * Turn a `gh pr view` object into a ChangeRequestReview. `inline` carries the
   * line-level review comments (fetched separately via {@link reviewComments}) —
   * `gh pr view` doesn't expose them, yet a review left purely as inline code
   * comments (an empty-bodied COMMENTED review) is exactly what the watchdog must
   * act on, so they're merged into `comments` alongside the timeline + review bodies.
   */
  private buildReview(v: any, inline: ReviewComment[] = []): ChangeRequestReview {
    const marker = env.AGENT_MARKER;
    const toComment = (id: string, author: string, body: string, createdAt: string, association: unknown): ReviewComment => ({
      id,
      author,
      body,
      createdAt,
      isAgent: body.includes(marker),
      isTrusted: hasRepoRole(association) || isAllowlisted(author)
    });
    const fromComments: ReviewComment[] = (v.comments ?? []).map((c: any) =>
      toComment(String(c.id ?? c.url ?? ""), c.author?.login ?? "?", String(c.body ?? ""), String(c.createdAt ?? ""), c.authorAssociation)
    );
    const fromReviews: ReviewComment[] = (v.reviews ?? [])
      .filter((r: any) => String(r.body ?? "").trim().length > 0)
      .map((r: any) =>
        toComment(
          String(r.id ?? `${r.author?.login}-${r.submittedAt}`),
          r.author?.login ?? "?",
          String(r.body ?? ""),
          String(r.submittedAt ?? ""),
          r.authorAssociation
        )
      );
    const comments = [...fromComments, ...fromReviews, ...inline]
      .filter(c => c.createdAt)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    return {
      iid: String(v.number ?? ""),
      url: String(v.url ?? ""),
      state: mapPrState(v.state),
      isDraft: Boolean(v.isDraft ?? false),
      sourceBranch: String(v.headRefName ?? ""),
      targetBranch: String(v.baseRefName ?? ""),
      headSha: String(v.headRefOid ?? ""),
      ci: mapRollup(v.statusCheckRollup ?? []),
      comments
    };
  }

  /** Off a public repo, being able to comment is itself the permission: trust every author. */
  private async withTrust(repo: RepoTarget, review: ChangeRequestReview): Promise<ChangeRequestReview> {
    if (review.comments.every(c => c.isTrusted || c.isAgent)) {
      return review;
    }
    const isPublic = await isPublicRepo(`${repo.host}/${repo.repoPath}`, async () => {
      const res = await run("gh", ["api", `repos/${repo.repoPath}`], { env: this.ghEnv(repo) });
      try {
        return res.code === 0 ? JSON.parse(res.stdout).visibility : undefined;
      } catch {
        return undefined;
      }
    });
    return isPublic ? review : { ...review, comments: review.comments.map(c => ({ ...c, isTrusted: true })) };
  }

  async getReviewStatus(repo: RepoTarget, branch: string): Promise<ChangeRequestReview | null> {
    const listRes = await run(
      "gh",
      ["pr", "list", "-R", repo.repoPath, "--head", branch, "--state", "open", "--json", "number,isCrossRepository", "--limit", "20"],
      { env: this.ghEnv(repo) }
    );
    if (listRes.code !== 0) {
      return null;
    }
    let prs: any;
    try {
      prs = JSON.parse(listRes.stdout);
    } catch {
      return null;
    }
    // `--head` matches on the branch name alone, so a fork can offer the same one.
    const pr: any = Array.isArray(prs) ? prs.find((p: any) => !p.isCrossRepository) : undefined;
    if (!pr) {
      return null;
    }
    const v = await this.view(repo, String(pr.number));
    if (!v) {
      return null;
    }
    return this.withTrust(repo, this.buildReview(v, await this.reviewComments(repo, String(pr.number))));
  }

  async getReviewByIid(repo: RepoTarget, iid: string): Promise<ChangeRequestReview | null> {
    const v = await this.view(repo, iid);
    if (!v || v.number === undefined) {
      return null;
    }
    return this.withTrust(repo, this.buildReview(v, await this.reviewComments(repo, String(v.number))));
  }

  async markDraft(repo: RepoTarget, iid: string): Promise<boolean> {
    // `gh pr ready --undo` is the un-ready direction; GitHub rejects it for repos on
    // a plan without draft PRs and for PRs already in a merge queue.
    const res = await run("gh", ["pr", "ready", String(iid), "-R", repo.repoPath, "--undo"], {
      env: this.ghEnv(repo)
    });
    if (res.code !== 0) {
      logger.warn(`[github] gh pr ready --undo #${iid} failed: ${(res.stderr || res.stdout).trim().slice(0, 300)}`);
      return false;
    }
    return true;
  }
}
