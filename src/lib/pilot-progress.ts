import { isScheduleDay } from './training-schedule';
import { localDayKey, plusDays } from './training-progress';
import type { trainingReview } from './training-review';

// The organizer's start date stays local. Reuse exactly the calendar's valid sessions.
export function pilotProgress(first: ReturnType<typeof trainingReview>, joined: string, today: Date, imported: boolean) {
  const day = localDayKey(today);
  if (!isScheduleDay(joined) || joined > day) return null;
  const schema = 'trail.pilot.progress.v1' as const;
  if (imported || (first && first.from < joined)) return { schema, cohort: 'history' as const };
  if (!first) return { schema, cohort: 'notStarted' as const };
  const complete = day >= localDayKey(plusDays(new Date(first.from + 'T12:00:00'), 7));
  return {
    schema, cohort: 'new' as const,
    secondSession: complete ? first.weeks[0].sessions >= 2 : null,
    secondDay: complete ? first.weeks[0].activeDays >= 2 : null,
    week4Return: first.fourthWeek,
  };
}
