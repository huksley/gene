/**
 * After a run that finished cleanly: the prompt tells the agent to leave the ticket in
 * Blocked or In Review, but nothing makes it. A ticket left in the active state has
 * nothing running and nothing to wake it, so move it on: to review when a change request
 * is open, else to Blocked with a comment. Tracker / forge access is injected.
 */
export type SettleDeps = {
  states: { active: string; blocked: string; review: string };
  /** The ticket's state right now (undefined when it's no longer listed). */
  currentState: () => Promise<string | undefined>;
  openChangeRequestUrl: () => Promise<string | undefined>;
  comment: (body: string) => Promise<void>;
  move: (state: string) => Promise<void>;
};

/** Where the ticket was moved and why, or undefined when it didn't need moving. */
export const settleFinishedRun = async (deps: SettleDeps): Promise<{ to: string; why: string } | undefined> => {
  const { active, blocked, review } = deps.states;
  if ((await deps.currentState()) !== active) return undefined;

  const url = await deps.openChangeRequestUrl();
  if (url) {
    await deps.move(review);
    return { to: review, why: `${url} is open` };
  }
  await deps.comment(
    "🧬 My run finished, but I didn't open a change request or say what I need from you.\n\n" +
      "**Reply here** (e.g. \"continue\", or what you'd like changed) and I'll pick it up again."
  );
  await deps.move(blocked);
  return { to: blocked, why: "the run finished with no open change request" };
};
