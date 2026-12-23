import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateMappingInput } from '../../shared/validation';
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
  dir = makeTempDir('fileshuttle-delperm-db-');
  dbPath = path.join(dir, 'fileshuttle.db');
});
afterEach(() => {
  db?.close();
  db = null;
  removeDir(dir);
});

const columnsOf = (d: Database) => queryAll(d, 'PRAGMA table_info(mappings)').map((r) => String(r.name));
const deleteStep = (name: string, extra = {}) => mappingInput(name, 'C:\\in', '', { actionType: 'delete', ...extra });

describe('delete_permanently column', () => {
  it('is on a fresh database, and a step saved without the field is off', async () => {
    db = await initDatabase(dbPath);
    expect(columnsOf(db)).toContain('delete_permanently');
    const jobId = repo.createJob(db, jobInput('j', [deleteStep('plain')]));
    expect(repo.getJob(db, jobId)!.steps[0].deletePermanently).toBe(false);
  });

  it('is added off to a database from before the option existed', async () => {
    db = await initDatabase(dbPath);
    const jobId = repo.createJob(db, jobInput('j', [deleteStep('old')]));
    db.exec('ALTER TABLE mappings DROP COLUMN delete_permanently');
    db.close();

    db = await initDatabase(dbPath);
    expect(columnsOf(db)).toContain('delete_permanently');
    expect(repo.getJob(db, jobId)!.steps[0]).toMatchObject({ name: 'old', deletePermanently: false });
  });

  it('round-trips through create, update, clone and the runnable config', async () => {
    db = await initDatabase(dbPath);
    const jobId = repo.createJob(db, jobInput('j', [deleteStep('prune', { deletePermanently: true })]));
    const step = repo.getJob(db, jobId)!.steps[0];
    expect(step.deletePermanently).toBe(true);
    expect(repo.toMappingConfig(step).deletePermanently).toBe(true);

    const cloneId = repo.cloneJob(db, jobId);
    expect(repo.getJob(db, cloneId)!.steps[0].deletePermanently).toBe(true);

    // Left out of an update (an older client): the saved value stays.
    const { deletePermanently: _left, ...withoutField } = deleteStep('prune');
    repo.updateJob(db, jobId, jobInput('j', [{ ...withoutField, id: step.id }]));
    expect(repo.getJob(db, jobId)!.steps[0].deletePermanently).toBe(true);

    // Switched off on purpose.
    repo.updateJob(db, jobId, jobInput('j', [{ ...deleteStep('prune', { deletePermanently: false }), id: step.id }]));
    expect(repo.getJob(db, jobId)!.steps[0].deletePermanently).toBe(false);
  });
});

describe('validation', () => {
  it('accepts a boolean and refuses anything else', () => {
    const base = deleteStep('x');
    expect(validateMappingInput({ ...base, deletePermanently: true })).toBeNull();
    expect(validateMappingInput({ ...base, deletePermanently: 'yes' as unknown as boolean })).toMatch(/true or false/);
  });
});
