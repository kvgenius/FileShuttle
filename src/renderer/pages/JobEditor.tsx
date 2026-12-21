import { useEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { MAX_DAILY_TIMES } from '../../shared/schedule';
import { cleanFolderInput } from '../../shared/pathSafety';
import { moveToPosition } from '../../shared/stepPosition';
import {
  groupTogether,
  layoutSteps,
  moveGroup,
  moveStep,
  moveStepToGroup,
  stepPositionProblem,
} from '../../shared/stepLayout';
import { CreateMappingInput, JobRecord, ScheduleType, StepPreview, WorkerInfo } from '../../shared/types';
import Icon from '../components/Icon';
import MappingFields, {
  draftFromRecord,
  draftToInput,
  duplicateDraft,
  emptyDraft,
  type MappingDraft,
} from '../components/MappingFields';
import PathText, { type PathPlace } from '../components/PathText';
import PreviewDialog from '../components/PreviewDialog';
import MachineChip, { chipForMachine } from '../components/MachineChip';
import StepGroupBox from '../components/StepGroupBox';
import { RunGroupButton, RunStepButton, StepByStepButton } from '../components/StepRunner';
import { Drawer, OverflowMenu, Segmented, Switch } from '../components/ui';
import { AutoSaver, type AutosaveStatus, type SaveOutcome } from '../utils/autosave';
import { ACTION_VERBS } from '../utils/format';
import { errorMessage } from '../utils/errors';
import { editorPlaces } from '../utils/pathLocation';
import {
  buildJobInput,
  changeSignature,
  emptySavedIds,
  recordSavedIds,
  stepLabel,
  stepMachineId,
  runsElsewhere,
  type BuiltJob,
  type GroupDraft,
  type JobFormState,
  type SavedIds,
} from './jobForm';

const SCHEDULE_TYPES: ReadonlyArray<readonly [ScheduleType, string]> = [
  ['manual', 'Manually'],
  ['interval', 'On a timer'],
  ['daily_at', 'Daily'],
  ['watch', 'When files arrive'],
];

/** Inputs whose typing waits for a pause before it saves; every other change (a switch, a list, a button) saves now. */
const TYPED_INPUTS = new Set(['text', 'number', 'time', 'search', 'url', 'email', 'tel', 'password', '']);

function isTypedField(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement) return true;
  return target instanceof HTMLInputElement && TYPED_INPUTS.has(target.type);
}

function statusText(status: AutosaveStatus): { text: string; problem: boolean } {
  switch (status.state) {
    case 'pending':
    case 'saving':
      return { text: 'Saving…', problem: false };
    case 'saved':
      return { text: 'Saved', problem: false };
    case 'invalid':
      return { text: `Not saved: ${status.message}`, problem: true };
    case 'error':
      return { text: `Couldn't save: ${status.message} It tries again on your next change.`, problem: true };
    default:
      return { text: '', problem: false };
  }
}

let nextGroupKey = 0;
const newGroupKey = () => `new-${(nextGroupKey += 1)}`;

/** A name no other group of the job has yet: Group 1, Group 2, ... */
function freshGroupName(groups: GroupDraft[]): string {
  const taken = new Set(groups.map((g) => g.name.trim().toLowerCase()));
  let n = groups.length + 1;
  while (taken.has(`section ${n}`)) n += 1;
  return `Section ${n}`;
}

/** A fresh form for each job (and for a new one), so moving between them never carries one job's edits into another. */
export default function JobEditorPage() {
  const { id } = useParams();
  return <JobEditor key={id ?? 'new'} />;
}

function JobEditor() {
  const { id } = useParams();
  const navigate = useNavigate();
  const isNew = !id;
  const jobId = id ? parseInt(id, 10) : null;

  const [loaded, setLoaded] = useState(isNew);
  const [name, setName] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [catchUp, setCatchUp] = useState(false);
  const [scheduleType, setScheduleType] = useState<ScheduleType>('manual');
  const [intervalMinutes, setIntervalMinutes] = useState('30');
  const [dailyTimes, setDailyTimes] = useState<string[]>(['09:00']);
  const [drafts, setDrafts] = useState<MappingDraft[]>([]);
  // Step groups, and which group each step (by draft key) is in. A step runs only when it AND its group are on.
  const [groups, setGroups] = useState<GroupDraft[]>([]);
  const [stepGroups, setStepGroups] = useState<Record<string, string | null>>({});
  // Set when loading put a group's spread-out steps together, which changes the job's run order once saved.
  const [regrouped, setRegrouped] = useState(false);
  // The one step open in the side panel (or full-screen sheet on a phone), by draft key.
  const [editing, setEditing] = useState<string | null>(null);
  const [workers, setWorkers] = useState<WorkerInfo[]>([]);
  const [allJobs, setAllJobs] = useState<JobRecord[]>([]);
  const [workerId, setWorkerId] = useState<string | null>(null);
  const [error, setError] = useState<{ text: string; key?: string } | null>(null);
  const [preview, setPreview] = useState<{ title: string; step: StepPreview } | null>(null);
  const [previewing, setPreviewing] = useState<string | null>(null);
  // A new job: the one Create click. An existing job saves itself (see the autosave below).
  const [creating, setCreating] = useState(false);
  const [baseline, setBaseline] = useState<string | null>(null);
  const [status, setStatus] = useState<AutosaveStatus>({ state: 'idle' });
  // The machine the job was on before a save moved it, to tell the person to check its folders there.
  const [movedFrom, setMovedFrom] = useState<string | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<number | null>(null);
  const [confirmRemoveGroup, setConfirmRemoveGroup] = useState<string | null>(null);
  // The step (by draft key) whose "Move to group" choice is open.
  const [groupTarget, setGroupTarget] = useState<string | null>(null);
  // Ids the server gave new steps and groups (see SavedIds), and the machine the job is saved on.
  const savedIds = useRef<SavedIds>(emptySavedIds());
  const savedWorker = useRef<string | null>(null);

  useEffect(() => {
    void window.fileshuttleAPI.workers.list().then(
      (list) => {
        setWorkers(list);
        // A new job starts on this computer (the local machine) unless another is picked.
        setWorkerId((current) => current ?? list.find((w) => w.kind === 'local')?.id ?? null);
      },
      () => undefined
    );
    // Every job, so this job's folders get the same colors as on the Jobs page.
    void window.fileshuttleAPI.jobs.list().then(setAllJobs, () => undefined);
    if (jobId) {
      void window.fileshuttleAPI.jobs.get(jobId).then((record) => {
        if (!record) return;
        setName(record.name);
        setEnabled(record.enabled);
        setCatchUp(record.catchUp);
        setScheduleType(record.scheduleType);
        setIntervalMinutes(String(record.scheduleIntervalMinutes ?? 30));
        setDailyTimes(record.scheduleDailyTimes.length ? record.scheduleDailyTimes : ['09:00']);
        setWorkerId(record.workerId);
        savedWorker.current = record.workerId;
        const loadedDrafts = record.steps.map(draftFromRecord);
        const loadedGroups = (record.groups ?? []).map((g) => ({
          key: `g${g.id}`,
          id: g.id,
          name: g.name,
          enabled: g.enabled,
          workerId: g.workerId ?? null,
        }));
        const loadedStepGroups: Record<string, string | null> = Object.fromEntries(
          loadedDrafts.map((d, i) => [d.key, record.steps[i].groupId == null ? null : `g${record.steps[i].groupId}`])
        );
        // Each group's steps are shown (and so run) together, at its first step. A job saved elsewhere may have
        // them spread out; say so, since the next save keeps the order shown.
        const ordered = groupTogether(loadedDrafts, (d) => loadedStepGroups[d.key], loadedGroups.map((g) => g.key));
        setRegrouped(ordered.some((d, i) => d !== loadedDrafts[i]));
        setDrafts(ordered);
        setGroups(loadedGroups);
        setStepGroups(loadedStepGroups);
        setLoaded(true);
      });
    }
  }, [jobId]);

  const groupOf = (draftKey: string): GroupDraft | null => groups.find((g) => g.key === stepGroups[draftKey]) ?? null;
  const groupKeyOf = (draft: MappingDraft): string | null => groupOf(draft.key)?.key ?? null;
  const groupKeys = groups.map((g) => g.key);
  const groupName = (key: string) => groups.find((g) => g.key === key)?.name.trim() || 'Unnamed section';
  const formState: JobFormState = {
    name,
    enabled,
    catchUp,
    scheduleType,
    intervalMinutes,
    dailyTimes,
    workerId,
    drafts,
    groups,
    stepGroups,
  };
  // The form as last rendered, for a save to read when it starts (never a stale copy queued with the change).
  const latest = useRef(formState);
  latest.current = formState;
  const signature = changeSignature(formState);
  // Taken once the form holds what was loaded, so later edits can be told apart.
  useEffect(() => {
    if (loaded && baseline === null) setBaseline(signature);
  }, [loaded, baseline, signature]);
  // Only a new job (which has no autosave) asks before leaving with changes; it is never regrouped.
  const dirty = baseline !== null && baseline !== signature;

  const machineName = (wid: string | null) => workers.find((w) => w.id === wid)?.name ?? '';
  const editingIndex = drafts.findIndex((d) => d.key === editing);
  const editingDraft = editingIndex >= 0 ? drafts[editingIndex] : null;
  // The step open in the panel browses and checks folders on the machine it runs on (its section's, else the job's).
  const editingMachineId = editingDraft ? stepMachineId(formState, editingDraft.key) : workerId;

  const update = (key: string, draft: MappingDraft) => {
    setDrafts((list) => list.map((d) => (d.key === key ? draft : d)));
    if (error?.key === key) setError(null);
  };
  /** A new step at the end of the job, or at the end of the group `groupKey`. */
  const addStep = (groupKey: string | null = null) => {
    const draft = emptyDraft();
    const list = [...drafts, draft];
    setDrafts([...(groupKey ? moveStepToGroup(list, groupKeyOf, groupKeys, list.length - 1, groupKey) : list)]);
    if (groupKey) setStepGroups((map) => ({ ...map, [draft.key]: groupKey }));
    setEditing(draft.key);
  };
  const duplicate = (index: number) => {
    const copy = duplicateDraft(drafts[index]);
    setStepGroups((map) => ({ ...map, [copy.key]: map[drafts[index].key] ?? null }));
    setDrafts((list) => [...list.slice(0, index + 1), copy, ...list.slice(index + 1)]);
    setEditing(copy.key);
  };
  const remove = (index: number) => {
    if (drafts[index]?.key === editing) setEditing(null);
    setDrafts((list) => list.filter((_, i) => i !== index));
    setConfirmRemove(null);
  };
  // Up and down pass the neighbouring card (a step or a whole group); a grouped step moves only within its group.
  const canMove = (index: number, delta: -1 | 1) => moveStep(drafts, groupKeyOf, groupKeys, index, delta) !== drafts;
  const move = (index: number, delta: -1 | 1) => setDrafts([...moveStep(drafts, groupKeyOf, groupKeys, index, delta)]);
  const canMoveGroup = (key: string, delta: -1 | 1) => moveGroup(drafts, groupKeyOf, groupKeys, key, delta) !== drafts;
  const moveGroupBy = (key: string, delta: -1 | 1) => setDrafts([...moveGroup(drafts, groupKeyOf, groupKeys, key, delta)]);
  // Moving one step straight to a typed step number (from 1): the step, the text typed, and why it was refused.
  const [moveTarget, setMoveTarget] = useState<{ key: string; text: string; error: string | null } | null>(null);
  const moveTo = () => {
    if (!moveTarget) return;
    const from = drafts.findIndex((d) => d.key === moveTarget.key);
    const problem = stepPositionProblem(drafts, groupKeyOf, groupKeys, from, moveTarget.text, groupName);
    if (problem) {
      setMoveTarget({ ...moveTarget, error: problem });
      return;
    }
    setDrafts(groupTogether(moveToPosition(drafts, from, moveTarget.text), groupKeyOf, groupKeys));
    setMoveTarget(null);
  };
  const setStepEnabled = (index: number, on: boolean) => update(drafts[index].key, { ...drafts[index], enabled: on });

  /** A new, empty group (its card shows after the steps). Returns its key. */
  const addGroup = (): string => {
    const group = { key: newGroupKey(), name: freshGroupName(groups), enabled: true, workerId: null };
    setGroups([...groups, group]);
    return group.key;
  };
  const changeGroup = (key: string, change: Partial<GroupDraft>) =>
    setGroups((list) => list.map((g) => (g.key === key ? { ...g, ...change } : g)));
  // Its steps stay in the job where they are, ungrouped (groupOf finds no group for them any more).
  const removeGroup = (key: string) => {
    setGroups((list) => list.filter((g) => g.key !== key));
    setConfirmRemoveGroup(null);
  };
  /** Puts the step in the group `groupKey` (null: no group; 'new': a new group of its own). */
  const setStepGroup = (draftKey: string, groupKey: string | null) => {
    setGroupTarget(null);
    const index = drafts.findIndex((d) => d.key === draftKey);
    if (index < 0) return;
    let keys = groupKeys;
    let target = groupKey;
    if (groupKey === 'new') {
      target = newGroupKey();
      keys = [...groupKeys, target];
      setGroups([...groups, { key: target, name: freshGroupName(groups), enabled: true, workerId: null }]);
    }
    setDrafts([...moveStepToGroup(drafts, groupKeyOf, keys, index, target)]);
    setStepGroups((map) => ({ ...map, [draftKey]: target }));
  };

  const label = (index: number) => stepLabel(drafts, index);

  /** Folder problems that could never work (a file, a malformed path). A folder that merely isn't there only warns. */
  const hardFolderProblem = async (input: CreateMappingInput, machine: string | null): Promise<string | null> => {
    const checks: Array<[string, string, 'source' | 'destination']> = [['Source folder', input.sourcePath, 'source']];
    if (input.actionType !== 'delete') checks.push(['Destination folder', input.destPath, 'destination']);
    for (const [what, folder, role] of checks) {
      const result = await window.fileshuttleAPI.dialogs.checkFolder(folder, role, machine);
      if (result.status === 'invalid' || result.status === 'not_folder') return `${what}: ${result.message}`;
    }
    return null;
  };

  /** Checks every step's folders on the job's machine; the first that could never work, as a field error. */
  const folderProblem = async (
    built: Extract<BuiltJob, { input: unknown }>,
    state: JobFormState
  ): Promise<{ text: string; key: string } | null> => {
    const mappings = built.input.mappings;
    for (let i = 0; i < mappings.length; i += 1) {
      // Each step's folders are checked on the machine it runs on (its section's, else the job's).
      const problem = await hardFolderProblem(mappings[i], stepMachineId(state, built.stepKeys[i]));
      if (problem) return { text: `${stepLabel(state.drafts, i)}: ${problem}`, key: built.stepKeys[i] };
    }
    return null;
  };

  const stepError = (index: number, text: string) => {
    setError({ text: `${label(index)}: ${text}`, key: drafts[index].key });
    setEditing(drafts[index].key);
  };

  // A new job is saved once, with Create job: it needs a name and a complete first step before it can exist.
  const create = async () => {
    setCreating(true);
    try {
      const state = latest.current;
      const built = buildJobInput(state);
      const problem = 'error' in built ? { text: built.error, key: built.key } : await folderProblem(built, state);
      if (problem || 'error' in built) {
        setError(problem);
        if (problem?.key) setEditing(problem.key);
        return;
      }
      setError(null);
      const newId = await window.fileshuttleAPI.jobs.create(built.input);
      // From here on it saves itself, like any other job.
      navigate(`/jobs/${newId}`, { replace: true });
    } catch (err) {
      setError({ text: errorMessage(err) });
    } finally {
      setCreating(false);
    }
  };

  // ---- Autosave (existing jobs) ----
  // One save of the whole job through jobs:update, built from the form as it is when the save starts. Invalid
  // values are shown and not saved; the form is never overwritten by the reply (only new ids are taken from it).
  const autosave = async (): Promise<SaveOutcome> => {
    const state = latest.current;
    const built = buildJobInput(state, savedIds.current);
    if ('error' in built) {
      setError({ text: built.error, key: built.key });
      return { ok: false, invalid: built.error };
    }
    const problem = await folderProblem(built, state);
    if (problem) {
      setError(problem);
      return { ok: false, invalid: problem.text };
    }
    const record = await window.fileshuttleAPI.jobs.update(jobId!, built.input);
    setError(null);
    if (record) {
      savedIds.current = recordSavedIds(savedIds.current, record, built.stepKeys, built.groupKeys);
      if (savedWorker.current !== null && record.workerId !== savedWorker.current) setMovedFrom(savedWorker.current);
      savedWorker.current = record.workerId;
    }
    return { ok: true };
  };
  const autosaveRef = useRef(autosave);
  autosaveRef.current = autosave;
  const saverRef = useRef<AutoSaver | null>(null);
  if (!isNew && !saverRef.current) {
    saverRef.current = new AutoSaver({ save: () => autosaveRef.current(), onStatus: setStatus, describeError: errorMessage });
  }
  // Leaving the page (or switching jobs) saves a change still waiting on the typing pause.
  useEffect(() => () => void saverRef.current?.flush(), []);

  // Set just before a change from a text field reaches state, so that change waits for a pause in typing.
  const typing = useRef(false);
  const lastSaved = useRef<string | null>(null);
  useEffect(() => {
    const saver = saverRef.current;
    if (!saver || baseline === null) return;
    if (lastSaved.current === null) lastSaved.current = baseline;
    if (signature === lastSaved.current) return;
    lastSaved.current = signature;
    const mode = typing.current ? 'debounce' : 'now';
    typing.current = false;
    saver.change(mode);
  }, [signature, baseline]);
  const noteChange = (e: SyntheticEvent) => {
    // The Move to... box edits nothing until it is submitted.
    if (e.target instanceof Element && e.target.closest('.dialog')) return;
    typing.current = isTypedField(e.target);
  };
  const flushOnBlur = (e: SyntheticEvent) => {
    if (isTypedField(e.target)) void saverRef.current?.flush();
  };

  const leave = async () => {
    const saver = saverRef.current;
    if (!saver) {
      if (dirty) setConfirmLeave(true);
      else navigate('/');
      return;
    }
    await saver.flush();
    if (saver.hasUnsaved) setConfirmLeave(true);
    else navigate('/');
  };

  // Previews one step as it stands in the form -- no need to save first.
  const openPreview = async (index: number) => {
    const draft = drafts[index];
    // The step is looked at on the machine it runs on.
    const machine = stepMachineId(latest.current, draft.key);
    const built = draftToInput(draft, machine);
    if ('error' in built) {
      stepError(index, built.error);
      return;
    }
    const problem = await hardFolderProblem(built.input, machine);
    if (problem) {
      stepError(index, problem);
      return;
    }
    setPreviewing(draft.key);
    try {
      setPreview({ title: `Preview: ${draft.name.trim() || 'this step'}`, step: await window.fileshuttleAPI.mappings.previewInput(built.input) });
      setError(null);
    } catch (err) {
      setError({ text: errorMessage(err), key: draft.key });
    } finally {
      setPreviewing(null);
    }
  };

  const severalMachines = workers.length > 1;
  // Which machine each step's folder is on, colored as on the Jobs page (unsaved edits included).
  const places = useMemo(
    () =>
      editorPlaces(
        allJobs,
        jobId ?? undefined,
        {
          workerId,
          steps: drafts.map((d) => ({
            sourcePath: cleanFolderInput(d.sourcePath),
            destPath: cleanFolderInput(d.destPath),
            actionType: d.actionType,
            machineId: stepMachineId(formState, d.key),
          })),
        },
        workers
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allJobs, jobId, workerId, drafts, groups, stepGroups, workers]
  );
  const placeOf: (path: string, machineId?: string | null) => PathPlace | undefined = places.show ? places.placeOf : () => undefined;
  const title = isNew ? 'New job' : name.trim() || 'Edit job';
  const drawerError = error && error.key && error.key === editing ? error.text : null;
  const pageError = error && !(error.key && error.key === editing) ? error.text : null;
  const removeTarget = confirmRemove !== null ? drafts[confirmRemove] : null;
  const saveStatus = statusText(status);
  // A step's or group's saved id: loaded with the job, or handed back by an autosave (which never rewrites the form).
  const savedStepId = (draft: MappingDraft) => draft.id ?? savedIds.current.steps.get(draft.key);
  const savedGroupId = (group: GroupDraft) => group.id ?? savedIds.current.groups.get(group.key);
  const groupTargetIndex = groupTarget ? drafts.findIndex((d) => d.key === groupTarget) : -1;
  const removeGroupTarget = confirmRemoveGroup ? groups.find((g) => g.key === confirmRemoveGroup) ?? null : null;

  // The cards to show: each group holding its steps (where its first step runs), ungrouped steps on their own.
  const layout = layoutSteps(drafts, groupKeyOf, groupKeys);

  /** One step's row. Inside a group card (`group` set), the card shows whether the group is off. */
  const renderStep = (draft: MappingDraft, i: number, group: GroupDraft | null) => {
    const source = cleanFolderInput(draft.sourcePath);
    const dest = cleanFolderInput(draft.destPath);
    const where = stepMachineId(formState, draft.key);
    const from = source ? placeOf(source, where) : undefined;
    const to = draft.actionType !== 'delete' && dest ? placeOf(dest, where) : undefined;
    const crosses = !!from && !!to && from.label !== to.label;
    return (
      <li key={draft.key} className={`step-row${draft.enabled ? '' : ' is-off'}${error?.key === draft.key ? ' has-error' : ''}`}>
        {drafts.length > 1 && (
          <div className="step-order">
            <button
              type="button"
              className="icon-button"
              onClick={() => move(i, -1)}
              disabled={!canMove(i, -1)}
              aria-label={`Move ${label(i)} up`}
              title={group ? 'Move up within the section' : 'Move up'}
            >
              <Icon name="up" size={16} />
            </button>
            <button
              type="button"
              className="icon-button"
              onClick={() => move(i, 1)}
              disabled={!canMove(i, 1)}
              aria-label={`Move ${label(i)} down`}
              title={group ? 'Move down within the section' : 'Move down'}
            >
              <Icon name="down" size={16} />
            </button>
          </div>
        )}
        <button type="button" className="step-open" onClick={() => setEditing(draft.key)} title="Edit this step">
          <span className="step-badge">{i + 1}</span>
          <span className="step-name">
            <span>{draft.name.trim() || 'Untitled step'}</span>
            {!draft.enabled && <span className="badge subtle">Off</span>}
          </span>
          <span className="route">
            <span className={`action-pill ${draft.actionType}`}>{ACTION_VERBS[draft.actionType]}</span>
            <PathText path={source} empty="No folder yet" place={from} />
            {draft.actionType !== 'delete' && (
              <>
                <span className={crosses ? 'route-arrow crosses' : 'route-arrow'}>
                  <Icon name="arrow" size={13} />
                </span>
                <PathText path={dest} empty="No destination yet" place={to} />
              </>
            )}
          </span>
        </button>
        <RunStepButton jobId={jobId} mappingId={savedStepId(draft)} label={label(i)} />
        <OverflowMenu
          label={`Actions for ${label(i)}`}
          items={[
            { label: 'Edit', icon: 'edit', onSelect: () => setEditing(draft.key) },
            { label: 'Preview', icon: 'eye', onSelect: () => void openPreview(i) },
            { label: 'Duplicate', icon: 'copy', onSelect: () => duplicate(i) },
            ...(drafts.length > 1
              ? [{ label: 'Move to…', icon: 'down' as const, onSelect: () => setMoveTarget({ key: draft.key, text: String(i + 1), error: null }) }]
              : []),
            {
              label: 'Move to section…',
              icon: 'folder',
              title: 'Put this step in a section, or take it out of one',
              onSelect: () => setGroupTarget(draft.key),
            },
            {
              label: draft.enabled ? 'Turn off' : 'Turn on',
              icon: 'stop',
              onSelect: () => setStepEnabled(i, !draft.enabled),
            },
            { label: 'Remove', icon: 'trash', danger: true, onSelect: () => setConfirmRemove(i) },
          ]}
        />
      </li>
    );
  };

  return (
    <div className="page editor" onChangeCapture={noteChange} onBlurCapture={flushOnBlur}>
      <button type="button" className="text back-link" onClick={() => void leave()}>
        <Icon name="back" size={16} />
        Jobs
      </button>
      <div className="editor-head">
        <h1 className="page-title">{title}</h1>
        {!isNew && (
          <p
            className={`autosave-status${saveStatus.problem ? ' error-text' : ' muted'}`}
            role={saveStatus.problem ? 'alert' : 'status'}
            aria-live="polite"
          >
            {saveStatus.text || (pageError ? '' : 'Changes save automatically')}
          </p>
        )}
      </div>
      {!isNew && pageError && !saveStatus.problem && (
        <p className="error-text" role="alert">{pageError}</p>
      )}

      <section className="panel editor-section" aria-labelledby="basics-title">
        <h2 id="basics-title" className="section-title">Basics</h2>
        <div className="stack">
          <label className="field">
            Job name
            <input
              type="text"
              value={name}
              placeholder="e.g. Tidy Downloads"
              autoFocus={isNew}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          {severalMachines && (
            <label className="field">
              Runs on
              <select value={workerId ?? ''} onChange={(e) => setWorkerId(e.target.value)}>
                {workers.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                    {w.kind === 'remote' && !w.online ? ' (offline)' : ''}
                  </option>
                ))}
              </select>
              <span className="field-hint" style={{ fontWeight: 400 }}>The computer that runs this job, and whose folders its steps use.</span>
            </label>
          )}
          {movedFrom !== null && movedFrom !== workerId && (
            <div className="notice">
              <Icon name="machine" size={16} />
              <p>
                This job moved from {machineName(movedFrom)} to {machineName(workerId)}. Check that the folders below
                exist on {machineName(workerId)}.
              </p>
            </div>
          )}
          <Switch
            checked={enabled}
            onChange={setEnabled}
            label="Job is on"
            hint={enabled ? 'It runs on its schedule.' : 'It only runs when you press Run now.'}
          />
        </div>
      </section>

      <section className="panel editor-section" aria-labelledby="schedule-title">
        <h2 id="schedule-title" className="section-title">When it runs</h2>
        <div className="stack">
          <Segmented label="Schedule" value={scheduleType} options={SCHEDULE_TYPES} onChange={setScheduleType} />

          {scheduleType === 'manual' && (
            <p className="hint" style={{ margin: 0 }}>Only when you press Run now.</p>
          )}

          {scheduleType === 'interval' && (
            <label className="field" style={{ maxWidth: 220 }}>
              Every
              <span className="field-row" style={{ alignItems: 'center', fontWeight: 400 }}>
                <input
                  type="number"
                  min={1}
                  inputMode="numeric"
                  value={intervalMinutes}
                  style={{ width: 110 }}
                  onChange={(e) => setIntervalMinutes(e.target.value)}
                />
                <span style={{ color: 'var(--color-text)' }}>minutes</span>
              </span>
            </label>
          )}

          {scheduleType === 'daily_at' && (
            <div>
              <div className="field-hint" style={{ margin: '0 0 6px', fontWeight: 600, fontSize: 13 }}>At</div>
              <div className="time-chips">
                {dailyTimes.map((time, i) => (
                  <span key={i} className="time-chip">
                    <input
                      type="time"
                      aria-label={`Run time ${i + 1}`}
                      value={time}
                      onChange={(e) => setDailyTimes(dailyTimes.map((t, j) => (j === i ? e.target.value : t)))}
                    />
                    <button
                      type="button"
                      className="icon-button"
                      title="Remove this time"
                      aria-label={`Remove ${time || 'this time'}`}
                      disabled={dailyTimes.length === 1}
                      onClick={() => setDailyTimes(dailyTimes.filter((_, j) => j !== i))}
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </span>
                ))}
                <button
                  type="button"
                  className="text"
                  disabled={dailyTimes.length >= MAX_DAILY_TIMES}
                  onClick={() => setDailyTimes([...dailyTimes, '12:00'])}
                >
                  <Icon name="plus" size={14} />
                  Add time
                </button>
              </div>
            </div>
          )}

          {scheduleType === 'watch' && (
            <p className="hint" style={{ margin: 0 }}>
              Runs the whole job a moment after a new file or folder shows up in any step&apos;s source folder. It uses
              the operating system&apos;s notifications, so there is no polling and no ongoing cost. Folders the job
              writes into aren&apos;t watched, so its own output can&apos;t set it off again.
            </p>
          )}

          {scheduleType !== 'manual' && (
            <Switch
              checked={catchUp}
              onChange={setCatchUp}
              label="Catch up on missed runs"
              hint={
                scheduleType === 'watch'
                  ? 'When FileShuttle starts or the PC wakes, run once to pick up files that arrived in the meantime.'
                  : 'If FileShuttle was closed or the PC was asleep when this was due, run once when it starts or wakes.'
              }
            />
          )}
        </div>
      </section>

      <section className="panel editor-section" aria-labelledby="steps-title">
        <div className="section-head">
          <h2 id="steps-title" className="section-title">Steps</h2>
          {drafts.length > 1 && <span className="muted">Run top to bottom</span>}
          <button
            type="button"
            className="text"
            onClick={addGroup}
            title="Steps in a section are switched on and off together"
          >
            <Icon name="plus" size={14} />
            Add section
          </button>
          <StepByStepButton jobId={jobId} />
        </div>

        {loaded && !drafts.length && (
          <p className="hint" style={{ margin: '0 0 4px' }}>
            A step takes files from one folder and moves, copies, zips, unzips or deletes them. Add as many as you need;
            they run in order.
          </p>
        )}

        {places.show && places.legend.length > 0 && (
          <ul className="loc-legend" aria-label="Folder colors by machine">
            {places.legend.map((item) => (
              <li key={item.label} className={`loc loc-${item.color}`}>
                {item.label}
              </li>
            ))}
          </ul>
        )}

        {regrouped && (
          <div className="notice">
            <Icon name="alert" size={16} />
            <p>
              Some sections had steps spread out in the job. Each section&apos;s steps are now listed together, where its
              first step was, and they run in the order shown once your next change saves.
            </p>
          </div>
        )}

        <ol className="step-list">
          {layout.map((block) => {
            if (block.kind === 'step') return renderStep(block.step, block.index, null);
            const group = groups.find((g) => g.key === block.key);
            if (!group) return null;
            const groupLabel = group.name.trim() || 'Unnamed section';
            const hasSteps = block.steps.length > 0;
            return (
              <StepGroupBox
                key={group.key}
                label={`Section ${groupLabel}`}
                enabled={group.enabled}
                count={block.steps.length}
                offBadge={false}
                lead={
                  layout.length > 1 && (
                    <div className="step-order">
                      <button
                        type="button"
                        className="icon-button"
                        onClick={() => moveGroupBy(group.key, -1)}
                        disabled={!canMoveGroup(group.key, -1)}
                        aria-label={`Move section ${groupLabel} up`}
                        title={hasSteps ? 'Move the section up' : 'Add a step to place this section'}
                      >
                        <Icon name="up" size={16} />
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        onClick={() => moveGroupBy(group.key, 1)}
                        disabled={!canMoveGroup(group.key, 1)}
                        aria-label={`Move section ${groupLabel} down`}
                        title={hasSteps ? 'Move the section down' : 'Add a step to place this section'}
                      >
                        <Icon name="down" size={16} />
                      </button>
                    </div>
                  )
                }
                badge={
                  runsElsewhere(group, workerId) && chipForMachine(workers, group.workerId) ? (
                    <MachineChip
                      name={chipForMachine(workers, group.workerId)!.name}
                      color={chipForMachine(workers, group.workerId)!.color}
                      title={`This section runs on ${chipForMachine(workers, group.workerId)!.name}`}
                    />
                  ) : undefined
                }
                title={
                  <input
                    type="text"
                    aria-label="Section name"
                    value={group.name}
                    maxLength={80}
                    onChange={(e) => changeGroup(group.key, { name: e.target.value })}
                  />
                }
                actions={
                  <>
                    <Switch
                      checked={group.enabled}
                      onChange={(on) => changeGroup(group.key, { enabled: on })}
                      label={group.enabled ? 'On' : 'Off'}
                    />
                    <RunGroupButton jobId={jobId} groupId={savedGroupId(group)} label={groupLabel} />
                    <OverflowMenu
                      label={`Actions for section ${groupLabel}`}
                      items={[
                        { label: 'Add step', icon: 'plus', onSelect: () => addStep(group.key) },
                        {
                          label: group.enabled ? 'Turn off' : 'Turn on',
                          icon: 'stop',
                          onSelect: () => changeGroup(group.key, { enabled: !group.enabled }),
                        },
                        {
                          label: 'Delete section',
                          icon: 'trash',
                          danger: true,
                          title: 'Its steps stay in the job, ungrouped',
                          onSelect: () => setConfirmRemoveGroup(group.key),
                        },
                      ]}
                    />
                  </>
                }
                footer={
                  <button type="button" className="text step-group-add" onClick={() => addStep(group.key)}>
                    <Icon name="plus" size={14} />
                    Add step to this section
                  </button>
                }
              >
                {severalMachines && (
                  <label className="section-machine">
                    <span>Runs on</span>
                    <select
                      aria-label={`Machine for section ${groupLabel}`}
                      value={group.workerId ?? ''}
                      onChange={(e) => changeGroup(group.key, { workerId: e.target.value || null })}
                    >
                      <option value="">Same as the job ({machineName(workerId) || 'its machine'})</option>
                      {workers
                        .filter((w) => w.id !== workerId)
                        .map((w) => (
                          <option key={w.id} value={w.id} disabled={scheduleType === 'watch' && group.workerId !== w.id}>
                            {w.name}
                            {w.kind === 'remote' && !w.online ? ' (offline)' : ''}
                          </option>
                        ))}
                    </select>
                    {scheduleType === 'watch' && (
                      <span className="field-hint" style={{ fontWeight: 400 }}>
                        A job that runs when files arrive keeps all its sections on its own machine.
                      </span>
                    )}
                  </label>
                )}
                {hasSteps ? (
                  <ol className="step-list">{block.steps.map((placed) => renderStep(placed.step, placed.index, group))}</ol>
                ) : (
                  <p className="hint" style={{ margin: 0 }}>
                    No steps yet. Add one here, or use Move to section on a step.
                  </p>
                )}
              </StepGroupBox>
            );
          })}
        </ol>

        <div className="add-row">
          <button type="button" className="outline add-step" onClick={() => addStep()}>
            <Icon name="plus" size={16} />
            {drafts.length ? 'Add step' : 'Add the first step'}
          </button>
          <button
            type="button"
            className="outline add-step add-group"
            onClick={addGroup}
            title="Steps in a section are switched on and off together"
          >
            <Icon name="plus" size={16} />
            Add section
          </button>
        </div>
      </section>

      {isNew && (
        <>
          <div className="editor-pad" />
          <div className="save-bar">
            <div className="save-bar-inner">
              {pageError ? (
                <p className="error-text" role="alert">{pageError}</p>
              ) : (
                <span className="spacer muted">After you create it, changes save automatically.</span>
              )}
              <button className="outline" onClick={() => void leave()}>Cancel</button>
              <button className="primary" onClick={() => void create()} disabled={creating}>
                {creating ? 'Creating…' : 'Create job'}
              </button>
            </div>
          </div>
        </>
      )}

      {editingDraft && (
        <Drawer
          title={editingDraft.name.trim() || `Step ${editingIndex + 1}`}
          subtitle={`Step ${editingIndex + 1} of ${drafts.length}`}
          onClose={() => setEditing(null)}
          footer={
            <>
              <button
                type="button"
                className="outline"
                onClick={() => void openPreview(editingIndex)}
                disabled={previewing !== null}
                title="See which files this step would touch, without changing anything"
              >
                <Icon name="eye" size={16} />
                {previewing === editingDraft.key ? 'Checking…' : 'Preview'}
              </button>
              <span className="spacer" />
              <button type="button" className="primary" onClick={() => setEditing(null)}>Done</button>
            </>
          }
        >
          {drawerError && (
            <div className="notice error" role="alert">
              <Icon name="alert" size={16} />
              <p>{drawerError}</p>
            </div>
          )}
          <MappingFields
            draft={editingDraft}
            onChange={(next) => update(editingDraft.key, next)}
            workerId={editingMachineId}
            remote={workers.find((w) => w.id === editingMachineId)?.kind === 'remote'}
          />
          <button type="button" className="text danger" style={{ marginTop: 8 }} onClick={() => setConfirmRemove(editingIndex)}>
            <Icon name="trash" size={16} />
            Remove this step
          </button>
        </Drawer>
      )}

      {preview && <PreviewDialog title={preview.title} steps={[preview.step]} onClose={() => setPreview(null)} />}

      {removeTarget && confirmRemove !== null && (
        <div className="dialog-overlay">
          <div className="dialog" role="dialog" aria-modal="true">
            <h3>Remove {label(confirmRemove)}?</h3>
            <p>
              {isNew ? 'It is left out of the job.' : 'It is deleted from the job right away.'} Its past runs stay in
              History.
            </p>
            <div className="dialog-actions">
              <button className="outline" onClick={() => setConfirmRemove(null)}>Cancel</button>
              <button className="primary danger-fill" onClick={() => remove(confirmRemove)}>Remove step</button>
            </div>
          </div>
        </div>
      )}

      {moveTarget && drafts.some((d) => d.key === moveTarget.key) && (
        <div className="dialog-overlay">
          <form
            className="dialog"
            role="dialog"
            aria-modal="true"
            onSubmit={(e) => {
              e.preventDefault();
              moveTo();
            }}
          >
            <h3>Move {label(drafts.findIndex((d) => d.key === moveTarget.key))}</h3>
            <label className="field">
              New step number (1 to {drafts.length})
              <input
                type="number"
                min={1}
                max={drafts.length}
                step={1}
                inputMode="numeric"
                autoFocus
                value={moveTarget.text}
                onChange={(e) => setMoveTarget({ ...moveTarget, text: e.target.value, error: null })}
              />
            </label>
            <p className="muted">The other steps shift to make room.</p>
            {moveTarget.error && <p className="error-text" role="alert">{moveTarget.error}</p>}
            <div className="dialog-actions">
              <button type="button" className="outline" onClick={() => setMoveTarget(null)}>Cancel</button>
              <button type="submit" className="primary">Move step</button>
            </div>
          </form>
        </div>
      )}

      {groupTarget && groupTargetIndex >= 0 && (
        <div className="dialog-overlay">
          <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="move-group-title">
            <h3 id="move-group-title">Move {label(groupTargetIndex)} to a section</h3>
            <p className="muted">
              A step joins the end of the section&apos;s steps. Steps in a section are switched on and off together.
            </p>
            <div className="choice-grid" role="radiogroup" aria-label="Section">
              {groups.map((g) => {
                const count = drafts.filter((d) => groupKeyOf(d) === g.key).length;
                const current = groupKeyOf(drafts[groupTargetIndex]) === g.key;
                return (
                  <button
                    key={g.key}
                    type="button"
                    role="radio"
                    aria-checked={current}
                    className={`choice${current ? ' selected' : ''}`}
                    onClick={() => setStepGroup(groupTarget, g.key)}
                  >
                    <strong>{g.name.trim() || 'Unnamed section'}</strong>
                    <span>
                      {count} step{count === 1 ? '' : 's'}
                      {g.enabled ? '' : ' · off'}
                    </span>
                  </button>
                );
              })}
              <button
                type="button"
                role="radio"
                aria-checked={groupKeyOf(drafts[groupTargetIndex]) === null}
                className={`choice${groupKeyOf(drafts[groupTargetIndex]) === null ? ' selected' : ''}`}
                onClick={() => setStepGroup(groupTarget, null)}
              >
                <strong>No section</strong>
                <span>A step on its own</span>
              </button>
              <button type="button" role="radio" aria-checked={false} className="choice" onClick={() => setStepGroup(groupTarget, 'new')}>
                <strong>New section</strong>
                <span>Start a section with this step in it</span>
              </button>
            </div>
            <div className="dialog-actions">
              <button type="button" className="outline" onClick={() => setGroupTarget(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {removeGroupTarget && (
        <div className="dialog-overlay">
          <div className="dialog" role="dialog" aria-modal="true">
            <h3>Delete the section {removeGroupTarget.name.trim() || 'without a name'}?</h3>
            <p>
              Its steps stay in the job where they are, no longer in a section.{' '}
              {isNew ? 'It is left out of the job.' : 'It is deleted from the job right away.'}
            </p>
            <div className="dialog-actions">
              <button className="outline" onClick={() => setConfirmRemoveGroup(null)}>Cancel</button>
              <button className="primary danger-fill" onClick={() => removeGroup(removeGroupTarget.key)}>Delete section</button>
            </div>
          </div>
        </div>
      )}

      {confirmLeave && (
        <div className="dialog-overlay">
          <div className="dialog" role="dialog" aria-modal="true">
            <h3>{isNew ? 'Discard your changes?' : 'Leave with changes not saved?'}</h3>
            <p>
              {isNew
                ? 'This job hasn’t been created yet.'
                : `Your last change couldn’t be saved: ${
                    status.state === 'invalid' || status.state === 'error' ? status.message : 'it is still saving.'
                  } Everything before it is saved.`}
            </p>
            <div className="dialog-actions">
              <button className="outline" onClick={() => setConfirmLeave(false)}>Keep editing</button>
              <button className="primary danger-fill" onClick={() => navigate('/')}>
                {isNew ? 'Discard' : 'Leave anyway'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
