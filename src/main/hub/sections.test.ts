import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../database/sqlite';
import * as repo from '../database/repository';
import { initDatabase } from '../database/schema';
import { createRemoteWorker, getLocalWorkerId } from '../database/workers';
import { jobInput, mappingInput } from '../database/testUtils';
import { listTree, makeTempDir, removeDir, writeFile } from '../engine/testUtils';
import { runSettings } from '../settings/appSettings';
import { AllowedFolders } from '../worker/allowedFolders';
import { startInProcessWorker, InProcessSystem } from '../worker/inProcess';
import { flushMessages } from '../worker/testUtils';
import { JobAlreadyRunningError } from '../worker/runExecutor';
import { Hub, HubEndpoint, RunRefusedError } from './hub';
import type { JobRecord } from '../../shared/types';
import type { HubToWorker, WorkerToHub } from '../../shared/workerProtocol';

vi.mock('../dbLocation', () => ({ getEffectiveDbPath: () => '' }));
vi.mock('../startupLog', () => ({ logStartupStep: () => undefined }));

let root: string;
let db: Database;
let hub: Hub;
let localId: string;
let holocronId: string;
let local: InProcessSystem;
let holocron: InProcessSystem | null;

const dir = (...parts: string[]) => path.join(root, ...parts);

async function start(options: { holocron?: 'online' | 'offline' | 'refuses' } = {}) {
  hub = new Hub({ getDb: () => db });
  localId = getLocalWorkerId(db);
  holocronId = createRemoteWorker(db, { name: 'Holocron', tokenHash: 'h' }, new Date().toISOString()).id;
  const common = { appVersion: '0.0.0-test', readRunSettings: () => runSettings.read(db) };
  local = startInProcessWorker(hub, { workerId: localId, ...common });
  holocron = null;
  if (options.holocron !== 'offline') {
    holocron = startInProcessWorker(hub, {
      workerId: holocronId,
      ...common,
      // "refuses": a machine that allows no folder, so every step handed to it is refused.
      ...(options.holocron === 'refuses' ? { allowedFolders: new AllowedFolders([]) } : {}),
    });
  }
  await flushMessages();
}

/**
 * Party Games Backup in small: fetch (this PC) -> prune section (Holocron) -> tail (this PC).
 *   fetch: in -> mid     prune: mid -> pruned     tail: pruned -> out
 */
function makeJob(extra: Partial<Parameters<typeof jobInput>[2]> = {}): number {
  writeFile(dir('in', 'a.txt'), 'A');
  return repo.createJob(
    db,
    jobInput(
      'Party Games Backup',
      [
        mappingInput('fetch', dir('in'), dir('mid')),
        { ...mappingInput('prune', dir('mid'), dir('pruned')), groupKey: 'prune' },
        mappingInput('tail', dir('pruned'), dir('out')),
      ],
      { groups: [{ key: 'prune', name: 'Prune Holocron', enabled: true, workerId: holocronId }], ...extra }
    )
  );
}

beforeEach(async () => {
  root = makeTempDir('fileshuttle-sections-');
  db = await initDatabase(path.join(root, 'fileshuttle.db'));
});
afterEach(() => {
  local?.stop();
  holocron?.stop();
  db.close();
  removeDir(root);
});

const rowsOf = (jobId: number) => repo.listRuns(db, { jobId }).sort((a, b) => a.id - b.id);

describe('a run whose sections are on different machines', () => {
  it('runs the parts in job order, each on its own machine, as one run in the history', async () => {
    await start();
    const jobId = makeJob();

    const result = await hub.runJob(jobId, 'manual');

    // The file went through all three steps in order, so each part started only after the one before had ended.
    expect(listTree(dir('out'))).toEqual(['a.txt']);
    expect(listTree(dir('in'))).toEqual([]);
    expect(result.stoppedBecause).toBeNull();
    const pc = repo.getJob(db, jobId)!.workerId === localId ? result.segments![0].workerName : '';
    expect(result.segments?.map((s) => [s.workerName, s.stepCount, s.stepsRun, s.state])).toEqual([
      [pc, 1, 1, 'ok'],
      ['Holocron', 1, 1, 'ok'],
      [pc, 1, 1, 'ok'],
    ]);
    const rows = rowsOf(jobId);
    // Each step is recorded by the machine that ran it ...
    expect(rows.map((r) => [r.mappingNameSnapshot, r.workerId])).toEqual([
      ['fetch', localId],
      ['prune', holocronId],
      ['tail', localId],
    ]);
    // ... and the parts follow each other, so the three read as one run (a normal job run has the same chain).
    expect(rows.map((r) => r.triggeredByRunId)).toEqual([null, rows[0].id, rows[1].id]);
    expect(rows.every((r) => r.jobId === jobId && r.runScope === null && r.triggerType === 'manual')).toBe(true);
    expect(repo.getJobStats(db, jobId).runCount).toBe(1);
    expect(repo.getJob(db, jobId)!.lastRunAt).not.toBeNull();
  });

  it('runs a part only on the machine it belongs to', async () => {
    await start();
    const jobId = makeJob();
    await hub.runJob(jobId, 'manual');
    // The step of the Holocron's section is in the Holocron's copy of the job and nowhere else on this PC's worker.
    const copy = (holocron!.worker as unknown as { schedule: { segmentJobs: JobRecord[] } }).schedule.segmentJobs;
    expect(copy.map((j) => [j.id, j.steps.map((s) => s.name)])).toEqual([[jobId, ['prune']]]);
    expect(local.worker.listEnabledJobs().map((j) => j.id)).toEqual([jobId]);
    expect(holocron!.worker.listEnabledJobs()).toEqual([]);
  });

  it('stops after the first part that fails and does not start later parts', async () => {
    await start({ holocron: 'refuses' });
    const jobId = makeJob();

    const result = await hub.runJob(jobId, 'manual');

    expect(result.segments?.map((s) => s.state)).toEqual(['ok', 'failed', 'notRun']);
    expect(result.stoppedBecause).toMatch(/Holocron/);
    expect(result.stoppedBecause).toMatch(/rest was not run/);
    // The first part ran, the failing one touched nothing, the last one never started.
    expect(listTree(dir('mid'))).toEqual(['a.txt']);
    expect(fs.existsSync(dir('out'))).toBe(false);
    expect(rowsOf(jobId).map((r) => [r.mappingNameSnapshot, r.status])).toEqual([
      ['fetch', 'success'],
      ['prune', 'error'],
    ]);
    // A run that stopped is not "the job's last run".
    expect(repo.getJob(db, jobId)!.lastRunAt).toBeNull();
  });

  it('refuses before starting anything when a needed machine is offline, naming it', async () => {
    await start({ holocron: 'offline' });
    const jobId = makeJob();

    await expect(hub.runJob(jobId, 'manual')).rejects.toThrow(/"Holocron" is offline/);
    await expect(hub.runJob(jobId, 'scheduled')).rejects.toBeInstanceOf(RunRefusedError);

    expect(listTree(dir('in'))).toEqual(['a.txt']); // not even the first part ran
    expect(rowsOf(jobId)).toEqual([]);
    expect(repo.listRuns(db)).toEqual([]);
    // Not queued either: "Run now" for a job like this is refused, not remembered.
    expect(hub.getActiveRuns()).toEqual([]);
  });

  it('refuses a machine that speaks an older protocol, and never sends it a job it would not understand', async () => {
    hub = new Hub({ getDb: () => db });
    localId = getLocalWorkerId(db);
    holocronId = createRemoteWorker(db, { name: 'Holocron', tokenHash: 'h' }, new Date().toISOString()).id;
    local = startInProcessWorker(hub, { workerId: localId, appVersion: '0.0.0-test', readRunSettings: () => runSettings.read(db) });
    holocron = null;
    // A scripted machine that says it speaks protocol 5.
    const sent: HubToWorker[] = [];
    let report: (message: WorkerToHub) => void = () => undefined;
    const endpoint: HubEndpoint = { send: (m) => void sent.push(m), onMessage: (h) => (report = h) };
    hub.attachWorker(holocronId, endpoint);
    report({ type: 'hello', workerId: holocronId, appVersion: '1.0.0', protocolVersion: 5, scheduleVersion: 0 });
    await flushMessages();
    const jobId = makeJob();
    // A job of the old machine's own that spans machines would be run by it whole: it is never sent that.
    const ownId = repo.createJob(
      db,
      jobInput('own', [mappingInput('x', dir('p'), dir('q')), { ...mappingInput('y', dir('q'), dir('r')), groupKey: 's' }], {
        workerId: holocronId,
        groups: [{ key: 's', name: 'S', enabled: true, workerId: localId }],
      })
    );

    await expect(hub.runJob(jobId, 'manual')).rejects.toThrow(/older File Shuttle/);

    hub.syncSchedules();
    const schedule = sent.filter((m) => m.type === 'schedule').pop() as Extract<HubToWorker, { type: 'schedule' }>;
    expect(schedule.schedule.jobs.map((j) => j.id)).not.toContain(ownId);
    expect(schedule.schedule.mappings.map((m) => m.name)).toEqual([]);
    expect('segmentJobs' in schedule.schedule).toBe(false);
    expect(listTree(dir('in'))).toEqual(['a.txt']);
  });

  it('holds one run lock for the whole job while it moves between machines', async () => {
    await start();
    const jobId = makeJob();
    const first = hub.runJob(jobId, 'manual');
    await expect(hub.runJob(jobId, 'manual')).rejects.toBeInstanceOf(JobAlreadyRunningError);
    await expect(hub.runSteps(jobId, { mappingIds: [repo.getJob(db, jobId)!.steps[0].id] })).rejects.toBeInstanceOf(JobAlreadyRunningError);
    await first;
    // After it ends the lock is free again.
    writeFile(dir('in', 'b.txt'), 'B');
    await expect(hub.runJob(jobId, 'manual')).resolves.toMatchObject({ stoppedBecause: null });
  });

  it('stops before the next part when the run is cancelled', async () => {
    await start();
    const jobId = makeJob();
    const run = hub.runJob(jobId, 'manual');
    await hub.cancelJob(jobId);
    const result = await run;
    expect(result.cancelled).toBe(true);
    expect(result.segments?.some((s) => s.state === 'notRun')).toBe(true);
    expect(fs.existsSync(dir('out'))).toBe(false);
  });

  it('takes a scheduled run of its machine (the worker asks the hub) through the same path', async () => {
    await start();
    const jobId = makeJob();
    await hub.syncSchedules();
    await flushMessages();
    // The worker's own scheduler fires: it may not run the job alone, so the hub runs it in parts.
    const handedOff = await local.worker.runJob(jobId, 'scheduled');
    expect(handedOff.filesMoved).toBe(0);
    for (let i = 0; i < 200 && !fs.existsSync(dir('out', 'a.txt')); i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(listTree(dir('out'))).toEqual(['a.txt']);
    expect(rowsOf(jobId).map((r) => [r.mappingNameSnapshot, r.triggerType, r.workerId])).toEqual([
      ['fetch', 'scheduled', localId],
      ['prune', 'scheduled', holocronId],
      ['tail', 'scheduled', localId],
    ]);
    // The job's machine is told it ran, so a catch-up after sleep does not run it again.
    await flushMessages();
    const lastRunOnWorker = local.worker.listEnabledJobs().find((j) => j.id === jobId)!.lastRunAt;
    expect(lastRunOnWorker).toBe(repo.getJob(db, jobId)!.lastRunAt);
    expect(lastRunOnWorker).not.toBeNull();
  });

  it('never lets a machine run a step that is not its own', async () => {
    await start();
    const jobId = makeJob();
    hub.syncSchedules();
    await flushMessages();
    // Straight to the job's own machine, bypassing the hub's routing: it refuses the whole job.
    await expect(local.worker.executor.runJob(jobId, 'manual')).rejects.toThrow(/only the hub can run it/);
    // Asked for a step of the Holocron's section, this PC refuses it too.
    const prune = repo.getJob(db, jobId)!.steps.find((s) => s.name === 'prune')!;
    await expect(local.worker.executor.runSteps(jobId, [prune.id], 'step')).rejects.toThrow(/runs on another machine/);
    // And the Holocron cannot be asked for this PC's step (it does not even have it).
    const fetch = repo.getJob(db, jobId)!.steps.find((s) => s.name === 'fetch')!;
    await expect(holocron!.worker.executor.runSteps(jobId, [fetch.id], 'step')).rejects.toThrow(/no longer part of this job/);
    expect(listTree(dir('in'))).toEqual(['a.txt']);
  });
});

describe('a job that stays on its own machine', () => {
  it('runs as it always has: one machine, no parts, no hub walking', async () => {
    await start();
    writeFile(dir('in', 'a.txt'));
    const jobId = repo.createJob(
      db,
      jobInput('plain', [mappingInput('one', dir('in'), dir('mid')), { ...mappingInput('two', dir('mid'), dir('out')), groupKey: 'g' }], {
        // A section "set" to the job's own machine, and one with no machine: both the job's machine.
        groups: [{ key: 'g', name: 'G', enabled: true, workerId: localId }],
      })
    );
    const result = await hub.runJob(jobId, 'manual');
    expect(result.segments).toBeUndefined();
    expect(result.stoppedBecause).toBeUndefined();
    expect(listTree(dir('out'))).toEqual(['a.txt']);
    expect(rowsOf(jobId).map((r) => r.workerId)).toEqual([localId, localId]);
    expect(repo.getJob(db, jobId)!.lastRunAt).not.toBeNull();
    // The other machine never heard of it.
    expect((holocron!.worker as unknown as { schedule: { segmentJobs?: JobRecord[] } }).schedule.segmentJobs).toEqual([]);
  });

  it('is not held up by an offline machine it does not use', async () => {
    await start({ holocron: 'offline' });
    writeFile(dir('in', 'a.txt'));
    const jobId = repo.createJob(db, jobInput('plain', [mappingInput('one', dir('in'), dir('out'))]));
    await expect(hub.runJob(jobId, 'manual')).resolves.toMatchObject({ filesMoved: 1 });
  });
});

describe('running one step or one section of a job with sections on other machines', () => {
  it('runs a section on its own machine', async () => {
    await start();
    const jobId = makeJob();
    // Put the file where the prune step expects it.
    writeFile(dir('mid', 'm.txt'), 'M');
    const groupId = repo.getJob(db, jobId)!.groups[0].id;

    const result = await hub.runSteps(jobId, { groupId });

    expect(result.steps.map((s) => s.mappingName)).toEqual(['prune']);
    expect(listTree(dir('pruned'))).toEqual(['m.txt']);
    const rows = rowsOf(jobId);
    expect(rows.map((r) => [r.mappingNameSnapshot, r.workerId, r.runScope])).toEqual([['prune', holocronId, 'group']]);
    expect(result.segments?.map((s) => [s.workerName, s.state])).toEqual([['Holocron', 'ok']]);
    // A part of a job is not a full run: the job's last run is untouched.
    expect(repo.getJob(db, jobId)!.lastRunAt).toBeNull();
    // And it can be undone on the machine that ran it.
    await hub.undo(rows[0].id);
    expect(listTree(dir('mid'))).toEqual(['m.txt']);
    const undo = repo.listRuns(db, { jobId }).find((r) => r.triggerType === 'undo')!;
    expect(undo.workerId).toBe(holocronId);
  });

  it('runs a picked set of steps on several machines as parts, in job order', async () => {
    await start();
    const jobId = makeJob();
    const ids = repo.getJob(db, jobId)!.steps.map((s) => s.id);

    // Picked out of order: they still run in the job's order, each on its machine.
    const result = await hub.runSteps(jobId, { mappingIds: [ids[2], ids[0], ids[1]] });

    expect(result.steps.map((s) => s.mappingName)).toEqual(['fetch', 'prune', 'tail']);
    expect(listTree(dir('out'))).toEqual(['a.txt']);
    expect(rowsOf(jobId).map((r) => [r.mappingNameSnapshot, r.workerId, r.runScope])).toEqual([
      ['fetch', localId, 'step'],
      ['prune', holocronId, 'step'],
      ['tail', localId, 'step'],
    ]);
  });

  it('refuses a section whose machine is offline, with the machine named, before running anything', async () => {
    await start({ holocron: 'offline' });
    const jobId = makeJob();
    const groupId = repo.getJob(db, jobId)!.groups[0].id;
    await expect(hub.runSteps(jobId, { groupId })).rejects.toThrow(/"Holocron" is offline/);
    expect(repo.listRuns(db)).toEqual([]);
  });
});

describe('previews of a job with sections on other machines', () => {
  it('looks at each step on the machine it runs on, in job order', async () => {
    await start();
    const jobId = makeJob();
    writeFile(dir('mid', 'm.txt'), 'M');
    const preview = await hub.previewJob(jobId);
    expect(preview.steps.map((s) => s.totalOutcomes)).toHaveLength(3);
    // The same step, asked about on its own, is looked at on the Holocron.
    const prune = repo.getJob(db, jobId)!.steps.find((s) => s.name === 'prune')!;
    expect(repo.effectiveWorkerOfMapping(db, prune.id)).toBe(holocronId);
    await expect(hub.previewMapping(repo.toMappingConfig(prune), holocronId)).resolves.toMatchObject({ totalOutcomes: 1 });
  });
});
