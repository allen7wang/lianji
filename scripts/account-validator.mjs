import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const { migrate } = require('./src/lib/database.js');
const { parseBackup } = require('./src/lib/backup.js');
const { exportAccountState, hydrateAccountState, stateFromBackup } = require('./src/lib/account-state.js');

// Production uses the same migrations, relational schema and backup implementation
// as the web and native app. Validation never opens a production data file.
async function withFreshDatabase(task) {
  const native = new DatabaseSync(':memory:');
  const transaction = async callback => {
    native.exec('BEGIN IMMEDIATE');
    try { await callback(); native.exec('COMMIT'); }
    catch (error) { native.exec('ROLLBACK'); throw error; }
  };
  const db = {
    execAsync: async sql => native.exec(sql),
    getAllAsync: async (sql, ...args) => native.prepare(sql).all(...args),
    getFirstAsync: async (sql, ...args) => native.prepare(sql).get(...args) ?? null,
    runAsync: async (sql, ...args) => native.prepare(sql).run(...args),
    withTransactionAsync: async callback => transaction(callback),
    withExclusiveTransactionAsync: async callback => transaction(() => callback(db)),
  };
  try {
    // Default plans have deterministic timestamps in every worker.
    const originalNow = Date.now;
    Date.now = () => Date.parse('2000-01-01T00:00:00Z');
    try { await migrate(db); } finally { Date.now = originalNow; }
    const result = await task(db);
    assert.equal(native.prepare('PRAGMA quick_check').get().quick_check,'ok');
    assert.equal(native.prepare('PRAGMA foreign_key_check').all().length,0);
    return result;
  } finally { native.close(); }
}
const ordinaryJSON = value => JSON.parse(JSON.stringify(value));
async function canonical(state) {
  return withFreshDatabase(async db => {
    await hydrateAccountState(db,state);
    return ordinaryJSON(await exportAccountState(db));
  });
}
async function validate(state) {
  const normalized = await canonical(state);
  // Reject lossy/unknown fields instead of silently dropping data.
  assert.deepEqual(normalized,state);
  for (const snapshot of state.snapshots) {
    const data = await canonical(stateFromBackup(snapshot.backup));
    assert.deepEqual(data.backup,snapshot.backup);
  }
  return normalized;
}
const command=process.argv[2];
try {
  let state;
  if (command==='initial') state=await withFreshDatabase(db=>exportAccountState(db));
  else {
    const raw=readFileSync(0,'utf8');
    if (command==='validate') state=await validate(JSON.parse(raw));
    else if (command==='import') {
      const backup=parseBackup(raw);
      state=await canonical(stateFromBackup(backup));
      await validate(state);
    } else throw new Error('Unknown command');
  }
  process.stdout.write(JSON.stringify(state));
} catch {
  process.stderr.write('Invalid Lianji account state.\n');
  process.exitCode=1;
}
