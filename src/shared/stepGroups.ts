/**
 * Step groups (see StepGroup in ./types): a step runs only when its own switch is on AND its group, if it has one,
 * is on. A group switch never rewrites the steps' own switches, so turning a group back on restores each step as it was.
 */

interface GroupSwitch {
  id: number;
  enabled: boolean;
}

interface GroupedStep {
  enabled: boolean;
  groupId?: number | null;
}

interface GroupedJob<S extends GroupedStep> {
  steps: S[];
  /** Absent on a job from an older hub, which knows nothing of groups. */
  groups?: GroupSwitch[] | null;
}

/** Whether this step of the job runs. A group the job does not list counts as on (the step is treated as ungrouped). */
export function stepRuns(job: { groups?: GroupSwitch[] | null }, step: GroupedStep): boolean {
  if (!step.enabled) return false;
  if (step.groupId == null) return true;
  const group = job.groups?.find((g) => g.id === step.groupId);
  return group ? group.enabled : true;
}

/** The job's steps that run, in order. */
export function runnableSteps<S extends GroupedStep>(job: GroupedJob<S>): S[] {
  return job.steps.filter((step) => stepRuns(job, step));
}

/**
 * The job with each step's `enabled` set to whether it runs. The hub sends jobs to workers this way, so a worker
 * from before step groups (which only reads a step's own switch) still skips the steps of a switched-off group.
 */
export function withGroupSwitchesApplied<J extends GroupedJob<GroupedStep>>(job: J): J {
  return { ...job, steps: job.steps.map((step) => ({ ...step, enabled: stepRuns(job, step) })) };
}
