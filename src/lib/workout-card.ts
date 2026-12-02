import { localDayKey } from './training-progress';
import { durationLabel, isWarmup, volumeOf, type Exercise, type WeightUnit, type Workout, type WorkoutSet } from './types';
import { formatVolume } from './units';

export type WorkoutCard = {
  title: string;
  day: string;
  duration: string;
  workingSets: number;
  volume: string;
  timedSeconds: number;
  exerciseCount: number;
  rows: { name: string; sets: number; reps: number; seconds: number }[];
  omitted: number;
};

export function buildWorkoutCard(workout: Workout, sets: WorkoutSet[], exercises: Exercise[], unit: WeightUnit,
  options: { showName: boolean; showExercises: boolean }): WorkoutCard | null {
  if (!workout.endedAt) return null;
  const working = sets.filter(s => s.workoutId === workout.id && s.completed && !isWarmup(s) && s.reps > 0)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.setNumber - b.setNumber);
  if (!working.length) return null;
  const byId = new Map(exercises.map(e => [e.id, e.name]));
  const groups = new Map<string, WorkoutCard['rows'][number]>();
  let timedSeconds = 0;
  for (const set of working) {
    let row = groups.get(set.exerciseId);
    if (!row) {
      row = { name: byId.get(set.exerciseId) ?? '未知动作', sets: 0, reps: 0, seconds: 0 };
      groups.set(set.exerciseId, row);
    }
    row.sets++;
    if (set.unit === 'seconds') {
      row.seconds += set.reps;
      timedSeconds += set.reps;
    } else row.reps += set.reps;
  }
  const rows = options.showExercises ? [...groups.values()].slice(0, 5) : [];
  return {
    title: options.showName && workout.name.trim() ? workout.name.trim() : '训练回顾',
    day: localDayKey(new Date(workout.startedAt)), duration: durationLabel(workout.startedAt, workout.endedAt),
    workingSets: working.length, volume: `${formatVolume(volumeOf(working), unit)} ${unit} × 次`,
    timedSeconds, exerciseCount: groups.size, rows, omitted: options.showExercises ? groups.size - rows.length : 0,
  };
}
