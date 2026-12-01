import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
// Run the real browser transaction module on Node builds without built-in TS stripping.
const text = readFileSync(new URL('../src/lib/write-transaction.web.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const { withWriteTransaction } = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));
test('browser writes cannot interleave and a failed write does not block the next transaction', async () => {
  const events = [];
  const db = { withTransactionAsync: async callback => { events.push('begin'); try { await callback(); events.push('commit'); } catch (error) { events.push('rollback'); throw error; } } };
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const first = withWriteTransaction(db, async transaction => { assert.equal(transaction, db); events.push('first'); await held; });
  const second = withWriteTransaction(db, async () => { events.push('second'); throw Error('write failed'); });
  const failed = assert.rejects(second, /write failed/);
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(events, ['begin', 'first']);
  release(); await first; await failed;
  await withWriteTransaction(db, async () => events.push('third'));
  assert.deepEqual(events, ['begin','first','commit','begin','second','rollback','begin','third','commit']);
});
