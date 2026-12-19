import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../database/sqlite';
import * as repo from '../database/repository';
import { initDatabase } from '../database/schema';
import { jobInput, mappingInput } from '../database/testUtils';
import { listTree, makeTempDir, removeDir, writeFile } from '../engine/testUtils';
import { startTestSystem, TestSystem } from '../worker/testUtils';

vi.mock('../dbLocation', () => ({ getEffectiveDbPath: () => '' }));
vi.mock('../startupLog', () => ({ logStartupStep: () => undefined }));

let root: string;
let db: Database;
let system: TestSystem;

beforeEach(async () => {
  root = makeTempDir('fileshuttle-run-groups-');
  db = await initDatabase(path.join(root, 'fileshuttle.db'));
  system = await startTestSystem(db);
});
afterEach(() => {
  system.stop();
  db.close();
  removeDir(root);
});

/** Sends the worker the changed schedule, as the app does after every save. */
async function sync(): Promise<void> {
  system.hub.syncSchedules();
  await system.flush();
}

describe('running a job with step groups', () => {
  it('skips every step of a switched-off group, runs the rest, and runs them again once the group is on', async () => {
    const a = path.join(root, 'a');
    const b = path.join(root, 'b');
    const c = path.join(root, 'c');
    const d = path.join(root, 'd');
    writeFile(path.join(a, 'one.txt'));
    writeFile(path.join(c, 'two.txt'));
    const jobId = repo.createJob(db, {
      ...jobInput('j', []),
      groups: [{ key: 'g', name: 'Paused', enabled: false }],
      mappings: [
        { ...mappingInput('grouped', a, b), groupKey: 'g' },
        mappingInput('ungrouped', c, d),
      ],
    });
    await sync();

    const preview = await system.hub.previewJob(jobId);
    expect(preview.steps.map((s) => s.mappingId)).toEqual([repo.getJob(db, jobId)!.steps[1].id]);

    const first = await system.hub.runJob(jobId, 'manual');
    expect(first.filesMoved).toBe(1);
    expect(listTree(a)).toEqual(['one.txt']);
    expect(listTree(d)).toEqual(['two.txt']);
    expect(repo.listRuns(db, { jobId }).map((r) => r.mappingNameSnapshot)).toEqual(['ungrouped']);

    repo.setGroupEnabled(db, repo.getJob(db, jobId)!.groups[0].id, true);
    await sync();
    const second = await system.hub.runJob(jobId, 'manual');
    expect(second.filesMoved).toBe(1);
    expect(listTree(b)).toEqual(['one.txt']);
  });

  it('still skips a step that is off itself when its group is on', async () => {
    const a = path.join(root, 'a');
    writeFile(path.join(a, 'one.txt'));
    const jobId = repo.createJob(db, {
      ...jobInput('j', []),
      groups: [{ key: 'g', name: 'On', enabled: true }],
      mappings: [{ ...mappingInput('off', a, path.join(root, 'b'), { enabled: false }), groupKey: 'g' }],
    });
    await sync();
    const result = await system.hub.runJob(jobId, 'manual');
    expect(result.fileOutcomes).toEqual([]);
    expect(listTree(a)).toEqual(['one.txt']);
  });
});
