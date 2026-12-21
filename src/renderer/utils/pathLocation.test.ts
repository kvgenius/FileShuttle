import { describe, expect, it } from 'vitest';
import { assignLocationColors, buildPlaces, editorPlaces, LOCATION_COLOR_COUNT, pathLocation, uncHost } from './pathLocation';

const pc = { id: 'w-pc', name: 'KVG PC 5070TI' };
const holocron = { id: 'w-holo', name: 'holocron' };
const machines = [holocron, pc];

describe('uncHost', () => {
  it('reads the host of a UNC path, either slash', () => {
    expect(uncHost('\\\\holocron.taila417da.ts.net\\gameshell-backup-drop\\card-judge')).toBe('holocron.taila417da.ts.net');
    expect(uncHost('//nas/share/x')).toBe('nas');
    expect(uncHost('\\\\192.168.68.110\\housed-backups')).toBe('192.168.68.110');
    expect(uncHost('\\\\server')).toBe('server');
  });

  it('is null for local paths and Windows device paths', () => {
    expect(uncHost('C:\\Users\\me')).toBeNull();
    expect(uncHost('/home/me')).toBeNull();
    expect(uncHost('\\\\?\\C:\\long\\path')).toBeNull();
    expect(uncHost('\\\\.\\pipe\\x')).toBeNull();
    expect(uncHost('')).toBeNull();
  });
});

describe('pathLocation', () => {
  it('puts a local path on the job machine', () => {
    expect(pathLocation('C:\\Users\\kgerp\\Downloads', pc, machines)).toEqual({ key: 'machine:w-pc', label: 'KVG PC 5070TI' });
    expect(pathLocation('/srv/inbox', holocron, machines)).toEqual({ key: 'machine:w-holo', label: 'holocron' });
  });

  it('matches a share host to a paired machine by its first name label', () => {
    expect(pathLocation('\\\\holocron.taila417da.ts.net\\drop\\x', pc, machines)).toEqual({ key: 'machine:w-holo', label: 'holocron' });
    expect(pathLocation('\\\\HOLOCRON\\drop', pc, machines).key).toBe('machine:w-holo');
    expect(pathLocation('\\\\kvg-pc-5070ti\\c$', holocron, machines).key).toBe('machine:w-pc');
  });

  it('keeps an unknown share host as its own place', () => {
    expect(pathLocation('\\\\192.168.68.110\\housed-backups', pc, machines)).toEqual({ key: 'host:192.168.68.110', label: '192.168.68.110' });
    expect(pathLocation('\\\\nas.lan\\media', pc, machines)).toEqual({ key: 'host:nas', label: 'nas' });
  });

  it('recognises Google Drive for desktop folders', () => {
    const drive = { key: 'cloud:gdrive', label: 'Google Drive' };
    expect(pathLocation('G:\\.shortcut-targets-by-id\\1wyk\\Card Judge Database Backups', pc, machines)).toEqual(drive);
    expect(pathLocation('G:\\My Drive\\backups', pc, machines)).toEqual(drive);
    expect(pathLocation('G:\\Shared drives\\Team', pc, machines)).toEqual(drive);
    expect(pathLocation('D:\\My Drives\\x', pc, machines).key).toBe('machine:w-pc');
  });

  it('falls back to "This machine" when the job machine is unknown', () => {
    expect(pathLocation('C:\\x', null, [])).toEqual({ key: 'machine:?', label: 'This machine' });
  });
});

describe('assignLocationColors', () => {
  it('colors machines first in order, then other places by name, and repeats past the palette', () => {
    const colors = assignLocationColors(machines, ['host:zeta', 'cloud:gdrive', 'machine:w-pc', 'host:zeta']);
    expect(colors.get('machine:w-holo')).toBe(0);
    expect(colors.get('machine:w-pc')).toBe(1);
    expect(colors.get('cloud:gdrive')).toBe(2);
    expect(colors.get('host:zeta')).toBe(3);

    const many = assignLocationColors([], Array.from({ length: LOCATION_COLOR_COUNT + 1 }, (_, i) => `host:h${String(i).padStart(2, '0')}`));
    expect(many.get(`host:h${String(LOCATION_COLOR_COUNT).padStart(2, '0')}`)).toBe(0);
  });

  it('gives a machine the same color whatever the jobs use', () => {
    expect(assignLocationColors(machines, []).get('machine:w-pc')).toBe(assignLocationColors(machines, ['host:a', 'host:b']).get('machine:w-pc'));
  });
});

describe('editorPlaces', () => {
  const drive = 'G:\\.shortcut-targets-by-id\\1wyk\\Card Judge Database Backups';
  const share = '\\\\holocron.taila417da.ts.net\\gameshell-backup-drop\\card-judge';
  const other = { id: 1, workerId: 'w-pc', steps: [{ sourcePath: 'C:\\Users\\kgerp\\Downloads', destPath: '\\\\nas\\inbox', actionType: 'move' }] };
  const saved = { id: 6, workerId: 'w-pc', steps: [{ sourcePath: drive, destPath: share, actionType: 'copy' }] };

  it('colors the job as the Jobs page does, and lists only the places it uses', () => {
    const page = buildPlaces([other, saved], machines).placeOf(saved);
    const ed = editorPlaces([other, saved], 6, saved, machines);
    expect(ed.show).toBe(true);
    expect(ed.placeOf(drive)).toEqual(page(drive));
    expect(ed.placeOf(share)).toEqual(page(share));
    expect(ed.legend.map((l) => l.label)).toEqual(['holocron', 'Google Drive']);
  });

  it('uses the unsaved steps in place of the saved copy', () => {
    const editing = { workerId: 'w-pc', steps: [{ sourcePath: drive, destPath: '', actionType: 'delete' }] };
    const ed = editorPlaces([other, saved], 6, editing, machines);
    expect(ed.legend.map((l) => l.label)).toEqual(['Google Drive']);
  });

  it('shows no colors when everything is in one place', () => {
    const local = { workerId: 'w-pc', steps: [{ sourcePath: 'C:\\a', destPath: 'D:\\b', actionType: 'move' }] };
    expect(editorPlaces([], undefined, local, machines).show).toBe(false);
  });
});

describe('a step in a section on another machine', () => {
  const job = {
    id: 1,
    workerId: pc.id,
    groups: [{ id: 5, workerId: holocron.id }],
    steps: [
      { sourcePath: 'C:\\in', destPath: 'C:\\out', actionType: 'move', groupId: null },
      { sourcePath: '/srv/old', destPath: '', actionType: 'delete', groupId: 5 },
    ],
  };

  it('is placed on the section\'s machine, not the job\'s', () => {
    const { legend, placeOf } = buildPlaces([job], machines);
    expect(legend.map((l) => l.label).sort()).toEqual(['KVG PC 5070TI', 'holocron']);
    // The same kind of local path is on whichever machine the step runs on.
    expect(placeOf(job)('/srv/old', holocron.id)?.label).toBe('holocron');
    expect(placeOf(job)('C:\\in')?.label).toBe('KVG PC 5070TI');
  });

  it('is placed the same way in the editor, where each step is named by machine', () => {
    const current = {
      workerId: pc.id,
      steps: [
        { sourcePath: 'C:\\in', destPath: 'C:\\out', actionType: 'move', machineId: pc.id },
        { sourcePath: '/srv/old', destPath: '', actionType: 'delete', machineId: holocron.id },
      ],
    };
    const places = editorPlaces([], undefined, current, machines);
    expect(places.show).toBe(true);
    expect(places.legend.map((l) => l.label).sort()).toEqual(['KVG PC 5070TI', 'holocron']);
  });
});
