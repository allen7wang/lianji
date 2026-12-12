import { localDayKey, plusDays } from './training-progress';
import { completedScheduleKeys, scheduleKey, scheduleStatus, type ScheduledTraining } from './training-schedule';
import { isWarmup, type Workout, type WorkoutSet } from './types';

export type ReviewPeriod = 'first' | 'recent';
export type ReviewCard = {
  kind: 'review';
  title: string;
  days: number;
  sessions: number;
  sets: number;
  weeks: { activeDays: number; sets: number; observed: number }[];
};

type Session = Pick<Workout, 'id' | 'name' | 'startedAt'> & { sets: number };
type Counts = { sessions: number; sets: number; entries: Session[] };
const empty = (): Counts => ({ sessions: 0, sets: 0, entries: [] });

// Calendar arithmetic stays local across clock changes. Include one session only once.
export function trainingReview(workouts: Workout[], sets: WorkoutSet[], today: Date, period: ReviewPeriod) {
  const working = new Map<string, number>();
  for (const set of sets) {
    if (set.completed && set.reps > 0 && !isWarmup(set)) {
      working.set(set.workoutId, (working.get(set.workoutId) ?? 0) + 1);
    }
  }
  const current = localDayKey(today);
  const records = new Map<string, Counts>();
  let first = '';
  for (const w of workouts) {
    const n = working.get(w.id);
    if (!n || !w.endedAt || !Number.isFinite(Date.parse(w.startedAt)) || !(Date.parse(w.endedAt) >= Date.parse(w.startedAt))) continue;
    const date = localDayKey(new Date(w.startedAt));
    if (date > current || localDayKey(new Date(w.endedAt)) > current) continue;
    working.delete(w.id);
    const record = records.get(date) ?? empty();
    record.entries.push({ id: w.id, name: w.name, startedAt: w.startedAt, sets: n });
    record.sessions++;
    record.sets += n;
    records.set(date, record);
    if (!first || first > date) first = date;
  }
  if (!first) return null;
  for (const row of records.values()) row.entries.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  const firstDate = new Date(first + 'T12:00:00');
  const start = period === 'first' ? firstDate : plusDays(today, -27);
  function windowAt(anchor: Date) {
    const weeks = Array.from({ length: 4 }, (_, w) => {
      const days = Array.from({ length: 7 }, (_, d) => {
        const date = localDayKey(plusDays(anchor, 7 * w + d));
        return { date, observed: date >= first && date <= current, ...(records.get(date) ?? empty()) };
      });
      return {
        days,
        activeDays: days.filter(day => day.sessions > 0).length,
        observed: days.filter(day => day.observed).length,
        sessions: days.reduce((sum, day) => sum + day.sessions, 0),
        sets: days.reduce((sum, day) => sum + day.sets, 0),
      };
    });
    return {
      weeks, from: weeks[0].days[0].date, to: weeks[3].days[6].date,
      activeDays: weeks.reduce((sum, w) => sum + w.activeDays, 0),
      sessions: weeks.reduce((sum, w) => sum + w.sessions, 0),
      sets: weeks.reduce((sum, w) => sum + w.sets, 0),
    };
  }
  const range = windowAt(start);
  // An empty previous window without 56 days of history is not a measured zero.
  const previous = period === 'recent' && first <= localDayKey(plusDays(start, -28))
    ? windowAt(plusDays(start, -28)) : null;
  const mature = current >= localDayKey(plusDays(firstDate, 28));
  const fourthWeek = period === 'first' && mature ? range.weeks[3].activeDays > 0 : null;
  const card: ReviewCard = {
    kind: 'review', title: period === 'first' ? '首练后的四周' : '最近四周',
    days: range.activeDays, sets: range.sets, sessions: range.sessions,
    weeks: range.weeks.map(({ activeDays, sets, observed }) => ({ activeDays, sets, observed })),
  };
  return { ...range, previous, fourthWeek, card };
}

export const surveyChoices = ['愿意买断', '还要考虑', '暂不购买'] as const;
export const surveyBenefits = ['四周对照', '成果卡分享', '都不需要'] as const;
export function offerPrice(value: unknown) { return value === '98' ? 98 : 68; }

export function surveyResponse(price: number, choice: typeof surveyChoices[number], benefit: typeof surveyBenefits[number],
  summary?: ReturnType<typeof trainingReview>) {
  if ((price !== 68 && price !== 98) || !surveyChoices.includes(choice) || !surveyBenefits.includes(benefit)) {
    throw new Error('请重新选择反馈项。');
  }
  return {
    schema: 'trail.pro.survey.v1', offerCNY: price, choice, benefit,
    ...(summary?.card && summary.card.kind === 'review' ? {
      firstFourWeeks: { activeDays: summary.weeks.map(w => w.observed ? w.activeDays : null), week4Return: summary.fourthWeek },
    } : {}),
  };
}

type Review = NonNullable<ReturnType<typeof trainingReview>>;

// Use the calendar's completion rules, independently from the formal-set grid.
export function reviewSchedule(report: Review, schedule: ScheduledTraining[], workouts: Workout[], sets: WorkoutSet[], today: Date) {
  const current = localDayKey(today);
  const done = completedScheduleKeys(workouts, sets);
  const unique = new Map(schedule.filter(e => e.day >= report.from && e.day <= report.to).map(e => [scheduleKey(e), e]));
  const items = Array.from(unique.values(), e => ({ ...e, status: scheduleStatus(e, current, done) }))
    .sort((a, b) => a.day.localeCompare(b.day));
  return {
    items,
    missed: items.filter(e => e.status === '已错过').length,
    completed: items.filter(e => e.status === '已完成').length,
    upcoming: items.filter(e => e.status === '待训练' || e.status === '已安排').length,
  };
}

// Export only fixed labels, generated dates and counts. Never include free text or IDs.
export function reviewCsv(report: Review) {
  const rows = report.weeks.flatMap(week => week.days.map(day => [
    day.date, day.observed ? '已观察' : '观察期外', day.observed ? day.sessions : '', day.observed ? day.sets : '',
  ].join(',')));
  return '\uFEFF日期,状态,训练场次,正式组数\r\n' + rows.join('\r\n') + '\r\n';
}
