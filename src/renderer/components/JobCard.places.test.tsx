import fs from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { JobRecord } from '../../shared/types';
import { buildPlaces } from '../utils/pathLocation';
import JobCard from './JobCard';

const machines = [
  { id: 'w-holo', name: 'holocron' },
  { id: 'w-pc', name: 'KVG PC 5070TI' },
];

const drive = 'G:\\.shortcut-targets-by-id\\1wyk\\Card Judge Database Backups';
const gui = 'C:\\Users\\kgerp\\AppData\\Local\\Programs\\gameshell-deploy-gui\\games\\card-judge\\backups';

const step = (id: number, actionType: string, sourcePath: string, destPath = '') => ({
  id,
  name: `Step ${id}`,
  enabled: true,
  actionType,
  sourcePath,
  destPath,
});

const job = {
  id: 6,
  name: 'Party Games Backup',
  enabled: true,
  catchUp: false,
  scheduleType: 'daily_at',
  scheduleDailyTime: '20:30',
  scheduleDailyTimes: ['20:30'],
  workerId: 'w-pc',
  steps: [
    step(1, 'copy', drive, gui),
    step(2, 'copy', drive, '\\\\holocron.taila417da.ts.net\\gameshell-backup-drop\\card-judge'),
    step(3, 'copy', 'C:\\Users\\kgerp\\Downloads', 'D:\\Archive'),
    step(4, 'copy', '\\\\192.168.68.110\\housed-backups', 'C:\\Users\\kgerp\\Documents\\Database_Backups'),
    step(5, 'delete', drive),
  ],
} as unknown as JobRecord;

function render(): { html: string; legend: { label: string; color: number }[] } {
  const places = buildPlaces([job], machines);
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <JobCard record={job} onChanged={() => undefined} machineName="KVG PC 5070TI" placeOf={places.placeOf(job)} />
    </MemoryRouter>
  );
  return { html, legend: places.legend };
}

describe('JobCard folder colors', () => {
  it('lists each place the job uses, machines first', () => {
    expect(render().legend).toEqual([
      { label: 'holocron', color: 0 },
      { label: 'KVG PC 5070TI', color: 1 },
      { label: 'Google Drive', color: 2 },
      { label: '192.168.68.110', color: 3 },
    ]);
  });

  it('tints each path in its place color and marks steps between two places', () => {
    const { html } = render();
    const loc = (n: number) => (html.match(new RegExp(`class="path loc loc-${n}"`, 'g')) ?? []).length;
    expect(loc(2)).toBe(3); // Google Drive: steps 1, 2 and 5
    expect(loc(1)).toBe(4); // the PC: step 1's target, both of step 3, step 4's target
    expect(loc(0)).toBe(1); // holocron: step 2's target
    expect(loc(3)).toBe(1); // the share at 192.168.68.110
    // Steps 1, 2 and 4 cross; step 3 stays on the PC; a delete has no arrow.
    expect((html.match(/route-arrow crosses/g) ?? []).length).toBe(3);
    expect((html.match(/class="route-arrow"/g) ?? []).length).toBe(1);
    expect(html).toContain('From Google Drive to holocron');
  });

  it('writes a page to look at when FILESHUTTLE_PLACES_PREVIEW names a file', () => {
    const out = process.env.FILESHUTTLE_PLACES_PREVIEW;
    if (!out) return;
    const { html, legend } = render();
    const css = ['index.css', 'themes.css'].map((f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')).join('\n');
    const legendHtml = `<ul class="loc-legend">${legend.map((l) => `<li class="loc loc-${l.color}">${l.label}</li>`).join('')}</ul>`;
    fs.writeFileSync(out, `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div class="page" style="padding:24px;max-width:1000px">${legendHtml}${html}</div></body></html>`);
  });
});
