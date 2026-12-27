import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadSource } from '../scripts/qa/load-source.mjs';

const { importBackup, mergeBackup, parseBackup, undoLastImport, latestSnapshot, SNAPSHOT_LIMIT } = loadSource(resolve('src/lib/backup.ts'));
const { migrate } = loadSource(resolve('src/lib/database.ts'));

const fixture = JSON.parse(readFileSync(new URL('./fixtures/backup-v3.0.0.json', import.meta.url), 'utf8'));
const invalidDays = ['2026-10', '2026-02-29T08:00:00.000Z', '2026-02-030'];

async function seeded(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  async function transaction(task) {
    sql.exec('BEGIN IMMEDIATE');
    try {
      await task(db);
      sql.exec('COMMIT');
    } catch (error) {
      sql.exec('ROLLBACK');
      throw error;
    }
  }
  const db = {
    execAsync: async query => sql.exec(query),
    runAsync: async (query, ...args) => sql.prepare(query).run(...args),
    getFirstAsync: async (query, ...args) => sql.prepare(query).get(...args) ?? null,
    getAllAsync: async (query, ...args) => sql.prepare(query).all(...args),
    withTransactionAsync: transaction,
    withExclusiveTransactionAsync: transaction,
  };
  await migrate(db);
  await importBackup(db, structuredClone(fixture));
  return db;
}

// Compare raw rows, including every snapshot payload, without export defaults or filters.
async function contents(db) {
  const tables = [...Object.keys(fixture.tables), 'training_preferences', 'training_schedule', 'plan_favorites', 'app_settings', 'backup_snapshots'];
  const rows = {};
  for (const table of tables) rows[table] = await db.getAllAsync(`SELECT rowid, * FROM ${table} ORDER BY rowid`);
  return rows;
}

async function rejectedBeforeWrite(db, action, error) {
  const before = await contents(db);
  const changes = await db.getFirstAsync('SELECT total_changes() AS n');
  await assert.rejects(action, error);
  // total_changes also counts writes that were later rolled back.
  assert.deepEqual(await db.getFirstAsync('SELECT total_changes() AS n'), changes);
  assert.deepEqual(await contents(db), before);
}

for (const [mode, restore] of [['replace', importBackup], ['merge', mergeBackup]]) {
  test(`${mode} refuses an unrestorable local snapshot before writing or pruning history`, async t => {
    const db = await seeded(t);
    for (let i = 1; i < SNAPSHOT_LIMIT; i++) await mergeBackup(db, structuredClone(fixture));
    assert.equal((await contents(db)).backup_snapshots.length, SNAPSHOT_LIMIT);
    const incoming = structuredClone(fixture);
    incoming.tables.food_entries[0].id = 'new-food';
    for (const value of invalidDays) {
      await db.runAsync('UPDATE workouts SET startedAt = ?', value);
      await rejectedBeforeWrite(db, () => restore(db, incoming), /快照.*startedAt/);
    }
    await db.runAsync('UPDATE workouts SET startedAt = ?', fixture.tables.workouts[0].startedAt);
    await db.execAsync("PRAGMA foreign_keys = OFF; UPDATE workout_sets SET workoutId = 'missing'");
    await rejectedBeforeWrite(db, () => restore(db, incoming), /快照.*workoutId/);
  });

  test(`${mode} accepts partial v1 data and can undo to a valid legacy calendar day`, async t => {
    const db = await seeded(t);
    await db.runAsync("UPDATE workouts SET startedAt = '2024-02-29'");
    const before = await contents(db);
    const partial = structuredClone(fixture);
    delete partial.weeklyGoal;
    delete partial.schedule;
    delete partial.favoritePlanIds;
    partial.preferences = { weightUnit: 'kg' };
    partial.tables.plans = [];
    partial.tables.plan_items = [];
    partial.tables.food_entries = [];
    partial.tables.body_entries = [];
    const workout = partial.tables.workouts[0];
    Object.assign(workout, { id: 'finished', startedAt: '2024-02-29T00:15:00.5+08:00', endedAt: '2024-02-29T01:00:00+08:00' });
    partial.tables.workouts.push({ ...workout, id: 'active', endedAt: null });
    const legacySet = {
      id: 'legacy', workoutId: workout.id, exerciseId: 'test-press', sortOrder: 0, setNumber: 1,
      weight: 2100, reps: 5, completed: true,
    };
    partial.tables.workout_sets = [legacySet];
    await restore(db, parseBackup(JSON.stringify(partial)));
    assert.equal((await latestSnapshot(db)).reason, mode);
    const stored = await db.getFirstAsync("SELECT * FROM workouts WHERE id = 'finished'");
    assert.equal(stored.startedAt, workout.startedAt);
    assert.equal(stored.planId, mode === 'merge' ? 'p' : null);
    const active = await db.getFirstAsync("SELECT 1 FROM workouts WHERE id = 'active'");
    assert.equal(Boolean(active), mode === 'replace');
    const storedSet = await db.getFirstAsync("SELECT * FROM workout_sets WHERE id = 'legacy'");
    assert.deepEqual({ ...storedSet }, { ...legacySet, completed: 1, unit: 'reps', restSeconds: 90, kind: 'working', rpe: null });
    assert.equal((await db.getFirstAsync('SELECT weeklyGoal FROM training_preferences')).weeklyGoal, fixture.weeklyGoal);
    await undoLastImport(db);
    assert.deepEqual(await contents(db), before);
    assert.deepEqual(await db.getAllAsync('PRAGMA foreign_key_check'), []);
  });
}

test('all backup date fields reject an extra day digit at parse and direct write entry points', async t => {
  const db = await seeded(t);
  for (const [table, field] of [[null, 'exportedAt'], ['plans', 'createdAt'], ['workouts', 'startedAt'],
    ['workouts', 'endedAt'], ['body_entries', 'recordedAt'], ['food_entries', 'loggedAt']]) {
    const incoming = structuredClone(fixture);
    const row = table ? incoming.tables[table][0] : incoming;
    row[field] = '2026-02-030';
    const error = new RegExp(field);
    assert.throws(() => parseBackup(JSON.stringify(incoming)), error);
    await rejectedBeforeWrite(db, () => importBackup(db, incoming), error);
    await rejectedBeforeWrite(db, () => importBackup(db, incoming, { snapshot: false }), error);
    await rejectedBeforeWrite(db, () => mergeBackup(db, incoming), error);
  }
});

test('dates must be complete calendar days or valid ISO times, without rollover or trailing text', () => {
  for (const value of [...invalidDays, '2026-02-03Z', '2026-02-03 ', '2026-02-03 08:00:00', '2026-02-03T24:00:00Z',
    '2026-02-03T08:60:00Z', '2026-02-03T08:00:60Z', '2026-02-03T08:00:00+24:00', '2026-02-03T08:00:00Zjunk']) {
    assert.throws(() => parseBackup(JSON.stringify({ ...fixture, exportedAt: value })), /exportedAt/, value);
  }
  for (const value of ['2024-02-29', '2026-02-03T08:00', '2026-02-03T08:00:00Z', '2026-02-03T23:00:00.123456-05:00']) {
    assert.equal(parseBackup(JSON.stringify({ ...fixture, exportedAt: value })).exportedAt, value);
  }
});

test('undo rejects a damaged latest snapshot without deleting it or falling back to older history', async t => {
  const db = await seeded(t);
  await mergeBackup(db, structuredClone(fixture));
  const { id } = await latestSnapshot(db);
  for (const value of invalidDays) {
    const bad = structuredClone(fixture);
    bad.tables.workouts[0].startedAt = value;
    await db.runAsync('UPDATE backup_snapshots SET payload = ? WHERE id = ?', JSON.stringify(bad), id);
    await rejectedBeforeWrite(db, () => undoLastImport(db), /startedAt/);
  }
});

test('late SQL failures preserve the data and snapshot stack for a retry of both merge and undo', async t => {
  const db = await seeded(t);
  const before = await contents(db);
  const incoming = structuredClone(fixture);
  incoming.tables.body_entries[0].id = 'new-body';
  incoming.tables.food_entries[0].id = 'new-food';
  const failFood = () => db.execAsync(`CREATE TRIGGER stop_food BEFORE INSERT ON food_entries
    BEGIN SELECT RAISE(ABORT, 'late food failure'); END`);
  await failFood();
  await assert.rejects(mergeBackup(db, incoming), /late food failure/);
  assert.deepEqual(await contents(db), before);
  await db.execAsync('DROP TRIGGER stop_food');
  await mergeBackup(db, incoming);
  const merged = await contents(db);
  assert.equal(merged.food_entries.length, before.food_entries.length + 1);
  await failFood();
  await assert.rejects(undoLastImport(db), /late food failure/);
  assert.deepEqual(await contents(db), merged);
  await db.execAsync('DROP TRIGGER stop_food');
  await undoLastImport(db);
  assert.deepEqual(await contents(db), before);
});
