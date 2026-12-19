import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FilterRule, MappingConfig } from '../../shared/types';
import { runMapping } from './mover';
import { listTree, makeMapping, makeTempDir, removeDir, writeFile } from './testUtils';

let root: string;
let src: string;
let dest: string;

beforeEach(() => {
  root = makeTempDir('fileshuttle-copynewer-');
  src = path.join(root, 'src');
  dest = path.join(root, 'dest');
  fs.mkdirSync(src);
  fs.mkdirSync(dest);
});
afterEach(() => removeDir(root));

const day = (n: number) => new Date(Date.UTC(2026, 0, n, 12));
const bakOnly: FilterRule[] = [{ field: 'extension', operator: 'equals', value: 'bak', group: 0 }];

const step = (extra: Partial<MappingConfig> = {}) =>
  makeMapping({ sourcePath: src, destPath: dest, actionType: 'copy', copyNewerOnly: true, ...extra });

const outcomeOf = (result: Awaited<ReturnType<typeof runMapping>>, name: string) =>
  result.fileOutcomes.find((o) => path.basename(o.sourcePath) === name);

describe('copy only newer', () => {
  it('copies only files newer than the newest file already in the destination', async () => {
    writeFile(path.join(dest, 'db-02.bak'), 'old', day(2));
    writeFile(path.join(src, 'db-01.bak'), 'a', day(1));
    writeFile(path.join(src, 'db-03.bak'), 'c', day(3));
    writeFile(path.join(src, 'db-04.bak'), 'd', day(4));

    const result = await runMapping(step());

    expect(listTree(dest)).toEqual(['db-02.bak', 'db-03.bak', 'db-04.bak']);
    expect(result.filesCopied).toBe(2);
    expect(outcomeOf(result, 'db-01.bak')).toMatchObject({ outcome: 'skipped', reason: 'not_newer' });
    // Copies keep their modified time, so the next run starts from db-04.
    expect(fs.statSync(path.join(dest, 'db-04.bak')).mtimeMs).toBe(day(4).getTime());
    expect(listTree(src)).toEqual(['db-01.bak', 'db-03.bak', 'db-04.bak']);
  });

  it('a second run copies nothing new', async () => {
    writeFile(path.join(src, 'db-01.bak'), 'a', day(1));
    writeFile(path.join(src, 'db-02.bak'), 'b', day(2));
    await runMapping(step());
    const again = await runMapping(step());
    expect(again.filesCopied).toBe(0);
    expect(again.fileOutcomes.every((o) => o.outcome === 'skipped')).toBe(true);
  });

  it('looks only at destination files that match the same filters', async () => {
    // A newer file of another kind in the destination must not hold the backups back.
    writeFile(path.join(dest, 'readme.txt'), 'x', day(9));
    writeFile(path.join(dest, 'db-02.bak'), 'old', day(2));
    writeFile(path.join(src, 'db-01.bak'), 'a', day(1));
    writeFile(path.join(src, 'db-03.bak'), 'c', day(3));
    writeFile(path.join(src, 'notes.txt'), 'n', day(10));

    const result = await runMapping(step({ filters: bakOnly }));

    expect(listTree(dest)).toEqual(['db-02.bak', 'db-03.bak', 'readme.txt']);
    expect(result.filesCopied).toBe(1);
    expect(outcomeOf(result, 'db-01.bak')?.reason).toBe('not_newer');
    expect(outcomeOf(result, 'notes.txt')).toBeUndefined(); // never matched the step's filters
  });

  it('copies every matching file when nothing in the destination matches', async () => {
    writeFile(path.join(dest, 'other.txt'), 'x', day(9));
    writeFile(path.join(src, 'db-01.bak'), 'a', day(1));
    writeFile(path.join(src, 'db-02.bak'), 'b', day(2));

    const result = await runMapping(step({ filters: bakOnly }));

    expect(result.filesCopied).toBe(2);
    expect(listTree(dest)).toEqual(['db-01.bak', 'db-02.bak', 'other.txt']);
  });

  it('copies every matching file when the destination does not exist yet', async () => {
    const fresh = path.join(root, 'not-yet');
    writeFile(path.join(src, 'db-01.bak'), 'a', day(1));
    writeFile(path.join(src, 'db-02.bak'), 'b', day(2));

    const result = await runMapping(step({ destPath: fresh }));

    expect(result.filesCopied).toBe(2);
    expect(listTree(fresh)).toEqual(['db-01.bak', 'db-02.bak']);
  });

  it('skips a file that already exists in the destination, whatever the conflict policy', async () => {
    // Same name already there (older): it is not replaced, renamed or copied again.
    writeFile(path.join(dest, 'db.bak'), 'already here', day(1));
    writeFile(path.join(src, 'db.bak'), 'newer content', day(5));

    for (const conflictPolicy of ['overwrite', 'auto_rename', 'skip'] as const) {
      const result = await runMapping(step({ conflictPolicy }), { backupOverwritten: false });
      expect(result.fileOutcomes).toEqual([
        expect.objectContaining({ outcome: 'skipped', reason: 'exists_at_destination' }),
      ]);
    }
    expect(fs.readFileSync(path.join(dest, 'db.bak'), 'utf8')).toBe('already here');
    expect(listTree(dest)).toEqual(['db.bak']);
  });

  it('with subfolders on, counts destination subfolders and keeps the relative layout', async () => {
    writeFile(path.join(dest, '2026', 'db-05.bak'), 'old', day(5));
    writeFile(path.join(src, '2026', 'db-04.bak'), 'a', day(4));
    writeFile(path.join(src, '2026', 'db-06.bak'), 'b', day(6));

    const result = await runMapping(step({ recursive: true }));

    expect(result.filesCopied).toBe(1);
    expect(listTree(dest)).toEqual(['2026/db-05.bak', '2026/db-06.bak']);
  });

  it('with subfolders off, ignores files in destination subfolders', async () => {
    writeFile(path.join(dest, 'archive', 'db-09.bak'), 'old', day(9));
    writeFile(path.join(src, 'db-04.bak'), 'a', day(4));

    const result = await runMapping(step({ recursive: false }));

    expect(result.filesCopied).toBe(1);
  });

  it('preview reports exactly what the run then does, and changes nothing', async () => {
    writeFile(path.join(dest, 'db-02.bak'), 'old', day(2));
    writeFile(path.join(dest, 'db-03.bak'), 'old', day(1));
    writeFile(path.join(src, 'db-01.bak'), 'a', day(1));
    writeFile(path.join(src, 'db-03.bak'), 'c', day(3));
    writeFile(path.join(src, 'db-04.bak'), 'd', day(4));

    const preview = await runMapping(step(), { dryRun: true });
    expect(listTree(dest)).toEqual(['db-02.bak', 'db-03.bak']);
    const real = await runMapping(step());

    expect(preview.fileOutcomes).toEqual(real.fileOutcomes);
    expect(real.filesCopied).toBe(1);
    expect(outcomeOf(real, 'db-01.bak')?.reason).toBe('not_newer');
    expect(outcomeOf(real, 'db-03.bak')?.reason).toBe('exists_at_destination');
    expect(outcomeOf(real, 'db-04.bak')?.outcome).toBe('copied');
  });

  it('is off by default: a plain copy step copies older files too', async () => {
    writeFile(path.join(dest, 'db-02.bak'), 'old', day(2));
    writeFile(path.join(src, 'db-01.bak'), 'a', day(1));

    const result = await runMapping(step({ copyNewerOnly: undefined }));

    expect(result.filesCopied).toBe(1);
  });

  it('is ignored for actions other than copy', async () => {
    writeFile(path.join(dest, 'db-02.bak'), 'old', day(2));
    writeFile(path.join(src, 'db-01.bak'), 'a', day(1));

    const result = await runMapping(step({ actionType: 'move' }));

    expect(result.filesMoved).toBe(1);
    expect(listTree(src)).toEqual([]);
  });
});
