import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import * as React from 'react';
import * as jsx from 'react/jsx-runtime';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import { loadSource } from '../scripts/qa/load-source.mjs';

const library = name => loadSource(resolve('src/lib', name + '.ts'));
const database = library('database');

function component(fileName) {
  const { outputText } = ts.transpileModule(readFileSync(resolve('src', fileName), 'utf8'), {
    fileName,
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
const display = component('ui/set-display.tsx');
const editor = component('app/history/edit/[id].tsx');

async function mount(t, sets) {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  async function transaction(task) {
    sql.exec('BEGIN');
    try { await task(db); sql.exec('COMMIT'); }
    catch (error) { sql.exec('ROLLBACK'); throw error; }
  }
  const db = {
    execAsync: async q => sql.exec(q),
    getFirstAsync: async (q, ...args) => sql.prepare(q).get(...args) ?? null,
    getAllAsync: async (q, ...args) => sql.prepare(q).all(...args),
    runAsync: async (q, ...args) => sql.prepare(q).run(...args),
    withTransactionAsync: transaction, withExclusiveTransactionAsync: transaction,
  };
  await database.migrate(db);
  // Seed legacy completions directly, bypassing today's positive-target check.
  sql.exec("INSERT INTO workouts VALUES ('old', NULL, '合成训练', '2025-01-01T10:00Z', '2025-01-01T10:30Z', '原笔记')");
  const insert = sql.prepare(`INSERT INTO workout_sets
    (id, workoutId, exerciseId, sortOrder, setNumber, kind, weight, reps, completed, unit, rpe)
    VALUES (?, 'old', ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const [id, number, kind, weight, reps, completed = 1, exercise = 'barbell_bench', unit = 'reps'] of sets) {
    insert.run(id, exercise, exercise === 'barbell_bench' ? 0 : 1, number, kind, weight, reps, completed, unit, 7.5);
  }

  // Run the real provider and editor. Capture visible titles separately from input labels.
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
  const visible = new Set();
  function Control(props) {
    const key = props.accessibilityLabel ?? props.label ?? props.accessibilityRole;
    React.useLayoutEffect(() => {
      if (key) {
        controls.set(key, props);
        return () => controls.delete(key);
      }
      const text = React.Children.toArray(props.children).join('');
      visible.add(text);
      return () => visible.delete(text);
    });
    return null;
  }
  const group = ({ children }) => children;
  const empty = () => null;
  const theme = { makeStyles: () => () => ({}), useTheme: () => ({ c: {} }) };
  const components = { Button: Control, Card: group, IconButton: empty, Header: empty, Page: group, Empty: empty };
  const imports = {
    react: React, 'react/jsx-runtime': jsx,
    'react-native': { View: group, ScrollView: group, KeyboardAvoidingView: group, Platform: {}, Keyboard: { dismiss() {} },
      Text: Control, Pressable: Control, TextInput: Control, ActivityIndicator: empty },
    '@/lib/types': library('types'), '@/lib/units': library('units'),
  };
  const data = provider({
    ...imports, 'expo-sqlite': { useSQLiteContext: () => db },
    './database': database, './workout-storage': library('workout-storage'), './types': library('types'),
    './identity-account': { isAccountEdition: () => false }, './backup': { latestSnapshot: async () => null },
    './write-transaction': library('write-transaction'), './health': {}, './meal-copy': {},
    './plan-load-review': {}, './import-plan-template': {},
  });
  const back = t.mock.fn();
  const { default: EditHistory } = editor({
    ...imports, '@expo/vector-icons': { Ionicons: empty }, 'react-native-safe-area-context': { SafeAreaView: group },
    'expo-router': { router: { canGoBack: () => true, back }, useLocalSearchParams: () => ({ id: 'old' }), useNavigation: empty, useIsFocused: () => true },
    'expo-router/react-navigation': { usePreventRemove: empty },
    '@/lib/data': data, '@/ui/theme': theme, '@/ui/components': components, '@/ui/rpe-picker': {},
    '@/ui/set-display': display({ ...imports, './components': components, './theme': theme, '@/lib/training-progress': library('training-progress') }),
  });
  async function open(weightUnit) {
    await database.writePreferences(db, { weightUnit });
    await React.act(async () => {
      root.render(React.createElement(data.DataProvider, { key: weightUnit }, React.createElement(EditHistory)));
    });
  }
  await open('lb');
  return {
    controls, visible, open, back,
    rows: () => sql.prepare('SELECT * FROM workout_sets ORDER BY sortOrder, setNumber').all().map(row => ({ ...row })),
    changes: () => sql.prepare('SELECT total_changes() AS n').get().n,
    change: (label, text) => React.act(async () => {
      const field = controls.get(label);
      assert.ok(field && field.editable !== false, label);
      field.onChangeText(text);
    }),
    tap: label => React.act(async () => {
      const control = controls.get(label);
      assert.ok(control && !control.disabled, label);
      await control.onPress();
    }),
  };
}

test('a zero-rep working set after a warm-up points to the visible row and keeps a comma-pound edit', async t => {
  const page = await mount(t, [
    ['warm', 1, 'warmup', 22.3456, 8],
    ['legacy', 2, 'working', 50, 0],
    ['valid', 3, 'working', 60.1234, 6],
  ]);
  const before = page.rows();
  const changes = page.changes();
  const weight = '杠铃卧推第 1 组重量，lb';
  const reps = '杠铃卧推第 1 组次数';
  assert.ok(page.visible.has('第 1 组') && page.visible.has('第 2 组'));
  assert.ok(page.visible.has('重量 · lb') && page.visible.has('次数 · 次'));
  assert.equal(page.controls.get(reps).value, '0');
  assert.equal(page.controls.get('杠铃卧推第 2 组次数').value, '6');
  await page.change(weight, '135,5');
  await page.tap('保存修改');
  assert.equal(page.changes(), changes);
  assert.equal(page.back.mock.callCount(), 0);
  assert.equal(page.controls.get(weight).value, '135,5');
  assert.equal(page.controls.get('alert').children, '「杠铃卧推」第 1 组已标记完成，目标须大于 0 次。');

  await page.change(reps, '8');
  assert.ok(!page.controls.has('alert'));
  await page.tap('保存修改');
  assert.equal(page.back.mock.callCount(), 1);
  const saved = [before[0], { ...before[1], weight: 61.4618, reps: 8 }, before[2]];
  assert.deepEqual(page.rows(), saved);
  await page.open('kg');
  assert.ok(page.visible.has('重量 · kg'));
  assert.equal(page.controls.get('杠铃卧推第 1 组重量，kg').value, '61.5');
  await page.change('训练笔记', '只改笔记');
  await page.tap('保存修改');
  assert.equal(page.back.mock.callCount(), 2);
  await page.open('lb');
  assert.equal(page.controls.get('训练笔记').value, '只改笔记');
  assert.equal(page.controls.get(weight).value, '135.5');
  assert.equal(page.controls.get(reps).value, '8');
  assert.deepEqual(page.rows(), saved);
});

test('history rejects blank weight and preserves a light load displayed as zero pounds', async t => {
  const page = await mount(t, [['light', 1, 'working', 0.1125, 5]]);
  const pounds = '杠铃卧推第 1 组重量，lb';
  assert.equal(page.controls.get(pounds).value, '0');
  const before = page.changes();
  await page.change(pounds, '');
  await page.tap('保存修改');
  assert.match(page.controls.get('alert').children, /重量超出允许范围/);
  assert.equal(page.changes(), before);

  await page.change(pounds, '0.0');
  await page.tap('保存修改');
  assert.equal(page.back.mock.callCount(), 1);
  assert.equal(page.rows()[0].weight, 0.1125);
  await page.open('kg');
  const kg = '杠铃卧推第 1 组重量，kg';
  assert.equal(page.controls.get(kg).value, '0.1');
  await page.change(kg, '0.10');
  await page.change('杠铃卧推第 1 组次数', '6');
  await page.tap('保存修改');
  assert.deepEqual(page.rows().map(s => [s.weight, s.reps]), [[0.1125, 6]]);
});

test('a second warm-up with a gap in stored numbers can be unchecked without changing valid sets', async t => {
  const page = await mount(t, [
    ['warm', 1, 'warmup', 20, 10],
    ['valid', 2, 'working', 60.1234, 5],
    ['legacy', 4, 'warmup', 30.4567, 0],
    ['unfinished', 5, 'working', 65, 0, 0],
  ]);
  const before = page.rows();
  const changes = page.changes();
  assert.ok(page.visible.has('W · 热身第 2 组'));
  assert.equal(page.controls.get('杠铃卧推热身第 2 组次数').value, '0');
  await page.change('训练笔记', '补记');
  await page.tap('保存修改');
  assert.equal(page.changes(), changes);
  assert.equal(page.controls.get('alert').children, '「杠铃卧推」热身第 2 组已标记完成，目标须大于 0 次。');
  await page.tap('杠铃卧推热身第 2 组完成状态');
  await page.tap('保存修改');
  assert.equal(page.back.mock.callCount(), 1);
  assert.deepEqual(page.rows(), [before[0], before[1], { ...before[2], completed: 0 }, before[3]]);
});

test('weight and target errors restart numbering for the next exercise and keep the seconds unit', async t => {
  const page = await mount(t, [
    ['press', 1, 'working', 60.1234, 5],
    ['warm', 1, 'warmup', 0, 15, 1, 'plank', 'seconds'],
    ['hold', 2, 'working', 0, 0, 1, 'plank', 'seconds'],
  ]);
  const before = page.rows();
  const changes = page.changes();
  const weight = '平板支撑第 1 组重量，lb';
  const seconds = '平板支撑第 1 组时长，秒';
  assert.ok(page.visible.has('时长 · 秒'));
  await page.change('训练笔记', '补记');
  await page.change(weight, '4500,5');
  await page.tap('保存修改');
  assert.equal(page.controls.get('alert').children, '「平板支撑」第 1 组的重量超出允许范围。');
  await page.change(weight, '0');
  for (const [value, message] of [['1,5', '的目标须为 0–1000 秒的整数。'], ['0', '已标记完成，目标须大于 0 秒。']]) {
    await page.change(seconds, value);
    await page.tap('保存修改');
    assert.equal(page.controls.get('alert').children, '「平板支撑」第 1 组' + message);
    assert.equal(page.changes(), changes);
  }
  await page.change(seconds, '30');
  await page.tap('保存修改');
  assert.equal(page.back.mock.callCount(), 1);
  assert.deepEqual(page.rows(), [before[0], before[1], { ...before[2], reps: 30 }]);
});
