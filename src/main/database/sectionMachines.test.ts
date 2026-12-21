import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from './sqlite';
import { initDatabase } from './schema';
import * as repo from './repository';
import { createRemoteWorker, getLocalWorkerId, getScheduleVersion, revokeWorker } from './workers';
import { queryAll, run } from './dbHelpers';
import { jobInput, mappingInput } from './testUtils';
import { makeTempDir, removeDir } from '../engine/testUtils';
import { WATCH_SPANS_MACHINES_MESSAGE } from '../../shared/stepMachines';

vi.mock('../dbLocation', () => ({ getEffectiveDbPath: () => '' }));
vi.mock('../startupLog', () => ({ logStartupStep: () => undefined }));

let root: string;
let db: Database;
let dbPath: string;
let pc: string;
let holo: string;

beforeEach(async () => {
  root = makeTempDir('fileshuttle-section-machines-');
  dbPath = path.join(root, 'fileshuttle.db');
  db = await initDatabase(dbPath);
  pc = getLocalWorkerId(db);
  holo = createRemoteWorker(db, { name: 'Holocron', tokenHash: 'h' }, new Date().toISOString()).id;
});
afterEach(() => {
  db.close();
  removeDir(root);
});

const twoStepJob = (extra = {}) =>
  repo.createJob(
    db,
    jobInput('j', [mappingInput('a', '/a', '/b'), { ...mappingInput('b', '/c', '/d'), groupKey: 'g' }], {
      groups: [{ key: 'g', name: 'Prune', enabled: true, workerId: holo }],
      ...extra,
    })
  );

describe('the section machine column', () => {
  it('is added as a new step, leaves every existing section on the job\'s machine, and survives opening again', async () => {
    // A database from before sections had machines: drop the column the way an older build never had it.
    const jobId = repo.createJob(db, jobInput('old', [mappingInput('a', '/a', '/b')], { groups: [{ key: 'g', name: 'Old', enabled: true }] }));
    run(db, 'ALTER TABLE step_groups DROP COLUMN worker_id');
    expect(queryAll(db, 'PRAGMA table_info(step_groups)').map((c) => c.name)).not.toContain('worker_id');
    db.close();

    db = await initDatabase(dbPath);

    expect(queryAll(db, 'PRAGMA table_info(step_groups)').map((c) => c.name)).toContain('worker_id');
    expect(repo.getJob(db, jobId)!.groups).toMatchObject([{ name: 'Old', workerId: null }]);
    // Running it again changes nothing.
    db.close();
    db = await initDatabase(dbPath);
    expect(repo.getJob(db, jobId)!.groups[0].workerId).toBeNull();
  });
});

describe('saving a section with a machine', () => {
  it('stores it on create, returns it from get and list, and keeps it when a save leaves it out', () => {
    const jobId = twoStepJob();
    expect(repo.getJob(db, jobId)!.groups[0].workerId).toBe(holo);
    expect(repo.listJobs(db)[0].groups[0].workerId).toBe(holo);
    const [group] = repo.getJob(db, jobId)!.groups;

    // An older client: the section is listed without a machine, and so is a plain rename.
    repo.updateGroup(db, group.id, { name: 'Prune!' });
    expect(repo.getJob(db, jobId)!.groups[0]).toMatchObject({ name: 'Prune!', workerId: holo });
    repo.updateJob(db, jobId, {
      ...jobInput('j', undefined as never),
      mappings: undefined,
      groups: [{ id: group.id, name: 'Prune!!', enabled: true }],
    });
    expect(repo.getJob(db, jobId)!.groups[0]).toMatchObject({ name: 'Prune!!', workerId: holo });

    // null puts it back on the job's machine; a machine moves it.
    repo.updateGroup(db, group.id, { workerId: null });
    expect(repo.getJob(db, jobId)!.groups[0].workerId).toBeNull();
    repo.updateGroup(db, group.id, { workerId: holo });
    expect(repo.getJob(db, jobId)!.groups[0].workerId).toBe(holo);
  });

  it('adds a section with a machine and moves a step into it', () => {
    const jobId = repo.createJob(db, jobInput('j', [mappingInput('a', '/a', '/b')]));
    const group = repo.addGroup(db, jobId, { name: 'Far', workerId: holo });
    const [step] = repo.getJob(db, jobId)!.steps;
    repo.setMappingGroup(db, step.id, group);
    expect(repo.effectiveWorkerOfMapping(db, step.id)).toBe(holo);
    expect(repo.getMapping(db, step.id)!.workerId).toBe(pc); // the row still belongs to the job's machine
  });

  it('refuses a machine that is unknown or removed, with a clear message', () => {
    const jobId = twoStepJob();
    const [group] = repo.getJob(db, jobId)!.groups;
    expect(() => repo.updateGroup(db, group.id, { workerId: 'nope' })).toThrow(/Prune.*that machine does not exist/);
    expect(() => repo.addGroup(db, jobId, { name: 'X', workerId: 'nope' })).toThrow(/does not exist/);
    expect(() => repo.createJob(db, jobInput('k', [mappingInput('a', '/a', '/b')], { groups: [{ key: 'g', name: 'G', enabled: true, workerId: 'nope' }] }))).toThrow(/does not exist/);
    expect(() => repo.updateGroup(db, group.id, { workerId: 5 as never })).toThrow(/not a machine/);
    revokeWorker(db, holo, new Date().toISOString());
    expect(() => repo.addGroup(db, jobId, { name: 'Y', workerId: holo })).toThrow(/has been removed/);
    // Nothing was half-saved.
    expect(repo.getJob(db, jobId)!.groups.map((g) => g.name)).toEqual(['Prune']);
  });

  it('refuses a job that starts when files arrive with a section on another machine, whichever way it is saved', () => {
    const jobId = twoStepJob({ scheduleType: 'daily_at', scheduleDailyTimes: ['09:00'] });
    const [group] = repo.getJob(db, jobId)!.groups;
    const watch = (job: ReturnType<typeof repo.getJob>) => ({ ...jobInput(job!.name, undefined as never), scheduleType: 'watch' as const, mappings: undefined });
    expect(() => repo.updateJob(db, jobId, watch(repo.getJob(db, jobId)))).toThrow(WATCH_SPANS_MACHINES_MESSAGE);
    expect(() => repo.createJob(db, jobInput('w', [mappingInput('a', '/a', '/b'), { ...mappingInput('b', '/c', '/d'), groupKey: 'g' }], { scheduleType: 'watch', groups: [{ key: 'g', name: 'G', enabled: true, workerId: holo }] }))).toThrow(WATCH_SPANS_MACHINES_MESSAGE);
    expect(repo.getJob(db, jobId)!.scheduleType).toBe('daily_at');

    // On the job's own machine a watch job is fine, and cannot then be pointed elsewhere or have a step moved there.
    const own = repo.createJob(db, jobInput('own', [mappingInput('a', '/a', '/b')], { scheduleType: 'watch' }));
    const far = repo.addGroup(db, own, { name: 'Far', workerId: holo });
    const [step] = repo.getJob(db, own)!.steps;
    expect(() => repo.setMappingGroup(db, step.id, far)).toThrow(WATCH_SPANS_MACHINES_MESSAGE);
    const near = repo.addGroup(db, own, { name: 'Near' });
    repo.setMappingGroup(db, step.id, near);
    expect(() => repo.updateGroup(db, near, { workerId: holo })).toThrow(WATCH_SPANS_MACHINES_MESSAGE);
    expect(repo.getJob(db, own)!.groups.find((g) => g.id === near)!.workerId).toBeNull();
    void group;
  });

  it('copies a job with its sections\' machines', () => {
    const jobId = twoStepJob();
    const copy = repo.getJob(db, repo.cloneJob(db, jobId))!;
    expect(copy.groups.map((g) => g.workerId)).toEqual([holo]);
  });
});

describe('what each machine is sent', () => {
  it('raises the schedule version of every machine that runs a step of the job', () => {
    const jobId = twoStepJob();
    const [group] = repo.getJob(db, jobId)!.groups;
    const before = { pc: getScheduleVersion(db, pc), holo: getScheduleVersion(db, holo) };
    repo.updateGroup(db, group.id, { name: 'Renamed' });
    expect(getScheduleVersion(db, pc)).toBeGreaterThan(before.pc);
    expect(getScheduleVersion(db, holo)).toBeGreaterThan(before.holo);

    // Moving the section away from the Holocron tells the Holocron too, so it drops its copy.
    const mid = { pc: getScheduleVersion(db, pc), holo: getScheduleVersion(db, holo) };
    repo.updateGroup(db, group.id, { workerId: null });
    expect(getScheduleVersion(db, holo)).toBeGreaterThan(mid.holo);
    expect(getScheduleVersion(db, pc)).toBeGreaterThan(mid.pc);
  });

  it('lists, for a machine, the jobs of other machines with sections on it, holding only its steps', () => {
    const jobId = twoStepJob();
    repo.createJob(db, jobInput('mine', [mappingInput('x', '/x', '/y')], { workerId: holo }));
    const forHolo = repo.listJobsWithSectionsOn(db, holo);
    expect(forHolo.map((j) => [j.id, j.steps.map((s) => s.name)])).toEqual([[jobId, ['b']]]);
    expect(repo.listJobsWithSectionsOn(db, pc)).toEqual([]);
    // An empty section sends nothing.
    const [group] = repo.getJob(db, jobId)!.groups;
    repo.setMappingGroup(db, repo.getJob(db, jobId)!.steps[1].id, null);
    expect(repo.listJobsWithSectionsOn(db, holo)).toEqual([]);
    expect(repo.countSectionsOn(db, holo)).toBe(1);
    void group;
  });

  it('lets a machine report only on the jobs and steps that are its own to run', () => {
    const jobId = twoStepJob();
    const [a, b] = repo.getJob(db, jobId)!.steps;
    expect(repo.workerMayReportOnJob(db, pc, jobId)).toBe(true);
    expect(repo.workerMayReportOnJob(db, holo, jobId)).toBe(true);
    const stranger = createRemoteWorker(db, { name: 'Other', tokenHash: 'o' }, new Date().toISOString()).id;
    expect(repo.workerMayReportOnJob(db, stranger, jobId)).toBe(false);
    expect(repo.workerMayReportOnMapping(db, holo, b.id)).toBe(true);
    expect(repo.workerMayReportOnMapping(db, holo, a.id)).toBe(false);
    expect(repo.workerMayReportOnMapping(db, stranger, b.id)).toBe(false);
  });
});
