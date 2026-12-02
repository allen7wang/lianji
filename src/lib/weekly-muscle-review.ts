import { localDayKey, mondayOf, plusDays, type TrainingSession } from './training-progress';
import { isWarmup, type Exercise, type Workout, type WorkoutSet } from './types';

type ExerciseWork = { name: string; sets: number; reps: number; volume: number; seconds: number };
type Source = { workout: Workout; exercises: Map<string, ExerciseWork> };
type MusclePeriod = { count: number; sources: Map<string, Source> };
export type MuscleRow = { muscle: string; current: MusclePeriod; previous: MusclePeriod };

export function buildMuscleReview(sessions: TrainingSession[], sets: WorkoutSet[], exercises: Exercise[], anchor: Date, today: Date) {
  const monday = mondayOf(anchor > today ? today : anchor);
  const start = localDayKey(monday);
  const sunday = plusDays(monday, 6);
  const last = localDayKey(sunday) < localDayKey(today) ? sunday : today;
  const end = localDayKey(last);
  const previousStart = localDayKey(plusDays(monday, -7));
  const previousEnd = localDayKey(plusDays(last, -7));
  const periods = new Map<string, { workout: Workout; period: 'current' | 'previous' }>();
  let hasEarlier = false;
  for (const { workout, day } of sessions) {
    if (day < start) hasEarlier = true;
    if (day >= start && day <= end) periods.set(workout.id, { workout, period: 'current' });
    else if (day >= previousStart && day <= previousEnd) periods.set(workout.id, { workout, period: 'previous' });
  }

  const catalog = new Map(exercises.map(exercise => [exercise.id, exercise]));
  const groups = new Map<string, MuscleRow>();
  const counts = { current: 0, previous: 0 };
  for (const set of sets) {
    const session = periods.get(set.workoutId);
    if (!session || !set.completed || isWarmup(set) || !Number.isFinite(set.reps) || set.reps <= 0) continue;
    const exercise = catalog.get(set.exerciseId);
    const muscle = exercise?.muscle.trim() || '未分类';
    let group = groups.get(muscle);
    if (!group) {
      group = { muscle, current: { count: 0, sources: new Map() }, previous: { count: 0, sources: new Map() } };
      groups.set(muscle, group);
    }
    const part = group[session.period];
    counts[session.period]++;
    part.count++;
    let source = part.sources.get(set.workoutId);
    if (!source) {
      source = { workout: session.workout, exercises: new Map() };
      part.sources.set(set.workoutId, source);
    }
    let work = source.exercises.get(set.exerciseId);
    if (!work) {
      work = { name: exercise?.name ?? '未知动作', sets: 0, reps: 0, volume: 0, seconds: 0 };
      source.exercises.set(set.exerciseId, work);
    }
    work.sets++;
    if (set.unit === 'seconds') work.seconds += set.reps;
    else {
      work.reps += set.reps;
      if (Number.isFinite(set.weight) && set.weight > 0) work.volume += set.weight * set.reps;
    }
  }
  const rows = [...groups.values()].sort((a, b) => b.current.count - a.current.count ||
    b.previous.count - a.previous.count || a.muscle.localeCompare(b.muscle, 'zh-CN'));
  return { monday, start, end, previousStart, previousEnd, hasEarlier, counts, rows };
}
