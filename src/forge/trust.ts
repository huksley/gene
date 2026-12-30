/**
 * Whose review comments may start a run. On a public repo anyone can comment, and the
 * agent acts on what it's given with the operator's credentials — so there, only people
 * with a role on the repo (or listed in GENE_TRUSTED_COMMENTERS) count. On a private or
 * internal repo, being able to comment is itself the permission.
 */
import { env } from "../config.ts";

const VISIBILITY_TTL_MS = 10 * 60_000;

const normalise = (login: string): string => login.trim().toLowerCase().replace(/^@/, "").replace(/\[bot\]$/, "");

const allowlist = new Set(env.TRUSTED_COMMENTERS.map(normalise));

/** Named in GENE_TRUSTED_COMMENTERS (case-insensitive; a bot's `[bot]` suffix is optional). */
export const isAllowlisted = (login: string): boolean => allowlist.has(normalise(login));

/** GitHub's author association for people the repo owner has let in. */
export const hasRepoRole = (association: unknown): boolean =>
  ["OWNER", "MEMBER", "COLLABORATOR"].includes(String(association ?? "").toUpperCase());

const visibilities = new Map<string, { at: number; value: string }>();

/** Whether anyone can comment on `key`'s repo. Cached; an unreadable visibility counts as public. */
export const isPublicRepo = async (key: string, read: () => Promise<string | undefined>): Promise<boolean> => {
  const cached = visibilities.get(key);
  if (cached && Date.now() - cached.at < VISIBILITY_TTL_MS) return cached.value === "public";
  const value = await read();
  if (!value) return true;
  visibilities.set(key, { at: Date.now(), value });
  return value === "public";
};
