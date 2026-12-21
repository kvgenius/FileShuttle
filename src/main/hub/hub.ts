import { randomUUID } from 'crypto';
import type { Database } from '../database/sqlite';
import {
  FolderRole,
  JobPreview,
  JobRecord,
  MappingConfig,
  RunAllSummary,
  RUN_SCOPES,
  RunProgressEvent,
  RunResult,
  RunScope,
  RunStepsRequest,
  RunStepsResult,
  SegmentOutcome,
  StepPreview,
} from '../../shared/types';
import {
  HubCommand,
  HubToWorker,
  jobFinishedAckId,
  RunFinishedMessage,
  WORKER_OFFLINE_AFTER_MS,
  WorkerToHub,
} from '../../shared/workerProtocol';
import * as repo from '../database/repository';
import { runnableSteps, withGroupSwitchesApplied } from '../../shared/stepGroups';
import { spansMachines, splitIntoSegments } from '../../shared/stepMachines';
import {
  getLocalWorkerId,
  getQueuedRun,
  getScheduleVersion,
  getWorker,
  getWorkerSettings,
  listQueuedRuns,
  ownerOf,
  queueRun,
  recordWorkerHello,
  removeQueuedRun,
  saveWorkerSettings,
  setScheduleAcked,
  touchWorker,
} from '../database/workers';
import { aggregateResults, JobAlreadyRunningError } from '../worker/runExecutor';
import { parseSettingsChange, parseSettingsOutcome, parseSettingsView, type SettingsOutcome } from '../../shared/workerSettings';
import {
  APPROVAL_PROTOCOL_VERSION,
  RUN_STEPS_PROTOCOL_VERSION,
  SEGMENTS_PROTOCOL_VERSION,
  SETTINGS_PROTOCOL_VERSION,
} from '../../shared/workerProtocol';
import { parseApprovalOp, parsePending, parseRegistrationOptions, type ApprovalResult, type PendingApproval, type RegistrationOptions } from '../../shared/approvals';

/** The transport as the hub sees one worker: send to it, and be handed what it sends. */
export interface HubEndpoint {
  send(message: HubToWorker): void;
  onMessage(handler: (message: WorkerToHub) => void): void;
  /** Ends the connection (a network endpoint does; the in-process one has nothing to end). */
  close?(reason: string): void;
}

export interface HubOptions {
  getDb: () => Database;
  /** The clock, for presence (tests move it). */
  now?: () => number;
}

/** A question to a worker that has not been answered for this long fails (runs and undos can take hours). */
const COMMAND_TIMEOUT_MS = 120_000;

interface WorkerLink {
  endpoint: HubEndpoint;
  /** The worker said hello; schedules are only sent after that. */
  introduced: boolean;
  lastSentVersion: number | null;
  /** When anything last arrived from this worker (milliseconds). Presence is judged from it. */
  lastHeard: number;
  /** The protocol version the worker said it speaks (0 until it says hello). */
  protocolVersion: number;
}

/** A run of a job across machines (or on a machine other than the job's) while the hub is walking its parts. */
interface CrossRun {
  jobName: string;
  /** Set by a cancel: the part now running is stopped and no later part starts. */
  cancelled: boolean;
  /** The machine running a part right now. */
  currentWorkerId: string | null;
  /** Steps before the part now running, and all steps of the run: progress is shown across the whole run. */
  offset: number;
  total: number;
}

/** A run the hub refused before starting anything (a machine is offline, too old or paused). */
export class RunRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunRefusedError';
  }
}

interface Pending {
  workerId: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
  jobId: number | null;
}

/**
 * The hub: owns the database. It keeps the worker registry, hands each worker its schedule,
 * forwards commands (run, cancel, preview, undo, folder lookups) to the right worker by request
 * id, and turns the workers' reports into database rows (run history above all).
 *
 * The window and the phone page both reach a worker through here.
 */
export class Hub {
  private links = new Map<string, WorkerLink>();
  private pending = new Map<string, Pending>();
  private activeRuns = new Map<number, { event: RunProgressEvent; workerId: string }>();
  /** Jobs the hub is running part by part. This is the job's one run lock while a run moves between machines. */
  private crossRuns = new Map<number, CrossRun>();
  private progressListener: ((event: RunProgressEvent) => void) | null = null;

  constructor(private opts: HubOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private get db(): Database {
    return this.opts.getDb();
  }

  /**
   * Registers a worker's endpoint. The worker is sent its schedule when it says hello. A worker that
   * connects again replaces its earlier connection (which is closed): a machine has one live link.
   */
  attachWorker(workerId: string, endpoint: HubEndpoint): void {
    const earlier = this.links.get(workerId);
    if (earlier) this.dropLink(workerId, earlier, 'This machine connected again from somewhere else.', true);
    const link: WorkerLink = { endpoint, introduced: false, lastSentVersion: null, lastHeard: this.now(), protocolVersion: 0 };
    this.links.set(workerId, link);
    endpoint.onMessage((message) => {
      // A connection that has been replaced or dropped no longer speaks for the worker.
      if (this.links.get(workerId) !== link) return;
      this.handleReport(workerId, link, message);
    });
  }

  /** The worker's connection ended on its own (the socket closed). Ignored if it was already replaced. */
  detachWorker(workerId: string, endpoint: HubEndpoint): void {
    const link = this.links.get(workerId);
    if (link && link.endpoint === endpoint) this.dropLink(workerId, link, 'The connection ended.', false);
  }

  /** Cuts a worker off now (used when its machine is removed). */
  disconnectWorker(workerId: string, reason: string): void {
    const link = this.links.get(workerId);
    if (link) this.dropLink(workerId, link, reason, true);
  }

  private dropLink(workerId: string, link: WorkerLink, reason: string, closeEndpoint: boolean): void {
    if (this.links.get(workerId) === link) this.links.delete(workerId);
    let name = 'The machine';
    try {
      name = getWorker(this.db, workerId)?.name ?? name;
    } catch {
      // The database is already closed (the server is stopping and this socket closed after it).
    }
    for (const [requestId, entry] of [...this.pending]) {
      if (entry.workerId !== workerId) continue;
      this.pending.delete(requestId);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error(`"${name}" went offline.`));
    }
    // What it was running is no longer being reported on: clear those cards.
    for (const [jobId, active] of [...this.activeRuns]) {
      if (active.workerId !== workerId) continue;
      this.activeRuns.delete(jobId);
      this.progressListener?.({ ...active.event, phase: 'finished' });
    }
    if (closeEndpoint) {
      try {
        link.endpoint.close?.(reason);
      } catch {
        // already gone
      }
    }
  }

  /**
   * True while the worker is connected, has said hello and has been heard from lately. A local
   * (in-process) worker is online for as long as it is attached. A remote one that stays silent
   * for 90 s (three missed heartbeats) is shown offline.
   */
  isOnline(workerId: string): boolean {
    const link = this.links.get(workerId);
    if (!link?.introduced) return false;
    if (getWorker(this.db, workerId)?.kind !== 'remote') return true;
    return this.now() - link.lastHeard <= WORKER_OFFLINE_AFTER_MS;
  }

  /** Where progress for every run, manual or scheduled, goes (the main process forwards it to the windows and phones). */
  setProgressListener(listener: ((event: RunProgressEvent) => void) | null): void {
    this.progressListener = listener;
  }

  /** Ids of the workers that are attached right now. */
  connectedWorkerIds(): string[] {
    return [...this.links.keys()];
  }

  /**
   * Jobs that are queued or running right now, with their latest progress, plus the runs waiting for
   * a machine that is offline (those are kept in the database, so a restart of the hub keeps them).
   */
  getActiveRuns(): RunProgressEvent[] {
    const events = [...this.activeRuns.values()].map((entry) => entry.event);
    for (const queued of listQueuedRuns(this.db)) {
      if (this.activeRuns.has(queued.jobId)) continue;
      const event = this.waitingEvent(queued.jobId, queued.workerId);
      if (event) events.push(event);
    }
    return events;
  }

  private waitingEvent(jobId: number, workerId: string): RunProgressEvent | null {
    const job = repo.getJob(this.db, jobId);
    if (!job) return null;
    return {
      jobId,
      jobName: job.name,
      phase: 'queued',
      stepIndex: 0,
      stepCount: runnableSteps(job).length,
      stepName: '',
      scanned: 0,
      processed: 0,
      total: null,
      waitingFor: getWorker(this.db, workerId)?.name ?? 'the machine',
    };
  }

  // Schedule sync ------------------------------------------------------------

  /**
   * Sends every connected worker its schedule if the database has a newer version than the one
   * it was last sent. Cheap to call: call it after anything that may have changed a schedule.
   */
  syncSchedules(): void {
    for (const [workerId, link] of this.links) {
      if (!link.introduced) continue;
      const version = getScheduleVersion(this.db, workerId);
      if (version === link.lastSentVersion) continue;
      this.sendSchedule(workerId, link);
    }
  }

  private sendSchedule(workerId: string, link: WorkerLink): void {
    const db = this.db;
    const version = getScheduleVersion(db, workerId);
    link.lastSentVersion = version;
    const understandsSections = link.protocolVersion >= SEGMENTS_PROTOCOL_VERSION;
    // A worker that does not know sections have machines would run every step of such a job itself, so it is never sent one.
    const owned = repo.listJobs(db, false, workerId).filter((job) => understandsSections || !spansMachines(job));
    const ownedIds = new Set(owned.map((job) => job.id));
    link.endpoint.send({
      type: 'schedule',
      version,
      schedule: {
        mappings: repo.listMappings(db, false, workerId).filter((mapping) => ownedIds.has(mapping.jobId)),
        // Each step's switch already says whether it runs, so a worker from before step groups skips a switched-off group.
        jobs: owned.map(withGroupSwitchesApplied),
        ...(understandsSections ? { segmentJobs: repo.listJobsWithSectionsOn(db, workerId).map(withGroupSwitchesApplied) } : {}),
      },
    });
  }

  // Reports from workers -------------------------------------------------------

  private handleReport(workerId: string, link: WorkerLink, message: WorkerToHub): void {
    const now = new Date().toISOString();
    link.lastHeard = this.now();
    if (message.type !== 'hello' && !link.introduced) return;
    switch (message.type) {
      case 'hello':
        recordWorkerHello(this.db, workerId, message, now);
        link.introduced = true;
        link.protocolVersion = message.protocolVersion;
        // A worker that connects is always sent the current schedule, whatever it says it has.
        this.sendSchedule(workerId, link);
        this.flushQueuedRuns(workerId);
        return;
      case 'scheduleAck':
        setScheduleAcked(this.db, workerId, message.version);
        return;
      case 'commandResult':
        this.settle(workerId, message);
        return;
      case 'runStarted':
        // Nothing to store until the step ends; a run that dies leaves no row (as before).
        touchWorker(this.db, workerId, now);
        return;
      case 'progress': {
        // A worker can only report on its own jobs, or on a job it runs a section of.
        if (!repo.workerMayReportOnJob(this.db, workerId, message.event.jobId)) return;
        let event = message.event;
        const cross = this.crossRuns.get(event.jobId);
        if (cross) {
          // Each part ends with a "finished" of its own: the card stays until the whole run ends (see runAcrossMachines).
          if (event.phase === 'finished') return;
          event = {
            ...event,
            jobName: event.jobName || cross.jobName,
            stepIndex: event.stepIndex > 0 ? event.stepIndex + cross.offset : 0,
            stepCount: cross.total,
          };
        }
        if (event.phase === 'finished') this.activeRuns.delete(event.jobId);
        else this.activeRuns.set(event.jobId, { event, workerId });
        this.progressListener?.(event);
        return;
      }
      case 'runRequest':
        // A job that spans machines cannot be run by its own machine alone: its scheduler asks the hub to run it in parts.
        if (ownerOf(this.db, 'jobs', message.jobId) !== workerId || link.protocolVersion < SEGMENTS_PROTOCOL_VERSION) return;
        this.runJob(message.jobId, 'scheduled').catch((err) => {
          if (err instanceof JobAlreadyRunningError) return;
          console.warn(`[worker ${workerId}] the scheduled run of job ${message.jobId} did not run: ${err instanceof Error ? err.message : err}`);
        });
        return;
      case 'runFinished':
        this.storeRun(workerId, message);
        // Acknowledged whether it was new, a duplicate or unusable: the worker may forget it either way.
        link.endpoint.send({ type: 'ack', id: String(message.runUid) });
        return;
      case 'jobFinished':
        if (message.completed && ownerOf(this.db, 'jobs', message.jobId) === workerId) {
          repo.setJobLastRun(this.db, message.jobId, message.startedAt);
        }
        link.endpoint.send({ type: 'ack', id: jobFinishedAckId(message) });
        return;
      case 'log':
        console[message.level === 'error' || message.level === 'warn' ? message.level : 'info'](
          `[worker ${workerId}] ${String(message.message).slice(0, 2000)}`
        );
        return;
      case 'heartbeat':
        touchWorker(this.db, workerId, now);
        return;
      case 'settingsReport': {
        // What a worker says about its own settings is checked before it is kept; an odd report leaves the last one in place.
        const settings = parseSettingsView(message.settings);
        if (settings && link.protocolVersion >= SETTINGS_PROTOCOL_VERSION) saveWorkerSettings(this.db, workerId, settings, now);
        else console.warn(`[worker ${workerId}] ignored a settings report it could not read`);
        return;
      }
    }
  }

  /** Writes one finished step to run history, once: a report delivered twice is ignored. */
  private storeRun(workerId: string, message: RunFinishedMessage): void {
    const db = this.db;
    if (!isUsableRunReport(message)) {
      console.warn(`[worker ${workerId}] ignored a run report it could not read`);
      return;
    }
    // A mapping or job deleted while the step ran keeps its history row, with no link (as the
    // old code did through ON DELETE SET NULL). One that belongs to another machine is not linked either.
    const mappingId =
      message.mappingId != null && repo.workerMayReportOnMapping(db, workerId, message.mappingId) ? message.mappingId : null;
    const jobId = message.jobId != null && repo.workerMayReportOnJob(db, workerId, message.jobId) ? message.jobId : null;
    const { runId, duplicate } = repo.recordRunOnce(db, {
      mappingId,
      mappingNameSnapshot: message.mappingNameSnapshot,
      triggerType: message.triggerType,
      result: message.result,
      status: message.status,
      errorMessage: message.errorMessage,
      triggeredByRunId: message.triggeredByRunUid ? repo.getRunIdByUid(db, message.triggeredByRunUid) : null,
      jobId,
      jobNameSnapshot: message.jobNameSnapshot,
      workerId,
      runUid: message.runUid,
      runScope: RUN_SCOPES.includes(message.runScope as RunScope) ? (message.runScope as RunScope) : null,
    });
    if (duplicate || !message.undoesRunUid) return;
    const undone = repo.getRunIdByUid(db, message.undoesRunUid);
    if (undone != null && repo.getRun(db, undone)?.workerId === workerId) repo.markRunUndone(db, undone, runId);
  }

  // Commands ---------------------------------------------------------------

  private settle(workerId: string, message: Extract<WorkerToHub, { type: 'commandResult' }>): void {
    const entry = this.pending.get(message.requestId);
    // An answer only counts from the worker that was asked.
    if (!entry || entry.workerId !== workerId) return;
    this.pending.delete(message.requestId);
    if (entry.timer) clearTimeout(entry.timer);
    if (message.ok) {
      entry.resolve(message.payload);
    } else if (message.errorCode === 'job_already_running' && entry.jobId != null) {
      entry.reject(new JobAlreadyRunningError(entry.jobId));
    } else {
      entry.reject(new Error(message.error ?? 'The worker could not do that.'));
    }
  }

  /** Sends a command to a worker and waits for its answer. The send itself happens before this returns. */
  private command<T>(
    workerId: string,
    build: (requestId: string) => HubCommand,
    options: { jobId?: number; untimed?: boolean } = {}
  ): Promise<T> {
    const link = this.links.get(workerId);
    if (!link?.introduced || !this.isOnline(workerId)) {
      return Promise.reject(this.notConnectedError(workerId));
    }
    // A worker acts only on the schedule it holds, so it is brought up to date first. Messages
    // arrive in order, so the new schedule is always applied before the command that follows.
    this.syncSchedules();
    const requestId = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = options.untimed
        ? null
        : setTimeout(() => {
            this.pending.delete(requestId);
            reject(new Error('The worker did not answer in time.'));
          }, COMMAND_TIMEOUT_MS);
      timer?.unref?.();
      this.pending.set(requestId, {
        workerId,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        jobId: options.jobId ?? null,
      });
      link.endpoint.send(build(requestId));
    });
  }

  private notConnectedError(workerId: string): Error {
    const worker = getWorker(this.db, workerId);
    if (worker?.kind === 'remote') return new Error(`The machine "${worker.name}" is offline.`);
    return new Error('The worker for this is not connected.');
  }

  private workerOfJob(jobId: number): string {
    const owner = ownerOf(this.db, 'jobs', jobId);
    if (!owner) throw new Error(`No job with id ${jobId}`);
    return owner;
  }

  /**
   * Runs a job on its machine. A manual run for a remote machine that is offline is queued instead
   * (kept in the database, shown as waiting, cancellable) and resolves at once with `queuedFor` set;
   * it is sent when the machine reconnects.
   */
  runJob(jobId: number, trigger: 'manual' | 'scheduled' = 'manual'): Promise<RunResult> {
    let workerId: string;
    try {
      workerId = this.workerOfJob(jobId);
    } catch (err) {
      return Promise.reject(err);
    }
    // A job with a section on another machine is run by the hub, part by part. All other jobs are run as always.
    const job = repo.getJob(this.db, jobId);
    if (job && spansMachines(job)) return this.runAcrossMachines(job, runnableSteps(job), { trigger, scope: null });
    if (trigger === 'manual' && !this.isOnline(workerId)) {
      const worker = getWorker(this.db, workerId);
      if (worker?.kind === 'remote' && !worker.removedAt) return Promise.resolve(this.queueOffline(jobId, workerId, worker.name));
    }
    return this.command<RunResult>(
      workerId,
      (requestId) => ({ type: 'runNow', requestId, jobId, trigger }),
      { jobId, untimed: true }
    );
  }

  /**
   * Runs only part of a job now, on its machine (see RunStepsRequest for what is picked and which switches a pick
   * overrides). Unlike "Run now" it is never queued for an offline machine: picking a step is something done while
   * watching, so an offline machine is refused with a message instead. A job already running is refused too
   * (JobAlreadyRunningError), as a second whole-job run is.
   */
  async runSteps(jobId: number, request: RunStepsRequest): Promise<RunStepsResult> {
    const job = repo.getJob(this.db, jobId);
    if (!job) throw new Error('That job no longer exists.');
    const { mappingIds, scope } = pickSteps(job, request);
    // A step or section runs on ITS machine: a job with a section on another machine goes through the part-by-part run,
    // where each picked step is sent to the machine it belongs on (one part when they all share one).
    if (spansMachines(job)) {
      const picked = new Set(mappingIds);
      return this.runAcrossMachines(job, job.steps.filter((step) => picked.has(step.id)), { trigger: 'manual', scope });
    }
    const link = this.links.get(job.workerId);
    if (link?.introduced && link.protocolVersion < RUN_STEPS_PROTOCOL_VERSION) {
      const name = getWorker(this.db, job.workerId)?.name ?? 'The machine';
      throw new Error(`"${name}" is running an older File Shuttle that can only run the whole job. Update it first.`);
    }
    return this.command<RunStepsResult>(
      job.workerId,
      (requestId) => ({ type: 'runSteps', requestId, jobId, mappingIds, scope }),
      { jobId, untimed: true }
    );
  }

  /**
   * Runs steps of a job that are on more than one machine (or on a machine other than the job's): cut into contiguous
   * parts of one machine (splitIntoSegments), sent one after another, each only when the one before has ended well.
   *
   * - Nothing starts unless every machine needed is online, speaks protocol 6 and is not paused (RunRefusedError).
   * - One run lock for the whole job (crossRuns), held across the parts.
   * - Each part is a `runSteps` command to the machine, which checks its own allowed folders per step. The parts'
   *   history rows are chained (triggeredByRunUid), so the run reads as one in the history, like a normal job run.
   * - The run stops after the first part that has an error (a step with file errors, a step refused, a part that ended
   *   early) or that could not be finished (the machine went away, a cancel). Later parts never start. The result says
   *   which parts ran (`segments`) and why it stopped (`stoppedBecause`).
   * - A whole-job run that ends without a stop counts as the job's last run, as on one machine.
   */
  private async runAcrossMachines(
    job: JobRecord,
    steps: JobRecord['steps'],
    options: { trigger: 'manual' | 'scheduled'; scope: RunScope | null }
  ): Promise<RunStepsResult> {
    const db = this.db;
    if (this.crossRuns.has(job.id)) throw new JobAlreadyRunningError(job.id);
    const segments = splitIntoSegments(job, steps);
    const nameOf = (workerId: string) => getWorker(db, workerId)?.name ?? 'The machine';
    for (const segment of segments) {
      const name = nameOf(segment.workerId);
      const link = this.links.get(segment.workerId);
      if (!link?.introduced || !this.isOnline(segment.workerId)) {
        throw new RunRefusedError(`The machine "${name}" is offline, so "${job.name}" was not run. Nothing was started.`);
      }
      if (link.protocolVersion < SEGMENTS_PROTOCOL_VERSION) {
        throw new RunRefusedError(
          `"${name}" is running an older File Shuttle that cannot run a section for a job on another machine. Update it first. Nothing was started.`
        );
      }
      if (getWorkerSettings(db, segment.workerId)?.settings.pause.paused) {
        throw new RunRefusedError(`The machine "${name}" is paused, so "${job.name}" was not run. Nothing was started.`);
      }
    }
    const cross: CrossRun = { jobName: job.name, cancelled: false, currentWorkerId: null, offset: 0, total: steps.length };
    this.crossRuns.set(job.id, cross);
    const startedAt = new Date().toISOString();
    const outcomes: SegmentOutcome[] = segments.map((segment) => ({
      workerId: segment.workerId,
      workerName: nameOf(segment.workerId),
      stepCount: segment.steps.length,
      stepsRun: 0,
      state: 'notRun',
      message: null,
    }));
    const parts: RunStepsResult[] = [];
    let stoppedBecause: string | null = null;
    let cancelled = false;
    let triggeredByRunUid: string | null = null;
    try {
      let offset = 0;
      for (const [index, segment] of segments.entries()) {
        const outcome = outcomes[index];
        if (cross.cancelled) {
          stoppedBecause = 'The run was cancelled.';
          cancelled = true;
          break;
        }
        cross.currentWorkerId = segment.workerId;
        cross.offset = offset;
        const mappingIds = segment.steps.map((step) => step.id);
        const chain = triggeredByRunUid;
        let part: RunStepsResult;
        try {
          part = await this.command<RunStepsResult>(
            segment.workerId,
            (requestId) => ({
              type: 'runSteps',
              requestId,
              jobId: job.id,
              mappingIds,
              scope: options.scope,
              trigger: options.trigger,
              triggeredByRunUid: chain,
            }),
            { jobId: job.id, untimed: true }
          );
        } catch (err) {
          // Nothing has run yet: the caller is told as for any run that did not start.
          if (!parts.length) throw err;
          const why = err instanceof Error ? err.message : String(err);
          outcome.state = 'stopped';
          outcome.message = why;
          stoppedBecause = `Part ${index + 1} on "${outcome.workerName}" could not be run: ${why}`;
          break;
        }
        parts.push(part);
        outcome.stepsRun = part.steps.length;
        const lastRunUid = part.steps.length ? part.steps[part.steps.length - 1].runUid : undefined;
        if (lastRunUid) triggeredByRunUid = lastRunUid;
        offset += segment.steps.length;
        if (part.cancelled || cross.cancelled) {
          outcome.state = 'stopped';
          outcome.message = 'Cancelled.';
          stoppedBecause = 'The run was cancelled.';
          cancelled = true;
          break;
        }
        const bad = part.steps.find((step) => step.errorMessage || step.status === 'error' || step.status === 'partial');
        if (bad || part.steps.length < segment.steps.length) {
          outcome.state = 'failed';
          outcome.message = bad
            ? bad.errorMessage ?? `Step "${bad.mappingName}" had errors.`
            : 'It ended before its last step.';
          stoppedBecause = `Part ${index + 1} on "${outcome.workerName}" had a problem (${outcome.message}) so the rest was not run.`;
          break;
        }
        outcome.state = 'ok';
      }
    } finally {
      this.crossRuns.delete(job.id);
      this.activeRuns.delete(job.id);
      this.progressListener?.({
        jobId: job.id,
        jobName: job.name,
        phase: 'finished',
        stepIndex: 0,
        stepCount: 0,
        stepName: '',
        scanned: 0,
        processed: 0,
        total: null,
      });
    }
    const aggregated = aggregateResults(parts);
    // Only a whole-job run that went all the way counts as the job's last run (see jobFinished on one machine).
    if (options.scope === null && !stoppedBecause && parts.some((part) => part.steps.length)) {
      repo.setJobLastRun(db, job.id, startedAt);
      const owner = this.links.get(job.workerId);
      if (owner?.introduced && owner.protocolVersion >= SEGMENTS_PROTOCOL_VERSION) {
        owner.endpoint.send({ type: 'jobRan', jobId: job.id, startedAt });
      }
    }
    return {
      ...aggregated,
      ...(cancelled ? { cancelled: true } : {}),
      steps: parts.flatMap((part) => part.steps),
      segments: outcomes,
      stoppedBecause,
    };
  }

  private queueOffline(jobId: number, workerId: string, machineName: string): RunResult {
    queueRun(this.db, { jobId, workerId, trigger: 'manual' }, new Date().toISOString());
    const event = this.waitingEvent(jobId, workerId);
    if (event) this.progressListener?.(event);
    const now = new Date().toISOString();
    return {
      startedAt: now,
      finishedAt: now,
      fileOutcomes: [],
      filesMoved: 0,
      filesCopied: 0,
      filesDeleted: 0,
      filesSkipped: 0,
      filesErrored: 0,
      filesExtracted: 0,
      filesZipped: 0,
      queuedFor: machineName,
    };
  }

  /** Sends the runs that were waiting for this machine, now that it is back. */
  private flushQueuedRuns(workerId: string): void {
    for (const queued of listQueuedRuns(this.db, workerId)) {
      removeQueuedRun(this.db, queued.jobId);
      this.command<RunResult>(
        workerId,
        (requestId) => ({ type: 'runNow', requestId, jobId: queued.jobId, trigger: queued.trigger }),
        { jobId: queued.jobId, untimed: true }
      ).catch((err) => {
        if (!(err instanceof JobAlreadyRunningError)) {
          console.warn(`[worker ${workerId}] a queued run of job ${queued.jobId} did not run: ${err instanceof Error ? err.message : err}`);
        }
        // Whatever showed it as waiting is cleared (a run that did start reports its own end).
        if (!this.activeRuns.has(queued.jobId)) {
          const event = this.waitingEvent(queued.jobId, workerId);
          if (event) this.progressListener?.({ ...event, phase: 'finished' });
        }
      });
    }
  }

  /** Runs every enabled job in turn. A job that is already running is skipped, not treated as a failure. */
  async runAllEnabled(trigger: 'manual' | 'scheduled' = 'manual'): Promise<RunResult[]> {
    return (await this.runEnabledJobs(trigger)).map((r) => r.result);
  }

  private async runEnabledJobs(trigger: 'manual' | 'scheduled'): Promise<{ job: JobRecord; result: RunResult }[]> {
    const ran: { job: JobRecord; result: RunResult }[] = [];
    for (const job of repo.listJobs(this.db, true)) {
      try {
        const result = await this.runJob(job.id, trigger);
        // A run queued for an offline machine has not happened yet.
        if (!result.queuedFor) ran.push({ job, result });
      } catch (err) {
        if (err instanceof JobAlreadyRunningError) continue;
        // A job that needs a machine that is offline is left out of "run all"; the rest still run.
        if (err instanceof RunRefusedError) {
          console.warn(`"${job.name}" was not run: ${err.message}`);
          continue;
        }
        throw err;
      }
    }
    return ran;
  }

  async runAll(): Promise<RunAllSummary> {
    const ran = await this.runEnabledJobs('manual');
    const results = ran.map((r) => r.result);
    return {
      jobCount: results.length,
      // The mappings of the jobs that ran (a switched-off mapping is skipped by its job).
      mappingCount: ran.reduce((sum, r) => sum + runnableSteps(r.job).length, 0),
      filesMoved: results.reduce((sum, r) => sum + r.filesMoved, 0),
      filesSkipped: results.reduce((sum, r) => sum + r.filesSkipped, 0),
      filesErrored: results.reduce((sum, r) => sum + r.filesErrored, 0),
    };
  }

  /** Asks a queued or running job to stop before its next file. Work already done is kept. */
  cancelJob(jobId: number): Promise<boolean> {
    const owner = ownerOf(this.db, 'jobs', jobId);
    if (!owner) return Promise.resolve(false);
    // A run that is moving between machines: stop the part that is running and start no later one.
    const cross = this.crossRuns.get(jobId);
    if (cross) {
      cross.cancelled = true;
      const current = cross.currentWorkerId;
      if (!current) return Promise.resolve(true);
      return this.command<boolean>(current, (requestId) => ({ type: 'cancel', requestId, jobId })).then(
        () => true,
        () => true
      );
    }
    // A run still waiting for an offline machine is simply forgotten.
    const waiting = getQueuedRun(this.db, jobId);
    if (waiting && !this.activeRuns.has(jobId)) {
      const event = this.waitingEvent(jobId, waiting.workerId);
      removeQueuedRun(this.db, jobId);
      if (event) this.progressListener?.({ ...event, phase: 'finished' });
      return Promise.resolve(true);
    }
    return this.command<boolean>(owner, (requestId) => ({ type: 'cancel', requestId, jobId }));
  }

  async previewMapping(config: MappingConfig, workerId?: string): Promise<StepPreview> {
    const steps = await this.command<StepPreview[]>(workerId ?? getLocalWorkerId(this.db), (requestId) => ({
      type: 'preview',
      requestId,
      configs: [config],
    }));
    return steps[0];
  }

  /**
   * Previews every enabled step against the folders as they are right now. Steps after the first
   * are shown the same way, so a step that consumes the output of an earlier step will look
   * emptier here than it will on a real run.
   */
  async previewJob(jobId: number): Promise<JobPreview> {
    const job = repo.getJob(this.db, jobId);
    if (!job) throw new Error(`No job with id ${jobId}`);
    // Each step is looked at on the machine it runs on (its section's, else the job's), in job order.
    const steps: StepPreview[] = [];
    for (const segment of splitIntoSegments(job, runnableSteps(job))) {
      const configs = segment.steps.map(repo.toMappingConfig);
      steps.push(
        ...(await this.command<StepPreview[]>(segment.workerId, (requestId) => ({
          type: 'preview',
          requestId,
          configs,
        })))
      );
    }
    return { jobId: job.id, jobName: job.name, steps };
  }

  async undo(runId: number): Promise<RunResult> {
    const db = this.db;
    const original = repo.getRun(db, runId);
    if (!original) throw new Error(`No run with id ${runId}`);
    const fileOutcomes = repo.getRunDetail(db, runId);
    return this.command<RunResult>(
      original.workerId,
      (requestId) => ({
        type: 'undo',
        requestId,
        originalRunUid: original.runUid,
        mappingId: original.mappingId,
        mappingNameSnapshot: `Undo of “${baseMappingName(db, original)}”`,
        jobId: original.jobId,
        jobNameSnapshot: original.jobNameSnapshot,
        startedAt: original.startedAt,
        finishedAt: original.finishedAt,
        originalWasUndo: original.triggerType === 'undo',
        fileOutcomes,
      }),
      { untimed: true }
    );
  }

  /**
   * Asks a machine to change one of its own settings. The machine decides (see classifyChange): a tightening is
   * applied at once, a widening is not applied from here. Its answer, and the settings it reports with it, are kept
   * and returned. The change is checked here too, so a malformed request never reaches the machine.
   */
  async changeWorkerSettings(workerId: string, changeInput: unknown): Promise<SettingsOutcome> {
    const worker = getWorker(this.db, workerId);
    if (!worker || worker.removedAt) throw new Error('There is no such machine.');
    if (worker.kind !== 'remote') {
      throw new Error('This machine runs inside the hub. What it may touch is set by its service (see the server settings), not here.');
    }
    const change = parseSettingsChange(changeInput);
    if (!change) throw new Error('That is not a change this page can ask for.');
    const link = this.links.get(workerId);
    if (link?.introduced && link.protocolVersion < SETTINGS_PROTOCOL_VERSION) {
      throw new Error(`"${worker.name}" is running an older File Shuttle that keeps no settings the hub can change. Update it first.`);
    }
    const payload = await this.command<unknown>(workerId, (requestId) => ({ type: 'settingsChange', requestId, change }));
    const outcome = parseSettingsOutcome(payload);
    if (!outcome) throw new Error(`"${worker.name}" answered with something the hub could not read.`);
    saveWorkerSettings(this.db, workerId, outcome.settings, new Date().toISOString());
    return outcome;
  }

  /**
   * Passes an approval request to a machine (list what waits, a passkey signature, deny, a new passkey) and returns what
   * the machine says. The hub only carries the bytes: the machine checks the signature against the public key it
   * stored, and applies only the change it wrote down itself.
   */
  private async approvalCommand(workerId: string, requestInput: unknown): Promise<ApprovalResult> {
    const worker = getWorker(this.db, workerId);
    if (!worker || worker.removedAt) throw new Error('There is no such machine.');
    if (worker.kind !== 'remote') {
      throw new Error('This machine runs inside the hub. What it may touch is set by its service (see the server settings), not here.');
    }
    const request = parseApprovalOp(requestInput);
    if (!request) throw new Error('That is not an approval this page can send.');
    const link = this.links.get(workerId);
    if (link?.introduced && link.protocolVersion < APPROVAL_PROTOCOL_VERSION) {
      throw new Error(`"${worker.name}" is running a File Shuttle that cannot approve changes with a passkey. Update it first.`);
    }
    const payload = await this.command<unknown>(workerId, (requestId) => ({ type: 'approval', requestId, request }));
    const result = readApprovalResult(payload);
    if (!result) throw new Error(`"${worker.name}" answered with something the hub could not read.`);
    if (result.op === 'outcome') saveWorkerSettings(this.db, workerId, result.outcome.settings, new Date().toISOString());
    return result;
  }

  /** The requests waiting for approval on a machine, as the machine reports them. */
  async listApprovals(workerId: string): Promise<PendingApproval[]> {
    const result = await this.approvalCommand(workerId, { op: 'list' });
    return result.op === 'list' ? result.pending : [];
  }

  /** The machine's own log lines about its settings and approvals (what changed, what was refused, what approved it). */
  async recentApprovalLog(workerId: string): Promise<string[]> {
    const result = await this.approvalCommand(workerId, { op: 'recent' });
    return result.op === 'recent' ? result.lines : [];
  }

  /** Starts a new passkey for a machine: what the browser needs to make it. */
  async beginPasskey(workerId: string, label: unknown): Promise<RegistrationOptions> {
    const result = await this.approvalCommand(workerId, { op: 'registerBegin', label });
    if (result.op === 'registerBegin') return result.registration;
    throw new Error(result.op === 'outcome' ? result.outcome.message : 'The machine would not start a passkey.');
  }

  /** The other approval steps (a signature, a denial, the new passkey coming back), all answered with the machine's outcome. */
  async answerApproval(workerId: string, request: unknown): Promise<SettingsOutcome> {
    const result = await this.approvalCommand(workerId, request);
    if (result.op !== 'outcome') throw new Error('The machine answered something unexpected.');
    return result.outcome;
  }

  listFolder(folder: string | null | undefined, workerId?: string): Promise<unknown> {
    return this.command(workerId ?? getLocalWorkerId(this.db), (requestId) => ({
      type: 'listFolder',
      requestId,
      folder: folder ?? null,
    }));
  }

  checkFolder(folder: string, role: FolderRole, workerId?: string): Promise<unknown> {
    return this.command(workerId ?? getLocalWorkerId(this.db), (requestId) => ({
      type: 'checkFolder',
      requestId,
      folder,
      role,
    }));
  }
}

/** Reads what a machine answered to an approval request. Anything odd is null. */
function readApprovalResult(value: unknown): ApprovalResult | null {
  if (typeof value !== 'object' || value === null) return null;
  const o = value as Record<string, unknown>;
  switch (o.op) {
    case 'list': {
      if (!Array.isArray(o.pending)) return null;
      const pending: PendingApproval[] = [];
      for (const p of o.pending) {
        const parsed = parsePending(p);
        if (parsed) pending.push(parsed);
      }
      return { op: 'list', pending };
    }
    case 'recent':
      return Array.isArray(o.lines)
        ? { op: 'recent', lines: o.lines.filter((l): l is string => typeof l === 'string').map((l) => l.slice(0, 700)).slice(-100) }
        : null;
    case 'registerBegin': {
      const registration = parseRegistrationOptions(o.registration);
      return registration ? { op: 'registerBegin', registration } : null;
    }
    case 'outcome': {
      const outcome = parseSettingsOutcome(o.outcome);
      return outcome ? { op: 'outcome', outcome } : null;
    }
  }
  return null;
}

/**
 * Which of the job's steps a jobs:runSteps request picks, in job order, and how the run is marked in history.
 * Throws a plain sentence when the request names nothing runnable.
 */
export function pickSteps(job: JobRecord, request: RunStepsRequest): { mappingIds: number[]; scope: RunScope } {
  if (!request || typeof request !== 'object') throw new Error('Say which steps to run.');
  const hasIds = Array.isArray(request.mappingIds);
  const hasGroup = request.groupId != null;
  if (hasIds === hasGroup) throw new Error('Pick either some steps or one section to run.');
  if (hasIds) {
    const wanted = new Set(request.mappingIds!.map(Number));
    if (!wanted.size) throw new Error('Pick at least one step to run.');
    const steps = job.steps.filter((step) => wanted.has(step.id));
    if (steps.length !== wanted.size) throw new Error('A step you picked is no longer part of this job.');
    return { mappingIds: steps.map((s) => s.id), scope: request.stepper ? 'stepper' : 'step' };
  }
  const groupId = Number(request.groupId);
  const group = job.groups.find((g) => g.id === groupId);
  if (!group) throw new Error('That section is no longer part of this job.');
  const inGroup = job.steps.filter((step) => step.groupId === groupId);
  if (!inGroup.length) throw new Error(`The section “${group.name}” has no steps.`);
  const steps = request.includeSwitchedOff ? inGroup : inGroup.filter((step) => step.enabled);
  if (!steps.length) throw new Error(`Every step of the section “${group.name}” is switched off.`);
  return { mappingIds: steps.map((s) => s.id), scope: request.stepper ? 'stepper' : 'group' };
}

const TRIGGERS = ['manual', 'scheduled', 'undo', 'system'];
const STATUSES = ['success', 'with_skips', 'partial', 'error'];

/** A report from another machine is checked before it is written: wrong shapes are dropped, not stored. */
function isUsableRunReport(message: RunFinishedMessage): boolean {
  const result = message.result as RunResult | undefined;
  return (
    typeof message.runUid === 'string' &&
    message.runUid.length > 0 &&
    message.runUid.length <= 100 &&
    typeof message.mappingNameSnapshot === 'string' &&
    TRIGGERS.includes(message.triggerType) &&
    STATUSES.includes(message.status) &&
    !!result &&
    typeof result === 'object' &&
    Array.isArray(result.fileOutcomes) &&
    typeof result.startedAt === 'string' &&
    typeof result.finishedAt === 'string'
  );
}

function baseMappingName(db: Database, run: { mappingId: number | null; mappingNameSnapshot: string }): string {
  if (run.mappingId == null) return run.mappingNameSnapshot;
  const record = repo.getMapping(db, run.mappingId);
  if (record) return record.name;
  const snapshot = run.mappingNameSnapshot;
  if (snapshot.startsWith('Undo of “') && snapshot.endsWith('”')) {
    return snapshot.slice('Undo of “'.length, -1);
  }
  return snapshot;
}
