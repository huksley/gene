/**
 * Running one scan step over many tickets. Dependency-free so it can be unit tested
 * without the tracker / Postgres.
 */

/**
 * Run `step` for each item in order. An item that throws is reported to `onFailure` and
 * skipped, so one ticket the tracker can't serve never stops the ones after it. Returns
 * how many items reported work (a failed one doesn't count).
 */
export const processEach = async <T>(
  items: readonly T[],
  step: (item: T) => Promise<boolean>,
  onFailure: (item: T, message: string) => void
): Promise<number> => {
  let acted = 0;
  for (const item of items) {
    try {
      if (await step(item)) acted += 1;
    } catch (error) {
      onFailure(item, error instanceof Error ? error.message : String(error));
    }
  }
  return acted;
};

/** One line for the dashboard's scan-error slot, or undefined when nothing failed. */
export const summarizeFailures = (failures: readonly string[]): string | undefined =>
  failures.length <= 1 ? failures[0] : `${failures[0]} (and ${failures.length - 1} more)`;
