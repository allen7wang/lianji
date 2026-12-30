import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { useSQLiteContext } from 'expo-sqlite';
import { readDeviceValue, writeDeviceValue } from './database';
import { accountWrite } from './identity-account';
import { useActiveWorkout, useLibrary } from './data';
import { haptic } from './feedback';
import { cancelTimerNotification, scheduleTimerNotification } from './notifications';
import type { WorkoutSet } from './types';
import { enqueueWrite } from './write-transaction';

export type TimerKind = 'rest' | 'exercise';

export type WorkoutTimer = {
  kind: TimerKind;
  label: string;
  workoutId: string;
  exerciseId: string;
  restSetId?: string;
  startedAt: number;
  deadline: number;
  notificationId: string | null;
};

type TimerApi = {
  timer: WorkoutTimer | null;
  requestStart: (workoutId: string) => () => boolean;
  onWorkoutFinished: (workoutId: string) => void;
  start: (kind: TimerKind, seconds: number, workoutId: string, exerciseId: string, label: string, restSetId?: string) => void;
  extend: (seconds: number) => void;
  stop: () => void;
};

const TimerContext = createContext<TimerApi | null>(null);
const STORAGE_KEY = 'activeTimer';
// A finished timer is still worth showing briefly after the app comes back.
const STALE_AFTER_MS = 10 * 60 * 1000;

const alertCopy = (timer: Pick<WorkoutTimer, 'kind' | 'label'>) => timer.kind === 'rest'
  ? { title: '休息结束', body: `可以开始下一组了 · ${timer.label}` }
  : { title: '计时结束', body: `${timer.label}：按实际完成情况勾选这一组` };

/** Rest and exercise countdowns that survive leaving the workout screen and restarting the app. */
export function WorkoutTimerProvider({ children }: { children: ReactNode }) {
  const db = useSQLiteContext();
  const { ready, deviceSettings } = useLibrary();
  const { workout, sets, committedSets, pendingDiscard } = useActiveWorkout();
  const [timer, setTimer] = useState<WorkoutTimer | null>(null);
  const settings = useRef(deviceSettings);
  useEffect(() => { settings.current = deviceSettings; }, [deviceSettings]);
  const current = useRef<WorkoutTimer | null>(null);
  const owner = useRef(workout?.id);
  const request = useRef(0);
  const countdown = useRef(0);
  const initialized = useRef(false);
  const writes = useRef(Promise.resolve());

  useEffect(() => {
    owner.current = workout?.id;
    request.current++;
    return () => { owner.current = undefined; };
  }, [workout?.id]);

  const commit = useCallback((next: WorkoutTimer | null, metadataOnly = false) => {
    // A notification ID can arrive during the expiry read. It belongs to the
    // same countdown, unlike a restart even with an identical deadline.
    if (!metadataOnly) countdown.current++;
    const previous = current.current;
    initialized.current = true;
    current.current = next;
    setTimer(next);
    if (previous?.notificationId && previous.notificationId !== next?.notificationId) void cancelTimerNotification(previous.notificationId);
    // A slow delete for a finished workout must precede the next timer's save.
    const save = () => writeDeviceValue(db, STORAGE_KEY, next);
    writes.current = writes.current.then(() => accountWrite(db, () => enqueueWrite(db, save))).catch(() => {});
  }, [db]);

  useEffect(() => {
    let cancelled = false;
    readDeviceValue<WorkoutTimer>(db, STORAGE_KEY).then(saved => {
      if (cancelled) return;
      // A start or stop during the read owns both the screen and the storage key.
      if (initialized.current) {
        if (saved?.notificationId && saved.notificationId !== current.current?.notificationId) void cancelTimerNotification(saved.notificationId);
        return;
      }
      initialized.current = true;
      if (saved && typeof saved.deadline === 'number' && saved.deadline > Date.now() - STALE_AFTER_MS) {
        current.current = saved;
        setTimer(saved);
      } else if (saved) {
        if (saved.notificationId) void cancelTimerNotification(saved.notificationId);
        commit(null);
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [db, commit]);

  // Wait for the checkbox write to commit. Older saved rests only identify the exercise.
  const matchesTarget = (set: WorkoutSet) => {
    if (!timer || set.exerciseId !== timer.exerciseId) return false;
    if (timer.kind === 'exercise') return !set.completed;
    return timer.restSetId === undefined || (set.id === timer.restSetId && set.completed === 1);
  };
  const hasTarget = !!timer && timer.workoutId === workout?.id && committedSets.some(matchesTarget);
  const removalPending = hasTarget && !sets.some(matchesTarget);
  useEffect(() => {
    if (ready && timer && current.current === timer && !hasTarget) commit(null);
  }, [ready, timer, hasTarget, commit]);

  // Buzz when the countdown ends while the app is open; the scheduled notification covers the background.
  useEffect(() => {
    if (!ready || !timer || !hasTarget || current.current !== timer) return;
    const generation = countdown.current;
    const isCurrent = () => countdown.current === generation && owner.current === timer.workoutId;
    const remaining = timer.deadline - Date.now();
    if (remaining <= 0) return;
    // A suspended timeout can run after the app has already returned to the foreground.
    let expiredWhileAway = false;
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active' && Date.now() >= timer.deadline) expiredWhileAway = true;
    });
    const buzz = () => {
      if (expiredWhileAway) return;
      if (isCurrent() && AppState.currentState === 'active') {
        haptic.success(settings.current.haptics);
      }
    };
    const expire = () => {
      // COMMIT can precede the close receipt. Keep the timer intact for rollback.
      const discard = pendingDiscard.current;
      if (discard?.workoutId === timer.workoutId) void discard.result.catch(buzz);
      else buzz();
    };
    // A native COMMIT is visible on the main connection before close resolves.
    // On web, queue the read so it cannot see its own uncommitted checkbox.
    const checkCompletion = (due: boolean) => {
      void enqueueWrite(db, async () => {
        // A rest belongs to one completed set. An exercise timer needs any unfinished set.
        const readCompletion = () => db.getFirstAsync<{ completed: number | null }>(
          timer.restSetId !== undefined
            ? 'SELECT completed FROM workout_sets WHERE workoutId = ? AND id = ?'
            : 'SELECT MIN(completed) AS completed FROM workout_sets WHERE workoutId = ? AND exerciseId = ?',
          timer.workoutId, timer.restSetId ?? timer.exerciseId).catch(() => undefined);
        const target = timer.kind === 'rest' ? 1 : 0;
        const started = Date.now();
        let row = await readCompletion();
        // COMMIT can land between an early SELECT and delivery of its old value.
        // Recheck once while cancellation is still useful, not only at expiry.
        const stale = !due && row?.completed === target && Date.now() > started && Date.now() < timer.deadline;
        if (isCurrent() && (stale || (due && row === undefined))) row = await readCompletion();
        if (row === undefined || !isCurrent()) return;
        if (row?.completed !== target) commit(null);
        else if (due) expire();
      });
    };
    // Give the write a turn before cancelling the notification. If the first
    // read precedes COMMIT, check again at expiry before buzzing.
    const early = removalPending ? setTimeout(() => checkCompletion(false), 0) : undefined;
    const handle = setTimeout(() => removalPending ? checkCompletion(true) : expire(), remaining);
    return () => { clearTimeout(early); clearTimeout(handle); subscription.remove(); };
  }, [ready, timer, hasTarget, removalPending, pendingDiscard, db, commit]);

  const schedule = useCallback((next: WorkoutTimer) => {
    if (!settings.current.restNotifications) return;
    const seconds = Math.round((next.deadline - Date.now()) / 1000);
    const copy = alertCopy(next);
    scheduleTimerNotification(seconds, copy.title, copy.body).then(notificationId => {
      if (!notificationId) return;
      // The user may have stopped or replaced this timer while scheduling.
      if (settings.current.restNotifications && current.current === next && owner.current === next.workoutId) commit({ ...next, notificationId }, true);
      else void cancelTimerNotification(notificationId);
    }).catch(() => {});
  }, [commit]);

  useEffect(() => {
    const active = current.current;
    if (!ready || !active) return;
    if (!deviceSettings.restNotifications && active.notificationId) {
      commit({ ...active, notificationId: null }, true);
    }
  }, [ready, deviceSettings.restNotifications, timer, commit]);

  const api = useMemo<TimerApi>(() => ({
    timer: hasTarget ? timer : null,
    // Reserve the user's order before waiting for set edits. Notification receipts
    // update metadata only and must not invalidate a later request.
    requestStart(workoutId) {
      if (owner.current !== workoutId) return () => false;
      const token = ++request.current;
      return () => request.current === token && owner.current === workoutId;
    },
    onWorkoutFinished(workoutId) {
      if (owner.current !== workoutId) return;
      owner.current = undefined;
      if (current.current || !initialized.current) commit(null);
    },
    start(kind, seconds, workoutId, exerciseId, label, restSetId) {
      if (owner.current !== workoutId) return;
      if (!(seconds > 0)) { commit(null); return; }
      const now = Date.now();
      const next: WorkoutTimer = { kind, label, workoutId, exerciseId, startedAt: now, deadline: now + seconds * 1000, notificationId: null };
      if (kind === 'rest') next.restSetId = restSetId;
      commit(next);
      schedule(next);
    },
    extend(seconds) {
      const active = current.current;
      if (!active || active !== timer) return;
      request.current++;
      const next = { ...active, deadline: Math.max(active.deadline, Date.now()) + seconds * 1000, notificationId: null };
      commit(next);
      schedule(next);
    },
    stop() {
      if (current.current !== timer) return;
      request.current++;
      commit(null);
    },
  }), [timer, hasTarget, commit, schedule]);

  return <TimerContext.Provider value={api}>{children}</TimerContext.Provider>;
}

export function useWorkoutTimer() {
  const context = useContext(TimerContext);
  if (!context) throw new Error('useWorkoutTimer must be used inside WorkoutTimerProvider');
  return context;
}
