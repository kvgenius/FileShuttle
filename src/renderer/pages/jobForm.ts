import { validateJobInput } from '../../shared/schedule';
import { groupOrder } from '../../shared/stepLayout';
import { CreateJobInput, JobMappingInput, JobRecord, ScheduleType } from '../../shared/types';
import { WATCH_SPANS_MACHINES_MESSAGE } from '../../shared/stepMachines';
import { draftToInput, type MappingDraft } from '../components/MappingFields';

/** A step group as the job editor edits it. `key` names it in the form (saved ones load as `g<id>`). */
export interface GroupDraft {
  key: string;
  id?: number;
  name: string;
  enabled: boolean;
  /** The machine the section runs on; null = the same machine as the job. */
  workerId: string | null;
}

/** Everything the job editor edits. */
export interface JobFormState {
  name: string;
  enabled: boolean;
  catchUp: boolean;
  scheduleType: ScheduleType;
  intervalMinutes: string;
  dailyTimes: string[];
  workerId: string | null;
  drafts: MappingDraft[];
  groups: GroupDraft[];
  /** The group key of each step, by draft key (null or missing: no group). */
  stepGroups: Record<string, string | null>;
}

/**
 * Ids the server gave steps and groups that were new when a save went out, by form key. The editor reads these
 * along with the form's own ids, so the next save updates those rows instead of adding them again, even before
 * React has put the ids into state.
 */
export interface SavedIds {
  steps: Map<string, number>;
  groups: Map<string, number>;
}

export const emptySavedIds = (): SavedIds => ({ steps: new Map(), groups: new Map() });

export type BuiltJob =
  | {
      input: CreateJobInput;
      /** The draft key of each entry of input.mappings, in order. */
      stepKeys: string[];
      /** The group key of each entry of input.groups, in order. */
      groupKeys: string[];
    }
  | { error: string; key?: string };

export function stepLabel(drafts: MappingDraft[], index: number): string {
  const n = drafts[index].name.trim();
  return `Step ${index + 1}${n ? ` (${n})` : ''}`;
}

function groupOf(state: JobFormState, draftKey: string): GroupDraft | null {
  return state.groups.find((g) => g.key === state.stepGroups[draftKey]) ?? null;
}

/** The machine a step of the form runs on: its section's machine when the section names one, else the job's. */
export function stepMachineId(state: JobFormState, draftKey: string): string | null {
  return groupOf(state, draftKey)?.workerId || state.workerId;
}

/** True when the section runs on a machine other than the job's. */
export function runsElsewhere(group: Pick<GroupDraft, 'workerId'>, jobWorkerId: string | null): boolean {
  return !!group.workerId && group.workerId !== jobWorkerId;
}

/** Why a job that starts when files arrive cannot be saved with a section on another machine, or null. */
export function watchProblem(state: JobFormState): string | null {
  if (state.scheduleType !== 'watch') return null;
  const usedElsewhere = state.drafts.some((d) => {
    const group = groupOf(state, d.key);
    return !!group && runsElsewhere(group, state.workerId);
  });
  return usedElsewhere ? WATCH_SPANS_MACHINES_MESSAGE : null;
}

/**
 * The jobs:create / jobs:update payload for the form, or the first thing wrong with it (which the editor shows and
 * does not save). Folder checks that need the machine (does the folder exist, is it a file) are left to the caller.
 */
export function buildJobInput(state: JobFormState, ids: SavedIds = emptySavedIds()): BuiltJob {
  const { drafts, groups, workerId } = state;
  const mappings: JobMappingInput[] = [];
  for (let i = 0; i < drafts.length; i += 1) {
    const built = draftToInput(drafts[i], workerId);
    if ('error' in built) return { error: `${stepLabel(drafts, i)}: ${built.error}`, key: drafts[i].key };
    mappings.push({
      ...built.input,
      id: drafts[i].id ?? ids.steps.get(drafts[i].key),
      groupKey: groupOf(state, drafts[i].key)?.key ?? null,
    });
  }
  const groupNames = new Set<string>();
  for (const group of groups) {
    const groupName = group.name.trim();
    if (!groupName) return { error: 'Every section needs a name.' };
    if (groupNames.has(groupName.toLowerCase())) {
      return { error: `There are two sections called "${groupName}". Give each section its own name.` };
    }
    groupNames.add(groupName.toLowerCase());
  }
  // In the order their cards show (see shared/stepLayout), which is the order their steps run in.
  const orderedGroups = groupOrder(drafts, (d) => groupOf(state, d.key)?.key ?? null, groups.map((g) => g.key)).map(
    (key) => groups.find((g) => g.key === key)!
  );
  const watch = watchProblem(state);
  if (watch) return { error: watch };
  const intervalText = state.intervalMinutes.trim();
  const input: CreateJobInput = {
    workerId: workerId ?? undefined,
    name: state.name.trim(),
    enabled: state.enabled,
    catchUp: state.scheduleType !== 'manual' && state.catchUp,
    scheduleType: state.scheduleType,
    // Text that isn't a whole number becomes NaN, which validation reports.
    scheduleIntervalMinutes:
      state.scheduleType === 'interval' ? (/^\d+$/.test(intervalText) ? parseInt(intervalText, 10) : NaN) : null,
    scheduleDailyTimes: state.scheduleType === 'daily_at' ? state.dailyTimes.map((t) => t.trim()) : [],
    mappings,
    groups: orderedGroups.map((g) => ({
      id: g.id ?? ids.groups.get(g.key),
      key: g.key,
      name: g.name.trim(),
      enabled: g.enabled,
      workerId: g.workerId,
    })),
  };
  const problem = validateJobInput(input);
  if (problem) return { error: problem };
  return { input, stepKeys: drafts.map((d) => d.key), groupKeys: orderedGroups.map((g) => g.key) };
}

/**
 * Records the ids the saved job gave the steps and groups of one save (the server keeps the save's order), so later
 * saves update them. Only ids are taken from the reply: the form's values are never replaced by it, so a slow reply
 * can't undo what was typed after the save went out.
 */
export function recordSavedIds(ids: SavedIds, record: JobRecord, stepKeys: string[], groupKeys: string[]): SavedIds {
  const steps = new Map(ids.steps);
  const groups = new Map(ids.groups);
  stepKeys.forEach((key, i) => {
    const id = record.steps[i]?.id;
    if (id != null) steps.set(key, id);
  });
  groupKeys.forEach((key, i) => {
    const id = record.groups?.[i]?.id;
    if (id != null) groups.set(key, id);
  });
  return { steps, groups };
}

/**
 * What decides whether the form changed and needs saving: everything the person edits, without React keys or the
 * ids a save hands back (those changing is not a change to save).
 */
export function changeSignature(state: JobFormState): string {
  return JSON.stringify([
    state.name,
    state.enabled,
    state.catchUp,
    state.scheduleType,
    state.intervalMinutes,
    state.dailyTimes,
    state.workerId,
    state.groups.map((g) => [g.key, g.name, g.enabled, g.workerId]),
    state.drafts.map(({ key: _key, id: _id, ...rest }) => rest),
    state.drafts.map((d) => groupOf(state, d.key)?.key ?? null),
  ]);
}
