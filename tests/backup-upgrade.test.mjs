import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadSource } from '../scripts/qa/load-source.mjs';

const { exportBackup, importBackup, latestSnapshot, mergeBackup, parseBackup, undoLastImport } = loadSource(resolve('src/lib/backup.ts'));
const { exportAccountState, hydrateAccountState } = loadSource(resolve('src/lib/account-state.ts'));
const { migrate, SCHEMA_VERSION } = loadSource(resolve('src/lib/database.ts'));
const { catalogExercises } = loadSource(resolve('src/lib/builtin-exercises.ts'));
const { formatWeight } = loadSource(resolve('src/lib/units.ts'));
const { buildTrainingProgress } = loadSource(resolve('src/lib/training-progress.ts'));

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

for (const [step, point, after] of [
  [1, 'adding columns', /ALTER TABLE workout_sets ADD COLUMN unit/i],
  [2, 'rewriting exercise links'],
  [3, 'writing user_version before commit', /PRAGMA user_version\s*=\s*3\b/i],
]) {
  test(`interrupted migration ${step} while ${point} resumes on disk with the same export`, async t => {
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

    await withDatabaseFile(filename, async sql => {
      sql.exec(legacySchema);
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
    });
    await withDatabaseFile(filename, async sql => {
      // Inspect before retry so idempotent DDL cannot hide a partially committed step.
      assert.deepEqual(diskState(sql), committed[step - 1]);
      assert.deepEqual(await upgradeAndExport(sql), clean);
    });
    await withDatabaseFile(filename, async sql => {
      assert.deepEqual(await upgradeAndExport(sql), clean);
    });
  });
}
