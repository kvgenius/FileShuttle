import { describe, expect, it } from 'vitest';
import {
  effectiveWorkerId,
  machinesOf,
  spansMachines,
  splitIntoSegments,
  WATCH_SPANS_MACHINES_MESSAGE,
  watchSpansMachinesProblem,
} from './stepMachines';

const PC = 'pc';
const HOLO = 'holocron';
const job = (groups: { id: number; workerId: string | null }[]) => ({ workerId: PC, groups });
const step = (name: string, groupId: number | null = null) => ({ name, groupId });
const names = (segments: { steps: { name: string }[] }[]) => segments.map((s) => s.steps.map((x) => x.name));

describe('effective machine of a step', () => {
  it('is its section\'s machine, else the job\'s', () => {
    const j = job([{ id: 1, workerId: HOLO }, { id: 2, workerId: null }]);
    expect(effectiveWorkerId(j, step('a', 1))).toBe(HOLO);
    expect(effectiveWorkerId(j, step('b', 2))).toBe(PC);
    expect(effectiveWorkerId(j, step('c', null))).toBe(PC);
    // A group the job does not list (stale id) falls back to the job, as stepRuns does for switches.
    expect(effectiveWorkerId(j, step('d', 99))).toBe(PC);
    expect(effectiveWorkerId({ workerId: PC }, step('e', 1))).toBe(PC);
  });
});

describe('splitting a run into contiguous parts of one machine', () => {
  const j = job([{ id: 1, workerId: HOLO }, { id: 2, workerId: null }, { id: 3, workerId: PC }]);

  it('keeps a run that is all on one machine as one part', () => {
    const parts = splitIntoSegments(j, [step('a'), step('b', 2), step('c', 3)]);
    expect(parts.map((p) => p.workerId)).toEqual([PC]);
    expect(names(parts)).toEqual([['a', 'b', 'c']]);
  });

  it('cuts A-B-A into three parts, never merging the two on the same machine across the other one', () => {
    const parts = splitIntoSegments(j, [step('a'), step('b', 1), step('c', 1), step('d', 2)]);
    expect(parts.map((p) => p.workerId)).toEqual([PC, HOLO, PC]);
    expect(names(parts)).toEqual([['a'], ['b', 'c'], ['d']]);
  });

  it('treats ungrouped steps in the middle as the job\'s machine', () => {
    const parts = splitIntoSegments(j, [step('x', 1), step('mid'), step('y', 1)]);
    expect(parts.map((p) => p.workerId)).toEqual([HOLO, PC, HOLO]);
  });

  it('starts on the other machine when the first step is there', () => {
    const parts = splitIntoSegments(j, [step('x', 1), step('y', 1)]);
    expect(parts.map((p) => p.workerId)).toEqual([HOLO]);
    expect(names(parts)).toEqual([['x', 'y']]);
  });

  it('gives no parts for no steps (an empty or switched-off section runs nothing)', () => {
    expect(splitIntoSegments(j, [])).toEqual([]);
  });

  it('lists the machines a run needs, once each, in the order they are needed', () => {
    expect(machinesOf(j, [step('a'), step('b', 1), step('c')])).toEqual([PC, HOLO]);
  });
});

describe('a job that spans machines', () => {
  it('is one with any step on another machine, ignoring switches and ignoring empty sections', () => {
    const groups = [{ id: 1, workerId: HOLO }];
    expect(spansMachines({ ...job(groups), steps: [step('a'), step('b', 1)] })).toBe(true);
    expect(spansMachines({ ...job(groups), steps: [step('a')] })).toBe(false); // the section is empty
    expect(spansMachines({ ...job([{ id: 1, workerId: PC }]), steps: [step('a', 1)] })).toBe(false); // explicitly the same
    expect(spansMachines({ ...job([{ id: 1, workerId: null }]), steps: [step('a', 1)] })).toBe(false);
  });

  it('cannot be a job that starts when files arrive', () => {
    const spanning = { ...job([{ id: 1, workerId: HOLO }]), steps: [step('a', 1)] };
    expect(watchSpansMachinesProblem({ ...spanning, scheduleType: 'watch' })).toBe(WATCH_SPANS_MACHINES_MESSAGE);
    expect(watchSpansMachinesProblem({ ...spanning, scheduleType: 'daily_at' })).toBeNull();
    expect(watchSpansMachinesProblem({ ...job([]), steps: [step('a')], scheduleType: 'watch' })).toBeNull();
  });
});
