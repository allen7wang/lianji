import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import * as jsx from 'react/jsx-runtime';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import { loadSource } from '../scripts/qa/load-source.mjs';

const source = path => fileURLToPath(new URL('../src/' + path, import.meta.url));
const library = name => loadSource(source('lib/' + name + '.ts'));
const database = library('database');

function component(path) {
  const { outputText } = ts.transpileModule(readFileSync(source(path), 'utf8'), {
    fileName: path,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const run = new Function('require', 'exports', outputText);
  return imports => {
    const exports = {};
    run(id => {
      assert.ok(Object.hasOwn(imports, id), 'Missing test dependency ' + id);
      return imports[id];
    }, exports);
    return exports;
  };
}

const provider = component('lib/data.tsx');
const workout = component('app/workout.tsx');
const row = component('ui/workout-set-row.tsx');

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'lianji-finish-'));
  const filename = join(directory, 'training.sqlite');
  const sql = new DatabaseSync(filename);
  t.after(() => {
    sql.close();
    rmSync(directory, { recursive: true, force: true });
  });
  let gate;
  const attempts = { edit: 0, finish: 0 };
  function adapter(connection) {
    return {
      execAsync: async q => connection.exec(q),
      getFirstAsync: async (q, ...args) => connection.prepare(q).get(...args) ?? null,
      getAllAsync: async (q, ...args) => connection.prepare(q).all(...args),
      async runAsync(q, ...args) {
        if (/^UPDATE workout_sets SET/.test(q)) {
          attempts.edit++;
          if (gate) {
            gate.started = true;
            await gate.promise;
          }
        }
        if (/^UPDATE workouts SET endedAt/.test(q)) attempts.finish++;
        return connection.prepare(q).run(...args);
      },
      async withTransactionAsync(task) {
        connection.exec('BEGIN');
        try { await task(); connection.exec('COMMIT'); }
        catch (error) { connection.exec('ROLLBACK'); throw error; }
      },
      async withExclusiveTransactionAsync(task) {
        const handle = new DatabaseSync(filename);
        const tx = adapter(handle);
        try { await tx.withTransactionAsync(() => task(tx)); }
        finally { handle.close(); }
      },
    };
  }
  const db = adapter(sql);
  await database.migrate(db);
  sql.exec(`
    INSERT INTO workouts VALUES ('session', NULL, '合成训练', '2026-01-02T00:00:00Z', NULL, '原笔记');
    INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed)
      VALUES ('press', 'session', 'barbell_bench', 0, 1, 60, 5, 1);
  `);
  const read = () => {
    const check = new DatabaseSync(filename, { readOnly: true });
    try {
      return { ...check.prepare(`SELECT weight, reps, completed, endedAt, note FROM workout_sets s
        JOIN workouts w ON s.workoutId = w.id WHERE s.id = 'press'`).get() };
    } finally { check.close(); }
  };
  return {
    db, sql, read, attempts,
    hold() {
      gate = Promise.withResolvers();
      return async () => {
        assert.equal(gate.started, true, 'edit reached the SQL write');
        await React.act(async () => { gate.resolve(); gate = undefined; });
      };
    },
    fail() {
      sql.exec(`CREATE TRIGGER reject_edit BEFORE UPDATE ON workout_sets
        BEGIN SELECT RAISE(ABORT, '合成写入失败'); END`);
    },
  };
}

// React runs the real provider, screen, and rows. Only host controls, navigation and
// unrelated features are stand-ins. No DOM nodes, device modules or services are used.
async function mount(t, db) {
  const document = { addEventListener() {} };
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const previousAct = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  globalThis.window = { document, HTMLIFrameElement: class {} };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot({ nodeType: 1, tagName: 'DIV', ownerDocument: document, addEventListener() {} });
  t.after(async () => {
    try { await React.act(async () => root.unmount()); }
    finally {
      if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
      else delete globalThis.window;
      if (previousAct) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', previousAct);
      else delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    }
  });
  const controls = new Map();
  const alerts = [];
  const routes = [];
  const empty = () => null;
  const group = ({ children }) => children;
  function Control(props) {
    const label = props.accessibilityLabel ?? props.label ?? props.accessibilityRole;
    React.useLayoutEffect(() => {
      if (!label) return;
      controls.set(label, props);
      return () => controls.delete(label);
    });
    return null;
  }
  const components = { Button: Control, Card: group, Txt: Control, Empty: empty, ExercisePicker: empty,
    IconButton: empty, ListRow: empty, Metric: empty, Sheet: empty, Tag: empty };
  const theme = { makeStyles: () => () => ({}), useTheme: () => ({ c: {} }), type: {}, space: {} };
  const imports = {
    react: React, 'react/jsx-runtime': jsx,
    'react-native': { View: group, ScrollView: group, KeyboardAvoidingView: group, Platform: {}, TextInput: Control,
      Text: empty, Pressable: Control, Keyboard: { dismiss() {} },
      Alert: { alert: (title, message, buttons) => alerts.push({ title, message, buttons }) } },
    '@expo/vector-icons': { Ionicons: empty },
    '@/lib/types': library('types'), '@/lib/units': library('units'),
  };
  const data = provider({
    ...imports, 'expo-sqlite': { useSQLiteContext: () => db },
    './database': database, './workout-storage': library('workout-storage'), './types': library('types'),
    './identity-account': { isAccountEdition: () => false }, './backup': { latestSnapshot: async () => null },
    './write-transaction': library('write-transaction'), './health': {}, './meal-copy': {},
    './plan-load-review': {}, './import-plan-template': {},
  });
  const { default: Workout } = workout({
    ...imports, 'expo-router': { router: { replace: route => routes.push(route) } },
    'expo-keep-awake': { useKeepAwake() {} }, 'react-native-safe-area-context': { SafeAreaView: group },
    '@/lib/data': data, '@/lib/breathing': library('breathing'), '@/lib/exercise-demos': { demoFor: empty },
    '@/lib/feedback': { haptic: { tap() {} } }, '@/lib/progression': library('progression'),
    '@/lib/training-comparison': library('training-comparison'), '@/lib/training-target': library('training-target'),
    '@/lib/use-now': { useNow: Date.now }, '@/lib/workout-timer': { useWorkoutTimer: () => ({ start() {} }) },
    '@/ui/theme': theme, '@/ui/components': components,
    '@/ui/workout-set-row': row({ ...imports, './components': components, './theme': theme }),
    '@/ui/breathing-guide': { BreathingGuideModal: empty }, '@/ui/exercise-demo': { ExerciseDemoModal: empty },
    '@/ui/exercise-order-controls': { ExerciseOrderControls: empty }, '@/ui/previous-training': { PreviousTraining: empty },
    '@/ui/rest-timer-card': { RestTimerCard: empty }, '@/ui/rpe-picker': { RpeOptions: empty },
  });
  await React.act(async () => {
    root.render(React.createElement(data.DataProvider, null, React.createElement(Workout)));
  });
  const send = callback => React.act(async () => { callback(); });
  return {
    controls, alerts, routes,
    tap: key => send(() => controls.get(key).onPress()),
    focus: key => send(() => controls.get(key).onFocus()),
    change: (key, text) => send(() => controls.get(key).onChangeText(text)),
    blur: key => send(() => controls.get(key).onBlur()),
    async finish() {
      const before = alerts.length;
      await send(() => controls.get('结束训练').onPress());
      const confirm = alerts[before]?.buttons?.find(button => button.text === '完成');
      if (confirm) await send(confirm.onPress);
    },
  };
}

const weight = '第 1 组重量，千克';
const reps = '第 1 组次数';
const original = { weight: 60, reps: 5, completed: 1, endedAt: null, note: '原笔记' };

test('finishing during a failing blur keeps the completed set editable and retries the exact draft', async t => {
  const store = await fixture(t);
  const page = await mount(t, store.db);
  store.fail();
  const release = store.hold();
  await page.focus(weight);
  await page.change(weight, '82,5');
  await page.blur(weight);
  await page.finish();
  const editableWhileSaving = page.controls.get(weight).editable;
  assert.deepEqual(store.read(), original);
  await release();
  assert.deepEqual(store.read(), original);
  assert.match(page.alerts[0].message, /413 kg/);
  assert.equal(editableWhileSaving, false);
  assert.deepEqual(store.attempts, { edit: 1, finish: 0 });
  assert.deepEqual(page.routes, []);
  assert.equal(page.controls.get(weight).editable, true);
  assert.equal(page.controls.get(weight).value, '82,5');
  assert.match(page.controls.get('alert').children, /合成写入失败/);
  store.sql.exec('DROP TRIGGER reject_edit');
  await page.focus(weight);
  assert.equal(page.controls.get(weight).value, '82,5');
  await page.blur(weight);
  await page.finish();
  const { endedAt, ...saved } = store.read();
  assert.ok(endedAt);
  assert.deepEqual(saved, { weight: 82.5, reps: 5, completed: 1, note: '原笔记' });
  assert.deepEqual(store.attempts, { edit: 2, finish: 1 });
  assert.deepEqual(page.routes, [{ pathname: '/history/[id]', params: { id: 'session', saved: '1' } }]);
});

test('a failed reps write remains visible after the active workout reloads', async t => {
  const store = await fixture(t);
  const page = await mount(t, store.db);
  store.fail();
  await page.focus(reps);
  await page.change(reps, '8');
  await page.blur(reps);
  assert.deepEqual(store.read(), original);
  assert.equal(page.controls.get(reps).value, '8');
  await page.finish();
  assert.deepEqual(store.read(), original);
  assert.deepEqual(page.routes, []);
  assert.deepEqual(store.attempts, { edit: 1, finish: 0 });
  assert.match(page.alerts.at(-1).message, /未保存/);
});

test('retry writes the draft even when the rollback reload left the optimistic number on screen', async t => {
  const store = await fixture(t);
  const page = await mount(t, store.db);
  store.fail();
  // The edit uses its own connection. The main connection reads the active workout after rollback.
  t.mock.method(store.db, 'getFirstAsync', async () => { throw Error('合成重读失败'); }, { times: 1 });
  await page.focus(reps);
  await page.change(reps, '8');
  await page.blur(reps);
  assert.match(page.controls.get('alert').children, /合成重读失败/);
  assert.equal(page.controls.get(reps).value, '8');
  assert.deepEqual(store.read(), original);
  store.sql.exec('DROP TRIGGER reject_edit');
  await page.focus(reps);
  await page.blur(reps);
  await page.finish();
  assert.equal(store.read().reps, 8);
  assert.ok(store.read().endedAt);
  assert.deepEqual(store.attempts, { edit: 2, finish: 1 });
  assert.equal(page.routes.length, 1);
});

test('finishing waits for a slow successful edit, even when blur arrives after the finish tap', async t => {
  const store = await fixture(t);
  const page = await mount(t, store.db);
  const release = store.hold();
  await page.focus(reps);
  await page.change(reps, '9');
  await page.finish();
  assert.deepEqual(store.read(), original);
  assert.deepEqual(page.routes, []);
  await page.blur(reps);
  await release();
  assert.match(page.alerts[0].message, /540 kg/);
  assert.equal(store.read().reps, 9);
  assert.ok(store.read().endedAt);
  assert.equal(page.routes.length, 1);
  assert.deepEqual(store.attempts, { edit: 1, finish: 1 });
});

test('change, blur and finish in one render preview and store the same numbers across rows', async t => {
  const store = await fixture(t);
  store.sql.exec(`INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed)
    VALUES ('second', 'session', 'barbell_bench', 0, 2, 50, 3, 1)`);
  const page = await mount(t, store.db);
  const release = store.hold();
  await React.act(async () => {
    const first = page.controls.get(weight);
    first.onFocus();
    first.onChangeText('65');
    first.onBlur();
    const second = page.controls.get('第 2 组次数');
    second.onFocus();
    second.onChangeText('8');
    second.onBlur();
    page.controls.get('结束训练').onPress();
  });
  await React.act(async () => { page.alerts[0].buttons.find(button => button.text === '完成').onPress(); });
  assert.deepEqual(store.read(), original);
  assert.deepEqual(page.routes, []);
  await release();
  assert.ok(store.read().endedAt);
  assert.match(page.alerts[0].message, /2 组，训练容量 725 kg/);
  assert.deepEqual(store.sql.prepare('SELECT weight, reps FROM workout_sets ORDER BY setNumber').all()
    .map(set => [set.weight, set.reps]), [[65, 5], [50, 8]]);
  assert.deepEqual(store.attempts, { edit: 2, finish: 1 });
  assert.equal(page.routes.length, 1);
});

test('a late failure cannot overwrite a newer draft or be cleared by saving the other field', async t => {
  const store = await fixture(t);
  const page = await mount(t, store.db);
  const release = store.hold();
  store.fail();
  await page.focus(reps);
  await page.change(reps, '7');
  await page.blur(reps);
  await page.focus(reps);
  await page.change(reps, '12');
  await release();
  assert.equal(page.controls.get(reps).value, '12');
  await page.blur(reps);
  store.sql.exec('DROP TRIGGER reject_edit');
  await page.focus(weight);
  await page.change(weight, '75');
  await page.blur(weight);
  await page.finish();
  assert.deepEqual(store.read(), { ...original, weight: 75 });
  assert.equal(page.controls.get(reps).value, '12');
  await page.focus(reps);
  await page.blur(reps);
  await page.finish();
  assert.equal(store.read().reps, 12);
  assert.ok(store.read().endedAt);
  assert.equal(page.routes.length, 1);
});

test('re-entering a pending optimistic value cannot turn it into a saved value', async t => {
  const store = await fixture(t);
  const page = await mount(t, store.db);
  const release = store.hold();
  store.fail();
  await page.focus(reps);
  await page.change(reps, '7');
  await page.blur(reps);
  await page.focus(reps);
  await page.change(reps, '07');
  await page.blur(reps);
  await page.finish();
  await release();
  assert.deepEqual(store.read(), original);
  assert.deepEqual(page.routes, []);
  assert.equal(page.controls.get(reps).value, '07');
});

test('a completed timed set keeps invalid seconds until corrected, then finishes once', async t => {
  const store = await fixture(t);
  store.sql.exec("UPDATE workout_sets SET exerciseId = 'plank', unit = 'seconds', weight = 0, reps = 30");
  const page = await mount(t, store.db);
  const seconds = '第 1 组秒数';
  for (const [text, message] of [['1.5', /整数/], ['0', /大于 0/]]) {
    await page.focus(seconds);
    await page.change(seconds, text);
    await page.blur(seconds);
    await page.finish();
    assert.deepEqual(store.read(), { ...original, weight: 0, reps: 30 });
    assert.match(page.controls.get('alert').children, message);
    assert.equal(page.controls.get(seconds).value, text);
    assert.deepEqual(page.routes, []);
  }
  await page.focus(seconds);
  await page.change(seconds, '45');
  await page.blur(seconds);
  await page.finish();
  assert.equal(store.read().reps, 45);
  assert.ok(store.read().endedAt);
  assert.deepEqual(store.attempts, { edit: 1, finish: 1 });
  assert.equal(page.routes.length, 1);
});

test('a failed checkbox write with a focused edit retains the number and the stored completion', async t => {
  const store = await fixture(t);
  const page = await mount(t, store.db);
  store.fail();
  await page.focus(weight);
  await page.change(weight, '70');
  await page.tap('完成第 1 组');
  await page.blur(weight);
  await page.finish();
  assert.deepEqual(store.read(), original);
  assert.equal(page.controls.get(weight).value, '70');
  assert.equal(page.controls.get('完成第 1 组').accessibilityState.checked, true);
  assert.deepEqual(store.attempts, { edit: 1, finish: 0 });
  assert.deepEqual(page.routes, []);
});
