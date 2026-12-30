import { isCalendarDay, isCompletedSet, isWarmup, type Workout, type WorkoutSet } from './types';

export type ProgressMetric = 'weight' | 'reps' | 'seconds' | 'volume' | 'e1rm';

export type TrainingSession = {
  workout: Workout;
  day: string;
  completedSets: number;
  exerciseCount: number;
  volume: number;
  timedSeconds: number;
};

export type ExerciseProgressPoint = {
  workout: Workout;
  day: string;
  weight?: number;
  weightReps?: number;
  reps?: number;
  seconds?: number;
  volume?: number;
  e1rm?: number;
};

type RepRecord = { reps: number; weight: number; workout: Workout; matches: number };

export type ExerciseProgress = {
  repRecords: RepRecord[];
  exerciseId: string;
  points: ExerciseProgressPoint[];
  best: Partial<Record<ProgressMetric, ExerciseProgressPoint>>;
};

const metrics: ProgressMetric[] = ['weight', 'reps', 'seconds', 'volume', 'e1rm'];
const recordMetrics = ['weight', 'reps', 'seconds'] as const;

/** Epley estimate; only 1–12 rep sets with load are meaningful. */
export function estimateOneRepMax(weight: number, reps: number) {
  if (!Number.isFinite(weight) || weight <= 0 || !Number.isInteger(reps) || reps < 1 || reps > 12) return undefined;
  // Divide last so exact rounding midpoints such as 41.25 × 12 → 57.75 stay exact.
  return reps === 1 ? weight : weight * (30 + reps) / 30;
}

export function localDayKey(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${String(date.getFullYear()).padStart(4, '0')}-${month}-${day}`;
}

type WorkoutTime = { day: string; ms: number; timestamp?: string };

export function workoutTime(iso: string): WorkoutTime {
  // Use the local day boundary for ordering. Parsing a bare date would use midnight UTC.
  // Both branches are strings; the guard's false branch is not `never` here.
  const dateOnly: boolean = isCalendarDay(iso);
  if (dateOnly) return { day: iso, ms: Date.parse(iso + 'T00:00:00') };
  // Some engines misread long fractions (e.g. .0001000000). Parse only
  // milliseconds and keep the original digits for exact tie-breaking below.
  const date = new Date(iso.replace(/(\.\d{3})\d+/, '$1'));
  return { day: localDayKey(date), ms: date.getTime(), timestamp: iso };
}

export function workoutDayKey(iso: string) {
  return workoutTime(iso).day;
}

function compareKeys(a: string, b: string) {
  return a === b ? 0 : a < b ? -1 : 1;
}

// Date truncates at milliseconds. Keep later digits through the last nonzero
// so equivalent fractions such as .1234 and .123400 compare equal.
function subMillisecondDigits(iso = '') {
  return /\.\d{3}(\d*[1-9])/.exec(iso)?.[1] ?? '';
}

export function compareWorkoutTimes(a: WorkoutTime, b: WorkoutTime) {
  if (!Number.isFinite(a.ms) || !Number.isFinite(b.ms)) return NaN;
  // A rollback can cross midnight. Order local day boundaries and timestamps
  // by instant, using the day only to distinguish coincident boundaries.
  return a.ms - b.ms || compareKeys(a.day, b.day) ||
    compareKeys(subMillisecondDigits(a.timestamp), subMillisecondDigits(b.timestamp));
}

type SessionStart = Pick<TrainingSession, 'workout' | 'day'>;

export function compareSessionStarts(a: SessionStart, b: SessionStart) {
  return compareWorkoutTimes(workoutTime(a.workout.startedAt), workoutTime(b.workout.startedAt));
}

export function mondayOf(date: Date) {
  const monday = new Date(date);
  monday.setHours(12, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  return monday;
}

export function plusDays(date: Date, days: number) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 12);
}

export type WeeklyTrainingActivity = {
  start: Date;
  count: number;
  days: { date: Date; key: string; trained: boolean; today: boolean }[];
};

export function buildWeeklyTrainingActivity(sessions: Pick<TrainingSession, 'day' | 'completedSets'>[], today: Date): WeeklyTrainingActivity[] {
  const todayKey = localDayKey(today);
  const trainedDays = new Set(sessions.filter(session => session.completedSets > 0 && session.day <= todayKey).map(session => session.day));
  const monday = mondayOf(today);

  return Array.from({ length: 4 }, (_, weekIndex) => {
    const start = new Date(monday);
    start.setDate(start.getDate() - weekIndex * 7);
    const days = Array.from({ length: 7 }, (_, dayIndex) => {
      const date = new Date(start);
      date.setDate(date.getDate() + dayIndex);
      const key = localDayKey(date);
      return { date, key, trained: trainedDays.has(key), today: key === todayKey };
    });
    return { start, count: days.filter(day => day.trained).length, days };
  });
}

export function buildTrainingProgress(workouts: Workout[], sets: WorkoutSet[]) {
  const finished = workouts.filter(workout => workout.endedAt)
    .map(workout => ({ workout, day: workoutDayKey(workout.startedAt) }))
    .sort((a, b) => compareSessionStarts(b, a));
  const completedByWorkout = new Map(finished.map(({ workout }) => [workout.id, [] as WorkoutSet[]]));
  for (const set of sets) {
    if (isCompletedSet(set)) completedByWorkout.get(set.workoutId)?.push(set);
  }

  const byExercise = new Map<string, ExerciseProgress>();
  const repRecords = new Map<string, Map<number, RepRecord>>();
  const sessions: TrainingSession[] = finished.map(({ workout, day }) => {
    const completed = completedByWorkout.get(workout.id) ?? [];
    const points = new Map<string, ExerciseProgressPoint>();
    let volume = 0;
    let timedSeconds = 0;

    for (const set of completed) {
      // Warm-ups mark the day as trained but never count toward records or volume.
      if (isWarmup(set)) continue;
      let point = points.get(set.exerciseId);
      if (!point) {
        point = { workout, day };
        points.set(set.exerciseId, point);
      }
      if (set.unit === 'seconds') {
        timedSeconds += set.reps;
        point.seconds = Math.max(point.seconds ?? 0, set.reps);
        continue;
      }
      point.reps = Math.max(point.reps ?? 0, set.reps);
      if (set.weight > 0) {
        if (Number.isInteger(set.reps)) {
          let byReps = repRecords.get(set.exerciseId);
          if (!byReps) {
            byReps = new Map();
            repRecords.set(set.exerciseId, byReps);
          }
          const record = byReps.get(set.reps);
          if (!record || set.weight > record.weight) {
            byReps.set(set.reps, { reps: set.reps, weight: set.weight, workout, matches: 1 });
          } else if (set.weight === record.weight) {
            // Sessions are newest first, so keep the existing source for a tie.
            record.matches++;
          }
        }
        const setVolume = set.weight * set.reps;
        volume += setVolume;
        point.volume = (point.volume ?? 0) + setVolume;
        const e1rm = estimateOneRepMax(set.weight, set.reps);
        if (e1rm !== undefined && e1rm > (point.e1rm ?? 0)) point.e1rm = e1rm;
        if (set.weight > (point.weight ?? 0) ||
            (set.weight === point.weight && set.reps > (point.weightReps ?? 0))) {
          point.weight = set.weight;
          point.weightReps = set.reps;
        }
      }
    }

    for (const [exerciseId, point] of points) {
      if (!point.reps && !point.seconds) continue;
      let progress = byExercise.get(exerciseId);
      if (!progress) {
        progress = { exerciseId, points: [], best: {}, repRecords: [] };
        byExercise.set(exerciseId, progress);
      }
      progress.points.push(point);
      for (const metric of metrics) {
        const best = progress.best[metric];
        const value = point[metric] ?? 0;
        if (value > (best?.[metric] ?? 0) ||
            (metric === 'weight' && value > 0 && value === best?.weight &&
             (point.weightReps ?? 0) > (best.weightReps ?? 0))) {
          progress.best[metric] = point;
        }
      }
    }

    return { workout, day, completedSets: completed.length, exerciseCount: points.size, volume, timedSeconds };
  });
  for (const [exerciseId, byReps] of repRecords) {
    const progress = byExercise.get(exerciseId);
    if (progress) progress.repRecords = [...byReps.values()].sort((a, b) => a.reps - b.reps);
  }
  return { sessions, byExercise };
}

export function workoutMilestones(workout: Workout, byExercise: Map<string, ExerciseProgress>) {
  const milestones: { exerciseId: string; metric: typeof recordMetrics[number]; value: number; previous: number }[] = [];
  if (!workout.endedAt) return milestones;
  const ended = workoutTime(workout.endedAt);

  for (const { exerciseId, points } of byExercise.values()) {
    const current = points.find(point => point.workout.id === workout.id);
    if (!current) continue;
    const earlier = points.filter(({ workout }) =>
      workout.endedAt && compareWorkoutTimes(workoutTime(workout.endedAt), ended) < 0);
    for (const metric of recordMetrics) {
      const value = current[metric] ?? 0;
      const previous = earlier.reduce((best, point) => Math.max(best, point[metric] ?? 0), 0);
      if (value > previous) milestones.push({ exerciseId, metric, value, previous });
    }
  }
  return milestones;
}
