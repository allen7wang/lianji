import { templatePlanId, trainingPrograms, type TrainingProgram } from './plan-templates';
import { localDayKey } from './training-progress';
import { isScheduleDay, parseScheduleDay, scheduleStatus, type ScheduledTraining } from './training-schedule';

const goalCategories = {
  '入门力量': ['新手入门', '居家训练'],
  '分化与力量': ['经典分化', '力量提升', '灵活安排'],
  '专项力量': ['专项力量'],
  '体能与活动度': ['间歇训练', '地面流动', '核心与活动度'],
  '呼吸练习': ['呼吸训练'],
} as const;
export type ProgramGoal = keyof typeof goalCategories;
export const programGoals = Object.keys(goalCategories) as ProgramGoal[];
export const gearOptions = ['徒手', '哑铃和自重', '健身房'] as const;
export type ProgramGear = typeof gearOptions[number];

export function matchingPrograms(goal: ProgramGoal, gear: ProgramGear, sport: string) {
  const categories: readonly string[] = goalCategories[goal];
  return trainingPrograms.filter(program => {
    if (!categories.includes(program.category)) return false;
    if (goal === '专项力量' && sport !== '全部项目' && program.sport !== sport) return false;
    return gear === '健身房' || program.equipment.every(item =>
      item === '无器械' || item === '自重' || item.includes('可选') || (gear === '哑铃和自重' && item === '哑铃'));
  });
}

export type CalendarPattern = { startDay: string; weeks: number; weekdays: number[] };

export function matchingSessionDays(programs: TrainingProgram[], maxSets: number) {
  return programs.flatMap(program => program.days.map(day => ({
    program, day, sets: day.exercises.reduce((total, item) => total + item.sets, 0),
  }))).filter(option => option.sets <= maxSets).sort((a, b) => a.sets - b.sets);
}

export function buildProgramCalendar(program: TrainingProgram, pattern: CalendarPattern, today: string): ScheduledTraining[] {
  const { startDay, weeks, weekdays } = pattern;
  const start = parseScheduleDay(startDay);
  if (!start || startDay < today) throw new Error('请输入今天或之后的有效日期（YYYY-MM-DD）。');
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > 8) throw new Error('请选择 1 至 8 周。');
  if (!weekdays.length || weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) throw new Error('请至少选择一个有效的训练星期。');
  const result: ScheduledTraining[] = [];
  for (let offset = 0; offset < weeks * 7; offset++) {
    const date = new Date(start);
    date.setDate(start.getDate() + offset);
    if (!weekdays.includes(date.getDay())) continue;
    const day = localDayKey(date);
    if (!isScheduleDay(day)) throw new Error('结束日期超出日历范围。');
    const templateDay = program.days[result.length % program.days.length];
    result.push({ day, planId: templatePlanId(program.id, templateDay.id) });
  }
  return result;
}

export function programAdherence(schedule: ScheduledTraining[], completed: ReadonlySet<string>, today: string) {
  const grouped = new Map<string, ScheduledTraining[]>();
  for (const entry of schedule) {
    const group = grouped.get(entry.planId);
    if (group) group.push(entry);
    else grouped.set(entry.planId, [entry]);
  }
  return trainingPrograms.flatMap(program => {
    const entries = program.days.flatMap(day => grouped.get(templatePlanId(program.id, day.id)) ?? [])
      .sort((a, b) => a.day.localeCompare(b.day) || a.planId.localeCompare(b.planId));
    if (!entries.length) return [];
    let done = 0;
    let missed = 0;
    let next: ScheduledTraining | undefined;
    let lastDone: ScheduledTraining | undefined;
    for (const entry of entries) {
      const status = scheduleStatus(entry, today, completed);
      if (status === '已完成') {
        done++;
        lastDone = entry;
      } else if (status === '已错过') {
        missed++;
      } else {
        next ??= entry;
      }
    }
    return [{ program, total: entries.length, done, missed, next, lastDone,
      firstDay: entries[0].day, lastDay: entries[entries.length - 1].day }];
  }).sort((a, b) => (a.next?.day ?? '99999').localeCompare(b.next?.day ?? '99999') || b.lastDay.localeCompare(a.lastDay));
}
