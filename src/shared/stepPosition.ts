/**
 * Moving one step of a job straight to a numbered position (1 is the first step).
 * Shared by the job editor and the API, so both accept and reject the same numbers.
 */

/** Why `position` is not a step number for a job with `count` steps, or null when it is fine. */
export function stepPositionError(position: unknown, count: number): string | null {
  const n = typeof position === 'string' && position.trim() !== '' ? Number(position) : position;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > count) {
    return count === 1
      ? 'This job has only one step, so the only position is 1.'
      : `Enter a step number from 1 to ${count}.`;
  }
  return null;
}

/**
 * A copy of `items` with the item at index `from` (from 0) moved to step `position` (from 1).
 * The others keep their order and shift to make room. Throws when either number is out of range.
 */
export function moveToPosition<T>(items: readonly T[], from: number, position: unknown): T[] {
  if (!Number.isInteger(from) || from < 0 || from >= items.length) throw new Error('That step is not in this job.');
  const problem = stepPositionError(position, items.length);
  if (problem) throw new Error(problem);
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(Number(position) - 1, 0, moved);
  return next;
}
