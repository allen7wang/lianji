import { createContext, createRef, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useSQLiteContext, type SQLiteDatabase } from 'expo-sqlite';
import { exportBackup, importBackup, latestSnapshot, mergeBackup, undoLastImport, type BackupFile, type MergeSummary, type RestoreMode, type RestoreOptions, type SnapshotInfo } from './backup';
import { fillExerciseLibrary, insertScheduledTraining, moveScheduledTraining, readDeviceSettings, readFavoritePlanIds, readPreferences, readTrainingSchedule, readWeeklyGoal, removeScheduledTraining, writeDeviceSettings, writePlanFavorite, writePreferences, writeWeeklyGoal } from './database';
import { saveHealthBodyEntry, saveHealthWorkout } from './health';
import type { CalendarPattern } from './program-calendar';
import { applyPlanLoad, type LoadReview } from './plan-load-review';
import { importPlanTemplate, scheduleProgram } from './import-plan-template';
import type { FoodTemplate } from './nutrition';
import { copyMeal } from './meal-copy';
import type { ScheduledTraining } from './training-schedule';
import { withWriteTransaction } from './write-transaction';
import { accountRead, accountWrite, isAccountEdition } from './identity-account';
import { addWorkoutExercise, appendWorkoutSet, applyWorkoutWeight, deleteWorkoutSet, editFinishedWorkout, finishActiveWorkout, moveWorkoutExercise, readActiveWorkout, removeWorkout, repeatWorkoutFromHistory, replaceWorkoutExercise, reusePreviousWorkoutSet, setWorkoutSetKind, startSingleSession, startWorkoutFromPlan, updateWorkoutSet, type FinishedWorkoutEdit, type SetPatch, type WorkoutNoteSource } from './workout-storage';
import { defaultDeviceSettings, defaultPreferences, id, volumeOf, type BodyEntry, type DeviceSettings, type Exercise, type FoodEntry, type Plan, type PlanDraftItem, type PlanItem, type Preferences, type SetKind, type Workout, type WorkoutSet } from './types';

export { UnconfirmedWorkoutFinishError } from './workout-storage';

export type LibraryState = {
  ready: boolean;
  exercises: Exercise[];
  plans: Plan[];
  planItems: PlanItem[];
  favoritePlanIds: string[];
  schedule: ScheduledTraining[];
  weeklyGoal: number;
  preferences: Preferences;
  deviceSettings: DeviceSettings;
  snapshot: SnapshotInfo | null;
};

/** Finished workouts (newest first) and their sets. Changes only when history changes. */
export type HistoryState = { workouts: Workout[]; sets: WorkoutSet[]; missingWorkoutId?: string };

/** The unfinished workout, if any. `pending` names the structural change in progress. */
export type ActiveState = { workout: Workout | null; sets: WorkoutSet[]; pending: string | null; noteSaveFailed?: boolean };
type PendingDiscard = { workoutId: string; result: Promise<void> };
type NoteEdit = { workoutId: string; note: string };

export type WellnessState = { bodyEntries: BodyEntry[]; foodEntries: FoodEntry[] };

export type Actions = {
  setWeeklyGoal: (days: number) => Promise<void>;
  setPreferences: (patch: Partial<Preferences>) => Promise<void>;
  setDeviceSettings: (patch: Partial<DeviceSettings>) => Promise<void>;
  schedulePlan: (day: string, planId: string) => Promise<void>;
  unschedulePlan: (day: string, planId: string) => Promise<void>;
  moveSchedule: (entry: ScheduledTraining, target: string) => Promise<void>;
  setPlanFavorite: (planId: string, favorite: boolean) => Promise<void>;
  scheduleProgram: (programId: string, pattern: CalendarPattern) => Promise<number>;
  addProgramTemplate: (programId: string) => Promise<number>;
  savePlan: (name: string, note: string, items: PlanDraftItem[], planId?: string) => Promise<string>;
  applyPlanLoad: (workoutId: string, review: LoadReview) => Promise<void>;
  deletePlan: (planId: string) => Promise<void>;
  addExercise: (name: string, muscle: string, equipment: string) => Promise<string>;

  startWorkout: (planId?: string) => Promise<string>;
  startSingleSession: (programId: string, dayId: string) => Promise<void>;
  repeatWorkout: (workoutId: string) => Promise<string | null>;
  discardWorkout: (workoutId: string, onCommitted?: (workoutId: string) => void) => Promise<void>;
  addWorkoutExercise: (workoutId: string, exerciseId: string) => Promise<void>;
  replaceWorkoutExercise: (workoutId: string, exerciseId: string, replacementId: string, expectedSetIds?: string[]) => Promise<void>;
  moveWorkoutExercise: (workoutId: string, exerciseId: string, direction: -1 | 1, expectedExerciseIds: string[]) => Promise<void>;
  addSet: (workoutId: string, exerciseId: string, kind?: SetKind) => Promise<void>;
  updateSet: (setId: string, patch: SetPatch, workoutId: string) => Promise<void>;
  setSetKind: (setId: string, kind: SetKind, workoutId: string) => Promise<void>;
  deleteSet: (setId: string, workoutId: string) => Promise<void>;
  reusePreviousSet: (setId: string, sourceSetId: string, workoutId: string) => Promise<{ weight: number; reps: number }>;
  applyWeight: (workoutId: string, exerciseId: string, weight: number) => Promise<number>;
  updateWorkoutNote: (workoutId: string, note: string) => Promise<boolean>;
  finishWorkout: (workoutId: string, note: WorkoutNoteSource, preview: readonly WorkoutSet[], onCommitted?: (workoutId: string) => void) => Promise<{ savedNote: string | undefined; refreshFailed: boolean }>;

  editFinishedWorkout: (workoutId: string, edit: FinishedWorkoutEdit) => Promise<void>;
  deleteWorkout: (workoutId: string) => Promise<void>;

  addBodyEntry: (weight: number, bodyFat: number | null) => Promise<void>;
  deleteBodyEntry: (entryId: string) => Promise<void>;
  addFoodEntry: (entry: Omit<FoodEntry, 'id' | 'loggedAt'>) => Promise<void>;
  relogFood: (food: FoodTemplate, meal: string) => Promise<void>;
  copyMeal: (source: FoodEntry[], factor: number, meal: string, batchId: string) => Promise<void>;
  deleteFoodEntry: (entryId: string) => Promise<void>;

  exportBackupData: () => Promise<BackupFile>;
  restoreBackup: (backup: BackupFile, mode: RestoreMode) => Promise<MergeSummary | null>;
  undoLastImport: () => Promise<void>;
};

const initialLibrary: LibraryState = {
  ready: false, exercises: [], plans: [], planItems: [], favoritePlanIds: [], schedule: [], weeklyGoal: 0,
  preferences: defaultPreferences, deviceSettings: defaultDeviceSettings, snapshot: null,
};

const LibraryContext = createContext<LibraryState | null>(null);
const HistoryContext = createContext<HistoryState | null>(null);
const ActiveContext = createContext<(ActiveState & {
  committedSets: WorkoutSet[];
  pendingDiscard: RefObject<PendingDiscard | null>;
  noteInputRef: RefObject<string | null>;
}) | null>(null);
const WellnessContext = createContext<WellnessState | null>(null);
const ActionsContext = createContext<Actions | null>(null);

async function readLibrary(db: SQLiteDatabase): Promise<Omit<LibraryState, 'ready'>> {
  const [exercises, plans, planItems, favoritePlanIds, schedule, weeklyGoal, preferences, deviceSettings, snapshot] = await Promise.all([
    db.getAllAsync<Exercise>('SELECT * FROM exercises ORDER BY isCustom, name'),
    db.getAllAsync<Plan>('SELECT * FROM plans ORDER BY createdAt DESC'),
    db.getAllAsync<PlanItem>('SELECT * FROM plan_items ORDER BY sortOrder'),
    readFavoritePlanIds(db),
    readTrainingSchedule(db),
    readWeeklyGoal(db),
    readPreferences(db),
    readDeviceSettings(db),
    latestSnapshot(db),
  ]);
  return { exercises, plans, planItems, favoritePlanIds, schedule, weeklyGoal, preferences, deviceSettings, snapshot };
}

async function readHistory(db: SQLiteDatabase): Promise<HistoryState> {
  const [workouts, sets] = await Promise.all([
    db.getAllAsync<Workout>('SELECT * FROM workouts WHERE endedAt IS NOT NULL ORDER BY startedAt DESC'),
    db.getAllAsync<WorkoutSet>(`SELECT workout_sets.* FROM workout_sets JOIN workouts ON workouts.id = workout_sets.workoutId
      WHERE workouts.endedAt IS NOT NULL ORDER BY workout_sets.sortOrder, workout_sets.setNumber, workout_sets.id`),
  ]);
  return { workouts, sets };
}

async function readActive(db: SQLiteDatabase): Promise<Omit<ActiveState, 'pending'>> {
  const workout = await readActiveWorkout(db);
  const sets = workout ? await db.getAllAsync<WorkoutSet>('SELECT * FROM workout_sets WHERE workoutId = ? ORDER BY sortOrder, setNumber, id', workout.id) : [];
  return { workout, sets };
}

async function readWellness(db: SQLiteDatabase): Promise<WellnessState> {
  const [bodyEntries, foodEntries] = await Promise.all([
    db.getAllAsync<BodyEntry>('SELECT * FROM body_entries ORDER BY recordedAt DESC'),
    db.getAllAsync<FoodEntry>('SELECT * FROM food_entries ORDER BY loggedAt DESC'),
  ]);
  return { bodyEntries, foodEntries };
}

async function loadAll(db: SQLiteDatabase) {
  // Complete the app library before the first read, inside the restore transaction on import or undo.
  await fillExerciseLibrary(db, 'all');
  return Promise.all([readLibrary(db), readHistory(db), readActive(db), readWellness(db)]);
}

export function DataProvider({ children }: { children: ReactNode }) {
  const db = useSQLiteContext();
  const [library, setLibrary] = useState<LibraryState>(initialLibrary);
  const [history, setHistory] = useState<HistoryState>({ workouts: [], sets: [] });
  const [active, setActive] = useState<Omit<ActiveState, 'pending'>>({ workout: null, sets: [] });
  const [pendingSetWrites, setPendingSetWrites] = useState<((set: WorkoutSet) => WorkoutSet)[]>([]);
  const [pendingNotes, setPendingNotes] = useState<NoteEdit[]>([]);
  const [pending, setPending] = useState<string | null>(null);
  const pendingDiscard = useRef<PendingDiscard | null>(null);
  // A finish callback may outlive its screen and even the active workout. Give all
  // editors of this draft the same input, without reusing it for the next draft.
  const noteInput = useMemo(() => ({ workoutId: active.workout?.id, text: createRef<string>() }), [active.workout?.id]);
  const activeInput = useRef(noteInput);
  useLayoutEffect(() => { activeInput.current = noteInput; }, [noteInput]);
  const [wellness, setWellness] = useState<WellnessState>({ bodyEntries: [], foodEntries: [] });
  // Library reads are versioned so a slow older read never overwrites a newer one.
  const libraryRequest = useRef(0);
  const historyRevision = useRef(0);
  const activeRevision = useRef(0);
  const healthEnabled = useRef(false);
  useEffect(() => { healthEnabled.current = library.deviceSettings.healthSync; }, [library.deviceSettings.healthSync]);

  const actions = useMemo<Actions>(() => {
    const reloadLibrary = async () => {
      const request = ++libraryRequest.current;
      const next = await readLibrary(db);
      if (request === libraryRequest.current) setLibrary(current => ({ ...current, ...next }));
    };
    const publishHistory = (next: HistoryState) => {
      historyRevision.current++;
      setHistory(next);
    };
    const reloadHistory = async () => {
      // A plan refresh runs outside the workout queue. Its snapshot may predate
      // a finish, including one whose own refresh failed and needs a retry.
      const revision = historyRevision.current;
      const next = await readHistory(db);
      if (revision === historyRevision.current) publishHistory(next);
    };
    const publishActive = (next: Omit<ActiveState, 'pending'>, { keepUnsavedNote = false } = {}) => {
      activeRevision.current++;
      const input = activeInput.current;
      const inputWorkoutId = input.text.current === null ? undefined : input.workoutId;
      setActive(current => {
        if (!keepUnsavedNote || !current.workout) return next;
        // A rejected checkbox write can reload before the note blurs. Keep its
        // editor for the write result even if an older draft is now first.
        if (next.workout?.id !== current.workout.id) {
          return current.noteSaveFailed || inputWorkoutId === current.workout.id ? current : next;
        }
        if (!current.noteSaveFailed) return next;
        return { ...next, workout: { ...next.workout, note: current.workout.note }, noteSaveFailed: true };
      });
    };
    const reloadActive = async () => publishActive(await readActive(db), { keepUnsavedNote: true });
    const reloadWellness = async () => setWellness(await readWellness(db));
    // A failed read must roll back the restore. Publish the captured state only after COMMIT.
    const restore = async <T,>(apply: (options: RestoreOptions) => Promise<T>) => {
      let restored!: Awaited<ReturnType<typeof loadAll>>;
      const result = await apply({ beforeCommit: async tx => { restored = await loadAll(tx); } });
      const [nextLibrary, nextHistory, nextActive, nextWellness] = restored;
      libraryRequest.current++;
      setLibrary({ ...nextLibrary, ready: true });
      publishHistory(nextHistory);
      publishActive(nextActive);
      setWellness(nextWellness);
      return result;
    };

    // Keep training writes and backup exports in request order without retaining the backup.
    const writes: { tail: Promise<void> } = { tail: Promise.resolve() };
    const serial = <T,>(label: string | null, task: () => Promise<T>): Promise<T> => {
      const run = writes.tail.then(async () => {
        if (label) setPending(label);
        try { return await task(); } finally { if (label) setPending(null); }
      });
      writes.tail = run.then(() => {}, () => {});
      return run;
    };
    const activeWrite = <T,>(label: string | null, task: () => Promise<T>) => serial(label, async () => {
      try { return await task(); } finally { await reloadActive(); }
    });
    const patchActiveSet = (workoutId: string, setId: string, patch: Partial<WorkoutSet>, persist: () => Promise<void>) => {
      // A replacement backup may reuse the set ID under a different workout.
      const change = (set: WorkoutSet) => set.workoutId === workoutId && set.id === setId ? { ...set, ...patch } : set;
      setPendingSetWrites(current => [...current, change]);
      return serial(null, async () => {
        try {
          await persist();
          setActive(current => ({ ...current, sets: current.sets.map(change) }));
        } catch (error) {
          await reloadActive();
          throw error;
        } finally {
          setPendingSetWrites(current => current.filter(item => item !== change));
        }
      });
    };

    return {
      async setWeeklyGoal(days) { await writeWeeklyGoal(db, days); await reloadLibrary(); },
      async setPreferences(patch) { await writePreferences(db, patch); await reloadLibrary(); },
      async setDeviceSettings(patch) { await writeDeviceSettings(db, patch); await reloadLibrary(); },
      async schedulePlan(day, planId) { await insertScheduledTraining(db, day, planId); await reloadLibrary(); },
      async unschedulePlan(day, planId) { await removeScheduledTraining(db, day, planId); await reloadLibrary(); },
      async moveSchedule(entry, target) { await moveScheduledTraining(db, entry, target); await reloadLibrary(); },
      async setPlanFavorite(planId, favorite) { await writePlanFavorite(db, planId, favorite); await reloadLibrary(); },
      async scheduleProgram(programId, pattern) {
        const added = await scheduleProgram(db, programId, pattern);
        await reloadLibrary();
        return added;
      },
      async addProgramTemplate(programId) {
        const added = await importPlanTemplate(db, programId);
        await reloadLibrary();
        return added;
      },
      async savePlan(name, note, items, planId) {
        const nextId = planId ?? id();
        await withWriteTransaction(db, async transaction => {
          if (planId) {
            await transaction.runAsync('UPDATE plans SET name = ?, note = ? WHERE id = ?', name.trim(), note.trim(), planId);
            await transaction.runAsync('DELETE FROM plan_items WHERE planId = ?', planId);
          } else {
            await transaction.runAsync('INSERT INTO plans VALUES (?, ?, ?, ?)', nextId, name.trim(), note.trim(), new Date().toISOString());
          }
          for (const [index, item] of items.entries()) {
            await transaction.runAsync('INSERT INTO plan_items (id, planId, exerciseId, sortOrder, sets, reps, weight, unit, restSeconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', id(), nextId, item.exerciseId, index, item.sets, item.reps, item.weight, item.unit ?? 'reps', item.restSeconds ?? 90);
          }
        });
        await reloadLibrary();
        return nextId;
      },
      async applyPlanLoad(workoutId, review) {
        try {
          await applyPlanLoad(db, workoutId, review);
        } catch (error) {
          await Promise.all([reloadLibrary(), reloadHistory()]);
          throw error;
        }
        await reloadLibrary();
      },
      async deletePlan(planId) {
        await db.runAsync('DELETE FROM plans WHERE id = ?', planId);
        await Promise.all([reloadLibrary(), reloadHistory(), reloadActive()]);
      },
      async addExercise(name, muscle, equipment) {
        const nextId = id();
        await db.runAsync('INSERT INTO exercises VALUES (?, ?, ?, ?, 1)', nextId, name.trim(), muscle, equipment.trim());
        await reloadLibrary();
        return nextId;
      },

      startWorkout: planId => activeWrite('正在开始训练…', () => startWorkoutFromPlan(db, planId)),
      startSingleSession: (programId, dayId) => activeWrite('正在开始试练…', () => startSingleSession(db, programId, dayId)),
      repeatWorkout: workoutId => activeWrite('正在准备训练…', () => repeatWorkoutFromHistory(db, workoutId)),
      discardWorkout: (workoutId, onCommitted) => serial('正在放弃训练…', async () => {
        // Capture any other restored draft in the delete transaction. A failed refresh
        // after COMMIT must not leave the discarded workout and its reminder active.
        let remaining!: Omit<ActiveState, 'pending'>;
        const result = removeWorkout(db, workoutId, 'active', async tx => {
          remaining = await readActive(tx);
          pendingDiscard.current = { workoutId, result };
        }, onCommitted);
        try {
          await result;
        } catch (error) {
          await reloadActive();
          throw error;
        } finally {
          pendingDiscard.current = null;
        }
        publishActive(remaining);
      }),
      addWorkoutExercise: (workoutId, exerciseId) => activeWrite('正在添加动作…', () => addWorkoutExercise(db, workoutId, exerciseId)),
      replaceWorkoutExercise: (workoutId, exerciseId, replacementId, expectedSetIds) =>
        activeWrite('正在更换动作…', () => replaceWorkoutExercise(db, workoutId, exerciseId, replacementId, expectedSetIds)),
      moveWorkoutExercise: (workoutId, exerciseId, direction, expectedExerciseIds) =>
        activeWrite('正在调整顺序…', () => moveWorkoutExercise(db, workoutId, exerciseId, direction, expectedExerciseIds)),
      addSet: (workoutId, exerciseId, kind) => activeWrite(null, () => appendWorkoutSet(db, workoutId, exerciseId, kind)),
      updateSet: (setId, patch, workoutId) => patchActiveSet(workoutId, setId, patch, () => updateWorkoutSet(db, setId, patch, workoutId)),
      setSetKind: (setId, kind, workoutId) => patchActiveSet(workoutId, setId, { kind }, () => setWorkoutSetKind(db, setId, kind, workoutId)),
      deleteSet: (setId, workoutId) => serial(null, async () => {
        try {
          await deleteWorkoutSet(db, setId, workoutId);
        } catch (error) {
          await reloadActive();
          throw error;
        }
        // Publish the committed deletion without relying on a second read to retire the timer.
        setActive(current => current.workout?.id === workoutId
          ? { ...current, sets: current.sets.filter(set => set.id !== setId) }
          : current);
      }),
      reusePreviousSet: (setId, sourceSetId, workoutId) => activeWrite('正在沿用上次…', () => reusePreviousWorkoutSet(db, setId, sourceSetId, workoutId)),
      applyWeight: (workoutId, exerciseId, weight) => activeWrite('正在应用建议…', () => applyWorkoutWeight(db, workoutId, exerciseId, weight)),
      updateWorkoutNote(workoutId, note) {
        // Order edits by input, even when an older screen blurs after resume.
        const input = activeInput.current;
        if (input.workoutId === workoutId && input.text.current !== null && input.text.current !== note) return Promise.resolve(false);
        // A late blur from another workout must not displace a note awaiting its receipt.
        const edit = { workoutId, note };
        setPendingNotes(current => [edit, ...current.filter(item => item.workoutId !== workoutId)]);
        return serial(null, async () => {
          let noteSaveFailed = true;
          try {
            const result = await db.runAsync('UPDATE workouts SET note = ? WHERE id = ? AND endedAt IS NULL', note, workoutId);
            noteSaveFailed = result.changes === 0;
            return !noteSaveFailed;
          } finally {
            // Keep the input for resume and finish even if the write throws or the draft already ended.
            setActive(current => current.workout?.id === workoutId
              ? { ...current, workout: { ...current.workout, note }, noteSaveFailed }
              : current);
            setPendingNotes(current => current.filter(item => item !== edit));
          }
        });
      },
      finishWorkout(workoutId, note, preview, onCommitted) {
        return serial('正在保存训练…', async () => {
          // Keep the committed text for comparison even if both history reads fail.
          let committedNote: string | undefined;
          const newlyFinished = await finishActiveWorkout(db, workoutId, note, preview, text => { committedNote = text; });
          // Retire the reminder even if the subsequent screen refresh stalls or fails.
          onCommitted?.(workoutId);
          // Retry only failed reads. A committed session must never remain editable as a draft.
          const [active, history] = await Promise.allSettled([
            readActive(db).catch(() => readActive(db)).then(next => publishActive(next)),
            readHistory(db).catch(() => readHistory(db)),
          ]);
          if (active.status === 'rejected') {
            setActive(current => current.workout?.id === workoutId ? { workout: null, sets: [] } : current);
          }
          const saved = history.status === 'fulfilled' ? history.value.workouts.find(workout => workout.id === workoutId) : undefined;
          if (history.status === 'fulfilled' && saved) publishHistory(history.value);
          else {
            // Keep earlier records visible, but they can no longer identify the last session.
            historyRevision.current++;
            setHistory(current => ({ ...current, missingWorkoutId: workoutId }));
          }
          const refreshFailed = active.status === 'rejected' || history.status === 'rejected';
          if (!refreshFailed && newlyFinished && healthEnabled.current) {
            void Promise.all([
              db.getFirstAsync<Workout>('SELECT * FROM workouts WHERE id = ?', workoutId),
              db.getAllAsync<WorkoutSet>('SELECT * FROM workout_sets WHERE workoutId = ?', workoutId),
            ]).then(([workout, sets]) => {
              if (workout?.endedAt) {
                return saveHealthWorkout({ name: workout.name, startedAt: workout.startedAt, endedAt: workout.endedAt, volumeKg: volumeOf(sets), completedSets: sets.filter(set => set.completed).length });
              }
            }).catch(error => console.warn('Health workout sync failed', error));
          }
          return { savedNote: saved?.note ?? committedNote, refreshFailed: refreshFailed || !saved };
        });
      },

      editFinishedWorkout: (workoutId, edit) => serial(null, async () => {
        // Publish the committed values in display order without a fallible second read.
        const saved = await editFinishedWorkout(db, workoutId, edit);
        historyRevision.current++;
        setHistory(current => ({
          ...current,
          workouts: current.workouts.map(w => w.id === workoutId ? { ...w, name: saved.name, note: saved.note } : w),
          sets: current.sets.flatMap(set => set.workoutId === workoutId ? saved.sets.get(set.id) ?? [] : set),
        }));
      }),
      deleteWorkout: workoutId => serial(null, async () => {
        await removeWorkout(db, workoutId, 'finished');
        historyRevision.current++;
        setHistory(current => ({
          ...current,
          workouts: current.workouts.filter(workout => workout.id !== workoutId),
          sets: current.sets.filter(set => set.workoutId !== workoutId),
        }));
      }),

      async addBodyEntry(weight, bodyFat) {
        const recordedAt = new Date().toISOString();
        await db.runAsync('INSERT INTO body_entries VALUES (?, ?, ?, ?)', id(), recordedAt, weight, bodyFat);
        await reloadWellness();
        if (healthEnabled.current) saveHealthBodyEntry({ recordedAt, weight, bodyFat }).catch(error => console.warn('Health body sync failed', error));
      },
      async deleteBodyEntry(entryId) { await db.runAsync('DELETE FROM body_entries WHERE id = ?', entryId); await reloadWellness(); },
      async addFoodEntry(entry) {
        await db.runAsync('INSERT INTO food_entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', id(), new Date().toISOString(), entry.meal, entry.name.trim(), entry.portion.trim(), entry.calories, entry.protein, entry.carbs, entry.fat);
        await reloadWellness();
      },
      async relogFood(food, meal) {
        await db.runAsync('INSERT INTO food_entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', id(), new Date().toISOString(), meal, food.name, food.portion, food.calories, food.protein, food.carbs, food.fat);
        await reloadWellness();
      },
      async copyMeal(source, factor, meal, batchId) { await copyMeal(db, source, factor, meal, batchId); await reloadWellness(); },
      async deleteFoodEntry(entryId) { await db.runAsync('DELETE FROM food_entries WHERE id = ?', entryId); await reloadWellness(); },

      exportBackupData: () => serial(null, () => exportBackup(db)),
      restoreBackup: (backup, mode) => serial('正在导入备份…', () => restore(async options => {
        if (mode === 'merge') return mergeBackup(db, backup, options);
        await importBackup(db, backup, options);
        return null;
      })),
      undoLastImport: () => serial('正在恢复快照…', () => restore(options => undoLastImport(db, options))),
    };

  }, [db]);

  useEffect(() => {
    let cancelled = false;
    const initialHistoryRevision = historyRevision.current;
    const initialActiveRevision = activeRevision.current;
    loadAll(db).then(([nextLibrary, nextHistory, nextActive, nextWellness]) => {
      if (cancelled) return;
      setLibrary({ ...nextLibrary, ready: true });
      // Starting a workout refreshes only the draft. Finishing it also refreshes history.
      if (initialHistoryRevision === historyRevision.current) setHistory(nextHistory);
      if (initialActiveRevision === activeRevision.current) setActive(nextActive);
      setWellness(nextWellness);
    }).catch(console.error);
    return () => { cancelled = true; };
  }, [db]);

  // Retry an incomplete history when the next workout opens, without blocking the draft.
  useEffect(() => {
    if (!active.workout?.id || !history.missingWorkoutId) return;
    let cancelled = false;
    readHistory(db).then(next => {
      if (!cancelled && next.workouts.some(workout => workout.id === history.missingWorkoutId)) {
        setHistory(current => current === history ? next : current);
      }
    }).catch(() => { /* Keep the history marked incomplete until a successful refresh. */ });
    return () => { cancelled = true; };
  }, [db, active.workout?.id, history]);

  const activeValue = useMemo(() => {
    const { workout } = active;
    // Keeping an unsaved note when the draft is gone must not retain a rejected set edit.
    let sets = active.sets;
    for (const change of pendingSetWrites) sets = sets.map(change);
    const pendingNote = pendingNotes.find(item => item.workoutId === workout?.id);
    return { ...active, sets, committedSets: active.sets, pending, pendingDiscard, noteInputRef: noteInput.text, workout: workout && pendingNote
      ? { ...workout, note: pendingNote.note }
      : workout };
  }, [active, noteInput, pending, pendingNotes, pendingSetWrites]);

  return <ActionsContext.Provider value={actions}>
    <LibraryContext.Provider value={library}>
      <HistoryContext.Provider value={history}>
        <ActiveContext.Provider value={activeValue}>
          <WellnessContext.Provider value={wellness}>{children}</WellnessContext.Provider>
        </ActiveContext.Provider>
      </HistoryContext.Provider>
    </LibraryContext.Provider>
  </ActionsContext.Provider>;
}

function required<T>(value: T | null, name: string): T {
  if (!value) throw new Error(`${name} must be used inside DataProvider`);
  return value;
}

/** Exercises, plans, schedule, goals and settings. */
export const useLibrary = () => required(useContext(LibraryContext), 'useLibrary');
/** Finished workouts and their sets; unaffected by edits to the active workout. */
export const useHistory = () => required(useContext(HistoryContext), 'useHistory');
/** The workout in progress and its sets. */
export const useActiveWorkout = () => required(useContext(ActiveContext), 'useActiveWorkout');
/** Body and food entries. */
export const useWellness = () => required(useContext(WellnessContext), 'useWellness');
/** Stable write operations; components that only write never re-render from data changes. */
export function useActions(): Actions {
  const actions = required(useContext(ActionsContext), 'useActions');
  const db = useSQLiteContext();
  return useMemo(() => {
    if (!isAccountEdition()) return actions;
    // All account mutations (including single-statement actions) share one queue
    // and are acknowledged only after the server stores the relational snapshot.
    return Object.fromEntries(Object.entries(actions).map(([name, action]) => {
      const invoke = action as (...args: unknown[]) => Promise<unknown>;
      return [name, (...args: unknown[]) => name === 'exportBackupData'
        ? accountRead(() => invoke(...args))
        : accountWrite(db, () => invoke(...args))];
    })) as Actions;
  }, [actions, db]);
}
