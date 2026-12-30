import type { SQLiteDatabase } from 'expo-sqlite';
import { readPreferences } from './database';
import { progressionWeight, type ProgressionAction } from './progression';
import { finishedSessions } from './training-comparison';
import { compareWorkoutTimes } from './training-progress';
import { isWarmup, type Exercise, type PlanItem, type WeightUnit, type Workout, type WorkoutSet } from './types';
import { withWriteTransaction } from './write-transaction';

export type LoadReview = {
  itemId: string;
  exerciseId: string;
  targetSets: number;
  targetReps: number;
  qualifyingSets: number;
  baseline: number;
  currentWeight: number;
  weight: number;
  unit: WeightUnit;
  action: ProgressionAction;
};

export function latestPlanSessions(workouts: Workout[], planId: string) {
  return latestTwo(workouts.filter(w => w.planId === planId));
}

type PlanSession = Pick<Workout, 'id' | 'planId' | 'startedAt' | 'endedAt'>;

function latestTwo<T extends PlanSession>(workouts: T[]) {
  return finishedSessions(workouts)
    .sort((a, b) => compareWorkoutTimes(b.end, a.end) ||
      (a.workout.id < b.workout.id ? -1 : a.workout.id > b.workout.id ? 1 : 0))
    .slice(0, 2).map(session => session.workout);
}

function performance(item: PlanItem, sets: WorkoutSet[]) {
  const working = sets.filter(s => s.exerciseId === item.exerciseId && !isWarmup(s) && s.unit !== 'seconds');
  const completed = working.filter(s => s.completed && s.weight > 0 && s.reps > 0);
  if (!completed.length) return null;
  const qualifyingSets = completed.filter(s => s.reps >= item.reps).length;
  return {
    // A single plan load is used for every set. Use the lightest completed
    // working load when the session included several different weights.
    baseline: Math.min(...completed.map(s => s.weight)),
    qualifyingSets,
    met: qualifyingSets >= item.sets && qualifyingSets === working.length,
  };
}

export function planLoadReviews(items: PlanItem[], latest: WorkoutSet[], previous: WorkoutSet[], exercises: Exercise[], unit: WeightUnit) {
  const rows: LoadReview[] = [];
  for (const item of items) {
    // Old backups can contain the same exercise twice, without a set-to-item link.
    if (item.unit === 'seconds' || items.some(other => other.id !== item.id && other.exerciseId === item.exerciseId)) continue;
    const exercise = exercises.find(e => e.id === item.exerciseId);
    const result = performance(item, latest);
    if (!exercise || !result) continue;
    const action = result.met ? 'increase' : performance(item, previous)?.met === false ? 'deload' : 'hold';
    const weight = progressionWeight(action, result.baseline, exercise.muscle, unit);
    rows.push({
      itemId: item.id, exerciseId: item.exerciseId, targetSets: item.sets, targetReps: item.reps,
      qualifyingSets: result.qualifyingSets, currentWeight: item.weight, unit, action, baseline: result.baseline,
      weight,
    });
  }
  return rows;
}

export async function applyPlanLoad(db: SQLiteDatabase, workoutId: string, expected: LoadReview) {
  const stale = '计划或训练记录已变化，请查看最新建议。';
  await withWriteTransaction(db, async tx => {
    // Discard invalid intervals before limiting to two, using the same clock rules as the preview.
    const sessions = await tx.getAllAsync<PlanSession>(`SELECT id, planId, startedAt, endedAt FROM workouts
      WHERE planId = (SELECT planId FROM workouts WHERE id = ?) AND endedAt IS NOT NULL`, workoutId);
    const [latest, previous] = latestTwo(sessions);
    if (latest?.id !== workoutId || !latest.planId) throw new Error(stale);
    const items = await tx.getAllAsync<PlanItem>('SELECT * FROM plan_items WHERE planId = ? AND exerciseId = ?', latest.planId, expected.exerciseId);
    const sets = await tx.getAllAsync<WorkoutSet>('SELECT * FROM workout_sets WHERE workoutId IN (?, ?) AND exerciseId = ?', workoutId, previous?.id ?? null, expected.exerciseId);
    const exercises = await tx.getAllAsync<Exercise>('SELECT * FROM exercises WHERE id = ?', expected.exerciseId);
    const { weightUnit } = await readPreferences(tx);
    const [fresh] = planLoadReviews(items, sets.filter(s => s.workoutId === workoutId),
      sets.filter(s => s.workoutId === previous?.id), exercises, weightUnit);
    if (!fresh || fresh.itemId !== expected.itemId || fresh.weight !== expected.weight || fresh.unit !== expected.unit ||
        fresh.action !== expected.action || fresh.baseline !== expected.baseline || fresh.qualifyingSets !== expected.qualifyingSets ||
        fresh.targetSets !== expected.targetSets || fresh.targetReps !== expected.targetReps) throw new Error(stale);
    if (fresh.currentWeight === fresh.weight) return;
    if (fresh.currentWeight !== expected.currentWeight) throw new Error(stale);
    const updated = await tx.runAsync(`UPDATE plan_items SET weight = ?
      WHERE id = ? AND weight = ? AND planId = (SELECT planId FROM workouts WHERE id = ?)`,
      fresh.weight, fresh.itemId, expected.currentWeight, workoutId);
    if (updated.changes !== 1) throw new Error(stale);
  });
}
