import { useEffect, useMemo, useState } from 'react';
import {
  JobRecord,
  MappingRecord,
  RunStepsRequest,
  RunStepsResult,
  StepPreview,
  StepRunOutcome,
} from '../../shared/types';
import { stepRuns } from '../../shared/stepGroups';
import { errorMessage } from '../utils/errors';
import { ACTION_VERBS, countsSummary, plural, statusText } from '../utils/format';
import Icon from './Icon';
import PathText from './PathText';
import PreviewDialog from './PreviewDialog';

/**
 * Running only part of a job, by hand: one step, one section, or the whole job step by step.
 *
 * Everything here works on the job as saved (it is loaded fresh from the hub), so what is shown is exactly what runs.
 * A pick is explicit: a step that is switched off, or in a switched-off section, still runs when picked, after a
 * confirmation that says it is off (see RunStepsRequest). The buttons are self-contained so they can sit in any step
 * row, section header or card.
 */

/** Why a normal run would skip this step, or null when it runs. */
function skipReason(job: JobRecord, step: MappingRecord): string | null {
  if (stepRuns(job, step)) return null;
  return step.enabled ? 'Its section is switched off.' : 'This step is switched off.';
}

function useSavedJob(jobId: number): { job: JobRecord | null; error: string | null; reload: () => void } {
  const [job, setJob] = useState<JobRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    window.fileshuttleAPI.jobs.get(jobId).then(
      (record) => {
        if (!live) return;
        if (record) setJob(record);
        else setError('This job has not been saved yet, or no longer exists.');
      },
      (err) => live && setError(errorMessage(err))
    );
    return () => {
      live = false;
    };
  }, [jobId, tick]);
  return { job, error, reload: () => setTick((t) => t + 1) };
}

function StepRoute({ step }: { step: MappingRecord }) {
  return (
    <span className="route">
      <span className={`action-pill ${step.actionType}`}>{ACTION_VERBS[step.actionType]}</span>
      <PathText path={step.sourcePath} />
      {step.actionType !== 'delete' && (
        <>
          <span className="route-arrow">
            <Icon name="arrow" size={13} />
          </span>
          <PathText path={step.destPath} />
        </>
      )}
    </span>
  );
}

function OutcomeLine({ outcome }: { outcome: StepRunOutcome }) {
  const bad = outcome.status === 'error' || outcome.status === 'partial';
  return (
    <p className={bad ? 'error-text' : 'muted'} style={{ margin: '4px 0' }}>
      <strong>{outcome.mappingName}</strong>: {statusText(outcome.status)} · {countsSummary(outcome.counts)}
      {outcome.errorMessage ? ` · ${outcome.errorMessage}` : ''}
    </p>
  );
}

async function previewSteps(steps: readonly MappingRecord[]): Promise<StepPreview[]> {
  const previews: StepPreview[] = [];
  for (const step of steps) previews.push(await window.fileshuttleAPI.mappings.preview(step.id));
  return previews;
}

export type RunPartTarget = { kind: 'step'; mappingId: number } | { kind: 'group'; groupId: number };

/** Confirms and runs one step or one group of a saved job, then shows what it did. */
export function RunPartDialog({
  jobId,
  target,
  onClose,
  onRan,
}: {
  jobId: number;
  target: RunPartTarget;
  onClose: () => void;
  onRan?: (result: RunStepsResult) => void;
}) {
  const { job, error: loadError } = useSavedJob(jobId);
  const [includeOff, setIncludeOff] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<RunStepsResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<StepPreview[] | null>(null);
  const [previewing, setPreviewing] = useState(false);

  const picked = useMemo(() => {
    if (!job) return null;
    if (target.kind === 'step') {
      const step = job.steps.find((s) => s.id === target.mappingId);
      if (!step) return { problem: 'This step is not saved in the job yet. Save the job first.' } as const;
      const index = job.steps.indexOf(step);
      return { title: `Run step ${index + 1}: ${step.name}`, steps: [step], offSteps: [], why: skipReason(job, step) } as const;
    }
    const group = job.groups.find((g) => g.id === target.groupId);
    if (!group) return { problem: 'This section is not saved in the job yet. Save the job first.' } as const;
    const inGroup = job.steps.filter((s) => s.groupId === group.id);
    const offSteps = inGroup.filter((s) => !s.enabled);
    return {
      title: `Run the section “${group.name}”`,
      steps: includeOff ? inGroup : inGroup.filter((s) => s.enabled),
      offSteps,
      why: group.enabled ? null : 'This section is switched off.',
    } as const;
  }, [job, target, includeOff]);

  const run = async () => {
    const request: RunStepsRequest =
      target.kind === 'step' ? { mappingIds: [target.mappingId] } : { groupId: target.groupId, includeSwitchedOff: includeOff };
    setRunning(true);
    setError(null);
    try {
      const done = await window.fileshuttleAPI.jobs.runSteps(jobId, request);
      setResult(done);
      onRan?.(done);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setRunning(false);
    }
  };

  const openPreview = async (steps: readonly MappingRecord[]) => {
    setPreviewing(true);
    setError(null);
    try {
      setPreview(await previewSteps(steps));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPreviewing(false);
    }
  };

  const problem = loadError ?? (picked && 'problem' in picked ? picked.problem : null);
  const ready = picked && !('problem' in picked) ? picked : null;

  return (
    <div className="dialog-overlay">
      <div className="dialog" role="dialog" aria-modal="true" aria-label={ready?.title ?? 'Run part of the job'}>
        <h3>{ready?.title ?? 'Run part of the job'}</h3>
        {problem && <p className="error-text">{problem}</p>}
        {!problem && !ready && <p className="muted">Loading…</p>}
        {ready && !result && (
          <>
            <p className="muted" style={{ marginTop: 0 }}>
              Runs only {ready.steps.length === 1 ? 'this step' : `these ${ready.steps.length} steps, in order`}, as last
              saved. The rest of the job does not run.
            </p>
            <ol className="job-steps">
              {ready.steps.map((step) => (
                <li key={step.id} className="job-step">
                  <span className="step-num">{job!.steps.indexOf(step) + 1}</span>
                  <StepRoute step={step} />
                </li>
              ))}
            </ol>
            {ready.why && (
              <div className="notice warn" role="note">
                <Icon name="alert" size={16} />
                <p>{ready.why} A normal run skips it; running it from here runs it anyway.</p>
              </div>
            )}
            {ready.offSteps.length > 0 && (
              <label className="field-row" style={{ alignItems: 'center', gap: 8 }}>
                <input type="checkbox" checked={includeOff} onChange={(e) => setIncludeOff(e.target.checked)} />
                Also run the {plural(ready.offSteps.length, 'step')} in this section that{' '}
                {ready.offSteps.length === 1 ? 'is' : 'are'} switched off
              </label>
            )}
          </>
        )}
        {result && (
          <div role="status">
            <p>
              {result.cancelled ? 'Stopped — ' : 'Done — '}
              {countsSummary(result)}.
            </p>
            {result.steps.map((outcome) => (
              <OutcomeLine key={outcome.mappingId} outcome={outcome} />
            ))}
            {result.stoppedBecause && !result.cancelled && (
              <p className="error-text" role="alert">
                Stopped: {result.stoppedBecause}
              </p>
            )}
            <p className="muted">It is in History, marked as a partial run, and can be undone there.</p>
          </div>
        )}
        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button className="outline" onClick={onClose} disabled={running}>
            {result ? 'Close' : 'Cancel'}
          </button>
          {ready && !result && (
            <>
              <button
                className="outline"
                onClick={() => void openPreview(ready.steps)}
                disabled={running || previewing || !ready.steps.length}
              >
                <Icon name="eye" size={16} />
                {previewing ? 'Checking…' : 'Preview'}
              </button>
              <button className="primary" onClick={() => void run()} disabled={running || !ready.steps.length}>
                <Icon name="play" size={14} />
                {running ? 'Running…' : ready.why ? 'Run anyway' : 'Run'}
              </button>
            </>
          )}
        </div>
      </div>
      {preview && (
        <PreviewDialog
          title={`Preview: ${ready?.title ?? ''}`}
          steps={preview}
          onClose={() => setPreview(null)}
          onRun={() => {
            setPreview(null);
            void run();
          }}
          runLabel="Run"
        />
      )}
    </div>
  );
}

/** A small play button for a step row or card: runs just that saved step (after a confirmation). */
export function RunStepButton({ jobId, mappingId, label }: { jobId: number | null; mappingId: number | null | undefined; label?: string }) {
  const [open, setOpen] = useState(false);
  if (!jobId || !mappingId) return null;
  return (
    <>
      <button
        type="button"
        className="icon-button"
        title="Run this step"
        aria-label={label ? `Run ${label}` : 'Run this step'}
        onClick={() => setOpen(true)}
      >
        <Icon name="play" size={14} />
      </button>
      {open && <RunPartDialog jobId={jobId} target={{ kind: 'step', mappingId }} onClose={() => setOpen(false)} />}
    </>
  );
}

/** A small play button for a section header: runs just that saved section's steps (after a confirmation). */
export function RunGroupButton({ jobId, groupId, label }: { jobId: number | null; groupId: number | null | undefined; label?: string }) {
  const [open, setOpen] = useState(false);
  if (!jobId || !groupId) return null;
  return (
    <>
      <button
        type="button"
        className="icon-button"
        title="Run this section"
        aria-label={label ? `Run section ${label}` : 'Run this section'}
        onClick={() => setOpen(true)}
      >
        <Icon name="play" size={14} />
      </button>
      {open && <RunPartDialog jobId={jobId} target={{ kind: 'group', groupId }} onClose={() => setOpen(false)} />}
    </>
  );
}

type StepState = { kind: 'ran'; outcome: StepRunOutcome } | { kind: 'skipped' } | { kind: 'failed'; error: string };

/**
 * Walks the saved job's steps in order (all of them, or one section's): shows the next step, runs or skips it, shows
 * what it did, and moves on. Steps a normal run would skip are shown as such and skipped by default (Run anyway is
 * offered). Each step that runs is its own history row, marked "Step by step", so each can be undone on its own.
 */
export function Stepper({ jobId, onClose }: { jobId: number; onClose: () => void }) {
  const { job, error: loadError } = useSavedJob(jobId);
  const [groupFilter, setGroupFilter] = useState<'all' | number>('all');
  const [index, setIndex] = useState(0);
  const [states, setStates] = useState<Record<number, StepState>>({});
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<StepPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);

  const steps = useMemo(
    () => (job ? job.steps.filter((s) => groupFilter === 'all' || s.groupId === groupFilter) : []),
    [job, groupFilter]
  );
  const started = Object.keys(states).length > 0;
  const current = steps[index] ?? null;
  const finished = !!job && index >= steps.length;
  const why = job && current ? skipReason(job, current) : null;
  const last = index > 0 ? steps[index - 1] : null;
  const lastState = last ? states[last.id] : undefined;
  const groupName = (id: number | null) => job?.groups.find((g) => g.id === id)?.name ?? null;

  const runCurrent = async () => {
    if (!current) return;
    setRunning(true);
    setError(null);
    try {
      const result = await window.fileshuttleAPI.jobs.runSteps(jobId, { mappingIds: [current.id], stepper: true });
      const outcome = result.steps[0] ?? {
        mappingId: current.id,
        mappingName: current.name,
        status: 'success' as const,
        errorMessage: null,
        counts: result,
      };
      setStates((s) => ({ ...s, [current.id]: { kind: 'ran', outcome } }));
      setIndex((i) => i + 1);
    } catch (err) {
      // Nothing ran (the job was busy, the machine is offline...): stay on this step so it can be tried again.
      setError(errorMessage(err));
    } finally {
      setRunning(false);
    }
  };

  const skipCurrent = () => {
    if (!current) return;
    setStates((s) => ({ ...s, [current.id]: { kind: 'skipped' } }));
    setError(null);
    setIndex((i) => i + 1);
  };

  const stopRun = async () => {
    await window.fileshuttleAPI.jobs.cancel(jobId).catch(() => undefined);
  };

  const openPreview = async () => {
    if (!current) return;
    setPreviewing(true);
    setError(null);
    try {
      setPreview(await window.fileshuttleAPI.mappings.preview(current.id));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPreviewing(false);
    }
  };

  const ranCount = Object.values(states).filter((s) => s.kind === 'ran').length;
  const skippedCount = Object.values(states).filter((s) => s.kind === 'skipped').length;

  return (
    <div className="dialog-overlay">
      <div className="dialog dialog-wide" role="dialog" aria-modal="true" aria-label="Run step by step">
        <h3>Run step by step{job ? `: ${job.name}` : ''}</h3>
        {loadError && <p className="error-text">{loadError}</p>}
        {!loadError && !job && <p className="muted">Loading…</p>}

        {job && job.groups.length > 0 && !started && (
          <label className="field" style={{ maxWidth: 320 }}>
            Steps to walk through
            <select
              value={groupFilter === 'all' ? '' : String(groupFilter)}
              onChange={(e) => {
                setGroupFilter(e.target.value ? Number(e.target.value) : 'all');
                setIndex(0);
              }}
            >
              <option value="">All steps of the job</option>
              {job.groups.map((g) => (
                <option key={g.id} value={g.id}>
                  Only the section “{g.name}”{g.enabled ? '' : ' (off)'}
                </option>
              ))}
            </select>
          </label>
        )}

        {job && steps.length === 0 && <p className="muted">There are no saved steps to run.</p>}

        {job && steps.length > 0 && (
          <ol className="job-steps" aria-label="Steps">
            {steps.map((step, i) => {
              const state = states[step.id];
              const off = skipReason(job, step);
              const mark =
                state?.kind === 'ran' ? statusText(state.outcome.status) : state?.kind === 'skipped' ? 'Skipped' : i === index ? 'Next' : off ? 'Off' : '';
              return (
                <li
                  key={step.id}
                  className={`job-step${off ? ' is-off' : ''}`}
                  aria-current={i === index ? 'step' : undefined}
                  style={i === index ? { fontWeight: 600 } : undefined}
                >
                  <span className="step-num">{job.steps.indexOf(step) + 1}</span>
                  <span className="step-name">{step.name}</span>
                  {mark && <span className="badge subtle">{mark}</span>}
                </li>
              );
            })}
          </ol>
        )}

        {last && lastState?.kind === 'ran' && (
          <div role="status" className="panel" style={{ padding: 8, margin: '8px 0' }}>
            <OutcomeLine outcome={lastState.outcome} />
          </div>
        )}

        {job && current && (
          <section className="panel" style={{ padding: 12, margin: '8px 0' }} aria-label="Next step">
            <p className="muted" style={{ margin: 0 }}>
              Step {index + 1} of {steps.length}
              {current.groupId != null && groupName(current.groupId) ? ` · section “${groupName(current.groupId)}”` : ''}
            </p>
            <h4 style={{ margin: '4px 0' }}>{current.name}</h4>
            <StepRoute step={current} />
            {why && (
              <div className="notice warn" style={{ marginTop: 8 }}>
                <Icon name="alert" size={16} />
                <p>{why} A normal run skips it, so it is skipped here unless you run it anyway.</p>
              </div>
            )}
          </section>
        )}

        {finished && steps.length > 0 && (
          <p role="status">
            Done: {plural(ranCount, 'step')} ran, {skippedCount} skipped. Each step that ran is in History (marked “Step by
            step”) and can be undone there.
          </p>
        )}

        {error && (
          <p className="error-text" role="alert">
            {error}
          </p>
        )}

        <div className="dialog-actions">
          {running ? (
            <button className="outline danger" onClick={() => void stopRun()}>
              <Icon name="stop" size={14} />
              Stop this step
            </button>
          ) : (
            <button className="outline" onClick={onClose}>
              {finished ? 'Close' : 'Stop'}
            </button>
          )}
          {current && (
            <>
              <button className="outline" onClick={() => void openPreview()} disabled={running || previewing}>
                <Icon name="eye" size={16} />
                {previewing ? 'Checking…' : 'Preview'}
              </button>
              <button className={why ? 'primary' : 'outline'} onClick={skipCurrent} disabled={running}>
                Skip
              </button>
              <button className={why ? 'outline' : 'primary'} onClick={() => void runCurrent()} disabled={running}>
                <Icon name="play" size={14} />
                {running ? 'Running…' : why ? 'Run anyway' : started ? 'Run next' : 'Run'}
              </button>
            </>
          )}
        </div>
      </div>
      {preview && (
        <PreviewDialog
          title={`Preview: ${preview.mappingName}`}
          steps={[preview]}
          onClose={() => setPreview(null)}
          onRun={() => {
            setPreview(null);
            void runCurrent();
          }}
          runLabel={why ? 'Run anyway' : 'Run'}
        />
      )}
    </div>
  );
}

/** "Run step by step": opens the stepper for a saved job. */
export function StepByStepButton({
  jobId,
  className = 'text',
  onClosed,
}: {
  jobId: number | null;
  className?: string;
  onClosed?: () => void;
}) {
  const [open, setOpen] = useState(false);
  if (!jobId) return null;
  return (
    <>
      <button type="button" className={className} onClick={() => setOpen(true)} title="Walk through the job one step at a time">
        <Icon name="play" size={14} />
        Run step by step
      </button>
      {open && (
        <Stepper
          jobId={jobId}
          onClose={() => {
            setOpen(false);
            onClosed?.();
          }}
        />
      )}
    </>
  );
}
