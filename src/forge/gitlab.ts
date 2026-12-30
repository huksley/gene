/**
 * GitLab forge implementation, driven by the `glab` CLI (+ git). Self-managed
 * hosts are targeted by the $GITLAB_HOST env var, which glab honours.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import logger from "../logger.ts";
import { env } from "../config.ts";
import { run, runStreaming } from "../exec.ts";
import { detectDefaultBranch, fetch } from "../git.ts";
import { isAllowlisted, isPublicRepo } from "./trust.ts";
import type { RepoTarget } from "../repos.ts";
import type {
  ChangeRequestContext,
  ChangeRequestReview,
  CiStatus,
  Forge,
  ReviewComment
} from "./index.ts";

/** GitLab pipeline statuses that mean "still going" (not yet a verdict). */
const GITLAB_RUNNING = new Set([
  "created",
  "waiting_for_resource",
  "preparing",
  "pending",
  "running",
  "scheduled"
]);

/** GitLab access level: Reporter — someone the project let in, not just anyone passing by. */
const GITLAB_REPORTER = 20;

const mapPipelineStatus = (status: string | undefined): CiStatus => {
  if (status === "success") return "success";
  if (status === "failed") return "failed";
  if (status && GITLAB_RUNNING.has(status)) return "running";
  return "none"; // canceled / skipped / manual / absent
};

const mapMrState = (state: string | undefined): ChangeRequestReview["state"] =>
  state === "opened" ? "open" : state === "merged" ? "merged" : state === "locked" ? "locked" : "closed";

export class GitlabForge implements Forge {
  readonly name = "gitlab";
  readonly changeRequestTerm = "merge request";

  cloneUrl(repo: RepoTarget): string {
    return `https://${repo.host}/${repo.repoPath}.git`;
  }

  async ensureClone(repo: RepoTarget, dest: string): Promise<void> {
    if (existsSync(path.join(dest, ".git"))) {
      logger.info(`[gitlab] clone exists at ${dest} — fetching`);
      await fetch(dest);
      return;
    }
    logger.info(`[gitlab] cloning ${repo.repoPath} from ${repo.host} -> ${dest}`);
    const env = { ...process.env, GITLAB_HOST: repo.host };
    const code = await runStreaming(
      "glab",
      ["repo", "clone", repo.repoPath, dest],
      line => logger.info(`[gitlab] ${line}`),
      { env }
    );
    if (code !== 0) {
      throw new Error(
        `glab repo clone ${repo.repoPath} failed (exit ${code}). ` +
        `Run \`glab auth login --hostname ${repo.host}\` first.`
      );
    }
  }

  detectDefaultBranch(localPath: string): Promise<string> {
    return detectDefaultBranch(localPath);
  }

  allowedTools(): string[] {
    return ["Bash(glab *)"];
  }

  promptSnippet(ctx: ChangeRequestContext): string {
    const draft = env.DRAFT_CHANGE_REQUEST;
    return [
      `Open a **GitLab merge request**${draft ? " as a **draft**" : ""} with the \`glab\` CLI from inside the worktree:`,
      "",
      "```bash",
      `git push -u origin "${ctx.branch}"`,
      "glab mr create \\",
      `  --source-branch "${ctx.branch}" \\`,
      `  --target-branch "${ctx.baseBranch}" \\`,
      // GitLab has no draft flag in its create API — the `Draft:` title prefix is the
      // ONLY thing that marks an MR as a draft (glab's own --draft just prepends it).
      // Baking it into the title is more robust than a bare flag the agent might drop.
      `  --title "${draft ? "Draft: " : ""}<concise, imperative title>" \\`,
      '  --description "$(cat <<\'EOF\'',
      "<what changed and why>",
      "",
      `Linear: ${ctx.issueUrl}`,
      "EOF",
      '  )" \\',
      "  --remove-source-branch \\",
      "  --yes",
      "```",
      "",
      `- The branch \`${ctx.branch}\` matches the Linear issue's branch name, so the MR auto-links to ${ctx.issueId}. Also keep the \`Linear: ${ctx.issueUrl}\` line in the description.`,
      ...(draft
        ? [
          "- The **`Draft:` prefix on the title** is what makes this a draft — GitLab has no separate draft flag, it reads the prefix. Keep `Draft:` as the literal first word of `--title`; don't drop, translate, or reorder it.",
          "- It opens as a draft on purpose: a human reviews it, marks it ready, and merges. Do NOT mark it ready (`glab mr update --ready`) yourself."
        ]
        : []),
      "- **Never merge the MR** — a human reviews and merges. Do not push to the default branch.",
      "- `glab` auto-detects the host from the worktree's git remote; no extra config needed."
    ].join("\n");
  }

  async closeChangeRequestForBranch(localPath: string, branch: string): Promise<void> {
    await run("glab", ["mr", "close", branch], { cwd: localPath });
  }

  /** glab api hits /api/v4/<path>; returns the parsed JSON, or null on any failure. */
  private async api(repo: RepoTarget, query: string): Promise<any> {
    const res = await run("glab", ["api", query], { env: { ...process.env, GITLAB_HOST: repo.host } });
    if (res.code !== 0) {
      return null;
    }
    try {
      return JSON.parse(res.stdout);
    } catch {
      return null;
    }
  }

  /** Turn a raw MR object (from either lookup) into a ChangeRequestReview. */
  private async buildReview(repo: RepoTarget, mr: any): Promise<ChangeRequestReview> {
    const enc = encodeURIComponent(repo.repoPath);
    const headSha: string = mr.sha ?? mr.diff_refs?.head_sha ?? "";
    const sourceBranch: string = mr.source_branch ?? "";
    const targetBranch: string = mr.target_branch ?? "";

    // Prefer the MR's head pipeline; fall back to the latest pipeline for its branch.
    let ci: ChangeRequestReview["ci"] = { status: "none" };
    if (mr.head_pipeline?.status) {
      ci = {
        status: mapPipelineStatus(mr.head_pipeline.status),
        url: mr.head_pipeline.web_url,
        detail: mr.head_pipeline.status
      };
    } else if (sourceBranch) {
      const pipelines = await this.api(
        repo,
        `projects/${enc}/pipelines?ref=${encodeURIComponent(sourceBranch)}&per_page=1`
      );
      const pipeline: any = Array.isArray(pipelines) ? pipelines[0] : undefined;
      if (pipeline) {
        ci = { status: mapPipelineStatus(pipeline.status), url: pipeline.web_url, detail: pipeline.status };
      }
    }

    const notes = await this.api(repo, `projects/${enc}/merge_requests/${mr.iid}/notes?sort=asc&per_page=100`);
    const trusts = await this.trustedAuthors(repo, notes);
    const comments: ReviewComment[] = Array.isArray(notes)
      ? notes
        .filter((n: any) => !n.system) // drop "changed status to…" system notes
        .map((n: any) => {
          const body = String(n.body ?? "");
          return {
            id: String(n.id),
            author: n.author?.username ?? "?",
            body,
            createdAt: String(n.created_at ?? ""),
            isAgent: body.includes(env.AGENT_MARKER),
            isTrusted: trusts(n)
          };
        })
      : [];

    return {
      iid: String(mr.iid ?? ""),
      url: String(mr.web_url ?? ""),
      state: mapMrState(mr.state),
      isDraft: Boolean(mr.draft ?? mr.work_in_progress ?? false),
      sourceBranch,
      targetBranch,
      headSha,
      ci,
      comments
    };
  }

  /**
   * Which notes' authors may start a run (see trust.ts). On a public project that takes
   * Reporter access or more, looked up per author; elsewhere everyone who can comment may.
   */
  private async trustedAuthors(repo: RepoTarget, notes: any): Promise<(note: any) => boolean> {
    const enc = encodeURIComponent(repo.repoPath);
    const open = (Array.isArray(notes) ? notes : []).filter(
      (n: any) => !n.system && !isAllowlisted(String(n.author?.username ?? "")) && !String(n.body ?? "").includes(env.AGENT_MARKER)
    );
    const isPublic =
      open.length > 0 &&
      (await isPublicRepo(`${repo.host}/${repo.repoPath}`, async () => (await this.api(repo, `projects/${enc}`))?.visibility));
    if (!isPublic) {
      return () => true;
    }
    const members = new Set<unknown>();
    for (const id of new Set(open.map((n: any) => n.author?.id))) {
      const member = id === undefined ? null : await this.api(repo, `projects/${enc}/members/all/${id}`);
      if (Number(member?.access_level ?? 0) >= GITLAB_REPORTER) {
        members.add(id);
      }
    }
    return note => members.has(note.author?.id) || isAllowlisted(String(note.author?.username ?? ""));
  }

  async getReviewStatus(repo: RepoTarget, branch: string): Promise<ChangeRequestReview | null> {
    const enc = encodeURIComponent(repo.repoPath);
    const mrs = await this.api(
      repo,
      `projects/${enc}/merge_requests?source_branch=${encodeURIComponent(branch)}&state=opened&per_page=20`
    );
    // The filter is on the branch name alone, so a fork can offer the same one.
    const mr: any = Array.isArray(mrs) ? mrs.find((m: any) => m.source_project_id === m.target_project_id) : undefined;
    if (!mr) {
      return null;
    }
    return this.buildReview(repo, mr);
  }

  async getReviewByIid(repo: RepoTarget, iid: string): Promise<ChangeRequestReview | null> {
    const enc = encodeURIComponent(repo.repoPath);
    const mr = await this.api(repo, `projects/${enc}/merge_requests/${encodeURIComponent(iid)}`);
    if (!mr || mr.iid === undefined) {
      return null;
    }
    return this.buildReview(repo, mr);
  }

  async markDraft(repo: RepoTarget, iid: string): Promise<boolean> {
    // glab's `--draft` re-applies the `Draft:` title prefix server-side, which is the
    // only thing GitLab reads as "draft" (see promptSnippet). No cwd here, so target
    // the project explicitly with -R.
    const res = await run("glab", ["mr", "update", String(iid), "--draft", "-R", repo.repoPath], {
      env: { ...process.env, GITLAB_HOST: repo.host }
    });
    if (res.code !== 0) {
      logger.warn(`[gitlab] glab mr update !${iid} --draft failed: ${(res.stderr || res.stdout).trim().slice(0, 300)}`);
      return false;
    }
    return true;
  }
}
