import { withWriteTransaction } from './write-transaction';
import type { SQLiteDatabase } from 'expo-sqlite';
import { id, type Exercise } from './types';
import { templateDrafts, templatePlanId, trainingPrograms, type TrainingProgram } from './plan-templates';
import { buildProgramCalendar, type CalendarPattern } from './program-calendar';
import { localDayKey } from './training-progress';

function getProgram(programId: string) {
  const program = trainingPrograms.find(item => item.id === programId);
  if (!program) throw new Error('没有找到这个计划模板。');
  return program;
}

async function addMissingPlans(db: SQLiteDatabase, program: TrainingProgram) {
  // A restored day can use custom exercises in place of missing template defaults.
  const missing = [];
  for (const day of program.days) {
    const existing = await db.getFirstAsync('SELECT id FROM plans WHERE id = ?', templatePlanId(program.id, day.id));
    if (!existing) missing.push(day);
  }
  if (!missing.length) return 0;
  const exercises = await db.getAllAsync<Exercise>('SELECT * FROM exercises');
  const drafts = templateDrafts({ ...program, days: missing }, exercises);
  const created = Date.now();
  for (const [index, draft] of drafts.entries()) {
    await db.runAsync('INSERT INTO plans (id, name, note, createdAt) VALUES (?, ?, ?, ?)',
      draft.id, draft.name, draft.note, new Date(created - index).toISOString());
    for (const [sortOrder, item] of draft.items.entries()) {
      await db.runAsync('INSERT INTO plan_items (id, planId, exerciseId, sortOrder, sets, reps, weight, unit, restSeconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id(), draft.id, item.exerciseId, sortOrder, item.sets, item.reps, item.weight, item.unit ?? 'reps', item.restSeconds ?? 90);
    }
  }
  return drafts.length;
}

export async function importPlanTemplate(db: SQLiteDatabase, programId: string) {
  const program = getProgram(programId);
  let added = 0;
  await withWriteTransaction(db, async transaction => { added = await addMissingPlans(transaction, program); });
  return added;
}

export async function scheduleProgram(db: SQLiteDatabase, programId: string, pattern: CalendarPattern) {
  const program = getProgram(programId);
  let added = 0;
  await withWriteTransaction(db, async transaction => {
    const entries = buildProgramCalendar(program, pattern, localDayKey(new Date()));
    await addMissingPlans(transaction, program);
    for (const { day, planId } of entries) {
      const result = await transaction.runAsync(
        'INSERT INTO training_schedule (day, planId) VALUES (?, ?) ON CONFLICT(day, planId) DO NOTHING', day, planId);
      added += result.changes;
    }
  });
  return added;
}
