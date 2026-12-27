import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadSource } from '../scripts/qa/load-source.mjs';

const { exportBackup, importBackup, mergeBackup, parseBackup, undoLastImport } = loadSource(resolve('src/lib/backup.ts'));
const { migrate } = loadSource(resolve('src/lib/database.ts'));

const file = readFileSync(new URL('./fixtures/backup-v3.0.0.json', import.meta.url), 'utf8');
const legacy = '2026-11-21T16:00:00+0800';

async function openDatabase(t) {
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
  return db;
}

for (const [mode, restore] of [['replace', importBackup], ['merge', mergeBackup]]) {
  test(`${mode} snapshots and restores a v1 workout with its original compact offset`, async t => {
    const db = await openDatabase(t);
    const incoming = parseBackup(file);
    await importBackup(db, incoming);
    // Seed the old local value independently of today's parser, then run startup again.
    await db.runAsync('UPDATE workouts SET startedAt = ?', legacy);
    await migrate(db);
    const snapshots = () => db.getAllAsync('SELECT * FROM backup_snapshots ORDER BY rowid');
    const older = await snapshots();
    const before = await exportBackup(db);
    incoming.tables.food_entries[0].id = 'added';
    await restore(db, incoming);
    const saved = await snapshots();
    assert.equal(saved.length, older.length + 1);
    assert.equal(saved.at(-1).reason, mode);
    assert.equal(parseBackup(saved.at(-1).payload).tables.workouts[0].startedAt, legacy);
    const after = await exportBackup(db);
    assert.equal(after.tables.workouts[0].startedAt, mode === 'merge' ? legacy : incoming.tables.workouts[0].startedAt);
    assert.ok(after.tables.food_entries.some(row => row.id === 'added'));
    await undoLastImport(db);
    assert.deepEqual((await exportBackup(db)).tables, before.tables);
    assert.deepEqual(await snapshots(), older);
  });
}

test('v1 compact offsets preserve the written time and still require a valid day, hour and minute', () => {
  const backup = JSON.parse(file);
  const parse = startedAt => {
    backup.tables.workouts[0].startedAt = startedAt;
    return parseBackup(JSON.stringify(backup)).tables.workouts[0].startedAt;
  };
  for (const value of [legacy, '2024-02-29T23:45:00.5-0330']) assert.equal(parse(value), value);
  for (const value of ['2026-02-29T00:15:00+0800', '2026-11-21T16:00:00+2400', '2026-11-21T16:00:00-0860',
    '2026-11-21T16:00:00+800', '2026-11-21T16:00:00+08000']) {
    assert.throws(() => parse(value), /startedAt/, value);
  }
});
