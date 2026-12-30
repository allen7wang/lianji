import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadSource } from '../scripts/qa/load-source.mjs';

const { exportBackup, importBackup, latestSnapshot, mergeBackup, parseBackup, undoLastImport } = loadSource(resolve('src/lib/backup.ts'));
const { exportAccountState, hydrateAccountState } = loadSource(resolve('src/lib/account-state.ts'));
const { migrate, SCHEMA_VERSION } = loadSource(resolve('src/lib/database.ts'));
const { catalogExercises } = loadSource(resolve('src/lib/builtin-exercises.ts'));
const { formatWeight } = loadSource(resolve('src/lib/units.ts'));
const { buildTrainingProgress } = loadSource(resolve('src/lib/training-progress.ts'));
const { repeatWorkoutFromHistory, updateWorkoutSet } = loadSource(resolve('src/lib/workout-storage.ts'));

// Run only in the child, before registering any tests.
if (process.argv[2] === '--exit-at-link-commit') {
  await exitAtLinkCommit(process.argv[3], process.argv[4]);
}

// Synthetic export from v3.0.0 (fb78d30), with a fixed exportedAt. Both releases use
// backup v1 and SQLite user_version 3. File order deliberately differs from training order.
const file = readFileSync(new URL('./fixtures/backup-v3.0.0.json', import.meta.url), 'utf8');
const original = JSON.parse(file);

function adapter(sql) {
  async function transaction(task) {
    sql.exec('BEGIN IMMEDIATE');
    try {
      await task();
      sql.exec('COMMIT');
    } catch (error) {
      sql.exec('ROLLBACK');
      throw error;
    }
  }
  const db = {
    execAsync: async query => sql.exec(query),
    runAsync: async (query, ...args) => sql.prepare(query).run(...args),
    getAllAsync: async (query, ...args) => sql.prepare(query).all(...args),
    getFirstAsync: async (query, ...args) => sql.prepare(query).get(...args) ?? null,
    withTransactionAsync: transaction,
    withExclusiveTransactionAsync: task => transaction(() => task(db)),
  };
  return db;
}

async function openDatabase(t) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const db = adapter(sql);
  await migrate(db);
  return db;
}

// Compare every stored field independent of SELECT * row order and the time of re-export.
function contents(backup) {
  const copy = structuredClone(backup);
  delete copy.exportedAt;
  for (const rows of Object.values(copy.tables)) rows.sort((a, b) => a.id.localeCompare(b.id));
  return copy;
}

test('3.0.0 v1 export survives restore, startup migration and a second restore on a fresh database', async t => {
  const db = await openDatabase(t);
  await importBackup(db, parseBackup(file));
  assert.deepEqual(contents(await exportBackup(db)), contents(original));
  assert.equal((await db.getFirstAsync('PRAGMA user_version')).user_version, 3);

  // Startup adds missing catalog entries even when there is no schema step to run.
  await migrate(db);
  const expected = structuredClone(original);
  expected.tables.exercises.push(...catalogExercises.map(exercise => ({ ...exercise, isCustom: 0 })));
  const upgraded = await exportBackup(db);
  assert.deepEqual(contents(upgraded), contents(expected));
  const fresh = await openDatabase(t);
  await importBackup(fresh, parseBackup(JSON.stringify(upgraded)));
  const restored = await exportBackup(fresh);
  assert.deepEqual(contents(restored), contents(expected));
  assert.deepEqual(await fresh.getAllAsync('PRAGMA foreign_key_check'), []);

  const items = await fresh.getAllAsync('SELECT exerciseId FROM plan_items WHERE planId = ? ORDER BY sortOrder', 'p');
  assert.deepEqual(items.map(row => row.exerciseId), ['test-press', 'plank']);
  const sets = await fresh.getAllAsync(`
    SELECT s.* FROM workout_sets s JOIN workouts w ON w.id = s.workoutId
    WHERE w.planId = ? ORDER BY s.sortOrder, s.setNumber, s.id`, 'p');
  assert.deepEqual(sets.map(row => row.id), ['warm', 'main', 'timed']);
  assert.equal(formatWeight(sets[1].weight, restored.preferences.weightUnit), '100 lb');
  const { sessions } = buildTrainingProgress(restored.tables.workouts, sets);
  assert.equal(sessions[0].completedSets, 3);
  assert.equal(sessions[0].volume, 45.3592 * 5);
  assert.equal(sessions[0].timedSeconds, 35);
});

test('compact v1 re-export keeps sparse IDs, empty workouts and zero values across two restores', async t => {
  const legacy = structuredClone(original);
  const { exercises, plans, workouts, workout_sets } = legacy.tables;
  // A weighted custom variant shares the built-in's name, but not its ID or equipment.
  const custom = exercises.find(row => row.isCustom);
  custom.name = '平板支撑';
  plans[0].note = '';
  Object.assign(workouts[0], {
    id: '42', startedAt: '2026-11-21T16:00:00+0800', endedAt: '2026-11-21T16:30:00+0800',
    note: '  负重，慢放\n第二组 "保持"  ',
  });
  workouts.push(
    { id: '7', planId: null, name: '空训练', startedAt: '2026-11-20', endedAt: '2026-11-20', note: '' },
    { id: '0', name: '自由训练', startedAt: '2026-11-19T09:00:00-0330', endedAt: '2026-11-19T09:30:00-0330', note: '未做完' },
  );
  for (const set of workout_sets) set.workoutId = '42';
  // IDs are opaque strings. Interleave the two workouts and leave gaps in the set numbers.
  workout_sets.splice(1, 0,
    { id: '003', workoutId: '0', exerciseId: custom.id, sortOrder: 0, setNumber: 9, weight: 12.75, reps: 47, unit: 'seconds', completed: 1 },
    { id: '3', workoutId: '0', exerciseId: custom.id, sortOrder: 0, setNumber: 1, weight: 50, reps: 0, completed: true, restSeconds: 0 },
    { id: '91', workoutId: '0', exerciseId: custom.id, sortOrder: 0, setNumber: 4, weight: 0, reps: 0, completed: 0 },
  );
  legacy.tables.food_entries = [];
  legacy.tables.body_entries = [
    { id: '2', recordedAt: '2026-11-21T16:00:00+0800', weight: 70, bodyFat: 0 },
    { id: '80', recordedAt: '2026-11-21T09:00:00.000Z', weight: 69 },
  ];

  const db = await openDatabase(t);
  await importBackup(db, parseBackup(JSON.stringify(legacy)));
  await migrate(db);
  const expected = structuredClone(legacy);
  expected.tables.exercises.push(...catalogExercises.map(exercise => ({ ...exercise, isCustom: 0 })));
  expected.tables.workouts.find(row => row.id === '0').planId = null;
  expected.tables.body_entries.find(row => row.id === '80').bodyFat = null;
  const defaults = { unit: 'reps', restSeconds: 90, kind: 'working', rpe: null };
  expected.tables.workout_sets = workout_sets.map(set => ({ ...defaults, ...set, completed: Number(set.completed) }));

  const compact = JSON.stringify(await exportBackup(db));
  assert.deepEqual(contents(JSON.parse(compact)), contents(expected));
  const fresh = await openDatabase(t);
  await importBackup(fresh, parseBackup(compact));
  assert.deepEqual(contents(await exportBackup(fresh)), contents(expected));
  assert.deepEqual(await fresh.getAllAsync('PRAGMA foreign_key_check'), []);
});

async function populatedDatabase(t) {
  const db = await openDatabase(t);
  const local = await exportBackup(db);
  local.tables.workouts.push({ ...original.tables.workouts[0], id: 'local', planId: null, note: '本机训练' });
  local.tables.workout_sets.push({ ...original.tables.workout_sets[0], id: 'local-set', workoutId: 'local' });
  local.tables.body_entries.push({ ...original.tables.body_entries[0], id: 'local-body', weight: 70 });
  await importBackup(db, local); // Keep a real, pre-existing undo snapshot.
  return db;
}

async function state(db) {
  return {
    backup: contents(await exportBackup(db)),
    schema: (await db.getFirstAsync('PRAGMA user_version')).user_version,
    snapshots: await db.getAllAsync('SELECT * FROM backup_snapshots ORDER BY rowid'),
    settings: await db.getAllAsync('SELECT * FROM app_settings ORDER BY key'),
  };
}

const noAdditions = { exercises: 0, plans: 0, workouts: 0, bodyEntries: 0, foodEntries: 0, schedule: 0, favorites: 0 };

for (const [scenario, options] of [
  ['different muscle and equipment', { muscle: '胸', equipment: '器械' }],
  ['different equipment', { equipment: '器械' }],
  ['different muscle', { muscle: '胸' }],
  ['unique match', { reuse: true }],
  ['old name reused after rename', { extraIncoming: { id: 'local-press', name: '单臂肩推' } }],
  ['two local matches', { extraLocal: true }],
  ['two incoming matches', { extraIncoming: { id: 'other-press' } }],
]) {
  test(`merge assigns same-name custom plans and records correctly: ${scenario}`, async t => {
    const { muscle = '肩', equipment = '哑铃', extraLocal, extraIncoming, reuse = false } = options;
    const db = await openDatabase(t);
    await db.execAsync(`
      INSERT INTO exercises VALUES ('local-press', '单臂推', '肩', '哑铃', 1);
      INSERT INTO workouts VALUES ('local', NULL, '本机训练', '2026-11-18', '2026-11-18', '本机笔记');
      INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed)
        VALUES ('local-set', 'local', 'local-press', 0, 1, 10, 8, 1);
    `);
    if (extraLocal) {
      await db.execAsync("INSERT INTO exercises VALUES ('other-press', '单臂推', '肩', '哑铃', 1)");
    }
    const before = contents(await exportBackup(db));
    const incoming = parseBackup(file);
    const press = incoming.tables.exercises.find(row => row.id === 'test-press');
    Object.assign(press, { name: '单臂推', muscle, equipment });
    if (extraIncoming) incoming.tables.exercises.push({ ...press, ...extraIncoming });
    incoming.tables.workout_sets.find(row => row.id === 'main').weight = 40;
    const text = JSON.stringify(incoming);
    const summary = await mergeBackup(db, parseBackup(text));
    const merged = contents(await exportBackup(db));
    const { exercises, plan_items, workouts, workout_sets } = merged.tables;
    const { byExercise } = buildTrainingProgress(workouts, workout_sets);
    const expectedId = reuse ? 'local-press' : press.id;
    assert.deepEqual({
      plan: plan_items.find(row => row.id === 'press').exerciseId,
      history: workout_sets.filter(row => row.workoutId === 'w' && row.id !== 'timed').map(row => row.exerciseId),
      best: ['local-press', press.id].map(id => byExercise.get(id)?.best.weight.weight),
    }, { plan: expectedId, history: [expectedId, expectedId], best: reuse ? [40, undefined] : [10, 40] });
    const added = reuse ? [] : incoming.tables.exercises.filter(e => e.isCustom && e.id !== 'local-press');
    assert.equal(summary.exercises, added.length);
    const expected = [...before.tables.exercises.filter(e => e.isCustom), ...added];
    assert.deepEqual(exercises.filter(e => e.isCustom), expected.sort((a, b) => a.id.localeCompare(b.id)));
    assert.deepEqual(workout_sets.filter(row => row.workoutId === 'local'), before.tables.workout_sets);
    assert.deepEqual(await mergeBackup(db, parseBackup(text)), noAdditions);
    assert.deepEqual(contents(await exportBackup(db)), merged);
  });
}

test('merge rejects a shared ID that would bind a custom exercise to a built-in across databases', async t => {
  const stock = await openDatabase(t);
  const custom = await openDatabase(t);
  const incoming = parseBackup(file);
  const { exercises, plan_items, workout_sets } = incoming.tables;
  exercises.find(e => e.id === 'test-press').id = 'barbell_bench';
  for (const row of [...plan_items, ...workout_sets]) {
    if (row.exerciseId === 'test-press') row.exerciseId = 'barbell_bench';
  }
  await importBackup(custom, incoming);
  for (const [target, source] of [[stock, custom], [custom, stock]]) {
    const before = await state(target);
    await assert.rejects(mergeBackup(target, await exportBackup(source)), /自定义动作.*内置动作.*冲突/);
    assert.deepEqual(await state(target), before);
  }
});

test('undo of a repeated v1 merge preserves local edits when the clock moves back', async t => {
  const db = await openDatabase(t);
  await importBackup(db, parseBackup(file), { snapshot: false });
  const now = Date.parse('2026-12-20T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  assert.deepEqual(await mergeBackup(db, parseBackup(file)), noAdditions);
  assert.deepEqual(contents(await exportBackup(db)), contents(original));

  await db.execAsync(`
    UPDATE exercises SET name = '本机推举' WHERE id = 'test-press';
    UPDATE plan_items SET reps = 8 WHERE id = 'press';
    UPDATE workout_sets SET weight = 60 WHERE id = 'main';
    UPDATE body_entries SET weight = 70 WHERE id = 'b';
    UPDATE food_entries SET portion = '半份' WHERE id = 'f';
  `);
  const edited = await state(db);
  t.mock.timers.setTime(now - 60_000);
  assert.deepEqual(await mergeBackup(db, parseBackup(file)), noAdditions);
  assert.deepEqual(contents(await exportBackup(db)), edited.backup);
  await undoLastImport(db);
  const restored = await state(db);
  const { workouts, workout_sets } = restored.backup.tables;
  assert.equal(buildTrainingProgress(workouts, workout_sets).sessions[0].volume, 300);
  assert.deepEqual(restored, edited);
});

test('the last three v1 merges stay in import order through pruning and offline reload', async t => {
  const db = await openDatabase(t);
  await importBackup(db, parseBackup(file), { snapshot: false });
  const now = Date.parse('2026-12-20T10:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  for (const [i, weight] of [50, 55, 60, 65].entries()) {
    t.mock.timers.setTime(now - i * 60_000);
    await db.runAsync("UPDATE workout_sets SET weight = ? WHERE id = 'main'", weight);
    await mergeBackup(db, parseBackup(file));
  }
  const mainWeight = backup => backup.tables.workout_sets.find(set => set.id === 'main').weight;
  const saved = await exportAccountState(db);
  assert.deepEqual(saved.snapshots.map(row => mainWeight(row.backup)), [55, 60, 65]);
  const fresh = await openDatabase(t);
  await hydrateAccountState(fresh, saved);
  for (const snapshot of saved.snapshots.toReversed()) {
    assert.equal((await latestSnapshot(fresh)).id, snapshot.id);
    await undoLastImport(fresh);
    assert.equal(mainWeight(await exportBackup(fresh)), mainWeight(snapshot.backup));
  }
  assert.equal(await latestSnapshot(fresh), null);
});

test('v1 merge restores a deleted exercise for new records without reviving removed items or sets in existing ones', async t => {
  const db = await openDatabase(t);
  await importBackup(db, parseBackup(file));
  await db.execAsync(`
    DELETE FROM plan_items WHERE exerciseId = 'test-press';
    DELETE FROM workout_sets WHERE exerciseId = 'test-press';
    DELETE FROM exercises WHERE id = 'test-press';
    UPDATE plans SET name = '本机计划' WHERE id = 'p';
    UPDATE workouts SET note = '本机笔记' WHERE id = 'w';
    UPDATE plan_items SET id = 'shared-item', reps = 50 WHERE id = 'hold';
    UPDATE workout_sets SET id = 'shared-set', reps = 45 WHERE id = 'timed';
  `);
  const before = await state(db);
  const incoming = parseBackup(file);
  const { plans, plan_items, workouts, workout_sets } = incoming.tables;
  const plan = { ...plans[0], id: 'old-plan' };
  const workout = { ...workouts[0], id: 'old-workout', planId: plan.id, startedAt: '2026-11-18', endedAt: '2026-11-18' };
  const item = { ...plan_items.find(row => row.id === 'press'), id: 'shared-item', planId: plan.id };
  const main = { ...workout_sets.find(row => row.id === 'main'), id: 'shared-set', workoutId: workout.id };
  const warm = { ...workout_sets.find(row => row.id === 'warm'), id: 'old-warm', workoutId: workout.id };
  plans.push(plan);
  plan_items.push(item);
  workouts.push(workout);
  workout_sets.push(main, warm);
  incoming.schedule.push({ day: '2026-11-18', planId: plan.id });
  incoming.favoritePlanIds.push(plan.id);
  const text = JSON.stringify(incoming);
  assert.deepEqual(await mergeBackup(db, parseBackup(text)), {
    ...noAdditions, exercises: 1, plans: 1, workouts: 1, schedule: 1, favorites: 1,
  });
  const merged = await state(db);
  const rows = merged.backup.tables;
  // Only the new children need fresh IDs. Compare every other field, including local edits.
  const itemId = rows.plan_items.find(row => row.planId === plan.id).id;
  const setId = rows.workout_sets.find(row => row.workoutId === workout.id && row.kind === 'working').id;
  assert.notEqual(itemId, item.id);
  assert.notEqual(setId, main.id);
  const expected = structuredClone(before.backup);
  expected.tables.exercises.push(original.tables.exercises.find(row => row.id === 'test-press'));
  expected.tables.plans.push(plan);
  expected.tables.plan_items.push({ ...item, id: itemId });
  expected.tables.workouts.push(workout);
  expected.tables.workout_sets.push({ ...main, id: setId }, warm);
  expected.schedule.unshift({ day: '2026-11-18', planId: plan.id });
  expected.favoritePlanIds.unshift(plan.id);
  assert.deepEqual(merged.backup, contents(expected));
  assert.deepEqual(await db.getAllAsync('PRAGMA foreign_key_check'), []);
  const { sessions, byExercise } = buildTrainingProgress(rows.workouts, rows.workout_sets);
  assert.deepEqual(sessions.map(s => [s.workout.id, s.completedSets, s.volume, s.timedSeconds]), [
    ['w', 1, 0, 45], [workout.id, 2, 45.3592 * 5, 0],
  ]);
  assert.equal(byExercise.get('test-press').best.weight.workout.id, workout.id);
  assert.deepEqual(await mergeBackup(db, parseBackup(text)), noAdditions);
  assert.deepEqual(contents(await exportBackup(db)), merged.backup);
  await undoLastImport(db);
  assert.deepEqual(await state(db), merged);
  await undoLastImport(db);
  assert.deepEqual(await state(db), before);
});

test('v1 merge rejects a missing exercise even if the device still has that ID', async t => {
  const db = await openDatabase(t);
  await importBackup(db, parseBackup(file));
  const before = await state(db);
  for (const table of ['plan_items', 'workout_sets']) {
    const broken = parseBackup(file);
    broken.tables.exercises = broken.tables.exercises.filter(row => row.id !== 'test-press');
    const other = table === 'plan_items' ? 'workout_sets' : 'plan_items';
    broken.tables[other] = broken.tables[other].filter(row => row.exerciseId !== 'test-press');
    const error = new RegExp(`${table}.*exerciseId`);
    assert.throws(() => parseBackup(JSON.stringify(broken)), error);
    await assert.rejects(mergeBackup(db, broken), error);
    assert.deepEqual(await state(db), before);
  }
});

test('3.0.0 compact offsets and linked IDs survive disk restarts, replacement and undo', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'lianji-upgrade-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, 'upgrade.sqlite');
  async function launch(task) {
    const sql = new DatabaseSync(filename);
    try {
      const db = adapter(sql);
      await migrate(db);
      const result = await task(db);
      assert.deepEqual(await db.getAllAsync('PRAGMA foreign_key_check'), []);
      assert.equal((await db.getFirstAsync('PRAGMA quick_check')).quick_check, 'ok');
      return result;
    } finally {
      sql.close();
    }
  }

  const legacy = structuredClone(original);
  const { workouts, workout_sets, exercises } = legacy.tables;
  Object.assign(workouts[0], { startedAt: '2026-11-21T16:00:00+0800', endedAt: '2026-11-21T16:30:00+0800' });
  workouts.push({ ...workouts[0], id: 'west', planId: null, startedAt: '2026-11-20T22:30:00-0330', endedAt: '2026-11-20T23:00:00-0330' });
  exercises.push({ ...exercises.find(row => row.isCustom), id: 'west-press', name: '合成单臂推举' });
  workout_sets.push({ ...workout_sets.find(row => row.id === 'main'), id: 'west-set', workoutId: 'west', exerciseId: 'west-press', setNumber: 1 });

  await launch(db => importBackup(db, parseBackup(JSON.stringify(legacy))));
  const upgraded = await launch(state);
  assert.equal(upgraded.schema, 3);
  const catalog = catalogExercises.map(exercise => ({ ...exercise, isCustom: 0 }));
  exercises.push(...catalog);
  assert.deepEqual(upgraded.backup, contents(legacy));

  // Replace with the unmodified export, which lacks the second workout, set and custom exercise.
  await launch(async db => {
    assert.deepEqual(await state(db), upgraded);
    await importBackup(db, parseBackup(file));
    assert.deepEqual(contents(await exportBackup(db)), contents(original));
  });
  await launch(async db => {
    const restored = await state(db);
    const expected = structuredClone(original);
    expected.tables.exercises.push(...catalog);
    assert.deepEqual(restored.backup, contents(expected));
    assert.equal(restored.snapshots.length, upgraded.snapshots.length + 1);
    assert.deepEqual(contents(parseBackup(restored.snapshots.at(-1).payload)), upgraded.backup);
    await undoLastImport(db);
    assert.deepEqual(await state(db), upgraded);
  });
  assert.deepEqual(await launch(state), upgraded);
});

test('startup rejects a newer schema before filling the exercise catalog', async t => {
  const db = await openDatabase(t);
  await importBackup(db, parseBackup(file));
  // Change only the version marker. No assumptions about the shape of a future database.
  await db.execAsync(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  const before = await state(db);
  const writes = await db.getFirstAsync('SELECT total_changes() AS count');
  await assert.rejects(migrate(db), /数据库版本.*不兼容/);
  assert.deepEqual(await db.getFirstAsync('SELECT total_changes() AS count'), writes);
  assert.deepEqual(await state(db), before);
});

test('truncated, incompatible and damaged files leave the existing training and undo history intact', async t => {
  const db = await populatedDatabase(t);
  const before = await state(db);
  const restore = async text => importBackup(db, parseBackup(text));
  await assert.rejects(restore(file.slice(0, -10)), /JSON/);
  await assert.rejects(restore(JSON.stringify({ ...original, version: 2 })), /不兼容/);
  const broken = structuredClone(original);
  broken.tables.workout_sets[0].workoutId = 'missing';
  await assert.rejects(restore(JSON.stringify(broken)), /workoutId/);
  await assert.rejects(restore(JSON.stringify({ ...original, exportedAt: 'damaged' })), /exportedAt/);
  const invalidDate = structuredClone(original);
  invalidDate.tables.workouts[0].startedAt = '2026-02-29T08:00:00.000Z';
  await assert.rejects(restore(JSON.stringify(invalidDate)), /startedAt/);
  assert.deepEqual(await state(db), before);
});

test('direct replace and merge recheck version and links even without SQLite foreign key enforcement', async t => {
  const db = await populatedDatabase(t);
  await db.execAsync('PRAGMA foreign_keys = OFF');
  const before = await state(db);
  const broken = parseBackup(file);
  broken.tables.workout_sets[0].workoutId = 'missing';
  for (const restore of [importBackup, mergeBackup]) {
    await assert.rejects(restore(db, { ...original, version: 2 }), /不兼容/);
    await assert.rejects(restore(db, broken), /workoutId/);
    assert.deepEqual(await state(db), before);
  }
});

test('a failure on the last table rolls back the restore and its snapshot, then retry and undo work', async t => {
  const db = await populatedDatabase(t);
  const before = await state(db);
  await db.execAsync(`CREATE TRIGGER stop_restore BEFORE INSERT ON food_entries
    BEGIN SELECT RAISE(ABORT, 'late write failure'); END`);
  await assert.rejects(importBackup(db, parseBackup(file)), /late write failure/);
  assert.deepEqual(await state(db), before);
  await db.execAsync('DROP TRIGGER stop_restore');
  await importBackup(db, parseBackup(file));
  assert.deepEqual(contents(await exportBackup(db)), contents(original));
  await undoLastImport(db);
  assert.deepEqual(await state(db), before);
  assert.deepEqual(await db.getAllAsync('PRAGMA foreign_key_check'), []);
});

const legacySchema = readFileSync(new URL('./fixtures/migration-v0.sql', import.meta.url), 'utf8');

test('startup keeps legacy plan and workout links separate when a custom exercise owns the shared ID', async t => {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  sql.exec(legacySchema.replaceAll("'custom'", "'barbell_bench'"));
  const db = adapter(sql);
  const links = () => sql.prepare(`
    SELECT x.id, e.id AS exerciseId, e.isCustom, e.equipment FROM (
      SELECT id, exerciseId FROM plan_items UNION ALL SELECT id, exerciseId FROM workout_sets
    ) x JOIN exercises e ON e.id = x.exerciseId ORDER BY x.id
  `).all().map(Object.values);
  const before = links();
  assert.deepEqual(before, [
    ['i', 'generated', 0, '杠铃'], ['s1', 'generated', 0, '杠铃'], ['s2', 'barbell_bench', 1, '自定义'],
  ]);
  for (let launch = 0; launch < 2; launch++) {
    await migrate(db);
    assert.deepEqual(links(), before);
    assert.deepEqual(await db.getAllAsync('PRAGMA foreign_key_check'), []);
  }

  const exported = await exportBackup(db);
  const fresh = await openDatabase(t);
  await importBackup(fresh, parseBackup(JSON.stringify(exported)));
  assert.deepEqual(contents(await exportBackup(fresh)), contents(exported));
  assert.deepEqual(await fresh.getAllAsync('PRAGMA foreign_key_check'), []);

  for (const [mode, restore] of [['merge', mergeBackup], ['replace', importBackup]]) {
    await restore(db, parseBackup(file));
    assert.equal((await latestSnapshot(db)).reason, mode);
    await undoLastImport(db);
    assert.deepEqual(links(), before);
    assert.deepEqual(contents(await exportBackup(db)), contents(exported));
  }
});

async function withDatabaseFile(filename, task) {
  // A new connection must enable foreign keys itself on every startup.
  const sql = new DatabaseSync(filename, { enableForeignKeyConstraints: false });
  try { return await task(sql); }
  finally { sql.close(); }
}

function diskState(sql) {
  const version = sql.prepare('PRAGMA user_version').get().user_version;
  const schema = sql.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all();
  const tables = {};
  for (const { type, name } of schema) {
    if (type === 'table') tables[name] = sql.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all();
  }
  return { version, schema, tables };
}

// Execute the SQL first so a fault tests rollback of work already done.
function afterExec(sql, observe) {
  const exec = sql.exec.bind(sql);
  sql.exec = statement => {
    exec(statement);
    observe(statement);
  };
}

function expectedUpgrade(tables) {
  const id = value => value === 'generated' ? 'barbell_bench' : value;
  const item = row => ({ ...row, exerciseId: id(row.exerciseId), unit: 'reps', restSeconds: 90 });
  return contents({
    app: 'lianji', version: 1, weeklyGoal: 0, schedule: [], favoritePlanIds: [],
    preferences: { weightUnit: 'kg', calorieGoal: 0, proteinGoal: 0 },
    tables: {
      exercises: [
        ...tables.exercises.map(row => ({ ...row, id: id(row.id) })),
        ...catalogExercises.map(row => ({ ...row, isCustom: 0 })),
      ],
      plans: tables.plans, plan_items: tables.plan_items.map(item), workouts: tables.workouts,
      workout_sets: tables.workout_sets.map(row => ({ ...item(row), kind: 'working', rpe: null })),
      body_entries: [], food_entries: [],
    },
  });
}

function checkSchema(sql) {
  assert.equal(sql.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(sql.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  // foreign_key_check alone also passes if a constraint disappears.
  const links = sql.prepare(`
    SELECT s.name, f."from", f."table", f."to", f.on_delete
    FROM sqlite_schema s JOIN pragma_foreign_key_list(s.name) f
    WHERE s.type = 'table' ORDER BY s.name, f."from"`).all();
  assert.deepEqual(links.map(Object.values), [
    ['plan_favorites', 'planId', 'plans', 'id', 'CASCADE'],
    ['plan_items', 'exerciseId', 'exercises', 'id', 'NO ACTION'],
    ['plan_items', 'planId', 'plans', 'id', 'CASCADE'],
    ['training_schedule', 'planId', 'plans', 'id', 'CASCADE'],
    ['workout_sets', 'exerciseId', 'exercises', 'id', 'NO ACTION'],
    ['workout_sets', 'workoutId', 'workouts', 'id', 'CASCADE'],
    ['workouts', 'planId', 'plans', 'id', 'SET NULL'],
  ]);
  // Check indexed columns as well as names to catch redundant indexes under new names.
  const indexes = sql.prepare(`
    SELECT s.name, s.tbl_name, i.name AS col FROM sqlite_schema s JOIN pragma_index_info(s.name) i
    WHERE s.type = 'index' AND s.sql IS NOT NULL ORDER BY s.name, i.seqno`).all();
  assert.deepEqual(indexes.map(Object.values), [
    ['idx_food_logged', 'food_entries', 'loggedAt'],
    ['idx_training_schedule_plan', 'training_schedule', 'planId'],
    ['idx_workout_sets_exercise', 'workout_sets', 'exerciseId'],
    ['idx_workout_sets_workout', 'workout_sets', 'workoutId'],
    ['idx_workouts_started', 'workouts', 'startedAt'],
  ]);
}

async function upgradeAndExport(sql) {
  const db = adapter(sql);
  await migrate(db);
  const disk = diskState(sql);
  assert.equal(disk.version, SCHEMA_VERSION);
  assert.deepEqual(disk.tables.app_settings, []);
  assert.deepEqual(disk.tables.backup_snapshots, []);
  checkSchema(sql);
  const backup = contents(parseBackup(JSON.stringify(await exportBackup(db))));
  return { disk, backup };
}

// fb78d30 already had all of step 3. Pairing earlier columns or indexes with
// its version marker is synthetic, separate from the uninterrupted upgrade.
for (const { name, columns, tables, index } of [
  { name: 'the step-2 schema', columns: 2, tables: false, index: false },
  { name: 'pre-unit plan items and sets', columns: 0, tables: true, index: true },
  { name: 'step-2 set columns', columns: 2, tables: true, index: true },
  { name: 'step-2 indexes', columns: 3, tables: true, index: false },
]) {
  test(`synthetic user_version 3 with ${name} supports first reads, writes and reopen`, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'lianji-existing-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const filename = join(directory, 'existing.sqlite');
    const control = await withDatabaseFile(join(directory, 'control.sqlite'), async sql => {
      sql.exec(legacySchema);
      afterExec(sql, statement => {
        if (statement === 'COMMIT' && sql.prepare('PRAGMA user_version').get().user_version === 2) {
          sql.prepare('VACUUM INTO ?').run(filename);
        }
      });
      return upgradeAndExport(sql);
    });
    await withDatabaseFile(filename, sql => {
      assert.equal(diskState(sql).version, 2);
      if (columns === 0) {
        // Restore the column lists from migration-v0.sql (843a6bc) on the temporary copy.
        for (const table of ['plan_items', 'workout_sets']) {
          sql.exec(`ALTER TABLE ${table} DROP COLUMN restSeconds; ALTER TABLE ${table} DROP COLUMN unit`);
        }
      }
      if (columns === 3) {
        sql.exec("ALTER TABLE workout_sets ADD COLUMN kind TEXT NOT NULL DEFAULT 'working'; ALTER TABLE workout_sets ADD COLUMN rpe REAL");
      }
      const create = name => sql.exec(control.disk.schema.find(entry => entry.name === name).sql);
      if (tables) { create('app_settings'); create('backup_snapshots'); }
      if (index) create('idx_workout_sets_exercise');
      sql.exec('PRAGMA user_version = 3');
    });

    const saved = await withDatabaseFile(filename, async sql => {
      const before = diskState(sql);
      assert.equal(before.version, SCHEMA_VERSION);
      for (const row of [before.tables.plan_items[0], before.tables.workout_sets[0]]) {
        assert.equal('unit' in row, columns !== 0);
        assert.equal('restSeconds' in row, columns !== 0);
      }
      assert.equal('kind' in before.tables.workout_sets[0], columns === 3);
      assert.equal('rpe' in before.tables.workout_sets[0], columns === 3);
      assert.equal(before.schema.some(s => s.name === 'idx_workout_sets_exercise'), index);
      const db = adapter(sql);
      await migrate(db);
      assert.equal(await latestSnapshot(db), null);
      const initial = parseBackup(JSON.stringify(await exportBackup(db)));
      const id = await repeatWorkoutFromHistory(db, 'w');
      assert.ok(id);
      const sets = await db.getAllAsync('SELECT * FROM workout_sets WHERE workoutId = ? ORDER BY sortOrder', id);
      assert.deepEqual(sets.map(s => [s.exerciseId, s.kind, s.rpe]), [['barbell_bench', 'working', null], ['custom', 'working', null]]);
      await updateWorkoutSet(db, sets[0].id, { completed: 1, rpe: 8.5 });
      assert.deepEqual(contents(initial), control.backup);
      checkSchema(sql);
      const written = diskState(sql);
      assert.equal(written.tables.workout_sets.find(s => s.id === sets[0].id).rpe, 8.5);
      return { disk: written, backup: contents(parseBackup(JSON.stringify(await exportBackup(db)))) };
    });
    await withDatabaseFile(filename, async sql => {
      assert.deepEqual(diskState(sql), saved.disk);
      const schemaVersion = sql.prepare('PRAGMA schema_version').get();
      assert.deepEqual(await upgradeAndExport(sql), saved);
      assert.deepEqual(sql.prepare('PRAGMA schema_version').get(), schemaVersion);
      assert.equal(sql.prepare('SELECT total_changes() AS count').get().count, 0);
    });
  });
}

function testMigrationRecovery(name, committedVersion, interrupt) {
  test(name, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'lianji-migration-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const filename = join(directory, 'interrupted.sqlite');

    // Record the complete schema and rows at each commit of an uninterrupted upgrade.
    const committed = [];
    const clean = await withDatabaseFile(join(directory, 'clean.sqlite'), async sql => {
      sql.exec(legacySchema);
      committed[0] = diskState(sql);
      afterExec(sql, statement => {
        if (statement === 'COMMIT') {
          const state = diskState(sql);
          committed[state.version] = state;
        }
      });
      return upgradeAndExport(sql);
    });
    assert.deepEqual(clean.backup, expectedUpgrade(committed[0].tables));

    await withDatabaseFile(filename, sql => sql.exec(legacySchema));
    await interrupt(filename);
    await withDatabaseFile(filename, async sql => {
      // Inspect before retry so idempotent DDL cannot hide a partially committed step.
      assert.deepEqual(diskState(sql), committed[committedVersion]);
      assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
      assert.deepEqual(await upgradeAndExport(sql), clean);
    });
    await withDatabaseFile(filename, async sql => {
      assert.deepEqual(diskState(sql), clean.disk);
      assert.deepEqual(await upgradeAndExport(sql), clean);
    });
  });
}

for (const [step, point, after] of [
  [1, 'adding columns', /ALTER TABLE workout_sets ADD COLUMN unit/i],
  [2, 'rewriting exercise links'],
  [3, 'writing user_version before commit', /PRAGMA user_version\s*=\s*3\b/i],
]) {
  testMigrationRecovery(`interrupted migration ${step} while ${point} resumes on disk with the same export`, step - 1,
    filename => withDatabaseFile(filename, async sql => {
      if (step === 2) {
        sql.exec(`CREATE TEMP TRIGGER interrupt_links AFTER UPDATE OF exerciseId ON workout_sets
          WHEN OLD.exerciseId = 'generated' AND NEW.exerciseId = 'barbell_bench'
          BEGIN SELECT RAISE(ABORT, 'injected interruption'); END`);
      } else {
        afterExec(sql, statement => {
          if (after.test(statement)) throw new Error('injected interruption');
        });
      }
      await assert.rejects(migrate(adapter(sql)), /injected interruption/);
    }));
}

async function exitAtLinkCommit(phase, filename) {
  assert.match(relative(tmpdir(), filename), /^lianji-migration-\w+[/\\]interrupted\.sqlite$/);
  await withDatabaseFile(filename, async sql => {
    const exec = sql.exec.bind(sql);
    sql.exec = statement => {
      if (statement !== 'COMMIT' || sql.prepare('PRAGMA user_version').get().user_version !== 2) {
        return exec(statement);
      }
      assert.equal(sql.isTransaction, true);
      assert.equal(sql.prepare("SELECT exerciseId FROM plan_items WHERE id = 'i'").get().exerciseId, 'barbell_bench');
      assert.equal(sql.prepare("SELECT exerciseId FROM workout_sets WHERE id = 's1'").get().exerciseId, 'barbell_bench');
      // Neither exit unwinds through ROLLBACK or close(). The second happens
      // after SQLite commits but before the adapter can acknowledge it.
      if (phase === 'before') process.exit(71);
      assert.equal(phase, 'after');
      exec(statement);
      assert.equal(sql.isTransaction, false);
      process.exit(72);
    };
    await migrate(adapter(sql));
    assert.fail('Migration never reached the exercise link commit');
  });
}

for (const [phase, status, version] of [['before', 71, 1], ['after', 72, 2]]) {
  testMigrationRecovery(`process exits immediately ${phase} migration 2 COMMIT without acknowledgement`, version, filename => {
    const child = spawnSync(process.execPath, [import.meta.filename, '--exit-at-link-commit', phase, filename], {
      stdio: ['ignore', 'ignore', 'inherit'],
      env: { TMPDIR: tmpdir() },
    });
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    assert.equal(child.status, status);
  });
}
