import { randomUUID } from 'crypto';
import { Database, transaction } from './sqlite';
import {
  CreateJobInput,
  CreateMappingInput,
  FileOutcome,
  FilterRule,
  HistoryListFilter,
  JobGroupInput,
  JobMappingInput,
  JobRecord,
  MappingConfig,
  MappingRecord,
  RUN_SCOPES,
  RunResult,
  RunScope,
  RunStats,
  RunSummary,
  StepGroup,
  StepGroupInput,
  UpdateJobInput,
  UpdateMappingInput,
} from '../../shared/types';
import { normalizeFilterGroups } from '../../shared/filterGroups';
import { normalizeDailyTimes } from '../../shared/schedule';
import { moveToPosition } from '../../shared/stepPosition';
import { lastInsertId, queryAll, queryOne, run, toBool, toInt } from './dbHelpers';
import { bumpScheduleVersion, getLocalWorkerId, ownerOf } from './workers';
import { effectiveWorkerId, watchSpansMachinesProblem } from '../../shared/stepMachines';

function rowToFilterRule(row: Record<string, unknown>): FilterRule {
  return {
    field: String(row.field) as FilterRule['field'],
    operator: String(row.operator) as FilterRule['operator'],
    value: String(row.value),
    group: Number(row.group_index),
  };
}

function loadFilters(db: Database, mappingId: number): FilterRule[] {
  return queryAll(
    db,
    'SELECT field, operator, value, group_index FROM filter_rules WHERE mapping_id = ? ORDER BY sort_order',
    [mappingId]
  ).map(rowToFilterRule);
}

function rowToRecord(db: Database, row: Record<string, unknown>): MappingRecord {
  const id = Number(row.id);
  return {
    id,
    workerId: String(row.worker_id),
    name: String(row.name),
    sourcePath: String(row.source_path),
    destPath: String(row.dest_path),
    recursive: toBool(row.recursive),
    actionType: String(row.action_type) as MappingRecord['actionType'],
    conflictPolicy: String(row.conflict_policy) as MappingRecord['conflictPolicy'],
    enabled: toBool(row.enabled),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    filters: loadFilters(db, id),
    keepNewest: toInt(row.keep_newest),
    keepNewestPerExtension: toBool(row.keep_newest_per_extension),
    copyNewerOnly: toBool(row.copy_newer_only),
    deletePermanently: toBool(row.delete_permanently),
    jobId: Number(row.job_id),
    sortOrder: Number(row.sort_order),
    groupId: toInt(row.group_id),
  };
}

function replaceFilterRules(db: Database, mappingId: number, filters: FilterRule[]): void {
  run(db, 'DELETE FROM filter_rules WHERE mapping_id = ?', [mappingId]);
  normalizeFilterGroups(filters).forEach((filter, index) => {
    run(
      db,
      'INSERT INTO filter_rules (mapping_id, field, operator, value, group_index, sort_order) VALUES (?, ?, ?, ?, ?, ?)',
      [mappingId, filter.field, filter.operator, filter.value, filter.group, index]
    );
  });
}

export function toMappingConfig(record: MappingRecord): MappingConfig {
  return {
    id: record.id,
    name: record.name,
    sourcePath: record.sourcePath,
    destPath: record.destPath,
    recursive: record.recursive,
    conflictPolicy: record.conflictPolicy,
    filters: record.filters,
    actionType: record.actionType,
    keepNewest: record.keepNewest,
    keepNewestPerExtension: record.keepNewestPerExtension,
    copyNewerOnly: record.copyNewerOnly === true,
    deletePermanently: record.deletePermanently === true,
  };
}

/**
 * Raises the schedule version of the worker that owns this mapping or job (no-op when it is gone), and of every
 * machine that runs a step of the job (each of them holds a copy of the job, see Hub.sendSchedule).
 */
function bumpOwner(db: Database, table: 'mappings' | 'jobs', id: number): void {
  const workerId = ownerOf(db, table, id);
  if (!workerId) return;
  const jobId = table === 'jobs' ? id : getMapping(db, id)?.jobId;
  bumpMachines(db, [workerId, ...(jobId == null ? [] : jobMachineIds(db, jobId))]);
}

/**
 * The machines that run steps of this job: the job's own machine and the machine of every section that has a step in
 * it. A change to the job must raise the schedule version of all of them (and, when the change moved a step from one
 * machine to another, of the machines it had before too: take this before the change and bump both).
 */
export function jobMachineIds(db: Database, jobId: number): string[] {
  const rows = queryAll(
    db,
    `SELECT DISTINCT COALESCE(g.worker_id, j.worker_id) AS worker_id
       FROM mappings m
       JOIN jobs j ON j.id = m.job_id
       LEFT JOIN step_groups g ON g.id = m.group_id
      WHERE m.job_id = ?`,
    [jobId]
  ).map((row) => String(row.worker_id));
  const owner = ownerOf(db, 'jobs', jobId);
  return [...new Set([...(owner ? [owner] : []), ...rows])];
}

function bumpMachines(db: Database, workerIds: readonly string[]): void {
  for (const workerId of new Set(workerIds)) bumpScheduleVersion(db, workerId);
}

/** How many sections (step groups) are set to run on this machine. */
export function countSectionsOn(db: Database, workerId: string): number {
  return Number(queryOne(db, 'SELECT COUNT(*) AS n FROM step_groups WHERE worker_id = ?', [workerId])?.n ?? 0);
}

/** The machine a saved step runs on (its section's, else its job's); null when the step does not exist. */
export function effectiveWorkerOfMapping(db: Database, mappingId: number): string | null {
  const row = queryOne(
    db,
    `SELECT COALESCE(g.worker_id, m.worker_id) AS worker_id
       FROM mappings m LEFT JOIN step_groups g ON g.id = m.group_id
      WHERE m.id = ?`,
    [mappingId]
  );
  return row?.worker_id ? String(row.worker_id) : null;
}

/**
 * Whether this machine may report on this job (a step's progress or finished run): it owns the job, or it runs a step
 * of the job in a section that is set to it. A machine can never report on a job it has nothing to do with.
 */
export function workerMayReportOnJob(db: Database, workerId: string, jobId: number): boolean {
  if (ownerOf(db, 'jobs', jobId) === workerId) return true;
  return !!queryOne(db, 'SELECT 1 AS x FROM step_groups WHERE job_id = ? AND worker_id = ? LIMIT 1', [jobId, workerId]);
}

/** Same for a step: its job's machine or the machine of its section. */
export function workerMayReportOnMapping(db: Database, workerId: string, mappingId: number): boolean {
  return effectiveWorkerOfMapping(db, mappingId) === workerId || ownerOf(db, 'mappings', mappingId) === workerId;
}

/** Refuses a save that would leave a job that starts when files arrive with steps on another machine. */
function assertWatchStaysOnOneMachine(db: Database, jobId: number): void {
  const job = getJob(db, jobId);
  const problem = job ? watchSpansMachinesProblem(job) : null;
  if (problem) throw new Error(problem);
}

/** A machine a job may be put on: it exists and has not been removed. */
function assertUsableWorker(db: Database, workerId: string): void {
  const row = queryOne(db, 'SELECT removed_at FROM workers WHERE id = ?', [workerId]);
  if (!row) throw new Error('That machine does not exist.');
  if (row.removed_at) throw new Error('That machine has been removed.');
}

/** The job's machine. A mapping always runs there, so a mapping save that names another machine is refused. */
function jobOwner(db: Database, jobId: number): string {
  const owner = ownerOf(db, 'jobs', jobId);
  if (!owner) throw new Error('That job no longer exists.');
  return owner;
}

function assertSameMachine(input: CreateMappingInput, owner: string): void {
  if (input.workerId && input.workerId !== owner) {
    throw new Error("A mapping always runs on its job's machine. To use another machine, move the job.");
  }
}

function insertMappingRow(
  db: Database,
  jobId: number,
  workerId: string,
  sortOrder: number,
  input: CreateMappingInput,
  groupId: number | null = null
): number {
  run(
    db,
    `INSERT INTO mappings
      (name, source_path, dest_path, recursive, action_type, conflict_policy,
       keep_newest, keep_newest_per_extension, enabled, worker_id, job_id, sort_order, group_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.name,
      input.sourcePath,
      input.destPath,
      input.recursive ? 1 : 0,
      input.actionType,
      input.conflictPolicy,
      input.keepNewest,
      input.keepNewestPerExtension ? 1 : 0,
      input.enabled ? 1 : 0,
      workerId,
      jobId,
      sortOrder,
      groupId,
    ]
  );
  const mappingId = lastInsertId(db);
  replaceFilterRules(db, mappingId, input.filters);
  setCopyNewerOnly(db, mappingId, input.copyNewerOnly ?? false);
  setDeletePermanently(db, mappingId, input.deletePermanently ?? false);
  return mappingId;
}

/** Puts a mapping in a group (already checked to be of its job), or in none. */
function setMappingGroupRow(db: Database, mappingId: number, groupId: number | null): void {
  run(db, "UPDATE mappings SET group_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?", [
    groupId,
    mappingId,
  ]);
}

/** Kept out of the shared INSERT/UPDATE statements above so the column stays a self-contained addition. */
function setCopyNewerOnly(db: Database, mappingId: number, value: boolean | undefined): void {
  if (value === undefined) return;
  run(db, 'UPDATE mappings SET copy_newer_only = ? WHERE id = ?', [value === true ? 1 : 0, mappingId]);
}

function setDeletePermanently(db: Database, mappingId: number, value: boolean | undefined): void {
  if (value === undefined) return;
  run(db, 'UPDATE mappings SET delete_permanently = ? WHERE id = ?', [value === true ? 1 : 0, mappingId]);
}

function updateMappingRow(db: Database, mappingId: number, input: UpdateMappingInput, sortOrder?: number): void {
  run(
    db,
    `UPDATE mappings SET
      name = ?, source_path = ?, dest_path = ?, recursive = ?, action_type = ?,
      conflict_policy = ?, keep_newest = ?, keep_newest_per_extension = ?, enabled = ?,
      sort_order = COALESCE(?, sort_order), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
     WHERE id = ?`,
    [
      input.name,
      input.sourcePath,
      input.destPath,
      input.recursive ? 1 : 0,
      input.actionType,
      input.conflictPolicy,
      input.keepNewest,
      input.keepNewestPerExtension ? 1 : 0,
      input.enabled ? 1 : 0,
      sortOrder ?? null,
      mappingId,
    ]
  );
  replaceFilterRules(db, mappingId, input.filters);
  // Left out (an older client): keep what was saved.
  setCopyNewerOnly(db, mappingId, input.copyNewerOnly);
  setDeletePermanently(db, mappingId, input.deletePermanently);
}

/** Takes a mapping out of its job. Its run history stays (unlinked), as it does when a job is deleted. */
function deleteMappingRow(db: Database, mappingId: number): void {
  run(db, 'UPDATE run_history SET mapping_id = NULL WHERE mapping_id = ?', [mappingId]);
  run(db, 'DELETE FROM mappings WHERE id = ?', [mappingId]);
}

/** Numbers a job's mappings 0, 1, 2... in their current order. */
function renumber(db: Database, jobId: number): void {
  jobMappingIds(db, jobId).forEach((id, index) => run(db, 'UPDATE mappings SET sort_order = ? WHERE id = ?', [index, id]));
}

function jobMappingIds(db: Database, jobId: number): number[] {
  return queryAll(db, 'SELECT id FROM mappings WHERE job_id = ? ORDER BY sort_order, id', [jobId]).map((row) =>
    Number(row.id)
  );
}

/** The mapping, or an error that says it is gone. */
function requireMapping(db: Database, mappingId: number): MappingRecord {
  const mapping = getMapping(db, mappingId);
  if (!mapping) throw new Error('That mapping no longer exists.');
  return mapping;
}

/** Adds a mapping to a job, at `position` (from 0) or at the end. Returns its id. */
export function addMapping(db: Database, jobId: number, input: CreateMappingInput, position?: number | null): number {
  return transaction(db, () => {
    const owner = jobOwner(db, jobId);
    assertSameMachine(input, owner);
    const ids = jobMappingIds(db, jobId);
    const at = position == null ? ids.length : Math.max(0, Math.min(ids.length, Math.trunc(position)));
    const groupId = input.groupId == null ? null : requireJobGroup(db, jobId, input.groupId).id;
    const id = insertMappingRow(db, jobId, owner, ids.length, input, groupId);
    ids.splice(at, 0, id);
    ids.forEach((mid, index) => run(db, 'UPDATE mappings SET sort_order = ? WHERE id = ?', [index, mid]));
    assertWatchStaysOnOneMachine(db, jobId);
    bumpMachines(db, jobMachineIds(db, jobId));
    return id;
  });
}

/** Changes one mapping of a job (never its job or machine). */
export function updateMapping(db: Database, mappingId: number, input: UpdateMappingInput): void {
  transaction(db, () => {
    const mapping = requireMapping(db, mappingId);
    assertSameMachine(input, mapping.workerId);
    const before = jobMachineIds(db, mapping.jobId);
    updateMappingRow(db, mappingId, input);
    // Left out, the step keeps its group (an older client sends no groupId).
    if (input.groupId !== undefined) {
      setMappingGroupRow(db, mappingId, input.groupId === null ? null : requireJobGroup(db, mapping.jobId, input.groupId).id);
    }
    assertWatchStaysOnOneMachine(db, mapping.jobId);
    bumpMachines(db, [...before, ...jobMachineIds(db, mapping.jobId)]);
  });
}

/** Removes one mapping from its job. A job keeps at least one; delete the job to remove the last. */
export function removeMapping(db: Database, mappingId: number): void {
  transaction(db, () => {
    const mapping = requireMapping(db, mappingId);
    if (jobMappingIds(db, mapping.jobId).length <= 1) {
      throw new Error('A job needs at least one mapping. Delete the job instead.');
    }
    const before = jobMachineIds(db, mapping.jobId);
    deleteMappingRow(db, mappingId);
    renumber(db, mapping.jobId);
    bumpMachines(db, before);
  });
}

/** Puts a job's mappings in this order. `mappingIds` must be exactly the job's mappings. */
export function reorderMappings(db: Database, jobId: number, mappingIds: number[]): void {
  transaction(db, () => {
    const owner = jobOwner(db, jobId);
    const current = jobMappingIds(db, jobId);
    const wanted = Array.isArray(mappingIds) ? mappingIds.map(Number) : [];
    const same =
      wanted.length === current.length && new Set(wanted).size === wanted.length && wanted.every((id) => current.includes(id));
    if (!same) throw new Error("The new order must list each of the job's mappings exactly once.");
    wanted.forEach((id, index) => run(db, 'UPDATE mappings SET sort_order = ? WHERE id = ?', [index, id]));
    bumpMachines(db, [owner, ...jobMachineIds(db, jobId)]);
  });
}

// Step groups ------------------------------------------------------------------------------------------------
// A step runs only when its own switch is on AND its group (if any) is on; see shared/stepGroups.ts.

export const MAX_GROUP_NAME_LENGTH = 80;

function rowToGroup(row: Record<string, unknown>): StepGroup {
  return {
    id: Number(row.id),
    jobId: Number(row.job_id),
    name: String(row.name),
    enabled: toBool(row.enabled),
    sortOrder: Number(row.sort_order),
    workerId: row.worker_id ? String(row.worker_id) : null,
  };
}

/** A job's step groups, in order. */
export function listJobGroups(db: Database, jobId: number): StepGroup[] {
  return queryAll(db, 'SELECT * FROM step_groups WHERE job_id = ? ORDER BY sort_order, id', [jobId]).map(rowToGroup);
}

export function getGroup(db: Database, groupId: number): StepGroup | null {
  const row = queryOne(db, 'SELECT * FROM step_groups WHERE id = ?', [groupId]);
  return row ? rowToGroup(row) : null;
}

function requireGroup(db: Database, groupId: number): StepGroup {
  const group = getGroup(db, Number(groupId));
  if (!group) throw new Error('That section no longer exists.');
  return group;
}

/** The group, which must be one of this job's: a step is only ever put in a group of its own job. */
function requireJobGroup(db: Database, jobId: number, groupId: number): StepGroup {
  const group = getGroup(db, Number(groupId));
  if (!group || group.jobId !== jobId) throw new Error(`Section #${groupId} is not part of this job.`);
  return group;
}

/** A group's name, trimmed; refused when empty, too long, or (ignoring case) the name of another group of the job. */
function cleanGroupName(name: unknown, others: string[]): string {
  if (typeof name !== 'string' || !name.trim()) throw new Error('A section needs a name.');
  const trimmed = name.trim();
  if (trimmed.length > MAX_GROUP_NAME_LENGTH) throw new Error(`A section name can be at most ${MAX_GROUP_NAME_LENGTH} characters.`);
  if (others.some((other) => other.toLowerCase() === trimmed.toLowerCase())) {
    throw new Error(`This job already has a section called "${trimmed}".`);
  }
  return trimmed;
}

function insertGroupRow(
  db: Database,
  jobId: number,
  name: string,
  enabled: boolean,
  sortOrder: number,
  workerId: string | null = null
): number {
  run(db, 'INSERT INTO step_groups (job_id, name, enabled, sort_order, worker_id) VALUES (?, ?, ?, ?, ?)', [
    jobId,
    name,
    enabled ? 1 : 0,
    sortOrder,
    workerId,
  ]);
  return lastInsertId(db);
}

/**
 * The machine a section is asked to run on, checked: null or '' = the same machine as the job; otherwise it must be a
 * machine that exists and has not been removed. Undefined stays undefined (the caller keeps the saved one).
 */
function cleanGroupMachine(db: Database, value: unknown, sectionName: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') throw new Error(`Section "${sectionName}": that is not a machine.`);
  const row = queryOne(db, 'SELECT removed_at FROM workers WHERE id = ?', [value]);
  if (!row) throw new Error(`Section "${sectionName}": that machine does not exist.`);
  if (row.removed_at) throw new Error(`Section "${sectionName}": that machine has been removed.`);
  return value;
}

/** Takes a group away; its steps stay in the job, ungrouped. */
function deleteGroupRow(db: Database, groupId: number): void {
  run(db, 'UPDATE mappings SET group_id = NULL WHERE group_id = ?', [groupId]);
  run(db, 'DELETE FROM step_groups WHERE id = ?', [groupId]);
}

/** Adds a group (on unless `enabled` is false) at the end of the job's groups. Returns its id. */
export function addGroup(db: Database, jobId: number, input: StepGroupInput): number {
  return transaction(db, () => {
    const owner = jobOwner(db, jobId);
    const groups = listJobGroups(db, jobId);
    const name = cleanGroupName(input?.name, groups.map((g) => g.name));
    const workerId = cleanGroupMachine(db, input?.workerId, name) ?? null;
    const id = insertGroupRow(db, jobId, name, input?.enabled !== false, groups.length, workerId);
    bumpMachines(db, [owner, ...jobMachineIds(db, jobId)]);
    return id;
  });
}

/** Renames a group and/or switches it; a field left out stays as it is. Returns the group as saved. */
export function updateGroup(db: Database, groupId: number, input: Partial<StepGroupInput>): StepGroup {
  return transaction(db, () => {
    const group = requireGroup(db, groupId);
    const others = listJobGroups(db, group.jobId).filter((g) => g.id !== group.id).map((g) => g.name);
    const name = input?.name === undefined ? group.name : cleanGroupName(input.name, others);
    const enabled = typeof input?.enabled === 'boolean' ? input.enabled : group.enabled;
    // Left out (an older client): the saved machine is kept.
    const workerId = cleanGroupMachine(db, input?.workerId, name);
    const before = jobMachineIds(db, group.jobId);
    run(
      db,
      "UPDATE step_groups SET name = ?, enabled = ?, worker_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?",
      [name, enabled ? 1 : 0, workerId === undefined ? group.workerId : workerId, group.id]
    );
    assertWatchStaysOnOneMachine(db, group.jobId);
    bumpMachines(db, [...before, ...jobMachineIds(db, group.jobId)]);
    return requireGroup(db, group.id);
  });
}

/** Switches every step of the group on or off together (their own switches are kept). */
export function setGroupEnabled(db: Database, groupId: number, enabled: boolean): void {
  updateGroup(db, groupId, { enabled: enabled === true });
}

/** Deletes a group. Its steps are kept, ungrouped, with their own switches as they were. */
export function removeGroup(db: Database, groupId: number): void {
  transaction(db, () => {
    const group = requireGroup(db, groupId);
    const before = jobMachineIds(db, group.jobId);
    deleteGroupRow(db, group.id);
    listJobGroups(db, group.jobId).forEach((g, index) => run(db, 'UPDATE step_groups SET sort_order = ? WHERE id = ?', [index, g.id]));
    bumpMachines(db, [...before, ...jobMachineIds(db, group.jobId)]);
  });
}

/** Puts a step in a group of its job, or (null) in none. */
export function setMappingGroup(db: Database, mappingId: number, groupId: number | null): void {
  transaction(db, () => {
    const mapping = requireMapping(db, mappingId);
    const before = jobMachineIds(db, mapping.jobId);
    setMappingGroupRow(db, mapping.id, groupId == null ? null : requireJobGroup(db, mapping.jobId, groupId).id);
    assertWatchStaysOnOneMachine(db, mapping.jobId);
    bumpMachines(db, [...before, ...jobMachineIds(db, mapping.jobId)]);
  });
}

/**
 * Makes the job's groups match `wanted` (an entry with the id of one of its groups updates it, one without adds a
 * group, a group not listed is removed and its steps become ungrouped). Returns how steps in the same save name
 * them: each entry's `key`, and every kept group's id as text.
 */
function syncJobGroups(db: Database, jobId: number, wanted: JobGroupInput[] | undefined): Map<string, number> {
  const keys = new Map<string, number>();
  const current = listJobGroups(db, jobId);
  if (wanted === undefined) {
    for (const group of current) keys.set(String(group.id), group.id);
    return keys;
  }
  if (!Array.isArray(wanted)) throw new Error('The sections must be a list.');
  const currentIds = new Set(current.map((g) => g.id));
  const listed = new Set<number>();
  const names: string[] = [];
  for (const entry of wanted) {
    if (!entry || typeof entry !== 'object') throw new Error('That is not a section.');
    if (entry.id != null) {
      if (!currentIds.has(entry.id) || listed.has(entry.id)) throw new Error(`Section #${entry.id} is not part of this job.`);
      listed.add(entry.id);
    }
    names.push(cleanGroupName(entry.name, names));
  }
  for (const id of currentIds) {
    if (!listed.has(id)) deleteGroupRow(db, id);
  }
  wanted.forEach((entry, index) => {
    let id: number;
    // A machine left out of an entry keeps the saved one (an older client does not know sections have machines).
    const machine = cleanGroupMachine(db, entry.workerId, names[index]);
    if (entry.id != null) {
      id = entry.id;
      const saved = current.find((g) => g.id === id)?.workerId ?? null;
      run(
        db,
        `UPDATE step_groups SET name = ?, enabled = ?, sort_order = ?, worker_id = ?,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`,
        [names[index], entry.enabled !== false ? 1 : 0, index, machine === undefined ? saved : machine, id]
      );
      keys.set(String(id), id);
    } else {
      id = insertGroupRow(db, jobId, names[index], entry.enabled !== false, index, machine ?? null);
    }
    if (typeof entry.key === 'string' && entry.key) {
      if (keys.has(entry.key) && keys.get(entry.key) !== id) throw new Error(`Two sections use the key "${entry.key}".`);
      keys.set(entry.key, id);
    }
  });
  return keys;
}

/**
 * The group a step in a job save asks for: by `groupKey` (see syncJobGroups), else by `groupId`. Undefined when it
 * names none, which keeps a saved step's group.
 */
function groupForEntry(db: Database, jobId: number, entry: JobMappingInput, keys: Map<string, number>): number | null | undefined {
  if (entry.groupKey !== undefined) {
    if (entry.groupKey === null || entry.groupKey === '') return null;
    const id = keys.get(String(entry.groupKey));
    if (id === undefined) throw new Error(`Step "${entry.name}" names a section that is not part of this job.`);
    return id;
  }
  if (entry.groupId === undefined) return undefined;
  return entry.groupId === null ? null : requireJobGroup(db, jobId, entry.groupId).id;
}

/** Moves one mapping of a job to step `position` (from 1); the others shift to make room. */
export function moveMapping(db: Database, jobId: number, mappingId: number, position: unknown): void {
  transaction(db, () => {
    const current = jobMappingIds(db, jobId);
    const from = current.indexOf(Number(mappingId));
    if (from < 0) throw new Error('That mapping is not part of this job.');
    reorderMappings(db, jobId, moveToPosition(current, from, position));
  });
}

export function getMapping(db: Database, mappingId: number): MappingRecord | null {
  const row = queryOne(db, 'SELECT * FROM mappings WHERE id = ?', [mappingId]);
  return row ? rowToRecord(db, row) : null;
}

/** Every mapping (each one belongs to a job), by name. */
export function listMappings(db: Database, enabledOnly = false, workerId?: string): MappingRecord[] {
  const where = [enabledOnly ? 'enabled = 1' : null, workerId ? 'worker_id = ?' : null].filter(Boolean);
  const sql = `SELECT * FROM mappings${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY name COLLATE NOCASE, id`;
  return queryAll(db, sql, workerId ? [workerId] : []).map((row) => rowToRecord(db, row));
}

function rowToRunSummary(row: Record<string, unknown>): RunSummary {
  return {
    id: Number(row.id),
    workerId: String(row.worker_id),
    runUid: String(row.run_uid),
    mappingId: toInt(row.mapping_id),
    mappingNameSnapshot: String(row.mapping_name_snapshot),
    jobId: toInt(row.job_id),
    jobNameSnapshot: row.job_name_snapshot ? String(row.job_name_snapshot) : null,
    triggerType: String(row.trigger_type) as RunSummary['triggerType'],
    startedAt: String(row.started_at),
    finishedAt: String(row.finished_at),
    filesMoved: Number(row.files_moved),
    filesCopied: Number(row.files_copied),
    filesDeleted: Number(row.files_deleted),
    filesSkipped: Number(row.files_skipped),
    filesErrored: Number(row.files_errored),
    filesExtracted: Number(row.files_extracted),
    filesZipped: Number(row.files_zipped),
    status: String(row.status) as RunSummary['status'],
    errorMessage: row.error_message ? String(row.error_message) : null,
    undoneByRunId: toInt(row.undone_by_run_id),
    triggeredByRunId: toInt(row.triggered_by_run_id),
    runScope: RUN_SCOPES.includes(row.run_scope as RunScope) ? (row.run_scope as RunScope) : null,
  };
}

function countOutcomes(result: RunResult, outcome: FileOutcome['outcome']): number {
  return result.fileOutcomes.filter((f) => f.outcome === outcome).length;
}

export function buildRunResult(startedAt: Date, finishedAt: Date, fileOutcomes: FileOutcome[]): RunResult {
  const result: RunResult = {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    fileOutcomes,
    filesMoved: 0,
    filesCopied: 0,
    filesDeleted: 0,
    filesSkipped: 0,
    filesErrored: 0,
    filesExtracted: 0,
    filesZipped: 0,
  };
  result.filesMoved = countOutcomes(result, 'moved');
  result.filesCopied = countOutcomes(result, 'copied');
  result.filesDeleted = countOutcomes(result, 'deleted');
  result.filesSkipped = countOutcomes(result, 'skipped');
  result.filesErrored = countOutcomes(result, 'error');
  result.filesExtracted = countOutcomes(result, 'extracted');
  result.filesZipped = countOutcomes(result, 'zipped');
  return result;
}

export interface RecordRunParams {
  mappingId: number | null;
  mappingNameSnapshot: string;
  triggerType: RunSummary['triggerType'];
  result: RunResult;
  status: RunSummary['status'];
  errorMessage?: string | null;
  triggeredByRunId?: number | null;
  jobId?: number | null;
  jobNameSnapshot?: string | null;
  /** Who ran it. Defaults to this PC's `local` worker. */
  workerId?: string;
  /**
   * Made by whoever runs the job (the worker), so a report that arrives twice is stored once.
   * Generated here for runs the hub itself makes (log purges).
   */
  runUid?: string;
  /** Set when only part of the job was run on purpose (see RunScope). */
  runScope?: RunScope | null;
}

/** The history id of the run with this uid, or null. */
export function getRunIdByUid(db: Database, runUid: string): number | null {
  const row = queryOne(db, 'SELECT id FROM run_history WHERE run_uid = ?', [runUid]);
  return row ? Number(row.id) : null;
}

function recordRunRows(db: Database, params: RecordRunParams): { runId: number; duplicate: boolean } {
  const runUid = params.runUid ?? randomUUID();
  // A report that is delivered twice (a resend after a lost acknowledgement) is stored once:
  // the second copy is ignored, and its file rows are not inserted again.
  const existing = getRunIdByUid(db, runUid);
  if (existing != null) return { runId: existing, duplicate: true };
  run(
    db,
    `INSERT INTO run_history
      (mapping_id, mapping_name_snapshot, trigger_type, started_at, finished_at,
       files_moved, files_copied, files_deleted, files_skipped, files_errored, files_extracted, files_zipped,
       status, error_message, triggered_by_run_id, job_id, job_name_snapshot, worker_id, run_uid, run_scope)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      params.mappingId,
      params.mappingNameSnapshot,
      params.triggerType,
      params.result.startedAt,
      params.result.finishedAt,
      params.result.filesMoved,
      params.result.filesCopied,
      params.result.filesDeleted,
      params.result.filesSkipped,
      params.result.filesErrored,
      params.result.filesExtracted,
      params.result.filesZipped,
      params.status,
      params.errorMessage ?? null,
      params.triggeredByRunId ?? null,
      params.jobId ?? null,
      params.jobNameSnapshot ?? null,
      params.workerId ?? getLocalWorkerId(db),
      runUid,
      params.runScope ?? null,
    ]
  );
  const runId = lastInsertId(db);
  params.result.fileOutcomes.forEach((file) => {
    run(
      db,
      `INSERT INTO run_history_files (run_id, source_path, dest_path, outcome, reason, file_size_bytes)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [runId, file.sourcePath, file.destPath, file.outcome, file.reason, file.sizeBytes]
    );
  });
  return { runId, duplicate: false };
}

export function recordRun(db: Database, params: RecordRunParams): number {
  return transaction(db, () => recordRunRows(db, params).runId);
}

/** Like recordRun, but says whether the report was a repeat of one already stored. */
export function recordRunOnce(db: Database, params: RecordRunParams): { runId: number; duplicate: boolean } {
  return transaction(db, () => recordRunRows(db, params));
}

export function listRuns(db: Database, filter?: HistoryListFilter | number | null): RunSummary[] {
  const mappingId = typeof filter === 'number' || filter == null ? filter : filter.mappingId;
  const jobId = typeof filter === 'object' && filter != null ? filter.jobId : null;
  if (jobId != null) {
    return queryAll(db, 'SELECT * FROM run_history WHERE job_id = ? ORDER BY started_at DESC', [jobId]).map(
      rowToRunSummary
    );
  }
  if (mappingId != null) {
    return queryAll(db, 'SELECT * FROM run_history WHERE mapping_id = ? ORDER BY started_at DESC', [mappingId]).map(
      rowToRunSummary
    );
  }
  return queryAll(db, 'SELECT * FROM run_history ORDER BY started_at DESC').map(rowToRunSummary);
}

export function getRun(db: Database, runId: number): RunSummary | null {
  const row = queryOne(db, 'SELECT * FROM run_history WHERE id = ?', [runId]);
  return row ? rowToRunSummary(row) : null;
}

export function markRunUndone(db: Database, runId: number, undoneByRunId: number): void {
  run(db, 'UPDATE run_history SET undone_by_run_id = ? WHERE id = ?', [undoneByRunId, runId]);
}

export function getRunStats(db: Database, mappingId: number): RunStats {
  const countRow = queryOne(db, 'SELECT COUNT(*) AS c FROM run_history WHERE mapping_id = ?', [mappingId]);
  const lastRow = queryOne(
    db,
    'SELECT * FROM run_history WHERE mapping_id = ? ORDER BY started_at DESC LIMIT 1',
    [mappingId]
  );
  return {
    runCount: Number(countRow?.c ?? 0),
    lastRun: lastRow ? rowToRunSummary(lastRow) : null,
  };
}

export function getRunDetail(db: Database, runId: number): FileOutcome[] {
  return queryAll(
    db,
    'SELECT source_path, dest_path, outcome, reason, file_size_bytes FROM run_history_files WHERE run_id = ?',
    [runId]
  ).map((row) => ({
    sourcePath: String(row.source_path),
    destPath: row.dest_path ? String(row.dest_path) : null,
    outcome: String(row.outcome) as FileOutcome['outcome'],
    reason: row.reason ? String(row.reason) : null,
    sizeBytes: toInt(row.file_size_bytes),
  }));
}

export function countRuns(db: Database): number {
  const row = queryOne(db, 'SELECT COUNT(*) AS c FROM run_history');
  return Number(row?.c ?? 0);
}

export function deleteRunsOlderThan(db: Database, cutoffIso: string): number {
  const row = queryOne(db, 'SELECT COUNT(*) AS c FROM run_history WHERE started_at < ?', [cutoffIso]);
  const count = Number(row?.c ?? 0);
  if (count === 0) return 0;
  run(db, 'DELETE FROM run_history WHERE started_at < ?', [cutoffIso]);
  return count;
}

export function deleteAllRuns(db: Database): number {
  const count = countRuns(db);
  if (count === 0) return 0;
  run(db, 'DELETE FROM run_history');
  return count;
}

export function getSetting(db: Database, key: string, defaultValue: string | null = null): string | null {
  const row = queryOne(db, 'SELECT value FROM app_settings WHERE key = ?', [key]);
  return row?.value != null ? String(row.value) : defaultValue;
}

export function setSetting(db: Database, key: string, value: string): void {
  run(
    db,
    'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    [key, value]
  );
}

/** A job's own mappings, in the order they run. */
export function listJobMappings(db: Database, jobId: number): MappingRecord[] {
  return queryAll(db, 'SELECT * FROM mappings WHERE job_id = ? ORDER BY sort_order, id', [jobId]).map((row) =>
    rowToRecord(db, row)
  );
}

/** Job run times are stored as comma-separated HH:MM text. */
function parseDailyTimes(value: unknown): string[] {
  return value ? normalizeDailyTimes(String(value).split(',')) : [];
}

function rowToJob(db: Database, row: Record<string, unknown>): JobRecord {
  const id = Number(row.id);
  return {
    id,
    workerId: String(row.worker_id),
    name: String(row.name),
    enabled: toBool(row.enabled),
    scheduleType: String(row.schedule_type) as JobRecord['scheduleType'],
    scheduleIntervalMinutes: toInt(row.schedule_interval_minutes),
    scheduleDailyTimes: parseDailyTimes(row.schedule_daily_times),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    catchUp: toBool(row.catch_up),
    lastRunAt: row.last_run_at ? String(row.last_run_at) : null,
    steps: listJobMappings(db, id),
    groups: listJobGroups(db, id),
  };
}

/** Values for schedule_daily_time (the first time, kept so older builds still read a job) and schedule_daily_times. */
function dailyTimeColumns(times: string[]): [string | null, string | null] {
  const normalized = normalizeDailyTimes(times);
  return normalized.length ? [normalized[0], normalized.join(',')] : [null, null];
}

/**
 * Makes the job's mappings match `wanted`: an entry with the id of one of its mappings updates it, one without
 * an id adds a mapping, and a mapping not listed is removed. The list's order becomes the run order.
 */
function syncJobMappings(
  db: Database,
  jobId: number,
  workerId: string,
  wanted: JobMappingInput[],
  groupKeys: Map<string, number>
): void {
  if (!wanted.length) throw new Error('Add at least one mapping. A job runs its mappings in order.');
  const current = new Set(jobMappingIds(db, jobId));
  const listed = new Set<number>();
  for (const entry of wanted) {
    if (entry.id == null) continue;
    if (!current.has(entry.id) || listed.has(entry.id)) throw new Error(`Mapping #${entry.id} is not part of this job.`);
    listed.add(entry.id);
  }
  for (const id of current) {
    if (!listed.has(id)) deleteMappingRow(db, id);
  }
  wanted.forEach((entry, index) => {
    assertSameMachine(entry, workerId);
    const groupId = groupForEntry(db, jobId, entry, groupKeys);
    if (entry.id != null) {
      updateMappingRow(db, entry.id, entry, index);
      if (groupId !== undefined) setMappingGroupRow(db, entry.id, groupId);
    } else insertMappingRow(db, jobId, workerId, index, entry, groupId ?? null);
  });
}

/** Creates a job with its mappings on the given machine (this PC's `local` worker when none is named). */
export function createJob(db: Database, input: CreateJobInput, workerId?: string): number {
  return transaction(db, () => {
    const owner = workerId ?? input.workerId ?? getLocalWorkerId(db);
    assertUsableWorker(db, owner);
    if (!input.mappings?.length) throw new Error('Add at least one mapping. A job runs its mappings in order.');
    run(
      db,
      `INSERT INTO jobs
        (name, enabled, catch_up, schedule_type, schedule_interval_minutes, schedule_daily_time, schedule_daily_times,
         worker_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.name,
        input.enabled ? 1 : 0,
        input.catchUp ? 1 : 0,
        input.scheduleType,
        input.scheduleIntervalMinutes,
        ...dailyTimeColumns(input.scheduleDailyTimes),
        owner,
      ]
    );
    const jobId = lastInsertId(db);
    const groupKeys = syncJobGroups(db, jobId, input.groups ?? []);
    input.mappings.forEach((mapping, index) => {
      assertSameMachine(mapping, owner);
      insertMappingRow(db, jobId, owner, index, mapping, groupForEntry(db, jobId, mapping, groupKeys) ?? null);
    });
    assertWatchStaysOnOneMachine(db, jobId);
    bumpMachines(db, [owner, ...jobMachineIds(db, jobId)]);
    return jobId;
  });
}

/**
 * Saves a job's name, schedule and switch, moves it (with its mappings) when `workerId` names another machine,
 * and with `mappings` makes its mappings match that list (see UpdateJobInput).
 */
export function updateJob(db: Database, jobId: number, input: UpdateJobInput): void {
  transaction(db, () => {
    const before = jobOwner(db, jobId);
    const machinesBefore = jobMachineIds(db, jobId);
    const owner = input.workerId ?? before;
    if (owner !== before) {
      assertUsableWorker(db, owner);
      // The mappings follow through ON UPDATE CASCADE on (job_id, worker_id). A run waiting for the old
      // machine is dropped: that machine no longer has the job.
      run(db, 'UPDATE jobs SET worker_id = ? WHERE id = ?', [owner, jobId]);
      run(db, 'DELETE FROM pending_runs WHERE job_id = ?', [jobId]);
      bumpScheduleVersion(db, before);
    }
    run(
      db,
      `UPDATE jobs SET
        name = ?, enabled = ?, catch_up = ?, schedule_type = ?, schedule_interval_minutes = ?,
        schedule_daily_time = ?, schedule_daily_times = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id = ?`,
      [
        input.name,
        input.enabled ? 1 : 0,
        input.catchUp ? 1 : 0,
        input.scheduleType,
        input.scheduleIntervalMinutes,
        ...dailyTimeColumns(input.scheduleDailyTimes),
        jobId,
      ]
    );
    const groupKeys = syncJobGroups(db, jobId, input.groups);
    if (input.mappings !== undefined) syncJobMappings(db, jobId, owner, input.mappings, groupKeys);
    assertWatchStaysOnOneMachine(db, jobId);
    bumpMachines(db, [owner, ...machinesBefore, ...jobMachineIds(db, jobId)]);
  });
}

/**
 * A copy of a job and all of its mappings, filters included, on the same machine. It starts switched off, so two
 * jobs never work on the same folders by surprise; it has never run. Returns the new job's id.
 */
export function cloneJob(db: Database, jobId: number, name?: string | null): number {
  const job = getJob(db, jobId);
  if (!job) throw new Error('That job no longer exists.');
  return createJob(
    db,
    {
      name: name?.trim() ? name.trim() : `Copy of ${job.name}`,
      enabled: false,
      catchUp: job.catchUp,
      scheduleType: job.scheduleType,
      scheduleIntervalMinutes: job.scheduleIntervalMinutes,
      scheduleDailyTimes: job.scheduleDailyTimes,
      // The copy gets groups of its own, named and switched as the original's, with the same steps in them.
      groups: job.groups.map((group) => ({ key: `g${group.id}`, name: group.name, enabled: group.enabled, workerId: group.workerId })),
      mappings: job.steps.map((step) => ({
        groupKey: step.groupId == null ? null : `g${step.groupId}`,
        name: step.name,
        sourcePath: step.sourcePath,
        destPath: step.destPath,
        recursive: step.recursive,
        conflictPolicy: step.conflictPolicy,
        enabled: step.enabled,
        filters: step.filters,
        actionType: step.actionType,
        keepNewest: step.keepNewest,
        keepNewestPerExtension: step.keepNewestPerExtension,
        copyNewerOnly: step.copyNewerOnly === true,
        deletePermanently: step.deletePermanently === true,
      })),
    },
    job.workerId
  );
}

/**
 * Records when a job last ran in full. Deliberately does NOT raise the worker's schedule version:
 * it is run state the worker produced itself, and resending the schedule would reset its timers.
 */
export function setJobLastRun(db: Database, jobId: number, whenIso: string): void {
  run(db, 'UPDATE jobs SET last_run_at = ? WHERE id = ?', [whenIso, jobId]);
}

/**
 * Deletes a job and its mappings. Its run history is kept: the rows lose their link to the job and mappings
 * (their names were saved with them), but nothing is deleted.
 */
export function deleteJob(db: Database, jobId: number): void {
  transaction(db, () => {
    bumpOwner(db, 'jobs', jobId);
    run(db, 'UPDATE run_history SET mapping_id = NULL WHERE mapping_id IN (SELECT id FROM mappings WHERE job_id = ?)', [
      jobId,
    ]);
    run(db, 'DELETE FROM jobs WHERE id = ?', [jobId]);
  });
}

export function setJobEnabled(db: Database, jobId: number, enabled: boolean): void {
  transaction(db, () => {
    run(
      db,
      "UPDATE jobs SET enabled = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?",
      [enabled ? 1 : 0, jobId]
    );
    bumpOwner(db, 'jobs', jobId);
  });
}

export function getJob(db: Database, jobId: number): JobRecord | null {
  const row = queryOne(db, 'SELECT * FROM jobs WHERE id = ?', [jobId]);
  return row ? rowToJob(db, row) : null;
}

export function listJobs(db: Database, enabledOnly = false, workerId?: string): JobRecord[] {
  const where = [enabledOnly ? 'enabled = 1' : null, workerId ? 'worker_id = ?' : null].filter(Boolean);
  const sql = `SELECT * FROM jobs${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY name COLLATE NOCASE`;
  return queryAll(db, sql, workerId ? [workerId] : []).map((row) => rowToJob(db, row));
}

/**
 * Jobs owned by another machine that have steps in sections set to this machine, each holding only the steps that run
 * on this machine. This machine is sent them (never to schedule) so it can run those steps when the hub asks.
 */
export function listJobsWithSectionsOn(db: Database, workerId: string): JobRecord[] {
  const ids = queryAll(
    db,
    `SELECT DISTINCT g.job_id AS job_id FROM step_groups g JOIN jobs j ON j.id = g.job_id
      WHERE g.worker_id = ? AND j.worker_id != ?
        AND EXISTS (SELECT 1 FROM mappings m WHERE m.group_id = g.id)
      ORDER BY g.job_id`,
    [workerId, workerId]
  ).map((row) => Number(row.job_id));
  const jobs: JobRecord[] = [];
  for (const id of ids) {
    const job = getJob(db, id);
    if (!job) continue;
    jobs.push({ ...job, steps: job.steps.filter((step) => effectiveWorkerId(job, step) === workerId) });
  }
  return jobs;
}

export function getJobStats(db: Database, jobId: number): RunStats {
  const roots = queryAll(
    db,
    `SELECT * FROM run_history
     WHERE job_id = ? AND triggered_by_run_id IS NULL AND trigger_type != ?
     ORDER BY started_at DESC`,
    [jobId, 'undo']
  );
  if (!roots.length) return { runCount: 0, lastRun: null };

  const all = queryAll(db, 'SELECT * FROM run_history WHERE job_id = ? ORDER BY id', [jobId]).map(rowToRunSummary);
  const lastRoot = rowToRunSummary(roots[0]);
  const chain: RunSummary[] = [];
  let currentId: number | null = lastRoot.id;
  while (currentId != null) {
    const node = all.find((r) => r.id === currentId);
    if (!node) break;
    chain.push(node);
    const next = all.find((r) => r.triggeredByRunId === currentId);
    currentId = next?.id ?? null;
  }

  return {
    runCount: roots.length,
    lastRun: {
      ...lastRoot,
      filesMoved: chain.reduce((sum, r) => sum + r.filesMoved, 0),
      filesCopied: chain.reduce((sum, r) => sum + r.filesCopied, 0),
      filesDeleted: chain.reduce((sum, r) => sum + r.filesDeleted, 0),
      filesSkipped: chain.reduce((sum, r) => sum + r.filesSkipped, 0),
      filesErrored: chain.reduce((sum, r) => sum + r.filesErrored, 0),
      filesExtracted: chain.reduce((sum, r) => sum + r.filesExtracted, 0),
      filesZipped: chain.reduce((sum, r) => sum + r.filesZipped, 0),
    },
  };
}
