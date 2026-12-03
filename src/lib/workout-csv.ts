import { localDayKey } from './training-progress';
import { isScheduleDay } from './training-schedule';
import { isWarmup, type Exercise, type Workout, type WorkoutSet } from './types';

export function workoutExport(workouts: Workout[], sets: WorkoutSet[], exercises: Exercise[], start: string, end: string, warmups: boolean) {
  const error = !isScheduleDay(start) || !isScheduleDay(end) ? '请输入有效日期，格式为 YYYY-MM-DD。'
    : start > end ? '开始日期须早于或等于结束日期。' : '';
  const catalog = new Map(exercises.map(exercise => [exercise.id, exercise.name]));
  const sessions = new Map<string, { workout: Workout; day: string; sets: WorkoutSet[] }>();
  if (!error) {
    for (const workout of workouts) {
      const day = localDayKey(new Date(workout.startedAt));
      if (workout.endedAt && day >= start && day <= end) sessions.set(workout.id, { workout, day, sets: [] });
    }
    for (const set of sets) {
      if (set.completed && (warmups || !isWarmup(set))) sessions.get(set.workoutId)?.sets.push(set);
    }
  }
  const included = [...sessions.values()].filter(session => session.sets.length)
    .sort((a, b) => Date.parse(a.workout.startedAt) - Date.parse(b.workout.startedAt) || a.workout.id.localeCompare(b.workout.id));
  const rows = included.flatMap(({ workout, day, sets }, index) => {
    const date = new Date(workout.startedAt);
    const time = [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
    return sets.sort((a, b) => a.sortOrder - b.sortOrder || a.setNumber - b.setNumber || a.id.localeCompare(b.id)).map(set =>
      ({ session: index + 1, day, time, workout: workout.name, exercise: catalog.get(set.exerciseId) ?? '未知动作',
        group: set.setNumber, kind: isWarmup(set) ? '热身组' : '正式组', kg: set.weight,
        reps: set.unit === 'seconds' ? '' : set.reps, seconds: set.unit === 'seconds' ? set.reps : '', rpe: set.rpe ?? '' }));
  });
  return { rows, sessions: included.length, error };
}

function csvCell(value: number | string) {
  if (typeof value === 'number') return String(value);
  // Keep names literal when a spreadsheet opens the file.
  const literal = /^[\s\uFEFF]*[=+@\-＝＋＠－]/u.test(value) || /^[\t\r\n]/.test(value) ? "'" + value : value;
  return '"' + literal.replace(/"/g, '""') + '"';
}

export function trainingCsv(rows: ReturnType<typeof workoutExport>['rows']) {
  const header = ['场次', '日期', '开始时间', '训练名称', '动作', '原组序', '组别', '重量(kg)', '次数', '秒数', 'RPE'];
  const lines = rows.map(row => [row.session, row.day, row.time, row.workout, row.exercise,
    row.group, row.kind, row.kg, row.reps, row.seconds, row.rpe]);
  return '\uFEFF' + [header, ...lines].map(line => line.map(csvCell).join(',')).join('\r\n') + '\r\n';
}
