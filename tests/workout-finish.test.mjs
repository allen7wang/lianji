import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { constants, DatabaseSync } from 'node:sqlite';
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
const exerciseOrder = component('ui/exercise-order-controls.tsx');
const setDisplay = component('ui/set-display.tsx');
const timerProvider = component('lib/workout-timer.tsx');
const timerCard = component('ui/rest-timer-card.tsx');
const breathingGuide = component('ui/breathing-guide.tsx');
const nowModule = component('lib/use-now.ts');
const webTransaction = library('write-transaction.web');
const webStorage = component('lib/workout-storage.ts')({
  './database': database, './progression': library('progression'),
  './write-transaction': webTransaction, './training-comparison': library('training-comparison'),
  './training-progress': library('training-progress'),
  './training-target': library('training-target'), './plan-templates': library('plan-templates'), './types': library('types'),
});

async function temporaryStore(t, prepare) {
  const directory = mkdtempSync(join(tmpdir(), 'lianji-finish-'));
  const filename = join(directory, 'training.sqlite');
  let store;
  t.after(() => {
    store?.sql.close();
    rmSync(directory, { recursive: true, force: true });
  });
  prepare?.(filename);
  store = await openStore(filename);
  return store;
}

async function fixture(t) {
  const store = await temporaryStore(t);
  store.sql.exec(`
    INSERT INTO workouts VALUES ('session', NULL, '合成训练', '2026-01-02T00:00:00Z', NULL, '原笔记');
    INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed)
      VALUES ('press', 'session', 'barbell_bench', 0, 1, 60, 5, 1);
  `);
  return store;
}

// Fault injection is scoped to the test's main connection, never to the writer.
// Node 22 lacks the native authorizer; intercept the fixture's SELECTs instead.
const readFaults = new WeakMap();
function failReads(sql, table, deny = () => true) {
  if (typeof sql.setAuthorizer === 'function') {
    sql.setAuthorizer(table == null ? null : (action, name) =>
      action === constants.SQLITE_READ && name === table && deny() ? constants.SQLITE_DENY : constants.SQLITE_OK);
  } else if (table == null) {
    readFaults.delete(sql);
  } else {
    readFaults.set(sql, { table, deny });
  }
}

function prepareRead(connection, query) {
  const fault = readFaults.get(connection);
  if (fault) {
    // Only the unquoted FROM/JOIN names used by the fixture are relevant here.
    for (const [, table] of query.matchAll(/\b(?:FROM|JOIN)\s+(\w+)/gi)) {
      if (table === fault.table && fault.deny()) throw new Error(`Injected read failure: ${table}`);
    }
  }
  return connection.prepare(query);
}

async function openStore(filename, interrupt) {
  const sql = new DatabaseSync(filename);
  let gate;
  const attempts = { edit: 0, finish: 0 };
  function adapter(connection) {
    let finishing = false;
    return {
      closeAsync: async () => connection.close(),
      execAsync: async q => connection.exec(q),
      getFirstAsync: async (q, ...args) => prepareRead(connection, q).get(...args) ?? null,
      getAllAsync: async (q, ...args) => prepareRead(connection, q).all(...args),
      async runAsync(q, ...args) {
        if (/^UPDATE workout_sets SET/.test(q)) {
          attempts.edit++;
          if (gate) {
            gate.started = true;
            await gate.promise;
          }
        }
        const finish = /^UPDATE workouts SET endedAt/.test(q);
        if (finish) attempts.finish++;
        const result = connection.prepare(q).run(...args);
        if (finish) finishing = result.changes === 1;
        return result;
      },
      async withTransactionAsync(task) {
        connection.exec('BEGIN');
        try {
          await task();
          // Exit only on the transaction that actually ended the workout.
          if (finishing && interrupt === 'before') process.exit(81);
          connection.exec('COMMIT');
          if (finishing && interrupt === 'after') process.exit(82);
        } catch (error) { connection.exec('ROLLBACK'); throw error; }
      },
      async withExclusiveTransactionAsync(task) {
        const handle = new DatabaseSync(filename);
        const tx = adapter(handle);
        try { await tx.withTransactionAsync(() => task(tx)); }
        finally { await tx.closeAsync(); }
      },
    };
  }
  const db = adapter(sql);
  await database.migrate(db);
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
async function mount(t, db, platform = 'native', timing) {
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
  const texts = new Map();
  const alerts = [];
  const routes = [];
  const synced = [];
  const empty = () => null;
  const group = ({ children }) => children;
  function Control(props) {
    const label = props.accessibilityLabel ?? props.label ?? props.accessibilityRole ?? props.title;
    React.useLayoutEffect(() => {
      if (!label) {
        texts.set(props, React.Children.toArray(props.children).join(''));
        return () => texts.delete(props);
      }
      controls.set(label, props);
      return () => controls.delete(label);
    });
    return null;
  }
  const components = { Button: Control, Card: group, Txt: Control, Empty: empty,
    ExercisePicker: props => props.visible ? jsx.jsx(Control, { ...props, label: '选择动作' }) : null,
    IconButton: empty, ListRow: empty, Metric: Control, Sheet: empty, Tag: empty };
  const theme = { makeStyles: () => () => ({}), useTheme: () => ({ c: {} }), type: {}, space: {} };
  const imports = {
    react: React, 'react/jsx-runtime': jsx,
    'react-native': { AppState: timing?.app, View: group, ScrollView: group, KeyboardAvoidingView: group, Platform: {}, TextInput: Control,
      Text: Control, Pressable: Control, Keyboard: { dismiss() {} },
      Alert: { alert: (title, message, buttons) => alerts.push({ title, message, buttons }) } },
    '@expo/vector-icons': { Ionicons: empty },
    '@/lib/types': library('types'), '@/lib/units': library('units'),
  };
  const transactions = platform === 'web' ? webTransaction : library('write-transaction');
  const data = provider({
    ...imports, 'expo-sqlite': { useSQLiteContext: () => db },
    './database': database, './workout-storage': platform === 'web' ? webStorage : library('workout-storage'), './types': library('types'),
    './identity-account': { isAccountEdition: () => false }, './backup': library('backup'),
    './write-transaction': transactions,
    './health': { saveHealthWorkout: async value => synced.push(value) }, './meal-copy': {},
    './plan-load-review': library('plan-load-review'), './import-plan-template': library('import-plan-template'),
  });
  const timer = timing ? timerProvider({
    ...imports, 'expo-sqlite': { useSQLiteContext: () => db }, './database': database, './data': data,
    './write-transaction': transactions,
    './identity-account': { accountWrite: (_db, write) => write() },
    './feedback': { haptic: timing.haptic }, './notifications': timing.notifications,
  }) : { WorkoutTimerProvider: group, useWorkoutTimer: () => ({ start() {}, requestStart: () => () => true }) };
  const { default: Workout } = workout({
    ...imports, 'expo-router': { router: { replace: route => routes.push(route), back: () => routes.push('back') } },
    'expo-keep-awake': { useKeepAwake() {} }, 'react-native-safe-area-context': { SafeAreaView: group },
    '@/lib/data': data, '@/lib/breathing': library('breathing'), '@/lib/exercise-demos': { demoFor: empty },
    '@/lib/feedback': { haptic: timing?.haptic ?? { tap() {} } }, '@/lib/progression': library('progression'),
    '@/lib/training-comparison': library('training-comparison'), '@/lib/training-target': library('training-target'),
    '@/lib/use-now': { useNow: Date.now }, '@/lib/workout-timer': timer,
    '@/ui/theme': theme, '@/ui/components': { ...components, IconButton: Control, ListRow: Control, Sheet: ({ visible, children }) => visible ? children : null },
    '@/ui/set-display': setDisplay({ ...imports, './components': components, './theme': theme, '@/lib/training-progress': library('training-progress') }),
    '@/ui/workout-set-row': row({ ...imports, './components': components, './theme': theme }),
    '@/ui/breathing-guide': timing ? breathingGuide({
      ...imports, 'react-native': { ...imports['react-native'], Modal: group }, 'react-native-safe-area-context': { SafeAreaView: group },
      './theme': theme, './components': { ...components, ProgressTrack: empty },
      '@/lib/breathing': library('breathing'), '@/lib/use-reduced-motion': { useReducedMotion: () => true },
    }) : { BreathingGuideModal: empty }, '@/ui/exercise-demo': { ExerciseDemoModal: empty },
    '@/ui/exercise-order-controls': exerciseOrder({ ...imports, './components': { IconButton: Control } }),
    '@/ui/previous-training': component('ui/previous-training.tsx')({ ...imports, './components': components, './theme': theme }),
    '@/ui/rest-timer-card': timing ? timerCard({
      ...imports, './theme': theme, './components': { ...components, ProgressTrack: empty },
      '@/lib/workout-timer': timer, '@/lib/use-now': nowModule(imports),
    }) : { RestTimerCard: empty }, '@/ui/rpe-picker': { RpeOptions: empty },
  });
  const state = {};
  function Observe() {
    const actions = data.useActions();
    const history = data.useHistory();
    const active = data.useActiveWorkout();
    const library = data.useLibrary();
    const { timer: countdown } = timer.useWorkoutTimer();
    React.useLayoutEffect(() => { Object.assign(state, { actions, history, active, library, countdown }); });
    return null;
  }
  // A link can cover a saving editor. Keep its effects mounted, but expose only the top screen's controls.
  let coveredEditor, currentScreen;
  const show = Screen => React.act(async () => {
    currentScreen = Screen;
    const screens = coveredEditor && coveredEditor !== Screen ? [coveredEditor, Screen] : [Screen];
    root.render(React.createElement(data.DataProvider, null,
      React.createElement(timer.WorkoutTimerProvider, null, React.createElement(Observe), ...screens.map(Page => React.createElement(Page)))));
  });
  await show(Workout);
  const send = callback => React.act(async () => { callback(); });
  return {
    controls, alerts, routes, state, synced,
    visible: () => [...texts.values()],
    unmount: () => React.act(async () => root.render(null)),
    showWorkout: () => show(Workout),
    showBackup(getDocumentAsync, File, saveTextFile) {
      return show(component('app/(tabs)/me.tsx')({
        ...imports, 'react-native': { ...imports['react-native'], Switch: empty },
        'expo-router': {}, 'expo-document-picker': { getDocumentAsync }, 'expo-file-system': { File },
        '@/lib/data': data, '@/lib/backup': library('backup'), '@/lib/save-text-file': { saveTextFile },
        '@/lib/identity-account': { isAccountEdition: () => false }, '@/lib/notifications': {},
        '@/lib/health': { isHealthAvailable: async () => false }, '@/lib/wellness-trend': library('wellness-trend'),
        '@/ui/theme': theme, '@/ui/set-display': { toDisplayWeight: kg => kg }, '@/ui/wellness-trend-chart': {},
        '@/ui/components': { ...components, Page: group, Header: empty, SectionTitle: empty, Segmented: empty },
      }).default);
    },
    showPlanScreen(path, params = {}) {
      return show(component(path)({
        ...imports, 'react-native-safe-area-context': { SafeAreaView: group },
        'expo-router': { useLocalSearchParams: () => params, router: { push: route => routes.push(route), canGoBack: () => true, back: () => routes.push('back') } },
        '@/lib/data': data, '@/lib/workout-timer': timer, '@/lib/plan-library': library('plan-library'), '@/lib/plan-templates': library('plan-templates'),
        '@/lib/workout-plan': library('workout-plan'), '@/lib/training-target': library('training-target'), '@/lib/breathing': library('breathing'),
        '@/lib/program-calendar': library('program-calendar'),
        '@/lib/training-progress': library('training-progress'), '@/lib/training-schedule': library('training-schedule'),
        '@/lib/nutrition': library('nutrition'), '@/lib/use-now': { useNow: Date.now },
        '@/lib/use-training-date': { useTrainingDate: () => new Date() }, '@/ui/theme': theme,
        '@/ui/components': { ...components, Page: group, Header: empty, Badge: empty, Field: Control, IconButton: Control, ListRow: Control, ProgressTrack: empty, SectionTitle: empty },
        '@/ui/exercise-order-controls': exerciseOrder({ ...imports, './components': { IconButton: Control } }),
        '@/ui/weekly-training-goal': { WeeklyTrainingGoal: group },
        '@/ui/plan-template-preview': {},
      }).default);
    },
    editHistory(id) { return this.showHistory(id, true); },
    async showHistory(params, edit = false) {
      const { id, saved } = typeof params === 'string' ? { id: params } : params;
      const route = target => routes.push(target);
      const stacked = !!coveredEditor;
      let focused = true;
      const deps = {
        ...imports, 'react-native-safe-area-context': { SafeAreaView: ({ children }) => currentScreen === Editor ? children : null },
        'expo-router': { router: { push: route, replace: route, navigate: route, canGoBack: () => stacked, back: () => route('back') },
          useLocalSearchParams: () => ({ id, saved }), useNavigation: empty, useIsFocused: () => focused },
        'expo-router/react-navigation': { usePreventRemove(enabled) {
          React.useLayoutEffect(() => { if (focused) state.preventRemove = enabled; });
        } },
        '@/lib/data': data, '@/lib/training-comparison': library('training-comparison'),
        '@/lib/training-progress': library('training-progress'), '@/ui/theme': theme,
        '@/ui/components': { ...components, Page: group, Header: ({ eyebrow }) => jsx.jsx(Control, { children: eyebrow }), SectionTitle: empty, IconButton: Control },
        '@/ui/set-display': component('ui/set-display.tsx')({
          ...imports, './components': components, './theme': theme, '@/lib/training-progress': library('training-progress'),
        }),
        '@/ui/rpe-picker': {}, '@/ui/plan-load-review': component('ui/plan-load-review.tsx')({
          ...imports, '@/lib/data': data, '@/lib/plan-load-review': library('plan-load-review'),
          './components': { ...components, SectionTitle: empty },
        }),
      };
      await show(component('app/history/[id].tsx')(deps).default);
      if (!edit) return;
      await send(() => controls.get('编辑训练记录').onPress());
      assert.deepEqual(routes.at(-1), { pathname: '/history/edit/[id]', params: { id } });
      const Editor = component('app/history/edit/[id].tsx')(deps).default;
      await show(Editor);
      return async value => {
        focused = value;
        coveredEditor = value ? undefined : Editor;
        await show(Editor);
      };
    },
    async showProgress(exerciseId) {
      const progress = library('training-progress');
      const display = component('ui/set-display.tsx')({
        ...imports, './components': components, './theme': theme, '@/lib/training-progress': progress,
      });
      const visuals = { ...imports, './components': components, './theme': theme, '@/lib/training-progress': progress };
      const chart = component('ui/training-progress-chart.tsx')(visuals);
      const calendar = component('ui/training-progress-calendar.tsx')({ ...visuals, './components': { ...components, IconButton: Control } });
      const Segmented = ({ options, onChange }) => options.map(({ label, value }) =>
        jsx.jsx(Control, { label, onPress: () => onChange(value) }, value));
      const ui = { ...components, Page: group, Header: empty, Field: Control, ListRow: Control, SectionTitle: empty, Segmented };
      const exercise = component('ui/training-progress-exercise.tsx')({
        ...imports, 'react-native-safe-area-context': {}, '@/lib/data': data, '@/lib/exercise-library': {},
        './components': ui, './theme': theme, './set-display': display, './training-progress-chart': chart,
      });
      const FlatList = ({ ListHeaderComponent, data, renderItem, keyExtractor }) =>
        React.createElement(React.Fragment, null, ListHeaderComponent,
          data.map(item => React.cloneElement(renderItem({ item }), { key: keyExtractor(item) })));
      const Pressable = ({ accessibilityHint, onPress, children }) => React.createElement(React.Fragment, null,
        accessibilityHint && jsx.jsx(Control, { label: accessibilityHint, onPress }), children);
      await show(component('app/(tabs)/history.tsx')({
        ...imports, 'react-native': { ...imports['react-native'], FlatList, Pressable, ActivityIndicator: empty },
        'expo-router': { useLocalSearchParams: () => ({ exerciseId }), router: { push: route => routes.push(route) } },
        '@/lib/data': data, '@/lib/training-progress': progress, '@/lib/history-search': library('history-search'),
        '@/lib/use-training-date': { useTrainingDate: () => new Date() }, '@/ui/theme': theme, '@/ui/components': ui,
        '@/ui/set-display': display, '@/ui/training-progress-exercise': exercise, '@/ui/training-progress-chart': chart,
        '@/ui/training-progress-calendar': calendar, '@/ui/weekly-training-goal': { WeeklyTrainingGoal: empty },
        '@/ui/weekly-muscle-review': {},
      }).default);
    },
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

const start = Date.parse('2026-01-05T10:00:00');
const day = '2026-01-05';
const planId = library('plan-templates').templatePlanId('full-body', 'full');

const savedRest = {
  kind: 'rest', label: '杠铃卧推', workoutId: 'session', exerciseId: 'barbell_bench',
  startedAt: start - 89_000, deadline: start + 1000, notificationId: 'saved',
};

async function timedWorkout(t, { saved, platform, schedule, rest = 90, plankRest = 90, firstSetOnly = false } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: start });
  const timeouts = t.mock.method(globalThis, 'setTimeout');
  const store = await fixture(t);
  const { db, sql } = store;
  if (firstSetOnly) sql.exec("UPDATE workout_sets SET completed = 0 WHERE id = 'press'");
  else sql.prepare(`INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed, unit, restSeconds)
    VALUES ('second', 'session', 'barbell_bench', 0, 2, 60, 5, 0, 'reps', ?),
           ('hold', 'session', 'plank', 1, 1, 0, 30, 0, 'seconds', ?)`).run(rest, plankRest);
  await database.writeDeviceSettings(db, { restNotifications: true });
  if (saved) await database.writeDeviceValue(db, 'activeTimer', saved);
  const listeners = new Set();
  const app = {
    currentState: 'active',
    addEventListener(event, callback) {
      assert.equal(event, 'change');
      listeners.add(callback);
      return { remove: () => listeners.delete(callback) };
    },
  };
  const cancelled = [];
  const haptic = { tap: t.mock.fn(), success: t.mock.fn() };
  let notification = 0;
  const notifications = {
    scheduleTimerNotification: t.mock.fn(schedule ?? (async () => 'new-' + ++notification)),
    cancelTimerNotification: async id => cancelled.push(id),
  };
  const page = await mount(t, db, platform, { app, haptic, notifications });
  return {
    ...page, ...store, cancelled, haptic, scheduled: notifications.scheduleTimerNotification.mock,
    stored: () => database.readDeviceValue(db, 'activeTimer'),
    timeout: ms => timeouts.mock.calls.findLast(call => call.arguments[1] === ms).arguments[0],
    changeApp: state => React.act(async () => {
      app.currentState = state;
      for (const listener of listeners) listener(state);
    }),
  };
}

async function startNextPlank(page) {
  const { actions } = page.state;
  await React.act(async () => { await actions.addWorkoutExercise(await actions.startWorkout(), 'plank'); });
  await page.tap('计时 30 秒');
  const next = page.state.countdown;
  assert.equal(next.workoutId, page.state.active.workout.id);
  assert.notEqual(next.workoutId, 'session');
  assert.equal(next.notificationId, 'new-1');
  return next;
}

// Keep the crash helper separate from the test run. Node 22 may still emit TAP on stdout.
if (process.argv[2] === '--exit-at-finish') {
  await exitAtFinish();
}

test('timer: first rest after 30 idle seconds shows the stored countdown on its first frame', async t => {
  const page = await timedWorkout(t, { firstSetOnly: true });
  await React.act(async () => { t.mock.timers.tick(30_000); });
  assert.equal(page.state.countdown, null);
  const controls = t.mock.method(page.controls, 'set');
  await page.tap('完成第 1 组');
  const saved = await page.stored();
  assert.equal(page.read().completed, 1);
  assert.deepEqual([saved.kind, saved.startedAt, saved.deadline - Date.now()], ['rest', start + 30_000, 90_000]);
  // Capture the first layout commit, even if a later effect updates the text within act().
  const first = controls.mock.calls.find(call => call.arguments[0] === 'text');
  assert.equal(first.arguments[1].children, '1:30');

  await page.unmount();
  t.mock.timers.tick(30_000);
  await page.showWorkout();
  assert.equal(page.controls.get('text').children, '1:00');
  assert.deepEqual(await page.stored(), saved);
});

test('timer: a late checkbox save cannot replace a newer exercise countdown', async t => {
  const page = await timedWorkout(t, { platform: 'web' });
  const release = page.hold();
  await page.tap('完成第 2 组');
  assert.equal(page.controls.get('计时 30 秒').disabled, false);
  await page.tap('计时 30 秒');
  const exercise = page.state.countdown;
  assert.deepEqual([exercise.kind, exercise.exerciseId, exercise.deadline, exercise.notificationId],
    ['exercise', 'plank', start + 30_000, 'new-1']);
  await release();
  assert.equal(page.sql.prepare("SELECT completed FROM workout_sets WHERE id = 'second'").get().completed, 1);
  assert.deepEqual(page.state.countdown, exercise);
  assert.deepEqual(await page.stored(), exercise);
  assert.deepEqual(page.cancelled, []);
  assert.equal(page.scheduled.callCount(), 1);
  assert.equal(page.haptic.tap.mock.callCount(), 0);
});

test('timer: a zero-rest exercise loses its countdown only when its last set is saved as complete', async t => {
  const page = await timedWorkout(t, { rest: 0, plankRest: 0 });
  await page.tap('计时 30 秒');
  await React.act(async () => { t.mock.timers.tick(10_000); });
  const running = await page.stored();
  assert.equal(running.notificationId, 'new-1');
  await page.tap('完成第 2 组'); // Bench press, not the running plank.
  assert.deepEqual(page.state.countdown, running);

  page.fail();
  const release = page.hold();
  await page.tap('完成第 1 组');
  assert.equal(page.controls.get('完成第 1 组').accessibilityState.checked, true);
  await release();
  assert.equal(page.controls.get('完成第 1 组').accessibilityState.checked, false);
  assert.deepEqual(await page.stored(), running);
  assert.deepEqual(page.cancelled, []);

  page.sql.exec('DROP TRIGGER reject_edit');
  await page.tap('完成第 1 组');
  assert.equal(page.sql.prepare("SELECT completed FROM workout_sets WHERE id = 'hold'").get().completed, 1);
  assert.equal(page.state.countdown, null);
  assert.equal(await page.stored(), null);
  assert.deepEqual(page.cancelled, ['new-1']);

  // A previous version may have left the countdown on disk alongside the completed set.
  await page.unmount();
  await database.writeDeviceValue(page.db, 'activeTimer', { ...running, notificationId: 'saved' });
  page.sql.close();
  page.sql.open();
  await page.showWorkout();
  assert.equal(page.state.countdown, null);
  assert.equal(await page.stored(), null);
  assert.deepEqual(page.cancelled, ['new-1', 'saved']);
  await React.act(async () => { t.mock.timers.tick(20_000); });
  assert.equal(page.haptic.success.mock.callCount(), 0);
  assert.ok(!page.visible().includes('计时结束，按实际完成情况勾选'));
});

for (const rollback of [false, true]) {
  test(`timer: last set ${rollback ? 'rollback keeps' : 'commit retires'} the reminder before the close receipt`, async t => {
    const page = await timedWorkout(t, { firstSetOnly: true });
    await page.unmount();
    page.sql.exec(`UPDATE workout_sets SET exerciseId = 'builtin:beast_hold', unit = 'seconds',
      weight = 0, reps = 12, restSeconds = 0 WHERE id = 'press'`);
    await page.showWorkout();
    await page.tap('计时 12 秒');
    const running = await page.stored();
    assert.equal(running.notificationId, 'new-1');
    await React.act(async () => { t.mock.timers.tick(11_000); });

    if (rollback) page.fail();
    const receipt = Promise.withResolvers();
    const transaction = page.db.withExclusiveTransactionAsync;
    let closing = false;
    t.mock.method(page.db, 'withExclusiveTransactionAsync', task => transaction(tx => {
      const close = tx.closeAsync;
      tx.closeAsync = async () => {
        closing = true;
        await receipt.promise;
        await close();
      };
      return task(tx);
    }), { times: 1 });
    try {
      await page.tap('完成第 1 组');
      assert.equal(closing, true);
      assert.equal(page.read().completed, rollback ? 0 : 1); // Independent read-only connection.
      assert.equal(page.controls.get('完成第 1 组').accessibilityState.checked, true);
      await React.act(async () => { t.mock.timers.tick(500); });
      assert.deepEqual(page.cancelled, rollback ? [] : ['new-1']);
      await React.act(async () => { t.mock.timers.tick(500); });
      assert.deepEqual([page.visible().includes('计时结束，按实际完成情况勾选'), page.haptic.success.mock.callCount()],
        [rollback, rollback ? 1 : 0]);
      assert.deepEqual(await page.stored(), rollback ? running : null);
      await React.act(async () => { t.mock.timers.tick(500); });
    } finally { await React.act(async () => { receipt.resolve(); }); }
    assert.equal(page.controls.get('完成第 1 组').accessibilityState.checked, !rollback);
    assert.equal(page.haptic.tap.mock.callCount(), rollback ? 0 : 1);
    assert.equal(page.haptic.success.mock.callCount(), rollback ? 1 : 0);
    assert.deepEqual(page.cancelled, rollback ? [] : ['new-1']);
    if (rollback) assert.match(page.controls.get('alert').children, /合成写入失败/);
  });
}

test('timer: a rejected Web set edit cannot roll back a new countdown on restart', async t => {
  const page = await timedWorkout(t, { platform: 'web', schedule: library('notifications.web').scheduleTimerNotification });
  await page.tap('完成第 2 组');
  assert.equal((await page.stored()).kind, 'rest');
  await React.act(async () => { t.mock.timers.tick(1000); });

  // Delay only the read. The completed set's zero reps fail validation inside the transaction.
  await page.change('第 2 组次数', '0');
  const gate = Promise.withResolvers();
  const read = page.db.getFirstAsync;
  t.mock.method(page.db, 'getFirstAsync', async (...args) => {
    await gate.promise;
    return read(...args);
  }, { times: 1 });
  await page.blur('第 2 组次数');
  assert.ok(page.sql.isTransaction);
  assert.equal(page.controls.get('计时 30 秒').disabled, false);
  await page.tap('计时 30 秒');
  const exercise = page.state.countdown;
  assert.deepEqual([exercise.kind, exercise.exerciseId, exercise.deadline], ['exercise', 'plank', start + 31_000]);
  await React.act(async () => { gate.resolve(); });
  assert.match(page.controls.get('alert').children, /次数未保存.*大于 0/);

  await page.unmount();
  page.sql.close();
  t.mock.timers.tick(5000);
  page.sql.open();
  assert.equal(page.sql.prepare("SELECT reps FROM workout_sets WHERE id = 'second'").get().reps, 5);
  await page.showWorkout();
  assert.deepEqual(page.state.countdown, exercise);
  assert.equal(page.controls.get('text').children, '0:25');
});

test('timer: a pending seconds edit cannot restart a countdown after skip', async t => {
  const page = await timedWorkout(t, { platform: 'web', saved: savedRest });
  await page.change('第 1 组秒数', '45');
  const release = page.hold();
  await page.tap('计时 30 秒');
  await page.tap('跳过');
  await release();
  assert.equal(page.sql.prepare("SELECT reps FROM workout_sets WHERE id = 'hold'").get().reps, 45);
  assert.equal(page.state.countdown, null);
  assert.equal(await page.stored(), null);
  assert.deepEqual(page.cancelled, ['saved']);
  assert.equal(page.scheduled.callCount(), 0);
});

test('timer: deleting the only set after resume clears the reminder without discarding the draft', async t => {
  const page = await timedWorkout(t, { firstSetOnly: true });
  await React.act(async () => { await page.state.actions.replaceWorkoutExercise('session', 'barbell_bench', 'plank'); });
  await page.tap('计时 30 秒');
  assert.equal((await page.stored()).notificationId, 'new-1');
  await React.act(async () => { t.mock.timers.tick(2000); });
  await page.changeApp('background');
  t.mock.timers.setTime(start + 12_000);
  await page.changeApp('active');
  assert.equal(page.controls.get('text').children, '0:18');
  await page.tap('第 1 组，更多操作');
  await page.tap('删除这一组');
  assert.equal(page.alerts.at(-1).message, '平板支撑 · 第 1 组');
  await React.act(async () => { page.alerts.at(-1).buttons.find(b => b.text === '删除').onPress(); });
  assert.equal(page.state.countdown, null);
  assert.equal(await page.stored(), null);
  assert.deepEqual(page.cancelled, ['new-1']);

  await page.unmount();
  page.sql.close();
  t.mock.timers.setTime(start + 15_000);
  page.sql.open();
  assert.equal(page.sql.prepare("SELECT count(*) AS n FROM workout_sets WHERE workoutId = 'session'").get().n, 0);
  await page.showWorkout();
  assert.equal(page.state.active.workout.id, 'session');
  assert.equal(page.state.countdown, null);
  await React.act(async () => { t.mock.timers.tick(15_000); });
  assert.equal(page.haptic.success.mock.callCount(), 0);
  assert.ok(!page.visible().includes('计时结束，按实际完成情况勾选'));
  assert.deepEqual(page.cancelled, ['new-1']);
  assert.equal(page.scheduled.callCount(), 1);
});

test('timer: a failed set read after deleting the last row cannot leave a reminder for it', async t => {
  const page = await timedWorkout(t, { firstSetOnly: true });
  await React.act(async () => { await page.state.actions.replaceWorkoutExercise('session', 'barbell_bench', 'builtin:ape_hold'); });
  await page.change('第 1 组秒数', '37');
  await page.blur('第 1 组秒数');
  await page.change('训练笔记', '合成笔记-37');
  await page.blur('训练笔记');
  await page.tap('计时 37 秒');
  await React.act(async () => { t.mock.timers.tick(1000); });
  assert.equal(page.controls.get('text').children, '0:36');
  assert.equal((await page.stored()).notificationId, 'new-1');
  await React.act(async () => { page.controls.get('第 1 组，更多操作').onLongPress(); });

  // The delete runs on its own connection. Only the first main-connection set read can fail.
  let denied = false;
  failReads(page.sql, 'workout_sets', () => {
    if (denied) return false;
    denied = true;
    return true;
  });
  await React.act(async () => { page.alerts.at(-1).buttons.find(b => b.text === '删除').onPress(); });
  failReads(page.sql, null);

  const check = new DatabaseSync(page.sql.location(), { readOnly: true });
  try {
    const draft = check.prepare(`SELECT endedAt, note, (SELECT count(*) FROM workout_sets WHERE workoutId = w.id) AS n
      FROM workouts w WHERE id = 'session'`).get();
    assert.deepEqual({ ...draft }, { endedAt: null, note: '合成笔记-37', n: 0 });
  } finally { check.close(); }
  assert.equal(page.state.countdown, null);
  assert.deepEqual(page.state.active.sets, []);
  assert.equal(page.state.active.workout.note, '合成笔记-37');
  assert.ok(!page.controls.has('alert'));
  assert.equal(await page.stored(), null);
  assert.deepEqual(page.cancelled, ['new-1']);
  await React.act(async () => { t.mock.timers.tick(36_000); });
  assert.equal(page.haptic.success.mock.callCount(), 0);
  assert.ok(!page.visible().includes('计时结束，按实际完成情况勾选'));
});

test('timer: a saved countdown for an absent exercise is cleared even when the draft has other sets', async t => {
  const saved = { ...savedRest, kind: 'exercise', exerciseId: 'plank', label: '平板支撑', startedAt: start, deadline: start + 30_000 };
  const page = await timedWorkout(t, { firstSetOnly: true, saved });
  assert.deepEqual(page.state.active.sets.map(set => set.exerciseId), ['barbell_bench']);
  assert.equal(page.state.countdown, null);
  assert.equal(await page.stored(), null);
  assert.deepEqual(page.cancelled, ['saved']);
});

test('timer: deleting other sets keeps the countdown while its exercise still has a set', async t => {
  const page = await timedWorkout(t);
  await page.tap('计时 30 秒');
  const saved = await page.stored();
  const { actions } = page.state;
  await React.act(async () => {
    await actions.deleteSet('press', 'session');
    await actions.deleteSet('second', 'session');
    await actions.addSet('session', 'plank');
    await actions.deleteSet('hold', 'session');
  });
  assert.deepEqual(page.state.active.sets.map(set => set.exerciseId), ['plank']);
  assert.deepEqual(page.state.countdown, saved);
  assert.deepEqual(await page.stored(), saved);
  assert.deepEqual(page.cancelled, []);
  await React.act(async () => { t.mock.timers.tick(30_000); });
  assert.equal(page.haptic.success.mock.callCount(), 1);
});

test('timer: cancelling discard and returning during a set write preserves the draft through finish', async t => {
  const page = await timedWorkout(t, { platform: 'web', saved: savedRest });
  const release = page.hold();
  await page.change(reps, '9');
  await page.blur(reps);
  await page.tap('更多操作：放弃训练');
  await React.act(async () => { page.alerts.at(-1).buttons.find(b => b.text === '继续训练').onPress?.(); });
  await page.tap('返回');
  assert.deepEqual(page.routes, ['back']);
  await page.showPlanScreen('app/(tabs)/index.tsx');
  assert.deepEqual(page.read(), original);
  await page.tap('继续训练');
  await page.showWorkout();
  assert.equal(page.controls.get(reps).value, '9');
  assert.deepEqual(page.state.countdown, savedRest);
  await page.change('训练笔记', '返回后补记九次');
  await page.finish();
  assert.deepEqual(page.read(), original);
  assert.deepEqual(page.cancelled, []);
  await release();
  const saved = page.read();
  assert.ok(saved.endedAt);
  assert.deepEqual(saved, { ...original, reps: 9, note: '返回后补记九次', endedAt: saved.endedAt });
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'session', saved: '1' } });
  assert.deepEqual(page.cancelled, ['saved']);
  assert.equal(await page.stored(), null);
});

test('timer: a committed discard behind a pending set survives a failed main-connection read', async t => {
  const page = await timedWorkout(t, { saved: savedRest });
  const expire = page.timeout(1000);
  const skip = page.controls.get('跳过').onPress;
  const edit = t.mock.method(page.state.actions, 'updateSet');
  const discard = t.mock.method(page.state.actions, 'discardWorkout');
  const release = page.hold();
  await page.change(reps, '9');
  await page.blur(reps);
  const afterEdit = edit.mock.calls[0].result.then(page.read);
  await page.tap('更多操作：放弃训练');
  await React.act(async () => { page.alerts.at(-1).buttons.find(b => b.text === '放弃').onPress(); });
  // The deadline can arrive after navigation is requested but before React runs effect cleanup.
  const atDeadline = discard.mock.calls[0].result.then(() => {
    assert.deepEqual(page.routes, ['/']);
    t.mock.timers.tick(1000);
  });
  assert.deepEqual(page.read(), original);
  assert.deepEqual(page.state.countdown, savedRest);

  // Both writes use exclusive connections. Only a separate read after COMMIT can fail here.
  failReads(page.sql, 'workouts');
  await Promise.all([release(), atDeadline]);
  failReads(page.sql, null);
  assert.equal(page.attempts.edit, 1);
  assert.deepEqual(await afterEdit, { ...original, reps: 9 });
  assert.equal(page.sql.prepare("SELECT count(*) AS n FROM workouts WHERE id = 'session'").get().n, 0);
  assert.equal(page.sql.prepare("SELECT count(*) AS n FROM workout_sets WHERE workoutId = 'session'").get().n, 0);
  await React.act(async () => { t.mock.timers.tick(1000); });
  assert.equal(page.state.active.workout, null);
  assert.deepEqual(page.state.active.sets, []);
  assert.equal(page.state.countdown, null);
  assert.equal(await page.stored(), null);
  assert.equal(page.haptic.success.mock.callCount(), 0);
  assert.deepEqual(page.alerts.map(a => a.title), ['放弃本次训练？']);
  assert.deepEqual(page.routes, ['/']);
  assert.deepEqual(page.cancelled, ['saved']);

  const next = await startNextPlank(page);
  await React.act(async () => { expire(); skip(); });
  assert.equal(page.haptic.success.mock.callCount(), 0);
  assert.deepEqual(page.state.countdown, next);
  assert.deepEqual(await page.stored(), next);
});

test('timer: discard and start from plans retires the old rest while close stalls and then fails', async t => {
  const page = await timedWorkout(t, { saved: savedRest });
  const { actions } = page.state;
  let plan;
  await React.act(async () => {
    plan = await actions.savePlan('新卧推', '', [{ ...bench, restSeconds: 15 }]);
    await actions.setPlanFavorite(plan, true);
  });
  await page.showPlanScreen('app/(tabs)/plans.tsx');
  await page.tap('常用计划，1 个');
  await page.tap('开始训练');
  let closing = false;
  const release = Promise.withResolvers();
  const transaction = page.db.withExclusiveTransactionAsync;
  t.mock.method(page.db, 'withExclusiveTransactionAsync', task => transaction(tx => {
    const close = tx.closeAsync;
    tx.closeAsync = async () => {
      closing = true;
      await release.promise;
      await close();
      throw Error('合成关闭异常');
    };
    return task(tx);
  }), { times: 1 });
  try {
    await React.act(async () => { page.alerts.at(-1).buttons.find(b => b.text === '放弃并开始').onPress(); });
    assert.equal(closing, true);
    const check = new DatabaseSync(page.sql.location(), { readOnly: true });
    try {
      assert.equal(check.prepare("SELECT count(*) n FROM workouts WHERE id = 'session'").get().n, 0);
      assert.equal(check.prepare("SELECT count(*) n FROM workout_sets WHERE workoutId = 'session'").get().n, 0);
    } finally { check.close(); }
    await React.act(async () => { t.mock.timers.tick(1000); });
    assert.equal(page.haptic.success.mock.callCount(), 0);
    assert.deepEqual(page.cancelled, ['saved']);
    assert.equal(await page.stored(), null);
  } finally { await React.act(async () => { release.resolve(); }); }

  assert.deepEqual(page.routes, ['/workout']);
  assert.deepEqual(page.cancelled, ['saved']);
  assert.equal(await page.stored(), null);
  const next = page.state.active.workout;
  assert.equal(next.planId, plan);
  assert.notEqual(next.id, 'session');
  await page.showWorkout();
  await page.tap('完成第 1 组');
  assert.equal((await page.stored()).workoutId, next.id);
  await React.act(async () => { t.mock.timers.tick(15_000); });
  assert.equal(page.haptic.success.mock.callCount(), 1);
});

test('timer: a rolled back discard keeps the draft and its original rest reminder', async t => {
  const page = await timedWorkout(t, { saved: savedRest });
  const transaction = page.db.withExclusiveTransactionAsync;
  t.mock.method(page.db, 'withExclusiveTransactionAsync', task => transaction(async tx => {
    await task(tx);
    throw Error('合成提交前中断');
  }), { times: 1 });
  await page.tap('更多操作：放弃训练');
  await React.act(async () => { page.alerts.at(-1).buttons.find(b => b.text === '放弃').onPress(); });
  assert.equal(page.alerts.at(-1).title, '放弃训练失败');
  assert.deepEqual(page.routes, []);
  assert.deepEqual(page.read(), original);
  assert.deepEqual(page.state.countdown, savedRest);
  assert.deepEqual(await page.stored(), savedRest);
  assert.deepEqual(page.cancelled, []);
  await React.act(async () => { t.mock.timers.tick(1000); });
  assert.equal(page.haptic.success.mock.callCount(), 1);
});

test('discard: home resumes the same draft after cancellation or a blocked delete, and only a successful retry clears it', async t => {
  const { page, sql, rows, reopen } = await historyFixture(t);
  const { state, alerts, routes, controls } = page;
  const reopenHome = () => reopen(() => page.showPlanScreen('app/(tabs)/index.tsx'));
  const stored = () => ({ workouts: sql.prepare('SELECT * FROM workouts ORDER BY id').all(), sets: rows() });
  const history = stored();
  await React.act(async () => { await state.actions.repeatWorkout('B'); });
  await page.tap('完成第 1 组');
  await page.change('训练笔记', '重练第一组');
  await page.blur('训练笔记');
  const draftId = state.active.workout.id;
  const withDraft = stored();
  assert.equal(withDraft.workouts.find(w => w.id === draftId).note, '重练第一组');

  async function choose(text) {
    await page.tap('更多操作：放弃训练');
    const prompt = alerts.at(-1);
    assert.equal(prompt.title, '放弃本次训练？');
    await React.act(async () => { prompt.buttons.find(button => button.text === text).onPress?.(); });
  }
  async function resume() {
    await reopenHome();
    assert.deepEqual(stored(), withDraft);
    assert.ok(!controls.has('自由训练'));
    const button = controls.get('继续训练');
    assert.ok(button && !button.disabled && !button.loading);
    const before = routes.length;
    await page.tap('继续训练');
    assert.deepEqual(routes.slice(before), ['/workout']);
    await page.showWorkout();
    assert.equal(state.active.workout.id, draftId);
    assert.equal(controls.get('完成组').value, '1/3');
    assert.equal(controls.get('训练笔记').value, '重练第一组');
  }

  await choose('继续训练');
  assert.deepEqual(alerts.map(a => a.title), ['放弃本次训练？']);
  assert.deepEqual(routes, []);
  await resume();

  const writer = new DatabaseSync(sql.location());
  try {
    writer.exec('BEGIN IMMEDIATE');
    const discard = t.mock.method(state.actions, 'discardWorkout');
    await choose('放弃');
    await assert.rejects(discard.mock.calls[0].result, { errcode: 5 }); // SQLITE_BUSY
  } finally { writer.close(); }
  assert.equal(alerts.at(-1).title, '放弃训练失败');
  assert.deepEqual(routes, ['/workout']);
  assert.equal(state.active.workout.id, draftId);
  await resume();

  await choose('放弃');
  assert.deepEqual(routes, ['/workout', '/workout', '/']);
  await reopenHome();
  assert.deepEqual(stored(), history);
  assert.ok(!controls.has('继续训练'));
  assert.ok(controls.has('自由训练'));
});

test('timer: finish invalidates restored rest before active reload, including a queued callback after resume', async t => {
  const page = await timedWorkout(t, { saved: savedRest });
  assert.deepEqual(page.state.countdown, savedRest);
  const late = page.timeout(1000);
  const finish = t.mock.method(page.state.actions, 'finishWorkout');
  const reload = Promise.withResolvers();
  const read = page.db.getFirstAsync;
  const held = t.mock.method(page.db, 'getFirstAsync', async (...args) => {
    const value = await read(...args);
    await reload.promise;
    return value;
  }, { times: 1 });
  await page.finish();
  assert.ok(page.read().endedAt);
  assert.match(held.mock.calls[0].arguments[0], /WHERE endedAt IS NULL/);
  assert.deepEqual(page.routes, []);
  await page.changeApp('background');
  t.mock.timers.setTime(start + 2000);
  await page.changeApp('active');
  assert.equal(page.state.countdown, null);
  assert.equal(await page.stored(), null);
  assert.deepEqual(page.cancelled, ['saved']);
  await React.act(async () => { reload.resolve(); });
  assert.equal(page.routes.at(-1).params.id, 'session');
  const next = await startNextPlank(page);
  await React.act(async () => {
    late();
    await page.state.actions.finishWorkout(...finish.mock.calls[0].arguments);
  });
  assert.equal(page.attempts.finish, 1);
  assert.equal(page.haptic.success.mock.callCount(), 0);
  assert.deepEqual(page.state.countdown, next);
  assert.deepEqual(await page.stored(), next);
  assert.deepEqual(page.cancelled, ['saved']);
  assert.equal(page.state.active.sets[0].completed, 0);
  assert.deepEqual(page.state.history.workouts.map(w => w.id), ['session']);
});

test('timer: a delayed finish cleanup cannot delete the next countdown on disk', async t => {
  const page = await timedWorkout(t, { saved: savedRest });
  const cleanup = Promise.withResolvers();
  const run = page.db.runAsync;
  const held = t.mock.method(page.db, 'runAsync', async (...args) => {
    await cleanup.promise;
    return run(...args);
  }, { times: 1 });
  await page.finish();
  assert.ok(page.read().endedAt);
  assert.equal(held.mock.calls[0].arguments[1], 'device.activeTimer');
  assert.deepEqual(page.cancelled, ['saved']);
  const next = await startNextPlank(page);
  await React.act(async () => { cleanup.resolve(); });
  assert.deepEqual(await page.stored(), next);
  await page.unmount();
  await page.showWorkout();
  assert.deepEqual(page.state.countdown, next);
});

test('timer: a repeat keeps its first note and rest after a late blur and notification from the previous workout', async t => {
  const page = await timedWorkout(t, { firstSetOnly: true });
  const receipt = Promise.withResolvers();
  page.scheduled.mockImplementationOnce(() => receipt.promise);
  await page.tap('完成第 1 组');
  const first = await page.stored();
  assert.deepEqual([first.workoutId, first.kind, first.notificationId], ['session', 'rest', null]);
  await page.change('训练笔记', '  甲末组停顿  ');
  const lateBlur = page.controls.get('训练笔记').onBlur;
  await page.finish();
  const saved = page.read();
  assert.ok(saved.endedAt);
  assert.deepEqual(saved, { ...original, endedAt: saved.endedAt, note: '甲末组停顿' });

  await page.showHistory('session');
  await page.tap('再练一次');
  await page.showWorkout();
  const second = page.state.active.workout.id;
  assert.notEqual(second, 'session');
  assert.equal(page.controls.get('训练笔记').value, '');
  assert.equal(page.state.countdown, null);
  await page.change(reps, '7');
  await page.tap('完成第 1 组');
  // Both rests have the same exercise, label, start and deadline.
  const next = { ...first, workoutId: second, restSetId: page.state.active.sets[0].id, notificationId: 'new-1' };
  assert.deepEqual(await page.stored(), next);
  const note = '乙首组窄握';
  await page.change('训练笔记', note);
  await page.blur('训练笔记');
  assert.equal(page.sql.prepare('SELECT note FROM workouts WHERE id = ? AND endedAt IS NULL').get(second).note, note);
  await React.act(async () => {
    lateBlur();
    receipt.resolve('late-A');
  });
  assert.deepEqual(page.cancelled, ['late-A']);
  assert.deepEqual(page.state.countdown, next);
  assert.equal(page.controls.get('训练笔记').value, note);

  // Reopen before a second blur or finish can repair a missed draft write.
  await page.unmount();
  page.sql.close();
  page.sql.open();
  await page.showWorkout();
  assert.deepEqual(page.read(), saved);
  assert.deepEqual(page.state.history.workouts.map(w => [w.id, w.note]), [['session', saved.note]]);
  assert.deepEqual(page.state.active.sets.map(s => [s.workoutId, s.reps, s.completed]), [[second, 7, 1]]);
  assert.equal(page.controls.get('训练笔记').value, note);
  assert.deepEqual(page.state.countdown, next);
});

test('timer: a rest due at backgrounding stays silent on resume through the next set and finish', async t => {
  const page = await timedWorkout(t, { rest: 45 });
  await page.tap('完成第 2 组');
  await React.act(async () => { t.mock.timers.tick(44_999); });
  assert.equal(page.controls.get('text').children, '0:01');

  // Advance the wall clock without dispatching the due JS timeout until after resume.
  t.mock.timers.setTime(start + 45_000);
  await page.changeApp('background');
  t.mock.timers.setTime(start + 47_000);
  await page.changeApp('active');
  assert.equal(page.controls.get('text').children, '0:00');
  assert.ok(page.visible().includes('休息结束，开始下一组'));
  await React.act(async () => { t.mock.timers.tick(0); });
  assert.equal(page.haptic.success.mock.callCount(), 0);
  assert.equal(page.scheduled.callCount(), 1);
  assert.deepEqual(page.cancelled, []);

  await page.tap('计时 30 秒');
  assert.equal(page.controls.get('text').children, '0:30');
  assert.equal((await page.stored()).notificationId, 'new-2');
  assert.deepEqual(page.cancelled, ['new-1']);
  await React.act(async () => { t.mock.timers.tick(29_999); });
  assert.equal(page.haptic.success.mock.callCount(), 0);
  await React.act(async () => { t.mock.timers.tick(1); });
  assert.equal(page.haptic.success.mock.callCount(), 1);
  assert.equal(page.controls.get('完成第 1 组').accessibilityState.checked, false);
  await page.tap('完成第 1 组');
  assert.equal(page.controls.get('text').children, '1:30');
  assert.deepEqual(page.cancelled, ['new-1', 'new-2']);

  await page.change('训练笔记', '返回后完成平板支撑');
  await page.finish();
  assert.deepEqual(page.read(), { ...original, endedAt: new Date().toISOString(), note: '返回后完成平板支撑' });
  assert.equal(page.sql.prepare("SELECT completed FROM workout_sets WHERE id = 'hold'").get().completed, 1);
  assert.deepEqual(page.routes, [{ pathname: '/history/[id]', params: { id: 'session', saved: '1' } }]);
  await React.act(async () => { t.mock.timers.tick(90_000); });
  assert.equal(page.state.countdown, null);
  assert.equal(await page.stored(), null);
  assert.equal(page.haptic.success.mock.callCount(), 1);
  assert.deepEqual(page.cancelled, ['new-1', 'new-2', 'new-3']);
  assert.deepEqual(page.scheduled.calls.map(call => call.arguments), [
    [45, '休息结束', '可以开始下一组了 · 杠铃卧推'],
    [30, '计时结束', '平板支撑：按实际完成情况勾选这一组'],
    [90, '休息结束', '可以开始下一组了 · 平板支撑'],
  ]);
});

test('timer: a paused breathing guide excludes background time and repeated completion counts the set once', async t => {
  const page = await timedWorkout(t, { firstSetOnly: true });
  await page.unmount();
  page.sql.prepare('UPDATE workouts SET startedAt = ?').run(new Date(start).toISOString());
  page.sql.exec(`UPDATE workout_sets SET exerciseId = 'builtin:diaphragmatic_breathing',
    weight = 0, reps = 16, unit = 'seconds', restSeconds = 0 WHERE id = 'press'`);
  await page.showWorkout();
  const tick = ms => React.act(async () => { t.mock.timers.tick(ms); });
  await page.tap('呼吸引导 16 秒');
  await page.tap('开始引导');
  await tick(3000);
  await page.tap('暂停引导');
  await tick(2000);
  await page.changeApp('background');
  t.mock.timers.setTime(Date.now() + 90_000);
  await page.changeApp('active');
  await tick(5000);
  assert.ok(page.visible().includes('已暂停'));
  assert.ok(page.visible().includes('剩余 13 秒 · 已完成 0 个循环'));
  await page.tap('继续引导');
  await tick(12_000);
  assert.ok(page.visible().includes('剩余 1 秒 · 已完成 1 个循环'));
  await tick(1000);
  assert.ok(page.visible().includes('引导完成'));
  assert.ok(page.visible().includes('剩余 0 秒 · 已完成 2 个循环'));
  await page.tap('关闭引导');

  const label = '完成第 1 组';
  assert.equal(page.read().completed, 0);
  await page.tap(label);
  assert.equal(page.read().completed, 1);
  await page.tap(label);
  assert.equal(page.read().completed, 0);
  // Both presses reach the same unchecked row before React renders the first save.
  await React.act(async () => {
    const { onPress } = page.controls.get(label);
    onPress();
    onPress();
  });
  await page.change('训练笔记', '暂停后继续腹式呼吸');
  await page.finish();
  assert.deepEqual(page.read(), {
    weight: 0, reps: 16, completed: 1, endedAt: new Date(start + 113_000).toISOString(), note: '暂停后继续腹式呼吸',
  });
  assert.deepEqual(page.routes, [{ pathname: '/history/[id]', params: { id: 'session', saved: '1' } }]);
  await page.unmount();
  await page.showProgress();
  assert.equal(page.controls.get('完成组数').value, '1');
  assert.ok(page.visible().includes('计时组总时长 · 16 秒'));
});

test('timer: resuming after an extension ignores the old expiry but keeps the new one', async t => {
  const page = await timedWorkout(t, { saved: savedRest });
  const late = page.timeout(1000);
  await page.tap('+15 秒');
  await page.changeApp('background');
  t.mock.timers.setTime(start + 2000);
  await page.changeApp('active');
  assert.equal(page.controls.get('text').children, '0:14');
  await React.act(async () => { late(); });
  assert.equal(page.haptic.success.mock.callCount(), 0);
  await React.act(async () => { t.mock.timers.tick(14_000); });
  assert.equal(page.haptic.success.mock.callCount(), 1);
  assert.deepEqual(page.cancelled, ['saved']);
});

test('timer: a rolled back finish keeps the original reminder and resume uses the wall clock', async t => {
  const page = await timedWorkout(t, { saved: savedRest });
  page.sql.exec(`CREATE TRIGGER reject_finish BEFORE UPDATE OF endedAt ON workouts
    BEGIN SELECT RAISE(ABORT, '合成结束失败'); END`);
  await page.finish();
  assert.equal(page.alerts.at(-1).title, '保存训练失败');
  assert.equal(page.attempts.finish, 1);
  assert.equal(page.read().endedAt, null);
  assert.deepEqual(page.state.countdown, savedRest);
  assert.deepEqual(await page.stored(), savedRest);
  assert.deepEqual(page.cancelled, []);
  await page.changeApp('background');
  await React.act(async () => { t.mock.timers.tick(1100); });
  assert.equal(page.haptic.success.mock.callCount(), 0);
  await page.changeApp('active');
  assert.ok(page.visible().includes('休息结束，开始下一组'));
  assert.equal(page.controls.get('完成第 2 组').accessibilityState.checked, false);
  await page.tap('+15 秒');
  assert.equal(page.state.countdown.deadline, Date.now() + 15_000);
  await React.act(async () => { t.mock.timers.tick(15_000); });
  assert.equal(page.haptic.success.mock.callCount(), 1);
});

for (const deadline of [start + 1000, start - 601_000]) {
  test(`timer: late ${deadline > start ? 'live' : 'expired'} storage read cannot erase the next workout timer`, async t => {
    const gate = Promise.withResolvers();
    const read = database.readDeviceValue;
    const delayed = t.mock.method(database, 'readDeviceValue', async (...args) => {
      const snapshot = await read(...args);
      await gate.promise;
      return snapshot;
    }, { times: 1 });
    const page = await timedWorkout(t, { saved: { ...savedRest, deadline } });
    assert.equal(delayed.mock.callCount(), 1);
    await page.finish();
    const next = await startNextPlank(page);
    await React.act(async () => { gate.resolve(); });
    assert.deepEqual(page.state.countdown, next);
    assert.deepEqual(await page.stored(), next);
    assert.deepEqual(page.cancelled, ['saved']);
    assert.equal(page.scheduled.callCount(), 1);
  });
}

test('timer: undo retires the old rest while the next exercise saves and late callbacks leave its rest intact', async t => {
  const page = await timedWorkout(t, { rest: 30, plankRest: 60 });
  const notification = Promise.withResolvers();
  page.scheduled.mockImplementationOnce(() => notification.promise);
  await page.tap('完成第 2 组');
  await React.act(async () => { t.mock.timers.tick(29_500); });

  // SQLite has committed the undo, but the next checkbox is queued behind its receipt.
  const receipt = Promise.withResolvers();
  const transaction = page.db.withExclusiveTransactionAsync;
  t.mock.method(page.db, 'withExclusiveTransactionAsync', async task => {
    await transaction(task);
    await receipt.promise;
  }, { times: 1 });
  try {
    await page.tap('完成第 2 组');
    await page.tap('完成第 1 组');
    assert.equal(page.controls.get('完成第 1 组').accessibilityState.checked, true);
    assert.equal(page.sql.prepare("SELECT completed FROM workout_sets WHERE id = 'second'").get().completed, 0);
    assert.equal(page.read().completed, 1); // Another bench set is still complete.
    await React.act(async () => { t.mock.timers.tick(250); });
    assert.equal(await page.stored(), null);
    await React.act(async () => { t.mock.timers.tick(250); });
    assert.equal(page.haptic.success.mock.callCount(), 0);
    assert.ok(!page.visible().includes('休息结束，开始下一组'));
  } finally { await React.act(async () => { receipt.resolve(); }); }

  assert.equal(page.sql.prepare("SELECT completed FROM workout_sets WHERE id = 'hold'").get().completed, 1);
  const next = await page.stored();
  assert.deepEqual([next.kind, next.exerciseId, next.restSetId, next.label, next.deadline, next.notificationId],
    ['rest', 'plank', 'hold', '平板支撑', start + 90_000, 'new-1']);
  // Replay the expiry queued during undo. Its completion check must not clear the plank.
  const late = page.timeout(500);
  await React.act(async () => { late(); notification.resolve('late-bench'); });
  assert.deepEqual(page.cancelled, ['late-bench']);
  assert.deepEqual(page.scheduled.calls.map(call => call.arguments), [
    [30, '休息结束', '可以开始下一组了 · 杠铃卧推'],
    [60, '休息结束', '可以开始下一组了 · 平板支撑'],
  ]);
  assert.deepEqual(page.state.countdown, next);
  assert.deepEqual(await page.stored(), next);
  await React.act(async () => { t.mock.timers.tick(59_999); });
  assert.equal(page.controls.get('text').children, '0:01');
  assert.equal(page.haptic.success.mock.callCount(), 0);
  await React.act(async () => { t.mock.timers.tick(1); });
  assert.equal(page.haptic.success.mock.callCount(), 1);
  assert.ok(page.visible().includes('休息结束，开始下一组'));
});

for (const rollback of [false, true]) {
  test(`timer: a failed expiry read after undo ${rollback ? 'preserves the rest on rollback' : 'retires the rest on commit'}`, async t => {
    const page = await timedWorkout(t, { firstSetOnly: true });
    await page.unmount();
    page.sql.exec(`UPDATE workout_sets SET exerciseId = 'barbell_row', setNumber = 2, restSeconds = 45;
      INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed, restSeconds)
      VALUES ('first', 'session', 'barbell_row', 0, 1, 40, 8, 1, 45),
             ('calf', 'session', 'calf_raise', 1, 1, 20, 12, 0, 75)`);
    await page.showWorkout();
    const notification = Promise.withResolvers();
    page.scheduled.mockImplementationOnce(() => notification.promise);
    const buzzes = [];
    page.haptic.success.mock.mockImplementation(() => buzzes.push(Date.now() - start));
    const tick = ms => React.act(async () => { t.mock.timers.tick(ms); });
    await page.tap('完成第 2 组');
    assert.equal((await page.stored()).restSetId, 'press');
    await tick(44_200);

    // The early check sees the old value. Hold only the receipt across the deadline.
    if (rollback) page.fail();
    const release = page.hold();
    const receipt = Promise.withResolvers();
    const transaction = page.db.withExclusiveTransactionAsync;
    t.mock.method(page.db, 'withExclusiveTransactionAsync', async task => {
      try { await transaction(task); } finally { await receipt.promise; }
    }, { times: 1 });
    let atDeadline;
    try {
      await page.tap('完成第 2 组');
      if (!rollback) await page.tap('完成第 1 组');
      await tick(300);
      assert.equal(page.read().completed, 1);
      await release();
      assert.equal(page.read().completed, rollback ? 1 : 0); // Independent SQLite connection.
      assert.equal(page.state.active.committedSets.find(s => s.id === 'press').completed, 1);
      let denied = false;
      failReads(page.sql, 'workout_sets', () => {
        if (denied) return false;
        denied = true;
        return true;
      });
      await tick(500);
      assert.ok(denied);
      atDeadline = { ended: page.visible().includes('休息结束，开始下一组'), set: (await page.stored())?.restSetId };
      await tick(500);
    } finally {
      failReads(page.sql, null);
      await React.act(async () => { receipt.resolve(); });
    }
    await React.act(async () => { notification.resolve('late-row'); });
    if (rollback) {
      assert.match(page.controls.get('alert').children, /合成写入失败/);
      assert.equal((await page.stored()).restSetId, 'press');
    } else {
      assert.deepEqual(page.cancelled, ['late-row']);
      assert.equal((await page.stored()).restSetId, 'calf');
      await tick(75_000);
      assert.ok(page.visible().includes('休息结束，开始下一组'));
    }
    assert.deepEqual({ ...atDeadline, buzzes }, rollback
      ? { ended: true, set: 'press', buzzes: [45_000] }
      : { ended: false, set: undefined, buzzes: [120_500] });
  });
}

test('timer: matching timestamps cannot transfer a late notification or buzz to the next set', async t => {
  const pending = Promise.withResolvers();
  const page = await timedWorkout(t, { rest: 30, schedule: async (_, title) => title === '休息结束' ? pending.promise : 'exercise' });
  await page.tap('完成第 2 组');
  assert.equal(page.haptic.tap.mock.callCount(), 1);
  const rest = page.state.countdown;
  const late = page.timeout(30_000);
  await page.tap('计时 30 秒');
  const exercise = page.state.countdown;
  assert.deepEqual([rest.kind, exercise.kind, exercise.startedAt, exercise.deadline, exercise.notificationId],
    ['rest', 'exercise', rest.startedAt, rest.deadline, 'exercise']);
  await React.act(async () => { pending.resolve('rest'); });
  assert.deepEqual(page.state.countdown, exercise);
  assert.deepEqual(await page.stored(), exercise);
  assert.deepEqual(page.cancelled, ['rest']);
  await React.act(async () => { t.mock.timers.tick(30_000); });
  assert.equal(page.haptic.success.mock.callCount(), 1);
  await React.act(async () => { late(); });
  assert.equal(page.haptic.success.mock.callCount(), 1);
});

// The parent owns the temporary file. Do not unwind through rollback, close or a screen callback.
async function exitAtFinish() {
  const [, , , phase, filename, timestamp] = process.argv;
  assert.match(relative(tmpdir(), filename), /^lianji-finish-\w+[/\\]training\.sqlite$/);
  test.mock.timers.enable({ apis: ['Date'], now: Number(timestamp) });
  const store = await openStore(filename, phase);
  const page = await mount(test, store.db);
  const { actions } = page.state;
  await React.act(async () => {
    await actions.scheduleProgram('full-body', { startDay: day, weeks: 2, weekdays: [1] });
    await actions.savePlan('合成卧推', '计划笔记', [{ exerciseId: 'barbell_bench', sets: 3, weight: 50, reps: 5 }], planId);
    await actions.startWorkout(planId);
  });
  await page.change(weight, '72,5');
  await page.change(reps, '8');
  await page.tap('完成第 1 组');
  await page.change('第 2 组重量，千克', '65');
  await page.tap('完成第 2 组');
  await page.change('训练笔记', '完成笔记');
  await page.focus('第 2 组次数');
  await page.change('第 2 组次数', '9');
  // Capture the client's IDs before the crash, independently of the reopened database.
  const { active } = page.state;
  writeSync(3, JSON.stringify({ id: active.workout.id, setIds: active.sets.map(s => s.id), note: page.controls.get('训练笔记').value }));
  test.mock.timers.tick(30_000);
  await page.finish();
  assert.fail('Did not reach the finish commit');
}

function checkSchedule(schedule, workouts, sets, done) {
  const keys = library('training-schedule').completedScheduleKeys(workouts, sets);
  const [progress] = library('program-calendar').programAdherence(schedule, keys, day);
  assert.deepEqual([progress.total, progress.done, progress.next.day], [2, done, done ? '2026-01-12' : day]);
}

function checkExport(backup, first, second) {
  const { workouts, workout_sets: sets, exercises } = backup.tables;
  assert.equal(workouts.length, 2);
  assert.equal(sets.length, 6);
  checkSchedule(backup.schedule, workouts, sets, 1);
  const { sessions } = library('training-progress').buildTrainingProgress(workouts, sets);
  assert.deepEqual(new Map(sessions.map(s => [s.workout.id, [s.completedSets, s.volume]])),
    new Map([[first, [2, 75 * 8 + 65 * 10]], [second, [1, 50 * 5]]]));
  const review = library('training-review').trainingReview(workouts, sets, new Date(), 'recent');
  assert.deepEqual([review.sessions, review.sets, review.activeDays], [2, 3, 1]);
  const { rows } = library('workout-csv').workoutExport(workouts, sets, exercises, day, day, false);
  assert.deepEqual(rows.map(r => [r.session, r.group, r.kg, r.reps]), [[1, 1, 75, 8], [1, 2, 65, 10], [2, 1, 50, 5]]);
}

for (const [phase, status] of [['before', 81], ['after', 82]]) {
  test(`restart immediately ${phase} finish COMMIT, retry, edit and restore with an adjacent session`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: start + 60_000 });
    let request;
    const { db, sql, attempts } = await temporaryStore(t, filename => {
      const child = spawnSync(process.execPath, [import.meta.filename, '--exit-at-finish', phase, filename, String(start)], {
        // Dedicated fd for the pre-crash snapshot; TAP is not part of the JSON protocol.
        stdio: ['ignore', 'pipe', 'inherit', 'pipe'], encoding: 'utf8', env: { TMPDIR: tmpdir() },
      });
      assert.ifError(child.error);
      assert.equal(child.signal, null);
      assert.equal(child.status, status);
      request = JSON.parse(child.output[3]);
    });
    const committed = phase === 'after';
    const { id, note } = request;
    const workouts = sql.prepare('SELECT * FROM workouts').all();
    const endedAt = new Date(start + 30_000).toISOString();
    assert.deepEqual(workouts.map(w => [w.id, w.planId, w.endedAt, w.note]),
      [[id, planId, committed ? endedAt : null, committed ? '完成笔记' : '计划笔记']]);
    const sets = sql.prepare('SELECT * FROM workout_sets ORDER BY setNumber').all();
    assert.deepEqual(sets.map(s => s.id), request.setIds);
    assert.deepEqual(sets.map(s => [s.workoutId, s.setNumber, s.weight, s.reps, s.completed]),
      [[id, 1, 72.5, 8, 1], [id, 2, 65, 9, 1], [id, 3, 50, 5, 0]]);

    const page = await mount(t, db);
    const { state } = page;
    const { actions } = state;
    assert.equal(state.active.workout?.id, committed ? undefined : id);
    assert.equal(state.history.workouts.length, committed ? 1 : 0);
    checkSchedule(state.library.schedule, state.history.workouts, state.history.sets, committed ? 1 : 0);
    if (committed) {
      // A cold start has no active screen. Replay the original request via its provider action.
      await React.act(async () => { await actions.finishWorkout(id, note); });
    } else {
      await page.change('训练笔记', note);
      await page.finish();
      assert.deepEqual(page.routes, [{ pathname: '/history/[id]', params: { id, saved: '1' } }]);
    }
    assert.equal(attempts.finish, committed ? 0 : 1);
    assert.equal(state.active.workout, null);
    const saved = { ...workouts[0], note, endedAt: committed ? endedAt : new Date().toISOString() };
    assert.deepEqual(state.history.workouts.map(w => ({ ...w })), [saved]);
    assert.deepEqual(state.history.sets, sets);
    checkSchedule(state.library.schedule, state.history.workouts, state.history.sets, 1);

    await page.editHistory(id);
    assert.equal(page.controls.get('杠铃卧推第 1 组重量，kg').value, '72.5');
    assert.equal(page.controls.get('杠铃卧推第 2 组次数').value, '9');
    await page.change('训练笔记', '修正笔记');
    await page.change('杠铃卧推第 1 组重量，kg', '75');
    await page.change('杠铃卧推第 2 组次数', '10');
    await page.tap('保存修改');
    assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id } });
    const edited = [{ ...sets[0], weight: 75 }, { ...sets[1], reps: 10 }, { ...sets[2] }];
    assert.deepEqual(state.history.sets.map(s => ({ ...s })), edited);

    // A stale retry must leave both the history edit and a new draft of the very same plan alone.
    await page.showWorkout();
    await React.act(async () => {
      await actions.setDeviceSettings({ healthSync: true });
      await actions.startWorkout(planId);
    });
    const second = state.active.workout.id;
    assert.notEqual(second, id);
    await page.tap('完成第 1 组');
    await React.act(async () => {
      await assert.rejects(actions.finishWorkout('missing', note));
      await actions.finishWorkout(id, note);
    });
    assert.equal(state.active.workout.id, second);
    assert.deepEqual(state.history.workouts.map(w => ({ ...w })), [{ ...saved, note: '修正笔记' }]);
    assert.deepEqual(state.history.sets.map(s => ({ ...s })), edited);
    assert.equal(page.synced.length, 0);
    await page.finish();
    assert.equal(page.routes.at(-1).params.id, second);
    assert.equal(page.synced.length, 1);
    assert.equal(page.synced[0].volumeKg, 250);

    const { parseBackup, importBackup, exportBackup } = library('backup');
    const backup = parseBackup(JSON.stringify(await actions.exportBackupData()));
    assert.deepEqual(backup.tables.workouts.find(w => w.id === id), { ...saved, note: '修正笔记' });
    assert.deepEqual(backup.tables.workout_sets.filter(s => s.workoutId === id).sort((a, b) => a.setNumber - b.setNumber), edited);
    checkExport(backup, id, second);
    const fresh = await temporaryStore(t);
    await importBackup(fresh.db, backup);
    const restored = parseBackup(JSON.stringify(await exportBackup(fresh.db)));
    assert.deepEqual(restored.tables, backup.tables);
    assert.deepEqual(restored.schedule, backup.schedule);
    assert.deepEqual(fresh.sql.prepare('PRAGMA foreign_key_check').all(), []);
    checkExport(restored, id, second);
  });
}

async function sameDayTraining(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-04T08:00:00') });
  const { db, sql } = await temporaryStore(t);
  const page = await mount(t, db);
  const { actions } = page.state;
  await React.act(async () => {
    await actions.setWeeklyGoal(2);
    await actions.scheduleProgram('full-body', { startDay: '2026-01-04', weeks: 1, weekdays: [0, 1, 2, 3] });
    await actions.savePlan('合成卧推', '', [{ exerciseId: 'barbell_bench', sets: 1, weight: 50, reps: 5 }], planId);
  });
  async function train(at) {
    t.mock.timers.setTime(Date.parse(at));
    let id;
    await React.act(async () => { id = await actions.startWorkout(planId); });
    await page.tap('完成第 1 组');
    t.mock.timers.tick(600_000);
    await page.finish();
    assert.equal(page.routes.at(-1).params.id, id);
    return id;
  }
  await train('2026-01-04T08:00:00');
  await train('2026-01-05T08:00:00');
  const morning = await train('2026-01-06T08:00:00');
  const evening = await train('2026-01-06T20:00:00');
  assert.notEqual(morning, evening);
  return { db, sql, page, morning, evening };
}

function checkTrainingDays({ history: { workouts, sets }, library: { schedule, weeklyGoal } }, todayIds) {
  const { buildTrainingProgress, buildWeeklyTrainingActivity } = library('training-progress');
  const { sessions } = buildTrainingProgress(workouts, sets);
  const weeks = buildWeeklyTrainingActivity(sessions, new Date());
  assert.deepEqual([weeklyGoal, ...weeks.map(w => w.count)], [2, 2, 1, 0, 0]);
  assert.deepEqual(weeks.reverse().flatMap(w => w.days.filter(d => d.trained).map(d => d.key)),
    ['2026-01-04', '2026-01-05', '2026-01-06']);
  const review = library('training-review').trainingReview(workouts, sets, new Date(), 'recent');
  assert.deepEqual([review.activeDays, review.sessions, review.sets], [3, 2 + todayIds.length, 2 + todayIds.length]);
  assert.deepEqual(review.weeks.at(-1).days.at(-1).entries.map(w => w.id), todayIds);
  const completed = library('training-schedule').completedScheduleWorkouts(workouts, sets);
  const [progress] = library('program-calendar').programAdherence(schedule, new Set(completed.keys()), '2026-01-06');
  assert.deepEqual([progress.done, progress.total, progress.missed, progress.next.day], [3, 4, 0, '2026-01-07']);
  assert.equal(completed.get('2026-01-06/' + planId).id, todayIds.at(-1));
}

for (const target of ['morning', 'evening']) {
  test(`same-day training: deleting the ${target} session preserves consecutive days and template progress through restore`, async t => {
    const { page, morning, evening, sql } = await sameDayTraining(t);
    const { actions, history } = page.state;
    checkTrainingDays(page.state, [morning, evening]);
    const [remove, keep] = target === 'morning' ? [morning, evening] : [evening, morning];
    const remaining = {
      workouts: history.workouts.filter(w => w.id !== remove),
      sets: history.sets.filter(s => s.workoutId !== remove),
    };
    await page.showHistory(remove);
    await page.tap('删除训练记录');
    const confirm = page.alerts.at(-1).buttons.find(button => button.style === 'destructive');
    await React.act(async () => { await confirm.onPress(); });
    assert.equal(page.routes.at(-1), '/history');
    assert.deepEqual(page.state.history, remaining);
    assert.deepEqual(sql.prepare('SELECT * FROM workouts WHERE id = ?').all(remove), []);
    assert.deepEqual(sql.prepare('SELECT * FROM workout_sets WHERE workoutId = ?').all(remove), []);
    checkTrainingDays(page.state, [keep]);
    const text = JSON.stringify(await actions.exportBackupData());
    // Remove the last session for Tuesday so a no-op restore cannot pass.
    await React.act(async () => { await actions.deleteWorkout(keep); });
    assert.equal(page.state.history.workouts.length, 2);
    await page.unmount();
    sql.close();
    sql.open();
    await page.showProgress();
    const { state } = page;
    for (const mode of ['replace', 'merge']) {
      await React.act(async () => {
        const result = await state.actions.restoreBackup(library('backup').parseBackup(text), mode);
        if (mode === 'merge') assert.deepEqual([result.workouts, result.schedule], [0, 0]);
      });
      assert.deepEqual(state.history, remaining);
      checkTrainingDays(state, [keep]);
      assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
    }
  });
}

test('same-day training: export requested immediately after deletion excludes the removed session', async t => {
  const { page, evening } = await sameDayTraining(t);
  const { actions } = page.state;
  let backup;
  await React.act(async () => {
    [, backup] = await Promise.all([actions.deleteWorkout(evening), actions.exportBackupData()]);
  });
  const { workouts, workout_sets: sets } = backup.tables;
  assert.deepEqual([workouts.length, sets.length, workouts.some(w => w.id === evening), sets.some(s => s.workoutId === evening)],
    [3, 3, false, false]);
});

test('same-day training: a failed history reload cannot leave the deleted session visible after commit', async t => {
  const { db, page, morning, evening, sql } = await sameDayTraining(t);
  const read = t.mock.method(db, 'getAllAsync', async () => { throw Error('合成回读失败'); });
  let error;
  await React.act(async () => {
    try { await page.state.actions.deleteWorkout(evening); }
    catch (cause) { error = cause; }
  });
  read.mock.restore();
  assert.equal(sql.prepare('SELECT id FROM workouts WHERE id = ?').get(evening), undefined);
  assert.deepEqual([error?.message, page.state.history.workouts.length, page.state.history.sets.length], [undefined, 3, 3]);
  checkTrainingDays(page.state, [morning]);
});

test('same-day training: the list, detail and delete prompt distinguish identical workouts by local start time', async t => {
  const { page, morning, evening } = await sameDayTraining(t);
  await page.showProgress();
  const rows = page.visible().filter(text => text.startsWith('1月6日'));
  const details = [];
  for (const id of [evening, morning]) {
    await page.showHistory(id);
    await page.tap('删除训练记录');
    details.push([page.visible().find(text => text.startsWith('1月6日')), page.alerts.at(-1).message]);
  }
  for (const [index, time] of ['20:00', '08:00'].entries()) {
    const expected = '1月6日 ' + time;
    assert.ok([rows[index], ...details[index]].every(text => text?.includes(expected)), JSON.stringify({ rows, details }));
  }
});

const sparseBackupText = readFileSync(new URL('./fixtures/backup-v3.0.0.json', import.meta.url), 'utf8');

test('v1 history keeps unchecked plans editable but counts only positive completions and timed working seconds', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-21T12:00:00') });
  const { db } = await temporaryStore(t);
  const backup = JSON.parse(sparseBackupText);
  backup.preferences.weightUnit = 'kg';
  const [mixed] = backup.tables.workouts;
  Object.assign(mixed, { startedAt: '2026-11-20T08:00:00', endedAt: '2026-11-20T08:30:00' });
  backup.tables.workouts.push(
    { ...mixed, id: 'unchecked', name: '未勾选', startedAt: '2026-11-21T08:00:00', endedAt: '2026-11-21T08:10:00' },
    { ...mixed, id: 'zero', name: '零秒', startedAt: '2026-11-21T09:00:00', endedAt: '2026-11-21T09:10:00' },
  );
  const [hold, press] = backup.tables.workout_sets;
  backup.tables.workout_sets = [
    { ...press, workoutId: 'unchecked', completed: 0 },
    { ...hold, id: 'zero-hold', workoutId: 'zero', reps: 0 },
    { ...hold, kind: 'warmup', reps: 12 },
    { ...hold, id: 'legacy', setNumber: 2, unit: undefined, weight: 4, reps: 6 },
    { ...hold, id: 'work', setNumber: 3, weight: 5, reps: 35 },
    { ...hold, id: 'skipped', setNumber: 4, completed: 0, reps: 80 },
  ];
  const { importBackup, parseBackup } = library('backup');
  await importBackup(db, parseBackup(JSON.stringify(backup)));
  const page = await mount(t, db);
  const metric = label => page.controls.get(label).value;

  await page.showPlanScreen('app/(tabs)/index.tsx');
  assert.deepEqual([metric('本周训练'), metric('完成组数')], ['1', '3']);
  assert.ok(page.controls.has('开始训练'));
  assert.ok(page.controls.has(mixed.name));
  await page.showBackup();
  assert.equal(metric('累计训练'), '1');

  await page.showProgress();
  const summary = () => ['训练次数', '训练天数', '完成组数', '训练容量 · kg × 次'].map(metric);
  assert.deepEqual(summary(), ['1', '1', '3', '24']);
  assert.ok(page.visible().includes('最近 1 次训练'));
  assert.ok(page.visible().includes('计时组总时长 · 35 秒'));

  await page.change('搜索训练记录', '平板支撑');
  const visible = page.visible();
  const matches = backup.tables.workouts.filter(w => visible.includes(w.name)).map(w => w.id);
  const { history, library: { exercises } } = page.state;
  const { sessions, rows } = library('workout-csv').workoutExport(history.workouts, history.sets, exercises, '2026-11-20', '2026-11-21', false);
  assert.deepEqual({ matches, sessions, groups: rows.map(row => [row.reps, row.seconds]) },
    { matches: [mixed.id], sessions: 1, groups: [[6, ''], ['', 35]] });
  await page.change('搜索训练记录', '');

  const today = '2026年11月21日，今天，无训练';
  assert.ok(page.controls.has(today));
  await page.tap(today);
  assert.deepEqual(summary(), ['0', '0', '0', '0']);
  assert.ok(page.visible().includes('未勾选') && page.visible().includes('零秒'));

  await page.showHistory('zero');
  assert.equal(metric('完成组数'), '0');
  await page.editHistory('zero');
  assert.equal(page.controls.get('平板支撑第 1 组时长，秒').value, '0');
  await page.showHistory(mixed.id);
  assert.ok(page.visible().includes('3 组 · 24 kg × 次 · 35 秒'));
  assert.ok(page.visible().includes('4 kg × 6 次') && page.visible().includes('12 秒'));
  const { workouts, sets } = page.state.history;
  const review = library('training-review').trainingReview(workouts, sets, new Date(), 'recent');
  assert.deepEqual([review.sessions, review.sets], [1, 2]);

  await page.showPlanScreen('app/training-schedule.tsx');
  assert.ok(page.controls.has('改期合成计划'));
  await React.act(async () => { await page.state.actions.moveSchedule(backup.schedule[0], '2026-11-22'); });
  assert.deepEqual(page.state.library.schedule.map(entry => entry.day), ['2026-11-22']);
});

for (const [localUnit, expectedUnit, expectedKg] of [[undefined, 'lb', 47.6272], ['kg', 'kg', 105]]) {
  test(`v1 pound merge after undo with ${localUnit ? 'explicit kg' : 'no saved unit'} stores 105 as ${expectedKg} kg`, async t => {
    const { db, sql } = await temporaryStore(t);
    const page = await mount(t, db);
    const { actions } = page.state;
    if (localUnit) await React.act(async () => { await actions.setPreferences({ weightUnit: localUnit }); });
    const merge = () => React.act(async () => {
      await actions.restoreBackup(library('backup').parseBackup(sparseBackupText), 'merge');
    });
    await merge();
    assert.equal(page.state.library.preferences.weightUnit, expectedUnit);
    await React.act(async () => { await actions.undoLastImport(); });
    const restored = sql.prepare("SELECT value FROM app_settings WHERE key = 'pref.weightUnit'").get();
    await merge();

    await React.act(async () => { await actions.startWorkout('p'); });
    const { id } = page.state.active.workout;
    const unit = page.state.library.preferences.weightUnit;
    await page.change(`第 2 组重量，${unit === 'lb' ? '磅' : '千克'}`, '105');
    await page.tap('完成第 2 组');
    await page.finish();
    const saved = sql.prepare(`SELECT weight, reps FROM workout_sets s JOIN workouts w ON w.id = s.workoutId
      WHERE w.id = ? AND w.endedAt IS NOT NULL AND s.completed = 1`).get(id);
    assert.deepEqual({ ...saved }, { weight: expectedKg, reps: 5 });
    assert.equal(unit, expectedUnit);
    assert.equal(restored?.value, JSON.stringify(localUnit));
  });
}

function draftOnlyBackup() {
  const backup = JSON.parse(sparseBackupText);
  backup.tables.workouts[0].endedAt = null;
  return backup;
}

function rowsById(rows) {
  return rows.map(row => ({ ...row })).sort((a, b) => a.id.localeCompare(b.id));
}

test('v1 upgrade: home opens the newer UTC session after training and restoring an offset plan history', async t => {
  const startedAt = '2026-11-21T09:05:00.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(startedAt) });
  const { importBackup, parseBackup } = library('backup');
  const legacy = JSON.parse(sparseBackupText);
  const { plans, workouts, workout_sets } = legacy.tables;
  // Written as 16:00+0800, 08:00 UTC sorts after 09:05Z as text. Both sessions have the same title.
  Object.assign(workouts[0], { name: plans[0].name, startedAt: '2026-11-21T16:00:00+0800', endedAt: '2026-11-21T16:30:00+0800' });
  const { db, sql } = await temporaryStore(t);
  await importBackup(db, parseBackup(JSON.stringify(legacy)), { snapshot: false });
  // Recreate the 3.0–3.10 workout_sets shape on this temporary v3 database.
  sql.exec('ALTER TABLE workout_sets DROP COLUMN targetReps');
  sql.close();
  sql.open();
  await database.migrate(db);
  const page = await mount(t, db);
  const { actions } = page.state;
  await React.act(async () => { await actions.startWorkout('p'); });
  const { workout: { id }, sets } = page.state.active;
  const note = '第二次推举\n多做一次';
  await page.change('第 2 组次数', '6');
  await page.tap('完成第 2 组');
  await page.change('训练笔记', note);
  t.mock.timers.tick(600_000);
  await page.finish();
  assert.equal(sql.prepare('SELECT note FROM workouts WHERE id = ?').get(id).note, note);
  const text = JSON.stringify(await actions.exportBackupData());

  // Restore over the old data so the new session must come from the export.
  await React.act(async () => { await actions.restoreBackup(legacy, 'replace'); });
  assert.deepEqual(sql.prepare('SELECT id FROM workouts').all().map(w => w.id), ['w']);
  await React.act(async () => { await actions.restoreBackup(parseBackup(text), 'replace'); });
  await page.unmount();
  sql.close();
  sql.open();
  await database.migrate(db);
  await page.showPlanScreen('app/(tabs)/index.tsx');
  const { history, library: catalog } = page.state;
  assert.deepEqual(rowsById(catalog.exercises.filter(e => e.isCustom)), legacy.tables.exercises.filter(e => e.isCustom));
  assert.deepEqual(rowsById(catalog.plans), plans);
  assert.deepEqual(rowsById(catalog.planItems), rowsById(legacy.tables.plan_items));
  assert.deepEqual(catalog.favoritePlanIds, legacy.favoritePlanIds);
  assert.deepEqual(catalog.schedule.map(row => ({ ...row })), legacy.schedule);
  assert.deepEqual(rowsById(history.workouts), rowsById([...workouts,
    { id, planId: 'p', name: plans[0].name, startedAt, endedAt: '2026-11-21T09:15:00.000Z', note },
  ]));
  assert.deepEqual(rowsById(history.sets), rowsById([
    ...workout_sets.map(s => ({ ...s, targetReps: null })),
    sets[0], { ...sets[1], completed: 1, reps: 6, targetReps: 5 }, sets[2],
  ]));
  const { sessions } = library('training-progress').buildTrainingProgress(history.workouts, history.sets);
  assert.deepEqual(sessions.map(s => [s.workout.id, s.volume, s.timedSeconds]), [
    [id, 45.3592 * 6, 0], ['w', 45.3592 * 5, 35],
  ]);
  await page.tap(plans[0].name);
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id } });
});

test('restored midnight rollback: latest exercise and home open the later workout on the earlier calendar day', async t => {
  const zone = process.env.TZ;
  process.env.TZ = 'America/St_Johns';
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2009-11-01T12:00:00-03:30') });
  const { db } = await temporaryStore(t);
  const page = await mount(t, db);
  const { actions } = page.state;
  const backup = await actions.exportBackupData();
  const session = { planId: backup.tables.plans[0].id, name: '合成卧推', note: '' };
  // At 00:01 the clock returned to October. In UTC these are 02:30–02:45 and 02:50–03:35.
  backup.tables.workouts.push(
    { ...session, id: 'A', startedAt: '2009-11-01T00:00:00-02:30', endedAt: '2009-10-31T23:15:00-03:30' },
    { ...session, id: 'B', startedAt: '2009-10-31T23:20:00-03:30', endedAt: '2009-11-01T03:35:00Z' },
  );
  const set = { exerciseId: 'barbell_bench', sortOrder: 0, setNumber: 1, completed: 1, reps: 5 };
  backup.tables.workout_sets.push(
    { ...set, id: 'a', workoutId: 'A', weight: 80 },
    { ...set, id: 'b', workoutId: 'B', weight: 70 },
  );
  await React.act(async () => { await actions.restoreBackup(library('backup').parseBackup(JSON.stringify(backup)), 'merge'); });

  await page.showPlanScreen('app/(tabs)/index.tsx');
  await page.tap(session.name);
  await page.showProgress(set.exerciseId);
  const points = [...page.controls.keys()].filter(label => label.startsWith('2009年'));
  assert.equal(points.length, 2);
  await page.tap(points.at(-1));
  assert.deepEqual(page.routes.map(route => route.params.id), ['B', 'B']);
  await page.showHistory(page.routes.at(-1).params);
  assert.ok(page.visible().includes('10月31日 23:20'));
  assert.ok(page.visible().includes('上次 400 · 本次 350 kg × 次'));
  assert.equal(page.controls.get('训练时长').value, '45 分钟');

  await page.showProgress();
  assert.equal(page.controls.get('上一个时段').disabled, false);
  await page.tap('周');
  assert.deepEqual(['训练次数', '训练天数', '训练容量 · kg × 次'].map(label => page.controls.get(label).value), ['2', '2', '750']);
  await page.tap('2009年10月31日，1 次训练');
  await page.tap('查看训练明细');
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'B' } });
});

test('midnight rollback: a date-only crunch cannot reorder two later rowing sessions', async t => {
  const zone = process.env.TZ;
  process.env.TZ = 'America/Goose_Bay';
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const { db } = await temporaryStore(t);
  const { exportBackup, parseBackup, mergeBackup } = library('backup');
  const backup = await exportBackup(db);
  const session = { planId: null, note: '' };
  // SQLite reads B, C, A as text. C ended before A started at 03:00:30 UTC,
  // then the local clock went back into October at 03:01 UTC.
  backup.tables.workouts.push(
    { ...session, id: 'A', name: '合成训练 A', startedAt: '2009-10-31T23:00:30-04:00', endedAt: '2009-11-01T03:15:00Z' },
    { ...session, id: 'B', name: '合成训练 B', startedAt: '2009-11-01T03:27:00Z', endedAt: '2009-11-01T03:47:00Z' },
    { ...session, id: 'C', name: '合成训练 C', startedAt: '2009-11-01', endedAt: '2009-11-01T03:00:12Z' },
  );
  const set = { exerciseId: 'barbell_row', sortOrder: 0, setNumber: 1, completed: 1, reps: 8, weight: 50 };
  backup.tables.workout_sets.push(
    { ...set, id: 'a', workoutId: 'A' },
    { ...set, id: 'b', workoutId: 'B' },
    { ...set, id: 'c', workoutId: 'C', exerciseId: 'crunch', weight: 0 },
  );
  await mergeBackup(db, parseBackup(JSON.stringify(backup)));
  const page = await mount(t, db);
  assert.deepEqual(rowsById(page.state.history.workouts), rowsById(backup.tables.workouts));
  await page.showPlanScreen('app/(tabs)/index.tsx');
  await page.tap([...page.controls.keys()].find(label => label.startsWith('合成训练 ')));
  await page.showProgress(set.exerciseId);
  const points = [...page.controls.keys()].filter(label => label.startsWith('2009年'));
  assert.equal(points.length, 2);
  await page.tap(points.at(-1));
  await page.tap('8 次 · 50 kg');
  await page.showProgress();
  await page.tap('全部');
  await page.change('搜索训练记录', '划船');
  assert.deepEqual({
    opened: page.routes.map(route => route.params.id),
    search: page.visible().filter(text => text.startsWith('合成训练 ')),
  }, { opened: ['B', 'B', 'B'], search: ['合成训练 B', '合成训练 A'] });
});

test('draft-only backup: replace and undo clear finished history but keep the plan and resumable sets after restart', async t => {
  const { db, sql } = await fixture(t);
  const page = await mount(t, db);
  const { state } = page;
  await page.finish();
  const previous = await state.actions.exportBackupData();
  const expected = draftOnlyBackup();
  const incoming = library('backup').parseBackup(JSON.stringify(expected));
  function checkFinished() {
    assert.deepEqual(state.history.workouts.map(w => w.id), ['session']);
    assert.deepEqual(state.history.sets.map(s => s.id), ['press']);
    assert.equal(state.active.workout, null);
    assert.ok(!state.library.plans.some(plan => plan.id === 'p'));
  }
  function checkDraft() {
    const { plans, planItems, favoritePlanIds, schedule } = state.library;
    const { tables } = expected;
    assert.deepEqual(state.history, { workouts: [], sets: [] });
    assert.deepEqual({ ...state.active.workout }, tables.workouts[0]);
    assert.deepEqual(rowsById(state.active.sets), rowsById(tables.workout_sets.map(s => ({ ...s, targetReps: null }))));
    assert.deepEqual(rowsById(plans), tables.plans);
    assert.deepEqual(rowsById(planItems), rowsById(tables.plan_items));
    assert.deepEqual(favoritePlanIds, expected.favoritePlanIds);
    assert.deepEqual(schedule.map(entry => ({ ...entry })), expected.schedule);
    assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
  }
  async function checkRestart() {
    checkDraft();
    await page.unmount();
    sql.close();
    sql.open();
    await database.migrate(db);
    await page.showWorkout();
    checkDraft();
    await React.act(async () => { assert.equal(await state.actions.startWorkout('p'), 'w'); });
    const { tables } = library('backup').parseBackup(JSON.stringify(await state.actions.exportBackupData()));
    for (const table of ['plans', 'plan_items', 'workouts', 'workout_sets']) {
      assert.deepEqual(rowsById(tables[table]), rowsById(expected.tables[table]));
    }
  }

  checkFinished();
  await React.act(async () => { await state.actions.restoreBackup(incoming, 'replace'); });
  await checkRestart();
  await React.act(async () => { await state.actions.restoreBackup(previous, 'replace'); });
  checkFinished();
  await React.act(async () => { await state.actions.undoLastImport(); });
  await checkRestart();
});

test('repeated v1 merge keeps a local edit and a distinct workout in the same second', async t => {
  const { db, sql } = await temporaryStore(t);
  const { importBackup, parseBackup } = library('backup');
  await importBackup(db, parseBackup(sparseBackupText));
  const { state } = await mount(t, db);
  await React.act(async () => {
    await state.actions.editFinishedWorkout('w', {
      note: '本机修订', sets: [{ id: 'main', weight: 60 }], deletedSetIds: ['warm', 'timed'],
    });
  });

  const legacy = JSON.parse(sparseBackupText);
  const { workouts, workout_sets: sets } = legacy.tables;
  // Same plan, name, start and finish. Only the first workout is already on this device.
  workouts.push({ ...workouts[0], id: 'w2', note: '另一次训练' });
  sets.push({ ...sets.find(s => s.id === 'main'), id: 'main2', workoutId: 'w2', weight: 70 });
  const text = JSON.stringify(legacy);
  const check = new DatabaseSync(sql.location(), { readOnly: true });
  try {
    for (const added of [1, 0]) {
      await React.act(async () => {
        const summary = await state.actions.restoreBackup(parseBackup(text), 'merge');
        assert.equal(summary.workouts, added);
      });
      assert.deepEqual(check.prepare('SELECT * FROM workouts ORDER BY id').all().map(w => ({ ...w })), [
        { ...workouts[0], note: '本机修订' }, workouts[1],
      ]);
      assert.deepEqual(check.prepare('SELECT id, workoutId, exerciseId, weight, reps, completed FROM workout_sets ORDER BY id').all().map(Object.values), [
        ['main', 'w', 'test-press', 60, 5, 1], ['main2', 'w2', 'test-press', 70, 5, 1],
      ]);
    }
  } finally { check.close(); }
});

test('draft-only backup: recommended merge preserves plans and reports the skipped draft even on repeat', async t => {
  const { db } = await temporaryStore(t);
  const { state, showBackup, tap, alerts } = await mount(t, db);
  const local = await state.actions.exportBackupData();
  const incoming = draftOnlyBackup();
  await showBackup(async () => ({ canceled: false, assets: [{ uri: 'memory:draft.json' }] }), class {
    async text() { return JSON.stringify(incoming); }
  });
  async function merge() {
    await tap('从备份恢复');
    const { message, buttons } = alerts.at(-1);
    assert.match(message, /0 次已完成训练/);
    assert.match(message, /1 次进行中的训练/);
    assert.match(message, /合并.*跳过.*替换.*恢复.*覆盖本机数据/s);
    const button = buttons.find(b => b.text === '合并（推荐）');
    await React.act(async () => { button.onPress(); });
    assert.equal(alerts.at(-1).title, '导入完成');
    assert.deepEqual(state.history, { workouts: [], sets: [] });
    assert.equal(state.active.workout, null);
    const { tables } = await state.actions.exportBackupData();
    assert.deepEqual(tables.workouts, []);
    assert.deepEqual(tables.workout_sets, []);
    for (const [table, visible] of [['plans', state.library.plans], ['plan_items', state.library.planItems]]) {
      const expected = rowsById([...local.tables[table], ...incoming.tables[table]]);
      assert.deepEqual(rowsById(visible), expected);
      assert.deepEqual(rowsById(tables[table]), expected);
    }
    return alerts.at(-1).message;
  }
  const first = await merge();
  const repeated = await merge();
  assert.match(first, /新增.*1 个计划/);
  assert.doesNotMatch(repeated, /都已存在/);
  for (const message of [first, repeated]) assert.match(message, /1 次进行中的训练.*未导入/);
});

for (const entry of ['replace', 'undo', 'restart']) {
  test(`sparse library: ${entry} makes starter and interval templates usable while preserving notes and custom links`, async t => {
    const { db, sql } = await temporaryStore(t);
    const { exportBackup, importBackup, parseBackup } = library('backup');
    const { guideFor } = library('exercise-demos');
    const fresh = await exportBackup(db);
    const sparse = parseBackup(sparseBackupText);
    if (entry === 'replace') {
      Object.assign(sparse.tables.exercises.find(e => e.isCustom), { name: '自重深蹲', muscle: '腿', equipment: '弹力带' });
    }
    const expected = structuredClone(sparse.tables);
    if (entry !== 'replace') {
      // A previous release could leave a partial library in either the database or an undo snapshot.
      await importBackup(db, sparse, { snapshot: false });
      if (entry === 'undo') await importBackup(db, fresh);
      await database.migrate(db);
    }
    const page = await mount(t, db);
    const { state } = page;
    await React.act(async () => {
      if (entry === 'replace') await state.actions.restoreBackup(sparse, 'replace');
      if (entry === 'undo') await state.actions.undoLastImport();
    });
    const { exercises, plans } = state.library;
    assert.deepEqual(plans.map(p => [p.id, p.note]), [['p', expected.plans[0].note]]);
    const added = [];
    await React.act(async () => {
      for (const id of ['full-body', 'interval-20-10']) added.push(await state.actions.addProgramTemplate(id));
    });
    assert.deepEqual(added, [1, 2]);
    const builtins = rows => rows.filter(e => !e.isCustom).sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual(builtins(exercises), builtins(fresh.tables.exercises));
    const custom = exercises.find(e => e.isCustom);
    assert.deepEqual({ ...custom }, expected.exercises.find(e => e.isCustom));
    assert.equal(guideFor(custom), undefined);
    const squat = exercises.find(e => !e.isCustom && e.name === '自重深蹲');
    assert.equal(guideFor(squat)?.id, 'bodyweight_squat');
    const saved = parseBackup(JSON.stringify(await state.actions.exportBackupData())).tables;
    assert.deepEqual(saved.workouts, expected.workouts);
    assert.deepEqual(saved.workout_sets, expected.workout_sets);
    assert.deepEqual(saved.plan_items.filter(i => i.planId === 'p'), expected.plan_items);
    const items = saved.plan_items.filter(i => i.planId.startsWith('template:interval-20-10:'));
    assert.ok(items.some(i => i.exerciseId === squat.id));
    assert.ok(items.every(i => i.exerciseId !== custom.id));
    const changes = sql.prepare('SELECT total_changes() AS n');
    const before = changes.get().n;
    for (let i = 0; i < 2; i++) {
      await page.unmount();
      await database.migrate(db);
      await page.showWorkout();
      assert.equal(changes.get().n, before);
      assert.deepEqual(parseBackup(JSON.stringify(await state.actions.exportBackupData())).tables, saved);
    }
  });
}

test('sparse library: a failed catalog insert rolls back replacement and its snapshot before publication', async t => {
  const { db, sql } = await temporaryStore(t);
  const { state } = await mount(t, db);
  const { actions, library: before } = state;
  const original = await actions.exportBackupData();
  sql.exec(`CREATE TRIGGER fail_catalog BEFORE INSERT ON exercises WHEN NEW.id = 'builtin:bodyweight_squat'
    BEGIN SELECT RAISE(ABORT, 'catalog write failed'); END`);
  await React.act(async () => {
    await assert.rejects(actions.restoreBackup(library('backup').parseBackup(sparseBackupText), 'replace'), /catalog write failed/);
  });
  assert.equal(state.library, before);
  assert.deepEqual((await actions.exportBackupData()).tables, original.tables);
  assert.equal(await library('backup').latestSnapshot(db), null);
});

test('a renamed custom exercise stays linked to history and a copied day when the restored template is scheduled', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql } = await temporaryStore(t);
  const page = await mount(t, db);
  const { state } = page;
  let custom, workoutId, copyId;
  await React.act(async () => {
    const { actions } = state;
    await actions.addProgramTemplate('full-body');
    custom = await actions.addExercise('负重卷腹', '核心', '绳索');
    await actions.savePlan('核心日', '自定目标', [
      { exerciseId: custom, sets: 1, weight: 12.5, reps: 8, restSeconds: 45 },
    ], planId);
    workoutId = await actions.startWorkout(planId);
  });
  await page.change(reps, '9');
  await page.tap('完成第 1 组');
  await page.change('训练笔记', '慢放');
  await page.finish();
  const recorded = state.history;
  assert.deepEqual(recorded.sets.map(s => [s.exerciseId, s.weight, s.reps, s.completed]), [[custom, 12.5, 9, 1]]);

  // Simulate a catalog rename outside the client, which has no rename action.
  await page.unmount();
  sql.prepare("UPDATE exercises SET name = '卷腹' WHERE id = ?").run(custom);
  await page.showHistory(workoutId);
  assert.ok(page.visible().includes('卷腹'));
  const { actions, library: { plans, planItems } } = state;
  const draft = library('plan-library').draftPlanCopy(plans.find(p => p.id === planId), planItems, plans);
  await React.act(async () => { copyId = await actions.savePlan(draft.name, draft.note, draft.items); });
  assert.notEqual(copyId, planId);
  const backup = await actions.exportBackupData();
  backup.tables.exercises = backup.tables.exercises.filter(e => e.id !== 'crunch');
  const parsed = library('backup').parseBackup(JSON.stringify(backup));
  const pattern = { startDay: day, weeks: 1, weekdays: [1] };
  await React.act(async () => {
    await actions.deletePlan(copyId);
    await actions.restoreBackup(parsed, 'replace');
    assert.equal(await actions.scheduleProgram('full-body', pattern), 1);
  });
  assert.deepEqual(state.library.schedule.map(s => [s.day, s.planId]), [[day, planId]]);
  assert.deepEqual(state.history, recorded);
  assert.ok(page.visible().includes('卷腹'));
  assert.ok(page.visible().includes('12.5 kg × 9 次'));
  assert.ok(page.visible().includes('慢放'));
  const restored = await actions.exportBackupData();
  assert.deepEqual(restored.tables.workouts, recorded.workouts);
  assert.deepEqual(restored.tables.workout_sets, recorded.sets);
  assert.deepEqual(restored.tables.exercises.filter(e => e.name === '卷腹').map(e => [e.id, e.isCustom]), [[custom, 1]]);
  for (const id of [planId, copyId]) {
    const items = restored.tables.plan_items.filter(row => row.planId === id);
    assert.deepEqual(items.map(i => [i.exerciseId, i.weight, i.reps, i.restSeconds]), [[custom, 12.5, 8, 45]]);
  }
  await React.act(async () => { await actions.startWorkout(copyId); });
  assert.deepEqual(state.active.sets.map(s => [s.exerciseId, s.reps, s.completed]), [[custom, 8, 0]]);
  assert.deepEqual(state.history, recorded);

  // A new template still requires the real built-in, even with a same-name custom exercise.
  await React.act(async () => { await actions.deletePlan(planId); });
  await assert.rejects(actions.scheduleProgram('full-body', pattern), /动作库缺少“卷腹”/);
  const after = await actions.exportBackupData();
  assert.deepEqual(after.schedule, []);
  assert.ok(!after.tables.plans.some(p => p.id === planId));
});

async function monthEndTraining(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-31T23:55:00') });
  const { db } = await temporaryStore(t);
  const page = await mount(t, db);
  const { actions } = page.state;
  const id = library('plan-templates').templatePlanId('breathing-beginner', 'practice');
  await React.act(async () => {
    await actions.scheduleProgram('breathing-beginner', { startDay: '2027-01-31', weeks: 2, weekdays: [0, 1] });
    await actions.startWorkout(id);
  });
  assert.deepEqual(page.state.library.schedule.map(s => [s.day, s.planId]),
    ['2027-01-31', '2027-02-01', '2027-02-07', '2027-02-08'].map(day => [day, id]));
  await page.tap('完成第 1 组');
  return page;
}

test('month end: home only marks the scheduled day on which the active workout started as running', async t => {
  const page = await monthEndTraining(t);
  async function todayRow() {
    await page.showPlanScreen('app/(tabs)/index.tsx');
    const { subtitle, right } = page.controls.get(page.state.active.workout.name);
    return [subtitle, right.props.label, right.props.disabled];
  }
  assert.deepEqual(await todayRow(), ['进行中', '继续', false]);
  t.mock.timers.tick(600_000);
  assert.deepEqual(await todayRow(), ['待训练', '开始', true]);
});

test('month end: the next Monday stays pending through a Sunday draft and advances to Sunday after Monday is saved', async t => {
  const page = await monthEndTraining(t);
  const { id, name } = page.state.active.workout;
  async function openNext(day, done) {
    await page.showPlanScreen('app/program-progress.tsx');
    assert.ok(page.visible().includes(`已完成 ${done} / 4 次`));
    assert.ok(page.visible().includes(`下一次 · ${day} · ${name}`));
    await page.tap('查看下一次安排');
    const route = page.routes.at(-1);
    assert.deepEqual(route, { pathname: '/training-schedule', params: { day } });
    await page.showPlanScreen('app/training-schedule.tsx', route.params);
  }
  await openNext('2027-01-31', 0);
  await page.tap('继续' + name);
  assert.equal(page.routes.at(-1), '/workout');
  assert.equal(page.state.active.workout.id, id);
  t.mock.timers.tick(600_000);
  await openNext('2027-02-01', 0);
  assert.ok(page.visible().includes('2027年2月1日 – 2月7日'));
  assert.ok(page.controls.get('2027年2月1日，周一，今天，1 项安排').accessibilityState.selected);
  const pending = page.visible().includes('待训练');
  const play = [...page.controls.values()].find(button => button.icon === 'play');
  assert.equal(play.disabled, false);
  const before = page.routes.length;
  await page.tap(play.label);
  assert.deepEqual([pending, play.label, page.routes.slice(before)], [true, '开始' + name, []]);
  assert.match(page.alerts.at(-1).message, /2027-01-31/);
  assert.equal(page.state.active.workout.id, id);
  await React.act(async () => page.alerts.at(-1).buttons.find(b => b.text === '查看进行中的训练').onPress());
  assert.equal(page.routes.at(-1), '/workout');
  await page.showWorkout();
  await page.finish();
  assert.equal(page.routes.at(-1).params.id, id);
  await openNext('2027-02-01', 1);
  await page.tap('开始' + name);
  assert.notEqual(page.state.active.workout.id, id);
  await page.showWorkout();
  await page.tap('完成第 1 组');
  await page.finish();
  await openNext('2027-02-07', 2);
  assert.ok(page.controls.get('2027年2月7日，周日，1 项安排').accessibilityState.selected);
  t.mock.timers.setTime(Date.parse('2027-02-08T08:00:00'));
  await openNext('2027-02-08', 2);
  assert.ok(page.controls.get('2027年2月8日，周一，今天，1 项安排').accessibilityState.selected);
});

test('plans and calendar require an explicit resume when another same-name plan has a draft', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql } = await temporaryStore(t);
  const page = await mount(t, db);
  const { actions } = page.state;
  let a, b, first;
  await React.act(async () => {
    a = await actions.savePlan('合成卧推', '推日 A', [{ exerciseId: 'barbell_bench', sets: 1, weight: 55, reps: 5 }]);
    b = await actions.savePlan('合成卧推', '推日 B', [{ exerciseId: 'barbell_bench', sets: 1, weight: 40, reps: 12 }]);
    await actions.setPlanFavorite(b, true);
    await actions.schedulePlan(day, b);
    first = await actions.startWorkout(a);
  });
  await page.change(weight, '60');
  await page.tap('完成第 1 组');
  const [saved] = page.state.active.sets;
  assert.deepEqual([saved.workoutId, saved.weight, saved.reps, saved.completed], [first, 60, 5, 1]);

  await page.showPlanScreen('app/(tabs)/plans.tsx');
  await page.tap('常用计划，1 个');
  await page.tap('开始训练');
  assert.deepEqual(page.routes, []);
  assert.match(page.alerts[0].message, /尚未结束/);
  await page.showPlanScreen('app/training-schedule.tsx');
  await page.tap('开始合成卧推');
  assert.deepEqual(page.routes, []);
  assert.match(page.alerts[1].message, /进行中|尚未结束/);
  assert.deepEqual(sql.prepare('SELECT id, planId, endedAt FROM workouts').all().map(w => [w.id, w.planId, w.endedAt]), [[first, a, null]]);
  await React.act(async () => page.alerts[1].buttons.find(button => button.text === '查看进行中的训练').onPress());
  assert.deepEqual(page.routes, ['/workout']);
  await page.showWorkout();
  assert.equal(page.controls.get(weight).value, '60');
  await page.finish();
  assert.equal(page.routes.at(-1).params.id, first);
  assert.deepEqual(page.state.history.workouts.map(w => [w.id, w.planId]), [[first, a]]);
  assert.deepEqual(page.state.history.sets.map(s => ({ ...s })), [{ ...saved }]);

  await page.showPlanScreen('app/training-schedule.tsx');
  assert.ok(page.visible().includes('待训练'));
  await page.tap('开始合成卧推');
  assert.equal(page.routes.at(-1), '/workout');
  const { workout: next, sets: [fresh] } = page.state.active;
  assert.notEqual(next.id, first);
  assert.notEqual(fresh.id, saved.id);
  assert.deepEqual([next.planId, fresh.workoutId, fresh.weight, fresh.reps, fresh.completed], [b, next.id, 40, 12, 0]);
});

const bench = { exerciseId: 'barbell_bench', sets: 1, weight: 60, reps: 8 };
const plank = { exerciseId: 'plank', sets: 1, weight: 0, reps: 30, unit: 'seconds' };
const suggestionText = page => page.visible().filter(text => /^建议|上次最重/.test(text));

test('repeat from saved progress keeps the completed plan sets and the added exercise without rewriting history', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql } = await temporaryStore(t);
  const page = await mount(t, db);
  const { state } = page;
  let plan, first;
  await React.act(async () => {
    plan = await state.actions.savePlan('卧推日', '计划说明', [{ ...bench, sets: 3, restSeconds: 120 }]);
    first = await state.actions.startWorkout(plan);
  });
  const check = new DatabaseSync(sql.location(), { readOnly: true });
  t.after(() => check.close());
  const items = check.prepare('SELECT * FROM plan_items WHERE planId = ?');
  const template = items.all(plan);
  const rows = check.prepare('SELECT * FROM workout_sets WHERE workoutId = ? ORDER BY sortOrder, setNumber');
  await page.tap('完成第 1 组');
  await page.change('第 2 组重量，千克', '67.5');
  await page.change('第 2 组次数', '6');
  await page.tap('完成第 2 组');
  await page.tap('添加动作');
  const picker = page.controls.get('选择动作');
  await React.act(async () => {
    picker.onSelect(state.library.exercises.find(e => e.id === plank.exerciseId));
    picker.onClose();
  });
  await page.change('第 1 组秒数', '45');
  await page.tap('完成第 1 组');
  await page.change('训练笔记', '首场加练');
  await page.finish();
  const original = rows.all(first);
  assert.deepEqual(original.map(s => s.completed), [1, 1, 0, 1]);
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: first, saved: '1' } });
  await page.showHistory(page.routes.at(-1).params);
  await page.tap('查看训练进度');
  assert.equal(page.routes.at(-1), '/history');
  await page.showProgress();
  await page.tap('查看训练明细');
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: first } });
  await page.showHistory(page.routes.at(-1).params);
  t.mock.timers.tick(60_000);
  await page.tap('再练一次');
  assert.equal(page.routes.at(-1), '/workout');
  await page.showWorkout();
  const { workout, sets } = state.active;
  assert.notEqual(workout.id, first);
  assert.equal(workout.planId, plan);
  assert.equal(page.controls.get('训练笔记').value, '');
  assert.deepEqual(sets.map(s => [s.exerciseId, s.weight, s.reps, s.unit, s.restSeconds, s.completed]), [
    [bench.exerciseId, 60, 8, 'reps', 120, 0],
    [bench.exerciseId, 67.5, 6, 'reps', 120, 0],
    [plank.exerciseId, 0, 45, 'seconds', 90, 0],
  ]);
  assert.ok(sets.every(s => s.workoutId === workout.id && !original.some(old => old.id === s.id)));

  await page.change('第 2 组重量，千克', '70');
  await page.tap('完成第 2 组');
  await page.change('第 1 组秒数', '50');
  await page.tap('完成第 1 组');
  await page.change('训练笔记', '复练加重');
  await page.finish();
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: workout.id, saved: '1' } });
  assert.deepEqual(check.prepare('SELECT * FROM workouts ORDER BY startedAt').all().map(w => [w.id, w.planId, w.note, !!w.endedAt]),
    [[first, plan, '首场加练', true], [workout.id, plan, '复练加重', true]]);
  assert.deepEqual(rows.all(workout.id).map(s => [s.id, s.weight, s.reps, s.completed]),
    [[sets[0].id, 60, 8, 0], [sets[1].id, 70, 6, 1], [sets[2].id, 0, 50, 1]]);
  assert.deepEqual(rows.all(first), original);
  assert.deepEqual(items.all(plan), template);
});

test('a bodyweight repeat prevents an older push-up load from being suggested or applied', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql } = await temporaryStore(t);
  const page = await mount(t, db);
  const { actions } = page.state;
  await React.act(async () => { await actions.addWorkoutExercise(await actions.startWorkout(), 'push_up'); });
  const recordAndRepeat = async (kg, count) => {
    await page.change(weight, String(kg));
    await page.change(reps, String(count));
    await page.tap('完成第 1 组');
    await page.finish();
    await page.showHistory(page.routes.at(-1).params.id);
    t.mock.timers.tick(60_000);
    await page.tap('再练一次');
    await page.showWorkout();
  };

  await recordAndRepeat(5, 8);
  assert.deepEqual(suggestionText(page), ['建议加重 7.5 kg', '上次全部完成 · 上次最重 5 kg']);
  await recordAndRepeat(0, 12);
  assert.ok(page.controls.has('俯卧撑的上次组次，1 组 · 末组 12 次'));
  assert.deepEqual(suggestionText(page), []);
  const { id } = page.state.active.workout;
  await React.act(async () => {
    await assert.rejects(actions.applyWeight(id, 'push_up', 7.5), /没有可用的历史记录/);
  });
  assert.deepEqual(sql.prepare('SELECT weight, reps FROM workout_sets WHERE workoutId = ?').all(id)
    .map(set => [set.weight, set.reps]), [[0, 12]]);
});

test('starting a plan after two failed history reads uses the committed bodyweight set instead of the older load', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql } = await temporaryStore(t);
  const page = await mount(t, db);
  const { actions } = page.state;
  await React.act(async () => {
    const plan = await actions.savePlan('合成引体', '', [{ exerciseId: 'pull_up', sets: 1, weight: 0, reps: 6 }]);
    await actions.setPlanFavorite(plan, true);
  });
  const begin = async () => {
    t.mock.timers.tick(60_000);
    await page.showPlanScreen('app/(tabs)/plans.tsx');
    await page.tap('常用计划，1 个');
    await page.tap('开始训练');
    assert.equal(page.routes.at(-1), '/workout');
    await page.showWorkout();
  };
  await begin();
  await page.change(weight, '10');
  await page.tap('完成第 1 组');
  await page.finish();
  await begin();
  const apply = '把引体向上未完成的正式组设为 12.5 kg';
  assert.ok(page.controls.has(apply));
  const { id } = page.state.active.workout;
  await page.change(reps, '11');
  await page.tap('完成第 1 组');
  await page.change('训练笔记', '改为自重 11 次');

  // Only the main connection reads history. The finish transaction still checks and commits the set.
  let denied = 0;
  failReads(sql, 'workout_sets', () => { denied++; return true; });
  try { await page.finish(); } finally { failReads(sql, null); }
  assert.equal(denied, 2);
  assert.equal(page.alerts.at(-1).title, '训练已结束');
  assert.match(page.alerts.at(-1).message, /刷新失败/);
  assert.doesNotMatch(page.alerts.at(-1).message, /笔记未保存/);
  const check = new DatabaseSync(sql.location(), { readOnly: true });
  try {
    const saved = check.prepare(`SELECT note, weight, reps FROM workouts w JOIN workout_sets s ON s.workoutId = w.id
      WHERE w.id = ? AND endedAt IS NOT NULL AND completed = 1`).get(id);
    assert.deepEqual({ ...saved }, { note: '改为自重 11 次', weight: 0, reps: 11 });
  } finally { check.close(); }

  await page.tap('返回首页');
  // A slow recovery must not expose the old load even briefly.
  const recovery = Promise.withResolvers();
  const select = db.getAllAsync;
  t.mock.method(db, 'getAllAsync', async (query, ...args) => {
    const rows = await select(query, ...args);
    if (query.includes('FROM workouts WHERE endedAt IS NOT NULL')) await recovery.promise;
    return rows;
  });
  await begin();
  assert.deepEqual(suggestionText(page), []);
  assert.equal(page.controls.has(apply), false);
  assert.equal(page.controls.has('引体向上的上次组次，1 组 · 末组 10 kg × 6 次'), false);
  await React.act(async () => { recovery.resolve(); });
  assert.deepEqual(suggestionText(page), []);
  assert.ok(page.controls.has('引体向上的上次组次，1 组 · 末组 11 次'));
});

test('reordered backup merged twice: reload preserves one bench miss and two distinct squat misses', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql } = await temporaryStore(t);
  sql.exec(`
    INSERT INTO workouts VALUES ('local', NULL, '力量训练', '2026-01-04', '2026-01-04', '本机笔记');
    INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, targetReps, completed) VALUES
      ('press', 'local', 'barbell_bench', 0, 1, 60, 7, 8, 1),
      ('squat', 'local', 'barbell_squat', 1, 1, 100, 7, 8, 1);
  `);
  const page = await mount(t, db);
  const { actions, history: original } = page.state;
  const backup = await actions.exportBackupData();
  const { workouts } = backup.tables;
  workouts[0].note = '备份笔记';
  workouts.push({ ...workouts[0], id: 'earlier', startedAt: '2026-01-03', endedAt: '2026-01-03', note: '深蹲日' });
  // The same workout has new set IDs and the opposite exercise order on the other device.
  const [press, squat] = original.sets;
  const earlier = { ...squat, id: 'earlier-squat', workoutId: 'earlier', sortOrder: 0, weight: 95 };
  backup.tables.workout_sets = [
    { ...squat, id: 'copy-squat', sortOrder: 0 },
    { ...press, id: 'copy-press', sortOrder: 1 },
    earlier,
  ];
  const text = JSON.stringify(backup);
  await React.act(async () => {
    const plan = await actions.savePlan('下次训练', '草稿笔记', [
      { ...bench, exerciseId: 'barbell_squat', weight: 80 }, { ...bench, weight: 40 },
    ]);
    await actions.startWorkout(plan);
    for (const added of [1, 0]) {
      const summary = await actions.restoreBackup(library('backup').parseBackup(text), 'merge');
      assert.equal(summary.workouts, added);
    }
  });
  await page.unmount();
  sql.close();
  sql.open();
  await page.showWorkout();
  const { history, active } = page.state;
  assert.deepEqual(history.workouts.map(w => [w.id, w.note]), [['local', '本机笔记'], ['earlier', '深蹲日']]);
  assert.deepEqual(history.sets.filter(s => s.workoutId === 'local'), original.sets);
  assert.deepEqual(history.sets.filter(s => s.workoutId !== 'local').map(s => ({ ...s })), [earlier]);
  assert.deepEqual(sql.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(page.controls.get('训练笔记').value, '草稿笔记');
  assert.ok(page.controls.has('杠铃深蹲的上次组次，1 组 · 末组 100 kg × 7 次'));
  assert.ok(page.controls.has('杠铃卧推的上次组次，1 组 · 末组 60 kg × 7 次'));
  assert.deepEqual(suggestionText(page), [
    '建议减量 90 kg', '连续两次未完成 · 上次最重 100 kg',
    '建议保持 60 kg', '上次有未完成组 · 上次最重 60 kg',
  ]);
  await page.tap('把杠铃卧推未完成的正式组设为 60 kg');
  assert.deepEqual(sql.prepare('SELECT exerciseId, weight FROM workout_sets WHERE workoutId = ? ORDER BY sortOrder')
    .all(active.workout.id).map(s => [s.exerciseId, s.weight]), [['barbell_squat', 80], ['barbell_bench', 60]]);
});

test('after a repeated merge, suggestions, reuse and plan comparison skip sessions left with only warm-ups and unchecked sets', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql } = await temporaryStore(t);
  const page = await mount(t, db);
  const { actions } = page.state;
  let planId;
  await React.act(async () => { planId = await actions.savePlan('推日', '', [{ ...bench, sets: 2, weight: 40 }]); });
  const backup = await actions.exportBackupData();
  for (const [id, name, date] of [
    ['A', '较早训练', '2026-01-02'], ['B', '待修正训练', '2026-01-03'], ['C', '仅完成热身', '2026-01-04'],
  ]) {
    backup.tables.workouts.push({ id, planId, name, note: '', startedAt: date, endedAt: date });
  }
  const set = { exerciseId: bench.exerciseId, sortOrder: 0, setNumber: 1, completed: 1, reps: 8, targetReps: 8 };
  backup.tables.workout_sets.push(
    { ...set, workoutId: 'A', id: 'valid', weight: 60, reps: 9 },
    { ...set, workoutId: 'B', id: 'warm-b', kind: 'warmup', weight: 20 },
    { ...set, workoutId: 'B', id: 'removed', setNumber: 2, weight: 80 },
    { ...set, workoutId: 'C', id: 'warm-c', kind: 'warmup', weight: 30 },
    { ...set, workoutId: 'C', id: 'unchecked', setNumber: 2, weight: 120, completed: 0 },
  );
  const text = JSON.stringify(backup);
  const merge = () => actions.restoreBackup(library('backup').parseBackup(text), 'merge');
  await React.act(async () => {
    await merge();
    await actions.startWorkout(planId);
  });
  const { id } = page.state.active.workout;
  assert.deepEqual(suggestionText(page), ['建议加重 82.5 kg', '上次全部完成 · 上次最重 80 kg']);
  assert.ok(page.controls.has('第 1 组沿用上次第 1 组，80 kg × 8 次'));

  await page.editHistory('B');
  await page.tap('删除杠铃卧推第 1 组');
  await page.tap('保存修改');
  await React.act(async () => { await merge(); });
  assert.deepEqual(sql.prepare("SELECT id FROM workout_sets WHERE workoutId IN ('B','C') ORDER BY workoutId, setNumber").all()
    .map(row => row.id), ['warm-b', 'warm-c', 'unchecked']);
  await page.showHistory('C');
  assert.deepEqual(page.visible().filter(text => /^(W · |第 |\d+ kg ×)/.test(text)), ['W · 热身第 1 组', '30 kg × 8 次']);
  assert.equal(page.controls.get('容量 · kg × 次').value, '0');
  await page.tap('复盘下次计划重量');
  assert.ok(page.visible().some(text => text.startsWith('还没有可调整的动作')));

  await page.showWorkout();
  assert.deepEqual(suggestionText(page), ['建议加重 62.5 kg', '上次全部完成 · 上次最重 60 kg']);
  await page.tap('杠铃卧推的上次组次，1 组 · 末组 60 kg × 9 次');
  assert.ok(page.visible().includes('按次 · 2026年1月2日 · 较早训练'));
  await page.tap('第 1 组沿用上次第 1 组，60 kg × 9 次');
  await page.tap('完成第 1 组');
  await page.tap('把杠铃卧推未完成的正式组设为 62.5 kg');
  await page.tap('完成第 2 组');
  await page.finish();
  assert.deepEqual(sql.prepare('SELECT * FROM workout_sets WHERE workoutId = ? ORDER BY setNumber').all(id)
    .map(s => [s.weight, s.reps, s.completed]), [[60, 9, 1], [62.5, 8, 1]]);
  await page.showHistory(id);
  assert.ok(page.visible().some(text => text.endsWith(' · 较早训练')));
  assert.ok(page.visible().includes('上次 540 · 本次 1,040 kg × 次'));
});

const lateSunday = ['sun', '2026-05-31T22:55:00-07:00', '2026-05-31T23:25:00-07:00', 60];
// 'am' sorts before 'mon' by ID, but ends at 08:45 in LA despite its June 2 timestamp.
const mondayMorning = ['am', '2026-06-01', '2026-06-02T00:45:00+09:00', 80];
for (const [monday, end, earlier = lateSunday] of [
  ['2026-06-01', '2026-06-01'],
  ['2026-06-02T00:15:00+09:00', '2026-06-02T00:45:00+09:00'],
  ['2026-06-01', '2026-06-01T20:45:00-07:00', mondayMorning],
]) {
  const prior = earlier === lateSunday ? 'late Sunday' : 'Monday morning with the same date-only start';
  test(`Los Angeles: next plan workout shows and applies merged Monday ${monday} after ${prior}`, async t => {
    const zone = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    t.after(() => {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    });
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-05-30T12:00:00-07:00') });
    const { db, sql } = await temporaryStore(t);
    const page = await mount(t, db);
    const { actions } = page.state;
    let planId;
    await React.act(async () => { planId = await actions.savePlan('推日', '', [{ ...bench, weight: 45 }]); });
    t.mock.timers.setTime(Date.parse('2026-06-02T11:00:00-07:00'));
    const seed = await actions.exportBackupData();
    const backup = (id, startedAt, endedAt, weight) => library('backup').parseBackup(JSON.stringify({
      ...seed, tables: {
        ...seed.tables,
        workouts: [{ id, planId, name: '推日', note: '', startedAt, endedAt }],
        workout_sets: [{ id: id + '-set', workoutId: id, exerciseId: bench.exerciseId, sortOrder: 0, setNumber: 1, weight, reps: 8, completed: 1 }],
      },
    }));
    await React.act(async () => {
      await actions.restoreBackup(backup(...earlier), 'replace');
      await actions.restoreBackup(backup('mon', monday, end, 70), 'merge');
      await actions.startWorkout(planId);
    });
    assert.deepEqual(page.state.history.workouts.map(w => w.id).sort(), ['mon', earlier[0]].sort());
    const { workout, sets: [set] } = page.state.active;
    assert.deepEqual([workout.planId, set.weight], [planId, 45]);

    await page.tap('杠铃卧推的上次组次，1 组 · 末组 70 kg × 8 次');
    assert.ok(page.controls.has('第 1 组沿用上次第 1 组，70 kg × 8 次'));
    const details = page.visible().filter(text => text.startsWith('按次 · ') || text === '70 kg × 8 次');
    const suggestion = suggestionText(page);
    const apply = [...page.controls.keys()].find(label => label.startsWith('把杠铃卧推未完成的正式组设为'));
    assert.ok(apply);
    await page.tap(apply);

    const check = new DatabaseSync(sql.location(), { readOnly: true });
    try {
      const saved = check.prepare('SELECT weight FROM workout_sets WHERE workoutId = ? AND id = ?').get(workout.id, set.id);
      assert.deepEqual({ details, suggestion, weight: saved.weight }, {
        details: ['按次 · 2026年6月1日 · 推日', '70 kg × 8 次'],
        suggestion: ['建议保持 70 kg', '上次未记录目标次数 · 上次最重 70 kg'],
        weight: 70,
      });
    } finally { check.close(); }
  });
}

test('a queued suggestion cannot use a reversed session after replacement, then a valid 55 kg set supports both actions', async t => {
  const { db, read } = await fixture(t);
  const page = await mount(t, db);
  const { actions } = page.state;
  const backup = await actions.exportBackupData();
  const { workouts, workout_sets: sets } = backup.tables;
  Object.assign(sets[0], { completed: 0, weight: 45 });
  workouts.push({ ...workouts[0], id: 'heavy', planId: backup.tables.plans[0].id, startedAt: '2026-01-01T11:00:00Z', endedAt: '2026-01-01T11:30:00Z' });
  sets.push({ ...sets[0], id: 'heavy-set', workoutId: 'heavy', weight: 80, reps: 8, targetReps: 8, completed: 1 });
  const parsed = () => library('backup').parseBackup(JSON.stringify(backup));
  await React.act(async () => { await actions.restoreBackup(parsed(), 'replace'); });
  const apply = page.controls.get('把杠铃卧推未完成的正式组设为 82.5 kg').onPress;
  const reuse = page.controls.get('第 1 组沿用上次第 1 组，80 kg × 8 次').onPress;

  workouts[1].endedAt = '2026-01-01T10:59:00Z';
  await React.act(async () => {
    const replacing = actions.restoreBackup(parsed(), 'replace');
    apply();
    await replacing;
  });
  assert.match(page.controls.get('alert').children, /没有可用的历史记录/);
  await React.act(async () => { reuse(); });
  assert.match(page.controls.get('alert').children, /上次组次已变更/);
  assert.deepEqual([read().weight, read().reps], [45, 5]);
  await page.unmount();
  await page.showWorkout();
  assert.deepEqual(suggestionText(page), []);
  assert.ok(page.visible().some(text => /没有可用的历史记录/.test(text)));
  assert.ok(![...page.controls.keys()].some(label => label.includes('沿用上次')));

  workouts.push({ ...workouts[1], id: 'valid', startedAt: '2026-01-01T10:00:00Z', endedAt: '2026-01-01T10:30:00Z' });
  sets.push({ ...sets[1], id: 'valid-set', workoutId: 'valid', weight: 55 });
  await React.act(async () => { await page.state.actions.restoreBackup(parsed(), 'merge'); });
  await page.tap('把杠铃卧推未完成的正式组设为 57.5 kg');
  assert.equal(read().weight, 57.5);
  await page.tap('第 1 组沿用上次第 1 组，55 kg × 8 次');
  assert.deepEqual([read().weight, read().reps], [55, 8]);
});

test('plan load review excludes a reversed session before updating the next workout', async t => {
  const { db, sql } = await fixture(t);
  const page = await mount(t, db);
  const { actions } = page.state;
  let plan;
  await React.act(async () => { plan = await actions.savePlan('合成推日', '', [{ ...bench, weight: 40 }]); });
  const backup = await actions.exportBackupData();
  const [session] = backup.tables.workouts;
  Object.assign(session, { planId: plan, startedAt: '2026-01-02T11:00:00Z', endedAt: '2026-01-02T11:30:00Z' });
  Object.assign(backup.tables.workout_sets[0], { weight: 90, reps: 8, targetReps: 8 });
  const restore = () => actions.restoreBackup(library('backup').parseBackup(JSON.stringify(backup)), 'replace');
  const storedWeight = () => sql.prepare('SELECT weight FROM plan_items WHERE planId = ?').get(plan).weight;
  const apply = t.mock.method(actions, 'applyPlanLoad');
  await React.act(async () => { await restore(); });
  await page.showHistory(session.id);
  await page.tap('复盘下次计划重量');
  await page.tap('将杠铃卧推更新为 92.5 kg');
  assert.equal(storedWeight(), 92.5);

  // The replacement keeps the same IDs, plan target, and set as the valid preview.
  session.endedAt = '2026-01-02T10:59:00Z';
  await React.act(async () => { await restore(); });
  await page.showHistory(session.id);
  assert.ok(page.visible().includes('90 kg × 8 次'));
  assert.equal(page.controls.has('复盘下次计划重量'), false);
  await React.act(async () => {
    await assert.rejects(actions.applyPlanLoad(...apply.mock.calls[0].arguments), /已变化/);
  });
  await page.unmount();
  sql.close();
  sql.open();
  assert.equal(storedWeight(), 40);
  await page.showWorkout();
  await React.act(async () => { await page.state.actions.startWorkout(plan); });
  assert.equal(page.controls.get(weight).value, '40');
  assert.deepEqual(suggestionText(page), []);
});

test('repeat after a clock rollback keeps the just-finished set reusable and both sessions in review', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql } = await fixture(t);
  const page = await mount(t, db);
  await page.change('训练笔记', '首场');
  await page.finish();
  await page.showHistory('session');
  t.mock.timers.setTime(start - 1);
  await page.tap('再练一次');
  await page.showWorkout();
  const { workout, sets: [copy] } = page.state.active;
  const reuse = '第 1 组沿用上次第 1 组，60 kg × 5 次';
  const boundary = new Date(start).toISOString();
  assert.deepEqual([workout.startedAt, page.controls.has(reuse)], [boundary, true]);
  await page.change(weight, '45');
  await page.blur(weight);
  await page.tap(reuse);
  assert.equal(sql.prepare('SELECT weight FROM workout_sets WHERE id = ?').get(copy.id).weight, 60);
  await page.tap('完成第 1 组');
  await page.change('训练笔记', '再练');
  await page.finish();

  const check = new DatabaseSync(sql.location(), { readOnly: true });
  try {
    const workouts = check.prepare('SELECT * FROM workouts ORDER BY startedAt').all();
    const sets = check.prepare('SELECT * FROM workout_sets').all();
    assert.deepEqual(workouts.map(w => [w.id, w.endedAt, w.note]), [['session', boundary, '首场'], [workout.id, boundary, '再练']]);
    assert.equal(library('training-review').trainingReview(workouts, sets, new Date(start), 'recent').sessions, 2);
  } finally { check.close(); }
});

test('repeat does not move the clock forward for a pre-existing overlapping record', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql } = await fixture(t);
  sql.prepare('UPDATE workouts SET endedAt = ? WHERE id = ?').run(new Date(start + 1).toISOString(), 'session');
  // A stale finish request alone does not establish that this connection ended the session.
  assert.equal(await library('workout-storage').finishActiveWorkout(db, 'session', '重试'), false);
  const page = await mount(t, db);
  await page.showHistory('session');
  await page.tap('再练一次');
  await page.showWorkout();
  assert.equal(page.state.active.workout.startedAt, new Date(start).toISOString());
  assert.ok(![...page.controls.keys()].some(label => label.includes('沿用上次')));
  assert.ok(page.visible().includes('没有可用的历史记录，请手动填写重量。'));
});

test('custom plan: reuse and suggested weights survive late blur, history correction and the next start', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const store = await temporaryStore(t);
  const { db, sql } = store;
  // A restored custom exercise shares the name of a more recently trained built-in.
  sql.exec(`
    INSERT INTO exercises VALUES ('custom', '杠铃卧推', '胸', '史密斯机', 1);
    INSERT INTO workouts VALUES
      ('prior', NULL, '器械日', '2026-01-02', '2026-01-02', ''),
      ('recent', NULL, '杠铃日', '2026-01-04', '2026-01-04', '');
    INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed, kind) VALUES
      ('warm', 'prior', 'custom', 0, 1, 90, 3, 1, 'warmup'),
      ('first', 'prior', 'custom', 0, 2, 40, 10, 1, 'working'),
      ('second', 'prior', 'custom', 0, 3, 45, 9, 1, 'working'),
      ('other', 'recent', 'barbell_bench', 0, 1, 100, 6, 1, 'working');
  `);
  const page = await mount(t, db);
  const { actions } = page.state;
  let plan, session;
  await React.act(async () => {
    plan = await actions.savePlan('自选推日', '', [{ exerciseId: 'custom', sets: 2, weight: 30, reps: 8 }]);
    session = await actions.startWorkout(plan);
  });
  await page.tap('热身组');
  await page.focus(weight);
  await page.change(weight, '33');
  await page.tap('第 1 组沿用上次第 1 组，40 kg × 10 次');
  const reused = [page.controls.get(weight).value, page.controls.get(reps).value];
  await page.tap('完成第 1 组');

  const second = '第 2 组重量，千克';
  await page.focus(second);
  await page.change(second, '36');
  const release = store.hold();
  await page.tap('把杠铃卧推未完成的正式组设为 47.5 kg');
  await page.blur(second);
  await release();
  const applied = page.controls.get(second).value;
  await page.tap('完成第 2 组');
  await page.tap('完成第 W 组');
  await page.change('训练笔记', '器械推举');
  await page.finish();
  const rows = () => sql.prepare('SELECT * FROM workout_sets WHERE workoutId = ? ORDER BY setNumber').all(session)
    .map(s => [s.exerciseId, s.kind, s.weight, s.reps, s.completed]);
  assert.equal(sql.prepare('SELECT note FROM workouts WHERE id = ? AND endedAt IS NOT NULL').get(session).note, '器械推举');
  assert.deepEqual({ reused, applied, saved: rows() }, {
    reused: ['40', '10'], applied: '47.5',
    saved: [['custom', 'warmup', 15, 8, 1], ['custom', 'working', 40, 10, 1], ['custom', 'working', 47.5, 8, 1]],
  });

  await page.editHistory(session);
  await page.change('杠铃卧推第 1 组重量，kg', '55');
  await page.tap('保存修改');
  await page.showHistory(session);
  await page.tap('复盘下次计划重量');
  // Plan review uses the lightest working load, in-session progression uses the heaviest.
  await page.tap('将杠铃卧推更新为 50 kg');
  await page.unmount();
  await page.showWorkout();
  await React.act(async () => { await page.state.actions.startWorkout(plan); });
  assert.deepEqual(page.state.active.sets.map(s => [s.exerciseId, s.weight, s.reps, s.completed]),
    [['custom', 50, 8, 0], ['custom', 50, 8, 0]]);
  assert.deepEqual(suggestionText(page), ['建议加重 57.5 kg', '上次全部完成 · 上次最重 55 kg']);
  await page.tap('第 1 组沿用上次第 1 组，55 kg × 10 次');
  assert.deepEqual(page.state.active.sets.map(s => [s.weight, s.reps]), [[55, 10], [50, 8]]);
  assert.deepEqual(rows()[1], ['custom', 'working', 55, 10, 1]);
});

const pressSet = { id: 'press', exerciseId: 'press', unit: 'reps', weight: 40, reps: 8 };
const holdSet = { id: 'hold', exerciseId: 'hold', unit: 'seconds', weight: 90, reps: 30 };
const timedPress = { ...holdSet, exerciseId: 'press' };
for (const [scenario, localUnit, sets, headers] of [
  ['timed local exercise', 'seconds', [pressSet], ['次数']],
  ['distinct imported exercises', 'reps', [holdSet, pressSet], ['时长 · 秒', '次数']],
  ['mixed, seconds first', 'reps', [timedPress, pressSet], ['次数 / 秒数']],
  ['mixed, reps first', 'reps', [pressSet, timedPress], ['次数 / 秒数']],
]) {
  test(`repeat after merging same-name custom exercises: ${scenario}`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: start });
    const { db, sql } = await temporaryStore(t);
    // The newer local reps would supply a 70 kg baseline if the IDs were collapsed.
    sql.exec(`
      INSERT INTO exercises VALUES ('local', '负重支撑', '肩', '哑铃', 1);
      INSERT INTO workouts VALUES ('recent', NULL, '本地训练', '2026-01-04', '2026-01-04', '');
    `);
    sql.prepare(`INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed, unit)
      VALUES ('local-set', 'recent', 'local', 0, 1, 70, 6, 1, ?)`).run(localUnit);
    const mixed = sets.includes(timedPress);
    const exercises = [...new Set(sets.map(s => s.exerciseId))].map(id =>
      ({ id, name: '负重支撑', muscle: '肩', equipment: '哑铃', isCustom: 1 }));
    const backup = JSON.stringify({
      app: 'lianji', version: 1, exportedAt: '2026-01-03',
      tables: {
        exercises, plans: [], plan_items: [], body_entries: [], food_entries: [],
        workouts: [{ id: 'source', name: '导入训练', planId: null, startedAt: '2026-01-02', endedAt: '2026-01-02', note: '' }],
        workout_sets: sets.map((s, i) => ({ ...s, workoutId: 'source', sortOrder: mixed ? 0 : i, setNumber: mixed ? i + 1 : 1, completed: 1 })),
      },
    });
    const page = await mount(t, db);
    await page.showBackup(async () => ({ canceled: false, assets: [{ uri: 'memory:training.json' }] }),
      class { async text() { return backup; } });
    await page.tap('从备份恢复');
    await React.act(async () => { page.alerts.at(-1).buttons.find(b => b.text === '合并（推荐）').onPress(); });
    assert.equal(page.alerts.at(-1).title, '导入完成');
    await page.showHistory('source');
    await page.tap('再练一次');
    assert.equal(page.routes.at(-1), '/workout');
    await page.showWorkout();

    const draft = page.state.active.workout.id;
    const stored = id => sql.prepare('SELECT * FROM workout_sets WHERE workoutId = ? ORDER BY sortOrder, setNumber').all(id)
      .map(s => [s.exerciseId, s.unit, s.weight, s.reps, s.completed]);
    const source = sets.map(s => [s.exerciseId, s.unit, s.weight, s.reps, 1]);
    const apply = `把负重支撑未完成的${mixed ? '按次' : ''}正式组设为 42.5 kg`;
    assert.deepEqual({
      history: stored('source'), draft: stored(draft), suggestion: suggestionText(page),
      headers: page.visible().filter(text => ['时长 · 秒', '次数', '次数 / 秒数'].includes(text)),
      scope: page.visible().includes('仅应用于未完成的按次正式组'), apply: page.controls.has(apply),
    }, {
      history: source, draft: sets.map(s => [s.exerciseId, s.unit, s.weight, s.reps, 0]),
      suggestion: ['建议加重 42.5 kg', '上次全部完成 · 上次最重 40 kg'],
      headers, scope: mixed, apply: true,
    });
    for (const [i, set] of sets.entries()) {
      const field = `第 ${mixed ? i + 1 : 1} 组${set.unit === 'seconds' ? '秒数' : '次数'}`;
      assert.equal(page.controls.get(field)?.value, String(set.reps));
    }
    await page.tap(apply);
    assert.deepEqual(stored(draft), sets.map(s => [s.exerciseId, s.unit, s.unit === 'reps' ? 42.5 : 90, s.reps, 0]));
    assert.deepEqual(stored('source'), source);
    assert.deepEqual(stored('recent'), [['local', localUnit, 70, 6, 1]]);
    assert.deepEqual(suggestionText(page), []);
  });
}

for (const actual of [8, 7]) {
  test(`offline plan edit: another workout still compares ${actual} reps with the original 8`, async t => {
    const { db, sql } = await temporaryStore(t);
    const page = await mount(t, db);
    const { state } = page;
    let p, q;
    await React.act(async () => {
      p = await state.actions.savePlan('推日', '', [bench]);
      q = await state.actions.savePlan('轻重量日', '', [{ ...bench, weight: 50, reps: 5 }]);
      await state.actions.startWorkout(p);
    });
    if (actual !== bench.reps) await page.change(reps, String(actual));
    await page.tap('完成第 1 组');
    await page.finish();
    await React.act(async () => { await state.actions.startWorkout(q); });
    const { history, active } = state;
    assert.equal(history.sets[0].reps, actual);
    const expected = actual === 8
      ? ['建议加重 62.5 kg', '上次全部完成 · 上次最重 60 kg']
      : ['建议保持 60 kg', '上次有未完成组 · 上次最重 60 kg'];
    assert.deepEqual(suggestionText(page), expected);
    for (const item of [{ ...bench, reps: 12 }, { ...bench, unit: 'seconds' }, plank]) {
      await React.act(async () => { await state.actions.savePlan('推日', '', [item], p); });
      await page.unmount();
      sql.close();
      sql.open();
      await page.showWorkout();
      const updated = state.library.planItems.find(row => row.planId === p);
      assert.deepEqual([updated.exerciseId, updated.unit, updated.reps], [item.exerciseId, item.unit ?? 'reps', item.reps]);
      assert.deepEqual(state.history, history);
      assert.deepEqual(state.active, active);
      assert.deepEqual(suggestionText(page), expected);
    }
  });
}

for (const [completed, expected, suggested] of [
  [[], [], null],
  [[60], ['建议保持 60 kg', '上次有未完成组 · 上次最重 60 kg'], 60],
  [[60, 100], ['建议加重 102.5 kg', '上次全部完成 · 上次最重 100 kg'], 102.5],
]) {
  test(`offline plan edit: heaviest bench comes from completed loads [${completed}]`, async t => {
    const { db } = await temporaryStore(t);
    const page = await mount(t, db);
    const { state } = page;
    const { actions } = state;
    let plan;
    await React.act(async () => {
      plan = await actions.savePlan('推日', '', [{ ...bench, sets: 2, weight: 100 }, plank]);
      await actions.startWorkout(plan);
    });
    const { workout, sets } = state.active;
    await React.act(async () => {
      for (const [i, weight] of completed.entries()) {
        await actions.updateSet(sets[i].id, { weight, completed: 1 }, workout.id);
      }
      await actions.updateSet(sets[2].id, { completed: 1 }, workout.id);
    });
    await page.finish();
    const { history } = state;
    assert.equal(history.workouts[0].id, workout.id);
    await React.act(async () => {
      await actions.savePlan('推日', '', [{ ...bench, weight: 50, sets: 2 }], plan);
      await actions.startWorkout(plan);
    });
    await page.tap('完成第 1 组');
    assert.deepEqual(suggestionText(page), expected);
    if (suggested) await page.tap(`把杠铃卧推未完成的正式组设为 ${suggested} kg`);
    assert.deepEqual(state.active.sets.map(s => [s.weight, s.completed]), [[50, 1], [suggested ?? 50, 0]]);
    assert.deepEqual(state.history, history);
  });
}

test('offline plan edit: applying a deload after two misses keeps 2 kg raises and reduces a 60 kg bench', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-05-03T10:00:00Z') });
  const { db, sql } = await temporaryStore(t);
  const page = await mount(t, db);
  const { state } = page;
  const { actions } = state;
  const raise = { exerciseId: 'lateral_raise', sets: 2, weight: 2, reps: 10 };
  let plan;
  await React.act(async () => { plan = await actions.savePlan('推日', '', [raise, bench]); });
  for (let i = 0; i < 2; i++) {
    await React.act(async () => { await actions.startWorkout(plan); });
    await React.act(async () => {
      for (const set of state.active.sets) {
        await actions.updateSet(set.id, { reps: set.reps - 1, completed: 1 }, set.workoutId);
      }
    });
    await page.finish();
    t.mock.timers.tick(2 * 86400000);
  }
  await React.act(async () => {
    await actions.savePlan('推日', '', [{ ...raise, weight: 3, reps: 9 }, bench], plan);
    await actions.startWorkout(plan);
  });
  const { workout, sets } = state.active;
  await React.act(async () => { await actions.updateSet(sets[0].id, { completed: 1 }, workout.id); });
  await page.tap('把杠铃卧推未完成的正式组设为 55 kg');
  const apply = [...page.controls.keys()].find(label => label.startsWith('把哑铃侧平举未完成的正式组设为'));
  assert.ok(apply);
  await page.tap(apply);
  await page.tap('完成第 2 组');
  await page.finish();
  const saved = sql.prepare(`SELECT weight, reps, completed FROM workout_sets s JOIN workouts w ON w.id = s.workoutId
    WHERE w.id = ? AND w.endedAt IS NOT NULL ORDER BY sortOrder, setNumber`).all(workout.id);
  assert.deepEqual(saved.map(s => [s.weight, s.reps, s.completed]), [[3, 9, 1], [2, 9, 1], [55, 8, 0]]);
});

test('offline plan edit: a missing legacy target cannot turn a short set into a success or a second miss', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db } = await temporaryStore(t);
  const page = await mount(t, db);
  const { actions } = page.state;
  let plan;
  await React.act(async () => {
    plan = await actions.savePlan('推日', '', [bench]);
    await actions.startWorkout(plan);
  });
  await page.change(reps, '7');
  await page.tap('完成第 1 组');
  await React.act(async () => { await actions.savePlan('推日', '', [{ ...bench, weight: 50, reps: 5 }], plan); });
  await page.finish();
  t.mock.timers.tick(60_000);
  await React.act(async () => { await actions.startWorkout(plan); });
  assert.deepEqual(suggestionText(page), ['建议保持 60 kg', '上次有未完成组 · 上次最重 60 kg']);
  const legacy = await actions.exportBackupData();
  const first = legacy.tables.workout_sets.find(s => s.completed);
  assert.deepEqual([first.reps, first.targetReps], [7, 8]);
  delete first.targetReps;
  await React.act(async () => { await actions.restoreBackup(legacy, 'replace'); });
  assert.deepEqual(suggestionText(page), ['建议保持 60 kg', '上次未记录目标次数 · 上次最重 60 kg']);
  await page.change(reps, '4');
  await page.tap('完成第 1 组');
  await page.finish();
  t.mock.timers.tick(60_000);
  await React.act(async () => {
    await actions.savePlan('推日', '', [{ ...bench, weight: 40, reps: 4 }], plan);
    await actions.startWorkout(plan);
  });
  assert.deepEqual(suggestionText(page), ['建议保持 50 kg', '上次有未完成组 · 上次最重 50 kg']);
  await React.act(async () => { await actions.undoLastImport(); });
  assert.deepEqual(suggestionText(page), ['建议保持 60 kg', '上次有未完成组 · 上次最重 60 kg']);
});

test('offline plan edit: resume the original draft, then start the revised day with an empty summary', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql } = await temporaryStore(t);
  const page = await mount(t, db);
  const { state } = page;
  let plan, first;
  await React.act(async () => {
    plan = await state.actions.savePlan('推日', '', [{ ...bench, sets: 2, reps: 5 }]);
    await state.actions.setPlanFavorite(plan, true);
    await state.actions.schedulePlan(day, plan);
    first = await state.actions.startWorkout(plan);
  });
  await page.tap('完成第 1 组');
  const original = state.active;
  await React.act(async () => { await state.actions.savePlan('核心日', '', [{ ...plank, sets: 3 }], plan); });
  await page.unmount();
  sql.close();
  sql.open();
  await page.showPlanScreen('app/(tabs)/index.tsx');
  const quick = '常用计划，继续「推日」训练';
  assert.equal(page.controls.get(quick)?.subtitle, '继续「推日」训练');
  await page.tap(quick);
  assert.equal(page.routes.at(-1), '/workout');
  assert.equal(state.active.workout.id, first);
  await page.showPlanScreen('app/training-schedule.tsx');
  assert.ok(page.visible().includes('继续「推日」'));
  await page.tap('继续推日');
  assert.deepEqual(page.routes, ['/workout', '/workout']);
  assert.equal(state.active.workout.id, first);
  await page.showPlanScreen('app/(tabs)/plans.tsx');
  await page.tap('常用计划，1 个');
  assert.ok(page.visible().includes('平板支撑'));
  assert.ok(page.visible().includes('3 × 30 秒'));
  assert.ok(page.visible().includes('将继续「推日」，计划修改下次开练时生效。'));
  await page.tap('继续训练');
  assert.deepEqual(page.routes, ['/workout', '/workout', '/workout']);
  await page.showWorkout();
  const summary = () => ['完成组', '训练容量'].map(label => page.controls.get(label).value);
  assert.deepEqual(state.active.workout, original.workout);
  assert.deepEqual(state.active.sets.map(s => ({ ...s })), original.sets.map(s => ({ ...s })));
  assert.ok(page.visible().includes('杠铃卧推'));
  assert.deepEqual(summary(), ['1/2', '300']);
  await page.finish();
  assert.equal(page.routes.at(-1).params.id, first);
  assert.equal(page.alerts.at(-1).message, '已完成 1 组，训练容量 300 kg。');

  await page.showPlanScreen('app/(tabs)/plans.tsx');
  await page.tap('常用计划，1 个');
  await page.tap('开始训练');
  await page.showWorkout();
  assert.notEqual(state.active.workout.id, first);
  assert.equal(state.active.workout.planId, plan);
  assert.deepEqual(summary(), ['0/3', '0']);
  assert.equal(page.controls.get('第 3 组秒数').value, '30');
  await page.tap('完成第 1 组');
  assert.deepEqual(summary(), ['1/3', '0']);
  await page.finish();
  await page.showHistory(first);
  assert.ok(page.visible().includes('杠铃卧推'));
  assert.ok(page.visible().includes('60 kg × 5 次'));
  assert.ok(!page.visible().includes('平板支撑'));
  assert.equal(page.controls.get('完成组数').value, '1');
  assert.equal(page.controls.get('容量 · kg × 次').value, '300');
  await page.tap('再练一次');
  await page.showWorkout();
  assert.deepEqual(summary(), ['0/1', '0']);
  assert.deepEqual(state.active.sets.map(s => [s.exerciseId, s.weight, s.reps, s.completed]), [['barbell_bench', 60, 5, 0]]);
});

test('offline plan edit: reordering exercises and changing a target preserves recorded and pending weights through restart and finish', async t => {
  const { db, sql } = await temporaryStore(t);
  const page = await mount(t, db);
  const { state } = page;
  const squat = { exerciseId: 'barbell_squat', sets: 1, weight: 80, reps: 5 };
  let plan;
  await React.act(async () => {
    plan = await state.actions.savePlan('推蹲日', '', [bench, squat]);
    await state.actions.setPlanFavorite(plan, true);
    await state.actions.startWorkout(plan);
  });
  const { workout, sets: [benchSet, squatSet] } = state.active;
  await React.act(async () => { await state.actions.updateSet(benchSet.id, { weight: 62.5, completed: 1 }, workout.id); });
  await page.tap('返回');
  await page.showPlanScreen('app/(tabs)/plans.tsx');
  await page.tap('常用计划，1 个');
  await page.tap('编辑计划');
  assert.deepEqual(page.routes.at(-1), { pathname: '/plan-editor', params: { id: plan } });
  await page.showPlanScreen('app/plan-editor.tsx', page.routes.at(-1).params);
  assert.equal(page.controls.get('目标重量（kg）').value, '80');
  await page.change('目标重量（kg）', '95');
  await page.tap('上移杠铃深蹲');
  await page.tap('保存计划');
  assert.equal(page.routes.at(-1), 'back');

  await page.unmount();
  sql.close();
  sql.open();
  await page.showPlanScreen('app/(tabs)/plans.tsx');
  assert.deepEqual(state.library.planItems.filter(s => s.planId === plan).map(s => [s.exerciseId, s.weight]),
    [['barbell_squat', 95], ['barbell_bench', 60]]);
  await page.tap('继续训练');
  assert.equal(page.routes.at(-1), '/workout');
  await page.showWorkout();
  assert.equal(state.active.workout.id, workout.id);
  assert.deepEqual(page.visible().filter(text => ['杠铃卧推', '杠铃深蹲'].includes(text)), ['杠铃卧推', '杠铃深蹲']);
  const loads = rows => rows.map(s => [s.id, s.exerciseId, s.weight, s.completed]);
  assert.deepEqual(loads(state.active.sets), [[benchSet.id, 'barbell_bench', 62.5, 1], [squatSet.id, 'barbell_squat', 80, 0]]);
  assert.equal(page.controls.get(weight).value, '80');
  await page.tap('完成第 1 组');
  await page.change('训练笔记', '本次按原顺序完成');
  await page.finish();
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: workout.id, saved: '1' } });
  const saved = sql.prepare(`SELECT s.*, w.note FROM workout_sets s JOIN workouts w ON w.id = s.workoutId
    WHERE w.id = ? AND w.planId = ? AND w.endedAt IS NOT NULL ORDER BY s.sortOrder, s.setNumber`).all(workout.id, plan);
  assert.deepEqual(loads(saved), [[benchSet.id, 'barbell_bench', 62.5, 1], [squatSet.id, 'barbell_squat', 80, 1]]);
  assert.equal(saved[0].note, '本次按原顺序完成');
});

test('active reorder: editing the second bench row keeps both loads and the squat distinct in history', async t => {
  const { db, sql, read } = await fixture(t);
  // Separate plan entries can each start at setNumber 1, even for the same exercise.
  sql.exec(`INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed) VALUES
    ('squat', 'session', 'barbell_squat', 1, 1, 85, 4, 1),
    ('backoff', 'session', 'barbell_bench', 2, 1, 45, 8, 1)`);
  const rows = () => sql.prepare("SELECT * FROM workout_sets WHERE workoutId = 'session' ORDER BY sortOrder").all().map(s => ({ ...s }));
  const [press, squat, backoff] = rows();
  const page = await mount(t, db);
  await page.tap('下移杠铃卧推');
  const moved = [{ ...squat, sortOrder: 0 }, { ...press, sortOrder: 1 }, backoff];
  assert.deepEqual(rows(), moved);
  const second = '第 2 组重量，千克';
  assert.equal(page.controls.get(second).value, '45');
  await page.change(second, '47.5');
  await page.blur(second);
  const note = '原笔记\n卧推第二组停顿';
  await page.change('训练笔记', note);
  assert.equal(read().note, '原笔记');
  await page.finish();
  assert.deepEqual(page.routes, [{ pathname: '/history/[id]', params: { id: 'session', saved: '1' } }]);
  await page.unmount();
  sql.close();
  sql.open();
  assert.deepEqual(rows(), [moved[0], moved[1], { ...backoff, weight: 47.5 }]);
  assert.equal(sql.prepare("SELECT note FROM workouts WHERE id = 'session' AND endedAt IS NOT NULL").get().note, note);
  await page.showHistory(page.routes[0].params);
  const texts = page.visible();
  const detail = texts.slice(texts.indexOf('01'));
  assert.deepEqual(detail.filter(text => /^(杠铃卧推|杠铃深蹲|第 |[\d.]+ kg × )/.test(text)), [
    '杠铃深蹲', '第 1 组', '85 kg × 4 次',
    '杠铃卧推', '第 1 组', '60 kg × 5 次', '第 2 组', '47.5 kg × 8 次',
  ]);
  assert.ok(detail.includes(note));
});

test('home startup: a late history read keeps the new free workout and its unblurred note', async t => {
  const { db, sql } = await temporaryStore(t);
  const page = await mount(t, db);
  await page.unmount();
  const backup = JSON.parse(sparseBackupText);
  backup.tables.workouts[0].planId = null;
  await library('backup').importBackup(db, {
    ...backup, schedule: [], favoritePlanIds: [],
    tables: { ...backup.tables, plans: [], plan_items: [], body_entries: [], food_entries: [] },
  });

  // Hold the history result after SQLite has read it, leaving the other startup reads free to finish.
  const history = Promise.withResolvers();
  const read = db.getAllAsync;
  t.mock.method(db, 'getAllAsync', async (query, ...args) => {
    const rows = await read(query, ...args);
    if (/FROM workouts WHERE endedAt IS NOT NULL/.test(query)) await history.promise;
    return rows;
  });
  const home = () => page.showPlanScreen('app/(tabs)/index.tsx');
  await home();
  assert.equal(page.state.library.ready, false);
  const start = page.controls.get('自由训练');
  assert.ok(start && !start.disabled && !start.loading);
  await page.tap('自由训练');
  assert.deepEqual(page.routes, ['/workout']);
  await page.showWorkout();
  const { id } = page.state.active.workout;
  await page.change('训练笔记', '已存草稿');
  await page.blur('训练笔记');
  const note = '已存草稿，补充动作感受';
  await page.change('训练笔记', note);

  await React.act(async () => { history.resolve(); });
  assert.equal(page.state.library.ready, true);
  assert.deepEqual(page.state.history.workouts.map(w => w.id), ['w']);
  const check = new DatabaseSync(sql.location(), { readOnly: true });
  try {
    const drafts = check.prepare('SELECT id, note FROM workouts WHERE endedAt IS NULL').all();
    assert.deepEqual(drafts.map(w => [w.id, w.note]), [[id, '已存草稿']]);
  } finally { check.close(); }
  assert.equal(page.controls.get('训练笔记')?.value, note);
  await page.blur('训练笔记');
  await home();
  assert.ok(page.controls.has('继续训练'));
  await page.tap('继续训练');
  assert.deepEqual(page.routes, ['/workout', '/workout']);
  await page.showWorkout();
  assert.equal(page.state.active.workout.id, id);
  assert.equal(page.controls.get('训练笔记').value, note);
});

test('home startup: a late food query cannot erase a draft finished before startup completes', async t => {
  const { db, read } = await fixture(t);
  const page = await mount(t, db);
  await page.unmount();

  // Let SQLite read the initial history, but hold an unrelated result in the same startup batch.
  const food = Promise.withResolvers();
  const select = db.getAllAsync;
  t.mock.method(db, 'getAllAsync', async (query, ...args) => {
    const rows = await select(query, ...args);
    if (query.includes('FROM food_entries')) await food.promise;
    return rows;
  });
  await page.showPlanScreen('app/(tabs)/index.tsx');
  assert.equal(page.state.library.ready, false);
  await page.tap('自由训练');
  assert.deepEqual(page.routes, ['/workout']);
  await page.showWorkout();
  assert.equal(page.controls.get('训练笔记').value, original.note);
  const note = '原笔记，末组五次';
  await page.change('训练笔记', note);
  await page.finish();
  const saved = read();
  assert.ok(saved.endedAt);
  assert.equal(saved.note, note);
  const detail = page.routes.at(-1);
  assert.deepEqual(detail, { pathname: '/history/[id]', params: { id: 'session', saved: '1' } });
  await page.showHistory(detail.params);
  assert.ok(page.visible().includes(note));

  await React.act(async () => { food.resolve(); });
  assert.equal(page.state.library.ready, true);
  assert.deepEqual(read(), saved);
  assert.deepEqual(page.state.history.workouts.map(w => w.id), ['session']);
  assert.deepEqual(page.state.history.sets.map(s => s.id), ['press']);
  assert.ok(page.visible().includes(note));
});

test('a saved note survives leaving and resuming the draft in the same provider before finish', async t => {
  const store = await fixture(t);
  const page = await mount(t, store.db);
  const { actions } = page.state;
  await page.change('训练笔记', '左肩不适');
  await page.blur('训练笔记');
  assert.equal(store.read().note, '左肩不适');
  await page.showPlanScreen('app/(tabs)/plans.tsx');
  await page.showWorkout();
  assert.equal(page.state.actions, actions);
  const resumed = page.controls.get('训练笔记').value;
  await page.finish();
  assert.deepEqual([resumed, store.read().note, page.state.history.workouts[0].note], ['左肩不适', '左肩不适', '左肩不适']);
});

test('back before note blur preserves the added line in the draft and finished workout', async t => {
  const { db, read } = await fixture(t);
  const page = await mount(t, db);
  await page.showPlanScreen('app/(tabs)/index.tsx');
  await page.tap('继续训练');
  await page.showWorkout();
  const note = original.note + '\n末组减重 5 kg';
  await page.change('训练笔记', note);
  await page.tap('返回');
  await page.showPlanScreen('app/(tabs)/index.tsx');
  const draft = read();
  await page.tap('继续训练');
  assert.deepEqual(page.routes, ['/workout', 'back', '/workout']);
  await page.showWorkout();
  const resumed = page.controls.get('训练笔记').value;
  await page.finish();
  const saved = read();
  assert.ok(saved.endedAt);
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'session', saved: '1' } });
  await page.showHistory(page.routes.at(-1).params);
  assert.ok(page.visible().some(text => text.startsWith('已保存')));
  assert.equal(draft.endedAt, null);
  assert.deepEqual([draft.note, resumed, saved.note], [note, note, note]);
  assert.ok(page.visible().includes(note));
});

for (const blurFirst of [false, true]) {
  const order = blurFirst ? 'on blur followed by immediate back' : 'on back';
  test(`a busy note write ${order} warns before leaving and retries the added line without retyping`, async t => {
    const { db, sql, read } = await fixture(t);
    const page = await mount(t, db);
    const note = original.note + '\n末组减 5 kg';
    await page.change('训练笔记', note);
    const blur = page.controls.get('训练笔记').onBlur;
    const writes = t.mock.method(db, 'runAsync');
    const writer = new DatabaseSync(sql.location());
    try {
      writer.exec('BEGIN IMMEDIATE');
      if (blurFirst) {
        const save = t.mock.method(page.state.actions, 'updateWorkoutNote');
        await React.act(async () => {
          blur();
          // Back arrives after the action rejects, before React commits the warning.
          await assert.rejects(save.mock.calls[0].result, { errcode: 5 });
          assert.equal(page.controls.has('alert'), false);
          page.controls.get('返回').onPress();
        });
      } else await page.tap('返回');
      await assert.rejects(writes.mock.calls[0].result, { errcode: 5 });
      await React.act(async () => { blur(); });
      assert.equal(writes.mock.callCount(), 1);
    } finally { writer.close(); }
    assert.deepEqual(read(), original);
    assert.deepEqual(page.routes, []);
    assert.match(page.alerts.at(-1).title, /笔记未保存/);
    assert.equal(page.controls.get('训练笔记').value, note);

    await page.tap('返回');
    assert.deepEqual(page.routes, ['back']);
    assert.deepEqual(read(), { ...original, note });
    assert.equal((await page.state.actions.exportBackupData()).tables.workouts[0].note, note);
  });
}

test('reopening the same workout: a late blur cannot replace a newer saved note before finish', async t => {
  const { db, read } = await fixture(t);
  const page = await mount(t, db);
  await page.change('训练笔记', '甲初稿');
  const oldBlur = page.controls.get('训练笔记').onBlur;
  await page.tap('返回');
  await page.showPlanScreen('app/(tabs)/index.tsx');
  await page.tap('继续训练');
  await page.showWorkout();

  const note = '呼吸平稳\n改用窄握 ✓';
  await page.change('训练笔记', note);
  await page.blur('训练笔记');
  assert.deepEqual(read(), { ...original, note });
  await page.tap('返回');
  await page.showPlanScreen('app/(tabs)/index.tsx');
  await React.act(async () => { oldBlur(); });
  const draft = read();
  await page.tap('继续训练');
  await page.showWorkout();
  const resumed = page.controls.get('训练笔记').value;
  await page.finish();
  const saved = read();
  assert.ok(saved.endedAt);
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'session', saved: '1' } });
  assert.deepEqual([draft.note, resumed, saved.note, page.state.history.workouts[0].note], [note, note, note, note]);
});

test('a busy note write on blur keeps the unsaved text through home resume and finish', async t => {
  const { db, sql, read } = await fixture(t);
  const page = await mount(t, db);
  const note = 'B-左肩不适';
  await page.change('训练笔记', note);
  const writes = t.mock.method(db, 'runAsync');
  const writer = new DatabaseSync(sql.location());
  try {
    writer.exec('BEGIN IMMEDIATE');
    await page.blur('训练笔记');
    const blur = writes.mock.calls.at(-1);
    assert.deepEqual(blur.arguments.slice(1), [note, 'session']);
    await assert.rejects(blur.result, { errcode: 5 }); // SQLITE_BUSY
  } finally { writer.close(); }
  assert.deepEqual(read(), original);

  await page.tap('返回');
  await page.showPlanScreen('app/(tabs)/index.tsx');
  await page.tap('继续训练');
  assert.deepEqual(page.routes, ['back', '/workout']);
  await page.showWorkout();
  const resumed = page.controls.get('训练笔记').value;
  const warning = page.controls.get('alert')?.children;
  await page.finish();
  const saved = read();
  assert.ok(saved.endedAt);
  assert.deepEqual(saved, { ...original, endedAt: saved.endedAt, note });
  assert.equal(resumed, note);
  assert.match(warning, /笔记未保存/);
  assert.equal((await page.state.actions.exportBackupData()).tables.workouts[0].note, note);
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'session', saved: '1' } });
});

test('a busy note survives a blocked add, one retry and its late receipt on the home screen', async t => {
  const { db, sql, read } = await fixture(t);
  const page = await mount(t, db);
  const note = '末组左肩不适，减重';
  const sets = () => sql.prepare("SELECT setNumber FROM workout_sets WHERE workoutId = 'session' ORDER BY setNumber").all().map(s => s.setNumber);
  const writer = new DatabaseSync(sql.location());
  try {
    writer.exec('BEGIN IMMEDIATE');
    await page.change('训练笔记', note);
    const blur = t.mock.method(db, 'runAsync', { times: 1 });
    const add = t.mock.method(db, 'withExclusiveTransactionAsync', { times: 1 });
    await React.act(async () => {
      page.controls.get('训练笔记').onBlur();
      page.controls.get('添加一组').onPress();
    });
    await assert.rejects(blur.mock.calls[0].result, { errcode: 5 });
    await assert.rejects(add.mock.calls[0].result, { errcode: 5 });
    assert.deepEqual(sets(), [1]);
  } finally { writer.close(); }

  // The retry commits before leaving, but its draft refresh runs after the editor unmounts.
  const receipt = Promise.withResolvers();
  const commit = db.withExclusiveTransactionAsync;
  t.mock.method(db, 'withExclusiveTransactionAsync', async task => {
    await commit(task);
    await receipt.promise;
  }, { times: 1 });
  await page.tap('添加一组');
  assert.deepEqual(sets(), [1, 2]);
  assert.deepEqual(read(), original);
  await page.tap('返回');
  await page.showPlanScreen('app/(tabs)/index.tsx');
  await React.act(async () => { receipt.resolve(); });
  await page.tap('继续训练');
  assert.deepEqual(page.routes, ['back', '/workout']);
  await page.showWorkout();
  const resumed = page.controls.get('训练笔记').value;
  const warning = page.controls.get('alert')?.children;
  assert.equal(page.controls.get('完成组').value, '1/2');
  await page.finish();
  const saved = read();
  assert.ok(saved.endedAt);
  assert.deepEqual(sets(), [1, 2]);
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'session', saved: '1' } });
  await page.showHistory(page.routes.at(-1).params);
  assert.ok(page.visible().some(text => text.startsWith('已保存')));
  assert.deepEqual([resumed, saved.note, page.state.history.workouts[0].note], [note, note, note]);
  assert.ok(page.visible().includes(note));
  assert.match(warning, /笔记未保存/);
});

for (const clear of [false, true]) {
  test(`resume before the blur receipt: finish keeps the ${clear ? 'newer explicit clear' : 'committed note'}`, async t => {
    const { db, read } = await fixture(t);
    const page = await mount(t, db);
    const receipt = Promise.withResolvers();
    const run = db.runAsync;
    t.mock.method(db, 'runAsync', async (...args) => {
      const result = await run(...args);
      await receipt.promise;
      return result;
    }, { times: 1 });
    const note = '原笔记，末次稳定';
    await page.change('训练笔记', note);
    await page.blur('训练笔记');
    assert.deepEqual(read(), { ...original, note });

    await page.showPlanScreen('app/(tabs)/index.tsx');
    await page.tap('继续训练');
    assert.equal(page.routes.at(-1), '/workout');
    await page.showWorkout();
    if (clear) await page.change('训练笔记', '');
    await React.act(async () => { receipt.resolve(); });
    const resumed = page.controls.get('训练笔记').value;
    await page.finish();
    const saved = read();
    assert.ok(saved.endedAt);
    const expected = clear ? '' : note;
    assert.deepEqual([resumed, saved.note, page.state.history.workouts[0].note], [expected, expected, expected]);
    assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'session', saved: '1' } });
  });
}

test('reopening two restored drafts resumes the displayed ID and finishing leaves the other draft intact', async t => {
  const { db, sql } = await fixture(t);
  const page = await mount(t, db);
  const backup = await page.state.actions.exportBackupData();
  const { plans, workouts, workout_sets: sets } = backup.tables;
  workouts[0].planId = plans[0].id;
  const other = { ...workouts[0], id: 'other', startedAt: '2026-01-01T00:00:00Z', note: '另一草稿' };
  const otherSet = { ...sets[0], id: 'other-press', workoutId: other.id, weight: 40, reps: 12, targetReps: 10, completed: 0 };
  workouts.unshift(other);
  sets.unshift(otherSet);
  const parsed = library('backup').parseBackup(JSON.stringify(backup));
  await React.act(async () => { await page.state.actions.restoreBackup(parsed, 'replace'); });
  await page.unmount();
  sql.close();
  sql.open();
  await database.migrate(db);
  await page.showWorkout();
  const { actions } = page.state;
  assert.equal(page.state.active.workout.id, 'session');
  await React.act(async () => { assert.equal(await actions.startWorkout(plans[0].id), 'session'); });
  await page.change(weight, '72.5');
  await page.finish();
  assert.deepEqual(page.state.history.sets.map(s => [s.id, s.workoutId, s.weight, s.reps, s.completed]),
    [['press', 'session', 72.5, 5, 1]]);
  assert.deepEqual({ ...page.state.active.workout }, other);
  assert.deepEqual({ ...page.state.active.sets[0] }, otherSet);
  assert.deepEqual({ ...sql.prepare('SELECT * FROM workouts WHERE id = ?').get(other.id) }, other);
  assert.deepEqual(sql.prepare('SELECT * FROM workout_sets WHERE workoutId = ?').all(other.id).map(s => ({ ...s })), [otherSet]);
});

test('active set deletion: long press and menu follow the visible row after deleting the first set', async t => {
  const { db, sql } = await fixture(t);
  sql.exec(`INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed) VALUES
    ('B', 'session', 'barbell_bench', 0, 2, 60, 6, 0),
    ('C', 'session', 'barbell_bench', 0, 3, 60, 7, 0)`);
  const page = await mount(t, db);
  const rows = () => sql.prepare('SELECT id, reps FROM workout_sets ORDER BY setNumber').all().map(s => [s.id, s.reps]);
  const first = '第 1 组，更多操作';
  const confirm = () => React.act(async () => { page.alerts.at(-1).buttons.find(b => b.text === '删除').onPress(); });
  const cancel = () => React.act(async () => { page.alerts.at(-1).buttons.find(b => b.text === '取消').onPress?.(); });

  await React.act(async () => { page.controls.get('第 2 组，更多操作').onLongPress(); });
  assert.equal(page.alerts.at(-1).message, '杠铃卧推 · 第 2 组');
  await cancel();
  await page.tap(first);
  await page.tap('删除这一组');
  assert.equal(page.alerts.at(-1).message, '杠铃卧推 · 第 1 组');
  await confirm();
  assert.equal(page.controls.get(reps).value, '6');
  assert.equal(page.controls.get('第 2 组次数').value, '7');
  await React.act(async () => { page.controls.get(first).onLongPress(); });
  await cancel();
  assert.deepEqual(rows(), [['B', 6], ['C', 7]]);
  await page.change(reps, '9');
  await page.blur(reps);
  assert.deepEqual(rows(), [['B', 9], ['C', 7]]);
  await page.tap(first);
  await page.tap('删除这一组');
  await confirm();
  assert.deepEqual(rows(), [['C', 7]]);
  assert.deepEqual(page.alerts.slice(2).map(a => a.message), ['杠铃卧推 · 第 1 组', '杠铃卧推 · 第 1 组']);
});

test('active set deletion: warm-ups and working sets count separately after changing kind and reopening history', async t => {
  const { db, sql } = await fixture(t);
  const page = await mount(t, db);
  await page.tap('热身组');
  await page.tap('第 1 组，更多操作');
  await page.tap('设为热身组');
  await page.tap('热身组，更多操作');
  await page.tap('删除这一组');
  await React.act(async () => { page.alerts.at(-1).buttons.find(b => b.text === '取消').onPress?.(); });
  await page.tap('热身组，更多操作');
  await page.tap('设为正式组');
  assert.deepEqual(sql.prepare('SELECT kind, setNumber FROM workout_sets ORDER BY setNumber').all().map(s => [s.kind, s.setNumber]),
    [['warmup', 1], ['working', 2]]);
  await page.tap('完成第 W 组');
  await page.tap('添加一组');
  await page.change('第 2 组次数', '7');
  await page.tap('完成第 2 组');
  const rows = () => sql.prepare('SELECT * FROM workout_sets ORDER BY setNumber').all().map(s => ({ ...s }));
  const [warm, first, last] = rows();
  assert.deepEqual([first.id, first.setNumber, last.setNumber], ['press', 2, 3]);
  const badge = name => page.controls.get(`${name}，更多操作`).children.props.children;
  assert.deepEqual([badge('热身组'), badge('第 1 组'), badge('第 2 组')], ['W', '1', '2']);
  assert.equal(page.controls.get('训练容量').value, '720');
  await React.act(async () => { page.controls.get('第 1 组，更多操作').onLongPress(); });
  assert.deepEqual(page.alerts.map(a => a.message), ['杠铃卧推 · 热身第 2 组', '杠铃卧推 · 第 1 组']);
  assert.deepEqual(rows(), [warm, first, last]);
  await React.act(async () => { page.alerts.at(-1).buttons.find(b => b.text === '删除').onPress(); });
  assert.deepEqual(rows(), [warm, last]);
  assert.deepEqual([badge('热身组'), badge('第 1 组')], ['W', '1']);
  assert.ok(!page.controls.has('第 2 组，更多操作'));
  assert.equal(page.controls.get(reps).value, '7');
  assert.equal(page.controls.get('训练容量').value, '420');
  await React.act(async () => { page.controls.get('热身组，更多操作').onLongPress(); });
  assert.equal(page.alerts.at(-1).message, '杠铃卧推 · 热身第 1 组');
  await React.act(async () => { page.alerts.at(-1).buttons.find(b => b.text === '取消').onPress?.(); });
  assert.deepEqual(rows(), [warm, last]);

  await page.change('训练笔记', '保留末组');
  await page.finish();
  assert.equal(page.alerts.at(-1).message, '已完成 2 组，训练容量 420 kg。');
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'session', saved: '1' } });
  assert.equal(sql.prepare("SELECT note FROM workouts WHERE id = 'session' AND endedAt IS NOT NULL").get().note, '保留末组');
  await page.unmount();
  await page.showHistory('session');
  assert.deepEqual(page.visible().filter(text => /^(W · |第 |\d+ kg ×)/.test(text)),
    ['W · 热身第 1 组', '30 kg × 5 次', '第 1 组', '60 kg × 7 次']);
  assert.equal(page.controls.get('容量 · kg × 次').value, '420');
  await page.editHistory('session');
  await page.change('杠铃卧推第 1 组次数', '8');
  await page.tap('保存修改');
  assert.deepEqual(rows(), [warm, { ...last, reps: 8 }]);
  await page.unmount();
  await page.showHistory('session');
  assert.equal(page.controls.get('容量 · kg × 次').value, '480');
});

for (const edit of ['blur', 'delete']) {
  test(`a late ${edit} cannot change a restored same-name workout that reuses the set ID`, async t => {
    const store = await fixture(t);
    const page = await mount(t, store.db);
    const { actions } = page.state;
    const incoming = await actions.exportBackupData();
    Object.assign(incoming.tables.workouts[0], { id: 'next', note: '新草稿' });
    Object.assign(incoming.tables.workout_sets[0], { workoutId: 'next', weight: 40, reps: 12 });
    const parsed = library('backup').parseBackup(JSON.stringify(incoming));
    if (edit === 'blur') {
      await page.change(weight, '85');
      // A successful reload after rejecting the stale write could mask an incorrect optimistic value.
      t.mock.method(store.db, 'getFirstAsync', async () => { throw Error('合成重读失败'); }, { times: 1 });
    } else {
      await React.act(async () => { page.controls.get('第 1 组，更多操作').onLongPress(); });
    }
    await React.act(async () => {
      const restore = actions.restoreBackup(parsed, 'replace');
      if (edit === 'blur') page.controls.get(weight).onBlur();
      else page.alerts[0].buttons.find(button => button.text === '删除').onPress();
      await restore;
    });
    assert.equal(page.state.active.workout.id, 'next');
    assert.deepEqual(store.read(), { weight: 40, reps: 12, completed: 1, endedAt: null, note: '新草稿' });
    assert.deepEqual([store.read().weight, page.state.active.sets[0].weight, page.controls.get(weight).value], [40, 40, '40']);
    await page.finish();
    assert.deepEqual(page.state.history.sets.map(s => [s.id, s.workoutId, s.weight, s.reps]), [['press', 'next', 40, 12]]);
    await React.act(async () => { await actions.undoLastImport(); });
    assert.equal(page.state.active.workout.id, 'session');
    assert.deepEqual(store.read(), original);
  });
}

test('a failed active read after finish cannot leave a stale editor that loses the next note', async t => {
  const { db, sql, read, attempts } = await fixture(t);
  sql.exec("UPDATE workout_sets SET exerciseId = 'plank', unit = 'seconds', weight = 0, reps = 30");
  const page = await mount(t, db);
  await page.tap('添加一组');
  await page.change('第 2 组秒数', '45');
  await page.tap('完成第 2 组');
  await page.change('训练笔记', 'A');

  // The finish transaction has its own connection. Fail only the first read on the main one.
  let denied = false;
  failReads(sql, 'workouts', () => {
    if (denied) return false;
    denied = true;
    return true;
  });
  await page.finish();
  failReads(sql, null);
  assert.ok(denied);
  const saved = read();
  assert.ok(saved.endedAt);
  assert.equal(saved.note, 'A');
  assert.deepEqual(page.alerts.map(a => a.title), ['结束训练']);
  assert.equal(page.state.active.workout, null);
  assert.equal(page.controls.has('训练笔记'), false);
  assert.deepEqual(page.routes, [{ pathname: '/history/[id]', params: { id: 'session', saved: '1' } }]);
  assert.deepEqual(page.state.history.workouts.map(w => w.note), ['A']);

  await page.editHistory('session');
  await page.change('训练笔记', 'B');
  await page.tap('保存修改');
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'session' } });
  await page.unmount();
  sql.close();
  sql.open();
  await page.showWorkout();
  assert.equal(attempts.finish, 1);
  assert.deepEqual(read(), { ...saved, note: 'B' });
  assert.deepEqual(page.state.history.workouts.map(w => [w.id, w.note]), [['session', 'B']]);
  assert.deepEqual(page.state.history.sets.map(s => [s.reps, s.completed]), [[30, 1], [45, 1]]);
});

test('finish saves the note delivered one microtask after confirmation', async t => {
  const { db, sql, read, attempts } = await fixture(t);
  const page = await mount(t, db);
  await page.change('训练笔记', '末组wen');
  await page.tap('结束训练');
  const confirm = page.alerts.at(-1).buttons.find(b => b.text === '完成');
  const final = '末组稳定';
  await React.act(async () => {
    const done = confirm.onPress();
    await Promise.resolve();
    const input = page.controls.get('训练笔记');
    assert.equal(input.editable, true);
    input.onChangeText(final);
    input.onBlur();
    await done;
  });

  const saved = read();
  assert.ok(saved.endedAt);
  assert.equal(attempts.finish, 1);
  assert.equal(saved.note, final);
  assert.deepEqual(page.routes, [{ pathname: '/history/[id]', params: { id: 'session', saved: '1' } }]);
  const backup = JSON.parse(JSON.stringify(await page.state.actions.exportBackupData()));
  assert.deepEqual(backup.tables.workouts.map(w => [w.id, w.note]), [['session', final]]);
  await page.unmount();
  sql.close();
  sql.open();
  await page.showHistory('session');
  assert.ok(page.visible().includes(final));
});

test('finish includes a pending note change while the SQL result is still in flight', async t => {
  const { db, sql, read, attempts } = await fixture(t);
  const page = await mount(t, db, 'web');
  await page.change('训练笔记', '末组wen');
  const { onChangeText, onBlur } = page.controls.get('训练笔记');
  const release = Promise.withResolvers();
  const run = db.runAsync;
  t.mock.method(db, 'runAsync', async (...args) => {
    const written = await run(...args);
    await release.promise;
    return written;
  }, { times: 1 });
  await page.finish();
  const final = '末组稳定\n下次加重';
  const { endedAt } = sql.prepare("SELECT endedAt FROM workouts WHERE id = 'session'").get();
  try {
    // Only the writing connection sees the finish. Deliver the callback captured before lock.
    assert.ok(endedAt);
    assert.deepEqual(read(), original);
    assert.equal(page.controls.get('训练笔记').editable, false);
    await React.act(async () => { onChangeText('  ' + final + '  '); onBlur(); });
  } finally { await React.act(async () => { release.resolve(); }); }
  assert.equal(attempts.finish, 1);
  assert.deepEqual(read(), { ...original, endedAt, note: final });
  assert.deepEqual(page.state.history.workouts.map(w => w.note), [final]);
  assert.equal(page.routes.at(-1)?.params.saved, '1');
});

test('finish locks the note during reload and never acknowledges a late input as saved', async t => {
  const { db, read, attempts } = await fixture(t);
  const page = await mount(t, db);
  await page.change('训练笔记', '末组稳定');
  const { onChangeText } = page.controls.get('训练笔记');
  const reload = Promise.withResolvers();
  const select = db.getFirstAsync;
  t.mock.method(db, 'getFirstAsync', async (...args) => {
    await reload.promise;
    return select(...args);
  }, { times: 1 });
  await page.finish();
  const saved = read();
  assert.ok(saved.endedAt);
  assert.equal(saved.note, '末组稳定');
  const waiting = page.controls.get('训练笔记');

  // A change sent before the input was locked can still reach the handler after COMMIT.
  const extra = '末组稳定，下次加 2 kg';
  await React.act(async () => { onChangeText(extra); });
  await page.blur('训练笔记');
  await React.act(async () => { reload.resolve(); });
  assert.deepEqual(read(), saved);
  assert.deepEqual(page.routes, []);
  assert.match(page.alerts.at(-1).message, /笔记未保存/);
  assert.equal(waiting.editable, false);

  await page.editHistory('session');
  await page.change('训练笔记', extra);
  await page.tap('保存修改');
  assert.deepEqual(read(), { ...saved, note: extra });
  assert.equal(attempts.finish, 1);
});

test('a weight-only history save queued behind a post-finish note keeps the committed text', async t => {
  const { db, read } = await fixture(t);
  const page = await mount(t, db);
  await page.finish();
  const saved = read();
  assert.ok(saved.endedAt);
  const focus = await page.editHistory('session');
  const note = original.note + '\n末组放慢';
  await page.change('训练笔记', note);
  const receipt = Promise.withResolvers();
  const commit = db.withExclusiveTransactionAsync;
  t.mock.method(db, 'withExclusiveTransactionAsync', async task => {
    await commit(task);
    await receipt.promise;
  }, { times: 1 });
  try {
    await page.tap('保存修改');
    assert.deepEqual(read(), { ...saved, note });
    // The second editor still sees the pre-commit snapshot in the provider.
    await focus(false);
    await page.editHistory('session');
    assert.equal(page.controls.get('训练笔记').value, original.note);
    await page.change('杠铃卧推第 1 组重量，kg', '65');
    await page.tap('保存修改');
    assert.equal(page.controls.get('正在保存…').disabled, true);
  } finally { await React.act(async () => { receipt.resolve(); }); }

  assert.equal(page.routes.at(-1), 'back');
  assert.deepEqual(read(), { ...saved, weight: 65, note });
  await page.showHistory('session');
  assert.ok(page.visible().includes(note));
});

test('a late workout blur during history repair cannot displace the next pending note on resume', async t => {
  const { db, sql, read } = await fixture(t);
  const page = await mount(t, db);
  const lateBlur = page.controls.get('训练笔记').onBlur;
  await page.finish();
  const first = read();
  await page.showHistory('session');
  await page.tap('再练一次');
  await page.showWorkout();
  await page.tap('完成第 1 组');
  const second = page.state.active.workout.id;
  const note = '乙末组保留';
  await page.change('训练笔记', note);
  const receipt = Promise.withResolvers();
  const run = db.runAsync;
  t.mock.method(db, 'runAsync', async (...args) => {
    const result = await run(...args);
    await receipt.promise;
    return result;
  }, { times: 1 });
  const check = new DatabaseSync(sql.location(), { readOnly: true });
  t.after(() => check.close());
  const next = () => check.prepare('SELECT note, endedAt FROM workouts WHERE id = ?').get(second);
  try {
    await page.blur('训练笔记');
    assert.deepEqual({ ...next() }, { note, endedAt: null });
    await page.tap('返回');
    const focus = await page.editHistory('session');
    await page.change('训练笔记', '甲补记');
    await page.tap('保存修改');
    await focus(false);
    await page.showPlanScreen('app/(tabs)/index.tsx');
    await React.act(async () => { lateBlur(); });
    await page.tap('继续训练');
    await page.showWorkout();
  } finally { await React.act(async () => { receipt.resolve(); }); }

  const resumed = page.controls.get('训练笔记').value;
  await page.finish();
  const detail = page.routes.at(-1).params;
  assert.deepEqual(detail, { id: second, saved: '1' });
  await page.showHistory(detail);
  assert.ok(page.visible().some(text => text.startsWith('已保存')));
  assert.deepEqual(read(), { ...first, note: '甲补记' });
  assert.ok(next().endedAt);
  assert.deepEqual([resumed, next().note, page.visible().includes(note)], [note, note, true]);
});

test('two failed draft reads still warn about a late note when history refreshed', async t => {
  const { db, sql, read, attempts } = await fixture(t);
  const page = await mount(t, db);
  const { onChangeText } = page.controls.get('训练笔记');
  const extra = original.note + '\n下次换宽把 🟦';
  const writes = t.mock.method(db, 'runAsync');
  const retry = Promise.withResolvers();
  let reads = 0;
  t.mock.method(db, 'getFirstAsync', async () => {
    if (++reads === 2) await retry.promise;
    throw Error('合成草稿回读失败');
  }, { times: 2 });

  await page.finish();
  assert.equal(reads, 2);
  const saved = read();
  assert.ok(saved.endedAt);
  assert.equal(saved.note, original.note);
  await React.act(async () => { onChangeText(extra); });
  await page.blur('训练笔记');
  await React.act(async () => { retry.resolve(); });
  const blur = writes.mock.calls.at(-1);
  assert.deepEqual(blur.arguments.slice(1), [extra, 'session']);
  assert.equal((await blur.result).changes, 0);
  assert.equal(page.state.active.workout, null);
  assert.deepEqual(page.state.history.workouts.map(w => w.note), [saved.note]);
  assert.deepEqual(page.routes, []);
  assert.deepEqual(read(), saved);
  const notice = page.alerts.at(-1);
  assert.equal(notice.title, '训练已结束');
  assert.match(notice.message, /刷新失败/);
  assert.match(notice.message, /笔记未保存.*历史记录/);

  await page.editHistory('session');
  await page.change('训练笔记', extra);
  await page.tap('保存修改');
  await page.unmount();
  sql.close();
  sql.open();
  assert.deepEqual(read(), { ...saved, note: extra });
  assert.equal(attempts.finish, 1);
});

test('persistent read failure after finish retires the committed draft and reports a refresh error', async t => {
  const { db, sql, read } = await fixture(t);
  const page = await mount(t, db);
  await page.change('训练笔记', '已提交的笔记');
  failReads(sql, 'workouts');
  await page.finish();
  const saved = read();
  assert.ok(saved.endedAt);
  assert.equal(saved.note, '已提交的笔记');
  assert.equal(page.state.active.workout, null);
  assert.deepEqual(page.routes, []);
  assert.equal(page.alerts.at(-1).title, '训练已结束');
  assert.match(page.alerts.at(-1).message, /刷新失败/);
  assert.doesNotMatch(page.alerts.at(-1).message, /笔记未保存/);
});

function failFinishClose(t, db, rollback = false) {
  const transaction = db.withExclusiveTransactionAsync;
  t.mock.method(db, 'withExclusiveTransactionAsync', task => transaction(async tx => {
    const close = tx.closeAsync;
    tx.closeAsync = async () => {
      await close();
      throw Error('合成回执丢失');
    };
    await task(tx);
    if (rollback) throw Error('合成提交前中断');
  }), { times: 1 });
}

for (const rollback of [false, true]) {
  test(`finish close failure after ${rollback ? 'ROLLBACK' : 'COMMIT'}: retry preserves the new note and counts the set once`, async t => {
    const { db, read, attempts } = await fixture(t);
    const page = await mount(t, db);
    const { actions } = page.state;
    await React.act(async () => { await actions.setDeviceSettings({ healthSync: true }); });
    const note = '末组稳定\n下次加重';
    await page.change('训练笔记', '  ' + note + '  ');
    assert.deepEqual(read(), original);
    failFinishClose(t, db, rollback);
    await page.finish();
    const first = read();
    if (rollback) {
      assert.deepEqual(first, original);
      assert.equal(page.alerts.at(-1).title, '保存训练失败');
      assert.equal(page.alerts.at(-1).message, '合成回执丢失');
      assert.equal(page.controls.get('训练笔记').value.trim(), note);
      assert.deepEqual(page.routes, []);
      assert.deepEqual(page.state.history.workouts, []);
      assert.deepEqual(page.synced, []);
      await page.finish();
    } else {
      assert.ok(first.endedAt);
      assert.deepEqual(first, { ...original, endedAt: first.endedAt, note });
      assert.deepEqual(page.alerts.map(a => a.title), ['结束训练']);
      assert.equal(page.state.active.workout, null);
      assert.equal(page.synced.length, 1);
      // The screen has retired. Replay a second finish request for the same ID.
      await React.act(async () => {
        const retry = await actions.finishWorkout('session', '重按后补记');
        assert.equal(retry.savedNote, note);
      });
      assert.deepEqual(read(), first);
    }
    const saved = read();
    assert.ok(saved.endedAt);
    assert.deepEqual(saved, { ...original, endedAt: saved.endedAt, note });
    assert.equal(attempts.finish, rollback ? 2 : 1);
    assert.deepEqual(page.routes, [{ pathname: '/history/[id]', params: { id: 'session', saved: '1' } }]);
    assert.deepEqual(page.state.history.workouts.map(w => [w.id, w.endedAt, w.note]), [['session', saved.endedAt, note]]);
    assert.deepEqual(page.state.history.sets.map(s => s.id), ['press']);
    assert.deepEqual(page.synced.map(w => [w.completedSets, w.volumeKg]), [[1, 300]]);
  });
}

test('finish with a lost receipt and an unfinished WAL read keeps the amended note through retry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql, read, attempts } = await fixture(t);
  sql.exec(`
    INSERT INTO exercises VALUES ('kb', '壶铃硬拉', '全身', '壶铃', 1);
    UPDATE workout_sets SET exerciseId = 'kb', weight = 22.5, reps = 8 WHERE id = 'press';
  `);
  const page = await mount(t, db);
  await page.change('训练笔记', '末组稳定');
  const { onChangeText } = page.controls.get('训练笔记');
  const note = '末组稳定\n顶端停 2 秒 ✓';
  const transaction = db.withExclusiveTransactionAsync;
  t.mock.method(db, 'withExclusiveTransactionAsync', task => transaction(tx => {
    const write = tx.runAsync;
    t.mock.method(tx, 'runAsync', async (...args) => {
      const result = await write(...args);
      onChangeText(note);
      return result;
    }, { times: 1 });
    return task(tx);
  }), { times: 1 });
  failFinishClose(t, db);

  // Pause the library reload between SQLite's first row and the rest of the result.
  const release = Promise.withResolvers();
  t.mock.method(db, 'getAllAsync', async (query, ...args) => {
    const cursor = sql.prepare(query).iterate(...args);
    const first = cursor.next();
    await release.promise;
    return [first.value, ...cursor];
  }, { times: 1 });
  const reload = page.state.actions.setWeeklyGoal(3);
  const main = () => sql.prepare("SELECT endedAt, note FROM workouts WHERE id = 'session'").get();
  try {
    await page.finish();
    const saved = read();
    assert.ok(saved.endedAt);
    assert.deepEqual(saved, { weight: 22.5, reps: 8, completed: 1, endedAt: saved.endedAt, note });
    assert.deepEqual({ ...main() }, { endedAt: null, note: original.note });
    assert.equal(page.alerts.at(-1).title, '暂时无法确认是否已保存，请重试结束训练');
    assert.equal(page.controls.get('训练笔记').value, note);
    assert.deepEqual(page.routes, []);
  } finally {
    await React.act(async () => { release.resolve(); await reload; });
  }
  const { endedAt } = read();
  assert.deepEqual({ ...main() }, { endedAt, note });
  t.mock.timers.tick(1000);
  await page.finish();
  assert.equal(attempts.finish, 1);
  assert.deepEqual(page.state.history.workouts.map(w => [w.id, w.endedAt, w.note]), [['session', endedAt, note]]);
  assert.equal(page.state.active.workout, null);
  assert.deepEqual(page.routes, [{ pathname: '/history/[id]', params: { id: 'session', saved: '1' } }]);

  await page.showHistory('session');
  t.mock.timers.setTime(start - 1);
  await page.tap('再练一次');
  await page.showWorkout();
  const { workout, sets: [copy] } = page.state.active;
  assert.equal(workout.startedAt, endedAt);
  assert.ok(page.controls.has('把壶铃硬拉未完成的正式组设为 27.5 kg'));
  const values = () => ({ ...sql.prepare('SELECT weight, reps FROM workout_sets WHERE id = ?').get(copy.id) });
  await page.change(weight, '10');
  await page.blur(weight);
  await page.change(reps, '2');
  await page.blur(reps);
  assert.deepEqual(values(), { weight: 10, reps: 2 });
  await page.tap('第 1 组沿用上次第 1 组，22.5 kg × 8 次');
  assert.deepEqual(values(), { weight: 22.5, reps: 8 });
});

// A lost receipt leaves the editor open only when the main connection also cannot verify it.
async function finishWithoutReceipt(t, page, { db, sql }, rollback = false) {
  failFinishClose(t, db, rollback);
  failReads(sql, 'workouts');
  try { await page.finish(); } finally { failReads(sql, null); }
  assert.equal(page.alerts.at(-1).title, '暂时无法确认是否已保存，请重试结束训练');
}

for (const rollback of [false, true]) {
  test(`unconfirmed finish after ${rollback ? 'ROLLBACK' : 'COMMIT'}: resume and repeat keep the note and count only saved sets`, async t => {
    const store = await fixture(t);
    const { db, sql, read } = store;
    sql.exec(`
      INSERT INTO workouts VALUES ('prior', NULL, '上次训练', '2026-01-01T00:00:00Z', '2026-01-01T00:10:00Z', '上次');
      INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed) VALUES
        ('prior-set', 'prior', 'barbell_bench', 0, 1, 55, 4, 1),
        ('second', 'session', 'barbell_bench', 0, 2, 65, 6, 0);
    `);
    const page = await mount(t, db);
    await page.change('训练笔记', '首组稳定');
    await finishWithoutReceipt(t, page, store, rollback);
    const first = read();
    assert.deepEqual([!!first.endedAt, first.note], rollback ? [false, original.note] : [true, '首组稳定']);

    const blur = t.mock.method(db, 'runAsync', { times: 1 });
    await page.change('训练笔记', '末组加重');
    await page.blur('训练笔记');
    assert.equal((await blur.mock.calls[0].result).changes, rollback ? 1 : 0);
    await page.tap('完成第 2 组');
    await page.tap('返回');
    await page.showPlanScreen('app/(tabs)/index.tsx');
    const count = rollback ? 2 : 1;
    const volume = rollback ? 690 : 300;
    assert.ok(page.visible().includes(`${count}/2 组`));
    await page.tap('继续训练');
    await page.showWorkout();
    assert.equal(page.controls.get('完成第 2 组').accessibilityState.checked, rollback);
    assert.equal(page.controls.get('训练容量').value, String(volume));

    await page.tap('返回');
    await page.showHistory('prior');
    const before = page.alerts.length;
    await page.tap('再练一次');
    const prompt = page.alerts[before];
    assert.equal(page.state.active.workout.id, 'session');
    if (!rollback) assert.match(prompt.message, /笔记未保存/);
    await React.act(async () => { prompt.buttons.find(b => b.text === '继续当前训练').onPress(); });
    await page.showWorkout();
    assert.equal(page.controls.get('训练笔记').value, '末组加重');
    const confirm = page.alerts.length;
    await page.finish();
    assert.equal(page.alerts[confirm].message, `已完成 ${count} 组，训练容量 ${volume} kg。`);
    if (rollback) assert.equal(page.routes.at(-1).params.saved, '1');
    else assert.match(page.alerts.at(-1).message, /笔记未保存.*历史记录/);

    const check = new DatabaseSync(sql.location(), { readOnly: true });
    try {
      assert.equal(check.prepare('SELECT COUNT(*) n FROM workouts WHERE endedAt IS NULL').get().n, 0);
      const saved = check.prepare("SELECT endedAt, note FROM workouts WHERE id = 'session'").get();
      assert.ok(saved.endedAt);
      if (!rollback) assert.equal(saved.endedAt, first.endedAt);
      assert.equal(saved.note, rollback ? '末组加重' : '首组稳定');
      const sets = check.prepare("SELECT * FROM workout_sets WHERE workoutId = 'session' ORDER BY setNumber").all();
      assert.deepEqual(sets.map(s => s.completed), [1, rollback ? 1 : 0]);
      assert.equal(library('types').volumeOf(sets), volume);
    } finally { check.close(); }
  });
}

for (const olderDraft of [false, true]) {
  const order = olderDraft ? 'blur before checking with an older draft' : 'checking before blur';
  test(`unconfirmed finish: ${order} keeps the unsaved note on the original workout`, async t => {
    const { db, sql, read } = await fixture(t);
    sql.exec(`
      UPDATE workout_sets SET weight = 32.5, reps = 8 WHERE id = 'press';
      INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed)
        VALUES ('second', 'session', 'barbell_bench', 0, 2, 37.5, 4, 0);
    `);
    if (olderDraft) sql.exec("INSERT INTO workouts VALUES ('older', NULL, '旧训练', '2026-01-01T00:00:00Z', NULL, '旧笔记')");
    const page = await mount(t, db);
    await page.change('训练笔记', '首组停顿');
    await finishWithoutReceipt(t, page, { db, sql });
    const saved = read();
    assert.ok(saved.endedAt);
    assert.equal(saved.note, '首组停顿');

    const extra = '第二组改窄握';
    await page.change('训练笔记', extra);
    const blur = t.mock.method(db, 'runAsync', { times: 1 });
    if (olderDraft) await page.blur('训练笔记');
    await React.act(async () => {
      page.controls.get('完成第 2 组').onPress();
      if (!olderDraft) page.controls.get('训练笔记').onBlur();
    });
    assert.deepEqual(blur.mock.calls[0].arguments.slice(1), [extra, 'session']);
    assert.equal((await blur.mock.calls[0].result).changes, 0);
    assert.deepEqual(read(), saved);
    assert.equal(page.state.active.workout?.id, 'session');
    await page.tap('返回');
    await page.showPlanScreen('app/(tabs)/index.tsx');
    await page.tap('继续训练');
    await page.showWorkout();
    assert.equal(page.controls.get('完成组').value, '1/2');
    assert.equal(page.controls.get('训练容量').value, '260');
    assert.match(page.controls.get('alert').children, /笔记未保存.*复制/);
    const resumed = page.controls.get('训练笔记').value;
    assert.equal(resumed, extra);
    await page.finish();
    assert.match(page.alerts.at(-1).message, /笔记未保存.*历史记录/);
    assert.deepEqual(read(), saved);
    if (olderDraft) assert.equal(page.state.active.workout.note, '旧笔记');
    await page.editHistory('session');
    await page.change('训练笔记', resumed);
    await page.tap('保存修改');
    assert.deepEqual(read(), { ...saved, note: extra });
  });
}

test('two failed draft reads and unavailable history on retry compare against the original commit', async t => {
  const { db, sql, read, attempts } = await fixture(t);
  const page = await mount(t, db);
  await finishWithoutReceipt(t, page, { db, sql });
  const saved = read();
  assert.ok(saved.endedAt);
  await page.change('训练笔记', '回执丢失后追加');
  await page.blur('训练笔记');
  failReads(sql, 'workouts');
  await page.finish();
  assert.deepEqual(read(), saved);
  assert.equal(attempts.finish, 1);
  assert.deepEqual(page.routes, []);
  assert.equal(page.state.active.workout, null);
  assert.deepEqual(page.state.history.workouts, []);
  assert.match(page.alerts.at(-1).message, /刷新失败/);
  assert.match(page.alerts.at(-1).message, /笔记未保存.*历史记录/);
});

test('a changed note on retry after a lost finish receipt is never acknowledged as saved', async t => {
  const store = await fixture(t);
  const page = await mount(t, store.db);
  await page.change('训练笔记', 'A');
  await finishWithoutReceipt(t, page, store);
  const saved = store.read();
  assert.ok(saved.endedAt);
  assert.equal(saved.note, 'A');

  await page.change('训练笔记', 'B');
  await page.blur('训练笔记');
  await page.finish();
  assert.deepEqual(store.read(), saved);
  assert.equal(store.attempts.finish, 1);
  assert.deepEqual(page.routes, []);
  assert.match(page.alerts.at(-1).message, /笔记未保存/);
  assert.equal(page.state.active.workout, null);
});

test('a zero-row note blur after a lost finish receipt survives a rejected warmup and home resume until explicit history repair', async t => {
  const { db, sql, read, attempts } = await fixture(t);
  const page = await mount(t, db);
  const writes = t.mock.method(db, 'runAsync');
  async function blurNote(text) {
    await page.change('训练笔记', text);
    await page.blur('训练笔记');
    const call = writes.mock.calls.at(-1);
    assert.deepEqual(call.arguments.slice(1), [text, 'session']);
    return (await call.result).changes;
  }
  assert.equal(await blurNote('A'), 1);
  await finishWithoutReceipt(t, page, { db, sql });
  assert.equal(page.alerts.at(-1).message, '合成回执丢失');
  const saved = read();
  assert.ok(saved.endedAt);
  assert.equal(saved.note, 'A');

  const extra = 'B-左肩不适';
  assert.equal(await blurNote(extra), 0);
  assert.deepEqual(read(), saved);
  const warning = page.controls.get('alert')?.children;
  const add = t.mock.method(page.state.actions, 'addSet');
  assert.equal(page.controls.get('热身组').disabled, false);
  await page.tap('热身组');
  await assert.rejects(add.mock.calls[0].result, /只能在进行中的训练里添加组数/);
  assert.equal(page.controls.get('训练笔记')?.value, extra);
  assert.equal(page.controls.get('alert')?.children, warning);
  await page.tap('返回');
  await page.showPlanScreen('app/(tabs)/index.tsx');
  await page.tap('继续训练');
  assert.deepEqual(page.routes, ['back', '/workout']);
  await page.showWorkout();
  const resumed = page.controls.get('训练笔记').value;
  const resumedWarning = page.controls.get('alert')?.children;
  await page.finish();
  assert.deepEqual(page.routes, ['back', '/workout']);
  assert.equal(resumed, extra);
  assert.match(warning, /笔记未保存.*复制/);
  assert.equal(resumedWarning, warning);
  assert.equal(attempts.finish, 1);
  assert.equal(page.state.active.workout, null);
  assert.deepEqual(page.state.history.sets.map(s => s.id), ['press']);
  assert.deepEqual(read(), saved);
  const exported = async () => (await page.state.actions.exportBackupData()).tables.workouts.map(w => w.note);
  assert.deepEqual(await exported(), ['A']);

  const notice = page.alerts.at(-1);
  assert.match(notice.message, /笔记未保存.*历史记录/);
  await React.act(async () => { notice.buttons.find(b => b.text === '查看记录').onPress(); });
  const detail = page.routes.at(-1);
  assert.deepEqual(detail, { pathname: '/history/[id]', params: { id: 'session' } });
  await page.showHistory(detail.params);
  assert.ok(page.visible().includes('A'));
  assert.ok(!page.visible().some(text => text.startsWith('已保存')));
  await page.editHistory('session');
  assert.equal(page.controls.get('训练笔记').value, 'A');
  await page.change('训练笔记', resumed);
  await page.tap('保存修改');
  assert.deepEqual(read(), { ...saved, note: extra });
  assert.deepEqual(await exported(), [extra]);
});

test('retrying on screen after a lost finish receipt opens the saved workout without rewriting it', async t => {
  const store = await fixture(t);
  const page = await mount(t, store.db);
  await page.change('训练笔记', '结束前新增');
  await finishWithoutReceipt(t, page, store);
  assert.equal(page.alerts.at(-1).message, '合成回执丢失');
  assert.deepEqual(page.routes, []);
  const saved = store.read();
  assert.ok(saved.endedAt);
  assert.equal(saved.note, '结束前新增');
  await page.finish();
  assert.deepEqual(page.routes, [{ pathname: '/history/[id]', params: { id: 'session', saved: '1' } }]);
  assert.deepEqual(store.read(), saved);
  assert.equal(store.attempts.finish, 1);
});

test('plan resume after a lost finish receipt retries the displayed session without starting another', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql, attempts } = await temporaryStore(t);
  const page = await mount(t, db);
  const { state, controls } = page;
  await React.act(async () => {
    const plan = await state.actions.savePlan('合成卧推', '', [{ ...bench, sets: 3 }]);
    await state.actions.setPlanFavorite(plan, true);
    await state.actions.schedulePlan(day, plan);
    await state.actions.startWorkout(plan);
  });
  await page.tap('完成第 1 组');
  await page.change('第 2 组重量，千克', '65');
  await page.change('第 2 组次数', '6');
  await page.tap('完成第 2 组');
  const { workout, sets } = state.active;
  const { id } = workout;
  const { workoutExport, trainingCsv } = library('workout-csv');
  const report = () => workoutExport(state.history.workouts, state.history.sets, state.library.exercises, day, day, false);
  const review = () => library('training-review').trainingReview(state.history.workouts, state.history.sets, new Date(), 'recent');
  const summary = () => ['完成组', '训练容量'].map(label => controls.get(label).value);

  // Cancel at the confirmation, then reopen the file and resume the actual draft.
  await page.tap('结束训练');
  const prompt = page.alerts.at(-1);
  assert.equal(prompt.message, '已完成 2 组，训练容量 870 kg。');
  const cancel = prompt.buttons.find(button => button.style === 'cancel');
  assert.equal(cancel.text, '继续训练');
  await React.act(async () => { cancel.onPress?.(); });
  await page.unmount();
  sql.close();
  sql.open();
  await page.showPlanScreen('app/(tabs)/plans.tsx');
  assert.equal(attempts.finish, 0);
  assert.deepEqual(state.active.workout, workout);
  assert.deepEqual(rowsById(state.active.sets), rowsById(sets));
  assert.deepEqual(state.history, { workouts: [], sets: [] });
  assert.equal(review(), null);
  assert.deepEqual(report().rows, []);
  await page.tap('继续训练');
  await page.showWorkout();
  assert.deepEqual(summary(), ['2/3', '870']);

  t.mock.timers.tick(60_000);
  await finishWithoutReceipt(t, page, { db, sql });
  assert.equal(page.alerts.at(-1).message, '合成回执丢失');
  const saved = { ...workout, endedAt: new Date().toISOString() };
  const stored = () => sql.prepare('SELECT * FROM workouts').all().map(w => ({ ...w }));
  assert.deepEqual(stored(), [saved]);
  t.mock.timers.tick(60_000);

  // The provider still offers Continue, but SQLite no longer has an active row.
  for (const [screen, label] of [
    ['app/(tabs)/plans.tsx', '继续训练'],
    ['app/(tabs)/index.tsx', '常用计划，继续「合成卧推」训练'],
    ['app/training-schedule.tsx', '继续合成卧推'],
  ]) {
    await page.showPlanScreen(screen);
    const before = page.routes.length;
    await page.tap(label);
    assert.deepEqual(page.routes.slice(before), ['/workout']);
    await page.showWorkout();
    assert.deepEqual([summary(), stored().map(w => w.endedAt)], [['2/3', '870'], [saved.endedAt]], screen);
    assert.equal(state.active.workout.id, id);
  }
  await page.finish();
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id, saved: '1' } });
  assert.equal(attempts.finish, 1);
  assert.equal(state.active.workout, null);
  assert.deepEqual(stored(), [saved]);
  assert.deepEqual(state.history.workouts.map(w => ({ ...w })), [saved]);
  assert.deepEqual(rowsById(state.history.sets), rowsById(sets));
  await page.showHistory(page.routes.at(-1).params);
  assert.deepEqual(['完成组数', '容量 · kg × 次'].map(label => controls.get(label).value), ['2', '870']);
  const today = review().weeks.at(-1).days.at(-1);
  assert.deepEqual([today.date, today.sessions, today.sets, today.entries.map(w => w.id)], [day, 1, 2, [id]]);
  const { tables } = await state.actions.exportBackupData();
  assert.deepEqual(rowsById(tables.workouts), [saved]);
  assert.deepEqual(rowsById(tables.workout_sets), rowsById(sets));
  assert.deepEqual(trainingCsv(report().rows).trimEnd().split('\r\n').slice(1), [
    '1,"2026-01-05","10:00","合成卧推","杠铃卧推",1,"正式组",60,8,"",""',
    '1,"2026-01-05","10:00","合成卧推","杠铃卧推",2,"正式组",65,6,"",""',
  ]);
});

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
    const note = page.controls.get('训练笔记');
    note.onChangeText('末组稳定，下次加 2 kg');
    note.onBlur();
    page.controls.get('结束训练').onPress();
  });
  await React.act(async () => { page.alerts[0].buttons.find(button => button.text === '完成').onPress(); });
  assert.deepEqual(store.read(), original);
  assert.deepEqual(page.routes, []);
  await release();
  assert.ok(store.read().endedAt);
  assert.equal(store.read().note, '末组稳定，下次加 2 kg');
  assert.match(page.alerts[0].message, /2 组，训练容量 725 kg/);
  assert.deepEqual(store.sql.prepare('SELECT weight, reps FROM workout_sets ORDER BY setNumber').all()
    .map(set => [set.weight, set.reps]), [[65, 5], [50, 8]]);
  assert.deepEqual(store.attempts, { edit: 2, finish: 1 });
  assert.equal(page.routes.length, 1);
});

async function finishAndReadVolume(page, id) {
  const metric = label => page.controls.get(label).value;
  const detail = () => [metric('完成组数'), metric('容量 · kg × 次')];
  await page.finish();
  assert.deepEqual(page.routes, [{ pathname: '/history/[id]', params: { id, saved: '1' } }]);
  await page.showHistory(page.routes[0].params);
  assert.ok(page.controls.has('查看训练进度'));
  const saved = detail();
  await page.unmount();
  await page.showHistory(id);
  assert.ok(page.controls.has('再练一次'));
  const reopened = detail();
  await page.showProgress();
  await page.tap('周');
  const week = [metric('训练次数'), metric('完成组数'), metric('训练容量 · kg × 次')];
  const timed = page.visible().find(text => text.startsWith('计时组总时长'));
  await page.showPlanScreen('app/(tabs)/index.tsx');
  const home = [metric('本周训练'), metric('完成组数'), metric('训练容量')];
  return { preview: page.alerts[0].message, saved, reopened, week, timed, home };
}

test('mixed volume counts a single-arm set once and rounds only after summing the session or week', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start + 600000 });
  const { db, sql } = await temporaryStore(t);
  sql.exec(`
    INSERT INTO workouts VALUES
      ('prior', NULL, '周日', '2026-01-04T10:00:00', '2026-01-04T10:10:00', ''),
      ('early', NULL, '周一早训', '2026-01-05T08:00:00', '2026-01-05T08:10:00', ''),
      ('mixed', NULL, '混合训练', '2026-01-05T10:00:00', NULL, '');
    INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed, unit, kind) VALUES
      ('old', 'prior', 'barbell_bench', 0, 1, 80, 5, 1, 'reps', 'working'),
      ('base', 'early', 'barbell_bench', 0, 1, 20, 5, 1, 'reps', 'working'),
      ('body', 'mixed', 'push_up', 0, 1, 0, 13, 1, 'reps', 'working'),
      ('hold', 'mixed', 'plank', 1, 1, 8.5, 45, 1, 'seconds', 'working'),
      ('warm', 'mixed', 'single_arm_row', 2, 1, 5, 10, 1, 'reps', 'warmup'),
      ('row', 'mixed', 'single_arm_row', 2, 2, 7.6, 9, 1, 'reps', 'working'),
      ('skip', 'mixed', 'single_arm_row', 2, 3, 90, 10, 0, 'reps', 'working'),
      ('raise', 'mixed', 'lateral_raise', 3, 1, 2.3, 7, 1, 'reps', 'working');
  `);
  const page = await mount(t, db);
  // In tenths of a kg: 76 × 9 + 23 × 7 = 845. Only Monday's earlier 100 kg × reps joins the week.
  assert.deepEqual(await finishAndReadVolume(page, 'mixed'), {
    preview: '已完成 5 组，训练容量 85 kg。', saved: ['5', '85'], reopened: ['5', '85'],
    week: ['2', '6', '185'], timed: '计时组总时长 · 45 秒', home: ['2', '6', '185'],
  });

  const { workouts, sets } = page.state.history;
  const { sessions } = library('training-progress').buildTrainingProgress(workouts, sets);
  assert.ok(Math.abs(sessions.find(s => s.workout.id === 'mixed').volume - 84.5) < 1e-9);
  const today = new Date();
  const report = library('weekly-muscle-review').buildMuscleReview(sessions, sets, page.state.library.exercises, today, today);
  assert.equal(report.counts.current, 5); // Four working sets here, one earlier on Monday.
  const work = new Map(report.rows.flatMap(row => [...(row.current.sources.get('mixed')?.exercises ?? [])]));
  for (const [id, reps, seconds, volume] of [
    ['push_up', 13, 0, 0], ['plank', 0, 45, 0], ['single_arm_row', 9, 0, 68.4], ['lateral_raise', 7, 0, 16.1],
  ]) {
    const entry = work.get(id);
    assert.deepEqual([entry.sets, entry.reps, entry.seconds], [1, reps, seconds], id);
    if (volume === 0) assert.equal(entry.volume, 0, id);
    else assert.ok(Math.abs(entry.volume - volume) < 1e-9, id);
  }
});

test('reformatting pounds preserves volume but a change within the same display step is saved', async t => {
  const { db, sql, read, attempts } = await fixture(t);
  sql.exec("UPDATE workout_sets SET weight = 2.5 WHERE id = 'press'");
  await database.writePreferences(db, { weightUnit: 'lb' });
  const page = await mount(t, db);
  const pounds = '第 1 组重量，磅';
  assert.equal(page.controls.get(pounds).value, '5.5');
  await page.change(pounds, '5,5');
  await page.blur(pounds);
  assert.equal(read().weight, 2.5);
  assert.equal(attempts.edit, 0);
  assert.equal(library('types').volumeOf(page.state.active.sets), 12.5);

  await page.change(pounds, '5,51');
  await page.finish();
  assert.ok(read().endedAt);
  assert.equal(read().weight, 2.4993);
});

test('zero volume survives a pending bodyweight edit, finish, history reload and weekly totals', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-02T00:10:00Z') });
  const store = await fixture(t);
  store.sql.exec("UPDATE workout_sets SET exerciseId = 'push_up', weight = 5, restSeconds = 0");
  const page = await mount(t, store.db);
  await page.focus(weight);
  await page.change(weight, '0');
  const readings = await finishAndReadVolume(page, 'session');
  assert.equal(store.read().weight, 0);
  const [body] = page.state.history.sets;
  assert.deepEqual([body.weight, body.reps, body.restSeconds, body.completed], [0, 5, 0, 1]);
  assert.deepEqual(readings, {
    preview: '已完成 1 组，训练容量 0 kg。', saved: ['1', '0'], reopened: ['1', '0'],
    week: ['1', '1', '0'], timed: undefined, home: ['1', '1', '0'],
  });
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

for (const { kind, best, source } of [
  { kind: 'working', best: 50, source: 'current' },
  { kind: 'warmup', best: 40, source: 'prior' },
]) {
  test(`replacing an unfinished ${kind} set preserves the prior bench session and links the correct record`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-29T10:10:00') });
    const { db, sql } = await temporaryStore(t);
    sql.exec(`
      INSERT INTO workouts VALUES
        ('prior', NULL, '上期卧推', '2026-01-01T10:00:00', '2026-01-01T10:10:00', ''),
        ('current', NULL, '本期训练', '2026-01-29T10:00:00', NULL, '');
      INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed, rpe) VALUES
        ('bench', 'prior', 'barbell_bench', 0, 1, 40, 8, 1, 7),
        ('row', 'current', 'barbell_row', 0, 1, 100, 12, 0, 9);
    `);
    const page = await mount(t, db);
    const { state } = page;
    const priorSets = () => sql.prepare("SELECT * FROM workout_sets WHERE workoutId = 'prior'").all();
    const original = priorSets();
    const { trainingReview } = library('training-review');
    const review = () => trainingReview(state.history.workouts, state.history.sets, new Date('2026-02-25T12:00:00'), 'recent');
    const { previous } = review();
    assert.deepEqual([previous.from, previous.to, previous.activeDays, previous.sessions, previous.sets],
      ['2026-01-01', '2026-01-28', 1, 1, 1]);

    if (kind === 'warmup') await React.act(async () => { await state.actions.setSetKind('row', kind, 'current'); });
    await page.tap('更换动作');
    const bench = state.library.exercises.find(e => e.id === 'barbell_bench');
    await React.act(async () => { page.controls.get('选择动作').onSelect(bench); });
    await React.act(async () => { page.alerts.at(-1).buttons.find(b => b.text === '更换动作').onPress(); });
    const [replacement] = state.active.sets;
    assert.notEqual(replacement.id, 'row');
    assert.deepEqual(state.active.sets.map(s => [s.exerciseId, s.weight, s.reps, s.unit, s.completed, s.rpe, s.kind]),
      [['barbell_bench', 0, 10, 'reps', 0, null, kind]]);
    assert.deepEqual(priorSets(), original);
    assert.ok(page.controls.has('杠铃卧推的上次组次，1 组 · 末组 40 kg × 8 次'));
    await React.act(async () => {
      await assert.rejects(state.actions.updateSet('row', { completed: 1, weight: 100, reps: 12, rpe: 9 }, 'current'), /找不到这组训练/);
    });
    assert.deepEqual(state.active.sets, [replacement]);

    const working = kind === 'working';
    await page.change(working ? weight : '热身组重量，千克', '50');
    await page.change(working ? reps : '热身组次数', '8');
    await page.tap(working ? '完成第 1 组' : '完成第 W 组');
    await page.finish();
    const { workouts, sets } = state.history;
    assert.deepEqual(sets.filter(s => s.workoutId === 'current').map(s => [s.id, s.weight, s.reps, s.completed, s.rpe]),
      [[replacement.id, 50, 8, 1, null]]);
    assert.deepEqual(priorSets(), original);
    const report = review();
    assert.deepEqual(report.previous, previous);
    assert.deepEqual([report.from, report.to, report.sets], ['2026-01-29', '2026-02-25', working ? 1 : 0]);

    // The progress screen uses all finished sessions. The review windows only count formal work.
    const { byExercise } = library('training-progress').buildTrainingProgress(workouts, sets);
    assert.deepEqual(byExercise.get(bench.id).repRecords.map(r => [r.reps, r.weight, r.workout.id]), [[8, best, source]]);
    await page.showHistory('current');
    assert.deepEqual(page.visible().filter(text => text.includes('原纪录')), working ? ['单组重量新高 · 原纪录 40 kg'] : []);
    await page.showProgress(bench.id);
    const record = [...page.controls.keys()].find(label => label.startsWith('个人纪录，'));
    assert.ok(record?.startsWith(`个人纪录，单组最大重量 ${best} kg，`), record);
    await page.tap(record);
    assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: source } });
  });
}

async function historyFixture(t, platform) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql, hold } = await temporaryStore(t);
  sql.exec(`
    INSERT INTO workouts VALUES
      ('A', NULL, '较早训练', '2026-01-02T10:00Z', '2026-01-02T10:30Z', ''),
      ('B', NULL, '较新训练', '2026-01-03T10:00Z', '2026-01-03T10:30Z', '原笔记');
    INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed) VALUES
      ('p', 'A', 'barbell_bench', 0, 1, 80, 5, 1),
      ('z', 'B', 'barbell_bench', 0, 1, 100, 5, 1),
      ('a', 'B', 'barbell_bench', 0, 2, 60, 5, 1),
      ('b', 'B', 'barbell_bench', 0, 3, 70, 5, 1);
  `);
  const page = await mount(t, db, platform);
  const rows = () => sql.prepare('SELECT * FROM workout_sets ORDER BY workoutId, sortOrder, setNumber, id').all();
  async function reopen(show = () => page.showHistory('B')) {
    await page.unmount();
    sql.close();
    sql.open();
    await database.migrate(db);
    await show();
  }
  return { page, db, sql, rows, reopen, hold };
}

for (const platform of ['web', 'native']) {
  test(`${platform}: correcting invalid seconds after finish saved another exercise keeps both original sets`, async t => {
    const store = await fixture(t);
    store.sql.exec(`
      UPDATE workout_sets SET weight = 65, reps = 4 WHERE id = 'press';
      INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed, unit)
        VALUES ('hold', 'session', 'plank', 1, 1, 0, 30, 1, 'seconds');
    `);
    const page = await mount(t, store.db, platform);
    const seconds = '第 1 组秒数';
    const finish = t.mock.method(page.state.actions, 'finishWorkout');

    function checkStored(duration, endedAt) {
      const check = new DatabaseSync(store.sql.location(), { readOnly: true });
      try {
        assert.deepEqual(check.prepare('SELECT id, endedAt, note FROM workouts').all()
          .map(w => [w.id, w.endedAt, w.note]), [['session', endedAt, original.note]]);
        // Read all children independently: the history join would hide an orphan.
        assert.deepEqual(check.prepare('SELECT * FROM workout_sets ORDER BY sortOrder').all()
          .map(s => [s.id, s.workoutId, s.exerciseId, s.weight, s.reps, s.unit, s.completed]), [
          ['press', 'session', 'barbell_bench', 65, 5, 'reps', 1],
          ['hold', 'session', 'plank', 0, duration, 'seconds', 1],
        ]);
        assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(), []);
      } finally { check.close(); }
    }

    await page.focus(seconds);
    await page.change(seconds, '1.5');
    await page.blur(seconds);
    await page.focus(reps);
    await page.change(reps, '5');
    assert.equal(store.read().reps, 4);
    await page.finish();
    assert.equal(page.alerts.at(-1).title, '训练组未保存');
    assert.match(page.controls.get('alert').children, /整数/);
    assert.equal(page.controls.get(seconds).value, '1.5');
    assert.equal(finish.mock.callCount(), 0);
    assert.deepEqual(page.routes, []);
    assert.deepEqual(page.state.history, { workouts: [], sets: [] });
    checkStored(30, null);

    await page.focus(seconds);
    await page.change(seconds, '45');
    await page.finish();
    assert.deepEqual(page.routes, [{ pathname: '/history/[id]', params: { id: 'session', saved: '1' } }]);
    assert.equal(finish.mock.callCount(), 1);
    const { endedAt } = store.read();
    assert.ok(endedAt);
    checkStored(45, endedAt);
    await page.showHistory(page.routes[0].params);
    assert.equal(page.controls.get('完成组数').value, '2');
    assert.equal(page.controls.get('容量 · kg × 次').value, '325');
    assert.ok(page.visible().includes('1 组 · 45 秒'));

    await React.act(async () => { await page.state.actions.finishWorkout(...finish.mock.calls[0].arguments); });
    assert.deepEqual(store.attempts, { edit: 2, finish: 1 });
    checkStored(45, endedAt);
  });

  test(`${platform}: late saves after finish cannot reopen the workout or change its repeat`, async t => {
    const store = await fixture(t);
    const page = await mount(t, store.db, platform);
    const { actions } = page.state;
    // Keep the original blur handlers alive across a return and resume of the same workout.
    await page.change(reps, '3');
    await page.change('训练笔记', '旧草稿');
    const blurReps = page.controls.get(reps).onBlur;
    const blurNote = page.controls.get('训练笔记').onBlur;
    await page.showPlanScreen('app/(tabs)/plans.tsx');
    await page.showWorkout();
    assert.equal(page.state.actions, actions);
    await page.change(reps, '8');
    await page.blur(reps);
    await page.change('训练笔记', '完成笔记');
    const uncheck = page.controls.get('完成第 1 组').onPress;

    // Delay only the receipt. A separate connection must already see the finished row.
    const method = platform === 'web' ? 'withTransactionAsync' : 'withExclusiveTransactionAsync';
    const commit = store.db[method];
    const receipt = Promise.withResolvers();
    t.mock.method(store.db, method, async task => {
      await commit(task);
      await receipt.promise;
    }, { times: 1 });
    await page.finish();
    const saved = store.read();
    assert.ok(saved.endedAt);
    assert.deepEqual(saved, { ...original, reps: 8, endedAt: saved.endedAt, note: '完成笔记' });
    await page.showPlanScreen('app/(tabs)/plans.tsx');
    assert.equal(page.state.active.workout.id, 'session');

    const update = t.mock.method(actions, 'updateSet');
    const note = t.mock.method(actions, 'updateWorkoutNote');
    await React.act(async () => {
      blurReps();
      const discard = actions.discardWorkout('session');
      receipt.resolve();
      await discard;
    });
    assert.deepEqual(store.read(), saved);
    assert.equal(page.state.active.workout, null);
    await page.showHistory('session');
    await page.tap('再练一次');
    await page.showWorkout();
    const { workout, sets: [copy] } = page.state.active;
    assert.notEqual(workout.id, 'session');
    assert.notEqual(copy.id, 'press');
    assert.deepEqual([workout.endedAt, workout.note, copy.workoutId, copy.reps, copy.completed], [null, '', workout.id, 8, 0]);
    await page.tap('完成第 1 组');

    await React.act(async () => { blurNote(); uncheck(); });
    assert.deepEqual(note.mock.calls.map(c => c.arguments), [['session', '旧草稿']]);
    assert.deepEqual(update.mock.calls.map(c => c.arguments), [
      ['press', { reps: 3 }, 'session'], [copy.id, { completed: 1 }, workout.id], ['press', { completed: 0 }, 'session'],
    ]);
    assert.deepEqual(store.read(), saved);
    assert.deepEqual(store.attempts, { edit: 2, finish: 1 });
    assert.equal(page.state.history.sets[0].completed, 1);
    assert.equal(page.state.active.sets[0].completed, 1);
    await page.unmount();
    await page.showWorkout();
    assert.deepEqual(page.state.history.workouts.map(w => [w.id, w.endedAt, w.note]), [['session', saved.endedAt, saved.note]]);
    assert.deepEqual(page.state.history.sets.map(s => [s.id, s.reps, s.completed]), [['press', 8, 1]]);
    assert.deepEqual(page.state.active.workout, workout);
    assert.deepEqual(page.state.active.sets.map(s => ({ ...s })), [{ ...copy, completed: 1 }]);
  });

  for (const failFirst of [false, true]) {
    test(`${platform}: overlapping set saves finish with the second weight when the first ${failFirst ? 'fails' : 'succeeds'}`, async t => {
      const store = await fixture(t);
      if (failFirst) store.sql.exec(`CREATE TRIGGER fail_first AFTER UPDATE ON workout_sets WHEN NEW.weight = 65
        BEGIN SELECT RAISE(ABORT, '合成第一笔失败'); END`);
      const page = await mount(t, store.db, platform);
      const update = t.mock.method(page.state.actions, 'updateSet');
      const release = store.hold();
      for (const value of ['65', '80']) {
        await page.change(weight, value);
        await page.blur(weight);
      }
      await page.finish();
      assert.deepEqual(store.read(), original);
      await release();
      const outcomes = await Promise.allSettled(update.mock.calls.map(call => call.result));
      assert.deepEqual(outcomes.map(r => r.status), [failFirst ? 'rejected' : 'fulfilled', 'fulfilled']);
      if (failFirst) assert.match(outcomes[0].reason.message, /合成第一笔失败/);
      assert.deepEqual(store.attempts, { edit: 2, finish: 1 });
      const { endedAt, ...saved } = store.read();
      assert.ok(endedAt);
      assert.deepEqual(saved, { weight: 80, reps: 5, completed: 1, note: original.note });
      assert.deepEqual(page.state.history.sets.map(s => [s.id, s.weight]), [['press', 80]]);
      assert.equal(page.routes.length, 1);
    });
  }

  for (const edit of ['checkbox', 'blur before remount']) {
    test(`${platform}: finish during overlapping set saves cannot confirm a failed ${edit}`, async t => {
      const store = await fixture(t);
      store.sql.exec(`
        INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed)
          VALUES ('second', 'session', 'barbell_bench', 0, 2, 50, 3, 0);
        CREATE TRIGGER fail_second AFTER UPDATE ON workout_sets WHEN NEW.weight = 80 OR NEW.id = 'second'
          BEGIN SELECT RAISE(ABORT, '合成第二笔失败'); END;
      `);
      const page = await mount(t, store.db, platform);
      const update = t.mock.method(page.state.actions, 'updateSet');
      const release = store.hold();
      await page.change(weight, '65');
      await page.blur(weight);
      const toggle = edit === 'checkbox';
      async function saveSecond() {
        if (toggle) return page.tap('完成第 2 组');
        await page.change(weight, '80');
        await page.blur(weight);
      }
      await saveSecond();
      if (!toggle) {
        await page.showPlanScreen('app/(tabs)/plans.tsx');
        await page.showWorkout();
      }
      await page.finish();
      assert.match(page.alerts[0].message, toggle ? /2 组，训练容量 475 kg/ : /1 组，训练容量 400 kg/);
      assert.deepEqual(store.read(), original);
      await release();
      const outcomes = await Promise.allSettled(update.mock.calls.map(call => call.result));
      assert.deepEqual(outcomes.map(r => r.status), ['fulfilled', 'rejected']);
      assert.match(outcomes[1].reason.message, /合成第二笔失败/);
      assert.deepEqual(store.read(), { ...original, weight: 65 });
      assert.equal(store.sql.prepare("SELECT completed FROM workout_sets WHERE id = 'second'").get().completed, 0);
      assert.deepEqual(store.attempts, { edit: 2, finish: 0 });
      assert.match(page.alerts.at(-1).message, /训练组与确认时不一致/);
      assert.deepEqual(page.routes, []);
      assert.deepEqual(page.state.history.sets, []);
      assert.deepEqual(page.state.active.sets.map(s => [s.id, s.weight, s.completed]), [['press', 65, 1], ['second', 50, 0]]);
      store.sql.exec('DROP TRIGGER fail_second');
      await saveSecond();
      await page.finish();
      assert.ok(store.read().endedAt);
      assert.deepEqual(page.state.history.sets.map(s => [s.id, s.weight, s.reps, s.completed]),
        [['press', toggle ? 65 : 80, 5, 1], ['second', 50, 3, toggle ? 1 : 0]]);
      assert.deepEqual(page.routes, [{ pathname: '/history/[id]', params: { id: 'session', saved: '1' } }]);
    });
  }

  for (const fail of [0, 1, 2]) {
    test(`${platform}: overlapping history saves, ${fail ? 'failure on save ' + fail : 'both succeed'}`, async t => {
      const { page, sql, rows, reopen, hold } = await historyFixture(t, platform);
      const [other, first, second, third] = rows();
      const edits = [1, 2].map(n => ({
        name: '训练' + n, note: '笔记' + n,
        sets: [{ ...first, weight: 100 + n }, { ...second, completed: n - 1, rpe: 7 + n }, { ...third, reps: 5 + n }],
      }));
      if (fail) sql.exec(`CREATE TRIGGER fail_save AFTER UPDATE ON workout_sets
        WHEN NEW.id = 'b' AND NEW.reps = ${5 + fail}
        BEGIN SELECT RAISE(ABORT, '合成末组写入失败'); END`);
      const release = hold();
      const { actions } = page.state;
      let results;
      await React.act(async () => {
        results = Promise.allSettled(edits.map(edit => actions.editFinishedWorkout('B', structuredClone(edit))));
      });
      assert.equal(sql.isTransaction, platform === 'web');
      assert.equal(page.state.history.workouts[0].note, '原笔记');
      await release();
      const outcomes = await results;
      assert.deepEqual(outcomes.map(r => r.status), [1, 2].map(n => n === fail ? 'rejected' : 'fulfilled'));
      if (fail) assert.match(outcomes[fail - 1].reason.message, /合成末组写入失败/);

      const last = edits[fail === 2 ? 0 : 1];
      function checkSaved() {
        assert.deepEqual(rows().map(s => ({ ...s })), [{ ...other }, ...last.sets]);
        const { workouts, sets } = page.state.history;
        assert.deepEqual(sets.filter(s => s.workoutId === 'B').map(s => ({ ...s })), last.sets);
        const previous = library('training-comparison').findPreviousExerciseSets(
          { id: 'next', startedAt: new Date(start).toISOString() }, workouts, sets).get('barbell_bench').reps;
        assert.deepEqual([previous.workout.id, previous.workout.name, previous.workout.note], ['B', last.name, last.note]);
        assert.deepEqual(previous.sets.map(s => ({ ...s })), last.sets.filter(s => s.completed));
      }
      checkSaved();
      await reopen();
      checkSaved();
    });
  }
}

async function checkHistory(page, count, volume, best, sourceId) {
  await page.showHistory('B');
  assert.equal(page.controls.get('完成组数').value, String(count));
  assert.equal(page.controls.get('容量 · kg × 次').value, volume.toLocaleString('zh-CN'));
  const { workouts, sets } = page.state.history;
  const { byExercise } = library('training-progress').buildTrainingProgress(workouts, sets);
  const progress = byExercise.get('barbell_bench');
  assert.deepEqual(progress.repRecords.map(r => [r.reps, r.weight, r.workout.id, r.matches]), [[5, best, sourceId, 1]]);
  await page.showProgress();
  assert.equal(page.controls.get('训练次数').value, '2');
  assert.equal(page.controls.get('完成组数').value, String(count + 1));
  assert.equal(page.controls.get('训练容量 · kg × 次').value, (volume + 400).toLocaleString('zh-CN'));
  await page.showProgress('barbell_bench');
  const record = [...page.controls.keys()].find(label => label.startsWith('个人纪录，'));
  assert.ok(record?.startsWith(`个人纪录，单组最大重量 ${best} kg，`), record);
  await page.tap(record);
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: sourceId } });
}

test('two completion taps after reopening a finished workout leave the history editor clean even in one render', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql, attempts } = await fixture(t);
  sql.exec(`INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed)
    VALUES ('second', 'session', 'barbell_bench', 0, 2, 50, 3, 1)`);
  // Use the single-connection transaction wrapper so total_changes() sees every write.
  const page = await mount(t, db, 'web');
  await page.finish();
  const saved = sql.prepare('SELECT id, endedAt FROM workouts').all();
  assert.deepEqual(saved.map(w => [w.id, w.endedAt]), [['session', new Date(start).toISOString()]]);
  await page.showProgress();
  await page.tap('查看训练明细');
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'session' } });
  await page.editHistory(page.routes.at(-1).params.id);

  const label = '杠铃卧推第 2 组完成状态';
  const changes = sql.prepare('SELECT total_changes() AS n');
  const before = changes.get().n;
  function checkDraft(checked) {
    assert.deepEqual({
      checked: page.controls.get(label).accessibilityState.checked,
      saveDisabled: page.controls.get('保存修改').disabled,
      preventRemove: page.state.preventRemove,
    }, { checked, saveDisabled: checked, preventRemove: !checked });
    assert.equal(changes.get().n, before);
  }
  checkDraft(true);
  await page.tap(label);
  checkDraft(false);
  await page.tap(label);
  checkDraft(true);
  await React.act(async () => {
    const { onPress } = page.controls.get(label);
    onPress();
    onPress();
  });
  checkDraft(true);
  assert.deepEqual(attempts, { edit: 0, finish: 1 });
  assert.deepEqual(sql.prepare('SELECT id, endedAt FROM workouts').all(), saved);
  assert.deepEqual(page.state.history.sets.map(s => [s.workoutId, s.id, s.completed]),
    [['session', 'press', 1], ['session', 'second', 1]]);
});

test('history keeps 60 kg for untouched and reformatted pounds but counts a real edit within the same half-pound step', async t => {
  const { db, sql } = await fixture(t);
  sql.exec(`
    UPDATE workouts SET endedAt = '2026-01-02T00:10:00Z' WHERE id = 'session';
    INSERT INTO workout_sets (id, workoutId, exerciseId, sortOrder, setNumber, weight, reps, completed) VALUES
      ('formatted', 'session', 'barbell_bench', 0, 2, 60, 5, 1),
      ('changed', 'session', 'barbell_bench', 0, 3, 60, 5, 1);
  `);
  await database.writePreferences(db, { weightUnit: 'lb' });
  const page = await mount(t, db);
  await page.editHistory('session');
  for (const number of [1, 2, 3]) {
    assert.equal(page.controls.get(`杠铃卧推第 ${number} 组重量，lb`).value, '132.5');
    await page.change(`杠铃卧推第 ${number} 组次数`, '8');
  }
  await page.change('杠铃卧推第 2 组重量，lb', '132.50');
  await page.change('杠铃卧推第 3 组重量，lb', '132.51');
  await page.tap('保存修改');
  assert.deepEqual(sql.prepare('SELECT weight, reps FROM workout_sets ORDER BY setNumber').all()
    .map(s => [s.weight, s.reps]), [[60, 8], [60, 8], [60.1055, 8]]);

  // 132.51 lb rounds back to 132.5 lb, but its extra load must count toward volume.
  await page.showHistory('session');
  const rows = () => page.visible().filter(text => text.endsWith(' × 8 次'));
  assert.deepEqual(rows(), ['132.5 lb × 8 次', '132.5 lb × 8 次', '132.5 lb × 8 次']);
  assert.equal(library('types').volumeOf(page.state.history.sets), 1440.844);
  assert.equal(page.controls.get('容量 · lb × 次').value, '3,177');
  await React.act(async () => { await page.state.actions.setPreferences({ weightUnit: 'kg' }); });
  await page.unmount();
  await page.showHistory('session');
  assert.deepEqual(rows(), ['60 kg × 8 次', '60 kg × 8 次', '60.1 kg × 8 次']);
  assert.equal(page.controls.get('容量 · kg × 次').value, '1,441');
  const { workouts, sets } = page.state.history;
  const { sessions } = library('training-progress').buildTrainingProgress(workouts, sets);
  assert.equal(sessions[0].volume, 1440.844);
  await page.showProgress();
  await page.tap('全部');
  assert.equal(page.controls.get('训练容量 · kg × 次').value, '1,441');
});

async function checkOneRepMax(page, expected) {
  await page.showHistory('session');
  const detail = page.visible().find(text => text.startsWith('估算 1RM'));
  await page.showProgress('barbell_bench');
  await page.tap('1RM');
  const record = [...page.controls.keys()].find(label => label.startsWith('个人纪录，'));
  assert.deepEqual([detail, record?.split('，')[1]], [`估算 1RM · ${expected}`, `估算 1RM ${expected}`]);
}

test('edited 1RM rounds up at the half-kilogram midpoint in history and progress', async t => {
  const { db, sql, read } = await fixture(t);
  sql.exec("UPDATE workout_sets SET weight = 46.25, reps = 12 WHERE id = 'press'");
  const page = await mount(t, db);
  await page.finish();
  await page.showHistory('session');
  const estimate = () => page.visible().find(text => text.startsWith('估算 1RM'));
  assert.equal(estimate(), '估算 1RM · 65 kg');

  // At 12 reps, 41.2499 kg gives 57.74986 kg and 41.25 kg gives exactly 57.75 kg.
  for (const [load, expected] of [[41.2499, '57.5'], [41.25, '58']]) {
    await page.editHistory('session');
    await page.change('杠铃卧推第 1 组重量，kg', String(load));
    await page.tap('保存修改');
    assert.equal(read().weight, load);
    await page.unmount();
    await checkOneRepMax(page, `${expected} kg`);
  }
});

test('restored 1RM distinguishes the exact half-pound midpoint from a lighter set displayed as 135 lb', async t => {
  const { db, read } = await fixture(t);
  const { parseBackup, importBackup } = library('backup');
  await database.writePreferences(db, { weightUnit: 'lb' });
  const page = await mount(t, db);
  await page.change('第 1 组重量，磅', '135');
  await page.finish();
  assert.equal(read().weight, 61.235);
  await checkOneRepMax(page, '158 lb');

  const { actions } = page.state;
  const backup = await actions.exportBackupData();
  backup.tables.workout_sets[0].reps = 4;
  // 135 × 0.45359237 = 61.23496995 kg, and 135 × 35 / 30 = 157.5 lb.
  for (const [load, expected] of [[61.23496994999, 157], [61.23496995, 158]]) {
    backup.tables.workout_sets[0].weight = load;
    await React.act(async () => { await actions.restoreBackup(parseBackup(JSON.stringify(backup)), 'replace'); });
    await page.editHistory('session');
    assert.equal(page.controls.get('杠铃卧推第 1 组重量，lb').value, '135');
    await page.change('杠铃卧推第 1 组次数', '5');
    await page.change('训练笔记', '修正次数');
    await page.tap('保存修改');
    const saved = { weight: load, reps: 5, completed: 1, endedAt: backup.tables.workouts[0].endedAt, note: '修正次数' };
    assert.deepEqual(read(), saved);
    const fresh = await temporaryStore(t);
    await importBackup(fresh.db, parseBackup(JSON.stringify(await actions.exportBackupData())));
    assert.deepEqual(fresh.read(), saved);

    await checkOneRepMax(page, `${expected} lb`);
  }
});

test('a covered history editor waits for focus before leaving and accepts new notes only after reopening', async t => {
  const { page, sql, hold, reopen } = await historyFixture(t);
  const setFocused = await page.editHistory('A');
  const before = page.routes.slice();
  await page.change('训练笔记', '甲新增');
  await page.change('杠铃卧推第 1 组重量，kg', '31');
  const release = hold();
  await page.tap('保存修改');
  await setFocused(false);
  await release();
  assert.deepEqual(page.routes, before);
  assert.equal(page.controls.get('训练笔记').editable, false);
  assert.equal(sql.prepare("SELECT note FROM workouts WHERE id = 'A'").get().note, '甲新增');
  assert.equal(page.state.history.workouts.find(w => w.id === 'A').note, '甲新增');
  await setFocused(true);
  assert.deepEqual(page.routes, [...before, { pathname: '/history/[id]', params: { id: 'A' } }]);

  await page.editHistory('A');
  assert.equal(page.controls.get('训练笔记').editable, true);
  assert.equal(page.controls.get('训练笔记').value, '甲新增');
  await page.change('训练笔记', '甲新增\n补记一行');
  assert.equal(page.controls.get('保存修改').disabled, false);
  assert.equal(page.state.preventRemove, true);
  await page.tap('保存修改');
  await reopen();
  const records = sql.prepare(`SELECT w.id, w.note, s.weight FROM workouts w JOIN workout_sets s ON w.id = s.workoutId
    WHERE s.setNumber = 1 ORDER BY w.id`).all();
  assert.deepEqual(records.map(row => [row.id, row.note, row.weight]), [['A', '甲新增\n补记一行', 31], ['B', '原笔记', 100]]);
});

for (const delayed of [false, true]) {
  test(`same history record: changing reps ${delayed ? 'before' : 'after'} the first receipt keeps the saved weight`, async t => {
    const { page, db, sql, reopen } = await historyFixture(t);
    const load = '杠铃卧推第 1 组重量，kg';
    const count = '杠铃卧推第 1 组次数';
    const stored = () => ({ ...sql.prepare(`SELECT weight, reps, note FROM workout_sets s
      JOIN workouts w ON w.id = s.workoutId WHERE s.id = 'z'`).get() });
    async function edit() {
      await page.showProgress();
      await page.tap('全部');
      await page.change('搜索训练记录', '较新训练');
      await page.tap('查看训练明细');
      assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'B' } });
      return page.editHistory('B');
    }

    const focus = await edit();
    await page.change(load, '75');
    await page.change(count, '6');
    await page.change('训练笔记', '首次笔记');
    const receipt = Promise.withResolvers();
    const commit = db.withExclusiveTransactionAsync;
    if (delayed) t.mock.method(db, 'withExclusiveTransactionAsync', async task => {
      await commit(task);
      await receipt.promise;
    }, { times: 1 });
    try {
      await page.tap('保存修改');
      assert.deepEqual(stored(), { weight: 75, reps: 6, note: '首次笔记' });
      if (delayed) await focus(false);
      await edit();
      assert.equal(page.controls.get(load).value, delayed ? '100' : '75');
      await page.change(count, '7');
      await page.change('训练笔记', '最新笔记');
      await page.tap('保存修改');
      if (delayed) assert.equal(page.controls.get('正在保存…').disabled, true);
    } finally { await React.act(async () => { receipt.resolve(); }); }

    if (delayed) await focus(true);
    await reopen();
    const volume = page.controls.get('容量 · kg × 次').value;
    const record = page.visible().filter(text => text.includes('单组重量新高'));
    await page.showProgress();
    await page.tap('全部');
    const total = page.controls.get('训练容量 · kg × 次').value;
    await page.editHistory('B');
    assert.deepEqual({
      ...stored(), volume, record, total,
      editor: [load, count, '训练笔记'].map(label => page.controls.get(label).value),
    }, {
      weight: 75, reps: 7, note: '最新笔记', volume: '1,175', record: [], total: '1,575',
      editor: ['75', '7', '最新笔记'],
    });
  });
}

test('same history record: queued corrections cannot uncheck the last committed set', async t => {
  const { page, sql, rows, hold } = await historyFixture(t);
  const focus = await page.editHistory('B');
  const load = '杠铃卧推第 1 组重量，kg';
  await page.change('训练名称', '修正训练');
  await page.change(load, '75');
  await page.change('杠铃卧推第 1 组次数', '6');
  await page.tap('杠铃卧推第 1 组完成状态');
  const release = hold();
  try {
    await page.tap('保存修改');
    await focus(false);
    await page.editHistory('B');
    await page.change(load, '0');
    await page.change('训练笔记', '补记');
    await page.tap('杠铃卧推第 2 组完成状态');
    await page.tap('杠铃卧推第 3 组完成状态');
    await page.tap('保存修改');
  } finally { await release(); }

  const metadata = () => ({ ...sql.prepare("SELECT name, note FROM workouts WHERE id = 'B'").get() });
  const sets = () => rows().filter(s => s.workoutId === 'B').map(s => [s.weight, s.reps, s.completed]);
  assert.deepEqual(metadata(), { name: '修正训练', note: '原笔记' });
  assert.deepEqual(sets(), [[75, 6, 0], [60, 5, 1], [70, 5, 1]]);
  assert.match(page.controls.get('alert').children, /至少保留一组/);
  await page.tap('杠铃卧推第 2 组完成状态');
  await page.tap('保存修改');
  assert.deepEqual(metadata(), { name: '修正训练', note: '补记' });
  assert.deepEqual(sets(), [[0, 6, 0], [60, 5, 1], [70, 5, 0]]);
});

test('a late history save for A preserves the draft on B until B saves and goes back once', async t => {
  const { page, db, sql, rows, reopen } = await historyFixture(t);
  const focusA = await page.editHistory('A');
  await page.change('训练笔记', '甲已提交');
  const receipt = Promise.withResolvers();
  const commit = db.withExclusiveTransactionAsync;
  t.mock.method(db, 'withExclusiveTransactionAsync', async task => {
    await commit(task);
    await receipt.promise;
  }, { times: 1 });
  await page.tap('保存修改');
  const notes = () => sql.prepare('SELECT id, note FROM workouts ORDER BY id').all().map(w => [w.id, w.note]);
  assert.deepEqual(notes(), [['A', '甲已提交'], ['B', '原笔记']]);
  assert.equal(page.state.history.workouts.find(w => w.id === 'A').note, '');
  assert.equal(page.controls.get('正在保存…').disabled, true);

  // Open progress over A, then follow the personal record into B's editor.
  await focusA(false);
  await page.showProgress('barbell_bench');
  await page.tap([...page.controls.keys()].find(label => label.startsWith('个人纪录，单组最大重量 100 kg，')));
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'B' } });
  await page.editHistory(page.routes.at(-1).params.id);
  const routes = [
    { pathname: '/history/edit/[id]', params: { id: 'A' } },
    { pathname: '/history/[id]', params: { id: 'B' } },
    { pathname: '/history/edit/[id]', params: { id: 'B' } },
  ];
  const load = '杠铃卧推第 1 组重量，kg';
  assert.equal(page.controls.get('训练笔记').editable, true);
  assert.equal(page.controls.get(load).editable, true);
  assert.equal(page.controls.get(load).value, '100');
  await page.change('训练笔记', '乙新笔记');
  await page.change(load, '102,5');
  await React.act(async () => { receipt.resolve(); });

  assert.equal(page.state.history.workouts.find(w => w.id === 'A').note, '甲已提交');
  assert.deepEqual(page.routes, routes);
  assert.equal(page.controls.get('训练名称').value, '较新训练');
  assert.equal(page.controls.get('训练笔记').editable, true);
  assert.equal(page.controls.get('训练笔记').value, '乙新笔记');
  assert.equal(page.controls.get(load).value, '102,5');
  assert.equal(page.state.preventRemove, true);
  assert.equal(page.controls.get('保存修改').disabled, false);
  assert.deepEqual(notes(), [['A', '甲已提交'], ['B', '原笔记']]);
  await page.tap('保存修改');
  assert.deepEqual(page.routes, [...routes, 'back']);
  await focusA(true);
  assert.deepEqual(page.routes, [...routes, 'back', { pathname: '/history/[id]', params: { id: 'A' } }]);
  await reopen();
  assert.deepEqual(notes(), [['A', '甲已提交'], ['B', '乙新笔记']]);
  assert.deepEqual(rows().map(s => [s.workoutId, s.weight]), [['A', 80], ['B', 102.5], ['B', 60], ['B', 70]]);
});

test('interrupted history edit retries the draft, then deleting the record set survives reopening', async t => {
  const { page, sql, rows, reopen } = await historyFixture(t);
  const original = rows();
  await checkHistory(page, 3, 1150, 100, 'B');
  await page.editHistory('B');
  await page.change('训练笔记', '修正笔记');
  await page.tap('杠铃卧推第 1 组完成状态');
  const second = '杠铃卧推第 2 组重量，kg';
  await page.change(second, '90');
  sql.exec(`CREATE TRIGGER interrupt_history AFTER UPDATE ON workout_sets
    WHEN NEW.id = 'a' AND (SELECT completed FROM workout_sets WHERE id = 'z') = 0
      AND (SELECT note FROM workouts WHERE id = 'B') = '修正笔记'
    BEGIN SELECT RAISE(ABORT, '合成中断'); END`);
  await page.tap('保存修改');
  assert.equal(page.controls.get('alert').children, '合成中断');
  assert.equal(page.controls.get(second).value, '90');
  assert.equal(page.controls.get('杠铃卧推第 1 组完成状态').accessibilityState.checked, false);
  assert.equal(sql.prepare("SELECT note FROM workouts WHERE id = 'B'").get().note, '原笔记');
  assert.deepEqual(rows(), original);
  assert.equal(page.state.history.sets.find(s => s.id === 'z').completed, 1);
  sql.exec('DROP TRIGGER interrupt_history');
  await page.tap('保存修改');
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'B' } });
  assert.deepEqual(rows().map(s => [s.id, s.weight, s.completed]), [
    ['p', 80, 1], ['z', 100, 0], ['a', 90, 1], ['b', 70, 1],
  ]);
  await checkHistory(page, 2, 800, 90, 'B');
  await page.showHistory('B');
  assert.deepEqual(page.visible().filter(text => /^(第 |\d+ kg ×)/.test(text)), ['第 2 组', '90 kg × 5 次', '第 3 组', '70 kg × 5 次']);
  await page.editHistory('B');
  assert.equal(page.controls.get(second).value, '90');
  const remove = '删除杠铃卧推第 2 组';
  assert.ok(page.controls.has(remove), remove);
  await page.tap(remove);
  assert.equal(rows().length, 4);
  await page.tap('撤销删除杠铃卧推第 2 组');
  assert.equal(page.controls.get(second).value, '90');
  assert.equal(page.controls.get('保存修改').disabled, true);
  await page.tap(remove);
  await page.tap('保存修改');
  await checkHistory(page, 1, 350, 80, 'A');
  await reopen();
  assert.deepEqual(page.visible().filter(text => /^(第 |\d+ kg ×)/.test(text)), ['第 2 组', '70 kg × 5 次']);
  assert.ok(page.visible().includes('修正笔记'));
  assert.ok(!page.visible().some(text => text.includes('单组重量新高')));
  const [p, z, , b] = original;
  assert.deepEqual(rows().map(s => ({ ...s })), [{ ...p }, { ...z, completed: 0 }, { ...b }]);
  await checkHistory(page, 1, 350, 80, 'A');
  await page.editHistory('B');
  assert.equal(page.controls.get(second).value, '70');
  await page.tap(remove);
  await page.tap('保存修改');
  assert.match(page.controls.get('alert').children, /至少保留一组/);
  assert.deepEqual(rows().map(s => s.id), ['p', 'z', 'b']);
  await page.tap('撤销删除杠铃卧推第 2 组');

  await page.showHistory('B');
  await page.tap('再练一次');
  await page.showWorkout();
  await page.tap('杠铃卧推的上次组次，1 组 · 末组 70 kg × 5 次');
  assert.ok(page.visible().includes('第 2 组'), page.visible().join(' / '));
  assert.ok(page.controls.has('第 1 组沿用上次第 2 组，70 kg × 5 次'));
});

test('committed edits do not leave visible history stale when the main connection cannot reload', async t => {
  const { db, page, rows, reopen } = await historyFixture(t);
  await page.editHistory('B');
  await page.tap('杠铃卧推第 1 组完成状态');
  const failure = t.mock.method(db, 'getAllAsync', async () => { throw Error('合成回读失败'); });
  await page.tap('保存修改');
  failure.mock.restore();
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'B' } });
  assert.equal(rows().find(s => s.id === 'z').completed, 0);
  await checkHistory(page, 2, 650, 80, 'A');
  await reopen();
  await checkHistory(page, 2, 650, 80, 'A');
});

test('a mounted calendar reveals a workout moved across weeks by backup replacement', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-17T12:00:00') });
  const { db, read } = await fixture(t);
  await db.runAsync("UPDATE workouts SET startedAt = '2026-06-15T10:00:00', endedAt = '2026-06-15T10:30:00'");
  await database.writeWeeklyGoal(db, 1);
  const page = await mount(t, db);
  const { actions, history } = page.state;
  await page.showProgress();
  const monday = '2026年6月15日，1 次训练';
  const selected = label => page.controls.get(label).accessibilityState.selected;
  await page.tap(monday);
  await React.act(async () => {
    await actions.editFinishedWorkout('session', { name: '合成训练', note: '合成笔记', sets: history.sets });
  });
  assert.equal(read().note, '合成笔记');
  assert.equal(selected(monday), true);

  const backup = await actions.exportBackupData();
  Object.assign(backup.tables.workouts[0], { startedAt: '2026-06-14T10:00:00', endedAt: '2026-06-14T10:30:00' });
  const restore = mode => React.act(async () => {
    await actions.restoreBackup(library('backup').parseBackup(JSON.stringify(backup)), mode);
  });
  await restore('merge');
  assert.equal(selected(monday), true);
  await restore('replace');
  assert.deepEqual(read(), { ...original, endedAt: '2026-06-14T10:30:00', note: '合成笔记' });
  assert.ok(page.controls.has('2026年6月14日，1 次训练'));
  assert.equal(selected('2026年6月15日，无训练'), false);
  assert.ok(page.visible().includes('合成训练'));
  await page.tap('周');
  assert.equal(page.controls.get('训练容量 · kg × 次').value, '300');
  await page.tap('查看训练明细');
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'session' } });

  await page.tap('2026年6月13日，无训练');
  await restore('replace');
  assert.equal(selected('2026年6月13日，无训练'), true);
  assert.equal(page.controls.has('查看训练明细'), false);
  await page.showPlanScreen('app/(tabs)/index.tsx');
  assert.equal(page.controls.get('本周训练').value, '0');
});

test('a post-commit history read failure cannot leave a restored Sunday workout in Monday statistics', async t => {
  const { db, sql } = await fixture(t);
  const monday = new Date(2024, 1, 26, 12);
  const midnight = new Date(2024, 1, 26).getTime();
  const at = minutes => new Date(midnight + minutes * 60000).toISOString();
  await db.runAsync('UPDATE workouts SET startedAt = ?, endedAt = ?', at(1), at(5));
  const { state } = await mount(t, db);
  const { actions } = state;
  const backup = await actions.exportBackupData();
  backup.tables.workouts[0].startedAt = at(-5);
  backup.tables.workout_sets[0].weight = 45.3592;

  const read = db.getAllAsync;
  let failed = false;
  t.mock.method(db, 'getAllAsync', async (query, ...args) => {
    if (!failed && /FROM workouts WHERE endedAt IS NOT NULL/.test(query)) {
      failed = true;
      throw Error('合成提交后回读失败');
    }
    return read(query, ...args);
  });
  let error;
  await React.act(async () => {
    try { await actions.restoreBackup(backup, 'replace'); }
    catch (cause) { error = cause; }
  });
  assert.equal(sql.prepare('SELECT COUNT(*) AS n FROM backup_snapshots').get().n, 1);
  assert.equal((await actions.exportBackupData()).tables.workout_sets[0].weight, 45.3592);
  const { buildTrainingProgress, buildWeeklyTrainingActivity } = library('training-progress');
  const { workouts, sets } = state.history;
  const { sessions } = buildTrainingProgress(workouts, sets);
  const weeks = buildWeeklyTrainingActivity(sessions, monday);
  assert.deepEqual([error?.message, sessions[0].day, weeks[0].count, weeks[1].count, sets[0].weight],
    [undefined, '2024-02-25', 0, 1, 45.3592]);
  const { rows } = library('workout-csv').workoutExport(workouts, sets, state.library.exercises, '2024-02-25', '2024-02-25', false);
  assert.deepEqual(rows.map(row => [row.time, row.kg]), [['23:55', 45.3592]]);
});

test('first workout: a rejected backup and cancelled picker leave the custom plan usable through export', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql } = await temporaryStore(t);
  const page = await mount(t, db);
  const home = 'app/(tabs)/index.tsx';
  const prompts = screen => ['挑选单次训练', '定制首周训练', '选择计划'].map(label => screen.controls.has(label));
  const selected = { canceled: false, assets: [{ uri: 'memory:training.json' }] };
  const pick = t.mock.fn(async () => ({ canceled: true, assets: null }));
  pick.mock.mockImplementationOnce(async () => selected);
  const incompatible = JSON.stringify({ ...JSON.parse(sparseBackupText), version: 2 });
  let exported;
  const showBackup = () => page.showBackup(pick, class { async text() { return incompatible; } },
    async text => { exported = text; });
  await showBackup();
  await page.tap('从备份恢复');
  assert.match(page.alerts.at(-1).message, /不兼容/);
  await page.tap('从备份恢复');
  assert.equal(pick.mock.callCount(), 2);
  assert.deepEqual(page.alerts.map(a => a.title), ['无法读取备份']);
  assert.equal(page.controls.get('从备份恢复').disabled, false);
  assert.equal(await library('backup').latestSnapshot(db), null);

  const name = '自选卧推';
  const note = '控制下放\n末组多做一次';
  let plan;
  t.mock.timers.tick(1000);
  await React.act(async () => {
    plan = await page.state.actions.savePlan(name, '控制下放', [{ ...bench, restSeconds: 45 }]);
  });
  await page.showPlanScreen(home);
  assert.deepEqual(prompts(page), [true, true, false]);
  const { plans, planItems } = page.state.library;
  await page.tap(`开始「${name}」训练`);
  await page.showWorkout();
  const { id } = page.state.active.workout;
  await page.change(reps, '9');
  await page.tap('完成第 1 组');
  await page.change('训练笔记', note);
  await page.finish();
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id, saved: '1' } });
  assert.equal(sql.prepare('SELECT note FROM workouts WHERE id = ? AND endedAt IS NOT NULL').get(id).note, note);

  await showBackup();
  await page.tap('导出备份');
  assert.equal(typeof exported, 'string');
  await page.unmount();

  await t.test('recommended merge into a fresh database reopens with the first session and no starter prompts', async t => {
    const fresh = await temporaryStore(t);
    const restored = await mount(t, fresh.db);
    await restored.showBackup(async () => selected, class { async text() { return exported; } });
    await restored.tap('从备份恢复');
    const preview = restored.alerts.at(-1);
    assert.match(preview.message, /1 次已完成训练/);
    await React.act(async () => { preview.buttons.find(b => b.text === '合并（推荐）').onPress(); });
    assert.equal(restored.alerts.at(-1).title, '导入完成');
    await restored.unmount();
    fresh.sql.close();
    fresh.sql.open();
    await database.migrate(fresh.db);
    await restored.showPlanScreen(home);
    const { history, library, active } = restored.state;
    assert.equal(library.ready, true);
    assert.equal(active.workout, null);
    assert.deepEqual(prompts(restored), [false, false, true]);
    assert.deepEqual(history.workouts.map(w => [w.id, w.planId, w.note]), [[id, plan, note]]);
    assert.deepEqual(history.sets.map(s => [s.workoutId, s.exerciseId, s.weight, s.reps, s.completed]),
      [[id, bench.exerciseId, 60, 9, 1]]);
    assert.deepEqual(library.plans.filter(p => p.id === plan), plans.filter(p => p.id === plan));
    assert.deepEqual(library.planItems.filter(i => i.planId === plan), planItems.filter(i => i.planId === plan));
    await restored.tap(name);
    assert.deepEqual(restored.routes.at(-1), { pathname: '/history/[id]', params: { id } });
    await restored.showPlanScreen('app/(tabs)/plans.tsx');
    assert.ok(restored.visible().includes(name));
  });
});

test('backup picker: failed imports explain how to retry and leave the full export and undo history intact', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const { db, sql } = await temporaryStore(t);
  const { importBackup, parseBackup } = library('backup');
  await importBackup(db, parseBackup(sparseBackupText));
  const { showBackup, tap, alerts, controls, state } = await mount(t, db);
  const read = async () => parseBackup(JSON.stringify(await state.actions.exportBackupData()));
  const snapshots = () => sql.prepare('SELECT * FROM backup_snapshots ORDER BY rowid').all();
  const before = await read();
  const history = snapshots();
  const incoming = structuredClone(before);
  incoming.tables.workouts[0].note = '导入笔记';
  incoming.tables.food_entries[0].calories = 250;
  let file = JSON.stringify({ ...incoming, version: 2 });
  await showBackup(async () => ({ canceled: false, assets: [{ uri: 'memory:retry.json' }] }),
    class { async text() { return file; } });

  async function unchanged() {
    assert.deepEqual(await read(), before);
    assert.deepEqual(snapshots(), history);
    assert.equal(state.history.workouts[0].note, before.tables.workouts[0].note);
    assert.equal(controls.get('从备份恢复').disabled, false);
  }
  await tap('从备份恢复');
  await unchanged();
  incoming.tables.workout_sets[1].rpe = 8.2;
  file = JSON.stringify(incoming);
  await tap('从备份恢复');
  await unchanged();
  assert.deepEqual(alerts.map(a => a.title), ['无法读取备份', '无法读取备份']);
  assert.match(alerts[0].message, /不兼容.*选择.*兼容.*备份/s);
  assert.match(alerts[1].message, /第 2 条.*rpe 无效.*重新导出/s);

  incoming.tables.workout_sets[1].rpe = 9;
  file = JSON.stringify(incoming);
  async function replace() {
    await tap('从备份恢复');
    for (const label of ['替换…', '替换并恢复']) {
      await React.act(async () => { alerts.at(-1).buttons.find(b => b.text === label).onPress(); });
    }
  }
  sql.exec(`CREATE TRIGGER stop_import BEFORE INSERT ON food_entries
    WHEN EXISTS (SELECT 1 FROM workouts WHERE note = '导入笔记')
    BEGIN SELECT RAISE(ABORT, '合成写入失败'); END`);
  await replace();
  await unchanged();
  const failed = alerts.at(-1);
  assert.equal(failed.title, '恢复失败');
  assert.match(failed.message, /合成写入失败.*从备份恢复.*重试/s);
  sql.exec('DROP TRIGGER stop_import');
  await replace();
  assert.deepEqual(await read(), incoming);
  assert.equal(state.history.workouts[0].note, '导入笔记');
  assert.equal(snapshots().length, history.length + 1);
  assert.deepEqual(parseBackup(snapshots().at(-1).payload), before);
  assert.equal(alerts.at(-1).title, '导入完成');
  assert.equal(alerts.filter(a => a.title === '导入完成').length, 1);
});

for (const [mode, label] of [['merge', '合并（推荐）'], ['replace', '替换并恢复']]) {
  test(`backup picker: cancelling and reselecting the same file only permits one ${mode} from the second preview`, async t => {
    const { db, sql } = await temporaryStore(t);
    const { showBackup, unmount, tap, controls, alerts, state } = await mount(t, db);
    const parse = t.mock.method(library('backup'), 'parseBackup');
    const restore = t.mock.method(state.actions, 'restoreBackup');
    const text = JSON.stringify({
      app: 'lianji', version: 1, exportedAt: '2026-12-01T00:00:00Z',
      tables: { exercises: [], plans: [], plan_items: [], workouts: [], workout_sets: [], food_entries: [],
        body_entries: [{ id: 'b1', recordedAt: '2026-12-01', weight: 60, bodyFat: null }] },
    });
    const pick = t.mock.fn(async () => ({ canceled: false, assets: [{ uri: 'memory:same.json' }] }));
    const reads = [];
    const show = () => showBackup(pick, class {
      constructor(uri) { assert.equal(uri, 'memory:same.json'); }
      text() {
        const read = Promise.withResolvers();
        reads.push(read);
        return read.promise;
      }
    });
    await show();
    const button = label => {
      const item = alerts.at(-1).buttons?.find(b => b.text === label);
      assert.ok(item, label);
      return item;
    };
    const press = (...items) => React.act(async () => { for (const item of items) item.onPress?.(); });
    async function preview(index) {
      await React.act(async () => { reads[index].resolve(text); });
      assert.equal(parse.mock.callCount(), index + 1);
      assert.equal(alerts.at(-1).title, '恢复备份');
      assert.doesNotMatch(alerts.at(-1).message, /进行中|跳过/);
      if (mode === 'replace') await press(button('替换…'));
      return button(label);
    }
    // Identical bytes make row equality insufficient. Trace each submission to its parse result.
    async function submittedBy(...items) {
      const before = restore.mock.callCount();
      await press(...items);
      return restore.mock.calls.slice(before).map(({ arguments: [backup] }) =>
        parse.mock.calls.findIndex(call => call.result === backup) + 1);
    }

    await tap('从备份恢复');
    assert.equal(controls.get('从备份恢复').disabled, true);
    await tap('从备份恢复');
    assert.equal(pick.mock.callCount(), 1);
    assert.equal(reads.length, 1);
    const first = await preview(0);
    await press(button('取消'));
    assert.equal(restore.mock.callCount(), 0);
    await tap('从备份恢复');
    assert.equal(pick.mock.callCount(), 2);
    assert.equal(reads.length, 2);
    assert.deepEqual(await submittedBy(first), []);
    assert.equal(parse.mock.callCount(), 1);
    const second = await preview(1);
    assert.notEqual(parse.mock.calls[0].result, parse.mock.calls[1].result);
    const ready = await submittedBy(first);
    const before = alerts.length;
    const commit = db.withExclusiveTransactionAsync;
    t.mock.method(db, 'withExclusiveTransactionAsync', async task => {
      await commit(task);
      failReads(sql, 'backup_snapshots');
    }, { times: 1 });
    const double = await submittedBy(second, second);
    // Probe the same read as readLibrary: the main connection cannot supply the committed snapshot.
    await assert.rejects(library('backup').latestSnapshot(db), /backup_snapshots/);
    const snapshot = state.library.snapshot;
    assert.equal(controls.get('身体记录').value, '1');
    const lateFirst = await submittedBy(first);
    const lateSecond = await submittedBy(second);
    failReads(sql, null);
    const snapshots = sql.prepare('SELECT reason FROM backup_snapshots ORDER BY rowid').all().map(row => row.reason);
    assert.deepEqual({ ready, double, lateFirst, lateSecond, snapshots },
      { ready: [], double: [2], lateFirst: [], lateSecond: [], snapshots: [mode] });
    assert.equal(restore.mock.callCount(), 1);
    assert.equal(restore.mock.calls[0].arguments[1], mode);
    assert.equal(sql.prepare("SELECT weight FROM body_entries WHERE id = 'b1'").get().weight, 60);
    assert.deepEqual(alerts.slice(before).map(a => [a.title, a.message]), [
      ['导入完成', mode === 'merge' ? '新增 1 条身体记录。' : '已使用备份替换本机数据。'],
    ]);
    assert.equal(alerts.filter(a => a.title === '导入完成').length, 1);
    assert.equal(snapshot?.reason, mode);

    await unmount();
    sql.close();
    sql.open();
    await database.migrate(db);
    await show();
    assert.deepEqual(state.library.snapshot, snapshot);
    assert.equal(controls.get('身体记录').value, '1');
    assert.equal(sql.prepare("SELECT weight FROM body_entries WHERE id = 'b1'").get().weight, 60);
  });
}

for (const mode of ['replace', 'merge', 'undo']) {
  test(`${mode} rolls back the data and snapshot if restored history cannot be read`, async t => {
    const { db, sql } = await fixture(t);
    const { state } = await mount(t, db);
    const { actions } = state;
    const incoming = await actions.exportBackupData();
    Object.assign(incoming.tables.workouts[0], { id: 'past', startedAt: '2024-02-25T23:55:00+08:00', endedAt: '2024-02-26T00:05:00+08:00' });
    Object.assign(incoming.tables.workout_sets[0], { id: 'past-press', workoutId: 'past' });
    if (mode === 'undo') await React.act(async () => { await actions.restoreBackup(incoming, 'replace'); });
    const restore = () => mode === 'undo' ? actions.undoLastImport() : actions.restoreBackup(incoming, mode);
    const contents = async () => [(await actions.exportBackupData()).tables, sql.prepare('SELECT * FROM backup_snapshots').all()];
    const before = await contents();
    const visible = () => [state.history, state.active.workout, state.library.snapshot];
    const original = visible();
    const transaction = db.withExclusiveTransactionAsync;
    const failRead = query => /FROM workouts WHERE endedAt IS NOT NULL/.test(query);
    t.mock.method(db, 'withExclusiveTransactionAsync', task => transaction(tx => task({
      ...tx, getAllAsync: async (query, ...args) => {
        if (failRead(query)) throw Error('合成事务内回读失败');
        return tx.getAllAsync(query, ...args);
      },
    })), { times: 1 });
    await React.act(async () => { await assert.rejects(restore, /合成事务内回读失败/); });
    assert.deepEqual(await contents(), before);
    assert.deepEqual(visible(), original);
    await React.act(async () => { await restore(); });
    assert.deepEqual(state.history.workouts.map(w => w.id), mode === 'undo' ? [] : ['past']);
    assert.equal(state.active.workout?.id, mode === 'replace' ? undefined : 'session');
    assert.equal(state.library.snapshot?.reason, mode === 'undo' ? undefined : mode);
  });
}

test('deleting the latest history entry after starting a repeat retires its references even with a lost receipt', async t => {
  const { db, page, rows, reopen } = await historyFixture(t);
  const date = new Date('2026-01-03T10:00Z').toLocaleDateString('zh-CN', { dateStyle: 'long' });
  const points = () => [...page.controls.values()].filter(p => p.accessibilityHint === '查看这次训练').map(p => p.accessibilityLabel);
  await page.showProgress();
  assert.ok(page.controls.has(`${date}，1 次训练`));
  await page.tap(`${date}，较新训练，1,150 kg × 次`);
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'B' } });
  await page.showHistory('B');
  await page.tap('再练一次');
  const { workout: draft, sets: copies } = page.state.active;
  assert.deepEqual(copies.map(s => s.weight), [100, 60, 70]);
  await page.showHistory('B');
  const before = rows();
  async function choose(style) {
    await page.tap('删除训练记录');
    const button = page.alerts.at(-1).buttons.find(b => b.style === style);
    await React.act(async () => { await button.onPress?.(); });
  }
  await choose('cancel');
  assert.deepEqual(rows(), before);

  const commit = db.withExclusiveTransactionAsync;
  t.mock.method(db, 'withExclusiveTransactionAsync', task => commit(async tx => {
    await task(tx);
    throw Error('合成提交前中断');
  }), { times: 1 });
  await choose('destructive');
  assert.equal(page.alerts.at(-1).title, '删除失败');
  assert.deepEqual(rows(), before);
  t.mock.method(db, 'withExclusiveTransactionAsync', async task => {
    await commit(task);
    throw Error('合成回执丢失');
  }, { times: 1 });
  await choose('destructive');
  assert.deepEqual(rows(), before.filter(s => s.workoutId !== 'B'));
  await page.showProgress();
  assert.ok(page.controls.has(`${date}，无训练`));
  assert.equal(page.routes.at(-1), '/history');
  assert.equal(points().length, 1);
  await page.tap('动作进步');
  assert.equal(points().length, 1);
  assert.match(points()[0], /，较早训练，80 kg$/);
  await page.tap(points()[0]);
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'A' } });
  await page.showPlanScreen('app/(tabs)/index.tsx');
  assert.ok(page.controls.has('较早训练'));
  await page.showWorkout();
  const reuse = '第 1 组沿用上次第 1 组，80 kg × 5 次';
  assert.deepEqual([...page.controls.keys()].filter(label => label.includes('沿用上次')), [reuse]);
  await page.tap(reuse);
  const backup = library('backup').parseBackup(JSON.stringify(await page.state.actions.exportBackupData()));
  assert.deepEqual(backup.tables.workouts.map(w => w.id).sort(), ['A', draft.id].sort());
  assert.deepEqual(backup.tables.workout_sets.map(s => s.id).sort(), ['p', ...copies.map(s => s.id)].sort());
  await reopen();
  assert.equal(page.controls.has('再练一次'), false);
  assert.deepEqual(page.state.history.workouts.map(w => w.id), ['A']);
  assert.deepEqual(page.state.active.sets.map(s => s.weight), [80, 60, 70]);
});

test('deletion retries after rollback and verifies a lost commit receipt without removing the next row', async t => {
  const { db, page, rows, reopen } = await historyFixture(t);
  await page.editHistory('B');
  await page.tap('删除杠铃卧推第 1 组');
  const commit = db.withExclusiveTransactionAsync;
  t.mock.method(db, 'withExclusiveTransactionAsync', task => commit(async tx => {
    await task(tx);
    throw Error('合成提交前中断');
  }), { times: 1 });
  await page.tap('保存修改');
  assert.equal(page.controls.get('alert').children, '合成提交前中断');
  assert.deepEqual(rows().map(s => s.id), ['p', 'z', 'a', 'b']);
  t.mock.method(db, 'withExclusiveTransactionAsync', async task => {
    await commit(task);
    throw Error('合成回执丢失');
  }, { times: 1 });
  await page.tap('保存修改');
  assert.deepEqual(rows().map(s => s.id), ['p', 'a', 'b']);
  assert.ok(!page.controls.has('alert'));
  assert.deepEqual(page.routes.at(-1), { pathname: '/history/[id]', params: { id: 'B' } });
  await checkHistory(page, 2, 650, 80, 'A');
  await reopen();
  assert.deepEqual(rows().map(s => s.id), ['p', 'a', 'b']);
  assert.deepEqual(page.visible().filter(text => /^(第 |\d+ kg ×)/.test(text)), ['第 1 组', '60 kg × 5 次', '第 2 组', '70 kg × 5 次']);
  await page.tap('再练一次');
  await page.showWorkout();
  assert.deepEqual(page.state.active.sets.map(s => [s.setNumber, s.weight, s.completed]), [[1, 60, 0], [2, 70, 0]]);
  assert.ok(page.visible().includes('上次全部完成 · 上次最重 70 kg'));
  await page.tap('把杠铃卧推未完成的正式组设为 72.5 kg');
  assert.deepEqual(rows().filter(s => s.workoutId === page.state.active.workout.id).map(s => s.weight), [72.5, 72.5]);
  await checkHistory(page, 2, 650, 80, 'A');
});

test('direct start after a history edit uses the corrected set restored by undo and excludes the deleted heaviest set', async t => {
  const { page, rows, sql } = await historyFixture(t);
  const before = rows();
  await page.editHistory('B');
  await page.change('杠铃卧推第 3 组重量，kg', '75');
  await page.change('杠铃卧推第 3 组次数', '7');
  await page.tap('删除杠铃卧推第 1 组');
  await page.tap('删除杠铃卧推第 3 组');
  await page.tap('撤销删除杠铃卧推第 3 组');
  assert.equal(page.controls.get('杠铃卧推第 3 组重量，kg').value, '75');
  assert.ok(page.controls.has('撤销删除杠铃卧推第 1 组'));
  assert.deepEqual(rows(), before);
  await page.tap('保存修改');
  assert.deepEqual(rows().map(s => [s.id, s.weight, s.reps]), [['p', 80, 5], ['a', 60, 5], ['b', 75, 7]]);

  // Keep the provider mounted and start with blank weights so copying a repeat cannot mask stale references.
  await page.showPlanScreen('app/(tabs)/index.tsx');
  await page.tap('自由训练');
  await page.showWorkout();
  await page.tap('添加动作');
  const exercise = sql.prepare('SELECT * FROM exercises WHERE id = ?').get(bench.exerciseId);
  await React.act(async () => { page.controls.get('选择动作').onSelect(exercise); });
  await page.tap('添加一组');
  assert.deepEqual(suggestionText(page), ['建议加重 77.5 kg', '上次全部完成 · 上次最重 75 kg']);
  await page.tap('杠铃卧推的上次组次，2 组 · 末组 75 kg × 7 次');
  assert.deepEqual(page.visible().filter(text => /^\d+ kg × /.test(text)), ['60 kg × 5 次', '75 kg × 7 次']);
  assert.ok(page.controls.has('第 1 组沿用上次第 1 组，60 kg × 5 次'));
  await page.tap('把杠铃卧推未完成的正式组设为 77.5 kg');
  await page.tap('第 2 组沿用上次第 2 组，75 kg × 7 次');
  const draft = sql.prepare('SELECT id FROM workouts WHERE endedAt IS NULL').get();
  assert.ok(draft);
  assert.deepEqual(rows().filter(s => s.workoutId === draft.id).map(s => [s.weight, s.reps]), [[77.5, 10], [75, 7]]);
});
