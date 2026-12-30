import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadSource } from '../scripts/qa/load-source.mjs';

const { exportBackup, importBackup, mergeBackup, mergeSummaryLabel, parseBackup, undoLastImport, latestSnapshot, SNAPSHOT_LIMIT } = loadSource(resolve('src/lib/backup.ts'));
const { migrate } = loadSource(resolve('src/lib/database.ts'));
const { buildTrainingProgress } = loadSource(resolve('src/lib/training-progress.ts'));
const { trainingCsv, workoutExport } = loadSource(resolve('src/lib/workout-csv.ts'));

const fixture = JSON.parse(readFileSync(new URL('./fixtures/backup-v3.0.0.json', import.meta.url), 'utf8'));
const invalidDays = ['2026-10', '2026-02-29T08:00:00.000Z', '2026-02-030'];

async function seeded(t, local = fixture) {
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
  await importBackup(db, structuredClone(local));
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

function legacyPlankBackup() {
  const backup = structuredClone(fixture);
  const { exercises, plan_items, workout_sets } = backup.tables;
  const plank = exercises.find(row => row.id === 'plank');
  plank.id = 'plan-plank';
  exercises.push({ ...plank, id: 'set-plank' });
  plan_items.find(row => row.id === 'hold').exerciseId = plank.id;
  workout_sets.find(row => row.id === 'timed').exerciseId = 'set-plank';
  return backup;
}

test('replace rejects duplicate set IDs and dangling exercise links, then restores and exports a valid file', async t => {
  const db = await seeded(t);
  await db.runAsync("UPDATE workout_sets SET weight = 60 WHERE id = 'main'");
  await db.execAsync('PRAGMA foreign_keys = OFF');
  const before = await contents(db);
  const valid = legacyPlankBackup();
  const duplicate = structuredClone(valid);
  duplicate.tables.workout_sets.find(row => row.id === 'warm').id = 'main';
  const reject = async (backup, error) => {
    assert.throws(() => parseBackup(JSON.stringify(backup)), error);
    await rejectedBeforeWrite(db, () => importBackup(db, backup), error);
  };
  await reject(duplicate, /workout_sets.*重复.*id/);
  for (const table of ['plan_items', 'workout_sets']) {
    const broken = structuredClone(valid);
    // This ID exists locally and after normalization, but not in the input file.
    broken.tables[table].find(row => row.exerciseId.endsWith('-plank')).exerciseId = 'plank';
    await reject(broken, new RegExp(`${table}.*exerciseId`));
  }

  await importBackup(db, parseBackup(JSON.stringify(valid)));
  const after = await contents(db);
  assert.equal(after.backup_snapshots.length, before.backup_snapshots.length + 1);
  assert.equal(after.backup_snapshots.at(-1).reason, 'replace');
  assert.deepEqual(await db.getAllAsync('PRAGMA foreign_key_check'), []);
  const restored = parseBackup(JSON.stringify(await exportBackup(db)));
  // Both legacy IDs refer to the same built-in. Only the export time should differ.
  assert.deepEqual({ ...restored, exportedAt: fixture.exportedAt }, fixture);
  const { sessions, byExercise } = buildTrainingProgress(after.workouts, after.workout_sets);
  assert.deepEqual(sessions.map(s => [s.workout.id, s.completedSets, s.exerciseCount, s.volume, s.timedSeconds]),
    [['w', 3, 2, 45.3592 * 5, 35]]);
  assert.equal(byExercise.get('plank').best.seconds.seconds, 35);
  const { rows } = workoutExport(after.workouts, after.workout_sets, after.exercises, sessions[0].day, sessions[0].day, false);
  assert.deepEqual(rows.map(r => [r.exercise, r.kg, r.reps, r.seconds, r.rpe]), [
    ['合成推举', 45.3592, 5, '', 8.5], ['平板支撑', 0, '', 35, ''],
  ]);
  await undoLastImport(db);
  assert.deepEqual(await contents(db), before);
});

for (const [mode, restore, draft] of [
  ['replace', importBackup, true],
  ['merge', mergeBackup, false],
  ['merge', mergeBackup, true],
]) {
  test(`${mode} locates a bad middle set and accounts for the tail on retry ${draft ? 'with' : 'without'} a local draft`, async t => {
    const incoming = structuredClone(fixture);
    const { tables } = incoming;
    const main = tables.workout_sets.find(row => row.id === 'main');
    // Keep the CSV in file order and the seeded workout outside the export window.
    const minute = i => new Date(Date.UTC(2026, 10, 10, 0, i)).toISOString();
    tables.workouts = Array.from({ length: 1001 }, (_, i) => ({
      ...fixture.tables.workouts[0], id: `W${i + 1}`, name: `训练${i + 1}`,
      startedAt: minute(i), endedAt: minute(i + 1),
    }));
    tables.workout_sets = tables.workouts.map(({ id }, i) => ({ ...main, id: `S${i + 1}`, workoutId: id, rpe: 8 }));
    tables.workout_sets[500].rpe = 8.2;
    tables.workout_sets.at(-1).rpe = 9;

    const local = structuredClone(fixture);
    if (draft) {
      local.tables.workouts.push({ ...tables.workouts.at(-1), endedAt: null });
      local.tables.workout_sets.push({ ...tables.workout_sets.at(-1), weight: 20, completed: 0, rpe: null });
    }
    const db = await seeded(t, local);
    const read = async () => parseBackup(JSON.stringify(await exportBackup(db)));
    const before = await read();
    const error = /workout_sets.*第 501 条.*W501.*第 2 组.*S501.*rpe 无效/;
    assert.throws(() => parseBackup(JSON.stringify(incoming)), error);
    await rejectedBeforeWrite(db, () => restore(db, incoming), error);
    assert.deepEqual({ ...await read(), exportedAt: before.exportedAt }, before);

    tables.workout_sets[500].rpe = 8.5;
    const summary = await restore(db, parseBackup(JSON.stringify(incoming)));
    const keptDraft = mode === 'merge' && draft;
    const added = keptDraft ? 1000 : 1001;
    const { tables: restored } = await read();
    for (const table of ['workouts', 'workout_sets']) {
      const expected = tables[table].slice(0, added);
      if (mode === 'merge') expected.push(...before.tables[table]);
      const byId = new Map(restored[table].map(row => [row.id, row]));
      assert.equal(restored[table].length, expected.length);
      for (const row of expected) assert.deepEqual(byId.get(row.id), row);
    }
    const report = workoutExport(restored.workouts, restored.workout_sets, restored.exercises, '2026-11-09', '2026-11-11', false);
    assert.equal(report.sessions, added);
    const lines = trainingCsv(report.rows).trimEnd().split('\r\n').slice(1);
    assert.equal(lines.length, added);
    for (const [i, line] of lines.entries()) {
      assert.ok(line.includes(`"${tables.workouts[i].name}",`), line);
      assert.ok(line.endsWith(`,${tables.workout_sets[i].rpe}`), line);
    }
    if (mode === 'merge') {
      assert.equal(summary.workouts, added);
      const label = mergeSummaryLabel(summary);
      assert.match(label, new RegExp(`新增 ${added} 次训练`));
      if (draft) {
        const warning = /1 次已完成训练.*进行中.*未导入/;
        assert.match(label, warning);
        const repeated = await mergeBackup(db, parseBackup(JSON.stringify(incoming)));
        assert.equal(repeated.workouts, 0);
        assert.match(mergeSummaryLabel(repeated), warning);
        assert.doesNotMatch(mergeSummaryLabel(repeated), /都已存在/);
      } else assert.doesNotMatch(label, /未导入/);
    }
  });
}

test('a custom ID cannot capture a built-in exercise link in either input order', async t => {
  const db = await seeded(t);
  const incoming = legacyPlankBackup();
  const { exercises, plan_items } = incoming.tables;
  const custom = exercises.find(row => row.id === 'plan-plank');
  Object.assign(custom, { id: 'plank', name: '自定义支撑', isCustom: 1 });
  plan_items.find(row => row.id === 'hold').exerciseId = custom.id;
  const error = /exercises.*id.*冲突/;
  for (const order of [exercises, exercises.toReversed()]) {
    incoming.tables.exercises = order;
    assert.throws(() => parseBackup(JSON.stringify(incoming)), error);
    await rejectedBeforeWrite(db, () => importBackup(db, incoming), error);
    await rejectedBeforeWrite(db, () => mergeBackup(db, incoming), error);
  }
});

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
    assert.deepEqual({ ...storedSet }, { ...legacySet, completed: 1, unit: 'reps', restSeconds: 90, kind: 'working', rpe: null, targetReps: null });
    assert.equal((await db.getFirstAsync('SELECT weeklyGoal FROM training_preferences')).weeklyGoal, fixture.weeklyGoal);
    await undoLastImport(db);
    assert.deepEqual(await contents(db), before);
    assert.deepEqual(await db.getAllAsync('PRAGMA foreign_key_check'), []);
  });
}

test('replace rejects an invalid end date after a draft and preserves the local plan, draft and history', async t => {
  const local = structuredClone(fixture);
  const { workouts, workout_sets } = local.tables;
  workouts.unshift({ ...workouts[0], id: 'draft', endedAt: null, note: '本地草稿' });
  workout_sets.push({ ...workout_sets[0], id: 'draft-set', workoutId: 'draft', completed: 0 });
  const db = await seeded(t, local);

  const incoming = structuredClone(local);
  const [draft, finished] = incoming.tables.workouts;
  incoming.tables.plans[0].name = '导入计划';
  draft.note = '导入草稿';
  finished.note = '导入历史';
  incoming.tables.workouts.push({ ...finished, id: 'tail' });
  const validEnd = finished.endedAt;
  // A null end is valid for the draft. Date.parse alone rolls November 31 into December.
  finished.endedAt = '2026-11-31T08:30:00.000Z';
  const error = /workouts.*endedAt/;
  assert.throws(() => parseBackup(JSON.stringify(incoming)), error);
  await rejectedBeforeWrite(db, () => importBackup(db, incoming), error);

  finished.endedAt = validEnd;
  await importBackup(db, parseBackup(JSON.stringify(incoming)));
  const restored = parseBackup(JSON.stringify(await exportBackup(db)));
  assert.deepEqual({ ...restored, exportedAt: incoming.exportedAt }, incoming);
});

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
