import type { TrainingSession } from './training-progress';
import { isCompletedSet, type Exercise, type WorkoutSet } from './types';

const normalize = (text: string) => text.normalize('NFKC').toLowerCase();

/** Index completed exercise names once per data change, not on every keystroke. */
export function historyExerciseIndex(sets: WorkoutSet[], exercises: Exercise[]) {
  const names = new Map(exercises.map(exercise => [exercise.id, normalize(exercise.name)]));
  const index = new Map<string, Set<string>>();
  for (const set of sets) {
    if (!isCompletedSet(set)) continue;
    const name = names.get(set.exerciseId);
    if (!name) continue;
    let workoutNames = index.get(set.workoutId);
    if (!workoutNames) {
      workoutNames = new Set();
      index.set(set.workoutId, workoutNames);
    }
    workoutNames.add(name);
  }
  return index;
}

/** Filter already date-scoped sessions; do not change calendar totals or order. */
export function filterHistorySessions(sessions: TrainingSession[], query: string, index: Map<string, Set<string>>) {
  const terms = normalize(query).trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return sessions;
  return sessions.filter(({ workout }) => {
    const fields = [normalize(workout.name), normalize(workout.note), ...(index.get(workout.id) ?? [])];
    return terms.every(term => fields.some(field => field.includes(term)));
  });
}
