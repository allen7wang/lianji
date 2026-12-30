import { withWriteTransaction } from './write-transaction';
import type { SQLiteDatabase } from 'expo-sqlite';
import { backupExerciseIdResolver, normalizeExerciseRows } from './builtin-exercises';
import { insertScheduledTraining, isCalorieGoal, isProteinGoal, isWeeklyGoal, isWeightUnit, readFavoritePlanIds, readPreferences, readTrainingSchedule, readWeeklyGoal, writePreferences, writeWeeklyGoal } from './database';
import { isScheduleDay, scheduleKey, type ScheduledTraining } from './training-schedule';
import { id as newId, isRpe, type BodyEntry, type Exercise, type FoodEntry, type Plan, type PlanItem, type Preferences, type TrainingUnit, type Workout, type WorkoutSet } from './types';

export const BACKUP_VERSION = 1;
export const SNAPSHOT_LIMIT = 3;

export type BackupTables = {
  exercises: Exercise[];
  plans: Plan[];
  plan_items: PlanItem[];
  workouts: Workout[];
  workout_sets: WorkoutSet[];
  body_entries: BodyEntry[];
  food_entries: FoodEntry[];
};

export type BackupFile = {
  app: 'lianji';
  version: number;
  exportedAt: string;
  tables: BackupTables;
  weeklyGoal?: number;
  schedule?: ScheduledTraining[];
  favoritePlanIds?: string[];
  preferences?: Partial<Preferences>;
};

export type RestoreMode = 'replace' | 'merge';
export type RestoreOptions = { beforeCommit?: (transaction: SQLiteDatabase) => Promise<void> };

export type MergeSummary = {
  exercises: number;
  plans: number;
  workouts: number;
  draftConflicts?: number;
  skippedDrafts?: number;
  bodyEntries: number;
  foodEntries: number;
  schedule: number;
  favorites: number;
};

export type SnapshotInfo = { id: string; createdAt: string; reason: RestoreMode };

const TABLES = ['exercises', 'plans', 'plan_items', 'workouts', 'workout_sets', 'body_entries', 'food_entries'] as const;
// Children first so foreign keys hold during the replace.
const DELETE_ORDER = ['plan_favorites', 'training_schedule', 'workout_sets', 'plan_items', 'food_entries', 'body_entries', 'workouts', 'plans', 'exercises'] as const;

function validateSchedule(schedule: unknown, plans: Plan[]) {
  if (schedule === undefined) return;
  if (!Array.isArray(schedule)) throw new Error('备份中的训练日程无效。');
  const planIds = new Set(plans.map(plan => plan.id));
  const entries = new Set<string>();
  for (const entry of schedule as (Partial<ScheduledTraining> | null)[]) {
    if (!entry || !isScheduleDay(entry.day) || typeof entry.planId !== 'string' || !planIds.has(entry.planId)) {
      throw new Error('备份中的训练日程包含无效日期或找不到对应计划。');
    }
    const key = scheduleKey({ day: entry.day, planId: entry.planId });
    if (entries.has(key)) throw new Error('备份中有重复的训练日程。');
    entries.add(key);
  }
}

function validateFavoritePlanIds(favorites: unknown, plans: Plan[]) {
  if (favorites === undefined) return;
  if (!Array.isArray(favorites)) throw new Error('备份中的收藏计划无效。');
  const planIds = new Set(plans.map(plan => plan.id));
  const seen = new Set<string>();
  for (const planId of favorites) {
    if (typeof planId !== 'string' || !planId || !planIds.has(planId)) throw new Error('备份中的收藏计划不存在。');
    if (seen.has(planId)) throw new Error('备份中有重复的收藏计划。');
    seen.add(planId);
  }
}

function validatePreferences(preferences: unknown) {
  if (preferences === undefined) return;
  if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) throw new Error('备份中的偏好设置无效。');
  const { weightUnit, calorieGoal, proteinGoal } = preferences as Record<string, unknown>;
  if (weightUnit !== undefined && !isWeightUnit(weightUnit)) throw new Error('备份中的重量单位无效。');
  if (calorieGoal !== undefined && !isCalorieGoal(calorieGoal)) throw new Error('备份中的热量目标无效。');
  if (proteinGoal !== undefined && !isProteinGoal(proteinGoal)) throw new Error('备份中的蛋白质目标无效。');
}

type Row = Record<string, unknown>;
const fail = (table: string, field: string): never => { throw new Error(`备份内容已损坏：${table} 中的 ${field} 无效。`); };
const text = (row: Row, table: string, field: string) => { if (typeof row[field] !== 'string') fail(table, field); };
// Legacy rows may contain just a day. Validate the written day before any timezone conversion.
const isoDate = /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/;
const date = (row: Row, table: string, field: string) => {
  const value = row[field];
  if (typeof value !== 'string') return fail(table, field);
  // Validate legacy ±HHMM as ±HH:MM across JS engines, preserving the original snapshot text.
  const normalized = value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  if (!isScheduleDay(isoDate.exec(normalized)?.[1]) || !Number.isFinite(Date.parse(normalized))) fail(table, field);
};
// Imports reject wrong types, not legacy values above today's input limits.
const number = (row: Row, table: string, field: string) => {
  const value = row[field];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) fail(table, field);
};
const integer = (row: Row, table: string, field: string, optional = false) => {
  const value = row[field];
  if (optional && value === undefined) return;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) fail(table, field);
};
const flag = (row: Row, table: string, field: string) => {
  const value = row[field];
  if (value !== 0 && value !== 1 && value !== true && value !== false) fail(table, field);
};
const unit = (row: Row, table: string) => { if (row.unit !== undefined && row.unit !== 'reps' && row.unit !== 'seconds') fail(table, 'unit'); };
const displayId = (id: string) => (id.length > 64 ? `${id.slice(0, 64)}…` : id).replace(/\s/g, ' ');

/** Field-level checks from docs/data-contract.md. Any violation rejects the whole file. */
function validateRows(tables: BackupTables) {
  for (const table of TABLES) {
    const seen = new Set<string>();
    for (const row of tables[table] as unknown as Row[]) {
      if (seen.has(row.id as string)) throw new Error(`备份内容已损坏：${table} 中有重复的 id。`);
      seen.add(row.id as string);
    }
  }
  const exerciseIds = new Set(tables.exercises.map(row => row.id));
  const planIds = new Set(tables.plans.map(row => row.id));
  const workoutIds = new Set(tables.workouts.map(row => row.id));
  const normalizedExercises = new Map<string, Exercise>();
  const resolveId = backupExerciseIdResolver(tables.exercises);
  for (const row of tables.exercises) {
    text(row, 'exercises', 'name'); text(row, 'exercises', 'muscle'); text(row, 'exercises', 'equipment'); flag(row, 'exercises', 'isCustom');
    // Only aliases of the same built-in may share an ID after normalization.
    const id = resolveId(row);
    const previous = normalizedExercises.get(id);
    if (previous && (previous.isCustom || row.isCustom || previous.name !== row.name)) {
      throw new Error('备份内容已损坏：exercises 中不同动作的 id 在规范化后冲突。');
    }
    normalizedExercises.set(id, row);
  }
  for (const row of tables.plans as unknown as Row[]) {
    text(row, 'plans', 'name'); text(row, 'plans', 'note'); date(row, 'plans', 'createdAt');
  }
  for (const row of tables.plan_items as unknown as Row[]) {
    if (!planIds.has(row.planId as string)) fail('plan_items', 'planId');
    if (!exerciseIds.has(row.exerciseId as string)) fail('plan_items', 'exerciseId');
    integer(row, 'plan_items', 'sortOrder');
    integer(row, 'plan_items', 'sets');
    integer(row, 'plan_items', 'reps');
    number(row, 'plan_items', 'weight');
    integer(row, 'plan_items', 'restSeconds', true);
    unit(row, 'plan_items');
  }
  for (const row of tables.workouts as unknown as Row[]) {
    text(row, 'workouts', 'name'); text(row, 'workouts', 'note'); date(row, 'workouts', 'startedAt');
    if (row.endedAt !== null && row.endedAt !== undefined) date(row, 'workouts', 'endedAt');
    if (row.planId !== null && row.planId !== undefined && typeof row.planId !== 'string') fail('workouts', 'planId');
  }
  for (const [index, row] of tables.workout_sets.entries()) {
    const record = `workout_sets 第 ${index + 1} 条`;
    if (!workoutIds.has(row.workoutId)) fail(record, 'workoutId');
    integer(row, record, 'setNumber');
    const location = `${record}（训练 ${displayId(row.workoutId)}，第 ${row.setNumber} 组，组 ID ${displayId(row.id)}）`;
    if (!exerciseIds.has(row.exerciseId)) fail(location, 'exerciseId');
    integer(row, location, 'sortOrder');
    integer(row, location, 'reps');
    if (row.targetReps != null) integer(row, location, 'targetReps');
    number(row, location, 'weight');
    integer(row, location, 'restSeconds', true);
    flag(row, location, 'completed');
    unit(row, location);
    if (row.kind !== undefined && row.kind !== 'working' && row.kind !== 'warmup') fail(location, 'kind');
    if (row.rpe !== undefined && row.rpe !== null && !isRpe(row.rpe)) fail(location, 'rpe');
  }
  for (const row of tables.body_entries as unknown as Row[]) {
    date(row, 'body_entries', 'recordedAt');
    number(row, 'body_entries', 'weight');
    if (row.bodyFat !== null && row.bodyFat !== undefined) number(row, 'body_entries', 'bodyFat');
  }
  for (const row of tables.food_entries as unknown as Row[]) {
    date(row, 'food_entries', 'loggedAt'); text(row, 'food_entries', 'meal'); text(row, 'food_entries', 'name'); text(row, 'food_entries', 'portion');
    for (const field of ['calories', 'protein', 'carbs', 'fat']) number(row, 'food_entries', field);
  }
}

export async function exportBackup(db: SQLiteDatabase): Promise<BackupFile> {
  const [exercises, plans, plan_items, workouts, workout_sets, body_entries, food_entries, weeklyGoal, scheduleRows, favorites, preferences] = await Promise.all([
    db.getAllAsync<Exercise>('SELECT * FROM exercises'),
    db.getAllAsync<Plan>('SELECT * FROM plans'),
    db.getAllAsync<PlanItem>('SELECT * FROM plan_items'),
    db.getAllAsync<Workout>('SELECT * FROM workouts'),
    db.getAllAsync<WorkoutSet>('SELECT * FROM workout_sets'),
    db.getAllAsync<BodyEntry>('SELECT * FROM body_entries'),
    db.getAllAsync<FoodEntry>('SELECT * FROM food_entries'),
    readWeeklyGoal(db),
    readTrainingSchedule(db),
    readFavoritePlanIds(db),
    readPreferences(db),
  ]);
  // Keep legacy exports unchanged when the original rep target was never recorded.
  for (const set of workout_sets) if (set.targetReps == null) delete set.targetReps;
  // Only include assignments whose plans were captured by the parallel reads.
  const planIds = new Set(plans.map(plan => plan.id));
  const schedule = scheduleRows.filter(entry => planIds.has(entry.planId));
  const favoritePlanIds = favorites.filter(planId => planIds.has(planId));
  return { app: 'lianji', version: BACKUP_VERSION, exportedAt: new Date().toISOString(), tables: { exercises, plans, plan_items, workouts, workout_sets, body_entries, food_entries }, weeklyGoal, schedule, favoritePlanIds, preferences };
}

export function parseBackup(text: string): BackupFile {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('备份文件不是有效的 JSON。');
  }
  return validateBackup(data);
}

function validateBackup(data: unknown): BackupFile {
  const backup = data as Partial<BackupFile> | null;
  if (backup?.app !== 'lianji' || !backup.tables) throw new Error('这不是练迹的备份文件。');
  if (backup.version !== BACKUP_VERSION) throw new Error(`备份版本（${backup.version}）与当前应用（${BACKUP_VERSION}）不兼容。`);
  date(backup, 'backup', 'exportedAt');
  if (backup.weeklyGoal !== undefined && !isWeeklyGoal(backup.weeklyGoal)) throw new Error('备份中的每周训练目标无效。');
  for (const table of TABLES) {
    const rows = backup.tables[table];
    if (!Array.isArray(rows)) throw new Error(`备份缺少 ${table} 数据。`);
    for (const row of rows as { id?: unknown }[]) {
      if (typeof row?.id !== 'string' || !row.id) throw new Error('备份内容已损坏：存在缺少 id 的记录。');
    }
  }
  validateRows(backup.tables);
  validateSchedule(backup.schedule, backup.tables.plans);
  validateFavoritePlanIds(backup.favoritePlanIds, backup.tables.plans);
  validatePreferences(backup.preferences);
  return backup as BackupFile;
}

const bit = (value: unknown) => value === true || value === 1 ? 1 : 0;

async function insertPlanItem(db: SQLiteDatabase, item: PlanItem, itemId = item.id) {
  await db.runAsync('INSERT INTO plan_items (id, planId, exerciseId, sortOrder, sets, reps, weight, unit, restSeconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    itemId, item.planId, item.exerciseId, item.sortOrder, item.sets, item.reps, item.weight, item.unit ?? 'reps', item.restSeconds ?? 90);
}

async function insertWorkoutSet(db: SQLiteDatabase, set: WorkoutSet, setId = set.id) {
  await db.runAsync('INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed, unit, restSeconds, kind, rpe, targetReps) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    setId, set.workoutId, set.exerciseId, set.sortOrder, set.setNumber, set.weight, set.reps, bit(set.completed), set.unit ?? 'reps', set.restSeconds ?? 90, set.kind ?? 'working', set.rpe ?? null, set.targetReps ?? null);
}

async function saveSnapshot(db: SQLiteDatabase, reason: RestoreMode) {
  const backup = await exportBackup(db);
  // Only a stored unit takes precedence on merge. Keep the display default out of undo snapshots.
  if (!(await db.getFirstAsync("SELECT 1 FROM app_settings WHERE key = 'pref.weightUnit'"))) {
    delete backup.preferences?.weightUnit;
  }
  const payload = JSON.stringify(backup);
  // Use the exact payload and parser undoLastImport will use, before inserting or pruning snapshots.
  let snapshot: BackupFile;
  try {
    snapshot = parseBackup(payload);
  } catch (error) {
    throw new Error(`当前数据无法生成可恢复的快照，已取消导入。${error instanceof Error ? error.message : ''}`);
  }
  await db.runAsync('INSERT INTO backup_snapshots (id, createdAt, reason, payload) VALUES (?, ?, ?, ?)', newId(), new Date().toISOString(), reason, payload);
  // Snapshots are appended in import order. The device clock can move backwards between imports.
  await db.runAsync(`DELETE FROM backup_snapshots WHERE id NOT IN (
    SELECT id FROM backup_snapshots ORDER BY rowid DESC LIMIT ${SNAPSHOT_LIMIT}
  )`);
  return snapshot;
}

async function replaceAll(transaction: SQLiteDatabase, backup: BackupFile) {
  const tables = normalizeExerciseRows(backup.tables);
  const planIds = new Set(tables.plans.map(plan => plan.id));
  if (backup.weeklyGoal !== undefined) await writeWeeklyGoal(transaction, backup.weeklyGoal);
  if (backup.preferences) await writePreferences(transaction, backup.preferences);
  for (const table of DELETE_ORDER) await transaction.runAsync(`DELETE FROM ${table}`);
  for (const exercise of tables.exercises) {
    await transaction.runAsync('INSERT INTO exercises VALUES (?, ?, ?, ?, ?)', exercise.id, exercise.name, exercise.muscle, exercise.equipment, bit(exercise.isCustom));
  }
  for (const plan of tables.plans) {
    await transaction.runAsync('INSERT INTO plans VALUES (?, ?, ?, ?)', plan.id, plan.name, plan.note, plan.createdAt);
  }
  for (const planId of backup.favoritePlanIds ?? []) {
    await transaction.runAsync('INSERT INTO plan_favorites (planId) VALUES (?)', planId);
  }
  for (const entry of backup.schedule ?? []) {
    await insertScheduledTraining(transaction, entry.day, entry.planId);
  }
  for (const item of tables.plan_items) await insertPlanItem(transaction, item);
  for (const workout of tables.workouts) {
    // Other devices may keep a reference to a plan they already deleted.
    const planId = workout.planId && planIds.has(workout.planId) ? workout.planId : null;
    await transaction.runAsync('INSERT INTO workouts VALUES (?, ?, ?, ?, ?, ?)', workout.id, planId, workout.name, workout.startedAt, workout.endedAt ?? null, workout.note);
  }
  for (const set of tables.workout_sets) await insertWorkoutSet(transaction, set);
  for (const entry of tables.body_entries) {
    await transaction.runAsync('INSERT INTO body_entries VALUES (?, ?, ?, ?)', entry.id, entry.recordedAt, entry.weight, entry.bodyFat ?? null);
  }
  for (const entry of tables.food_entries) {
    await transaction.runAsync('INSERT INTO food_entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', entry.id, entry.loggedAt, entry.meal, entry.name, entry.portion, entry.calories, entry.protein, entry.carbs, entry.fat);
  }
}

/** Replaces all local data with the backup. A snapshot of the current data is kept for undo. */
export async function importBackup(db: SQLiteDatabase, backup: BackupFile, { snapshot = true, beforeCommit }: RestoreOptions & { snapshot?: boolean } = {}): Promise<void> {
  validateBackup(backup);
  await withWriteTransaction(db, async transaction => {
    if (snapshot) await saveSnapshot(transaction, 'replace');
    await replaceAll(transaction, backup);
    await beforeCommit?.(transaction);
  });
}

function uniqueCustomIds(exercises: Exercise[]) {
  const ids = new Map<string, string | null>();
  for (const exercise of exercises) {
    if (!exercise.isCustom) continue;
    const key = JSON.stringify([exercise.name, exercise.muscle, exercise.equipment]);
    ids.set(key, ids.has(key) ? null : exercise.id);
  }
  return ids;
}

// Only completed sets from finished workouts can be copied by "再练一次".
function recordedUnits(tables: BackupTables) {
  const finished = new Set(tables.workouts.filter(w => w.endedAt).map(w => w.id));
  const units = new Map<string, TrainingUnit | 'mixed'>();
  for (const set of tables.workout_sets) {
    if (!set.completed || !finished.has(set.workoutId)) continue;
    const unit = set.unit ?? 'reps';
    const previous = units.get(set.exerciseId);
    units.set(set.exerciseId, previous && previous !== unit ? 'mixed' : unit);
  }
  return units;
}

/** Adds records this device does not have yet. Existing records always keep the local version. */
export async function mergeBackup(db: SQLiteDatabase, backup: BackupFile, { beforeCommit }: RestoreOptions = {}): Promise<MergeSummary> {
  validateBackup(backup);
  const summary: MergeSummary = { exercises: 0, plans: 0, workouts: 0, bodyEntries: 0, foodEntries: 0, schedule: 0, favorites: 0 };
  await withWriteTransaction(db, async transaction => {
    const tables = normalizeExerciseRows(backup.tables);
    const ids = async (table: string) => new Set((await transaction.getAllAsync<{ id: string }>(`SELECT id FROM ${table}`)).map(row => row.id));

    const localExercises = await transaction.getAllAsync<Exercise>('SELECT * FROM exercises');
    const exerciseIds = new Set<string>();
    const incomingById = new Map(tables.exercises.map(exercise => [exercise.id, exercise]));
    for (const local of localExercises) {
      const incoming = incomingById.get(local.id);
      if (incoming && bit(local.isCustom) !== bit(incoming.isCustom)) {
        throw new Error('自定义动作与内置动作的 ID 冲突，已取消合并。');
      }
      exerciseIds.add(local.id);
    }
    const { tables: localTables, preferences: localPreferences = {} } = await saveSnapshot(transaction, 'merge');

    const localCustom = uniqueCustomIds(localExercises);
    const localUnits = recordedUnits(localTables);
    const incomingUnits = recordedUnits(tables);
    const remap = new Map<string, string>();
    // Shared IDs take precedence even after a rename. Only match unambiguous pairs across devices.
    for (const [key, incomingId] of uniqueCustomIds(tables.exercises)) {
      const localId = localCustom.get(key);
      if (incomingId && localId && !exerciseIds.has(incomingId) && !incomingById.has(localId)) {
        const from = incomingUnits.get(incomingId);
        const to = localUnits.get(localId);
        if (from && to && from !== to) continue;
        remap.set(incomingId, localId);
      }
    }
    for (const exercise of tables.exercises) {
      if (exerciseIds.has(exercise.id) || remap.has(exercise.id)) continue;
      await transaction.runAsync('INSERT INTO exercises VALUES (?, ?, ?, ?, ?)', exercise.id, exercise.name, exercise.muscle, exercise.equipment, bit(exercise.isCustom));
      exerciseIds.add(exercise.id);
      summary.exercises++;
    }
    const exerciseFor = (exerciseId: string) => remap.get(exerciseId) ?? exerciseId;

    const planIds = await ids('plans');
    const itemIds = await ids('plan_items');
    for (const plan of tables.plans) {
      if (planIds.has(plan.id)) continue;
      await transaction.runAsync('INSERT INTO plans VALUES (?, ?, ?, ?)', plan.id, plan.name, plan.note, plan.createdAt);
      planIds.add(plan.id);
      for (const item of tables.plan_items.filter(entry => entry.planId === plan.id)) {
        const itemId = itemIds.has(item.id) ? newId() : item.id;
        itemIds.add(itemId);
        await insertPlanItem(transaction, { ...item, exerciseId: exerciseFor(item.exerciseId) }, itemId);
      }
      summary.plans++;
    }

    const localById = new Map(localTables.workouts.map(workout => [workout.id, workout]));
    const setIds = await ids('workout_sets');
    for (const workout of tables.workouts) {
      if (!workout.endedAt) {
        summary.skippedDrafts = (summary.skippedDrafts ?? 0) + 1;
        continue;
      }
      const local = localById.get(workout.id);
      if (local) {
        if (local.endedAt === null) summary.draftConflicts = (summary.draftConflicts ?? 0) + 1;
        continue;
      }
      const planId = workout.planId && planIds.has(workout.planId) ? workout.planId : null;
      await transaction.runAsync('INSERT INTO workouts VALUES (?, ?, ?, ?, ?, ?)', workout.id, planId, workout.name, workout.startedAt, workout.endedAt, workout.note);
      for (const set of tables.workout_sets.filter(entry => entry.workoutId === workout.id)) {
        const setId = setIds.has(set.id) ? newId() : set.id;
        setIds.add(setId);
        await insertWorkoutSet(transaction, { ...set, exerciseId: exerciseFor(set.exerciseId) }, setId);
      }
      summary.workouts++;
    }

    const bodyIds = await ids('body_entries');
    for (const entry of tables.body_entries) {
      if (bodyIds.has(entry.id)) continue;
      await transaction.runAsync('INSERT INTO body_entries VALUES (?, ?, ?, ?)', entry.id, entry.recordedAt, entry.weight, entry.bodyFat ?? null);
      summary.bodyEntries++;
    }
    const foodIds = await ids('food_entries');
    for (const entry of tables.food_entries) {
      if (foodIds.has(entry.id)) continue;
      await transaction.runAsync('INSERT INTO food_entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', entry.id, entry.loggedAt, entry.meal, entry.name, entry.portion, entry.calories, entry.protein, entry.carbs, entry.fat);
      summary.foodEntries++;
    }

    for (const entry of backup.schedule ?? []) {
      if (!planIds.has(entry.planId)) continue;
      const result = await transaction.runAsync('INSERT INTO training_schedule (day, planId) VALUES (?, ?) ON CONFLICT(day, planId) DO NOTHING', entry.day, entry.planId);
      summary.schedule += result.changes;
    }
    for (const planId of backup.favoritePlanIds ?? []) {
      if (!planIds.has(planId)) continue;
      const result = await transaction.runAsync('INSERT INTO plan_favorites (planId) VALUES (?) ON CONFLICT(planId) DO NOTHING', planId);
      summary.favorites += result.changes;
    }

    if (backup.weeklyGoal && !(await readWeeklyGoal(transaction))) await writeWeeklyGoal(transaction, backup.weeklyGoal);
    if (backup.preferences) {
      const { weightUnit, calorieGoal, proteinGoal } = backup.preferences;
      await writePreferences(transaction, {
        weightUnit: localPreferences.weightUnit === undefined ? weightUnit : undefined,
        calorieGoal: calorieGoal && !localPreferences.calorieGoal ? calorieGoal : undefined,
        proteinGoal: proteinGoal && !localPreferences.proteinGoal ? proteinGoal : undefined,
      });
    }
    await beforeCommit?.(transaction);
  });
  return summary;
}

export function mergeSummaryLabel(summary: MergeSummary) {
  const parts = [
    summary.workouts && `${summary.workouts} 次训练`,
    summary.plans && `${summary.plans} 个计划`,
    summary.exercises && `${summary.exercises} 个动作`,
    summary.bodyEntries && `${summary.bodyEntries} 条身体记录`,
    summary.foodEntries && `${summary.foodEntries} 条饮食记录`,
    summary.schedule && `${summary.schedule} 项训练安排`,
    summary.favorites && `${summary.favorites} 个收藏`,
  ].filter(Boolean);
  let message = parts.length ? `新增 ${parts.join('、')}。` : '';
  if (summary.draftConflicts) {
    message += `备份中有 ${summary.draftConflicts} 次已完成训练与本机进行中的训练 ID 相同，已保留进行中的记录，未导入已完成版本。`;
  }
  if (summary.skippedDrafts) {
    message += `备份中有 ${summary.skippedDrafts} 次进行中的训练，合并时未导入。`;
  }
  return message || '备份中的记录本机都已存在，没有新增内容。';
}

export async function latestSnapshot(db: SQLiteDatabase): Promise<SnapshotInfo | null> {
  return db.getFirstAsync<SnapshotInfo>('SELECT id, createdAt, reason FROM backup_snapshots ORDER BY rowid DESC LIMIT 1');
}

/** Restores the data from before the most recent import and discards that snapshot. */
export async function undoLastImport(db: SQLiteDatabase, { beforeCommit }: RestoreOptions = {}) {
  await withWriteTransaction(db, async transaction => {
    const snapshot = await transaction.getFirstAsync<{ id: string; payload: string }>('SELECT id, payload FROM backup_snapshots ORDER BY rowid DESC LIMIT 1');
    if (!snapshot) throw new Error('没有可以撤销的导入。');
    const backup = parseBackup(snapshot.payload);
    await replaceAll(transaction, backup);
    if (backup.preferences && backup.preferences.weightUnit === undefined) {
      await transaction.runAsync("DELETE FROM app_settings WHERE key = 'pref.weightUnit'");
    }
    await transaction.runAsync('DELETE FROM backup_snapshots WHERE id = ?', snapshot.id);
    await beforeCommit?.(transaction);
  });
}
