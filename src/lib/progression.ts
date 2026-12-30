import { earlierWorkouts } from './training-comparison';
import { isCompletedSet, isWarmup, type Exercise, type WeightUnit, type Workout, type WorkoutSet } from './types';
import { kgToLb, lbToKg, MAX_WEIGHT_KG, roundToIncrement } from './units';

export type ProgressionAction = 'increase' | 'hold' | 'deload';

export type ProgressionSuggestion = {
  exerciseId: string;
  action: ProgressionAction;
  /** Suggested load in kilograms. */
  weight: number;
  /** Heaviest completed working set of the reference session, in kilograms. */
  baseline: number;
  reason: string;
};

type Session = { workout: Workout; sets: WorkoutSet[] };

const lowerBody = new Set(['腿', '全身']);

const completedLoad = (set: WorkoutSet) => isCompletedSet(set) && Number.isFinite(set.weight) && set.weight >= 0;

/** A completed bodyweight session still takes precedence over older loaded sets. */
function recentSessions(exerciseId: string, current: Workout, workouts: Workout[], sets: WorkoutSet[]): Session[] {
  const byWorkout = new Map<string, WorkoutSet[]>();
  for (const set of sets) {
    if (set.exerciseId !== exerciseId || set.workoutId === current.id || isWarmup(set) || set.unit === 'seconds') continue;
    const group = byWorkout.get(set.workoutId);
    if (group) group.push(set);
    else byWorkout.set(set.workoutId, [set]);
  }
  const comparable = workouts.filter(workout => byWorkout.get(workout.id)?.some(completedLoad));
  return earlierWorkouts(current, comparable)
    .slice(0, 2)
    .map(workout => ({ workout, sets: byWorkout.get(workout.id)! }));
}

function met(session: Session): boolean | undefined {
  // Unfinished sets still count as misses, but their prescribed load is never a baseline.
  if (session.sets.some(set => !set.completed || set.reps <= 0 || (set.targetReps != null && set.reps < set.targetReps))) return false;
  if (session.workout.planId && session.sets.some(set => !set.targetReps)) return undefined;
  return true;
}

export function suggestProgression({ exercise, current, workouts, sets, weightUnit }: {
  exercise: Pick<Exercise, 'id' | 'muscle'>;
  current: Workout;
  workouts: Workout[];
  sets: WorkoutSet[];
  weightUnit: WeightUnit;
}): ProgressionSuggestion | null {
  const [last, before] = recentSessions(exercise.id, current, workouts, sets);
  if (!last) return null;
  const baseline = Math.max(...last.sets.filter(completedLoad).map(set => set.weight));
  if (baseline <= 0) return null;
  const achieved = met(last);
  const missedTwice = achieved === false && before && met(before) === false;
  const action = achieved ? 'increase' : missedTwice ? 'deload' : 'hold';
  const reason = achieved === undefined ? '上次未记录目标次数'
    : { increase: '上次全部完成', hold: '上次有未完成组', deload: '连续两次未完成' }[action];
  return { exerciseId: exercise.id, action, weight: progressionWeight(action, baseline, exercise.muscle, weightUnit), baseline, reason };
}

export function progressionWeight(action: ProgressionAction, baseline: number, muscle: string, unit: WeightUnit) {
  let weight = baseline;
  if (action === 'increase') {
    const step = lowerBody.has(muscle) ? (unit === 'lb' ? 10 : 5) : (unit === 'lb' ? 5 : 2.5);
    weight = unit === 'lb' ? lbToKg(Math.round((kgToLb(baseline) + step) * 2) / 2) : baseline + step;
  } else if (action === 'deload') {
    weight = roundToIncrement(baseline * 0.9, unit === 'lb' ? 5 : 2.5, unit);
  }
  const rounded = Math.round(weight * 10000) / 10000;
  // Keep the recorded load if the smallest available step would increase it or drop it to zero.
  const suggested = action === 'deload' && (rounded <= 0 || rounded >= baseline) ? baseline : rounded;
  return Math.min(MAX_WEIGHT_KG, Math.max(0, suggested));
}

export const progressionLabel: Record<ProgressionAction, string> = { increase: '建议加重', hold: '建议保持', deload: '建议减量' };
