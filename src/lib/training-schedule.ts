import { workoutDayKey as workoutScheduleDay } from './training-progress';
import { completedSetCounts, isCalendarDay as isScheduleDay, type Workout, type WorkoutSet } from './types';

export { isScheduleDay, workoutScheduleDay };

export type ScheduledTraining = { day: string; planId: string };

export function parseScheduleDay(value: unknown): Date | null {
  return isScheduleDay(value) ? new Date(`${value}T12:00:00`) : null;
}

export function scheduleKey({ day, planId }: ScheduledTraining) {
  return `${day}/${planId}`;
}

export function completedScheduleWorkouts(workouts: Workout[], sets: WorkoutSet[]) {
  const completedWorkouts = completedSetCounts(sets);
  const completed = new Map<string, Workout>();
  for (const workout of workouts) {
    if (workout.planId && workout.endedAt && completedWorkouts.has(workout.id)) {
      const key = scheduleKey({ day: workoutScheduleDay(workout.startedAt), planId: workout.planId });
      const previous = completed.get(key);
      if (!previous || Date.parse(workout.startedAt) > Date.parse(previous.startedAt)) completed.set(key, workout);
    }
  }
  return completed;
}

export function completedScheduleKeys(workouts: Workout[], sets: WorkoutSet[]) {
  return new Set(completedScheduleWorkouts(workouts, sets).keys());
}

export function scheduleStatus(entry: ScheduledTraining, todayKey: string, completedKeys: ReadonlySet<string>) {
  if (entry.day > todayKey) return '已安排';
  if (completedKeys.has(scheduleKey(entry))) return '已完成';
  return entry.day < todayKey ? '已错过' : '待训练';
}
