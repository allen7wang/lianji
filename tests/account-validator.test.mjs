import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const output = mkdtempSync(join(tmpdir(), 'lianji-account-test-'));
let initial;
// Keep the CLI's real stdin/stdout contract even where child-process pipes are unavailable.
function runNode(args, input = '') {
  const stdin = join(output, 'stdin.json');
  const stdout = join(output, 'stdout.json');
  const stderr = join(output, 'stderr.txt');
  writeFileSync(stdin, input);
  const stdio = [openSync(stdin, 'r'), openSync(stdout, 'w'), openSync(stderr, 'w')];
  try {
    const result = spawnSync(process.execPath, args, { stdio });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    return { status: result.status, stdout: readFileSync(stdout, 'utf8'), stderr: readFileSync(stderr, 'utf8') };
  } finally {
    stdio.forEach(fd => closeSync(fd));
  }
}
const run = (command, state) => runNode([join(output, 'account-validator.mjs'), command], JSON.stringify(state));
function valid(command,state) {
  const result=run(command,state);
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}
function invalid(state) { assert.notEqual(run('validate',state).status,0); }
before(() => {
  const built = runNode(['scripts/build-account-validator.mjs', output]);
  assert.equal(built.status,0,built.stderr);
  initial=valid('initial');
});
after(()=>rmSync(output,{recursive:true,force:true}));

test('default accounts contain only shared starter data; canonical validation preserves every table',()=>{
  assert.equal(initial.backup.tables.plans.length,3);
  assert.equal(initial.backup.tables.workouts.length,0);
  assert.deepEqual(valid('initial'),initial);
  assert.deepEqual(valid('validate',initial),initial);
});
test('valid workout, set, scheduled plan, favorite and account preferences survive round trip',()=>{
  const state=structuredClone(initial), t=state.backup.tables;
  const plan=t.plans[0], exercise=t.exercises[0], now='2026-12-01T00:00:00.000Z';
  t.workouts.push({id:'account-test-workout',planId:plan.id,name:'Test workout',startedAt:now,endedAt:now,note:''});
  t.workout_sets.push({id:'account-test-set',workoutId:'account-test-workout',exerciseId:exercise.id,sortOrder:0,setNumber:1,weight:0,reps:1,completed:1,unit:'reps',restSeconds:90,kind:'working',rpe:null});
  state.backup.schedule=[{day:'2026-12-01',planId:plan.id}];
  state.backup.favoritePlanIds=[plan.id];
  state.backup.preferences.weightUnit='lb';
  assert.deepEqual(valid('validate',state),state);
  assert.deepEqual(valid('import',state.backup),state);
});
test('snapshots and active countdown are validated and survive reload',()=>{
  const state=structuredClone(initial), t=state.backup.tables;
  t.workouts.push({id:'active-workout',planId:null,name:'Test',startedAt:'2026-12-01T00:00:00Z',endedAt:null,note:''});
  state.timer={kind:'rest',label:'Test',workoutId:'active-workout',exerciseId:t.exercises[0].id,startedAt:1,deadline:1000,notificationId:null};
  state.snapshots=[{id:'snapshot',createdAt:'2026-12-01T00:00:00Z',reason:'merge',backup:initial.backup}];
  assert.deepEqual(valid('validate',state),state);
});
test('malformed relational records are rejected rather than silently dropped',()=>{
  const state=structuredClone(initial);
  state.backup.tables.plan_items[0].exerciseId='missing';
  invalid(state);
  const extra=structuredClone(initial);
  extra.backup.tables.plans[0].unrecognized='unexpected';
  invalid(extra);
  const duplicate=structuredClone(initial);
  duplicate.backup.tables.exercises.push(duplicate.backup.tables.exercises[0]);
  invalid(duplicate);
});
