import { nutritionTotals } from './nutrition';
import { localDayKey, mondayOf, plusDays } from './training-progress';
import type { FoodEntry, Preferences } from './types';

export function nutritionWeek(entries: FoodEntry[], anchor: Date, today: Date, goals: Preferences) {
  const start = mondayOf(anchor);
  const startKey = localDayKey(start);
  const todayKey = localDayKey(today);
  const days = Array.from({ length: 7 }, (_, index) => {
    const key = localDayKey(plusDays(start, index));
    return { key, future: key > todayKey, entries: [] as FoodEntry[] };
  });
  const byDay = new Map(days.map(day => [day.key, day]));
  let hasEarlier = false;
  for (const entry of entries) {
    const key = localDayKey(new Date(entry.loggedAt));
    if (key < startKey) hasEarlier = true;
    const day = byDay.get(key);
    if (day && !day.future) day.entries.push(entry);
  }
  const rows = days.map(day => ({ ...day, totals: nutritionTotals(day.entries) }));
  const logged = rows.filter(row => row.entries.length > 0);
  function summary(metric: 'calories' | 'protein', goal: number) {
    const total = logged.reduce((sum, row) => sum + row.totals[metric], 0);
    const above = logged.filter(row => row.totals[metric] > goal).length;
    const equal = logged.filter(row => row.totals[metric] === goal).length;
    return {
      mean: logged.length ? Math.round(total / logged.length * 10) / 10 : null,
      comparison: goal > 0 ? { above, equal, below: logged.length - above - equal } : null,
    };
  }
  return { rows, hasEarlier, logged: logged.length, elapsed: rows.filter(day => !day.future).length,
    calories: summary('calories', goals.calorieGoal), protein: summary('protein', goals.proteinGoal) };
}
