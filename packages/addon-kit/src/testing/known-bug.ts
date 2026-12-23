/**
 * Tests for bugs that still exist. Each one records the wrong answer it gets today, so that
 *   - the recorded wrong answer passes,
 *   - the right answer fails with good news that names what to delete (someone fixed the bug),
 *   - any other answer, or a crash, fails as a new problem.
 * Throws only and imports no test runner, so Playwright can use it by relative path too.
 */

/** JSON with sorted keys: equal values print alike, whatever the order their keys were made in. */
function show(value: unknown): string {
  return (
    JSON.stringify(value, (_k, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1))
          )
        : v
    ) ?? "undefined"
  );
}

const same = (a: unknown, b: unknown) => show(a) === show(b);

/** Passes only while `actual` equals `today`. */
export function judgeKnown(k: {
  key: string;
  where: string;
  reason: string;
  actual: unknown;
  today: unknown;
  correct: unknown;
}): void {
  if (same(k.actual, k.correct)) {
    throw new Error(
      `Good news: ${k.key} is fixed. Delete the entry \`${k.key}\` in ${k.where}, and keep the test.`
    );
  }
  if (!same(k.actual, k.today)) {
    throw new Error(
      [
        `${k.key} is wrong in a new way (known bug: ${k.reason}).`,
        `  today: ${show(k.today)}`,
        `  correct: ${show(k.correct)}`,
        `  actual: ${show(k.actual)}`,
      ].join("\n")
    );
  }
}

/**
 * `id` is "<test file>#<name>". The body asserts its baseline itself (the same work without the
 * bug's trigger must give the right answer), then returns what the bug gives. An error the body
 * throws is passed on untouched: a crash or a failed baseline is never the known bug.
 * It has no list to delete an entry from: the fix removes the wrapper and asserts `correct` itself.
 */
export async function knownBug(
  id: string,
  reason: string,
  body: () => Promise<{ actual: unknown; today: unknown; correct: unknown }>
): Promise<void> {
  const at = id.indexOf("#");
  if (at <= 0 || at === id.length - 1)
    throw new Error(`knownBug needs an id like "<test file>#<name>", got "${id}"`);
  const name = id.slice(at + 1);
  const file = id.slice(0, at);
  const result = await body();
  if (same(result.actual, result.correct)) {
    throw new Error(
      `Good news: ${name} is fixed. Remove the \`knownBug(...)\` wrapper named ${name} in ${file} and assert the correct value in a plain test.`
    );
  }
  judgeKnown({ key: name, where: file, reason, ...result });
}

/** What a sync that is turned away says: "A sync is already running", "A sync or import is already running". */
const REFUSED = /\bsync\b.*\bis already running/i;

/**
 * Settles runs started together. A lock may make the second wait or refuse it, and both fix the bug,
 * so a run that is turned away (rejected, or reporting an error via `reportedErrors`, with a message
 * saying a sync is already running) is counted, not failed. Any other error is passed on, and at least
 * one run must succeed: if all were refused, nothing synced and the row counts mean nothing.
 */
export async function settleOverlap<T>(
  runs: Promise<T>[],
  reportedErrors: (result: T) => string[] = () => []
): Promise<{ succeeded: number; refused: number }> {
  let succeeded = 0;
  let refused = 0;
  for (const run of await Promise.allSettled(runs)) {
    if (run.status === "rejected") {
      const message = run.reason instanceof Error ? run.reason.message : String(run.reason);
      if (!REFUSED.test(message)) throw run.reason;
      refused++;
      continue;
    }
    const errors = reportedErrors(run.value);
    const other = errors.find((e) => !REFUSED.test(e));
    if (other !== undefined) throw new Error(`An overlapping sync reported an error: ${other}`);
    if (errors.length > 0) refused++;
    else succeeded++;
  }
  if (succeeded === 0) throw new Error("no overlapping sync succeeded: every run was refused");
  return { succeeded, refused };
}
