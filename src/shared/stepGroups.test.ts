import { describe, expect, it } from 'vitest';
import { runnableSteps, stepRuns, withGroupSwitchesApplied } from './stepGroups';

const job = {
  groups: [
    { id: 1, enabled: true },
    { id: 2, enabled: false },
  ],
  steps: [
    { name: 'ungrouped', enabled: true, groupId: null },
    { name: 'in on group', enabled: true, groupId: 1 },
    { name: 'in off group', enabled: true, groupId: 2 },
    { name: 'off, in on group', enabled: false, groupId: 1 },
    { name: 'unknown group', enabled: true, groupId: 99 },
    { name: 'older record', enabled: true },
  ],
};

describe('step groups', () => {
  it('runs a step only when it and its group (if any) are on', () => {
    expect(runnableSteps(job).map((s) => s.name)).toEqual(['ungrouped', 'in on group', 'unknown group', 'older record']);
    expect(stepRuns({}, { enabled: true, groupId: 2 })).toBe(true);
    expect(stepRuns({ groups: null }, { enabled: false })).toBe(false);
  });

  it('folds the group switches into the steps for a worker that knows nothing of groups', () => {
    const folded = withGroupSwitchesApplied(job);
    expect(folded.steps.map((s) => s.enabled)).toEqual([true, true, false, false, true, true]);
    // The original is left alone.
    expect(job.steps[2].enabled).toBe(true);
    // Folding twice changes nothing.
    expect(withGroupSwitchesApplied(folded).steps.map((s) => s.enabled)).toEqual(folded.steps.map((s) => s.enabled));
  });
});
