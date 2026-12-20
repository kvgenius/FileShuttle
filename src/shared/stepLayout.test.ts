import { describe, expect, it } from 'vitest';
import {
  groupOrder,
  groupTogether,
  layoutSteps,
  moveGroup,
  moveStep,
  moveStepToGroup,
  stepPositionProblem,
} from './stepLayout';

interface S {
  name: string;
  group?: string | null;
}

const s = (name: string, group: string | null = null): S => ({ name, group });
const groupOf = (step: S) => step.group;
const names = (steps: readonly S[]) => steps.map((step) => step.name);
const KEYS = ['a', 'b', 'empty'];

// A tidy job: 1, [a: 2 3], 4, [b: 5].
const tidy = [s('1'), s('2', 'a'), s('3', 'a'), s('4'), s('5', 'b')];

describe('layoutSteps', () => {
  it('puts each group at its first step with all its steps, and empty groups last', () => {
    const blocks = layoutSteps(tidy, groupOf, KEYS);
    expect(
      blocks.map((block) =>
        block.kind === 'step' ? block.step.name : `${block.key}[${block.steps.map((p) => `${p.step.name}@${p.index}`).join(' ')}]`
      )
    ).toEqual(['1', 'a[2@1 3@2]', '4', 'b[5@4]', 'empty[]']);
  });

  it('gathers a group whose steps are spread out at its first step', () => {
    const spread = [s('x', 'a'), s('y'), s('z', 'a')];
    const blocks = layoutSteps(spread, groupOf, KEYS);
    expect(blocks[0]).toMatchObject({ kind: 'group', key: 'a' });
    expect(blocks[0].kind === 'group' && blocks[0].steps.map((p) => p.index)).toEqual([0, 2]);
    expect(names(groupTogether(spread, groupOf, KEYS))).toEqual(['x', 'z', 'y']);
  });

  it('treats a group the job does not list (or none at all) as no group', () => {
    const blocks = layoutSteps([s('x', 'gone'), s('y')], groupOf, []);
    expect(blocks.map((block) => block.kind)).toEqual(['step', 'step']);
  });

  it('orders groups as their cards show', () => {
    expect(groupOrder([s('1', 'b'), s('2', 'a')], groupOf, KEYS)).toEqual(['b', 'a', 'empty']);
  });

  it('leaves a tidy list as it is', () => {
    expect(names(groupTogether(tidy, groupOf, KEYS))).toEqual(names(tidy));
  });
});

describe('moveGroup', () => {
  it('moves all of a group past the neighbouring card', () => {
    expect(names(moveGroup(tidy, groupOf, KEYS, 'a', -1))).toEqual(['2', '3', '1', '4', '5']);
    expect(names(moveGroup(tidy, groupOf, KEYS, 'a', 1))).toEqual(['1', '4', '2', '3', '5']);
    // Past a whole group, not into it.
    expect(names(moveGroup(tidy, groupOf, KEYS, 'b', -1))).toEqual(['1', '2', '3', '5', '4']);
    const twoGroups = [s('1', 'a'), s('2', 'a'), s('3', 'b'), s('4', 'b')];
    expect(names(moveGroup(twoGroups, groupOf, KEYS, 'b', -1))).toEqual(['3', '4', '1', '2']);
  });

  it('returns the same list when the group cannot move', () => {
    expect(moveGroup(tidy, groupOf, KEYS, 'b', 1)).toBe(tidy);
    expect(moveGroup(tidy, groupOf, KEYS, 'empty', -1)).toBe(tidy);
    expect(moveGroup(tidy, groupOf, KEYS, 'nope', -1)).toBe(tidy);
    const first = [s('1', 'a'), s('2')];
    expect(moveGroup(first, groupOf, KEYS, 'a', -1)).toBe(first);
  });
});

describe('moveStep', () => {
  it('moves a grouped step within its group only', () => {
    expect(names(moveStep(tidy, groupOf, KEYS, 1, 1))).toEqual(['1', '3', '2', '4', '5']);
    expect(names(moveStep(tidy, groupOf, KEYS, 2, -1))).toEqual(['1', '3', '2', '4', '5']);
    expect(moveStep(tidy, groupOf, KEYS, 1, -1)).toBe(tidy);
    expect(moveStep(tidy, groupOf, KEYS, 2, 1)).toBe(tidy);
    expect(moveStep(tidy, groupOf, KEYS, 4, -1)).toBe(tidy); // the only step of b
  });

  it('moves an ungrouped step past a whole neighbouring group', () => {
    expect(names(moveStep(tidy, groupOf, KEYS, 0, 1))).toEqual(['2', '3', '1', '4', '5']);
    expect(names(moveStep(tidy, groupOf, KEYS, 3, -1))).toEqual(['1', '4', '2', '3', '5']);
    expect(names(moveStep(tidy, groupOf, KEYS, 3, 1))).toEqual(['1', '2', '3', '5', '4']);
    expect(names(moveStep([s('x'), s('y')], groupOf, KEYS, 0, 1))).toEqual(['y', 'x']);
  });

  it('returns the same list at the ends', () => {
    expect(moveStep(tidy, groupOf, KEYS, 0, -1)).toBe(tidy);
    const last = [s('1', 'a'), s('2')];
    expect(moveStep(last, groupOf, KEYS, 1, 1)).toBe(last);
  });
});

describe('moveStepToGroup', () => {
  it('puts a step at the end of the group it joins', () => {
    expect(names(moveStepToGroup(tidy, groupOf, KEYS, 0, 'a'))).toEqual(['2', '3', '1', '4', '5']);
    expect(names(moveStepToGroup(tidy, groupOf, KEYS, 3, 'a'))).toEqual(['1', '2', '3', '4', '5']);
    expect(names(moveStepToGroup(tidy, groupOf, KEYS, 4, 'a'))).toEqual(['1', '2', '3', '5', '4']);
    // From one group to another.
    expect(names(moveStepToGroup(tidy, groupOf, KEYS, 1, 'b'))).toEqual(['1', '3', '4', '5', '2']);
  });

  it('keeps a step where it is when it starts an empty group', () => {
    const next = moveStepToGroup(tidy, groupOf, KEYS, 3, 'empty');
    expect(next).toBe(tidy);
    expect(names(moveStepToGroup(tidy, groupOf, KEYS, 1, 'empty'))).toEqual(['1', '2', '3', '4', '5']);
  });

  it('puts a step taken out of its group just after the group', () => {
    expect(names(moveStepToGroup(tidy, groupOf, KEYS, 1, null))).toEqual(['1', '3', '2', '4', '5']);
    expect(names(moveStepToGroup(tidy, groupOf, KEYS, 2, null))).toEqual(names(tidy));
    // The only step of its group stays where it is.
    expect(names(moveStepToGroup(tidy, groupOf, KEYS, 4, null))).toEqual(names(tidy));
  });

  it('returns the same list when nothing changes, and refuses what is not in the job', () => {
    expect(moveStepToGroup(tidy, groupOf, KEYS, 1, 'a')).toBe(tidy);
    expect(moveStepToGroup(tidy, groupOf, KEYS, 0, null)).toBe(tidy);
    expect(() => moveStepToGroup(tidy, groupOf, KEYS, 9, null)).toThrow('That step is not in this job.');
    expect(() => moveStepToGroup(tidy, groupOf, KEYS, 0, 'nope')).toThrow('That group is not in this job.');
  });

  it('copes with the same step object listed twice', () => {
    const same = s('same');
    const list = [same, s('g', 'a'), same];
    expect(names(moveStepToGroup(list, (step, i) => (i === 1 ? 'a' : step.group), KEYS, 0, 'a'))).toEqual(['g', 'same', 'same']);
  });
});

describe('stepPositionProblem', () => {
  const nameOf = (key: string) => key.toUpperCase();
  const check = (from: number, position: unknown, steps: S[] = tidy) =>
    stepPositionProblem(steps, groupOf, KEYS, from, position, nameOf);

  it('keeps the plain range check', () => {
    expect(check(0, 0)).toBe('Enter a step number from 1 to 5.');
    expect(check(0, 'x')).toBe('Enter a step number from 1 to 5.');
  });

  it('keeps a grouped step inside its group', () => {
    expect(check(1, 3)).toBeNull();
    expect(check(1, '2')).toBeNull();
    expect(check(1, 4)).toBe(
      'This step is in the group "A" (steps 2 to 3), so pick a number from 2 to 3. To move it out of the group, use Move to group first.'
    );
    expect(check(4, 1)).toMatch(/only one in the group "B"/);
  });

  it('stops an ungrouped step from landing inside a group', () => {
    // Without step 1 the list is [2 3] 4 [5]: number 2 would sit between 2 and 3.
    expect(check(0, 2)).toBe('That would put this step inside the group "A". Pick 1 to go just before the group, or 3 to go just after it.');
    expect(check(0, 1)).toBeNull();
    expect(check(0, 3)).toBeNull();
    expect(check(3, 3)).toBe('That would put this step inside the group "A". Pick 2 to go just before the group, or 4 to go just after it.');
    expect(check(3, 5)).toBeNull();
  });
});
