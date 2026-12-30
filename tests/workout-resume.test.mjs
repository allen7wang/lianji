import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import * as jsx from 'react/jsx-runtime';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import { loadSource } from '../scripts/qa/load-source.mjs';

const source = path => fileURLToPath(new URL('../src/' + path, import.meta.url));
const lib = name => loadSource(source('lib/' + name + '.ts'));
const database = lib('database');
const empty = () => null;
const box = ({ children }) => children;
const act = fn => React.act(async () => { fn(); });
const note = '训练笔记';
const reps = '第 1 组次数';
const extra = '停顿两拍\n改用窄握';

function component(path) {
  const { outputText } = ts.transpileModule(readFileSync(source(path), 'utf8'), {
    fileName: path, compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const run = new Function('require', 'exports', outputText);
  return imports => {
    const exports = {};
    run(name => {
      assert.ok(Object.hasOwn(imports, name), 'Missing ' + name);
      return imports[name];
    }, exports);
    return exports;
  };
}
const provider = component('lib/data.tsx');
const timerProvider = component('lib/workout-timer.tsx');
const screen = component('app/workout.tsx');
const row = component('ui/workout-set-row.tsx');
const display = component('ui/set-display.tsx');

// Remount the editor without replacing its provider. Delay real SQLite results,
// not the values; the audit trigger distinguishes a late blur from a prior Back.
async function mount(t) {
  const sql = new DatabaseSync(':memory:');
  const db = {
    execAsync: async q => sql.exec(q),
    runAsync: async (q, ...args) => sql.prepare(q).run(...args),
    getFirstAsync: async (q, ...args) => sql.prepare(q).get(...args) ?? null,
    getAllAsync: async (q, ...args) => sql.prepare(q).all(...args),
    async withTransactionAsync(task) {
      sql.exec('BEGIN');
      try { await task(); sql.exec('COMMIT'); } catch (e) { sql.exec('ROLLBACK'); throw e; }
    },
    withExclusiveTransactionAsync: task => db.withTransactionAsync(() => task(db)),
  };
  await database.migrate(db);
  await database.writeDeviceSettings(db, { restNotifications: true, haptics: true });
  sql.exec(`INSERT INTO workouts VALUES ('w',NULL,'合成训练','2026-01-02T00:00:00Z',NULL,'初始');
    INSERT INTO workout_sets (id,workoutId,exerciseId,sortOrder,setNumber,weight,reps,completed)
      VALUES ('s','w','pull_up',0,1,0,6,1);
    CREATE TABLE changes(done INTEGER, note TEXT);
    CREATE TRIGGER audit AFTER UPDATE OF note ON workouts BEGIN
      INSERT INTO changes VALUES (NEW.endedAt IS NOT NULL, NEW.note);
    END;`);
  const changes = () => sql.prepare('SELECT * FROM changes ORDER BY rowid').all().map(c => [c.done, c.note]);
  const alerts = [], routes = [], controls = new Map(), state = {}, cancelled = [];
  function Control(props) {
    const key = props.accessibilityLabel ?? props.label;
    React.useLayoutEffect(() => {
      controls.set(key, props);
      return () => { controls.delete(key); };
    });
    return null;
  }
  const theme = { makeStyles: () => () => ({}), useTheme: () => ({ c: {} }), type: {}, space: {}, radius: {} };
  const components = { Button: Control, Card: box, Txt: empty, IconButton: Control, Empty: empty, Metric: empty, ExercisePicker: empty, Sheet: empty };
  const imports = {
    react: React, 'react/jsx-runtime': jsx, 'expo-sqlite': { useSQLiteContext: () => db },
    'react-native': { View: box, TextInput: Control, Pressable: Control, ScrollView: box, KeyboardAvoidingView: box, Platform: {},
      AppState: { currentState: 'active', addEventListener: () => ({ remove: empty }) },
      Alert: { alert: (title, message, buttons) => alerts.push({ title, message, buttons }) } },
    '@expo/vector-icons': { Ionicons: empty }, './theme': theme, './components': components,
    './database': database, './write-transaction': lib('write-transaction'), './types': lib('types'),
    './identity-account': { isAccountEdition: () => false, accountWrite: (_, task) => task() },
    '@/lib/types': lib('types'), '@/lib/units': lib('units'), '@/lib/training-progress': lib('training-progress'),
  };
  const data = provider({ ...imports, './workout-storage': lib('workout-storage'), './backup': lib('backup'),
    './health': {}, './meal-copy': {}, './plan-load-review': {}, './import-plan-template': {} });
  const alarm = Promise.withResolvers(), buzz = t.mock.fn();
  const timers = timerProvider({ ...imports, './data': data, './feedback': { haptic: { success: buzz } },
    './notifications': { scheduleTimerNotification: () => alarm.promise, cancelTimerNotification: id => cancelled.push(id) } });
  const Workout = screen({ ...imports, 'expo-router': { router: { replace: route => routes.push(route), back: empty } },
    'expo-keep-awake': { useKeepAwake: empty }, 'react-native-safe-area-context': { SafeAreaView: box },
    '@/lib/data': data, '@/lib/breathing': { breathingProfileFor: empty }, '@/lib/exercise-demos': { demoFor: empty },
    '@/lib/feedback': {}, '@/lib/progression': lib('progression'), '@/lib/training-comparison': lib('training-comparison'),
    '@/lib/training-target': {}, '@/lib/use-now': { useNow: Date.now }, '@/lib/workout-timer': timers,
    '@/ui/theme': theme, '@/ui/components': components, '@/ui/set-display': display(imports), '@/ui/workout-set-row': row(imports),
    '@/ui/breathing-guide': { BreathingGuideModal: empty }, '@/ui/exercise-demo': { ExerciseDemoModal: empty },
    '@/ui/exercise-order-controls': { ExerciseOrderControls: empty }, '@/ui/previous-training': { PreviousTraining: empty },
    '@/ui/rest-timer-card': { RestTimerCard: empty }, '@/ui/rpe-picker': {},
  }).default;
  function App({ keyId }) {
    const actions = data.useActions(), history = data.useHistory(), timer = timers.useWorkoutTimer();
    React.useLayoutEffect(() => { Object.assign(state, { actions, history, timer }); });
    return jsx.jsx(Workout, {}, keyId);
  }
  const document = { addEventListener() {} };
  globalThis.window = { document, HTMLIFrameElement: class {} };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot({ nodeType: 1, tagName: 'DIV', ownerDocument: document, addEventListener() {} });
  t.after(async () => {
    try { await act(() => root.unmount()); }
    finally { delete globalThis.window; delete globalThis.IS_REACT_ACT_ENVIRONMENT; sql.close(); }
  });
  let keyId = 0;
  const reopen = () => act(() => root.render(jsx.jsx(data.DataProvider, {
    children: jsx.jsx(timers.WorkoutTimerProvider, { children: jsx.jsx(App, { keyId: ++keyId }) }),
  })));
  await reopen();
  const input = (text, name = note) => act(() => {
    assert.equal(controls.get(name).editable, true);
    controls.get(name).onChangeText(text);
  });
  const blur = (name = note) => act(controls.get(name).onBlur);
  const finish = async () => {
    await act(controls.get('结束训练').onPress);
    await act(alerts.at(-1).buttons.find(b => b.text === '完成').onPress);
  };
  return { db, sql, changes, controls, alerts, routes, state, reopen, input, blur, finish, cancelled, alarm, buzz };
}

function delayReceipt(t, db, method) {
  const release = Promise.withResolvers(), original = db[method];
  t.mock.method(db, method, async (...args) => {
    const result = await original(...args);
    await release.promise;
    return result;
  }, { times: 1 });
  return () => act(release.resolve);
}

for (const early of [true, false]) {
  test(`resume during a set receipt: ${early ? 'old' : 'new'} screen finishes with the new note once`, async t => {
    const p = await mount(t);
    await p.input('旧稿');
    const oldBlur = p.controls.get(note).onBlur;
    const release = delayReceipt(t, p.db, 'withExclusiveTransactionAsync');
    await p.input('8', reps);
    await p.blur(reps);
    if (early) await p.finish();
    await p.reopen();
    await p.input(extra);
    await p.blur();
    await act(oldBlur);
    assert.deepEqual(p.changes(), []);
    await release();
    if (!early) await p.finish();
    assert.deepEqual(p.changes(), [[0, extra], [1, extra]]);
    assert.deepEqual(p.state.history.workouts.map(w => w.note), [extra]);
    assert.equal(p.state.history.sets[0].reps, 8);
    assert.deepEqual(p.routes.map(route => route.params), [{ id: 'w', saved: '1' }]);
    assert.deepEqual(p.alerts.map(a => a.title), ['结束训练']);
  });
}

for (const blur of [true, false]) {
  test(`finish queued ahead of the resumed ${blur ? 'blur' : 'unblurred edit'} commits only the new text`, async t => {
    const p = await mount(t);
    const release = delayReceipt(t, p.db, 'withExclusiveTransactionAsync');
    // A write outside the row editor holds the queue, not the confirmation.
    await act(() => p.state.actions.updateSet('s', { reps: 8 }, 'w'));
    await p.input('旧稿');
    const oldBlur = p.controls.get(note).onBlur;
    await p.finish();
    await p.reopen();
    await p.input(extra);
    if (blur) await p.blur();
    await act(oldBlur);
    await release();
    assert.deepEqual(p.changes(), [[1, extra]]);
    assert.deepEqual(p.state.history.workouts.map(w => w.note), [extra]);
    assert.deepEqual(p.routes.map(route => route.params), [{ id: 'w', saved: '1' }]);
    assert.deepEqual(p.alerts.map(a => a.title), ['结束训练']);
  });
}

test('a delayed old blur cannot overwrite an explicit clear awaiting its receipt', async t => {
  const p = await mount(t);
  await p.input('旧稿');
  const oldBlur = p.controls.get(note).onBlur;
  await p.reopen(); // No explicit Back: the previous editor did not already save.
  await p.input('');
  const release = delayReceipt(t, p.db, 'runAsync');
  await p.blur();
  assert.deepEqual(p.changes(), [[0, '']]);
  await act(oldBlur);
  await release();
  await p.reopen();
  assert.equal(p.controls.get(note).value, '');
  await p.finish();
  assert.deepEqual(p.changes(), [[0, ''], [1, '']]);
});

test('Back persists the original draft once; a subsequent stale blur never writes it again', async t => {
  const p = await mount(t);
  await p.input('旧稿');
  const oldBlur = p.controls.get(note).onBlur;
  await act(p.controls.get('返回').onPress);
  assert.deepEqual(p.changes(), [[0, '旧稿']]);
  await p.reopen();
  const release = delayReceipt(t, p.db, 'runAsync');
  await p.input(extra);
  await p.blur();
  await act(oldBlur);
  await release();
  await p.reopen();
  assert.equal(p.controls.get(note).value, extra);
  await p.finish();
  assert.deepEqual(p.changes(), [[0, '旧稿'], [0, extra], [1, extra]]);
  assert.deepEqual(p.routes.map(route => route.params), [{ id: 'w', saved: '1' }]);
});

test('an old finish receipt cannot acknowledge a post-COMMIT amendment on the resumed screen', async t => {
  const p = await mount(t);
  p.sql.exec("INSERT INTO workouts VALUES ('other',NULL,'旧训练','2026-01-01T00:00:00Z',NULL,'独立笔记')");
  const set = delayReceipt(t, p.db, 'withExclusiveTransactionAsync');
  await p.input('8', reps);
  await p.blur(reps);
  await p.finish();
  await p.reopen();
  const edit = p.controls.get(note).onChangeText;
  const release = delayReceipt(t, p.db, 'withExclusiveTransactionAsync');
  await set();
  assert.deepEqual(p.changes(), [[1, '初始']]);
  await act(() => edit(extra)); // Delivered after the input locked.
  await release();
  assert.deepEqual(p.changes(), [[1, '初始']]);
  assert.equal(p.controls.get(note).value, '独立笔记');
  assert.deepEqual(p.routes, []);
  assert.match(p.alerts.at(-1).message, /笔记未保存.*历史记录/);
  assert.ok(p.alerts.at(-1).message.includes(extra));
});

for (const failed of [false, true]) {
  test(`late plan history cannot hide a bodyweight finish after ${failed ? 'failed' : 'successful'} refresh`, async t => {
    const p = await mount(t);
    p.sql.exec(`INSERT INTO plans VALUES ('unused','计划','','2025-12-10');
      INSERT INTO workouts VALUES ('past',NULL,'负重','2025-12-01','2025-12-01','');
      INSERT INTO workout_sets(id,workoutId,exerciseId,sortOrder,setNumber,weight,reps,completed)
        VALUES ('past-set','past','pull_up',0,1,10,6,1)`);
    const gate = Promise.withResolvers(), select = p.db.getAllAsync;
    let reads = 0;
    p.db.getAllAsync = async (q, ...args) => {
      const rows = await select(q, ...args);
      if (q.startsWith('SELECT * FROM workouts WHERE endedAt')) {
        if (++reads === 1) await gate.promise;
        else if (failed && reads <= 3) throw Error('合成历史读取失败');
      }
      return rows;
    };
    let deletion;
    await act(() => { deletion = p.state.actions.deletePlan('unused'); });
    assert.equal(reads, 1);
    await p.finish();
    await React.act(async () => { gate.resolve(); await deletion; });
    if (failed) assert.equal(p.state.history.missingWorkoutId, 'w');
    else assert.equal(p.state.history.workouts[0].id, 'w');
    await React.act(async () => { await p.state.actions.startWorkout(); });
    const current = await lib('workout-storage').readActiveWorkout(p.db);
    const history = p.state.history;
    assert.deepEqual(history.workouts.map(w => w.id), ['w', 'past']);
    const exercise = { id: 'pull_up', muscle: '背' };
    assert.equal(lib('progression').suggestProgression({ current, exercise, ...history, weightUnit: 'kg' }), null);
  });
}

test('long timestamp fractions preserve both the millisecond and the exact ordering', () => {
  const { workoutTime, compareWorkoutTimes } = lib('training-progress');
  const { finishedSessions } = lib('training-comparison');
  const early = '2026-01-01T00:00:00.0001000000Z';
  const late = '2026-01-01T08:00:00.0009+0800';
  assert.equal(workoutTime(early).ms, workoutTime(late).ms);
  assert.equal(compareWorkoutTimes(workoutTime(early), workoutTime('2026-01-01T00:00:00.0001Z')), 0);
  assert.equal(finishedSessions([{ startedAt: early, endedAt: late }]).length, 1);
  assert.equal(finishedSessions([{ startedAt: late, endedAt: early }]).length, 0);
});

for (const kind of ['exercise', 'rest']) {
  test(`timer: ${kind === 'exercise' ? 'first SELECT predates the final set commit' : 'notification ID arrives during the expiry read'}`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-01-02T00:01:00Z') });
    const p = await mount(t);
    const tick = ms => act(() => t.mock.timers.tick(ms));
    const rest = kind === 'rest';
    if (!rest) await React.act(async () => { await p.state.actions.updateSet('s', { completed: 0 }, 'w'); });
    await act(() => p.state.timer.start(kind, 2, 'w', 'pull_up', '引体', rest ? 's' : undefined));
    if (!rest) await act(() => p.alarm.resolve('alarm'));
    const start = Promise.withResolvers(), receipt = Promise.withResolvers(), transaction = p.db.withExclusiveTransactionAsync;
    t.mock.method(p.db, 'withExclusiveTransactionAsync', async task => {
      await start.promise;
      await transaction(task);
      await receipt.promise;
    }, { times: 1 });
    await act(() => p.state.actions.updateSet('s', { completed: rest ? 0 : 1 }, 'w'));
    const early = rest ? null : delayReceipt(t, p.db, 'getFirstAsync');
    await tick(0);
    await tick(100);
    await act(start.resolve);
    assert.equal(p.sql.prepare("SELECT completed FROM workout_sets WHERE id='s'").get().completed, rest ? 0 : 1);
    if (rest) {
      const due = delayReceipt(t, p.db, 'getFirstAsync');
      await tick(1900);
      await act(() => p.alarm.resolve('alarm'));
      await due();
    } else await early();
    assert.equal(p.state.timer.timer, null);
    assert.deepEqual(p.cancelled, ['alarm']);
    await act(receipt.resolve);
    await tick(2000);
    assert.equal(p.buzz.mock.callCount(), 0);
  });
}
