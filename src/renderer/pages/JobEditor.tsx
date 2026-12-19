import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { MAX_DAILY_TIMES, validateJobInput } from '../../shared/schedule';
import { cleanFolderInput } from '../../shared/pathSafety';
import { moveToPosition, stepPositionError } from '../../shared/stepPosition';
import { CreateJobInput, CreateMappingInput, JobMappingInput, JobRecord, ScheduleType, StepPreview, WorkerInfo } from '../../shared/types';
import Icon from '../components/Icon';
import MappingFields, {
  draftFromRecord,
  draftToInput,
  duplicateDraft,
  emptyDraft,
  type MappingDraft,
} from '../components/MappingFields';
import PathText from '../components/PathText';
import PreviewDialog from '../components/PreviewDialog';
import { RunGroupButton, RunStepButton, StepByStepButton } from '../components/StepRunner';
import { Drawer, OverflowMenu, Segmented, Switch } from '../components/ui';
import { ACTION_VERBS } from '../utils/format';
import { errorMessage } from '../utils/errors';
import { editorPlaces } from '../utils/pathLocation';

const SCHEDULE_TYPES: ReadonlyArray<readonly [ScheduleType, string]> = [
  ['manual', 'Manually'],
  ['interval', 'On a timer'],
  ['daily_at', 'Daily'],
  ['watch', 'When files arrive'],
];

/** Everything the form edits, minus the React keys, to tell whether anything changed. */
function snapshot(state: unknown, drafts: MappingDraft[]): string {
  return JSON.stringify([state, drafts.map(({ key: _key, ...rest }) => rest)]);
}

/** A step group as the form edits it. `key` names it before it is saved (saved ones use `g<id>`). */
interface GroupDraft {
  key: string;
  id?: number;
  name: string;
  enabled: boolean;
}

let nextGroupKey = 0;
const newGroupKey = () => `new-${(nextGroupKey += 1)}`;

/** A name no other group of the job has yet: Group 1, Group 2, ... */
function freshGroupName(groups: GroupDraft[]): string {
  const taken = new Set(groups.map((g) => g.name.trim().toLowerCase()));
  let n = groups.length + 1;
  while (taken.has(`group ${n}`)) n += 1;
  return `Group ${n}`;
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
  // The one step open in the side panel (or full-screen sheet on a phone), by draft key.
  const [editing, setEditing] = useState<string | null>(null);
  const [workers, setWorkers] = useState<WorkerInfo[]>([]);
  const [allJobs, setAllJobs] = useState<JobRecord[]>([]);
  const [workerId, setWorkerId] = useState<string | null>(null);
  const [savedWorkerId, setSavedWorkerId] = useState<string | null>(null);
  const [error, setError] = useState<{ text: string; key?: string } | null>(null);
  const [preview, setPreview] = useState<{ title: string; step: StepPreview } | null>(null);
  const [previewing, setPreviewing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [baseline, setBaseline] = useState<string | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<number | null>(null);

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
        setSavedWorkerId(record.workerId);
        const loadedDrafts = record.steps.map(draftFromRecord);
        setDrafts(loadedDrafts);
        setGroups((record.groups ?? []).map((g) => ({ key: `g${g.id}`, id: g.id, name: g.name, enabled: g.enabled })));
        setStepGroups(
          Object.fromEntries(
            loadedDrafts.map((d, i) => [d.key, record.steps[i].groupId == null ? null : `g${record.steps[i].groupId}`])
          )
        );
        setLoaded(true);
      });
    }
  }, [jobId]);

  const groupOf = (draftKey: string): GroupDraft | null => groups.find((g) => g.key === stepGroups[draftKey]) ?? null;
  const formState = {
    name,
    enabled,
    catchUp,
    scheduleType,
    intervalMinutes,
    dailyTimes,
    workerId,
    groups,
    stepGroups: drafts.map((d) => groupOf(d.key)?.key ?? null),
  };
  const current = snapshot(formState, drafts);
  // Taken once the form holds what was loaded, so later edits can be told apart.
  useEffect(() => {
    if (loaded && baseline === null) setBaseline(current);
  }, [loaded, baseline, current]);
  const dirty = baseline !== null && baseline !== current;

  const selected = workers.find((w) => w.id === workerId) ?? null;
  const machineName = (wid: string | null) => workers.find((w) => w.id === wid)?.name ?? '';
  const editingIndex = drafts.findIndex((d) => d.key === editing);
  const editingDraft = editingIndex >= 0 ? drafts[editingIndex] : null;

  const update = (key: string, draft: MappingDraft) => {
    setDrafts((list) => list.map((d) => (d.key === key ? draft : d)));
    if (error?.key === key) setError(null);
  };
  const addStep = () => {
    const draft = emptyDraft();
    setDrafts((list) => [...list, draft]);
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
  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= drafts.length) return;
    const next = [...drafts];
    [next[index], next[target]] = [next[target], next[index]];
    setDrafts(next);
  };
  // Moving one step straight to a typed step number (from 1): the step, the text typed, and why it was refused.
  const [moveTarget, setMoveTarget] = useState<{ key: string; text: string; error: string | null } | null>(null);
  const moveTo = () => {
    if (!moveTarget) return;
    const from = drafts.findIndex((d) => d.key === moveTarget.key);
    const problem = stepPositionError(moveTarget.text, drafts.length);
    if (from < 0 || problem) {
      setMoveTarget({ ...moveTarget, error: problem ?? 'That step is no longer in this job.' });
      return;
    }
    setDrafts(moveToPosition(drafts, from, moveTarget.text));
    setMoveTarget(null);
  };
  const setStepEnabled = (index: number, on: boolean) => update(drafts[index].key, { ...drafts[index], enabled: on });

  const addGroup = () => setGroups((list) => [...list, { key: newGroupKey(), name: freshGroupName(list), enabled: true }]);
  const changeGroup = (key: string, change: Partial<GroupDraft>) =>
    setGroups((list) => list.map((g) => (g.key === key ? { ...g, ...change } : g)));
  // Its steps stay in the job, ungrouped (groupOf finds no group for them any more).
  const removeGroup = (key: string) => setGroups((list) => list.filter((g) => g.key !== key));
  const setStepGroup = (draftKey: string, groupKey: string | null) =>
    setStepGroups((map) => ({ ...map, [draftKey]: groupKey }));

  const label = (index: number) => {
    const n = drafts[index].name.trim();
    return `Step ${index + 1}${n ? ` (${n})` : ''}`;
  };

  /** Folder problems that could never work (a file, a malformed path). A folder that merely isn't there only warns. */
  const hardFolderProblem = async (input: CreateMappingInput): Promise<string | null> => {
    const checks: Array<[string, string, 'source' | 'destination']> = [['Source folder', input.sourcePath, 'source']];
    if (input.actionType !== 'delete') checks.push(['Destination folder', input.destPath, 'destination']);
    for (const [what, folder, role] of checks) {
      const result = await window.fileshuttleAPI.dialogs.checkFolder(folder, role, workerId);
      if (result.status === 'invalid' || result.status === 'not_folder') return `${what}: ${result.message}`;
    }
    return null;
  };

  const stepError = (index: number, text: string) => {
    setError({ text: `${label(index)}: ${text}`, key: drafts[index].key });
    setEditing(drafts[index].key);
  };

  const buildInput = async (): Promise<CreateJobInput | null> => {
    const intervalText = intervalMinutes.trim();
    const mappings: JobMappingInput[] = [];
    for (let i = 0; i < drafts.length; i += 1) {
      const built = draftToInput(drafts[i], workerId);
      if ('error' in built) {
        stepError(i, built.error);
        return null;
      }
      mappings.push({ ...built.input, id: drafts[i].id, groupKey: groupOf(drafts[i].key)?.key ?? null });
    }
    const groupNames = new Set<string>();
    for (const group of groups) {
      const groupName = group.name.trim();
      if (!groupName) {
        setError({ text: 'Every group needs a name.' });
        return null;
      }
      if (groupNames.has(groupName.toLowerCase())) {
        setError({ text: `There are two groups called "${groupName}". Give each group its own name.` });
        return null;
      }
      groupNames.add(groupName.toLowerCase());
    }
    const input: CreateJobInput = {
      workerId: workerId ?? undefined,
      name: name.trim(),
      enabled,
      catchUp: scheduleType !== 'manual' && catchUp,
      scheduleType,
      // Text that isn't a whole number becomes NaN, which validation reports.
      scheduleIntervalMinutes:
        scheduleType === 'interval' ? (/^\d+$/.test(intervalText) ? parseInt(intervalText, 10) : NaN) : null,
      scheduleDailyTimes: scheduleType === 'daily_at' ? dailyTimes.map((t) => t.trim()) : [],
      mappings,
      groups: groups.map((g) => ({ id: g.id, key: g.key, name: g.name.trim(), enabled: g.enabled })),
    };
    const problem = validateJobInput(input);
    if (problem) {
      setError({ text: problem });
      return null;
    }
    for (let i = 0; i < mappings.length; i += 1) {
      const folderProblem = await hardFolderProblem(mappings[i]);
      if (folderProblem) {
        stepError(i, folderProblem);
        return null;
      }
    }
    setError(null);
    return input;
  };

  const save = async () => {
    setSaving(true);
    try {
      const input = await buildInput();
      if (!input) return;
      if (isNew) await window.fileshuttleAPI.jobs.create(input);
      else await window.fileshuttleAPI.jobs.update(jobId!, input);
      navigate('/');
    } catch (err) {
      setError({ text: errorMessage(err) });
    } finally {
      setSaving(false);
    }
  };

  const leave = () => (dirty ? setConfirmLeave(true) : navigate('/'));

  // Previews one step as it stands in the form -- no need to save first.
  const openPreview = async (index: number) => {
    const draft = drafts[index];
    const built = draftToInput(draft, workerId);
    if ('error' in built) {
      stepError(index, built.error);
      return;
    }
    const folderProblem = await hardFolderProblem(built.input);
    if (folderProblem) {
      stepError(index, folderProblem);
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
          })),
        },
        workers
      ),
    [allJobs, jobId, workerId, drafts, workers]
  );
  const placeOf = places.show ? places.placeOf : () => undefined;
  const moving = !isNew && savedWorkerId !== null && workerId !== savedWorkerId;
  const title = isNew ? 'New job' : name.trim() || 'Edit job';
  const drawerError = error && error.key && error.key === editing ? error.text : null;
  const pageError = error && !(error.key && error.key === editing) ? error.text : null;
  const removeTarget = confirmRemove !== null ? drafts[confirmRemove] : null;

  return (
    <div className="page editor">
      <button type="button" className="text back-link" onClick={leave}>
        <Icon name="back" size={16} />
        Jobs
      </button>
      <h1 className="page-title">{title}</h1>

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
          {moving && (
            <div className="notice">
              <Icon name="machine" size={16} />
              <p>
                Saving moves this job from {machineName(savedWorkerId)} to {machineName(workerId)}. Check that the folders
                below exist on {machineName(workerId)}.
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

        <div className="step-groups" aria-label="Step groups">
          <div className="step-groups-head">
            <span className="field-hint" style={{ margin: 0, fontWeight: 600, fontSize: 13 }}>Groups</span>
            <button type="button" className="text" onClick={addGroup}>
              <Icon name="plus" size={14} />
              Add group
            </button>
          </div>
          {groups.length === 0 ? (
            <p className="hint" style={{ margin: 0 }}>
              Put steps in a group to switch them on and off together.
            </p>
          ) : (
            <ul className="step-group-list">
              {groups.map((group) => {
                const count = drafts.filter((d) => groupOf(d.key)?.key === group.key).length;
                return (
                  <li key={group.key} className={`step-group-row${group.enabled ? '' : ' is-off'}`}>
                    <input
                      type="text"
                      aria-label="Group name"
                      value={group.name}
                      maxLength={80}
                      onChange={(e) => changeGroup(group.key, { name: e.target.value })}
                    />
                    <span className="muted step-group-count">
                      {count} step{count === 1 ? '' : 's'}
                    </span>
                    <Switch
                      checked={group.enabled}
                      onChange={(on) => changeGroup(group.key, { enabled: on })}
                      label={group.enabled ? 'On' : 'Off'}
                    />
                    <RunGroupButton jobId={jobId} groupId={group.id} label={group.name} />
                    <button
                      type="button"
                      className="icon-button danger"
                      title="Delete this group (its steps stay, ungrouped)"
                      aria-label={`Delete group ${group.name.trim() || 'without a name'}`}
                      onClick={() => removeGroup(group.key)}
                    >
                      <Icon name="trash" size={16} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <ol className="step-list">
          {drafts.map((draft, i) => {
            const source = cleanFolderInput(draft.sourcePath);
            const dest = cleanFolderInput(draft.destPath);
            const from = source ? placeOf(source) : undefined;
            const to = draft.actionType !== 'delete' && dest ? placeOf(dest) : undefined;
            const crosses = !!from && !!to && from.label !== to.label;
            const group = groupOf(draft.key);
            const groupOff = !!group && !group.enabled;
            return (
              <li
                key={draft.key}
                className={`step-row${draft.enabled && !groupOff ? '' : ' is-off'}${error?.key === draft.key ? ' has-error' : ''}`}
              >
                {drafts.length > 1 && (
                  <div className="step-order">
                    <button type="button" className="icon-button" onClick={() => move(i, -1)} disabled={i === 0} aria-label={`Move ${label(i)} up`} title="Move up">
                      <Icon name="up" size={16} />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      onClick={() => move(i, 1)}
                      disabled={i === drafts.length - 1}
                      aria-label={`Move ${label(i)} down`}
                      title="Move down"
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
                    {draft.enabled && groupOff && <span className="badge subtle">Group off</span>}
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
                {groups.length > 0 && (
                  <select
                    className="step-group-select"
                    aria-label={`Group of ${label(i)}`}
                    title="The group this step is in"
                    value={group?.key ?? ''}
                    onChange={(e) => setStepGroup(draft.key, e.target.value || null)}
                  >
                    <option value="">No group</option>
                    {groups.map((g) => (
                      <option key={g.key} value={g.key}>
                        {g.name.trim() || 'Unnamed group'}
                        {g.enabled ? '' : ' (off)'}
                      </option>
                    ))}
                  </select>
                )}
                <RunStepButton jobId={jobId} mappingId={draft.id} label={label(i)} />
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
                      label: draft.enabled ? 'Turn off' : 'Turn on',
                      icon: 'stop',
                      onSelect: () => setStepEnabled(i, !draft.enabled),
                    },
                    { label: 'Remove', icon: 'trash', danger: true, onSelect: () => setConfirmRemove(i) },
                  ]}
                />
              </li>
            );
          })}
        </ol>

        <button type="button" className="outline add-step" onClick={addStep}>
          <Icon name="plus" size={16} />
          {drafts.length ? 'Add step' : 'Add the first step'}
        </button>
      </section>

      <div className="editor-pad" />
      <div className="save-bar">
        <div className="save-bar-inner">
          {pageError ? (
            <p className="error-text" role="alert">{pageError}</p>
          ) : (
            <span className="spacer muted">{dirty ? 'Unsaved changes' : ''}</span>
          )}
          <button className="outline" onClick={leave}>Cancel</button>
          <button className="primary" onClick={() => void save()} disabled={saving}>
            {saving ? 'Saving…' : isNew ? 'Create job' : 'Save'}
          </button>
        </div>
      </div>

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
            workerId={workerId}
            remote={selected?.kind === 'remote'}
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
            <p>It is deleted when you save the job. Its past runs stay in History.</p>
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
            <p className="muted">The other steps shift to make room. It takes effect when you save the job.</p>
            {moveTarget.error && <p className="error-text" role="alert">{moveTarget.error}</p>}
            <div className="dialog-actions">
              <button type="button" className="outline" onClick={() => setMoveTarget(null)}>Cancel</button>
              <button type="submit" className="primary">Move step</button>
            </div>
          </form>
        </div>
      )}

      {confirmLeave && (
        <div className="dialog-overlay">
          <div className="dialog" role="dialog" aria-modal="true">
            <h3>Discard your changes?</h3>
            <p>You have changes to this job that haven&apos;t been saved.</p>
            <div className="dialog-actions">
              <button className="outline" onClick={() => setConfirmLeave(false)}>Keep editing</button>
              <button className="primary danger-fill" onClick={() => navigate('/')}>Discard</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
