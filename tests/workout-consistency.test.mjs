import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import ts from 'typescript';

// Load the same storage operations twice, with each platform's real transaction wrapper.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith('.')) return next(specifier, context);
    if (specifier.endsWith('.json')) return { ...next(specifier, context), importAttributes: { type: 'json' } };
    if (specifier === './write-transaction' && context.parentURL.endsWith('?web')) specifier += '.web';
    const file = /\.ts(?:\?|$)/.test(specifier) ? specifier : specifier + '.ts';
    return next(file, context);
  },
  load(url, context, next) {
    if (!/\.ts(?:\?|$)/.test(url)) return next(url, context);
    // Node 22 builds can lack type stripping. Keep the platform-specific module URLs.
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    return { format: 'module', source: outputText, shortCircuit: true };
  },
});
const { migrate } = await import('../src/lib/database.ts');
const { buildTrainingProgress } = await import('../src/lib/training-progress.ts');
const { trainingReview } = await import('../src/lib/training-review.ts');
const native = await import('../src/lib/workout-storage.ts');
const web = await import('../src/lib/workout-storage.ts?web');
hooks.deregister();

async function transaction(sql, task) {
  sql.exec('BEGIN');
  try {
    await task();
    sql.exec('COMMIT');
  } catch (error) {
    sql.exec('ROLLBACK');
    throw error;
  }
}

function adapter(sql) {
  return {
    execAsync: async q => sql.exec(q),
    runAsync: async (q, ...args) => sql.prepare(q).run(...args),
    getFirstAsync: async (q, ...args) => sql.prepare(q).get(...args) ?? null,
    getAllAsync: async (q, ...args) => sql.prepare(q).all(...args),
    withTransactionAsync: task => transaction(sql, task),
  };
}

let sequence = 0;
async function fixture(t, storage) {
  const uri = storage === web ? ':memory:' : `file:workout-${++sequence}?mode=memory&cache=shared`;
  const connect = () => new DatabaseSync(uri, { enableForeignKeyConstraints: false });
  const sql = connect();
  t.after(() => { if (sql.isOpen) sql.close(); });
  assert.equal(sql.location(), null);
  const db = adapter(sql);
  if (storage === native) {
    // The exclusive handle has its own connection settings. Only the main handle ran migrate.
    db.withExclusiveTransactionAsync = async task => {
      const connection = connect();
      try { await transaction(connection, () => task(adapter(connection))); }
      finally { connection.close(); }
    };
  }
  await migrate(db);
  assert.equal(sql.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  sql.exec(`
    INSERT INTO plans VALUES ('plan', '合成计划', '保留', '2026-08-01T00:00:00Z');
    INSERT INTO plan_items (id, planId, exerciseId, sortOrder, sets, reps, weight, unit, restSeconds) VALUES
      ('press', 'plan', 'barbell_bench', 0, 3, 5, 60, 'reps', 120),
      ('hold', 'plan', 'plank', 1, 1, 30, 0, 'seconds', 0);
  `);
  return { sql, db };
}

const workout = (sql, id) => sql.prepare('SELECT * FROM workouts WHERE id = ?').get(id);
const rows = (sql, id) => sql.prepare('SELECT * FROM workout_sets WHERE workoutId = ? ORDER BY sortOrder, setNumber, id').all(id);
const snapshot = sql => ['workouts', 'workout_sets', 'plans', 'plan_items'].map(table =>
  sql.prepare(`SELECT * FROM ${table} ORDER BY id`).all());

async function finishSample(storage, db, sql) {
  const id = await storage.startWorkoutFromPlan(db, 'plan');
  for (const set of rows(sql, id)) await storage.updateWorkoutSet(db, set.id, { completed: 1, rpe: 8 });
  await storage.finishActiveWorkout(db, id, '原记录');
  return id;
}

async function reopen(t, sql) {
  // SQLite can persist the in-memory fixture without Node 24's serialize/deserialize APIs.
  const directory = mkdtempSync(join(tmpdir(), 'lianji-workout-'));
  const filename = join(directory, 'workout.sqlite');
  let fresh;
  t.after(() => {
    fresh?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  sql.prepare('VACUUM INTO ?').run(filename);
  sql.close();
  fresh = new DatabaseSync(filename, { enableForeignKeyConstraints: false });
  await migrate(adapter(fresh));
  assert.deepEqual(fresh.prepare('PRAGMA foreign_key_check').all(), []);
  return fresh;
}

// Use SQL on the stored rows as an independent check of the JS history calculations.
function checkProgress(sql) {
  const workouts = sql.prepare('SELECT * FROM workouts WHERE endedAt IS NOT NULL ORDER BY startedAt DESC').all();
  const sets = sql.prepare(`SELECT s.* FROM workout_sets s JOIN workouts w ON w.id = s.workoutId
    WHERE w.endedAt IS NOT NULL ORDER BY s.sortOrder, s.setNumber, s.id`).all();
  const progress = buildTrainingProgress(workouts, sets);
  const expected = sql.prepare(`
    SELECT w.id, COUNT(s.id) AS completedSets,
      COUNT(DISTINCT CASE WHEN s.kind = 'working' THEN s.exerciseId END) AS exerciseCount,
      SUM(CASE WHEN s.kind = 'working' AND s.unit = 'reps' THEN s.weight * s.reps ELSE 0 END) AS volume,
      SUM(CASE WHEN s.kind = 'working' AND s.unit = 'seconds' THEN s.reps ELSE 0 END) AS timedSeconds
    FROM workouts w LEFT JOIN workout_sets s ON w.id = s.workoutId AND s.completed = 1
    WHERE w.endedAt IS NOT NULL GROUP BY w.id
  `).all();
  assert.deepEqual(new Map(progress.sessions.map(({ workout, day, ...totals }) => [workout.id, totals])),
    new Map(expected.map(({ id, ...totals }) => [id, totals])));
  return progress;
}

for (const [platform, storage] of Object.entries({ native, web })) {
  test(`${platform}: a late edit failure rolls back metadata and sets, retry updates the reopened history`, async t => {
    const { sql, db } = await fixture(t, storage);
    const id = await finishSample(storage, db, sql);
    const other = await finishSample(storage, db, sql);
    const original = rows(sql, id);
    const changes = [{ weight: 80, rpe: 9.5 }, { completed: 0 }, { rpe: null }, { reps: 45 }];
    const edit = {
      name: '  修正训练  ', note: '  修正笔记  ',
      sets: original.map(({ id, weight, reps, completed }, index) => ({
        id, weight, reps, completed, ...changes[index],
      })),
    };
    const before = snapshot(sql);
    sql.exec(`CREATE TRIGGER stop_edit BEFORE UPDATE ON workout_sets
      WHEN NEW.exerciseId = 'plank'
        AND (SELECT name FROM workouts WHERE id = NEW.workoutId) = '修正训练'
        AND EXISTS (SELECT 1 FROM workout_sets WHERE workoutId = NEW.workoutId AND weight = 80)
      BEGIN SELECT RAISE(ABORT, 'late edit failure'); END`);
    await assert.rejects(storage.editFinishedWorkout(db, id, edit), /late edit failure/);
    assert.deepEqual(snapshot(sql), before);
    sql.exec('DROP TRIGGER stop_edit');
    const otherRows = rows(sql, other);
    await storage.editFinishedWorkout(db, id, edit);
    const copy = await storage.repeatWorkoutFromHistory(db, id);
    assert.equal(workout(sql, copy).name, '修正训练');
    assert.equal(workout(sql, copy).note, '');
    assert.deepEqual(rows(sql, copy).map(s => [s.weight, s.reps]), [[80, 5], [60, 5], [0, 45]]);
    await storage.updateWorkoutSet(db, rows(sql, copy)[0].id, { completed: 1, weight: 100 });
    const fresh = await reopen(t, sql);
    assert.equal(workout(fresh, id).name, '修正训练');
    assert.equal(workout(fresh, id).note, '修正笔记');
    assert.deepEqual(rows(fresh, id).map(s => ({ ...s })), original.map((s, i) => ({ ...s, ...edit.sets[i] })));
    assert.deepEqual(rows(fresh, other), otherRows);
    const { sessions, byExercise } = checkProgress(fresh);
    assert.equal(sessions.find(s => s.workout.id === id).volume, 80 * 5 + 60 * 5);
    assert.equal(byExercise.get('barbell_bench').best.weight.workout.id, id);
    assert.equal(byExercise.get('plank').best.seconds.seconds, 45);
  });

  test(`${platform}: a history deletion requires an explicit local ID and rolls back with the edit`, async t => {
    const { sql, db } = await fixture(t, storage);
    const id = await finishSample(storage, db, sql);
    const other = await finishSample(storage, db, sql);
    const [first, middle, last, hold] = rows(sql, id);
    const otherRows = rows(sql, other);
    const edit = { name: '修正训练', note: '', sets: [hold, { ...last, weight: 80 }, first] };
    const before = snapshot(sql);
    for (const deletedSetIds of [[], [middle.id, middle.id], [first.id], [otherRows[1].id]]) {
      await assert.rejects(storage.editFinishedWorkout(db, id, { ...edit, deletedSetIds }), /已变更/);
    }
    const deletion = { ...edit, deletedSetIds: [middle.id] };
    await assert.rejects(storage.editFinishedWorkout(db, id, {
      ...deletion, sets: edit.sets.map(s => ({ ...s, completed: 0 })),
    }), /至少保留/);
    sql.exec(`CREATE TRIGGER stop_history_delete AFTER DELETE ON workout_sets
      WHEN OLD.setNumber = 2 AND (SELECT name FROM workouts WHERE id = OLD.workoutId) = '修正训练'
      BEGIN SELECT RAISE(ABORT, 'interrupted delete'); END`);
    await assert.rejects(storage.editFinishedWorkout(db, id, deletion), /interrupted delete/);
    assert.deepEqual(snapshot(sql), before);
    sql.exec('DROP TRIGGER stop_history_delete');
    await storage.editFinishedWorkout(db, id, deletion);
    const fresh = await reopen(t, sql);
    assert.deepEqual(rows(fresh, id).map(s => ({ ...s })), [{ ...first }, { ...last, weight: 80 }, { ...hold }]);
    assert.deepEqual(rows(fresh, other), otherRows);
    const { sessions, byExercise } = checkProgress(fresh);
    assert.equal(sessions.find(s => s.workout.id === id).volume, 700);
    assert.equal(byExercise.get('barbell_bench').best.weight.workout.id, id);
  });

  test(`${platform}: moving an exercise, adding warm-ups and repeating preserves display order and independent rows`, async t => {
    const { sql, db } = await fixture(t, storage);
    const plan = snapshot(sql).slice(2);
    const id = await storage.startWorkoutFromPlan(db, 'plan');
    const [first, middle, last, hold] = rows(sql, id);
    await storage.moveWorkoutExercise(db, id, 'plank', -1, ['barbell_bench', 'plank']);
    await assert.rejects(storage.moveWorkoutExercise(db, id, 'plank', -1, ['barbell_bench', 'plank']), /列表已变更/);
    await storage.deleteWorkoutSet(db, middle.id);
    const before = snapshot(sql);
    sql.exec(`CREATE TRIGGER stop_warmup BEFORE INSERT ON workout_sets WHEN NEW.kind = 'warmup'
      BEGIN SELECT RAISE(ABORT, 'warmup insert failed'); END`);
    await assert.rejects(storage.appendWorkoutSet(db, id, 'barbell_bench', 'warmup'), /warmup insert failed/);
    assert.deepEqual(snapshot(sql), before);
    sql.exec('DROP TRIGGER stop_warmup');
    await storage.appendWorkoutSet(db, id, 'barbell_bench', 'warmup');
    await storage.appendWorkoutSet(db, id, 'barbell_bench', 'warmup');
    const ordered = rows(sql, id);
    assert.deepEqual(ordered.map(s => s.kind), ['working', 'warmup', 'warmup', 'working', 'working']);
    assert.deepEqual(ordered.filter(s => s.kind === 'working').map(s => s.id), [hold.id, first.id, last.id]);
    for (const s of ordered) await storage.updateWorkoutSet(db, s.id, { completed: 1, rpe: 8 });
    await storage.finishActiveWorkout(db, id, '合成训练');
    const saved = rows(sql, id);
    const [session] = checkProgress(sql).sessions;
    assert.deepEqual([session.completedSets, session.volume, session.timedSeconds], [5, 2 * 60 * 5, 30]);
    const copy = await storage.repeatWorkoutFromHistory(db, id);
    assert.ok(copy && copy !== id);
    assert.equal(await storage.repeatWorkoutFromHistory(db, id), null);
    const targets = rows(sql, copy);
    assert.deepEqual(targets.map(s => [s.exerciseId, s.setNumber, s.kind, s.weight, s.reps, s.unit, s.restSeconds]), [
      ['plank', 1, 'working', 0, 30, 'seconds', 0],
      ['barbell_bench', 1, 'warmup', 30, 5, 'reps', 120],
      ['barbell_bench', 2, 'warmup', 30, 5, 'reps', 120],
      ['barbell_bench', 3, 'working', 60, 5, 'reps', 120],
      ['barbell_bench', 4, 'working', 60, 5, 'reps', 120],
    ]);
    assert.ok(targets.every(s => s.completed === 0 && s.rpe === null && !saved.some(old => old.id === s.id)));
    assert.deepEqual(rows(sql, id), saved);
    await storage.removeWorkout(db, id, 'active');
    await storage.removeWorkout(db, copy, 'finished');
    assert.deepEqual(rows(sql, id), saved);
    assert.deepEqual(rows(sql, copy), targets);
    await storage.removeWorkout(db, id, 'finished');
    await storage.removeWorkout(db, id, 'finished');
    const fresh = await reopen(t, sql);
    assert.equal(workout(fresh, id), undefined);
    assert.deepEqual(rows(fresh, id), []);
    assert.deepEqual(rows(fresh, copy), targets);
    assert.deepEqual(snapshot(fresh).slice(2), plan);
    assert.equal(checkProgress(fresh).sessions.length, 0);
  });

  test(`${platform}: the last displayed working set supplies the target even with a trailing warm-up and sparse numbers`, async t => {
    const { sql, db } = await fixture(t, storage);
    const id = await storage.startWorkoutFromPlan(db, 'plan');
    const [first, second, last] = rows(sql, id);
    await storage.moveWorkoutExercise(db, id, 'plank', -1, ['barbell_bench', 'plank']);
    sql.prepare('UPDATE workout_sets SET setNumber = 9 WHERE id = ?').run(first.id);
    await storage.updateWorkoutSet(db, second.id, { weight: 72.5, reps: 7 });
    await storage.setWorkoutSetKind(db, last.id, 'warmup');
    const before = rows(sql, id);
    await storage.appendWorkoutSet(db, id, 'barbell_bench');
    const after = rows(sql, id);
    assert.deepEqual(after.slice(0, -1), before);
    const added = after.at(-1);
    assert.deepEqual([added.setNumber, added.weight, added.reps, added.kind], [10, 72.5, 7, 'working']);
    await storage.removeWorkout(db, id, 'active');
    assert.equal(workout(sql, id), undefined);
    assert.deepEqual(rows(sql, id), []);
  });

  test(`${platform}: a completed set needs a positive target, including partial edits and an older draft`, async t => {
    const { sql, db } = await fixture(t, storage);
    const id = await storage.startWorkoutFromPlan(db, 'plan');
    const [press, , , hold] = rows(sql, id);
    await assert.rejects(storage.finishActiveWorkout(db, id, ''), /至少完成一组/);
    await storage.updateWorkoutSet(db, press.id, { completed: 1 });
    await storage.updateWorkoutSet(db, hold.id, { reps: 0 });
    const before = snapshot(sql);
    await assert.rejects(storage.updateWorkoutSet(db, press.id, { reps: 0 }), /大于 0/);
    await assert.rejects(storage.updateWorkoutSet(db, hold.id, { completed: 1 }), /大于 0/);
    assert.deepEqual(snapshot(sql), before);

    // A draft left by the old editor can have both a valid set and a zero-second completion.
    sql.prepare('UPDATE workout_sets SET completed = 1 WHERE id = ?').run(hold.id);
    await assert.rejects(storage.finishActiveWorkout(db, id, '不能保存'), /大于 0/);
    assert.equal(workout(sql, id).endedAt, null);
    assert.equal(workout(sql, id).note, '保留');
    await storage.updateWorkoutSet(db, hold.id, { reps: 35 });
    await storage.updateWorkoutSet(db, press.id, { completed: 0, reps: 0 });
    await storage.finishActiveWorkout(db, id, '完成');
    const fresh = await reopen(t, sql);
    assert.equal(checkProgress(fresh).sessions[0].timedSeconds, 35);
    const finished = workout(fresh, id);
    const review = trainingReview([finished], rows(fresh, id), new Date(finished.endedAt), 'recent');
    assert.equal(review.sets, 1);
  });

  test(`${platform}: failure deleting a child keeps the parent, retry removes the entire session`, async t => {
    const { sql, db } = await fixture(t, storage);
    const id = await finishSample(storage, db, sql);
    const before = snapshot(sql);
    sql.exec(`CREATE TRIGGER stop_delete AFTER DELETE ON workout_sets WHEN OLD.setNumber = 2
      BEGIN SELECT RAISE(ABORT, 'child delete failed'); END`);
    await assert.rejects(storage.removeWorkout(db, id, 'finished'), /child delete failed/);
    assert.deepEqual(snapshot(sql), before);
    sql.exec('DROP TRIGGER stop_delete');
    await storage.removeWorkout(db, id, 'finished');
    assert.equal(workout(sql, id), undefined);
    assert.deepEqual(rows(sql, id), []);
    assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
  });
}

for (const [operation, event] of [['edit', 'UPDATE'], ['repeat', 'INSERT']]) {
  test(`web: a delete requested during a failing ${operation} survives that rollback`, async t => {
    const { sql, db } = await fixture(t, web);
    const id = await finishSample(web, db, sql);
    const keep = await finishSample(web, db, sql);
    const kept = workout(sql, keep);
    const sets = rows(sql, keep);
    // Signal from SQLite itself, so the delete lands between two child writes without a timer.
    const first = Promise.withResolvers();
    sql.function('first_written', () => { first.resolve(); return 1; });
    sql.exec(`
      CREATE TEMP TRIGGER written AFTER ${event} ON workout_sets WHEN NEW.setNumber = 1
        BEGIN SELECT first_written(); END;
      CREATE TEMP TRIGGER stop_write BEFORE ${event} ON workout_sets WHEN NEW.setNumber = 2
        BEGIN SELECT RAISE(ABORT, 'second write failed'); END;
    `);
    const pending = operation === 'repeat' ? web.repeatWorkoutFromHistory(db, id)
      : web.editFinishedWorkout(db, keep, { name: '修改', note: '', sets: sets.map(s => ({ ...s, weight: 50 })) });
    const failure = assert.rejects(pending, /second write failed/);
    await first.promise;
    assert.ok(sql.isTransaction);
    await Promise.all([failure, web.removeWorkout(db, id, 'finished')]);
    const fresh = await reopen(t, sql);
    assert.equal(workout(fresh, id), undefined);
    assert.deepEqual(rows(fresh, id), []);
    assert.deepEqual(workout(fresh, keep), kept);
    assert.deepEqual(rows(fresh, keep), sets);
    assert.equal(fresh.prepare('SELECT COUNT(*) AS n FROM workouts').get().n, 1);
    assert.deepEqual(checkProgress(fresh).sessions.map(s => s.workout.id), [keep]);
  });
}

test('web: simultaneous repeat requests produce just one draft', async t => {
  const { sql, db } = await fixture(t, web);
  const keep = await finishSample(web, db, sql);
  const kept = rows(sql, keep);
  const [copy, duplicate] = await Promise.all([web.repeatWorkoutFromHistory(db, keep), web.repeatWorkoutFromHistory(db, keep)]);
  assert.ok(copy);
  assert.equal(duplicate, null);
  const fresh = await reopen(t, sql);
  assert.equal(fresh.prepare('SELECT COUNT(*) AS n FROM workouts WHERE endedAt IS NULL').get().n, 1);
  assert.equal(rows(fresh, copy).length, kept.length);
  assert.deepEqual(checkProgress(fresh).sessions.map(s => s.workout.id), [keep]);
});
