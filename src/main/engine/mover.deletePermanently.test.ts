import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PERMANENT_DELETE_REASON, planUndo } from '../../shared/undoPlan';
import { runMapping } from './mover';
import { listTree, makeMapping, makeTempDir, removeDir, writeFile } from './testUtils';

let root: string;
let src: string;
let trashed: string[];

beforeEach(() => {
  root = makeTempDir('fileshuttle-delperm-');
  src = path.join(root, 'src');
  fs.mkdirSync(src);
  trashed = [];
});
afterEach(() => removeDir(root));

const trash = async (p: string) => {
  trashed.push(p);
  fs.unlinkSync(p);
};
const failingTrash = async () => {
  throw new Error('Failed to perform delete operation');
};

describe('delete permanently', () => {
  it('removes the files outright, without touching the trash', async () => {
    writeFile(path.join(src, 'a.gpg'));
    writeFile(path.join(src, 'b.gpg'));
    const result = await runMapping(makeMapping({ sourcePath: src, actionType: 'delete', deletePermanently: true }), { trash });
    expect(result.filesDeleted).toBe(2);
    expect(trashed).toEqual([]);
    expect(listTree(src)).toEqual([]);
    expect(result.fileOutcomes.every((o) => o.outcome === 'deleted' && o.reason === PERMANENT_DELETE_REASON)).toBe(true);
  });

  it('works where the Recycle Bin does not (a network share)', async () => {
    writeFile(path.join(src, 'a.gpg'));
    const result = await runMapping(makeMapping({ sourcePath: src, actionType: 'delete', deletePermanently: true }), {
      trash: failingTrash,
    });
    expect(result.filesErrored).toBe(0);
    expect(result.filesDeleted).toBe(1);
    expect(listTree(src)).toEqual([]);
  });

  it('is off unless asked for: a delete step still needs the trash', async () => {
    writeFile(path.join(src, 'a.gpg'));
    const result = await runMapping(makeMapping({ sourcePath: src, actionType: 'delete' }), { trash: failingTrash });
    expect(result.filesErrored).toBe(1);
    expect(result.filesDeleted).toBe(0);
    expect(listTree(src)).toEqual(['a.gpg']);
    const explicitlyOff = await runMapping(makeMapping({ sourcePath: src, actionType: 'delete', deletePermanently: false }), {
      trash: failingTrash,
    });
    expect(explicitlyOff.filesErrored).toBe(1);
    expect(listTree(src)).toEqual(['a.gpg']);
  });

  it('removes nothing in a dry run, but reports what it would delete for good', async () => {
    writeFile(path.join(src, 'a.gpg'));
    const result = await runMapping(makeMapping({ sourcePath: src, actionType: 'delete', deletePermanently: true }), {
      trash,
      dryRun: true,
    });
    expect(result.filesDeleted).toBe(1);
    expect(result.fileOutcomes[0].reason).toBe(PERMANENT_DELETE_REASON);
    expect(listTree(src)).toEqual(['a.gpg']);
  });

  it('still honours keep-newest, so a prune keeps the newest files', async () => {
    const day = (n: number) => new Date(Date.UTC(2026, 0, n, 12));
    writeFile(path.join(src, 'old.gpg'), 'o', day(1));
    writeFile(path.join(src, 'mid.gpg'), 'm', day(2));
    writeFile(path.join(src, 'new.gpg'), 'n', day(3));
    const result = await runMapping(
      makeMapping({ sourcePath: src, actionType: 'delete', deletePermanently: true, keepNewest: 2 }),
      { trash: failingTrash }
    );
    expect(result.filesDeleted).toBe(1);
    expect(listTree(src)).toEqual(['mid.gpg', 'new.gpg']);
  });

  it('is ignored by other actions', async () => {
    writeFile(path.join(src, 'a.txt'));
    const dest = path.join(root, 'dest');
    fs.mkdirSync(dest);
    await runMapping(makeMapping({ sourcePath: src, destPath: dest, actionType: 'copy', deletePermanently: true }), { trash });
    expect(listTree(src)).toEqual(['a.txt']);
    expect(listTree(dest)).toEqual(['a.txt']);
  });
});

describe('undo of a permanent delete', () => {
  it('is never offered as a restore', () => {
    const plan = planUndo(
      [
        { sourcePath: '/s/a', destPath: null, outcome: 'deleted', reason: PERMANENT_DELETE_REASON, sizeBytes: 1 },
        { sourcePath: '/s/b', destPath: null, outcome: 'deleted', reason: null, sizeBytes: 1 },
      ],
      false
    );
    expect(plan.actions.map((a) => a.outcome.sourcePath)).toEqual(['/s/b']);
    expect(plan.notUndoable.map((n) => n.outcome.sourcePath)).toEqual(['/s/a']);
  });
});
