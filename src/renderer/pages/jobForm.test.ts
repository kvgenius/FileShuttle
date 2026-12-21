import { describe, expect, it, vi } from 'vitest';
import { JobRecord } from '../../shared/types';
import { emptyDraft, type MappingDraft } from '../components/MappingFields';
import { AutoSaver } from '../utils/autosave';
import { buildJobInput, changeSignature, emptySavedIds, recordSavedIds, type JobFormState, type SavedIds } from './jobForm';

const step = (name: string, extra: Partial<MappingDraft> = {}): MappingDraft => ({
  ...emptyDraft(),
  name,
  sourcePath: '/data/in',
  destPath: '/data/out',
  ...extra,
});

const form = (extra: Partial<JobFormState> = {}): JobFormState => ({
  name: 'Tidy',
  enabled: true,
  catchUp: false,
  scheduleType: 'manual',
  intervalMinutes: '30',
  dailyTimes: ['09:00'],
  workerId: 'local',
  drafts: [step('one')],
  groups: [],
  stepGroups: {},
  ...extra,
});

describe('buildJobInput', () => {
  it('builds the jobs:update payload with steps, ids and groups', () => {
    const a = step('a', { id: 7 });
    const b = step('b');
    const built = buildJobInput(
      form({ drafts: [a, b], groups: [{ key: 'g3', id: 3, name: 'Night', enabled: false, workerId: null }], stepGroups: { [b.key]: 'g3' } })
    );
    expect('error' in built).toBe(false);
    if ('error' in built) return;
    expect(built.input.mappings.map((m) => [m.name, m.id, m.groupKey])).toEqual([
      ['a', 7, null],
      ['b', undefined, 'g3'],
    ]);
    expect(built.input.groups).toEqual([{ id: 3, key: 'g3', name: 'Night', enabled: false, workerId: null }]);
    expect(built.stepKeys).toEqual([a.key, b.key]);
  });

  it('saves the groups in the order their cards show: at their first step, empty groups last', () => {
    const a = step('a');
    const b = step('b');
    const built = buildJobInput(
      form({
        drafts: [a, b],
        groups: [
          { key: 'empty', name: 'Empty', enabled: true, workerId: null },
          { key: 'late', name: 'Late', enabled: true, workerId: null },
          { key: 'early', name: 'Early', enabled: true, workerId: null },
        ],
        stepGroups: { [a.key]: 'early', [b.key]: 'late' },
      })
    );
    expect('error' in built).toBe(false);
    if ('error' in built) return;
    expect(built.input.groups?.map((g) => g.key)).toEqual(['early', 'late', 'empty']);
    // The keys line up with the payload, so recordSavedIds takes each new id for the right group.
    expect(built.groupKeys).toEqual(['early', 'late', 'empty']);
  });

  it('refuses invalid values (so they are not saved) and names the step at fault', () => {
    const blank = emptyDraft();
    const stepProblem = buildJobInput(form({ drafts: [step('ok'), blank] }));
    expect(stepProblem).toEqual({ error: 'Step 2: Needs a name, a source folder and a destination folder.', key: blank.key });

    expect(buildJobInput(form({ scheduleType: 'interval', intervalMinutes: '1.5' }))).toEqual({
      error: 'The interval must be a whole number of minutes, at least 1.',
    });
    expect(buildJobInput(form({ scheduleType: 'daily_at', dailyTimes: ['25:00'] }))).toEqual({
      error: 'Times must be in HH:MM 24-hour format, e.g. 09:00.',
    });
    expect('error' in buildJobInput(form({ name: '  ' }))).toBe(true);
    expect('error' in buildJobInput(form({ drafts: [step('same', { destPath: '/data/in' })] }))).toBe(true);
    expect(
      buildJobInput(form({ groups: [{ key: 'a', name: 'X', enabled: true, workerId: null }, { key: 'b', name: 'x', enabled: true, workerId: null }] }))
    ).toEqual({ error: 'There are two sections called "x". Give each section its own name.' });
  });
});

describe('saving a job as it changes', () => {
  const record = (stepIds: number[], groupIds: number[] = []): JobRecord =>
    ({ id: 1, workerId: 'local', steps: stepIds.map((id) => ({ id })), groups: groupIds.map((id) => ({ id })) }) as unknown as JobRecord;

  it('takes only new ids from a reply, so the next save updates the steps and groups instead of adding them again', () => {
    const a = step('a', { id: 7 });
    const b = step('b');
    const state = form({ drafts: [a, b], groups: [{ key: 'new-1', name: 'G', enabled: true, workerId: null }] });
    const first = buildJobInput(state);
    if ('error' in first) throw new Error(first.error);
    const ids = recordSavedIds(emptySavedIds(), record([7, 12], [40]), first.stepKeys, first.groupKeys);

    const second = buildJobInput(state, ids);
    if ('error' in second) throw new Error(second.error);
    expect(second.input.mappings.map((m) => m.id)).toEqual([7, 12]);
    expect(second.input.groups?.[0].id).toBe(40);
    // Learning ids is not itself a change to save.
    expect(changeSignature({ ...state, drafts: [a, { ...b, id: 12 }] })).toBe(changeSignature(state));
  });

  it('never lets a slow earlier reply undo newer typing, and never sends two saves at once', async () => {
    let state = form();
    let ids: SavedIds = emptySavedIds();
    const sent: string[] = [];
    let release!: () => void;
    const server = vi.fn(async (input: { name: string }) => {
      sent.push(input.name);
      if (sent.length === 1) await new Promise<void>((r) => (release = r));
      return record([5]);
    });
    const saver = new AutoSaver({
      save: async () => {
        const built = buildJobInput(state, ids);
        if ('error' in built) return { ok: false, invalid: built.error };
        const saved = await server(built.input);
        ids = recordSavedIds(ids, saved, built.stepKeys, built.groupKeys);
        return { ok: true };
      },
    });

    saver.change('now');
    await Promise.resolve();
    state = { ...state, name: 'Tidy D' };
    saver.change('now');
    state = { ...state, name: 'Tidy Downloads' };
    saver.change('now');
    release();
    await saver.idle();

    expect(sent).toEqual(['Tidy', 'Tidy Downloads']);
    expect(state.name).toBe('Tidy Downloads'); // The form still holds the newest text.
    expect(server).toHaveBeenCalledTimes(2);
  });

  it('does not send an invalid form to the server', async () => {
    const server = vi.fn();
    const state = form({ scheduleType: 'interval', intervalMinutes: 'soon' });
    const saver = new AutoSaver({
      save: async () => {
        const built = buildJobInput(state);
        if ('error' in built) return { ok: false, invalid: built.error };
        server(built.input);
        return { ok: true };
      },
    });
    saver.change('now');
    await saver.idle();
    expect(server).not.toHaveBeenCalled();
    expect(saver.status.state).toBe('invalid');
    expect(state.intervalMinutes).toBe('soon'); // What was typed stays in the form for fixing.
  });
});

describe('sections on other machines in the job form', () => {
  const far = { key: 'far', name: 'Far', enabled: true, workerId: 'holo' };
  const near = { key: 'near', name: 'Near', enabled: true, workerId: null };

  it('says which machine each step runs on: its section\'s, else the job\'s', async () => {
    const { stepMachineId, runsElsewhere } = await import('./jobForm');
    const a = step('a');
    const b = step('b');
    const c = step('c');
    const state = form({ drafts: [a, b, c], groups: [far, near], stepGroups: { [a.key]: 'far', [b.key]: 'near' } });
    expect(stepMachineId(state, a.key)).toBe('holo');
    expect(stepMachineId(state, b.key)).toBe('local');
    expect(stepMachineId(state, c.key)).toBe('local');
    expect(runsElsewhere(far, 'local')).toBe(true);
    expect(runsElsewhere(near, 'local')).toBe(false);
    // A section set to the job's own machine is not "elsewhere".
    expect(runsElsewhere({ workerId: 'local' }, 'local')).toBe(false);
  });

  it('sends each section\'s machine in the save and notices a change of it', () => {
    const a = step('a');
    const state = form({ drafts: [a], groups: [far], stepGroups: { [a.key]: 'far' } });
    const built = buildJobInput(state);
    if ('error' in built) throw new Error(built.error);
    expect(built.input.groups).toEqual([{ id: undefined, key: 'far', name: 'Far', enabled: true, workerId: 'holo' }]);
    const moved = form({ drafts: [a], groups: [{ ...far, workerId: null }], stepGroups: { [a.key]: 'far' } });
    expect(changeSignature(moved)).not.toBe(changeSignature(state));
  });

  it('refuses a job that starts when files arrive with a step in a section on another machine', () => {
    const a = step('a');
    const b = step('b');
    const watching = form({ scheduleType: 'watch', drafts: [a, b], groups: [far, near], stepGroups: { [a.key]: 'far' } });
    expect(buildJobInput(watching)).toMatchObject({ error: expect.stringMatching(/when files arrive must keep all of its sections/) });
    // An empty section on another machine is harmless, and so is a section on the job's own machine.
    expect('error' in buildJobInput(form({ scheduleType: 'watch', drafts: [a, b], groups: [far, near], stepGroups: { [b.key]: 'near' } }))).toBe(false);
    expect('error' in buildJobInput({ ...watching, scheduleType: 'daily_at' })).toBe(false);
  });
});
