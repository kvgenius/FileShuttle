/**
 * Where a step's folder physically is, so the Jobs page can color each path by machine and show at a glance
 * whether a step works within one machine or between two.
 *
 * Judged from the path alone, relative to the machine that runs the job:
 *   - a UNC path (\\host\share\..., //host/share/...) is on `host`; when that host is one of the paired machines
 *     (its first name label matches the machine's name, e.g. \\holocron.tailnet.ts.net\x and machine "holocron"),
 *     it counts as that machine;
 *   - a Google Drive for desktop path (My Drive, Shared drives, .shortcut-targets-by-id) is Google Drive;
 *   - anything else is on the job's own machine. A drive letter mapped to a network share cannot be told apart
 *     from a local drive by its path, so it counts as local.
 */

export interface PathLocation {
  /** Stable identity: `machine:<id>`, `host:<name>` or `cloud:gdrive`. Equal keys get the same color. */
  key: string;
  /** What the legend and tooltip call it. */
  label: string;
}

export interface MachineRef {
  id: string;
  name: string;
}

/** How many distinct location colors the stylesheet defines (.loc-0 ... .loc-7). */
export const LOCATION_COLOR_COUNT = 8;

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** The host of a UNC path, or null. Accepts \\host\share and //host/share. */
export function uncHost(path: string): string | null {
  const m = /^(?:\\\\|\/\/)([^\\/]+)[\\/]/.exec(path.trim() + '\\');
  if (!m) return null;
  const host = m[1].trim();
  // \\?\C:\... and \\.\ are Windows device paths, not network shares.
  if (!host || host === '?' || host === '.') return null;
  return host;
}

/** The host's short name: the first label of a DNS name, an IP address as is. Lower case. */
function shortHost(host: string): string {
  const h = host.toLowerCase();
  return IPV4.test(h) ? h : h.split('.')[0];
}

/** "KVG PC 5070TI" and "kvg-pc-5070ti" are the same name for matching. */
function nameKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function isGoogleDrivePath(path: string): boolean {
  return /[\\/](My Drive|Shared drives|\.shortcut-targets-by-id)([\\/]|$)/i.test(path);
}

/**
 * Where `path` is, for a step that runs on `jobMachine` (null when the machine is unknown, e.g. a hub with no
 * machine list yet).
 */
export function pathLocation(path: string, jobMachine: MachineRef | null, machines: MachineRef[]): PathLocation {
  const host = uncHost(path);
  if (host) {
    const short = shortHost(host);
    const match = machines.find((m) => nameKey(m.name) === nameKey(short));
    if (match) return { key: `machine:${match.id}`, label: match.name };
    return { key: `host:${short}`, label: short };
  }
  if (isGoogleDrivePath(path)) return { key: 'cloud:gdrive', label: 'Google Drive' };
  if (jobMachine) return { key: `machine:${jobMachine.id}`, label: jobMachine.name };
  return { key: 'machine:?', label: 'This machine' };
}

/**
 * The steps a job card shows, reduced to what placing needs. A step in a section that runs on another machine is
 * placed relative to that machine: from the section (`groupId` into `groups`), or named outright (`machineId`).
 */
interface JobLike {
  workerId?: string | null;
  groups?: { id: number; workerId?: string | null }[] | null;
  steps: { sourcePath: string; destPath: string; actionType: string; groupId?: number | null; machineId?: string | null }[];
}

/** The machine a step runs on (see shared/stepMachines): named, else its section's, else the job's. */
function stepMachineOf(job: JobLike, step: JobLike['steps'][number]): string | null | undefined {
  if (step.machineId) return step.machineId;
  const group = step.groupId == null ? null : job.groups?.find((g) => g.id === step.groupId);
  return group?.workerId || job.workerId;
}

export interface PlaceLegendItem {
  label: string;
  color: number;
}

/**
 * Every step folder's place across all `jobs`, colored the same on every card: the legend (only the places the
 * jobs use, in color order) and, per job, a lookup from a folder to its label and color.
 */
export function buildPlaces<J extends JobLike>(
  jobs: J[],
  machines: MachineRef[]
): { legend: PlaceLegendItem[]; placeOf: (job: J) => (path: string, machineId?: string | null) => PlaceLegendItem | undefined } {
  const machineById = (id: string | null | undefined): MachineRef | null => machines.find((m) => m.id === id) ?? null;
  const locate = (job: J, path: string, machineId?: string | null) =>
    pathLocation(path, machineById(machineId ?? job.workerId), machines);
  const used = new Map<string, string>();
  for (const job of jobs) {
    for (const step of job.steps) {
      const paths = step.actionType === 'delete' || !step.destPath ? [step.sourcePath] : [step.sourcePath, step.destPath];
      for (const path of paths) {
        if (!path) continue;
        const loc = locate(job, path, stepMachineOf(job, step));
        used.set(loc.key, loc.label);
      }
    }
  }
  const colors = assignLocationColors(machines, used.keys());
  const legend = [...colors].filter(([key]) => used.has(key)).map(([key, color]) => ({ label: used.get(key)!, color }));
  const placeOf = (job: J) => (path: string, machineId?: string | null) => {
    const loc = locate(job, path, machineId);
    const color = colors.get(loc.key);
    return color === undefined ? undefined : { label: loc.label, color };
  };
  return { legend, placeOf };
}

/**
 * The places of one job being edited, colored exactly as the Jobs page colors them: `jobs` is every saved job,
 * and `current` (this job as the editor holds it, unsaved changes included) takes the place of the saved copy
 * with `currentId`. `show` is false when the Jobs page would show no colors (everything is in one place).
 */
export function editorPlaces<J extends JobLike & { id?: number }>(
  jobs: J[],
  currentId: number | undefined,
  current: JobLike,
  machines: MachineRef[]
): { show: boolean; legend: PlaceLegendItem[]; placeOf: (path: string, machineId?: string | null) => PlaceLegendItem | undefined } {
  const all: JobLike[] = [...jobs.filter((j) => currentId === undefined || j.id !== currentId), current];
  const places = buildPlaces(all, machines);
  const placeOf = places.placeOf(current);
  const mine = new Map<string, PlaceLegendItem>();
  for (const step of current.steps) {
    const paths = step.actionType === 'delete' || !step.destPath ? [step.sourcePath] : [step.sourcePath, step.destPath];
    for (const path of paths) {
      const place = path ? placeOf(path, stepMachineOf(current, step)) : undefined;
      if (place) mine.set(place.label, place);
    }
  }
  const legend = [...mine.values()].sort((a, b) => a.color - b.color);
  return { show: places.legend.length > 1, legend, placeOf };
}

/**
 * One color per location key, stable while the set of machines stays the same: paired machines first, in the
 * order given, then every other location by name. Past the palette's size colors repeat.
 */
export function assignLocationColors(machines: MachineRef[], otherKeys: Iterable<string>): Map<string, number> {
  const colors = new Map<string, number>();
  const add = (key: string) => {
    if (!colors.has(key)) colors.set(key, colors.size % LOCATION_COLOR_COUNT);
  };
  for (const m of machines) add(`machine:${m.id}`);
  for (const key of [...new Set(otherKeys)].sort()) add(key);
  return colors;
}
