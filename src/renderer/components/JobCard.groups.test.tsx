import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { JobRecord } from '../../shared/types';
import JobCard from './JobCard';

const step = (id: number, groupId: number | null, enabled = true) => ({
  id,
  name: `Step ${id}`,
  enabled,
  actionType: 'copy',
  sourcePath: `C:\\src${id}`,
  destPath: `D:\\dst${id}`,
  groupId,
});

const job = {
  id: 1,
  name: 'Grouped job',
  enabled: true,
  catchUp: false,
  scheduleType: 'manual',
  scheduleDailyTimes: [],
  workerId: 'w-pc',
  // Group 10's steps are spread out (1 and 3); group 20 is off; group 30 has no steps.
  steps: [step(1, 10), step(2, null), step(3, 10), step(4, 20), step(5, 20, false)],
  groups: [
    { id: 10, jobId: 1, name: 'Nightly', enabled: true, sortOrder: 0 },
    { id: 20, jobId: 1, name: 'Paused', enabled: false, sortOrder: 1 },
    { id: 30, jobId: 1, name: 'Empty', enabled: true, sortOrder: 2 },
  ],
} as unknown as JobRecord;

function render(record: JobRecord): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <JobCard record={record} onChanged={() => undefined} />
    </MemoryRouter>
  );
}

describe('JobCard step groups', () => {
  it('shows each section as a box holding its steps, at its first step, numbered in run order', () => {
    const html = render(job);
    const boxes = html.match(/<li class="step-group-card[^"]*"[^>]*aria-label="Section [^"]+"/g) ?? [];
    expect(boxes.map((b) => b.match(/aria-label="Section ([^"]+)"/)![1])).toEqual(['Nightly', 'Paused']);
    // Nightly holds steps 1 and 3, before step 2.
    const nightly = html.indexOf('Section Nightly');
    const paused = html.indexOf('Section Paused');
    const stepAt = (n: number) => html.indexOf(`title="Step ${n}`);
    expect(nightly).toBeLessThan(stepAt(1));
    expect(stepAt(1)).toBeLessThan(stepAt(3));
    expect(stepAt(3)).toBeLessThan(stepAt(2));
    expect(stepAt(2)).toBeLessThan(paused);
    expect(paused).toBeLessThan(stepAt(4));
    // The empty section has no box.
    expect(html).not.toContain('Section Empty');
  });

  it('dims a switched-off section and its steps once, by the box', () => {
    const html = render(job);
    expect(html).toContain('class="step-group-card is-off compact"');
    expect(html).toContain('<span class="badge subtle">Off</span>');
    // Step 4 runs only when its group is on: the box dims it, not the line. Step 5 is off on its own.
    expect(html).toMatch(/<li class="job-step" title="Step 4 \(its section is off, skipped\)"/);
    expect(html).toMatch(/<li class="job-step is-off" title="Step 5 \(off, skipped\)"/);
  });

  it('lists steps plainly for a job with no groups (or from a hub that sends none)', () => {
    const plain = { ...job, groups: undefined, steps: job.steps.map((s) => ({ ...s, groupId: null })) } as unknown as JobRecord;
    const html = render(plain);
    expect(html).not.toContain('step-group-card');
    expect((html.match(/<li class="job-step/g) ?? []).length).toBe(5);
  });
});

describe('JobCard sections on other machines', () => {
  const machines = [
    { id: 'w-pc', name: 'KVG PC' },
    { id: 'w-holo', name: 'holocron' },
  ];
  const withMachine = (workerId: string | null) =>
    ({ ...job, groups: job.groups.map((g) => (g.id === 10 ? { ...g, workerId } : { ...g, workerId: null })) }) as unknown as JobRecord;
  const renderWith = (record: JobRecord, list = machines) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <JobCard record={record} onChanged={() => undefined} machines={list} />
      </MemoryRouter>
    );

  it('names the machine on a section that runs somewhere other than the job, in that machine\'s color', () => {
    const html = renderWith(withMachine('w-holo'));
    expect(html).toContain('This section runs on holocron');
    expect(html).toMatch(/class="machine-chip loc loc-1"/);
    // Only the one section differs.
    expect(html.match(/machine-chip/g)).toHaveLength(1);
  });

  it('says nothing for a section on the job\'s own machine, or with no machine of its own', () => {
    expect(renderWith(withMachine(null))).not.toContain('machine-chip');
    expect(renderWith(withMachine('w-pc'))).not.toContain('machine-chip');
  });

  it('says nothing when the machine list is not known (a single-machine setup)', () => {
    expect(renderWith(withMachine('w-holo'), [])).not.toContain('machine-chip');
  });
});
