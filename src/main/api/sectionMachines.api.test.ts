import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../database/sqlite';
import { initDatabase } from '../database/schema';
import * as repo from '../database/repository';
import { createRemoteWorker, getLocalWorkerId, saveWorkerSettings } from '../database/workers';
import { jobInput, mappingInput } from '../database/testUtils';
import { listTree, makeTempDir, removeDir, writeFile } from '../engine/testUtils';
import { Hub } from '../hub/hub';
import { runSettings } from '../settings/appSettings';
import { startInProcessWorker, InProcessSystem } from '../worker/inProcess';
import { flushMessages } from '../worker/testUtils';
import { createHandlers } from './handlers';
import type { JobRecord, RunStepsResult, StepGroup } from '../../shared/types';
import { WATCH_SPANS_MACHINES_MESSAGE } from '../../shared/stepMachines';

vi.mock('../dbLocation', () => ({ getEffectiveDbPath: () => '' }));
vi.mock('../startupLog', () => ({ logStartupStep: () => undefined }));

let root: string;
let db: Database;
let pc: string;
let holo: string;
let systems: InProcessSystem[] = [];

const dir = (...parts: string[]) => path.join(root, ...parts);

async function setup() {
  const hub = new Hub({ getDb: () => db });
  const common = { appVersion: '0.0.0-test', readRunSettings: () => runSettings.read(db) };
  systems = [
    startInProcessWorker(hub, { workerId: pc, ...common }),
    startInProcessWorker(hub, { workerId: holo, ...common }),
  ];
  await flushMessages();
  return createHandlers({ getDb: () => db, hub, reloadJobs: () => undefined, getVersion: () => '9.9.9' });
}

beforeEach(async () => {
  root = makeTempDir('fileshuttle-section-api-');
  db = await initDatabase(path.join(root, 'fileshuttle.db'));
  pc = getLocalWorkerId(db);
  holo = createRemoteWorker(db, { name: 'Holocron', tokenHash: 'h' }, new Date().toISOString()).id;
});
afterEach(() => {
  systems.forEach((s) => s.stop());
  systems = [];
  db.close();
  removeDir(root);
});

const create = (input: object) =>
  ({ ...jobInput('j', []), workerId: pc, ...input }) as ReturnType<typeof jobInput>;

describe('sections with a machine, as an API client sees them', () => {
  it('round-trips workerId through create, get, list, addGroup and updateGroup, and keeps it when left out', async () => {
    const h = await setup();
    const id = h['jobs:create'](
      create({
        mappings: [mappingInput('a', '/data/a', '/data/b'), { ...mappingInput('b', '/data/c', '/data/d'), groupKey: 'g' }],
        groups: [{ key: 'g', name: 'Prune', enabled: true, workerId: holo }],
      })
    ) as number;
    const job = h['jobs:get'](id) as JobRecord;
    expect(job.groups).toMatchObject([{ name: 'Prune', workerId: holo }]);
    expect((h['jobs:list']() as JobRecord[])[0].groups[0].workerId).toBe(holo);

    const added = h['jobs:addGroup'](id, { name: 'Plain' }) as number;
    expect((h['jobs:get'](id) as JobRecord).groups.find((g) => g.id === added)!.workerId).toBeNull();
    const withMachine = h['jobs:addGroup'](id, { name: 'Far', workerId: holo }) as number;
    expect((h['jobs:get'](id) as JobRecord).groups.find((g) => g.id === withMachine)!.workerId).toBe(holo);

    // Left out of an update (an older client): kept. Named null: back on the job's machine.
    const group = job.groups[0];
    expect((h['jobs:updateGroup'](group.id, { name: 'Prune 2' }) as StepGroup).workerId).toBe(holo);
    expect((h['jobs:updateGroup'](group.id, { workerId: null }) as StepGroup).workerId).toBeNull();
    expect((h['jobs:updateGroup'](group.id, { workerId: holo }) as StepGroup).workerId).toBe(holo);

    // A whole-job save that does not mention the machine keeps it.
    const saved = h['jobs:update'](id, {
      ...create({}),
      workerId: undefined,
      mappings: undefined,
      groups: job.groups.map((g) => ({ id: g.id, name: g.name, enabled: g.enabled })).concat([]),
    }) as JobRecord;
    expect(saved.groups.map((g) => g.workerId)).toEqual([holo]);
  });

  it('refuses a machine that does not exist, and a watch job with a section on another machine', async () => {
    const h = await setup();
    const input = (workerId: string, extra = {}) =>
      create({
        mappings: [mappingInput('a', '/data/a', '/data/b'), { ...mappingInput('b', '/data/c', '/data/d'), groupKey: 'g' }],
        groups: [{ key: 'g', name: 'Prune', enabled: true, workerId }],
        ...extra,
      });
    expect(() => h['jobs:create'](input('nope'))).toThrow(/that machine does not exist/);
    expect(() => h['jobs:create'](input(holo, { scheduleType: 'watch' }))).toThrow(WATCH_SPANS_MACHINES_MESSAGE);
    expect(h['jobs:list']()).toEqual([]);
  });

  it('checks a step\'s folders against the machine of its section', async () => {
    const h = await setup();
    // The Holocron allows only /data; this PC (a local machine) allows everything.
    saveWorkerSettings(
      db,
      holo,
      { version: 1, name: 'Holocron', pause: { paused: false, by: null, since: null }, allowedFolders: [{ path: '/data', mode: 'read-write', deletes: true }], approvers: [] },
      new Date().toISOString()
    );
    const base = {
      mappings: [mappingInput('a', '/anywhere/a', '/anywhere/b'), { ...mappingInput('b', '/data/c', '/data/d'), groupKey: 'g' }],
      groups: [{ key: 'g', name: 'Prune', enabled: true, workerId: holo }],
    };
    const id = h['jobs:create'](create(base)) as number;
    // A step outside the Holocron's folders put in the Holocron's section is refused, on its own machine's rules.
    const [a] = (h['jobs:get'](id) as JobRecord).steps;
    const groupId = (h['jobs:get'](id) as JobRecord).groups[0].id;
    expect(() => h['jobs:setMappingGroup'](a.id, groupId)).toThrow(/outside the folders "Holocron" allows/);
    expect(() => h['jobs:updateMapping'](a.id, mappingInput('a', '/anywhere/a', '/anywhere/b', { groupId }))).toThrow(/outside the folders "Holocron" allows/);
    expect(() => h['jobs:addMapping'](id, mappingInput('n', '/anywhere/x', '/anywhere/y', { groupId }))).toThrow(/outside/);
    expect(() =>
      h['jobs:create'](create({ ...base, mappings: [mappingInput('a', '/anywhere/a', '/anywhere/b'), { ...mappingInput('b', '/elsewhere/c', '/data/d'), groupKey: 'g' }] }))
    ).toThrow(/Mapping 2 \(b\).*outside the folders "Holocron" allows/);
    // Moving a section to a machine whose rules refuse its steps is refused too; the saved machine stays.
    const plain = h['jobs:addGroup'](id, { name: 'Plain' }) as number;
    h['jobs:setMappingGroup'](a.id, plain);
    expect(() => h['jobs:updateGroup'](plain, { workerId: holo })).toThrow(/outside the folders "Holocron" allows/);
    expect((h['jobs:get'](id) as JobRecord).groups.find((g) => g.id === plain)!.workerId).toBeNull();
    // A step on this PC's own machine is not held to the Holocron's list.
    expect(h['jobs:addMapping'](id, mappingInput('ok', '/anywhere/x', '/anywhere/y'))).toBeGreaterThan(0);
  });

  it('runs a section on its machine through jobs:runSteps', async () => {
    const h = await setup();
    writeFile(dir('mid', 'm.txt'), 'M');
    const id = h['jobs:create'](
      create({
        mappings: [mappingInput('fetch', dir('in'), dir('mid')), { ...mappingInput('prune', dir('mid'), dir('pruned')), groupKey: 'g' }],
        groups: [{ key: 'g', name: 'Prune', enabled: true, workerId: holo }],
      })
    ) as number;
    const groupId = (h['jobs:get'](id) as JobRecord).groups[0].id;

    const result = (await h['jobs:runSteps'](id, { groupId })) as RunStepsResult;

    expect(result.steps.map((s) => s.mappingName)).toEqual(['prune']);
    expect(listTree(dir('pruned'))).toEqual(['m.txt']);
    expect(repo.listRuns(db, { jobId: id }).map((r) => [r.mappingNameSnapshot, r.workerId])).toEqual([['prune', holo]]);
  });

  it('will not remove a machine that a section still runs on', async () => {
    const h = await setup();
    const id = h['jobs:create'](
      create({
        mappings: [mappingInput('a', '/data/a', '/data/b'), { ...mappingInput('b', '/data/c', '/data/d'), groupKey: 'g' }],
        groups: [{ key: 'g', name: 'Prune', enabled: true, workerId: holo }],
      })
    ) as number;
    expect(() => h['workers:remove'](holo)).toThrow(/still set as the machine of 1 section/);
    h['jobs:updateGroup']((h['jobs:get'](id) as JobRecord).groups[0].id, { workerId: null });
    expect(() => h['workers:remove'](holo)).not.toThrow();
  });
});
