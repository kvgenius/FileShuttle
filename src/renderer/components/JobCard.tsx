import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  computeRunStatus,
  isDestructiveMapping,
  JobPreview,
  JobRecord,
  MappingRecord,
  runStatusClass,
  RunProgressEvent,
  RunStats,
} from '../../shared/types';
import { stepRuns } from '../../shared/stepGroups';
import { effectiveWorkerId } from '../../shared/stepMachines';
import MachineChip, { chipForMachine } from './MachineChip';
import type { MachineRef } from '../utils/pathLocation';
import { layoutSteps } from '../../shared/stepLayout';
import { errorMessage } from '../utils/errors';
import { ACTION_VERBS, countsSummary, plural, relativeTime, scheduleSummary, statusText } from '../utils/format';
import Icon from './Icon';
import PathText, { PathPlace } from './PathText';
import PreviewDialog from './PreviewDialog';
import StepGroupBox from './StepGroupBox';
import { Stepper } from './StepRunner';
import { OverflowMenu } from './ui';

function progressLine(p: RunProgressEvent): string {
  if (p.phase === 'queued') {
    return p.waitingFor ? `Waiting for ${p.waitingFor} to come online…` : 'Waiting for another job to finish…';
  }
  const step = p.stepCount > 1 ? `Step ${p.stepIndex} of ${p.stepCount} (${p.stepName}) · ` : '';
  if (p.phase === 'scanning' || p.total == null) return `${step}Scanning… ${p.scanned.toLocaleString()} files found`;
  return `${step}${p.processed.toLocaleString()} of ${p.total.toLocaleString()} files`;
}

interface Props {
  record: JobRecord;
  onChanged: () => void;
  /** Shown as a badge when more than one machine exists. */
  machineName?: string;
  /** Which machine a step's folder is on, to tint it in that machine's color. */
  placeOf?: (path: string, machineId?: string | null) => PathPlace | undefined;
  /** Every machine (given when there is more than one), to name the machine of a section that is not the job's. */
  machines?: MachineRef[];
}

export default function JobCard({ record, onChanged, machineName, placeOf, machines }: Props) {
  const navigate = useNavigate();
  const [stats, setStats] = useState<RunStats | null>(null);
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null);
  const [running, setRunning] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [preview, setPreview] = useState<JobPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [confirmFirstRun, setConfirmFirstRun] = useState(false);
  // Live progress for this job, whether the run was started here, by a schedule, or by the folder watcher.
  const [progress, setProgress] = useState<RunProgressEvent | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [stepping, setStepping] = useState(false);

  useEffect(() => {
    void window.fileshuttleAPI.jobs.getStats(record.id).then(setStats);
  }, [record.id]);

  useEffect(() => {
    void window.fileshuttleAPI.jobs.getActive().then((active) => {
      setProgress(active.find((event) => event.jobId === record.id) ?? null);
    });
    return window.fileshuttleAPI.jobs.onProgress((event) => {
      if (event.jobId !== record.id) return;
      if (event.phase === 'finished') {
        setProgress(null);
        setCancelling(false);
        // A run that this card didn't start (schedule, watcher) still changes its stats.
        void window.fileshuttleAPI.jobs.getStats(record.id).then(setStats);
      } else {
        setProgress(event);
      }
    });
  }, [record.id]);

  const busy = running || progress !== null;
  const empty = record.steps.length === 0;
  const hasDestructiveStep = record.steps.some((step) => stepRuns(record, step) && isDestructiveMapping(step));
  const lastRun = stats?.lastRun ?? null;
  const lastStatus = lastRun ? computeRunStatus(lastRun) : null;

  const runNow = async () => {
    setRunning(true);
    setStatus(null);
    try {
      const result = await window.fileshuttleAPI.jobs.run(record.id);
      if (result.queuedFor) {
        // Nothing ran: it will when that machine connects. The card shows the wait until then.
        const active = await window.fileshuttleAPI.jobs.getActive();
        setProgress(active.find((event) => event.jobId === record.id) ?? null);
        return;
      }
      const summary = countsSummary(result);
      // A run across machines that stopped part-way says which part and why, and that the rest was not run.
      const stopped = result.stoppedBecause && !result.cancelled ? ` Stopped: ${result.stoppedBecause}` : '';
      setStatus({
        text: `${result.cancelled ? 'Cancelled — ' : 'Finished — '}${summary.charAt(0).toUpperCase()}${summary.slice(1)}.${stopped}`,
        error: result.filesErrored > 0 || !!stopped,
      });
      setStats(await window.fileshuttleAPI.jobs.getStats(record.id));
    } catch (err) {
      setStatus({ text: `Run failed: ${errorMessage(err)}`, error: true });
    } finally {
      setRunning(false);
    }
  };

  const cancelRun = async () => {
    setCancelling(true);
    await window.fileshuttleAPI.jobs.cancel(record.id);
  };

  const openPreview = async () => {
    setConfirmFirstRun(false);
    setPreviewing(true);
    try {
      setPreview(await window.fileshuttleAPI.jobs.preview(record.id));
    } catch (err) {
      setStatus({ text: `Preview failed: ${errorMessage(err)}`, error: true });
    } finally {
      setPreviewing(false);
    }
  };

  // A job that deletes or overwrites and has never run is the riskiest first
  // click there is -- offer a look at what it would do before it does it.
  const requestRun = () => {
    if (hasDestructiveStep && stats && stats.runCount === 0) {
      setConfirmFirstRun(true);
      return;
    }
    void runNow();
  };

  const toggleEnabled = async (enabled: boolean) => {
    await window.fileshuttleAPI.jobs.setEnabled(record.id, enabled);
    onChanged();
  };

  const doDelete = async () => {
    await window.fileshuttleAPI.jobs.delete(record.id);
    setConfirmDelete(false);
    onChanged();
  };

  const duplicate = async () => {
    try {
      const id = await window.fileshuttleAPI.jobs.clone(record.id);
      navigate(`/jobs/${id}`);
    } catch (err) {
      setStatus({ text: `Duplicate failed: ${errorMessage(err)}`, error: true });
    }
  };

  const edit = () => navigate(`/jobs/${record.id}`);

  /** One step's line, numbered in run order. Inside a group's box, the box shows whether the group is off. */
  const renderStep = (step: MappingRecord, i: number, inGroup: boolean) => {
    // A step is looked at on the machine it runs on: its section's, else the job's.
    const where = effectiveWorkerId(record, step);
    const from = placeOf?.(step.sourcePath, where);
    const to = step.actionType !== 'delete' && step.destPath ? placeOf?.(step.destPath, where) : undefined;
    const crosses = !!from && !!to && from.label !== to.label;
    const runs = stepRuns(record, step);
    const offWhy = step.enabled ? ' (its section is off, skipped)' : ' (off, skipped)';
    return (
      <li
        key={`${step.id}-${i}`}
        className={`job-step${(inGroup ? step.enabled : runs) ? '' : ' is-off'}`}
        title={`${step.name}${runs ? '' : offWhy}${crosses ? `\nFrom ${from.label} to ${to.label}` : ''}`}
      >
        <span className="step-num">{i + 1}</span>
        <span className={`action-pill ${step.actionType}`}>{ACTION_VERBS[step.actionType]}</span>
        <span className="route">
          <PathText path={step.sourcePath} place={from} />
          {step.actionType !== 'delete' && (
            <>
              <span className={crosses ? 'route-arrow crosses' : 'route-arrow'}>
                <Icon name="arrow" size={13} />
              </span>
              <PathText path={step.destPath} place={to} />
            </>
          )}
        </span>
      </li>
    );
  };

  return (
    <article className={`card job-card${record.enabled ? '' : ' is-off'}`}>
      <div className="job-card-main">
        <div className="job-card-top">
          <div className="job-card-title">
            <button type="button" onClick={edit} title="Edit this job">{record.name}</button>
            <div className="job-meta">
              <span title={record.catchUp ? 'Catches up on missed runs' : undefined}>
                <Icon name="clock" size={14} />
                {scheduleSummary(record)}
                {record.catchUp && record.scheduleType !== 'manual' ? ' · catches up' : ''}
              </span>
              {machineName && (
                <span>
                  <Icon name="machine" size={14} />
                  {machineName}
                </span>
              )}
              {!record.enabled && <span>Off — schedule paused</span>}
            </div>
          </div>
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={record.enabled}
            aria-label={record.enabled ? `Turn off ${record.name}` : `Turn on ${record.name}`}
            title={record.enabled ? 'On: runs on its schedule' : 'Off: does not run on its schedule'}
            onChange={(e) => void toggleEnabled(e.target.checked)}
          />
        </div>

        {empty ? (
          <p className="muted" style={{ margin: '12px 0 0' }}>No steps yet. Edit the job to add what it should do.</p>
        ) : (
          <ol className="job-steps">
            {layoutSteps(record.steps, (step) => step.groupId, (record.groups ?? []).map((g) => g.id)).map((block) => {
              if (block.kind === 'step') return renderStep(block.step, block.index, false);
              // A group with no steps has nothing to show here.
              const group = record.groups.find((g) => g.id === block.key);
              if (!group || block.steps.length === 0) return null;
              // Said on the section only when it runs somewhere other than the job.
              const chip = group.workerId && group.workerId !== record.workerId ? chipForMachine(machines ?? [], group.workerId) : null;
              return (
                <StepGroupBox
                  key={`g${group.id}`}
                  label={`Section ${group.name}`}
                  title={group.name}
                  enabled={group.enabled}
                  className="compact"
                  badge={chip && <MachineChip name={chip.name} color={chip.color} title={`This section runs on ${chip.name}`} />}
                >
                  <ol className="job-steps">{block.steps.map((placed) => renderStep(placed.step, placed.index, true))}</ol>
                </StepGroupBox>
              );
            })}
          </ol>
        )}

        {progress && (
          <div className="job-progress" role="status">
            <div className="job-progress-line">
              <span>{progressLine(progress)}</span>
              <button className="text danger" onClick={() => void cancelRun()} disabled={cancelling}>
                {cancelling ? 'Cancelling…' : 'Cancel'}
              </button>
            </div>
            {progress.phase === 'processing' && progress.total != null && progress.total > 0 && (
              <progress value={progress.processed} max={progress.total} />
            )}
          </div>
        )}
        {status && (
          <p className={`job-status ${status.error ? 'error-text' : 'muted'}`} role="status">
            {status.text}
          </p>
        )}
      </div>

      <div className="job-card-foot">
        <div className="last-run">
          {lastStatus && <span className={`status-dot ${runStatusClass(lastStatus)}`} title={statusText(lastStatus)} />}
          <span>
            {!stats
              ? ' '
              : lastRun
                ? `Last run ${relativeTime(lastRun.startedAt)} · ${countsSummary(lastRun)}`
                : 'Never run'}
          </span>
        </div>
        <div className="button-row">
          <button
            className="outline"
            onClick={() => void openPreview()}
            disabled={busy || previewing || empty}
            title="See what this job would do, without changing anything"
          >
            <Icon name="eye" size={16} />
            {previewing ? 'Checking…' : 'Preview'}
          </button>
          <button className="primary" onClick={requestRun} disabled={busy || empty}>
            <Icon name="play" size={14} />
            {busy ? 'Running…' : 'Run now'}
          </button>
          <OverflowMenu
            label={`More actions for ${record.name}`}
            items={[
              { label: 'Edit', icon: 'edit', onSelect: edit },
              ...(empty || busy
                ? []
                : [
                    {
                      label: 'Run step by step',
                      icon: 'play' as const,
                      onSelect: () => setStepping(true),
                      title: 'Walk through the steps one at a time: run, skip or stop after each',
                    },
                  ]),
              {
                label: 'Duplicate',
                icon: 'copy',
                onSelect: () => void duplicate(),
                title: 'A copy of this job and its steps, switched off',
              },
              { label: 'Delete', icon: 'trash', danger: true, onSelect: () => setConfirmDelete(true) },
            ]}
          />
        </div>
      </div>

      {preview && (
        <PreviewDialog
          title={`Preview: ${record.name}`}
          steps={preview.steps}
          note={
            preview.steps.length > 1
              ? 'Each step is shown against the folders as they are right now. A step that works on files an earlier step produces may handle more on a real run.'
              : undefined
          }
          onClose={() => setPreview(null)}
          onRun={() => {
            setPreview(null);
            void runNow();
          }}
        />
      )}

      {stepping && (
        <Stepper
          jobId={record.id}
          onClose={() => {
            setStepping(false);
            void window.fileshuttleAPI.jobs.getStats(record.id).then(setStats);
          }}
        />
      )}

      {confirmFirstRun && (
        <div className="dialog-overlay">
          <div className="dialog" role="dialog" aria-modal="true">
            <h3>Preview this job first?</h3>
            <p>
              &quot;{record.name}&quot; deletes or overwrites files and hasn&apos;t been run before.
              A preview shows exactly which files it would touch, without changing anything.
            </p>
            <div className="dialog-actions">
              <button className="outline" onClick={() => setConfirmFirstRun(false)}>Cancel</button>
              <button
                className="outline"
                onClick={() => {
                  setConfirmFirstRun(false);
                  void runNow();
                }}
              >
                Run anyway
              </button>
              <button className="primary" onClick={() => void openPreview()}>Preview first</button>
            </div>
          </div>
        </div>
      )}

      {confirmDelete && (
        <div className="dialog-overlay">
          <div className="dialog" role="dialog" aria-modal="true">
            <h3>Delete “{record.name}”?</h3>
            <p>
              The job and its {plural(record.steps.length, 'step')} will be deleted. Past runs stay in History.
            </p>
            <div className="dialog-actions">
              <button className="outline" onClick={() => setConfirmDelete(false)}>Cancel</button>
              <button className="primary danger-fill" onClick={() => void doDelete()}>Delete job</button>
            </div>
          </div>
        </div>
      )}
    </article>
  );
}
