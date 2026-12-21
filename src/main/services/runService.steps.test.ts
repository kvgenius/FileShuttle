import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../database/sqlite';
import * as repo from '../database/repository';
import { initDatabase } from '../database/schema';
import { jobInput, mappingInput } from '../database/testUtils';
import { getLocalWorkerId } from '../database/workers';
import { listTree, makeTempDir, removeDir, writeFile } from '../engine/testUtils';
import { Hub, pickSteps } from '../hub/hub';
import { JobAlreadyRunningError } from '../worker/runExecutor';
import { startTestSystem, TestSystem } from '../worker/testUtils';
import type { HubToWorker, WorkerToHub } from '../../shared/workerProtocol';

vi.mock('../dbLocation', () => ({ getEffectiveDbPath: () => '' }));
vi.mock('../startupLog', () => ({ logStartupStep: () => undefined }));

let root: string;
let db: Database;
let system: TestSystem;

beforeEach(async () => {
  root = makeTempDir('fileshuttle-run-steps-');
  db = await initDatabase(path.join(root, 'fileshuttle.db'));
  system = await startTestSystem(db);
});
afterEach(() => {
  system.stop();
  db.close();
  removeDir(root);
});

async function sync(): Promise<void> {
  system.hub.syncSchedules();
  await system.flush();
}

const dir = (name: string) => path.join(root, name);

/**
 * Three steps, each moving its own file: "first" (a -> b, ungrouped), "second" (c -> d, in group g) and
 * "third" (e -> f, in group g). Options switch the group or a step off.
 */
async function threeStepJob(opts: { groupOn?: boolean; secondOn?: boolean; firstOn?: boolean } = {}) {
  writeFile(path.join(dir('a'), 'one.txt'));
  writeFile(path.join(dir('c'), 'two.txt'));
  writeFile(path.join(dir('e'), 'three.txt'));
  const jobId = repo.createJob(db, {
    ...jobInput('job', []),
    groups: [{ key: 'g', name: 'Group', enabled: opts.groupOn ?? true }],
    mappings: [
      mappingInput('first', dir('a'), dir('b'), { enabled: opts.firstOn ?? true }),
      { ...mappingInput('second', dir('c'), dir('d'), { enabled: opts.secondOn ?? true }), groupKey: 'g' },
      { ...mappingInput('third', dir('e'), dir('f')), groupKey: 'g' },
    ],
  });
  await sync();
  const job = repo.getJob(db, jobId)!;
  const [first, second, third] = job.steps;
  return { jobId, job, first, second, third, groupId: job.groups[0].id };
}

describe('running one step', () => {
  it('runs only that step and marks its history row as a single-step run', async () => {
    const { jobId, second } = await threeStepJob();
    const result = await system.hub.runSteps(jobId, { mappingIds: [second.id] });

    expect(result.filesMoved).toBe(1);
    expect(result.steps).toEqual([
      expect.objectContaining({ mappingId: second.id, mappingName: 'second', status: 'success', errorMessage: null }),
    ]);
    expect(listTree(dir('d'))).toEqual(['two.txt']);
    expect(listTree(dir('a'))).toEqual(['one.txt']);
    expect(listTree(dir('e'))).toEqual(['three.txt']);
    const runs = repo.listRuns(db, { jobId });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ mappingNameSnapshot: 'second', triggerType: 'manual', runScope: 'step' });
  });

  it('runs a step that is switched off, or in a switched-off group, when it is picked', async () => {
    const { jobId, first, third } = await threeStepJob({ firstOn: false, groupOn: false });
    const result = await system.hub.runSteps(jobId, { mappingIds: [third.id, first.id] });
    // In the job's order, not the order given.
    expect(result.steps.map((s) => s.mappingName)).toEqual(['first', 'third']);
    expect(listTree(dir('b'))).toEqual(['one.txt']);
    expect(listTree(dir('f'))).toEqual(['three.txt']);
    expect(listTree(dir('c'))).toEqual(['two.txt']);
  });

  it('does not count as the job last running in full, and a whole-job run is still unmarked', async () => {
    const { jobId, first } = await threeStepJob();
    await system.hub.runSteps(jobId, { mappingIds: [first.id] });
    await system.flush();
    expect(repo.getJob(db, jobId)!.lastRunAt).toBeNull();

    await system.hub.runJob(jobId, 'manual');
    await system.flush();
    expect(repo.getJob(db, jobId)!.lastRunAt).not.toBeNull();
    const whole = repo.listRuns(db, { jobId }).filter((r) => r.runScope === null);
    expect(whole.map((r) => r.mappingNameSnapshot).sort()).toEqual(['first', 'second', 'third']);
  });

  it('can be undone like any other run', async () => {
    const { jobId, first } = await threeStepJob();
    await system.hub.runSteps(jobId, { mappingIds: [first.id] });
    const [row] = repo.listRuns(db, { jobId });
    await system.hub.undo(row.id);
    await system.flush();
    expect(listTree(dir('a'))).toEqual(['one.txt']);
    expect(listTree(dir('b'))).toEqual([]);
    expect(repo.getRun(db, row.id)!.undoneByRunId).not.toBeNull();
  });

  it('marks the steps of a step-by-step session as such', async () => {
    const { jobId, first, second } = await threeStepJob();
    await system.hub.runSteps(jobId, { mappingIds: [first.id], stepper: true });
    await system.hub.runSteps(jobId, { mappingIds: [second.id], stepper: true });
    const runs = repo.listRuns(db, { jobId });
    expect(runs.map((r) => r.runScope)).toEqual(['stepper', 'stepper']);
    expect(runs.map((r) => r.mappingNameSnapshot).sort()).toEqual(['first', 'second']);
  });
});

describe('running one group', () => {
  it("runs the group's steps in job order even when the group is switched off, and nothing else", async () => {
    const { jobId, groupId } = await threeStepJob({ groupOn: false });
    const result = await system.hub.runSteps(jobId, { groupId });
    expect(result.steps.map((s) => s.mappingName)).toEqual(['second', 'third']);
    expect(listTree(dir('a'))).toEqual(['one.txt']);
    expect(listTree(dir('d'))).toEqual(['two.txt']);
    expect(listTree(dir('f'))).toEqual(['three.txt']);
    const runs = repo.listRuns(db, { jobId });
    expect(runs.every((r) => r.runScope === 'group')).toBe(true);
    // The group's steps are one chain, like the steps of a whole-job run.
    const second = runs.find((r) => r.mappingNameSnapshot === 'second')!;
    const third = runs.find((r) => r.mappingNameSnapshot === 'third')!;
    expect(third.triggeredByRunId).toBe(second.id);
  });

  it('skips a step of the group that is switched off itself, unless asked to include it', async () => {
    const { jobId, groupId } = await threeStepJob({ secondOn: false });
    const skipped = await system.hub.runSteps(jobId, { groupId });
    expect(skipped.steps.map((s) => s.mappingName)).toEqual(['third']);
    expect(listTree(dir('c'))).toEqual(['two.txt']);

    const included = await system.hub.runSteps(jobId, { groupId, includeSwitchedOff: true });
    expect(included.steps.map((s) => s.mappingName)).toEqual(['second', 'third']);
    expect(listTree(dir('d'))).toEqual(['two.txt']);
  });
});

describe('the run lock', () => {
  it('refuses part of a job while the whole job runs, and the whole job while part of it runs', async () => {
    const { jobId, first } = await threeStepJob();
    const whole = system.hub.runJob(jobId, 'manual');
    await expect(system.hub.runSteps(jobId, { mappingIds: [first.id] })).rejects.toBeInstanceOf(JobAlreadyRunningError);
    await whole;

    writeFile(path.join(dir('a'), 'again.txt'));
    const part = system.hub.runSteps(jobId, { mappingIds: [first.id] });
    await expect(system.hub.runJob(jobId, 'manual')).rejects.toBeInstanceOf(JobAlreadyRunningError);
    await part;
    // Free again afterwards.
    await expect(system.hub.runSteps(jobId, { mappingIds: [first.id] })).resolves.toBeDefined();
  });

  it('says plainly that the job is already running', async () => {
    const { jobId, first } = await threeStepJob();
    const whole = system.hub.runJob(jobId, 'manual');
    await expect(system.hub.runSteps(jobId, { mappingIds: [first.id] })).rejects.toThrow(/already running/);
    await whole;
  });
});

describe('what may be picked', () => {
  it('refuses a request that names nothing, both, or something not in the job', async () => {
    const { job, groupId } = await threeStepJob();
    expect(() => pickSteps(job, {})).toThrow(/either some steps or one section/);
    expect(() => pickSteps(job, { mappingIds: [job.steps[0].id], groupId })).toThrow(/either some steps or one section/);
    expect(() => pickSteps(job, { mappingIds: [] })).toThrow(/at least one step/);
    expect(() => pickSteps(job, { mappingIds: [999_999] })).toThrow(/no longer part of this job/);
    expect(() => pickSteps(job, { groupId: 999_999 })).toThrow(/section is no longer part/);
  });

  it('refuses a group whose steps are all switched off', async () => {
    const jobId = repo.createJob(db, {
      ...jobInput('j', []),
      groups: [{ key: 'g', name: 'Quiet', enabled: true }],
      mappings: [{ ...mappingInput('off', dir('a'), dir('b'), { enabled: false }), groupKey: 'g' }],
    });
    const job = repo.getJob(db, jobId)!;
    expect(() => pickSteps(job, { groupId: job.groups[0].id })).toThrow(/switched off/);
    expect(pickSteps(job, { groupId: job.groups[0].id, includeSwitchedOff: true })).toEqual({
      mappingIds: [job.steps[0].id],
      scope: 'group',
    });
  });
});

describe('a machine that only knows whole-job runs', () => {
  it('is told to update instead of being sent a command it does not know', async () => {
    system.stop();
    const hub = new Hub({ getDb: () => db });
    const workerId = getLocalWorkerId(db);
    const sent: HubToWorker[] = [];
    let deliver: (m: WorkerToHub) => void = () => undefined;
    hub.attachWorker(workerId, { send: (m) => sent.push(m), onMessage: (h) => (deliver = h) });
    deliver({ type: 'hello', workerId, appVersion: '1.0.0', protocolVersion: 4, scheduleVersion: 0 });
    const jobId = repo.createJob(db, jobInput('j', [mappingInput('m', dir('a'), dir('b'))]));
    const stepId = repo.getJob(db, jobId)!.steps[0].id;
    await expect(hub.runSteps(jobId, { mappingIds: [stepId] })).rejects.toThrow(/older File Shuttle/);
    expect(sent.some((m) => m.type === 'runSteps')).toBe(false);
  });
});
