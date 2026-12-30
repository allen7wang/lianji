import { compareWorkoutTimes, workoutTime } from './training-progress';
import { isWarmup, volumeOf, type TrainingUnit, type Workout, type WorkoutSet } from './types';

export type PreviousExerciseTraining = { workout: Workout; sets: WorkoutSet[] };
export type PreviousExerciseSets = Partial<Record<TrainingUnit, PreviousExerciseTraining>>;

type WorkoutTotals = {
  completedSets: number;
  volume: number;
  timedSeconds: number;
};

export type WorkoutComparison = {
  previousWorkout: Workout;
  current: WorkoutTotals;
  previous: WorkoutTotals;
};

export function finishedSessions<T extends Pick<Workout, 'startedAt' | 'endedAt'>>(workouts: T[]) {
  return workouts.flatMap(workout => {
    if (!workout.endedAt) return [];
    const start = workoutTime(workout.startedAt);
    // A same-day end without a clock can only be placed as early as the known start.
    const end = workout.endedAt === start.day ? start : workoutTime(workout.endedAt);
    return compareWorkoutTimes(start, end) <= 0 ? [{ workout, start, end }] : [];
  });
}

export function earlierWorkouts(current: Workout, workouts: Workout[]) {
  const currentStart = workoutTime(current.startedAt);
  if (!Number.isFinite(currentStart.ms)) return [];

  const eligible = finishedSessions(workouts).filter(({ workout, end }) =>
    workout.id !== current.id && compareWorkoutTimes(end, currentStart) <= 0);
  return eligible.sort((a, b) => compareWorkoutTimes(b.start, a.start) ||
    compareWorkoutTimes(b.end, a.end) || a.workout.id.localeCompare(b.workout.id))
    .map(item => item.workout);
}

export function completedSetsByWorkout(workouts: Workout[], sets: WorkoutSet[]) {
  const byWorkout = new Map(workouts.map(workout => [workout.id, [] as WorkoutSet[]]));
  for (const set of sets) {
    // Warm-ups never serve as a reference or count toward a comparison.
    if (set.completed && !isWarmup(set) && Number.isFinite(set.reps) && set.reps > 0) byWorkout.get(set.workoutId)?.push(set);
  }
  return byWorkout;
}

/** Compare counts and load only within their original units, matching stable exercise IDs. */
export function compareExerciseWork(reference: WorkoutSet[], current: WorkoutSet[]) {
  function summarize(sets: WorkoutSet[]) {
    const rows = new Map<string, { sets: number; reps: number; seconds: number; volume: number }>();
    for (const set of sets) {
      const row = rows.get(set.exerciseId) ?? { sets: 0, reps: 0, seconds: 0, volume: 0 };
      row.sets++;
      if (set.unit === 'seconds') row.seconds += set.reps;
      else {
        row.reps += set.reps;
        row.volume += set.weight * set.reps;
      }
      rows.set(set.exerciseId, row);
    }
    return rows;
  }
  const before = summarize(reference);
  const after = summarize(current);
  const ids = new Set([...after.keys(), ...before.keys()]);
  return [...ids].map(exerciseId => ({ exerciseId, reference: before.get(exerciseId), current: after.get(exerciseId) }));
}

export function findPreviousExerciseSets(current: Workout, workouts: Workout[], sets: WorkoutSet[]) {
  const prior = earlierWorkouts(current, workouts);
  const byWorkout = completedSetsByWorkout(prior, sets);
  const byExercise = new Map<string, PreviousExerciseSets>();

  for (const workout of prior) {
    for (const set of byWorkout.get(workout.id) ?? []) {
      const unit: TrainingUnit = set.unit === 'seconds' ? 'seconds' : 'reps';
      let references = byExercise.get(set.exerciseId);
      if (!references) {
        references = {};
        byExercise.set(set.exerciseId, references);
      }
      const reference = references[unit];
      if (!reference) references[unit] = { workout, sets: [set] };
      else if (reference.workout.id === workout.id) reference.sets.push(set);
    }
  }
  for (const references of byExercise.values()) {
    for (const reference of Object.values(references)) {
      reference.sets.sort((a, b) => a.sortOrder - b.sortOrder || a.setNumber - b.setNumber || a.id.localeCompare(b.id));
    }
  }
  return byExercise;
}

/** Pairs each unfinished working set with the same-position set of the last comparable session. */
export function matchSetsToReferences(currentSets: WorkoutSet[], references: Map<string, PreviousExerciseSets>) {
  const matches = new Map<string, WorkoutSet>();
  const positions = new Map<string, number>();
  const ordered = currentSets.filter(set => !isWarmup(set))
    .sort((a, b) => a.sortOrder - b.sortOrder || a.setNumber - b.setNumber || a.id.localeCompare(b.id));

  for (const set of ordered) {
    const unit: TrainingUnit = set.unit === 'seconds' ? 'seconds' : 'reps';
    const key = `${set.exerciseId}:${unit}`;
    const position = positions.get(key) ?? 0;
    positions.set(key, position + 1);
    const previous = references.get(set.exerciseId)?.[unit]?.sets[position];
    if (!set.completed && previous &&
        Number.isFinite(previous.weight) && previous.weight >= 0 && previous.weight <= 2000 &&
        Number.isInteger(previous.reps) && previous.reps > 0 && previous.reps <= 1000) {
      matches.set(set.id, previous);
    }
  }
  return matches;
}

export function findPreviousSetMatches(current: Workout, workouts: Workout[], sets: WorkoutSet[]) {
  if (current.endedAt) return new Map<string, WorkoutSet>();
  return matchSetsToReferences(sets.filter(set => set.workoutId === current.id), findPreviousExerciseSets(current, workouts, sets));
}

function totals(sets: WorkoutSet[]): WorkoutTotals {
  return {
    completedSets: sets.length,
    volume: volumeOf(sets),
    timedSeconds: sets.reduce((sum, set) => sum + (set.unit === 'seconds' ? set.reps : 0), 0),
  };
}

export function findWorkoutComparison(current: Workout, workouts: Workout[], sets: WorkoutSet[]): WorkoutComparison | null {
  if (!current.endedAt || !current.planId) return null;
  const candidates = earlierWorkouts(current, workouts.filter(workout => workout.planId === current.planId));
  if (!candidates.length) return null;
  const byWorkout = completedSetsByWorkout([current, ...candidates], sets);
  const previousWorkout = candidates.find(workout => byWorkout.get(workout.id)?.length);
  if (!previousWorkout) return null;
  return {
    previousWorkout,
    current: totals(byWorkout.get(current.id) ?? []),
    previous: totals(byWorkout.get(previousWorkout.id) ?? []),
  };
}
