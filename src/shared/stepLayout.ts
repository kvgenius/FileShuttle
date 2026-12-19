/**
 * How a job's steps and step groups (see StepGroup in ./types) are laid out as one list: each group is a card holding
 * its steps, and an ungrouped step is a card of its own. Shared by the job editor and the job cards.
 *
 * The saved model keeps run order (a step's place in the job) and group membership apart, so a group's steps could be
 * spread out in run order. The rule here keeps them together:
 *  - A group's card sits where its first step runs, and holds all of its steps in run order. Laying steps out this
 *    way and reading them back top to bottom (`groupTogether`) is the run order the editor saves.
 *  - A group with no steps yet has no place in run order, so its card comes after everything else.
 *  - A step put into a group goes to the end of that group's steps; a step taken out of a group goes just after it.
 *  - Moving an ungrouped step or a whole group up or down passes the neighbouring card (a step or a whole group), so
 *    no move ever splits a group. A grouped step moves only within its group.
 *
 * `groupOf` says which group a step names; a key that is not in `groupKeys` counts as no group (as a group the job
 * does not list does for running, see ./stepGroups).
 */

import { stepPositionError } from './stepPosition';

export interface PlacedStep<T> {
  step: T;
  /** Its place in the list that was laid out, from 0. */
  index: number;
}

export type StepBlock<T, K> =
  | { kind: 'step'; step: T; index: number }
  | { kind: 'group'; key: K; steps: PlacedStep<T>[] };

type GroupOf<T, K> = (step: T, index: number) => K | null | undefined;

/** The group a step is in, or null when it names none or one that is not in `groupKeys`. */
function effectiveGroup<T, K>(step: T, index: number, groupOf: GroupOf<T, K>, groupKeys: readonly K[]): K | null {
  const key = groupOf(step, index);
  return key != null && groupKeys.includes(key) ? key : null;
}

/** The cards to show for `steps`, top to bottom: groups at their first step, empty groups (in `groupKeys` order) last. */
export function layoutSteps<T, K>(steps: readonly T[], groupOf: GroupOf<T, K>, groupKeys: readonly K[]): StepBlock<T, K>[] {
  const blocks: StepBlock<T, K>[] = [];
  const groupBlocks = new Map<K, PlacedStep<T>[]>();
  steps.forEach((step, index) => {
    const key = effectiveGroup(step, index, groupOf, groupKeys);
    if (key === null) {
      blocks.push({ kind: 'step', step, index });
      return;
    }
    let members = groupBlocks.get(key);
    if (!members) {
      members = [];
      groupBlocks.set(key, members);
      blocks.push({ kind: 'group', key, steps: members });
    }
    members.push({ step, index });
  });
  for (const key of groupKeys) {
    if (!groupBlocks.has(key)) blocks.push({ kind: 'group', key, steps: [] });
  }
  return blocks;
}

/** The steps of `blocks`, top to bottom. */
function flatten<T, K>(blocks: readonly StepBlock<T, K>[]): T[] {
  return blocks.flatMap((block) => (block.kind === 'step' ? [block.step] : block.steps.map((placed) => placed.step)));
}

/** The groups' keys in the order their cards show (which is the order to save them in). */
export function groupOrder<T, K>(steps: readonly T[], groupOf: GroupOf<T, K>, groupKeys: readonly K[]): K[] {
  return layoutSteps(steps, groupOf, groupKeys).flatMap((block) => (block.kind === 'group' ? [block.key] : []));
}

/** `steps` in the order the cards show them: each group's steps together, at its first step. */
export function groupTogether<T, K>(steps: readonly T[], groupOf: GroupOf<T, K>, groupKeys: readonly K[]): T[] {
  return flatten(layoutSteps(steps, groupOf, groupKeys));
}

/** Whether `next` holds the same steps in the same order as `steps`. */
function sameOrder<T>(steps: readonly T[], next: readonly T[]): boolean {
  return steps.length === next.length && steps.every((step, i) => step === next[i]);
}

/** Swaps two entries of a copy of `list`. */
function swapped<E>(list: readonly E[], a: number, b: number): E[] {
  const next = [...list];
  [next[a], next[b]] = [next[b], next[a]];
  return next;
}

/**
 * The steps with the group `key` moved one card up (`delta` -1) or down (+1), all its steps together, past the
 * neighbouring card. Returns `steps` itself when it cannot move (first or last, no steps, not a group of the job).
 */
export function moveGroup<T, K>(
  steps: readonly T[],
  groupOf: GroupOf<T, K>,
  groupKeys: readonly K[],
  key: K,
  delta: -1 | 1
): readonly T[] {
  const blocks = layoutSteps(steps, groupOf, groupKeys).filter((block) => block.kind === 'step' || block.steps.length > 0);
  const at = blocks.findIndex((block) => block.kind === 'group' && block.key === key);
  const target = at + delta;
  if (at < 0 || target < 0 || target >= blocks.length) return steps;
  const next = flatten(swapped(blocks, at, target));
  return sameOrder(steps, next) ? steps : next;
}

/**
 * The steps with the one at `index` moved up (`delta` -1) or down (+1). A step in a group swaps with its neighbour in
 * the group and stops at the group's ends; an ungrouped step passes the neighbouring card (a step or a whole group).
 * Returns `steps` itself when it cannot move.
 */
export function moveStep<T, K>(
  steps: readonly T[],
  groupOf: GroupOf<T, K>,
  groupKeys: readonly K[],
  index: number,
  delta: -1 | 1
): readonly T[] {
  const blocks = layoutSteps(steps, groupOf, groupKeys).filter((block) => block.kind === 'step' || block.steps.length > 0);
  for (let b = 0; b < blocks.length; b += 1) {
    const block = blocks[b];
    if (block.kind === 'group') {
      const at = block.steps.findIndex((placed) => placed.index === index);
      if (at < 0) continue;
      const target = at + delta;
      if (target < 0 || target >= block.steps.length) return steps;
      const moved = [...blocks];
      moved[b] = { ...block, steps: swapped(block.steps, at, target) };
      const next = flatten(moved);
      return sameOrder(steps, next) ? steps : next;
    }
    if (block.index !== index) continue;
    const target = b + delta;
    if (target < 0 || target >= blocks.length) return steps;
    const next = flatten(swapped(blocks, b, target));
    return sameOrder(steps, next) ? steps : next;
  }
  return steps;
}

/**
 * The steps in their new order once the step at `index` is put in the group `target` (null: taken out of its group).
 * The caller records the new group itself. Into a group, the step goes after that group's last step (where it is, if
 * the group has none yet); out of a group, it goes just after the group it left (where it is, if it was the only one).
 * Returns `steps` itself when the step is already there.
 */
export function moveStepToGroup<T, K>(
  steps: readonly T[],
  groupOf: GroupOf<T, K>,
  groupKeys: readonly K[],
  index: number,
  target: K | null
): readonly T[] {
  if (!Number.isInteger(index) || index < 0 || index >= steps.length) throw new Error('That step is not in this job.');
  if (target !== null && !groupKeys.includes(target)) throw new Error('That group is not in this job.');
  const from = effectiveGroup(steps[index], index, groupOf, groupKeys);
  if (from === target) return steps;

  // Work on indexes so the same step object twice in the list cannot confuse which one moved.
  const order = groupTogether(
    steps.map((_, i) => i),
    (i) => effectiveGroup(steps[i], i, groupOf, groupKeys),
    groupKeys
  );
  const rest = order.filter((i) => i !== index);
  const anchor = target ?? from;
  let last = -1;
  rest.forEach((i, at) => {
    if (effectiveGroup(steps[i], i, groupOf, groupKeys) === anchor) last = at;
  });
  const insertAt = last >= 0 ? last + 1 : Math.max(0, order.indexOf(index));
  rest.splice(insertAt, 0, index);

  const groupAfter = (i: number) => (i === index ? target : effectiveGroup(steps[i], i, groupOf, groupKeys));
  const next = groupTogether(rest, groupAfter, groupKeys).map((i) => steps[i]);
  return sameOrder(steps, next) ? steps : next;
}

/**
 * Why the step at `from` cannot move to step number `position` (from 1), or null when it can. On top of the plain
 * range check (./stepPosition), a grouped step stays inside its group and an ungrouped step cannot land inside a group.
 * `nameOf` gives a group's name for the message.
 */
export function stepPositionProblem<T, K>(
  steps: readonly T[],
  groupOf: GroupOf<T, K>,
  groupKeys: readonly K[],
  from: number,
  position: unknown,
  nameOf: (key: K) => string
): string | null {
  const plain = stepPositionError(position, steps.length);
  if (plain) return plain;
  if (!Number.isInteger(from) || from < 0 || from >= steps.length) return 'That step is no longer in this job.';
  const p = Number(position);
  const groupAt = (i: number) => effectiveGroup(steps[i], i, groupOf, groupKeys);
  const own = groupAt(from);
  if (own !== null) {
    const members = steps.map((_, i) => i).filter((i) => groupAt(i) === own);
    const first = members[0] + 1;
    const last = members[members.length - 1] + 1;
    if (p >= first && p <= last) return null;
    const name = nameOf(own);
    return first === last
      ? `This step is the only one in the group "${name}", so it moves with the group. Use the group's arrows, or Move to group to take it out.`
      : `This step is in the group "${name}" (steps ${first} to ${last}), so pick a number from ${first} to ${last}. To move it out of the group, use Move to group first.`;
  }
  const others = steps.map((_, i) => i).filter((i) => i !== from);
  const before = others[p - 2];
  const after = others[p - 1];
  if (before === undefined || after === undefined) return null;
  const group = groupAt(before);
  if (group === null || groupAt(after) !== group) return null;
  const spots = others.map((i, at) => (groupAt(i) === group ? at : -1)).filter((at) => at >= 0);
  const name = nameOf(group);
  return `That would put this step inside the group "${name}". Pick ${spots[0] + 1} to go just before the group, or ${
    spots[spots.length - 1] + 2
  } to go just after it.`;
}
