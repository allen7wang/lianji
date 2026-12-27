import type { SQLiteDatabase } from 'expo-sqlite';
import { exportBackup, importBackup, parseBackup, type BackupFile, type SnapshotInfo } from './backup';
import { readDeviceSettings, readDeviceValue, writeDeviceSettings, writeDeviceValue } from './database';
import { defaultDeviceSettings, type DeviceSettings } from './types';

// Timestamps of exports are not part of an account's business state.
const stamp = '2000-01-01T00:00:00.000Z';
type AccountTimer = { kind: 'rest' | 'exercise'; label: string; workoutId: string; exerciseId: string; startedAt: number; deadline: number; notificationId: null };
type AccountSnapshot = SnapshotInfo & { backup: BackupFile };
export type AccountState = { backup: BackupFile; snapshots: AccountSnapshot[]; device: DeviceSettings; timer: AccountTimer | null };

const byId = <T extends { id: string }>(a: T, b: T) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
export function stableBackup(backup: BackupFile): BackupFile {
  const { tables } = backup;
  return { ...backup, exportedAt: stamp,
    tables: {
      exercises: [...tables.exercises].sort(byId), plans: [...tables.plans].sort(byId),
      plan_items: [...tables.plan_items].sort(byId), workouts: [...tables.workouts].sort(byId),
      workout_sets: [...tables.workout_sets].sort(byId), body_entries: [...tables.body_entries].sort(byId),
      food_entries: [...tables.food_entries].sort(byId),
    },
    schedule: [...(backup.schedule ?? [])].sort((a, b) => a.day < b.day ? -1 : a.day > b.day ? 1 : a.planId < b.planId ? -1 : a.planId > b.planId ? 1 : 0),
    favoritePlanIds: [...(backup.favoritePlanIds ?? [])].sort(),
  };
}

// Portable backups deliberately exclude device settings and restore snapshots.
export function stateFromBackup(backup: BackupFile): AccountState {
  return { backup: stableBackup(backup), snapshots: [], device: { ...defaultDeviceSettings }, timer: null };
}

function validTimer(value: unknown, backup: BackupFile): AccountTimer | null {
  if (value === null || value === undefined) return null;
  const t = value as AccountTimer;
  if (!t || (t.kind !== 'rest' && t.kind !== 'exercise') || typeof t.label !== 'string' ||
      typeof t.workoutId !== 'string' || typeof t.exerciseId !== 'string' ||
      !Number.isSafeInteger(t.startedAt) || !Number.isSafeInteger(t.deadline) ||
      t.deadline < t.startedAt || t.notificationId !== null ||
      !backup.tables.workouts.some(w => w.id === t.workoutId && w.endedAt === null) ||
      !backup.tables.exercises.some(e => e.id === t.exerciseId)) return null;
  return { kind: t.kind, label: t.label, workoutId: t.workoutId, exerciseId: t.exerciseId, startedAt: t.startedAt, deadline: t.deadline, notificationId: null };
}

export async function exportAccountState(db: SQLiteDatabase): Promise<AccountState> {
  const backup = stableBackup(await exportBackup(db));
  // Hydration inserts in array order, so preserve the undo stack even after a clock correction.
  const rows = await db.getAllAsync<SnapshotInfo & { payload: string }>('SELECT id, createdAt, reason, payload FROM backup_snapshots ORDER BY rowid');
  const snapshots = rows.map(row => ({ id: row.id, createdAt: row.createdAt, reason: row.reason, backup: stableBackup(parseBackup(row.payload)) }));
  const device = await readDeviceSettings(db);
  return { backup, snapshots, device: { ...device, healthSync: false }, timer: validTimer(await readDeviceValue(db, 'activeTimer'), backup) };
}

export async function hydrateAccountState(db: SQLiteDatabase, state: AccountState): Promise<void> {
  if (!state || !state.backup || !Array.isArray(state.snapshots) || state.snapshots.length > 3 ||
      !state.device || Object.keys(defaultDeviceSettings).some(key => typeof state.device[key as keyof DeviceSettings] !== 'boolean') ||
      state.device.healthSync !== false) throw new Error('账号记录格式不正确。');
  const backup = parseBackup(JSON.stringify(state.backup));
  if (state.timer != null && !validTimer(state.timer, backup)) throw new Error('计时记录无效。');
  const ids = new Set<string>();
  for (const snapshot of state.snapshots) {
    if (!snapshot || typeof snapshot.id !== 'string' || !snapshot.id || ids.has(snapshot.id) ||
        typeof snapshot.createdAt !== 'string' || !Number.isFinite(Date.parse(snapshot.createdAt)) ||
        (snapshot.reason !== 'merge' && snapshot.reason !== 'replace')) throw new Error('备份快照无效。');
    ids.add(snapshot.id);
    parseBackup(JSON.stringify(snapshot.backup));
  }
  // The caller uses a fresh in-memory database; a failed hydration never mounts the application.
  await importBackup(db, backup, { snapshot: false });
  await db.runAsync('DELETE FROM backup_snapshots');
  for (const snapshot of state.snapshots) {
    await db.runAsync('INSERT INTO backup_snapshots (id, createdAt, reason, payload) VALUES (?, ?, ?, ?)',
      snapshot.id, snapshot.createdAt, snapshot.reason, JSON.stringify(snapshot.backup));
  }
  await writeDeviceSettings(db, state.device);
  await writeDeviceValue(db, 'activeTimer', state.timer ?? null);
}
