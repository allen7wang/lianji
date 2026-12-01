import { withWriteTransaction } from './write-transaction';
import type { SQLiteDatabase } from 'expo-sqlite';
import { id, type Exercise } from './types';
import { templateDrafts, trainingPrograms, type TrainingProgram } from './plan-templates';
import { buildProgramCalendar, type CalendarPattern } from './program-calendar';
import { localDayKey } from './training-progress';

function getProgram(programId: string) {
  const program = trainingPrograms.find(item => item.id === programId);
  if (!program) throw new Error('没有找到这个计划模板。');
  return program;
}

async function addMissingPlans(db: SQLiteDatabase, program: TrainingProgram) {
  const exercises = await db.getAllAsync<Exercise>('SELECT * FROM exercises');
  const drafts = templateDrafts(program, exercises);
  const created = Date.now();
  let added = 0;
  for (const [index, draft] of drafts.entries()) {
    const existing = await db.getFirstAsync('SELECT id FROM plans WHERE id = ?', draft.id);
    if (existing) continue;
    await db.runAsync('INSERT INTO plans (id, name, note, createdAt) VALUES (?, ?, ?, ?)',
      draft.id, draft.name, draft.note, new Date(created - index).toISOString());
    for (const [sortOrder, item] of draft.items.entries()) {
      await db.runAsync('INSERT INTO plan_items (id, planId, exerciseId, sortOrder, sets, reps, weight, unit, restSeconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id(), draft.id, item.exerciseId, sortOrder, item.sets, item.reps, item.weight, item.unit ?? 'reps', item.restSeconds ?? 90);
    }
    added++;
  }
  return added;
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
