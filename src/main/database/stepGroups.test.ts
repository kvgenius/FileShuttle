import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from './sqlite';
import { initDatabase } from './schema';
import * as repo from './repository';
import { getScheduleVersion, getLocalWorkerId } from './workers';
import { queryAll, run } from './dbHelpers';
import { jobInput, mappingInput } from './testUtils';
import { makeTempDir, removeDir } from '../engine/testUtils';

vi.mock('../dbLocation', () => ({ getEffectiveDbPath: () => '' }));
vi.mock('../startupLog', () => ({ logStartupStep: () => undefined }));

let root: string;
let db: Database;
let dbPath: string;

beforeEach(async () => {
  root = makeTempDir('fileshuttle-groups-');
  dbPath = path.join(root, 'fileshuttle.db');
  db = await initDatabase(dbPath);
});
afterEach(() => {
  db.close();
  removeDir(root);
});

const steps = (jobId: number) => repo.getJob(db, jobId)!.steps.map((s) => [s.name, s.groupId]);

describe('step groups in the database', () => {
  it('has the table and column, and keeps groups when the database is opened again', async () => {
    const columns = queryAll(db, 'PRAGMA table_info(mappings)').map((r) => String(r.name));
    expect(columns).toContain('group_id');
    const jobId = repo.createJob(
      db,
      jobInput('j', [mappingInput('a', '/a', '/b')], { groups: [{ key: 'x', name: 'X', enabled: false }] })
    );
    db.close();
    db = await initDatabase(dbPath);
    expect(repo.getJob(db, jobId)!.groups).toMatchObject([{ name: 'X', enabled: false, sortOrder: 0, jobId }]);
  });

  it('creates a job with groups, and puts its steps in them by key', () => {
    const jobId = repo.createJob(db, {
      ...jobInput('j', []),
      groups: [
        { key: 'morning', name: ' Morning ', enabled: true },
        { key: 'night', name: 'Night', enabled: false },
      ],
      mappings: [
        { ...mappingInput('a', '/a', '/b'), groupKey: 'morning' },
        { ...mappingInput('b', '/c', '/d'), groupKey: 'night' },
        mappingInput('c', '/e', '/f'),
      ],
    });
    const job = repo.getJob(db, jobId)!;
    expect(job.groups.map((g) => [g.name, g.enabled])).toEqual([
      ['Morning', true],
      ['Night', false],
    ]);
    const [morning, night] = job.groups;
    expect(steps(jobId)).toEqual([
      ['a', morning.id],
      ['b', night.id],
      ['c', null],
    ]);
  });

  it('adds, renames, switches and removes groups, and moves steps between them, raising the schedule version', () => {
    const jobId = repo.createJob(db, jobInput('j', [mappingInput('a', '/a', '/b'), mappingInput('b', '/c', '/d')]));
    const [a, b] = repo.getJob(db, jobId)!.steps;
    const worker = getLocalWorkerId(db);
    let version = getScheduleVersion(db, worker);
    const bumped = () => {
      const now = getScheduleVersion(db, worker);
      const changed = now > version;
      version = now;
      return changed;
    };

    const g1 = repo.addGroup(db, jobId, { name: 'One' });
    expect(bumped()).toBe(true);
    const g2 = repo.addGroup(db, jobId, { name: 'Two', enabled: false });
    expect(repo.getJob(db, jobId)!.groups.map((g) => [g.id, g.enabled, g.sortOrder])).toEqual([
      [g1, true, 0],
      [g2, false, 1],
    ]);
    expect(() => repo.addGroup(db, jobId, { name: 'one' })).toThrow(/already has a section called "one"/);
    expect(() => repo.addGroup(db, jobId, { name: '  ' })).toThrow(/needs a name/);

    repo.setMappingGroup(db, a.id, g1);
    repo.setMappingGroup(db, b.id, g2);
    expect(bumped()).toBe(true);
    expect(steps(jobId)).toEqual([
      ['a', g1],
      ['b', g2],
    ]);

    expect(repo.updateGroup(db, g1, { name: 'First' })).toMatchObject({ id: g1, name: 'First', enabled: true });
    repo.setGroupEnabled(db, g1, false);
    expect(bumped()).toBe(true);
    expect(repo.getGroup(db, g1)).toMatchObject({ name: 'First', enabled: false });
    // A group switch never rewrites the steps' own switches.
    expect(repo.getJob(db, jobId)!.steps.every((s) => s.enabled)).toBe(true);

    // Saving a step without a groupId keeps its group; null takes it out.
    repo.updateMapping(db, a.id, mappingInput('a!', '/a', '/b'));
    expect(repo.getMapping(db, a.id)!.groupId).toBe(g1);
    repo.updateMapping(db, a.id, mappingInput('a!', '/a', '/b', { groupId: null }));
    expect(repo.getMapping(db, a.id)!.groupId).toBeNull();
    repo.updateMapping(db, a.id, mappingInput('a!', '/a', '/b', { groupId: g2 }));
    expect(repo.getMapping(db, a.id)!.groupId).toBe(g2);

    // A new step can go straight into a group.
    const c = repo.addMapping(db, jobId, mappingInput('c', '/e', '/f', { groupId: g1 }));
    expect(repo.getMapping(db, c)!.groupId).toBe(g1);

    // Removing a group keeps its steps, ungrouped.
    repo.removeGroup(db, g2);
    expect(bumped()).toBe(true);
    expect(steps(jobId)).toEqual([
      ['a!', null],
      ['b', null],
      ['c', g1],
    ]);
    expect(repo.getJob(db, jobId)!.groups.map((g) => [g.id, g.sortOrder])).toEqual([[g1, 0]]);
    expect(() => repo.removeGroup(db, g2)).toThrow(/no longer exists/);
  });

  it('never puts a step in another job’s group', () => {
    const one = repo.createJob(db, jobInput('one', [mappingInput('a', '/a', '/b')]));
    const two = repo.createJob(db, jobInput('two', [mappingInput('b', '/c', '/d')]));
    const foreign = repo.addGroup(db, two, { name: 'Theirs' });
    const step = repo.getJob(db, one)!.steps[0];
    expect(() => repo.setMappingGroup(db, step.id, foreign)).toThrow(/not part of this job/);
    expect(() => repo.addMapping(db, one, mappingInput('x', '/x', '/y', { groupId: foreign }))).toThrow(/not part of this job/);
    expect(() => repo.updateMapping(db, step.id, mappingInput('a', '/a', '/b', { groupId: foreign }))).toThrow(
      /not part of this job/
    );
    expect(() =>
      repo.updateJob(db, one, { ...jobInput('one', []), groups: [{ id: foreign, name: 'Mine now', enabled: true }] })
    ).toThrow(/not part of this job/);
  });

  it('makes a job save match its groups list, and leaves groups alone without one', () => {
    const jobId = repo.createJob(db, jobInput('j', [mappingInput('a', '/a', '/b'), mappingInput('b', '/c', '/d')]));
    const keep = repo.addGroup(db, jobId, { name: 'Keep' });
    const drop = repo.addGroup(db, jobId, { name: 'Drop' });
    const [a, b] = repo.getJob(db, jobId)!.steps;
    repo.setMappingGroup(db, a.id, keep);
    repo.setMappingGroup(db, b.id, drop);

    // No groups in the save: groups and memberships stay (steps without groupId/groupKey keep theirs).
    repo.updateJob(db, jobId, {
      ...jobInput('j', []),
      mappings: [
        { ...mappingInput('a', '/a', '/b'), id: a.id },
        { ...mappingInput('b', '/c', '/d'), id: b.id },
      ],
    });
    expect(steps(jobId)).toEqual([
      ['a', keep],
      ['b', drop],
    ]);

    // With groups: Keep is renamed and switched off, Drop is removed, New is added and takes both steps by key/id.
    repo.updateJob(db, jobId, {
      ...jobInput('j', []),
      groups: [
        { key: 'new', name: 'New', enabled: true },
        { id: keep, name: 'Kept', enabled: false },
      ],
      mappings: [
        { ...mappingInput('a', '/a', '/b'), id: a.id, groupKey: String(keep) },
        { ...mappingInput('b', '/c', '/d'), id: b.id, groupKey: 'new' },
        { ...mappingInput('c', '/e', '/f'), groupKey: null },
      ],
    });
    const job = repo.getJob(db, jobId)!;
    const created = job.groups.find((g) => g.name === 'New')!;
    expect(job.groups.map((g) => [g.name, g.enabled, g.sortOrder])).toEqual([
      ['New', true, 0],
      ['Kept', false, 1],
    ]);
    expect(repo.getGroup(db, drop)).toBeNull();
    expect(steps(jobId)).toEqual([
      ['a', keep],
      ['b', created.id],
      ['c', null],
    ]);

    expect(() =>
      repo.updateJob(db, jobId, { ...jobInput('j', []), groups: [{ name: 'Same', enabled: true }, { name: 'same', enabled: true }] })
    ).toThrow(/already has a section called "same"/);
    expect(() =>
      repo.updateJob(db, jobId, {
        ...jobInput('j', []),
        mappings: [{ ...mappingInput('a', '/a', '/b'), id: a.id, groupKey: 'nope' }],
      })
    ).toThrow(/names a section that is not part of this job/);
  });

  it('copies groups with a cloned job, and deletes them with the job', () => {
    const jobId = repo.createJob(db, {
      ...jobInput('j', []),
      groups: [{ key: 'g', name: 'G', enabled: false }],
      mappings: [{ ...mappingInput('a', '/a', '/b'), groupKey: 'g' }, mappingInput('b', '/c', '/d')],
    });
    const copyId = repo.cloneJob(db, jobId);
    const original = repo.getJob(db, jobId)!;
    const copy = repo.getJob(db, copyId)!;
    expect(copy.groups).toHaveLength(1);
    expect(copy.groups[0]).toMatchObject({ name: 'G', enabled: false, jobId: copyId });
    expect(copy.groups[0].id).not.toBe(original.groups[0].id);
    expect(copy.steps.map((s) => s.groupId)).toEqual([copy.groups[0].id, null]);

    repo.deleteJob(db, copyId);
    expect(queryAll(db, 'SELECT id FROM step_groups WHERE job_id = ?', [copyId])).toEqual([]);
    expect(repo.getJob(db, jobId)!.groups).toHaveLength(1);
  });

  it('repairs a step that points at a missing group when the database is opened', async () => {
    const jobId = repo.createJob(db, jobInput('j', [mappingInput('a', '/a', '/b')]));
    const step = repo.getJob(db, jobId)!.steps[0];
    db.exec('PRAGMA foreign_keys = OFF');
    run(db, 'UPDATE mappings SET group_id = 12345 WHERE id = ?', [step.id]);
    db.close();
    db = await initDatabase(dbPath);
    expect(repo.getMapping(db, step.id)!.groupId).toBeNull();
  });
});
