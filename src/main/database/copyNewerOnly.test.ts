import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobRecord } from '../../shared/types';
import { validateMappingInput } from '../../shared/validation';
import { createHandlers } from '../api/handlers';
import { makeTempDir, removeDir } from '../engine/testUtils';
import { queryAll } from './dbHelpers';
import * as repo from './repository';
import { initDatabase } from './schema';
import type { Database } from './sqlite';
import { jobInput, mappingInput } from './testUtils';

vi.mock('../dbLocation', () => ({ getEffectiveDbPath: () => '' }));
vi.mock('../startupLog', () => ({ logStartupStep: () => undefined }));

let dir: string;
let dbPath: string;
let db: Database | null = null;

beforeEach(() => {
  dir = makeTempDir('fileshuttle-copynewer-db-');
  dbPath = path.join(dir, 'fileshuttle.db');
});
afterEach(() => {
  db?.close();
  db = null;
  removeDir(dir);
});

const columnsOf = (d: Database) => queryAll(d, 'PRAGMA table_info(mappings)').map((r) => String(r.name));
const copyStep = (name: string, extra = {}) => mappingInput(name, 'C:\\in', 'C:\\out', { actionType: 'copy', ...extra });

describe('copy_newer_only column', () => {
  it('is on a fresh database, and a mapping saved without the field is off', async () => {
    db = await initDatabase(dbPath);
    expect(columnsOf(db)).toContain('copy_newer_only');
    const jobId = repo.createJob(db, jobInput('j', [copyStep('plain')]));
    expect(repo.getJob(db, jobId)!.steps[0].copyNewerOnly).toBe(false);
  });

  it('is added off to a database from before the option existed', async () => {
    db = await initDatabase(dbPath);
    const jobId = repo.createJob(db, jobInput('j', [copyStep('old')]));
    db.exec('ALTER TABLE mappings DROP COLUMN copy_newer_only');
    db.close();

    db = await initDatabase(dbPath);
    expect(columnsOf(db)).toContain('copy_newer_only');
    expect(repo.getJob(db, jobId)!.steps[0]).toMatchObject({ name: 'old', copyNewerOnly: false });
  });

  it('round-trips through create, update, clone and the runnable config', async () => {
    db = await initDatabase(dbPath);
    const jobId = repo.createJob(db, jobInput('j', [copyStep('backups', { copyNewerOnly: true })]));
    const step = repo.getJob(db, jobId)!.steps[0];
    expect(step.copyNewerOnly).toBe(true);
    expect(repo.toMappingConfig(step).copyNewerOnly).toBe(true);

    const cloneId = repo.cloneJob(db, jobId);
    expect(repo.getJob(db, cloneId)!.steps[0].copyNewerOnly).toBe(true);

    // An update that leaves the field out (an older client) keeps it.
    repo.updateMapping(db, step.id, copyStep('renamed'));
    expect(repo.getMapping(db, step.id)).toMatchObject({ name: 'renamed', copyNewerOnly: true });

    repo.updateMapping(db, step.id, copyStep('renamed', { copyNewerOnly: false }));
    expect(repo.getMapping(db, step.id)?.copyNewerOnly).toBe(false);

    // Saving the whole job with its mappings works the same way.
    repo.updateJob(db, jobId, { ...jobInput('j', [{ ...copyStep('renamed', { copyNewerOnly: true }), id: step.id }]) });
    expect(repo.getMapping(db, step.id)?.copyNewerOnly).toBe(true);
  });
});

describe('copyNewerOnly over the API (jobs:get, jobs:addMapping, jobs:updateMapping)', () => {
  it('is readable in jobs:get and settable through addMapping and updateMapping', async () => {
    db = await initDatabase(dbPath);
    const handlers = createHandlers({ getDb: () => db!, reloadJobs: vi.fn(), getVersion: () => '9.9.9' });
    const jobId = handlers['jobs:create'](jobInput('j', [copyStep('first')])) as number;
    const added = handlers['jobs:addMapping'](jobId, copyStep('backups', { copyNewerOnly: true })) as number;

    const job = handlers['jobs:get'](jobId) as JobRecord;
    expect(job.steps.map((s) => [s.name, s.copyNewerOnly])).toEqual([
      ['first', false],
      ['backups', true],
    ]);

    handlers['jobs:updateMapping'](added, copyStep('backups', { copyNewerOnly: false }));
    expect((handlers['jobs:get'](jobId) as JobRecord).steps[1].copyNewerOnly).toBe(false);

    expect(() => handlers['jobs:addMapping'](jobId, copyStep('bad', { copyNewerOnly: 'yes' }))).toThrow(
      /Copy only newer must be true or false/
    );
  });
});

describe('validation', () => {
  it('accepts true, false or nothing, and refuses anything else', () => {
    expect(validateMappingInput(copyStep('a'))).toBeNull();
    expect(validateMappingInput(copyStep('a', { copyNewerOnly: true }))).toBeNull();
    expect(validateMappingInput(copyStep('a', { copyNewerOnly: false }))).toBeNull();
    expect(validateMappingInput(copyStep('a', { copyNewerOnly: 1 }))).toMatch(/true or false/);
  });
});
