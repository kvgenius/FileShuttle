/**
 * Which machine a step runs on, and how a run is cut into parts when its steps are on more than one machine.
 *
 * A job belongs to one machine (its owner). A section (step group) may name another machine; its steps then run
 * there and work on that machine's folders. A step's effective machine is its section's machine, else the job's.
 * Pure functions (no database, no Electron) so the hub, the worker, the editor and the job cards all agree.
 */

interface MachineGroup {
  id: number;
  workerId?: string | null;
}

interface MachineJob {
  workerId: string;
  groups?: MachineGroup[] | null;
}

interface MachineStep {
  groupId?: number | null;
}

/** The machine this step runs on: its section's machine when it has one, else the job's. */
export function effectiveWorkerId(job: MachineJob, step: MachineStep): string {
  if (step.groupId == null) return job.workerId;
  const group = job.groups?.find((g) => g.id === step.groupId);
  return group?.workerId || job.workerId;
}

/** The machine a section runs on (its own, else the job's). */
export function groupWorkerId(job: MachineJob, group: MachineGroup | null | undefined): string {
  return group?.workerId || job.workerId;
}

/** A contiguous part of a run that is on one machine. */
export interface Segment<S> {
  workerId: string;
  steps: S[];
}

/**
 * Cuts steps (already in job order) into contiguous parts of the same machine: A A B B A is three parts. Steps of the
 * same machine that are separated by another machine stay separate, so the order of the job is never changed.
 * No steps give no parts.
 */
export function splitIntoSegments<S extends MachineStep>(job: MachineJob, steps: readonly S[]): Segment<S>[] {
  const segments: Segment<S>[] = [];
  for (const step of steps) {
    const workerId = effectiveWorkerId(job, step);
    const last = segments[segments.length - 1];
    if (last && last.workerId === workerId) last.steps.push(step);
    else segments.push({ workerId, steps: [step] });
  }
  return segments;
}

/** The distinct machines these steps run on, in the order they are first needed. */
export function machinesOf<S extends MachineStep>(job: MachineJob, steps: readonly S[]): string[] {
  return [...new Set(steps.map((step) => effectiveWorkerId(job, step)))];
}

/**
 * True when any step of the job (switched on or off) runs on a machine other than the job's. Such a job is run by the
 * hub in parts, never by its own machine alone. An empty section on another machine does not count.
 */
export function spansMachines(job: MachineJob & { steps: readonly MachineStep[] }): boolean {
  return job.steps.some((step) => effectiveWorkerId(job, step) !== job.workerId);
}

/** The plain sentence for why a job that starts when files arrive cannot have sections on other machines. */
export const WATCH_SPANS_MACHINES_MESSAGE =
  'A job that runs when files arrive must keep all of its sections on the job\u2019s own machine. Set each section\u2019s machine back to "Same as the job", or choose another schedule.';

/** The refusal for a job that watches folders but has steps on another machine, else null. */
export function watchSpansMachinesProblem(
  job: MachineJob & { scheduleType: string; steps: readonly MachineStep[] }
): string | null {
  return job.scheduleType === 'watch' && spansMachines(job) ? WATCH_SPANS_MACHINES_MESSAGE : null;
}
