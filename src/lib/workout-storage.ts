import { withWriteTransaction } from './write-transaction';
import type { SQLiteDatabase } from 'expo-sqlite';
import { readPreferences } from './database';
import { suggestProgression } from './progression';
import { findPreviousSetMatches } from './training-comparison';
import { compareWorkoutTimes, workoutTime } from './training-progress';
import { defaultSetTarget } from './training-target';
import { templateDayItems, trainingPrograms } from './plan-templates';
import { id, isRpe, isWarmup, type Exercise, type Plan, type PlanItem, type SetKind, type Workout, type WorkoutSet } from './types';

export type FinishedWorkoutEdit = {
  name?: string;
  note?: string;
  sets: (Pick<WorkoutSet, 'id'> & SetPatch)[];
  deletedSetIds?: string[];
};

export type SetPatch = Partial<Pick<WorkoutSet, 'weight' | 'reps' | 'completed' | 'rpe'>>;

function validatePatch(patch: SetPatch) {
  if (patch.weight !== undefined && (!Number.isFinite(patch.weight) || patch.weight < 0 || patch.weight > 2000)) throw new Error('重量需介于 0–2000 kg。');
  if (patch.reps !== undefined && (!Number.isInteger(patch.reps) || patch.reps < 0 || patch.reps > 1000)) throw new Error('次数或秒数需为 0–1000 的整数。');
  if (patch.completed !== undefined && patch.completed !== 0 && patch.completed !== 1) throw new Error('组的完成状态无效。');
  if (patch.rpe !== undefined && patch.rpe !== null && !isRpe(patch.rpe)) throw new Error('RPE 需为 5–10，步长 0.5。');
}

function validateCompletedTarget(reps: number) {
  if (reps <= 0) throw new Error('已完成的组需要填写大于 0 的次数或秒数。');
}

async function activeSet(db: SQLiteDatabase, setId: string, expectedWorkoutId?: string) {
  const set = await db.getFirstAsync<WorkoutSet>(`
    SELECT workout_sets.* FROM workout_sets JOIN workouts ON workouts.id = workout_sets.workoutId
    WHERE workout_sets.id = ? AND workouts.endedAt IS NULL
  `, setId);
  if (!set || (expectedWorkoutId !== undefined && set.workoutId !== expectedWorkoutId)) {
    throw new Error('找不到这组训练，请重新打开训练。');
  }
  return set;
}

// Only a confirmed local finish establishes ordering across a clock rollback.
// Imported records can have future timestamps and must not advance the clock.
type LocalFinish = { id: string; endedAt: string };
const lastFinish = new WeakMap<SQLiteDatabase, LocalFinish>();
const pendingFinish = new WeakMap<SQLiteDatabase, LocalFinish>();

function workoutTimestamp(notBefore?: string) {
  const now = new Date().toISOString();
  return notBefore && compareWorkoutTimes(workoutTime(notBefore), workoutTime(now)) > 0 ? notBefore : now;
}

async function createWorkout(db: SQLiteDatabase, planId: string | null, name: string, note: string, notBefore?: string) {
  const workoutId = id();
  await db.runAsync('INSERT INTO workouts (id, planId, name, startedAt, endedAt, note) VALUES (?, ?, ?, ?, NULL, ?)', workoutId, planId, name, workoutTimestamp(notBefore), note);
  return workoutId;
}

async function createWorkoutSet(db: SQLiteDatabase, workoutId: string, set: Pick<WorkoutSet, 'exerciseId' | 'sortOrder' | 'weight' | 'reps' | 'unit' | 'restSeconds' | 'kind'>, number: number, targetReps: number | null = null) {
  await db.runAsync('INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed, unit, restSeconds, kind, targetReps) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)',
    id(), workoutId, set.exerciseId, set.sortOrder, number, set.weight, set.reps, set.unit ?? 'reps', set.restSeconds ?? 90, set.kind ?? 'working', set.unit === 'seconds' ? null : targetReps);
}

// A restored backup can contain multiple drafts. Resume the one the screen displays.
export function readActiveWorkout(db: SQLiteDatabase) {
  return db.getFirstAsync<Workout>('SELECT * FROM workouts WHERE endedAt IS NULL ORDER BY startedAt DESC LIMIT 1');
}

export async function startWorkoutFromPlan(db: SQLiteDatabase, planId?: string) {
  let workoutId = '';
  await withWriteTransaction(db, async transaction => {
    const active = await readActiveWorkout(transaction);
    if (active) {
      if (active.planId !== (planId ?? null)) throw new Error('已有其他进行中的训练，请先继续或结束它。');
      workoutId = active.id;
      return;
    }
    const plan = planId ? await transaction.getFirstAsync<Plan>('SELECT * FROM plans WHERE id = ?', planId) : null;
    if (planId && !plan) throw new Error('没有找到这个训练计划。');
    workoutId = await createWorkout(transaction, planId ?? null, plan?.name ?? '自由训练', plan?.note ?? '');
    if (!planId) return;
    const items = await transaction.getAllAsync<PlanItem>('SELECT * FROM plan_items WHERE planId = ? ORDER BY sortOrder', planId);
    for (const item of items) for (let number = 1; number <= item.sets; number++) {
      await createWorkoutSet(transaction, workoutId, item, number, item.reps);
    }
  });
  return workoutId;
}

export async function startSingleSession(db: SQLiteDatabase, programId: string, dayId: string) {
  const program = trainingPrograms.find(item => item.id === programId);
  const day = program?.days.find(item => item.id === dayId);
  if (!program || !day) throw new Error('没有找到这个模板训练日。');
  await withWriteTransaction(db, async transaction => {
    if (await transaction.getFirstAsync('SELECT id FROM workouts WHERE endedAt IS NULL LIMIT 1')) {
      throw new Error('已有进行中的训练，请先继续或结束它。');
    }
    const items = templateDayItems(day, await transaction.getAllAsync<Exercise>('SELECT * FROM exercises'));
    const workoutId = await createWorkout(transaction, null, `${program.name} · ${day.name}`, '');
    for (const [sortOrder, item] of items.entries()) {
      for (let number = 1; number <= item.sets; number++) {
        await createWorkoutSet(transaction, workoutId, { ...item, sortOrder }, number);
      }
    }
  });
}

export async function repeatWorkoutFromHistory(db: SQLiteDatabase, sourceId: string): Promise<string | null> {
  let workoutId: string | null = null;
  await withWriteTransaction(db, async transaction => {
    const active = await transaction.getFirstAsync<{ id: string }>('SELECT id FROM workouts WHERE endedAt IS NULL LIMIT 1');
    if (active) return;

    const source = await transaction.getFirstAsync<Workout>('SELECT * FROM workouts WHERE id = ? AND endedAt IS NOT NULL', sourceId);
    if (!source) throw new Error('没有找到已结束的训练记录。');
    const sets = await transaction.getAllAsync<WorkoutSet>('SELECT * FROM workout_sets WHERE workoutId = ? AND completed != 0 ORDER BY sortOrder, setNumber, id', sourceId);
    if (!sets.length) throw new Error('这次训练没有完成的组。');

    const last = lastFinish.get(db);
    const notBefore = last?.id === source.id && last.endedAt === source.endedAt ? last.endedAt : undefined;
    workoutId = await createWorkout(transaction, source.planId, source.name, '', notBefore);
    const setNumbers = new Map<string, number>();
    for (const set of sets) {
      const number = (setNumbers.get(set.exerciseId) ?? 0) + 1;
      setNumbers.set(set.exerciseId, number);
      await createWorkoutSet(transaction, workoutId, set, number, source.planId ? set.reps : null);
    }
  });
  return workoutId;
}

export async function editFinishedWorkout(db: SQLiteDatabase, workoutId: string, edit: FinishedWorkoutEdit) {
  let name = '';
  let note = '';
  const deletedSetIds = edit.deletedSetIds ?? [];
  const savedSets = new Map<string, WorkoutSet>();
  let readyToCommit = false;

  await withWriteTransaction(db, async transaction => {
    const finished = await transaction.getFirstAsync<Pick<Workout, 'name' | 'note'>>('SELECT name, note FROM workouts WHERE id = ? AND endedAt IS NOT NULL', workoutId);
    if (!finished) throw new Error('没有找到已结束的训练记录。');
    // Resolve untouched fields against the latest commit, including edits queued ahead of this one.
    name = (edit.name ?? finished.name).trim();
    if (!name) throw new Error('请填写训练名称。');
    note = edit.note?.trim() ?? finished.note;

    const sets = await transaction.getAllAsync<WorkoutSet>('SELECT * FROM workout_sets WHERE workoutId = ?', workoutId);
    const remaining = new Map(sets.map(set => [set.id, set]));
    // Omitted rows are stale edits. Only explicitly selected IDs may be removed.
    for (const id of deletedSetIds) {
      if (!remaining.delete(id)) throw new Error('训练组数已变更，请重新打开这条记录。');
    }
    if (remaining.size !== edit.sets.length) throw new Error('训练组数已变更，请重新打开这条记录。');

    const changedSets: WorkoutSet[] = [];
    for (const set of edit.sets) {
      const original = remaining.get(set.id);
      if (!original) throw new Error('训练组数已变更，请重新打开这条记录。');
      remaining.delete(set.id);

      const { weight = original.weight, reps = original.reps, completed = original.completed, rpe = original.rpe ?? null } = set;
      const weightChanged = weight !== original.weight;
      const targetChanged = reps !== original.reps;
      // Existing legacy loads and targets can exceed today's input limits.
      validatePatch({ weight: weightChanged ? weight : undefined, reps: targetChanged ? reps : undefined, completed, rpe });
      if (completed) validateCompletedTarget(reps);
      const saved = { ...original, weight, reps, completed, rpe };
      savedSets.set(set.id, saved);
      if (weightChanged || targetChanged || completed !== original.completed || rpe !== (original.rpe ?? null)) changedSets.push(saved);
    }
    if (![...savedSets.values()].some(set => set.completed)) throw new Error('请至少保留一组已完成的训练。');

    await transaction.runAsync('UPDATE workouts SET name = ?, note = ? WHERE id = ?', name, note, workoutId);
    for (const set of changedSets) {
      await transaction.runAsync('UPDATE workout_sets SET weight = ?, reps = ?, completed = ?, rpe = ? WHERE id = ? AND workoutId = ?', set.weight, set.reps, set.completed, set.rpe ?? null, set.id, workoutId);
    }
    for (const id of deletedSetIds) {
      await transaction.runAsync('DELETE FROM workout_sets WHERE id = ? AND workoutId = ?', id, workoutId);
    }
    readyToCommit = true;
  }).catch(async error => {
    // A lost COMMIT response is ambiguous. Verify the exact result before acknowledging it.
    if (!readyToCommit) throw error;
    const stored = await db.getAllAsync<WorkoutSet>(`
      SELECT s.* FROM workout_sets s JOIN workouts w ON w.id = s.workoutId
      WHERE w.id = ? AND w.endedAt IS NOT NULL AND w.name = ? AND w.note = ?
    `, workoutId, name, note);
    if (stored.length !== savedSets.size || stored.some(row => {
      const saved = savedSets.get(row.id);
      return !saved || row.weight !== saved.weight || row.reps !== saved.reps || row.completed !== saved.completed || row.rpe !== saved.rpe;
    })) throw error;
  });
  return { name, note, sets: savedSets };
}

async function readExerciseHistory(db: SQLiteDatabase, currentId: string, exerciseId: string) {
  const [workouts, sets] = await Promise.all([
    db.getAllAsync<Workout>(`
      SELECT * FROM workouts WHERE endedAt IS NOT NULL AND id IN (
        SELECT workoutId FROM workout_sets WHERE exerciseId = ?
      )
    `, exerciseId),
    db.getAllAsync<WorkoutSet>(`
      SELECT workout_sets.* FROM workout_sets JOIN workouts ON workouts.id = workout_sets.workoutId
      WHERE workout_sets.exerciseId = ? AND (workouts.id = ? OR workouts.endedAt IS NOT NULL)
    `, exerciseId, currentId),
  ]);
  return { workouts, sets };
}

export async function reusePreviousWorkoutSet(db: SQLiteDatabase, setId: string, sourceSetId: string, expectedWorkoutId?: string) {
  let copied = { weight: 0, reps: 0 };
  await withWriteTransaction(db, async transaction => {
    const target = await transaction.getFirstAsync<WorkoutSet>('SELECT * FROM workout_sets WHERE id = ?', setId);
    if (!target || (expectedWorkoutId !== undefined && target.workoutId !== expectedWorkoutId)) {
      throw new Error('找不到这组训练，请重新打开训练。');
    }
    const current = await transaction.getFirstAsync<Workout>('SELECT * FROM workouts WHERE id = ? AND endedAt IS NULL', target.workoutId);
    if (!current) throw new Error('只能在进行中的训练里沿用上次组次。');
    if (target.completed) throw new Error('这组训练已完成，请先取消勾选。');
    if (isWarmup(target)) throw new Error('热身组不沿用上次组次。');

    const { workouts, sets } = await readExerciseHistory(transaction, current.id, target.exerciseId);
    const source = findPreviousSetMatches(current, workouts, sets).get(setId);
    if (!source || source.id !== sourceSetId) throw new Error('上次组次已变更，请重新查看后再沿用。');
    if (!Number.isFinite(source.weight) || source.weight < 0 || source.weight > 2000 ||
        !Number.isInteger(source.reps) || source.reps < 1 || source.reps > 1000) {
      throw new Error('上次组次超出可填写范围，请手动填写。');
    }

    copied = { weight: source.weight, reps: source.reps };
    await transaction.runAsync('UPDATE workout_sets SET weight = ?, reps = ? WHERE id = ?', copied.weight, copied.reps, setId);
  });
  return copied;
}

export async function addWorkoutExercise(db: SQLiteDatabase, workoutId: string, exerciseId: string) {
  await withWriteTransaction(db, async transaction => {
    const workout = await transaction.getFirstAsync<{ id: string }>('SELECT id FROM workouts WHERE id = ? AND endedAt IS NULL', workoutId);
    if (!workout) throw new Error('只能在进行中的训练里添加动作。');
    const exercise = await transaction.getFirstAsync<Exercise>('SELECT * FROM exercises WHERE id = ?', exerciseId);
    if (!exercise) throw new Error('找不到这个动作，请重新选择。');
    const existing = await transaction.getFirstAsync<{ id: string }>('SELECT id FROM workout_sets WHERE workoutId = ? AND exerciseId = ? LIMIT 1', workoutId, exerciseId);
    if (existing) throw new Error('这个动作已在本次训练中，请选择其他动作。');

    const nextOrder = (await transaction.getFirstAsync<{ n: number }>('SELECT COALESCE(MAX(sortOrder), -1) + 1 AS n FROM workout_sets WHERE workoutId = ?', workoutId))?.n ?? 0;
    await createWorkoutSet(transaction, workoutId, { exerciseId, sortOrder: nextOrder, ...defaultSetTarget(exercise) }, 1);
  });
}

export async function replaceWorkoutExercise(db: SQLiteDatabase, workoutId: string, exerciseId: string, replacementId: string, expectedSetIds?: string[]) {
  await withWriteTransaction(db, async transaction => {
    const workout = await transaction.getFirstAsync<Workout>('SELECT * FROM workouts WHERE id = ? AND endedAt IS NULL', workoutId);
    if (!workout) throw new Error('只能替换进行中训练的动作。');
    const sets = await transaction.getAllAsync<WorkoutSet>('SELECT * FROM workout_sets WHERE workoutId = ? AND exerciseId = ? ORDER BY sortOrder, setNumber, id', workoutId, exerciseId);
    if (!sets.length) throw new Error('找不到要替换的动作，请重新打开训练。');
    if (expectedSetIds) {
      const expected = [...expectedSetIds].sort();
      const current = sets.map(set => set.id).sort();
      if (expected.length !== current.length || expected.some((setId, index) => setId !== current[index])) {
        throw new Error('这个动作的组数已变更，请重新确认。');
      }
    }
    if (sets.some(set => set.completed)) throw new Error('这个动作已有完成组，无法替换。');
    if (exerciseId === replacementId) throw new Error('请选择一个不同的动作。');

    const replacement = await transaction.getFirstAsync<Exercise>('SELECT * FROM exercises WHERE id = ?', replacementId);
    if (!replacement) throw new Error('找不到替换动作，请重新选择。');
    const existing = await transaction.getFirstAsync<{ id: string }>('SELECT id FROM workout_sets WHERE workoutId = ? AND exerciseId = ? LIMIT 1', workoutId, replacementId);
    if (existing) throw new Error('这个动作已在本次训练中，请选择其他动作。');

    const target = defaultSetTarget(replacement);
    for (const set of sets) {
      await createWorkoutSet(transaction, workoutId, { ...set, ...target, exerciseId: replacementId }, set.setNumber);
    }
    await transaction.runAsync('DELETE FROM workout_sets WHERE workoutId = ? AND exerciseId = ?', workoutId, exerciseId);
  });
}

export async function moveWorkoutExercise(db: SQLiteDatabase, workoutId: string, exerciseId: string, direction: -1 | 1, expectedExerciseIds: string[]) {
  if (direction !== -1 && direction !== 1) throw new Error('请选择向上或向下移动动作。');
  await withWriteTransaction(db, async transaction => {
    const workout = await transaction.getFirstAsync<{ id: string }>('SELECT id FROM workouts WHERE id = ? AND endedAt IS NULL', workoutId);
    if (!workout) throw new Error('只能调整进行中训练的动作顺序。');
    const sets = await transaction.getAllAsync<WorkoutSet>('SELECT * FROM workout_sets WHERE workoutId = ? ORDER BY sortOrder, setNumber, id', workoutId);
    const groups = new Map<string, WorkoutSet[]>();
    for (const set of sets) {
      const group = groups.get(set.exerciseId);
      if (group) group.push(set);
      else groups.set(set.exerciseId, [set]);
    }
    const exerciseIds = Array.from(groups.keys());
    if (expectedExerciseIds.length !== exerciseIds.length || expectedExerciseIds.some((id, index) => id !== exerciseIds[index])) {
      throw new Error('动作列表已变更，请重新查看后移动。');
    }
    const source = exerciseIds.indexOf(exerciseId);
    if (source < 0) throw new Error('找不到要移动的动作，请重新查看训练。');
    const destination = source + direction;
    if (destination < 0 || destination >= exerciseIds.length) throw new Error(direction === -1 ? '这个动作已经在最前面。' : '这个动作已经在最后面。');

    exerciseIds[source] = exerciseIds[destination];
    exerciseIds[destination] = exerciseId;
    let sortOrder = 0;
    for (const exercise of exerciseIds) {
      for (const set of groups.get(exercise)!) {
        await transaction.runAsync('UPDATE workout_sets SET sortOrder = ? WHERE id = ? AND workoutId = ?', sortOrder++, set.id, workoutId);
      }
    }
  });
}

export async function appendWorkoutSet(db: SQLiteDatabase, workoutId: string, exerciseId: string, kind: SetKind = 'working') {
  await withWriteTransaction(db, async transaction => {
    const workout = await transaction.getFirstAsync<{ id: string }>('SELECT id FROM workouts WHERE id = ? AND endedAt IS NULL', workoutId);
    if (!workout) throw new Error('只能在进行中的训练里添加组数。');
    const sets = await transaction.getAllAsync<WorkoutSet>('SELECT * FROM workout_sets WHERE workoutId = ? AND exerciseId = ? ORDER BY sortOrder, setNumber, id', workoutId, exerciseId);
    const last = sets.at(-1);
    if (!last) throw new Error('这个动作已变更，请重新查看训练。');
    const working = sets.filter(set => !isWarmup(set));
    const template = working.at(-1) ?? last;
    const nextNumber = sets.reduce((max, set) => Math.max(max, set.setNumber), 0) + 1;
    // Moving an exercise gives each row its own sortOrder. Anchor placement separately from the target.
    if (kind === 'working') {
      await createWorkoutSet(transaction, workoutId, { ...template, sortOrder: last.sortOrder, kind }, nextNumber, template.targetReps);
      return;
    }
    const firstWorking = working[0];
    const number = firstWorking?.setNumber ?? nextNumber;
    const weight = template.unit === 'seconds' ? template.weight : Math.round(template.weight * 0.5 / 2.5) * 2.5;
    await transaction.runAsync(`UPDATE workout_sets SET setNumber = setNumber + 1
      WHERE workoutId = ? AND exerciseId = ? AND setNumber >= ?`, workoutId, exerciseId, number);
    await createWorkoutSet(transaction, workoutId, { ...template, sortOrder: firstWorking?.sortOrder ?? last.sortOrder, weight, kind }, number);
  });
}

export async function updateWorkoutSet(db: SQLiteDatabase, setId: string, patch: SetPatch, expectedWorkoutId?: string) {
  validatePatch(patch);
  const fields = (['weight', 'reps', 'completed', 'rpe'] as const).filter(key => patch[key] !== undefined);
  if (!fields.length) return;
  await withWriteTransaction(db, async transaction => {
    const set = await activeSet(transaction, setId, expectedWorkoutId);
    if (patch.completed ?? set.completed) validateCompletedTarget(patch.reps ?? set.reps);
    await transaction.runAsync(`UPDATE workout_sets SET ${fields.map(key => `${key} = ?`).join(', ')} WHERE id = ?`, ...fields.map(key => patch[key] ?? null), setId);
  });
}

export async function setWorkoutSetKind(db: SQLiteDatabase, setId: string, kind: SetKind, expectedWorkoutId?: string) {
  if (kind !== 'working' && kind !== 'warmup') throw new Error('组的类型无效。');
  await withWriteTransaction(db, async transaction => {
    await activeSet(transaction, setId, expectedWorkoutId);
    await transaction.runAsync('UPDATE workout_sets SET kind = ? WHERE id = ?', kind, setId);
  });
}

export async function deleteWorkoutSet(db: SQLiteDatabase, setId: string, expectedWorkoutId?: string) {
  await withWriteTransaction(db, async transaction => {
    await activeSet(transaction, setId, expectedWorkoutId);
    await transaction.runAsync('DELETE FROM workout_sets WHERE id = ?', setId);
  });
}

export async function removeWorkout(
  db: SQLiteDatabase, workoutId: string, state: 'active' | 'finished',
  beforeCommit?: (transaction: SQLiteDatabase) => Promise<void>,
  onCommitted?: (workoutId: string) => void,
) {
  const removed = () => db.getFirstAsync(`
    SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM workouts WHERE id = ?)
      AND NOT EXISTS (SELECT 1 FROM workout_sets WHERE workoutId = ?)
  `, workoutId, workoutId);
  let readyToCommit = false;
  let commitCheck: ReturnType<typeof setTimeout> | undefined;
  let confirmed = false;
  const confirm = () => {
    if (confirmed) return;
    confirmed = true;
    onCommitted?.(workoutId);
  };
  await withWriteTransaction(db, async transaction => {
    const deleted = await transaction.runAsync(state === 'active'
      ? 'DELETE FROM workouts WHERE id = ? AND endedAt IS NULL'
      : 'DELETE FROM workouts WHERE id = ? AND endedAt IS NOT NULL', workoutId);
    // Native exclusive transactions use a new connection that may not inherit foreign_keys = ON.
    if (deleted.changes) await transaction.runAsync('DELETE FROM workout_sets WHERE workoutId = ?', workoutId);
    await beforeCommit?.(transaction);
    readyToCommit = deleted.changes === 1;
    // An exclusive connection can still be closing after COMMIT. Check once on
    // the next turn, never on a shared connection that can see its own DELETE.
    if (readyToCommit && onCommitted && transaction !== db) {
      commitCheck = setTimeout(() => {
        // A failed or early read leaves the decision to the transaction result.
        void removed().then(row => {
          if (row && commitCheck !== undefined) confirm();
        }, () => {});
      }, 0);
    }
  }).catch(async error => {
    if (!readyToCommit) throw error;
    if (!confirmed && !(await removed())) throw error;
  }).finally(() => {
    if (commitCheck !== undefined) clearTimeout(commitCheck);
    commitCheck = undefined;
  });
  confirm();
}

/** Apply only a suggestion still supported by the history at commit time. */
export async function applyWorkoutWeight(db: SQLiteDatabase, workoutId: string, exerciseId: string, weight: number) {
  validatePatch({ weight });
  let changed = 0;
  await withWriteTransaction(db, async transaction => {
    const current = await transaction.getFirstAsync<Workout>('SELECT * FROM workouts WHERE id = ? AND endedAt IS NULL', workoutId);
    if (!current) throw new Error('只能在进行中的训练里调整重量。');
    const [exercise, { weightUnit }, history] = await Promise.all([
      transaction.getFirstAsync<Exercise>('SELECT * FROM exercises WHERE id = ?', exerciseId),
      readPreferences(transaction),
      readExerciseHistory(transaction, workoutId, exerciseId),
    ]);
    const suggestion = exercise && suggestProgression({ exercise, current, weightUnit, ...history });
    if (!suggestion) throw new Error('没有可用的历史记录，请手动填写重量。');
    if (suggestion.weight !== weight) throw new Error('重量建议已变化，请查看最新建议。');
    const result = await transaction.runAsync(`UPDATE workout_sets SET weight = ?
      WHERE workoutId = ? AND exerciseId = ? AND completed = 0 AND kind != 'warmup' AND unit != 'seconds'`, weight, workoutId, exerciseId);
    changed = result.changes;
  });
  return changed;
}

export type WorkoutNoteSource = string | (() => string);

export class UnconfirmedWorkoutFinishError extends Error {}

export async function finishActiveWorkout(
  db: SQLiteDatabase, workoutId: string, note: WorkoutNoteSource, preview?: readonly WorkoutSet[],
  onCommittedNote?: (note: string) => void,
) {
  let newEnd: string | undefined;
  let savedNote: string | undefined;
  let expectedEnd: string | undefined;
  await withWriteTransaction(db, async transaction => {
    const workout = await transaction.getFirstAsync<Pick<Workout, 'startedAt' | 'endedAt' | 'note'> & { minReps: number | null }>(`
      SELECT startedAt, endedAt, note, (SELECT MIN(reps) FROM workout_sets WHERE workoutId = workouts.id AND completed = 1) AS minReps
      FROM workouts WHERE id = ?
    `, workoutId);
    // A retry after a lost commit receipt must preserve any subsequent history edits.
    if (workout?.endedAt != null) {
      savedNote = workout.note;
      if (transaction !== db) expectedEnd = workout.endedAt;
      return;
    }
    if (workout?.minReps == null) throw new Error('至少完成一组训练后再结束。');
    validateCompletedTarget(workout.minReps);
    // Checkbox writes and edits from a previous screen can outlive their editors.
    if (preview) {
      const expected = new Map(preview.map(set => [set.id, set]));
      const stored = await transaction.getAllAsync<WorkoutSet>('SELECT * FROM workout_sets WHERE workoutId = ?', workoutId);
      const fields = ['workoutId', 'exerciseId', 'sortOrder', 'setNumber', 'weight', 'reps', 'completed', 'unit', 'kind', 'rpe', 'restSeconds'] as const;
      if (stored.length !== preview.length || stored.some(row => {
        const set = expected.get(row.id);
        return !set || fields.some(key => row[key] !== set[key]);
      })) throw new Error('训练组与确认时不一致，请核对后再结束训练。');
    }
    const readNote = () => (typeof note === 'string' ? note : note()).trim();
    const trimmed = readNote();
    const endedAt = workoutTimestamp(workout.startedAt);
    const result = await transaction.runAsync('UPDATE workouts SET endedAt = ?, note = ? WHERE id = ? AND endedAt IS NULL', endedAt, trimmed, workoutId);
    if (!result.changes) return;
    newEnd = endedAt;
    savedNote = trimmed;
    // An input event can arrive during the write. Only amend this transaction's own finish.
    for (let latest = readNote(); latest !== savedNote; latest = readNote()) {
      const updated = await transaction.runAsync('UPDATE workouts SET note = ? WHERE id = ? AND endedAt = ? AND note = ?', latest, workoutId, endedAt, savedNote);
      if (updated.changes !== 1) throw new Error('训练笔记保存失败，请重试。');
      savedNote = latest;
    }
    // Only a separate connection can verify COMMIT after the writer fails to close.
    if (transaction !== db) expectedEnd = endedAt;
  }).catch(async error => {
    if (expectedEnd === undefined) throw error;
    const unconfirmed = () => {
      if (newEnd) pendingFinish.set(db, { id: workoutId, endedAt: newEnd });
      throw new UnconfirmedWorkoutFinishError(error instanceof Error ? error.message : '请保留当前笔记。');
    };
    const readFinish = (reader: SQLiteDatabase) => reader.getFirstAsync<Pick<Workout, 'endedAt' | 'note'>>(
      'SELECT endedAt, note FROM workouts WHERE id = ?', workoutId,
    );
    const stored = await readFinish(db).catch(unconfirmed);
    if (stored?.endedAt !== expectedEnd) {
      // An unfinished SELECT can pin the main connection to a pre-COMMIT WAL snapshot.
      // Report failure only if a fresh connection agrees with that view.
      let consistent = false;
      await withWriteTransaction(db, async reader => {
        const fresh = await readFinish(reader);
        consistent = fresh?.endedAt === stored?.endedAt && fresh?.note === stored?.note;
      }).catch(unconfirmed);
      if (!consistent) unconfirmed();
      throw error;
    }
    // The screen compares with the latest input even if the history refresh fails.
    savedNote = stored.note;
  });
  // A retry confirms only the exact local write whose receipt was lost.
  const pending = pendingFinish.get(db);
  if (newEnd) lastFinish.set(db, { id: workoutId, endedAt: newEnd });
  else if (pending?.id === workoutId && pending.endedAt === expectedEnd) lastFinish.set(db, pending);
  if (newEnd || pending?.id === workoutId) pendingFinish.delete(db);
  if (savedNote !== undefined) onCommittedNote?.(savedNote);
  return newEnd !== undefined;
}
