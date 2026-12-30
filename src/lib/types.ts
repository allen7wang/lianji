export type Exercise = {
  id: string;
  name: string;
  muscle: string;
  equipment: string;
  isCustom: number;
};

export type TrainingUnit = 'reps' | 'seconds';
export type SetKind = 'working' | 'warmup';
export type WeightUnit = 'kg' | 'lb';
export const targetLabel = (value: number, unit?: TrainingUnit) => `${value} ${unit === 'seconds' ? '秒' : '次'}`;

export type Plan = {
  id: string;
  name: string;
  note: string;
  createdAt: string;
};

export type PlanItem = {
  id: string;
  planId: string;
  exerciseId: string;
  sortOrder: number;
  sets: number;
  reps: number;
  weight: number;
  unit?: TrainingUnit;
  restSeconds?: number;
};

export type Workout = {
  id: string;
  planId: string | null;
  name: string;
  startedAt: string;
  endedAt: string | null;
  note: string;
};

export type WorkoutSet = {
  id: string;
  workoutId: string;
  exerciseId: string;
  sortOrder: number;
  setNumber: number;
  weight: number;
  reps: number;
  /** Planned reps when the set was created, independent of later edits to reps or the plan. */
  targetReps?: number | null;
  completed: number;
  unit?: TrainingUnit;
  restSeconds?: number;
  kind?: SetKind;
  rpe?: number | null;
};

export type BodyEntry = {
  id: string;
  recordedAt: string;
  weight: number;
  bodyFat: number | null;
};

export type FoodEntry = {
  id: string;
  loggedAt: string;
  meal: string;
  name: string;
  portion: string;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
};

/** Synced with backups. Goals use 0 for "not set". */
export type Preferences = {
  weightUnit: WeightUnit;
  calorieGoal: number;
  proteinGoal: number;
};

/** Device-only switches, never exported. */
export type DeviceSettings = {
  restNotifications: boolean;
  keepAwake: boolean;
  haptics: boolean;
  healthSync: boolean;
};

export const defaultPreferences: Preferences = { weightUnit: 'kg', calorieGoal: 0, proteinGoal: 0 };
export const defaultDeviceSettings: DeviceSettings = { restNotifications: false, keepAwake: true, haptics: true, healthSync: false };

export type PlanDraftItem = Pick<PlanItem, 'exerciseId' | 'sets' | 'reps' | 'weight' | 'unit' | 'restSeconds'>;

export const id = () => `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

export const isWarmup = (set: Pick<WorkoutSet, 'kind'>) => set.kind === 'warmup';

// Older backups can have a checked row with zero reps or seconds.
export const isCompletedSet = (set: WorkoutSet) => !!set.completed && Number.isFinite(set.reps) && set.reps > 0;

export function completedSetCounts(sets: WorkoutSet[]) {
  const counts = new Map<string, number>();
  for (const set of sets) {
    if (isCompletedSet(set)) counts.set(set.workoutId, (counts.get(set.workoutId) ?? 0) + 1);
  }
  return counts;
}

export const rpeOptions = [5, 5.5, 6, 6.5, 7, 7.5, 8, 8.5, 9, 9.5, 10];
export const isRpe = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 5 && value <= 10 && Number.isInteger(value * 2);

/** Completed working sets only; warm-ups and timed sets never add volume. */
export const volumeOf = (sets: WorkoutSet[]) =>
  sets.reduce((sum, set) => sum + (set.completed && set.unit !== 'seconds' && !isWarmup(set) ? set.weight * set.reps : 0), 0);

export function isCalendarDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// Local noon is only for displaying the date. A day-only backup has no recorded time.
export const calendarDate = (iso: string) => new Date(isCalendarDay(iso) ? iso + 'T12:00:00' : iso);

export const dateLabel = (iso: string, now = new Date()) => {
  const date = calendarDate(iso);
  const label = `${date.getMonth() + 1}月${date.getDate()}日`;
  return date.getFullYear() === now.getFullYear() ? label : `${date.getFullYear()}年${label}`;
};

export const workoutTimeLabel = (iso: string) => {
  if (isCalendarDay(iso)) return '';
  const start = new Date(iso);
  return [start.getHours(), start.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
};

export const workoutStartLabel = (iso: string) => {
  const day = dateLabel(iso);
  const time = workoutTimeLabel(iso);
  return time ? `${day} ${time}` : day;
};

export const durationLabel = (start: string, end: string | null) => {
  const minutes = Math.max(1, Math.round((new Date(end ?? Date.now()).getTime() - new Date(start).getTime()) / 60000));
  return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
};

export const clockLabel = (totalSeconds: number) => {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const rest = `${String(Math.floor((seconds % 3600) / 60)).padStart(hours ? 2 : 1, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  return hours ? `${hours}:${rest}` : rest;
};
